interface Eip1193 {
  request(a: { method: string; params?: unknown[] }): Promise<unknown>;
  isMetaMask?: boolean;
  on?(event: string, fn: (...a: unknown[]) => void): void;
  removeListener?(event: string, fn: (...a: unknown[]) => void): void;
}
export const evmProvider = (): Eip1193 | undefined =>
  (globalThis as { ethereum?: Eip1193 }).ethereum;
