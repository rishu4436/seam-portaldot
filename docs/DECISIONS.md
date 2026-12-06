# Decisions

| #   | Date       | Decision                                                                                            | Why                                                                                                          |
| --- | ---------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| D1  | 2026-12-06 | Keep the npm workspaces monorepo (not pnpm) and add SEAM 2.0 libraries as new `packages/*`          | Preserve the working kernel, CI and lockfile; master prompt says preserve existing structure where practical |
| D2  | 2026-12-06 | Keep `docs/architecture.md` lowercase and extend it instead of adding `docs/ARCHITECTURE.md`        | Two files differing only by case break checkouts on macOS/Windows                                            |
| D3  | 2026-12-06 | Settlement math in bigint (WAD/BPS fixed point); indicators in float64                              | Settlement must be exact; indicators are analytical and deterministic in float64                             |
| D4  | 2026-12-06 | Financial Engine stages are injected functions                                                      | Lets the existing compiler/policy/chain kernel plug in unchanged and keeps the engine testable               |
| D5  | 2026-12-06 | Native DEX adapter wraps `@seam/chain` native swap code without changes                             | The reviewed swap path already pins runtime/layout and verifies events; rewriting it would lose that review  |
| D6  | 2026-12-06 | Fees disabled by default; enabling requires an owner authorization reference and a 1 % hard ceiling | Spec: no fee activation without owner authorization                                                          |
| D7  | 2026-12-06 | Upgrade `ws` 8.22.0 -> 8.23.1 and `viem` 2.57.16 -> 2.58.10                                         | New high-severity advisories made `npm audit --audit-level=low` (a CI step) fail                             |
