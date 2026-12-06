/**
 * Provider resilience: TTL cache, in-flight request deduplication, token-bucket rate limiting,
 * per-call timeout, retries with exponential backoff for retryable failures and a circuit breaker.
 */
import { ProviderError, type ProviderHealth } from "./types.js";

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export interface ResilienceOptions {
  provider: string;
  cacheTtlMs: number;
  /** Requests per window. */
  rateLimit: { capacity: number; refillPerSecond: number };
  timeoutMs: number;
  maxRetries: number;
  baseBackoffMs: number;
  /** Consecutive failures before opening the circuit. */
  failureThreshold: number;
  /** How long the circuit stays open before a half-open probe. */
  openMs: number;
  clock?: Clock;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

export class ResilientExecutor {
  private cache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<unknown>>();
  private tokens: number;
  private lastRefill: number;
  private failures = 0;
  private openedAt: number | null = null;
  private halfOpenProbe = false;
  private lastError?: string;
  private lastSuccessAt?: number;
  private requests = 0;
  private cacheHits = 0;
  private readonly clock: Clock;

  constructor(private readonly o: ResilienceOptions) {
    this.clock = o.clock ?? systemClock;
    this.tokens = o.rateLimit.capacity;
    this.lastRefill = this.clock.now();
  }

  private refill(): void {
    const now = this.clock.now();
    const add = ((now - this.lastRefill) / 1000) * this.o.rateLimit.refillPerSecond;
    this.tokens = Math.min(this.o.rateLimit.capacity, this.tokens + add);
    this.lastRefill = now;
  }

  private async takeToken(): Promise<void> {
    this.refill();
    while (this.tokens < 1) {
      const waitMs = Math.ceil(((1 - this.tokens) / this.o.rateLimit.refillPerSecond) * 1000);
      await this.clock.sleep(waitMs);
      this.refill();
    }
    this.tokens -= 1;
  }

  circuitState(): ProviderHealth["circuit"] {
    if (this.openedAt === null) return "closed";
    return this.clock.now() - this.openedAt >= this.o.openMs ? "half-open" : "open";
  }

  health(): ProviderHealth {
    const circuit = this.circuitState();
    return {
      provider: this.o.provider,
      ok: circuit === "closed",
      circuit,
      consecutiveFailures: this.failures,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
      requests: this.requests,
      cacheHits: this.cacheHits,
    };
  }

  /** Run `fn` for `key`, served from cache when fresh and deduplicated while in flight. */
  async run<T>(key: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.clock.now()) {
      this.cacheHits += 1;
      return cached.value as T;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;
    const p = this.execute(key, fn).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async execute<T>(key: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const state = this.circuitState();
    if (state === "open" || (state === "half-open" && this.halfOpenProbe)) {
      throw new ProviderError(
        `${this.o.provider} circuit is open`,
        this.o.provider,
        "circuit-open",
      );
    }
    if (state === "half-open") this.halfOpenProbe = true;
    let attempt = 0;
    for (;;) {
      await this.takeToken();
      this.requests += 1;
      try {
        const value = await this.withTimeout(fn);
        this.failures = 0;
        this.openedAt = null;
        this.halfOpenProbe = false;
        this.lastSuccessAt = this.clock.now();
        this.cache.set(key, { value, expiresAt: this.clock.now() + this.o.cacheTtlMs });
        return value;
      } catch (e) {
        const err =
          e instanceof ProviderError
            ? e
            : new ProviderError(
                e instanceof Error ? e.message : String(e),
                this.o.provider,
                "unavailable",
              );
        this.lastError = err.message;
        const canRetry = err.retryable && attempt < this.o.maxRetries && !this.halfOpenProbe;
        if (!canRetry) {
          if (err.kind !== "auth" && err.kind !== "unsupported" && err.kind !== "not-mapped") {
            this.failures += 1;
            if (this.failures >= this.o.failureThreshold || this.halfOpenProbe) {
              this.openedAt = this.clock.now();
            }
          }
          this.halfOpenProbe = false;
          throw err;
        }
        await this.clock.sleep(this.o.baseBackoffMs * 2 ** attempt);
        attempt += 1;
      }
    }
  }

  private async withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new ProviderError(
            `${this.o.provider} timed out after ${this.o.timeoutMs} ms`,
            this.o.provider,
            "timeout",
          ),
        );
      }, this.o.timeoutMs);
    });
    try {
      return await Promise.race([fn(controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
