# Changelog

All notable changes to Headless Oracle are documented in this file.

Format based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

### Added (2026-12-27, not deployed)
- The daily counters of the witness (`witness_usage`), some of which name a network address by a keyed hash, are deleted after 90 days: every hour at minute 27, at most 2,000 rows a run, and no other table is touched. The watchdog's `watchdog_witness_store` says so when older ones are still there. The served spec names the 90 days.
- `/llms.txt`, `/llms-full.txt`, `/AGENTS.md` and `/SKILL.md` begin with how to keep an agent's log with `chirindo witness`, and the sitemap lists `/prove-agent-log`, as soon as `src/chirindo-npm-version.ts` says 0.9.0 or later. Until then nothing served names a command that npm doesn't have.

### Before and at the deploy of witness-spec 0.7
1. Merge. Nothing goes live by that.
2. Ask the live store whether it holds a session that starts with `wl` and a digit: `node scripts/wrangler-guarded.mjs d1 execute chirindo_witness --remote --command "$(cat scripts/witness-log-sessions.sql)"` (in Git Bash; read only). No row: go on. "refused by 0.7": those receipts stay readable and in batches, and their logs must start again under a new ID. "accepted by 0.7": that log goes on, but its older receipts carry no `extends_count`, are signed by `key_2026_v1` and may hold forks, so ask its owner to start a new one.
3. Make the next witness key offline and put its SHA-256 into `WITNESS_FIRST_PLEDGE_SHA256` in `wrangler.toml` (the same value that the chirindo package pins).
4. Run the workflow "Make the witness signing key" on `main` with `witness-key`. Give the public half that it prints to the chirindo release.
5. Run "Deploy Worker" with `deploy`. It asks step 2's question again and shows the answer in its summary. The new table and those of the batches are made on first use.
6. Compare `GET /v1/witness/keys` with step 4, and see batch 1 at `GET /v1/witness/anchors` within ten minutes. The workflow refuses without steps 3 and 4 and says which is missing.

### Fixed (2026-12-23, after the second review, not deployed)
- One person with one IPv6 connection could use up the free service: limits went by the /64, and a /48 holds 65,536. The networks around an IPv6 address are now counted too: 1,500 new checkpoints a UTC day for a /56, 1,800 and 60 new log keys for a /48 (429 `quota_exceeded`, `limit: "network"` or `"new_keys_per_network"`). IPv4 and the /64 are as before. The 400,000 rows a day that the lists may read go by the /48 as well.
- Log keys first seen within the last 7 days, that day included, use at most 3,500 of the day's 5,000 (429, `limit: "recent_keys"`); before, a key of the day before counted like any old one. So 2,500 are kept for keys from before today and 1,500 of these for keys known longer than 7 days. It now takes two /48s or three IPv4 addresses to use up the part for new keys; whoever makes nine keys and waits eight days can still use up all of it with three /48s or five IPv4 addresses, every day. Paid use is in none of these limits. `/v5/pricing` and `get_payment_options` name the new share.
- A refusal says that nothing was stored and that the next receipt covers it, not when.
- The witness made and stored changes of its key that every client refuses, for ever: an id with a space, or a pledge for a key that is or was in use. It now goes by the client's rules before it stores one. `test/fixtures/witness-handover-vectors.json` holds both to the same answers (`scripts/make-handover-vectors.mjs` writes it). A `WITNESS_LOG_KEY_ID` of a form that clients refuse counts as no key.
- `witness-key.yml` runs no install scripts of packages, and rehearses in a job of its own, so that nothing else has run on the machine that makes the key.
- Text that a stranger sends to `POST /v5/referee/intake` stands in the owner's mail in quotes, on one line and never as markup; a `session_id` in a log line about a payment is quoted; a message that names an unknown exchange shows only the characters a MIC can have.

### Added (2026-12-23, not deployed)
- `GET /v1/witness/checkpoints?kid=&session_id=&latest=1` returns the newest receipt only (highest count), in the list's own form with one receipt or none, for a timer that asks whether receipts still come. One row read however long the session is, against 502 for a full page; `no-store`; counted in the address's 400,000 rows as what it costs. With `after`, or with any value but 1: 400 `bad_request`. Every other request is answered as before. No migration.
- `.github/workflows/mcp-registry-old-entry.yml`, started by hand on main only: puts the market-hours service's MCP Registry entry right (`packages/headless-oracle-mcp/server.json` 1.0.4, which adds the address `https://headlessoracle.com/mcp`) and hides the two entries under its old name. Not run yet.
- A 503 `witness_unavailable` says why in `reason`, with a one-line `message`: `daily_limit` (the limit over all anonymous callers, until 00:00 UTC, with `limit`, `retry_after_seconds` and `Retry-After` as before), `store_unavailable`, or `try_again` (something changed while the request was handled; 1 second). `error` and the status are unchanged.
- `GET /v5/account` for an Evidence plan key has `witness: { receipts_per_day, receipts_used_today, resets_in_seconds }`. `receipts_used_today` is null when the store cannot say. Other plans get the answer they always got.
- The batch job goes by the order in which receipts were stored (rowid), not by their dates, so one that is stored late is in the next batch, not found weeks later. `witness_anchors` has `through_rowid` in place of `high_water`: a local store made by an earlier 0.7 commit must be thrown away.
- A `key_stolen` handover is signed only with `last_batch`, the number of the last batch the owner has checked, and only while that is the newest. `scripts/witness-batch-check.mjs` checks them; the runbook has the procedure. Without the old key's secret the change must still start from the key that signed the newest batch.
- `deploy.yml` refuses while `WITNESS_FIRST_PLEDGE_SHA256` is empty or the witness's two secrets are missing, and says what to run.
- A refused free checkpoint reads at most 20 rows to learn whether its key is new. A key with 3,000 paid rows of the day cost 3,021 rows at each refused request, enough for one address to read the Free plan's day in half an hour.
- `scripts/start-smoke.sh` stops everything it started on Linux too.
- A witness log's receipt names the one it extends by its hash too: `extends_receipt_sha256`, signed, the SHA-256 of the previous receipt's JCS bytes, `""` for the first; always together with `extends_count`. The row is stored only while the log's latest receipt is byte for byte the one that was hashed. `received_at` is always later than that of the receipt before.
- A `session_id` that begins with `wl`, digits and `-` must be `wl1-` and the base64url of 32 bytes in its one canonical spelling, or it is 400 `unknown_log_version`. `count` of a witness log is at most 2^39. Sessions already stored under a refused name stay readable.
- The witness has a key of its own, `witness_2026_v1`, for the receipts of witness logs and all batch statements (secrets `WITNESS_LOG_PRIVATE_KEY`, `WITNESS_LOG_KEY_ID`, made by the workflow `witness-key.yml`). Every other receipt and signature keeps `key_2026_v1` and its bytes. Without the key: 503 `witness_key_unconfigured` for such logs, no batch, one alarm. `GET /v1/witness/keys` lists both with what each `signs`, under the same rate limit as the lists.
- Key handovers as in the design review: sequence, hash of the one before, both signatures for a planned change, the last batch of the old key, reasons `planned`, `key_lost`, `key_stolen`. The batch job makes the statement itself, in one step that stores it only when every receipt has a batch of the old key and none came in between; from then on the old key can store nothing. New table `witness_handovers` (`migrations-witness/0006_key_handovers.sql`, created on first use).
- One client address may have 400,000 rows a UTC day read by `GET /v1/witness/checkpoints` and `/v1/witness/anchors`, old sessions included: about twice the receipts of a year at the command's top speed. Then 429 `quota_exceeded` with `limit: "address_reads"` until 00:00 UTC. Pages from the cache cost nothing; an active Evidence key is not counted.
- The served spec promises every receipt a batch within 24 hours; the watchdog names one that is six hours old even while batches are being made. It also states the rule for unknown members and reserves two origin names for co-signatures.

### Added (2026-12-22, not deployed)
- Witness spec 0.7: every witness receipt, those issued earlier included, is put in a signed batch (an RFC 6962 tree of at most 100 receipts, every ten minutes; up to three batches a run while more are waiting) whose SHA-256 is timestamped in Bitcoin through OpenTimestamps. `GET /v1/witness/anchor` proves one receipt; `GET /v1/witness/anchors` lists the statements, with `/<batch>.json`, `/<batch>.ots` and `/<batch>/leaves`. Receipts, signatures and every existing request and response are unchanged. Three new tables in `chirindo_witness` (`migrations-witness/0005_receipt_anchors.sql`, created on first use).
- Witness logs keep one history. A checkpoint of a log (a `session_id` that begins with `wl1-`, what `chirindo witness` writes) now gets a receipt only if it extends the latest one the witness signed for that log. From the second on the body carries `consistency: { from_count, path }`, an RFC 6962 consistency proof (hashes only). Without one, or for a fork at any count or a rollback: 409 (422 for a wrong proof) with a code and `latest`, the latest receipt, so that an honest client can go on; nothing is stored, signed or counted. Two different versions that arrive at once cannot both be stored (the insert is conditional). The receipt carries one signed field more, `extends_count` (`"0"` for a log's first). It shows one history to whoever trusts this witness; it does not show that the witness itself never signed two. Every other session, the gate's included, is unchanged byte for byte. No migration.
- A batch is `complete` only when the merkle root its proof ends in equals the one a public block explorer (blockstream.info, else mempool.space) gives for that block; `ots.bitcoin_block_time` in the anchor proof is that block's time. A calendar's claim that does not match is dropped and the other calendars are still asked, a Bitcoin attestation in an answer to a submission is ignored, and only the public calendars' own https hosts are asked.
- A batch's `created_at` is never earlier than a `received_at` in it: a receipt stamped by a clock that runs ahead waits for a later run.
- Free Witness use is counted per log key: each `kid` can store 600 new checkpoints a UTC day with no account, then gets 429 `quota_exceeded` with `Retry-After` and `upgrade` (or, with `Witness-Spec: 0.6`, the 402 challenge). It was one pool of 2,000 a day for all anonymous callers, which one busy caller could use up. All anonymous callers together now have a safety limit of 5,000 a day, answered 503 as before. Accounts, paid checkpoints, repeats, prices and receipts are unchanged. `/v5/pricing` `witness_free`: `checkpoints_per_day` is the key's own allowance, `counted_per`, `safety_limit_per_day` and `description` are new, and `pool` is gone; `get_payment_options` `free_pool`: `counted_per` and `safety_limit` replace `shared_by`.
- Free Witness use has limits per client address too: 1,200 new checkpoints a UTC day over all its log keys, and 30 log keys the witness had never seen. Log keys first seen that day use at most 2,500 of the 5,000 over all anonymous callers, so new keys cannot use up the day for the logs that were there. Over one: 429 `quota_exceeded` with `limit`, the code of the limit met, `retry_after_seconds` and `Retry-After`; the 5,000 stay 503 `witness_unavailable`, now with the same three. An address is an IPv4 address or an IPv6 /64, kept only as a keyed hash that changes daily. A checkpoint is counted in all its limits or in none by one statement, so requests that arrive together cannot pass a limit and a refusal uses up nothing. Headless Oracle's daily record has its own count (50) and is in none of these; Evidence keys are not touched. `/v5/pricing` `witness_free` and `get_payment_options` `free_pool` name the new limits. No migration.
- A page of a witness log (`wl1-`) that carries `next_after` never changes, since a log is only ever extended: it is served from the data centre's cache with `Cache-Control: public, max-age=86400, immutable` and costs the database nothing there. A log's last page is `no-store`; pages of other sessions are unchanged and never cached. `after` with the newest receipt you hold returns only what is new.
- An invalid consistency proof is 422 `consistency_proof_invalid` (was 409, never deployed), with `latest`; the other refusals of a witness log stay 409.
- A witness log's submission in which an object names a member twice is 400 `bad_request`; before, the last value counted. Other sessions are unchanged.
- The watchdog names `watchdog_witness_store` when the witness database is over 350 MB or at least 2.5 million rows were read from it in a UTC day, both as D1 reports them. `/record` says only that a level is passed; the figures are in the mail and the log.
- `GET /v1/witness/keys`: the keys and the signed handover for each change of key (`witness.key-handover/1`; none yet). Every route returns each receipt and batch statement as stored, with the id of the key that signed it. `/v5/keys` is unchanged.
- The watchdog names `watchdog_witness_anchors` on `/record` when a receipt has had no batch for two hours, or a batch's proof is open after 48.

### Fixed (2026-12-27, not deployed)
- L-19 (fail-safe pass): where an exchange's own source does not confirm a date's hours and an error could be a wrong OPEN, the engine answers UNKNOWN (`HOURS_NOT_CONFIRMED_FOR_DATE`) for the uncertain part of the day. `hoursUnconfirmed` entries may now name a local window [from, to) instead of the whole day. JSE (XJSE) answers UNKNOWN all day on 31 Dec 2026 and 24 and 31 Dec 2027 (early close, no JSE notice readable; it read OPEN to 17:00). Euronext Paris (XPAR) half days close at 14:00, the end of continuous trading, not 14:05 (Euronext's public page gives no Paris time). SGX (XSES) half days from SGX's own trading page: 16 Feb 2026, 5 Feb 2027, 24 and 31 Dec 2027 close at 12:00 (they read OPEN all day). CME (XCBT, XNYM): for 2027, every evening session before a CME holiday (from 17:00 CT), Good Friday and Juneteenth to the 16:00 close, and the Sunday evenings that end the Good Friday and Christmas periods answer UNKNOWN until CME finalizes each holiday's hours (they read OPEN). Tokyo's first trading day (4 Jan 2027) was checked on JPX's own pages: normal hours, unchanged. Open items with settle-by months are in `data/calendar-sources.json`.
- L-19 (late opens and year-end): the schedule engine takes a per-date late open (`lateOpens`, venues that are not overnight) and a per-date "hours changed, not yet read" marker (`hoursUnconfirmed`, answers UNKNOWN with the new `coverage.unknown_reason` value `HOURS_NOT_CONFIRMED_FOR_DATE`). B3 (XBSP) opens at 13:00 on Ash Wednesday (18 Feb 2026, 10 Feb 2027; it read OPEN from 10:00). Korea Exchange (XKRX) is closed on 31 Dec 2026 and 31 Dec 2027 (KRX's own holiday table; it read OPEN), and Mon 4 Jan 2027 answers UNKNOWN because KRX says the hours change that day but the new hours could not be read from KRX (it read OPEN from 09:00). NZX (XNZE) closes at 13:30 on 24 and 31 Dec 2026 (it read OPEN to 16:45); 24 and 31 Dec 2027 answer UNKNOWN (abbreviated, no time published). Saudi Exchange (XSAU) 2027 holiday calendar from its own page (2027 trading days answered UNKNOWN). `/v5/schedule` next_open/next_close follow the late open, and are null when the next session's hours are not confirmed. NSE's Muhurat session on 29 Oct 2027 (time unpublished) stays CLOSED with the day's holiday. Every entry is in `data/calendar-sources.json` with its source.

### Added (2026-12-27, not deployed)
- L-19: 2027 holiday calendars for NSE India (XNSE), B3 (XBSP) and Borsa Istanbul (XIST), each from the exchange's own 2027 calendar read on 2026-12-27 (NSE circular 173/2026 of 22 Dec 2026; B3 "Calendário do mercado 2027"; Borsa Istanbul "Equity Market 2027 Holiday Schedule"). Their 2027 trading days now answer OPEN or CLOSED instead of UNKNOWN; NSE trades on Friday 1 Jan 2027. Borsa Istanbul's two 2027 half days (8 Mar, 28 Oct) close at 12:30. XBOM, XSAU and XDFM still answer UNKNOWN on 2027 trading days: their official pages could not be read. Every date is in `data/calendar-sources.json` with its source. The `/v5/compliance` APTS-003 sentence now says 25 of 28 venues have a 2027 calendar.

### Changed (2026-12-21, deployed `8f15ea13`)
- L-04 `blocked_on_billing` reads GitHub Actions run and job details instead of check-run annotations. The watchdog token is fine-grained and GitHub offers fine-grained tokens no Checks permission, so the annotation read could never succeed. A watched step is shown as blocked on billing only when the newest run failed and every non-skipped job on it never started: failed with no steps, no runner, within 60 seconds. Anything else, or an answer that cannot be read, leaves the step failed as before. The `/record` sentence and the founder mail now describe that signal instead of the billing message.

### Changed (2026-12-21, deployed `3883297a`)
- Every 402 answer carries `Cache-Control: no-store`, as the signed receipts already do (raised by Ryan Gillespie, Optitransfer, 19 Dec). Bodies and payment headers are unchanged; a route that sets its own Cache-Control keeps it.
- The keyless trial counter is observable: each counter call logs one `TRIAL_COUNTER_TIMING` line (op, ms, ok); a reserve slower than 500 ms bumps `trial_do_slow:{date}`; a commit or release that fails is logged and bumps `trial_do_commit_error:{date}` or `trial_do_release_error:{date}` instead of passing silently.

### Fixed (2026-12-19, deployed `a5c555aa`)
- Keyless trial on `GET /v5/status` holds to 3 signed receipts per IP per day under bursts: a `TrialCounter` Durable Object reserves each trial before signing (released on a 400, 404, 500 or thrown error, committed on a served 200). Previously back-to-back or concurrent requests could read a stale KV count and be served more than 3.

### Fixed (2026-12-18, deployed `5837f5b6`)
- Keyless trial on `GET /v5/status` and `/v5/status/realtime` counts only signed receipts actually served; a 400, a 404 under `/v5/status/*` or a 500 no longer uses one of the day's trial receipts.

### Added (2026-12-18)
- `/.well-known/x402`: the `/v5/status` entry carries `free_trial` (receipts per day, per caller IP, reset 00:00 UTC, then 402).

### Added
- Documentation reorganization: architecture/, api/, operations/, legal/, business/ structure
- Legal documents: Terms of Service, Privacy Policy, Acceptable Use, IP Ownership, Data Processing Addendum
- Operational docs: deployment guide, rollback procedure, incident response, monitoring, SLA
- Business docs: pricing strategy, competitive analysis, metrics dashboard
- Professional README.md

## [2026-04-08] — Acquisition Readiness Sprint 1

### Added
- Security headers on ALL responses: HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, Permissions-Policy, CSP (725 tests)
- `X-Attestation-Mode` header (demo/trial/live) on all signed receipts
- SECURITY.md responsible disclosure policy (security@headlessoracle.com)
- CI/CD pipeline: GitHub Actions for test, audit, and smoke tests
- Dependabot for weekly npm dependency updates
- CODEOWNERS and PR template
- CycloneDX SBOM (docs/security/sbom.json)
- Dependency audit with license compliance verification
- Architecture Decision Records (6 ADRs in docs/architecture/adr/)
- CONTRIBUTING.md and .env.example
- LICENSE corrected to MIT

### Security
- All production dependencies verified MIT/0BSD (zero copyleft)
- npm audit: 0 production vulnerabilities
- Secret scan: clean (no credentials in codebase)

## [2026-04-08] — Meta-Sprint (Day 42)

### Added
- Live production smoke test suite (11 tests)
- CLAUDE.md rewritten as definitive onboarding document
- Context rule files: business context, architecture map, sprint playbook, telemetry guide

## [2026-04-07] — Distribution Sprint (Day 41)

### Added
- In-memory API key cache with 60s TTL for sub-millisecond auth
- llms.txt spec-compliant index and llms-full.txt comprehensive docs
- MCP clientInfo capture on initialize for distribution analytics
- AGENTS.md rewrite for agent discovery
- `agent_upgrade_paths` on 402 responses (x402, API key, demo options)
- MCP registry submission tracker
- GitHub Action: market-gate for CI/CD pipelines
- Free trial: 3 signed receipts/day per IP on /v5/status
- GET /v5/briefing: daily market intelligence snapshot
- ai-hedge-fund PR: market_state_verification_agent
- dev.to launch post draft

### Fixed
- `free_unlimited` renamed to `free_500_daily` in agent_upgrade_paths

## [2026-04-06] — Payment Friction Sprint (Day 40)

### Added
- Unified `verifyPaymentAnyFormat()` accepting both raw JSON and base64 payment headers
- 402 funnel metrics at 5 distinct exit points
- `buildAgentActions()` helper for consistent 402 response structure
- x402 payment stats tracking (payment count, first/last payment timestamps)

### Fixed
- 5 of 6 X-Payment entry points now accept both formats (was raw JSON only)
- Sandbox crash: `sbPayment is not defined` when minting credit key

### Security
- Removed debug console.log from x402 facilitator (payment header content was leaking)

## [2026-04-05] — Telemetry Sprint (Day 37)

### Added
- Referrer tracking on every request with external Referer header
- GET /v5/referrers: public referrer domain counts
- Status code counters on every response via json() helper
- GET /v5/metrics/public: social proof endpoint
- Convenience redirects: /npm, /pypi, /github

## [2026-04-03] — Weekend Sprint (Day 35-36)

### Added
- 5th MCP tool: get_payment_options (upgrade ladder)
- POST /v5/verify: public REST receipt verification
- GET /x402: x402 Foundation compatibility declaration
- Integration guides: Olas, AutoGPT
- Blog: "Why Your Trading Agent Needs a Pre-Trade Gate"

## [2026-03-30] — Infrastructure Sprint (Day 32-33)

### Added
- MPAS 1.0 spec published
- Credit packs via Paddle
- Webhook CRUD (subscribe, list, delete, test)
- WebhookDispatcher Durable Object
- GET /v5/webhooks/health

### Fixed
- OpenAPI spec: 10 paths correctly nested inside paths object

## [2026-03-25] — Coverage Sprint (Day 28)

### Added
- 5 extended exchanges: XCBT, XNYM (CME overnight), XCBO (Cboe), XCOI (Coinbase 24/7), XBIN (Binance 24/7)
- `mic_type: "iso" | "convention"` on all exchange configs
- /v5/stream: SSE via StreamCoordinator Durable Object
- /v5/conformance-vectors: 5 live-signed test vectors
- Go SDK: github.com/LembaGang/headless-oracle-go
- settlement_window in /v5/schedule (T+1/T+2)
