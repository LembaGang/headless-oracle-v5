# Headless Oracle V5 — Operator Runbook

**For**: Anyone operating, maintaining, or taking over the Headless Oracle system.
**Last updated**: February 2026
**Owner**: See business handover document for contact details.

---

## Table of Contents
1. [System Overview](#1-system-overview)
2. [Deploying the Worker (API)](#2-deploying-the-worker-api)
3. [Deploying the Frontend](#3-deploying-the-frontend)
4. [Managing API Keys](#4-managing-api-keys)
5. [Configuring Rate Limiting](#5-configuring-rate-limiting)
6. [Circuit Breaker — Emergency Market Halts](#6-circuit-breaker--emergency-market-halts)
7. [Ed25519 Key Rotation](#7-ed25519-key-rotation)
8. [Running Tests](#8-running-tests)
9. [Monitoring and Alerts](#9-monitoring-and-alerts)
10. [Common Incidents and Fixes](#10-common-incidents-and-fixes)
11. [Credentials Reference](#11-credentials-reference)
12. [The Witness's Own Signing Key](#12-the-witnesss-own-signing-key)

---

## 1. System Overview

Headless Oracle is a **Cloudflare Workers** edge API that provides cryptographically signed market
status attestations for 23 global exchanges. Consumers (DeFi bots, RWA protocols) call the API before
executing trades to verify whether markets are open or closed.

### Architecture
```
Client → Cloudflare WAF (rate limiting) → Worker (headless-oracle-v5)
                                               │
                              ┌────────────────┼────────────────┐
                              ▼                ▼                ▼
                         KV Override     Schedule Logic    Ed25519 Signer
                        (ORACLE_OVERRIDES)  (IANA tz)     (noble/ed25519)
```

### The 4-Tier Fail-Closed Logic (in order):
1. **KV Override** — operator-set halt (e.g. circuit breaker) → returns HALTED
2. **Schedule Computation** — IANA timezone schedule → returns OPEN or CLOSED
3. **UNKNOWN fallback** — if schedule computation fails → returns UNKNOWN (treat as CLOSED)
4. **CRITICAL_FAILURE** — if signing fails → returns unsigned 500 error

**Consumers MUST treat UNKNOWN as CLOSED. This is enforced by contract in the Terms of Service.**

### Supported Exchanges (ISO 10383 MIC codes)
| MIC   | Exchange              | Timezone                  |
|-------|-----------------------|---------------------------|
| XNYS  | NYSE                  | America/New_York          |
| XNAS  | NASDAQ                | America/New_York          |
| XLON  | London Stock Exchange | Europe/London             |
| XJPX  | Tokyo Stock Exchange  | Asia/Tokyo                |
| XPAR  | Euronext Paris        | Europe/Paris              |
| XHKG  | Hong Kong Exchange    | Asia/Hong_Kong            |
| XSES  | Singapore Exchange    | Asia/Singapore            |

### Live URLs
- **API**: `https://headless-oracle-v5.mmsebenzi-oracle.workers.dev`
- **Frontend**: `https://headlessoracle.com`
- **GitHub (Worker)**: `https://github.com/LembaGang/headless-oracle-v5`
- **GitHub (Frontend)**: `https://github.com/LembaGang/headless-oracle-web`

---

## 2. Deploying the Worker (API)

### Prerequisites
- Node.js 18+ installed
- Wrangler CLI installed (`npm install -g wrangler`)
- Cloudflare account access (see credentials reference)

### One-command deploy
```bash
cd C:/Users/User/headless-oracle-v5
npm run deploy
# This runs: wrangler deploy
```

### What gets deployed
- `src/index.ts` — the entire Worker logic (compiled by wrangler)
- Environment variables from `wrangler.toml` (non-secret vars only)
- KV namespace binding (`ORACLE_OVERRIDES`)
- Secrets are already stored in Cloudflare — they persist across deployments

### After deploying, verify it works
```bash
curl https://headless-oracle-v5.mmsebenzi-oracle.workers.dev/v5/demo
# Should return a JSON receipt with status, signature, receipt_id
```

### Important: Secrets are separate from deployment
Secrets (API keys, private key) are stored in Cloudflare and DO NOT live in the repo.
If you add a new secret, use `wrangler secret put SECRET_NAME`.
If you're on a new machine, you'll need to run `wrangler login` first.

---

## 3. Deploying the Frontend

**CRITICAL**: The frontend does NOT use Cloudflare Pages' automatic git integration.
**Pushing to GitHub DOES NOT update the live site.**
You MUST run the deploy command manually.

```bash
cd C:/Users/User/headless-oracle-web
npm run deploy
# This runs: npm run build && npx wrangler pages deploy dist --project-name headless-oracle-web
```

### Pages structure
| File            | URL path            | Purpose                              |
|-----------------|---------------------|--------------------------------------|
| `index.html`    | `/`                 | Homepage + live demo                 |
| `docs.html`     | `/docs`             | Full API documentation               |
| `status.html`   | `/status`           | Live status dashboard (all 28 MICs)  |
| `verify.html`   | `/verify`           | Client-side Ed25519 receipt verifier |
| `terms.html`    | `/terms`            | Terms of Service                     |
| `privacy.html`  | `/privacy`          | Privacy Policy                       |
| `public/llms.txt` | `/llms.txt`       | AI agent terms                       |

### llms.txt sync rule
`llms.txt` in the repo root and `public/llms.txt` must always be identical.
If you edit one, copy to the other before deploying:
```bash
cp llms.txt public/llms.txt
```

### Adding a new page
1. Create `.html` file in the project root
2. Register it in `vite.config.js` under `build.rollupOptions.input`
3. Run `npm run deploy`

---

## 4. Managing API Keys

### Key types
| Key                | Purpose                              | Where stored                    |
|--------------------|--------------------------------------|---------------------------------|
| `MASTER_API_KEY`   | Full access to `/v5/status`          | Cloudflare Secrets              |
| `BETA_API_KEYS`    | Beta user access to `/v5/status`     | Cloudflare Secrets (CSV string) |
| `ED25519_PRIVATE_KEY` | Signs all receipts              | Cloudflare Secrets              |

### Adding a new beta user
```bash
cd C:/Users/User/headless-oracle-v5

# 1. Get current beta keys (you'll need to know what they are — keep a record)
# 2. Run this command and enter the new comma-separated list:
wrangler secret put BETA_API_KEYS
# When prompted, enter: existing_key_1,existing_key_2,new_user_key
# Press Enter, then Ctrl+D (Mac/Linux) or Ctrl+Z then Enter (Windows)

# 3. Redeploy to pick up the new secret
wrangler deploy
```

**Note**: Wrangler does not support reading existing secrets — always maintain your own record of
active beta keys. See the credentials reference (Section 11).

### Revoking a beta user
Same process — run `wrangler secret put BETA_API_KEYS` and omit the key you want to revoke.

### Rotating the master API key
```bash
wrangler secret put MASTER_API_KEY
# Enter the new key
wrangler deploy
```
Then notify any clients using the master key of the new value.

---

## 5. Configuring Rate Limiting

Rate limiting is configured in the **Cloudflare Dashboard**, NOT in `wrangler.toml`.

### Dashboard path
```
Cloudflare Dashboard → Workers & Pages → headless-oracle-v5 → Settings → Rate Limiting
```

### Recommended rules (add before HN launch — March 10)

| Route          | Limit             | Action      | Notes                        |
|----------------|-------------------|-------------|------------------------------|
| `/v5/demo*`    | 100 req/min per IP | Block (429) | Public demo endpoint         |
| `/v5/schedule*`| 60 req/min per IP  | Block (429) | Market calendar              |
| `/v5/exchanges`| 60 req/min per IP  | Block (429) | Exchange listing             |
| `/v5/keys`     | 60 req/min per IP  | Block (429) | Public key discovery         |

**Do NOT add a rate limit rule for `/v5/status`** — it is already protected by API key auth.

### How to add a rule
1. Go to the Dashboard path above
2. Click **Add Rule**
3. Set: **Path** matches `/v5/demo*` (use wildcard for prefix match)
4. Set: **Rate** = 100 requests per 60 seconds
5. Set: **Action** = Block (returns 429 Too Many Requests)
6. Set: **Characteristic** = IP Address
7. Click **Save**
8. Repeat for other routes

---

## 6. Circuit Breaker — Emergency Market Halts

The KV namespace `ORACLE_OVERRIDES` allows you to manually halt a market signal without
redeploying code. Use this during NYSE circuit breakers, exchange outages, or any situation
where you need to override the schedule.

### Setting a halt

```
Cloudflare Dashboard → Workers & Pages → KV → ORACLE_OVERRIDES
```

**Key**: The MIC code, e.g. `XNYS`
**Value** (JSON):
```json
{
  "status": "HALTED",
  "reason": "NYSE circuit breaker L1 triggered",
  "expires": "2026-03-09T20:00:00Z"
}
```

The `expires` field is required. The code reads an entry only while `expires` is a time in the
future: an entry without it, or with a time that does not parse, is ignored and receipts follow the
schedule (corrected in B-490 (3); this line used to say such a halt persists indefinitely). Whether
an entry without `expires` should instead be honoured is listed for the founder's ruling.

Since B-490 (3): write `"origin":"operator"` in every entry you set by hand, as above. The halt
monitor writes `"origin":"monitor"` in its own entries and never overwrites or clears an entry
whose origin is not `monitor`; an entry with no origin is treated as yours. The status may be
`HALTED`, `CLOSED` or `UNKNOWN`; any other status, or another origin, is not signed as an override:
receipts for that MIC are the fail-closed UNKNOWN (DETERMINATION_ERROR) until you fix or delete it.

### Clearing a halt
Delete the key in the KV namespace. The Worker will revert to schedule-based status immediately.

### Via Wrangler CLI (alternative)
```bash
# Set halt
wrangler kv key put --binding ORACLE_OVERRIDES XNYS '{"status":"HALTED","reason":"Circuit breaker","expires":"2026-03-09T20:00:00Z","origin":"operator"}'

# Clear halt
wrangler kv key delete --binding ORACLE_OVERRIDES XNYS
```

### Valid MIC codes: XNYS, XNAS, XBSP, XLON, XPAR, XSWX, XMIL, XHEL, XSTO, XIST, XSAU, XDFM, XJSE, XSHG, XSHE, XHKG, XJPX, XKRX, XBOM, XNSE, XSES, XASX, XNZE

---

## 7. Ed25519 Key Rotation

Keys should be rotated if:
- The private key is compromised
- Annually for good security hygiene
- On sale/transfer of the business

### Step 1: Generate a new keypair
```bash
cd C:/Users/User/headless-oracle-v5
node gen_keys.js
# Outputs: new private key (hex) and public key (hex)
```

### Step 2: Choose a new key ID
Format: `key_YYYY_vN`, e.g. `key_2027_v1`

### Step 3: Update the Worker secret
```bash
wrangler secret put ED25519_PRIVATE_KEY
# Enter the new private key hex
```

### Step 4: Update wrangler.toml
```toml
[vars]
PUBLIC_KEY_ID = "key_2027_v1"   # increment version
```

### Step 5: Update the public key files
- `headless-oracle-web/public/ed25519-public-key.txt` — update with new public key hex
- `headlessoracle.com/llms.txt` — update `public_key` field

### Step 6: Deploy both projects
```bash
cd C:/Users/User/headless-oracle-v5 && wrangler deploy
cd C:/Users/User/headless-oracle-web && npm run deploy
```

### Step 7: Archive old key
Store the old private key in a secure offline location for receipt audit purposes.
Old receipts signed with the old key remain verifiable as long as the old public key is preserved.

---

## 8. Running Tests

```bash
cd C:/Users/User/headless-oracle-v5
npm test
# Runs 691 tests in Miniflare (real Cloudflare Workers runtime)
# All tests must pass before deploying
```

### Test environment setup
Tests require `.dev.vars` in the project root with a **test-only** Ed25519 keypair:
```
ED25519_PRIVATE_KEY=ae0bbb58025719e317bc2eb6e0a31d59f8cd61bcbf011132750a61a1ecd1b872
ED25519_PUBLIC_KEY=f8af78f563e8aa698b35b0b2511cd430a8c4aa6f7960534bb2b7e22d9b4a3fb8
PUBLIC_KEY_ID=key_test_v1
MASTER_API_KEY=test_master_key_local_only
BETA_API_KEYS=test_beta_key_1,test_beta_key_2
```

**These are test-only keys. The production private key is in Cloudflare Secrets and never in the repo.**

### What the tests cover
- All 28 MIC codes return valid receipts with correct structure
- `/v5/demo` returns signed receipt without auth
- `/v5/status` returns 401 without valid API key
- `/v5/status` returns 200 with valid master or beta key
- `/v5/schedule` and `/v5/exchanges` return correct data
- `/v5/keys` returns correct public key
- KV circuit breaker overrides work correctly
- UNKNOWN_MIC returns 400 with correct error
- UUID uniqueness and timestamp freshness

---

## 9. Monitoring and Alerts

### Cloudflare Dashboard
```
Workers & Pages → headless-oracle-v5 → Metrics
```
Shows: requests/sec, error rates, CPU time, response times.

### Setting up email alerts
```
Cloudflare Dashboard → Notifications → Create Notification
Type: Workers Usage (set threshold for 4xx/5xx rate)
```

### Manual health check
```bash
# Should return 200 with signed JSON receipt
curl https://headless-oracle-v5.mmsebenzi-oracle.workers.dev/v5/demo

# Should return 401 (no key)
curl https://headless-oracle-v5.mmsebenzi-oracle.workers.dev/v5/status/XNYS

# Should return list of exchanges
curl https://headless-oracle-v5.mmsebenzi-oracle.workers.dev/v5/exchanges
```

---

## 10. Common Incidents and Fixes

### Incident: Site not updating after code change
**Symptom**: Changes pushed to GitHub but headlessoracle.com shows old version.
**Cause**: Cloudflare Pages uses MANUAL deploy, not git CI.
**Fix**: `cd C:/Users/User/headless-oracle-web && npm run deploy`

### Incident: Worker returning 500 errors
**Symptom**: `/v5/demo` or `/v5/status` returns 500 CRITICAL_FAILURE.
**Cause**: Ed25519 signing failed — likely the `ED25519_PRIVATE_KEY` secret is missing or corrupted.
**Fix**:
```bash
wrangler secret put ED25519_PRIVATE_KEY
# Re-enter the production private key
wrangler deploy
```

### Incident: All tests failing with ORACLE_TIER_1_FAILURE
**Symptom**: Tests crash with "Cannot read properties of undefined (reading 'length')".
**Cause**: `.dev.vars` file is missing or missing the Ed25519 test key.
**Fix**: Ensure `.dev.vars` exists with the test-only keypair (see Section 8).

### Incident: Need to emergency-halt an exchange
**Fix**: Use the KV circuit breaker (Section 6). No redeployment required.

### Incident: A beta user reports their API key stopped working
**Cause**: A `wrangler secret put BETA_API_KEYS` update may have omitted their key.
**Fix**: Re-add their key to the BETA_API_KEYS secret (Section 4).

### Incident: Wrangler CLI not authenticated
**Symptom**: `wrangler deploy` fails with auth error.
**Fix**: `wrangler login` — opens browser for Cloudflare OAuth.

---

## 11. Credentials Reference

**IMPORTANT**: This section lists WHERE credentials are stored, not the credentials themselves.
Actual secret values are stored in Cloudflare Secrets and in a secure offline record.

| Credential            | Location                                        | Notes                              |
|-----------------------|-------------------------------------------------|------------------------------------|
| `ED25519_PRIVATE_KEY` | Cloudflare Secrets (headless-oracle-v5)         | Production signing key — never in repo |
| `WITNESS_LOG_PRIVATE_KEY` | Cloudflare Secrets only; no copy exists     | Witness log receipts and batch statements, nothing else (section 12) |
| Next witness key      | Offline, two copies in two places               | Its SHA-256 is pinned in the chirindo package |
| `MASTER_API_KEY`      | Cloudflare Secrets (headless-oracle-v5)         | Full /v5/status access             |
| `BETA_API_KEYS`       | Cloudflare Secrets (headless-oracle-v5)         | Comma-separated list of beta keys  |
| Cloudflare account    | cloudflare.com — login via email                | See handover document              |
| GitHub repos          | github.com/LembaGang                           | Two repos: v5 and web              |
| Domain (headlessoracle.com) | Cloudflare Domains (same account)        | DNS + Pages routing managed here   |
| Production keypair PEM | `C:/Users/User/headless-oracle-v5/oracle_private_key_v1.pem` | KEEP SECURE — offline backup |

### Quick production key reference
- **Public key (hex)**: `03dc27993a2c90856cdeb45e228ac065f18f69f0933c917b2336c1e75712f178`
- **Key ID**: `key_2026_v1`
- **Algorithm**: Ed25519 (PKCS#8 PEM on disk, hex in Cloudflare Secret)

---

## 12. The Witness's Own Signing Key

Receipts of witness logs (`session_id` begins with `wl1-`) and all batch statements are signed by
a key used for nothing else. Section 7 is about the other key and does not apply here: this one is
never replaced, it is handed over by a signed statement. Rules: `keys` in `GET /v1/witness/spec`.

### Making it, once
1. Actions > "Make the witness signing key (on demand, once)" > run on `main` with `witness-key`.
   It stores `WITNESS_LOG_PRIVATE_KEY` and `WITNESS_LOG_KEY_ID` and prints the public half. It makes
   a new version of the live worker with the same code. It refuses if the key exists.
2. Give the public half and the id to the chirindo release, which pins both.
3. In the summary of the deploy, read the answer to "Sessions named wl<digit>" before anybody records a log.
4. After the deploy, compare the key with `GET https://headlessoracle.com/v1/witness/keys`.

It can be thrown away and made again only before that deploy: delete both secrets and run the workflow
again. The first batch is made within ten minutes of the deploy and holds every older receipt, so with
another key `chirindo witness batches` would say BROKEN at batch 1, for ever. From then on only "Changing
it" below, with the pledged key.

`deploy.yml` refuses while either secret is missing or the pledge below is empty.
Without the key the worker answers posts of such logs with 503 `witness_key_unconfigured` and makes no
batch; the watchdog names `watchdog_witness_anchors`. Everything else works.

### The next key, before anybody installs a client
The founder makes it alone, in a PowerShell window of his own and never in an AI session, with chirindo's
`scripts/witness-reserve-words.mjs new`: 24 words of BIP-39's list, written on paper and typed back. They are
the key's 32 bytes and a checksum, no wallet. Two papers lie in two buildings, and the script's `check` with
the line below has passed from each of them before a client is released. Its SHA-256, the `sha256:` line that the
script prints, goes to two places that must agree: the chirindo package, and `WITNESS_FIRST_PLEDGE_SHA256` in
`wrangler.toml`. That value never changes afterwards: each handover carries the pledge for the key after it.
(`scripts/witness-next-key.mjs` makes the same as a file for two USB sticks; the file's `private_key_hex` is
what step 2 below wants.)

### Changing it: planned, lost or stolen
1. Offline, make the key that comes after the next one and take its SHA-256. Never use a key again: a
   pledge for one that is or was in use is refused. An id has only letters, digits, `_`, `.` and `-`.
2. `npm run wrangler:guarded -- secret put WITNESS_LOG_NEXT_PRIVATE_KEY`: the next key's seed, 64 lowercase hex.
   From paper the founder does it, in PowerShell, in a clone of this repository, with the pledge of the key in use:
   ```powershell
   npm.cmd run wrangler:guarded -- secret list
   Set-PSReadLineOption -HistorySaveStyle SaveNothing; $OutputEncoding=[Text.Encoding]::ASCII
   node <chirindo>\scripts\witness-reserve-words.mjs recover sha256:<pledge> | npm.cmd run wrangler:guarded -- secret put WITNESS_LOG_NEXT_PRIVATE_KEY
   npm.cmd run wrangler:guarded -- secret list
   ```
   The first line shows that the token works. One wrong or unreadable word is found by itself. It is stored only
   if wrangler said "Success! Uploaded secret" and the last line lists the name. The script also prints the
   public half: that is `to_key` in step 3.
3. In `wrangler.toml` `[vars]`, then deploy (reason: `planned`, `key_lost` or `key_stolen`):
   ```toml
   WITNESS_KEY_CHANGE = '{"from_key_id":"witness_2026_v1","from_key":"<hex>","to_key_id":"witness_2027_v1","to_key":"<hex>","reason":"planned","next_key_sha256":"sha256:<hex>"}'
   ```
   For `key_stolen` go through "The day the key is stolen" below first: it gives one member more, `last_batch`.
4. The batch job does the rest within ten minutes, or later while receipts still wait for a batch
   (`planned` only). It names the last batch, signs with both keys (`planned`) or the new one, checks
   the statement as a verifier would and stores it. After `key_lost` and `key_stolen` the old key
   signs nothing from the deploy on, so logs get 503 until then. If something is wrong nothing changes:
   the log line `WITNESS_ANCHOR_ERROR` says what, and the watchdog names the change as not made yet.
5. See the handover at `/v1/witness/keys`. Put it into the chirindo package and the public repository.
6. Tidy up, in any order: put the new seed into `WITNESS_LOG_PRIVATE_KEY` and its id into
   `WITNESS_LOG_KEY_ID`, delete `WITNESS_LOG_NEXT_PRIVATE_KEY`, take `WITNESS_KEY_CHANGE` out.

### The day the key is stolen
The handover vouches for every batch up to the one it names, so you check them first.
1. Stop the key: `npm run wrangler:guarded -- secret delete WITNESS_LOG_PRIVATE_KEY`. Logs get 503 and no
   batch is made from then on; the rest works. If the thief came in through Cloudflare or GitHub, close
   that first: change the tokens and passwords, or the new key is theirs too.
2. Check the batches. This only reads:
   ```bash
   node scripts/witness-batch-check.mjs --since <a time before the theft, 2027-03-01T00:00:00Z> --key <public half of the stolen key>
   ```
   Then look in the worker's log: each genuine batch has a line `WITNESS_ANCHOR_RUN` with its number.
   The check can't tell a false batch that fits in every way, made by a thief who could write to the
   store. The log line can, and so can a Bitcoin proof from before the theft.
3. **"All pass", and the log agrees:** note the number it prints as `last_batch`.
   **"DOES NOT PASS", or a batch without a log line:** put the last good number into this, run it, and check again:
   ```bash
   npm run wrangler:guarded -- d1 execute chirindo_witness --remote --command "$(sed 's/LAST_GENUINE/412/g' scripts/witness-set-aside-batches.sql)"
   ```
   **"DATED WRONG":** somebody wrote a receipt into the store. Stop here. The new key would vouch for
   it with its next batch. There is no ready command for this: work it out row by row first.
4. Go through "Changing it" from step 1, with `"reason":"key_stolen"` and `"last_batch":"412"` in `WITNESS_KEY_CHANGE`.
   The job signs nothing without that number, or when the store's newest batch is another one.

Never put the witness store back to an earlier time (D1 Time Travel). The witness would forget what it
signed and could sign a second version of a log.
