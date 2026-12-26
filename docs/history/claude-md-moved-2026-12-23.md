# Moved out of CLAUDE.md on 2026-12-23 (memory-size gate), verbatim

- **2026-12-18: the keyless trial counts only served receipts** (`ece332a`). Live
  **`5837f5b6-6aee-4213-af8e-0e54b15befaf`** (deploy exit 0, all routes listed; replaced
  `08f7d30a-e432-4337-86ef-48c8916d8c7c` of 2026-12-12, read with `deployments list`);
  smoke 11/11; suite **2418 → 2423**. The gate still decides trial-or-402, but the
  `trial_usage` write is `_trialCommit`, called only after `buildSignedReceipt` returns
  200 on `/v5/status` (live) or `/v5/status/realtime`: a 400 UNKNOWN_MIC, a 404 under
  `/v5/status/*` or a Tier 3 500 no longer spends a trial (external report, Optitransfer
  addendum §4 note 2; note 1 was an unset `ORACLE_PAYMENT_ADDRESS`, no change).
  `/.well-known/x402` `/v5/status` entries carry `free_trial` (from
  `FREE_TRIAL_DAILY_LIMIT`). Live, one IP, unpaid: `mic=XXXX` 400, then XNYS 200
  `X-Trial-Remaining: 2`; the 402 carried a v2 `Payment-Required` (amount 1000,
  eip155:8453, resource the /v5/status URL). **Open (closed 2026-12-19 by `a5c555aa`, entry above)**: the same run served six trial
  receipts before the 402 (remaining read 2,1,1,1,1,0): back-to-back requests read a
  stale `trial_usage` value from KV, so the 3/day limit is not enforced under bursts.
  Same read-then-write as before; whether this deploy widened it is not measured.
