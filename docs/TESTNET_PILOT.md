# SEAM testnet usability pilot

**Status as of 13 December 2026** — No human sessions have been recorded for this revision. Local Chrome checks use fixtures for signing and separate public testnet reads. A previous test of the execution console does not count toward this pilot.

## Invitation for Portaldot testers

> Can you spare ten minutes to try SEAM on Portaldot V3 testnet? We want to know where you waited, got stuck or were unsure what a button would do. You can do the first three tasks without a wallet. Skip anything uncomfortable. No transaction, deposit or real funds are needed.
>
> [Open SEAM on V3 testnet](https://seam-portaldot.vercel.app/app.html). Select **Give feedback** after you try it. That opens a public GitHub draft that you can review before posting. Leave out addresses, screenshots containing balances, keys, signatures, and other personal details. SEAM will never ask for a recovery phrase.

The [app release](https://seam-portaldot.vercel.app/release.json) and [API health](https://seam-portaldot-api-ccsv.onrender.com/v1/health) identify the builds being served. Include the first seven characters of the app's `sourceCommit` in a report if possible.

## Try it

1. Find a token in Markets. Open Swap for it. Is the displayed asset ID the one you picked? Use Back and return to Overview. Stop before connecting a swap account.
2. Find a pool in Earn. Explain how much the pool keeps and how long it would take to unlock a stake. Skip joining the pool.
3. Find where you would check access granted to other accounts. Can you tell when the check has not run or has failed?
4. Optional for desktop testers with an isolated V3 test account. Connect it using the free sign-in message. Decline any transaction request. Find Portfolio, switch to Overview and back, then refresh. Describe any missing prices or delays. Sign out and confirm the personal balances disappear.

For each task, report **finished unaided**, **needed help**, **blocked**, or **skipped**. Include device type, browser, roughly how long it took, the first confusing step and what you expected instead. Stop and report any unexpected wallet prompt or difference in a displayed asset or amount. Never share keys or wallet payloads.

## Reviewing responses

Aim for five distinct testnet users, including first-time and returning users, with both phone and desktop coverage. This is a small qualitative pilot. Record only the approved build identifier, anonymous participant number, device class, task, outcome, wait, and redacted observations. Count skipped tasks separately. Do not infer success from site visits, synthetic signatures or automated tests.

Review any incorrect account, asset, amount or transaction state before expanding the pilot. Address repeated usability problems, then ask affected volunteers to repeat the same task on the corrected build. Record failures and unresolved cases alongside successes.

## Running a local session

From a clean checkout, run `npm ci`, `npm run build` and `npm run preview:testnet`. Open [the local app](http://127.0.0.1:4173/app.html?api=). The preview uses the built app, a loopback-only API on port 8787, an ephemeral session secret, and in-memory storage. It reads public V3 data. External market providers and the background worker are not configured. Stop with Ctrl+C. Only use test accounts. No live signing is part of the pilot.

## Automated checks on 13 December 2026

These observations cover local changes based on `214e8ce`. The public deployment has its own release identity. Use the preview's [release record](http://127.0.0.1:4173/release.json) to check which build you are testing.

| Measurement | Previous build | Local revision |
| --- | ---: | ---: |
| Signed-out Overview, JavaScript requests | 29 | 15 |
| Initial JavaScript, uncompressed bytes | 1,382,645 | 324,547 |
| Initial JavaScript, gzip bytes | 526,651 | 109,492 |
| Portfolio RPC calls, simulated account | 184 | 32 |

Both production builds used the same dependencies and a fresh Chrome page. The size comparison counts each unique script once and compresses each response separately. The portfolio comparison used the same synthetic balances, recorded V3 metadata, 40 assets and 14 pools. The portfolio output matched. These measurements do not predict how long a user on a phone will wait.

- `node tests/e2e-app/app.e2e.mjs --built` passed 24 of 24 steps, including the 130,000-byte initial JavaScript limit, light and dark contrast checks, navigation, sign-in, sign-out and mobile layout. The browser used a local API, test key and simulated chain.
- With the local preview running, set `SEAM_LIVE_URL=http://127.0.0.1:4173` and `SEAM_E2E_CHROME` to a Chrome executable, then run `node tests/e2e-app/live.e2e.mjs`. The signed-out browser passed 21 of 21 checks, including 14 native pools and two call reviews against V3. No transaction was signed.
- A separate, uncached read using the public test account from the live browser check took 8.284 seconds at block 879807. It returned five holdings, made 32 RPC calls and flagged two unavailable prices. A single read gives no estimate of the slowest cases.
- Chrome touch emulation showed no horizontal overflow or page errors on Overview, Markets, Swap, Earn and Shield at 320, 360, 390, 768 and 1024 CSS pixels. Physical phones still need user testing.

The latest Earn and Shield submission hashes survive page changes during a session. A browser reload, sign-out or account change clears them. Save the hash before leaving a session. If the node did not respond, check the result before considering another transaction.
