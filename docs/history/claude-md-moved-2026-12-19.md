# CLAUDE.md sections moved on 2026-12-19

Moved verbatim from `CLAUDE.md` "Current State" because the always-loaded memory total
was at 150,551 of its 150,000-character limit after the 2026-12-19 trial-counter entry.
Nothing below was edited; the pointer left behind keeps the rules that still stand.

- **2026-10-07 (later): credits and x402 audit fixes.** Live **`a32322b5-41f5-43a4-93f4-d6aa4e8ef4e1`**
  (20:04Z, from `f258e67`; B-115 exit 1, routes unchanged; smoke 11/11). Suite 1671 → 1693.
  Credits grant sized from the on-chain amount; non-free plans 409 `CREDITS_NOT_APPLICABLE`;
  balance/usage reads spend no credit; MCP pack tokens debited per call. **Signing
  exception (founder-approved)**: the eight commits were re-signed with `--no-verify`
  (signatures only, trees identical, `git diff` empty); the gate had passed on each tree
  and CI Tests/CI passed on `f258e67`. **Since then**: the unit suite cannot reach the
  network (`vitest.config.mts` `outboundService` → 503; it had been sending real Resend
  calls), and `scripts/land.ps1` re-signs, gates once, pushes, deploys.
- **2026-10-07: served text stops promising email and a fifth MCP tool.** Live
  **`2e68085f-a934-4869-9731-efc85b20f59b`** (08:34Z, from `c19824b`; B-115 exit 1,
  routes unchanged). Suite **1667 → 1671**. `/v5/pricing` sandbox ("returned in the
  response") and free ("email currently unreliable; `/v5/keys/instant`") descriptions,
  `/auth.md` §2, `buildUpgradePaths` `email_key`, and `/v5/errors/ACCOUNT_NOT_FOUND`
  (now `/v5/claim`, else write to mike@). The H3a pricing pin proves only those two
  descriptions moved. `verify_receipt` row below is closed.
