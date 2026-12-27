# Changelog

All notable changes to Headless Oracle are documented in this file.

Format based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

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
