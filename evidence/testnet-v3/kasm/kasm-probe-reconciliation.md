# KASM probe run: deposit reconciliation (2026-12-07 IST)

The `probe` phase ran in two parts: the first part instantiated the contract and then stopped at the net-spend guard,
because instance deposits sit on the contract account and the guard did not yet count them as parked. The second part
resumed with `--contract`. Evidence: `kasm-probe-1796616848.json`. Instantiate tx
`0xc6a866bd340907e35b28b09f6aa844f92faa42574a6a6998ae0cfbf102a01e56` (#787720).

Events at #787720:
- `balances.Held` (CodeUploadDepositReserve) on the origin: 41.64 tPOT. This is exactly the `upload_code` dry run.
- `balances.Endowed` / `Transfer`: 0.1 tPOT (the ED) to the contract account `5HCt5eXDX2RQDPLCwqDLaCvEPvGRYxezy41wVECoN9TW9Doy`.
- `balances.TransferAndHold` (StorageDepositReserve) origin → contract: 19.962 tPOT (code-hash lockup, 30 %) and 2.28 tPOT (instance base + items/bytes).
- Total of 41.64 + 22.242 = 63.882 tPOT, plus the 0.1 ED, equals the instantiate_with_code dry-run deposit of 63.982 tPOT.

After `terminate` (#787747), the origin's free balance went up by 22.3265 tPOT. That is the 22.242 held plus the 0.1 ED,
minus a 0.0155 fee. The contract account is empty. After `remove_code` (#787750), the 41.64 tPOT was released, and the
origin's reserved balance is back to its 3.4 tPOT baseline. The `allDepositsReturned: false` check in the JSON is a
bug in the resume path: it computed the baseline reserved before the upload twice. The balances above are the
authoritative reconciliation.

Net cost of the whole probe: about 0.17 tPOT in fees (instantiate 0.0785, plus 6 calls at about 0.0155 each). remove_code was free.
