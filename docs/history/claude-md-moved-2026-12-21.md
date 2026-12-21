# CLAUDE.md sections moved on 2026-12-21

Moved verbatim from `CLAUDE.md` "Current State" because the always-loaded memory total
was at 150,601 of its 150,000-character limit on main at `45e5a10`. Nothing below was
edited; the pointer left behind keeps what is still open.

- **2026-10-04 (evening): H3a–H3d.** Live **`259a8bdb-d718-408a-88b9-7ccc3b3562bb`**
  (20:21:16Z, from `acaf3aa`, read from `npx wrangler deployments list`; B-115 exit 1
  after the upload, routes unchanged), replacing `306e1bfe…` (17:22:53Z: H3a `36788a2`,
  H3b `a4f3abd`, H3c `660a241`). Suite **1589 → 1634**; `tests_passing` 1634 live.
  - H3a: llms.txt, llms-full.txt, AGENTS.md, SKILL.md, agent.json, both MCP cards and
    initialize lead with Chirindo/Witness; `/v5/pricing` gains `witness_free`,
    `evidence_starter`, `evidence`; the three openapi witness operations carry a
    `servers` override to api.headlessoracle.com because the apex `/v1/witness/*` route
    was never created (B-115); the trial/free-limit 402 recommends x402 first; robots.txt
    has `Content-Signal` in every group. H3b corrected the Chirindo summary.
  - H3c/H3d: SKILL.md, llms-full.txt, openapi.json and the buy text promise no email.
    Paid keys: `/v5/claim`, else write to mike@ with the Paddle txn ID.
    `/v5/keys/request` only emails and says "currently unreliable"; `/v5/keys/instant`,
    `/v5/sandbox` and `/v5/x402/mint` return the key in the response. Still saying
    "via email", outside H3d: `/auth.md`, `/v5/pricing` sandbox/free descriptions,
    `buildUpgradePaths`.
  - **Open**: buyer email failing (Resend team mismatch, below); apex witness route; the
    402 `Link rel="payment"` still points at `/v5/keys/instant` (founder decision). npm
    chirindo 0.5.0 (witness commands) published 2026-10-08.
- **2026-10-05: H4a, the agent front door.** Live **`7b3bbfe5-93a9-4466-a0a6-e2cf0d466dd0`** (10:21:06Z, from `f2078ca`; B-115 exit 1 after the upload, routes unchanged). Suite
  **1635 → 1667**. From the Lead's 7-day traffic analysis.
  - **`/.well-known/agent-card.json`** is still 404 and still no card; the body is
    now `A2A_NOT_IMPLEMENTED` with the MCP, llms.txt and openapi URLs.
    **`/.well-known/agent.json`** has no top-level `url` (A2A clients POSTed JSON-RPC
    to it: 5,115 x 405 on `POST /`); `homepage` and an `interfaces` array (MCP
    streamable-http at api.headlessoracle.com/mcp, OpenAPI) replace it. Its
    `mcp.tools` now derives from `MCP_TOOLS` (it said 3 while `tools/list` served 4).
  - **Aliases**: `/.well-known/x402` = `/.well-known/x402.json`, which now lists
    `/v5/status/x402`; `/health` = `/v5/health` and `/favicon.ico` = 204 on api. only.
  - **OAuth**: `/.well-known/oauth-protected-resource/mcp` (RFC 9728, `resource` is
    `https://<host>/mcp`); `/.well-known/oauth-authorization-server/oauth` and
    `/.well-known/openid-configuration/oauth` serve the RFC 8414 document (issuer is
    the `/oauth` form). `/mcp` needs no auth and never answers 401.
  - **`MCP_USE`** log line per JSON-RPC message (`mcpUseLogLines`): method, tool name
    on `tools/call`, client name/version on `initialize`, offered protocolVersion,
    host, status. Never arguments, ids, tokens or IPs.
  - **`POST /v5/checkout` must name a plan**: absent is **400 `PLAN_REQUIRED`** (it
    used to mean Builder), and every checkout 400 carries `plans` with prices. The
    legacy `?type=` query still names a plan. This supersedes the B-144/B-169
    "absent means Builder" rule below.
  - **Witness**: every 4xx carries `docs` = the witness spec; the anonymous-cap 503
    and a key's 429 `quota_exceeded` carry an `upgrade` object (both Evidence plans,
    prices, daily limits, the exact checkout call). Spec text says so (still
    `witness-spec/0.5`: additive members).
  - **Leads**: `/skill.md`, `ai-plugin.json` and openapi `info.description` open with
    `CHIRINDO_LEAD` (the `/llms.txt` summary plus the spec's limits);
    `get_payment_options` returns `chirindo_witness`; `/v5/pricing` has an
    `evidence_pilot` tier with the `/pricing` sentence verbatim; every openapi
    operation has a derived `operationId` (`openapiOperationId`).
  - **Test guard**: the suite fails on a non-ASCII header in any 2xx or 402. None
    found; the em-dash warnings were Miniflare's `MF-Vitest-Source` header.
  - **Routes (2026-10-08)**: `headlessoracle.com/mcp*` (was exact-path, so `HEAD
    /mcp?<query>` monitor probes got Pages 404s) and apex `/health` added. `POST /` is
    deliberately not routed: an apex `/` route would put every homepage load through the
    worker (Workers FREE, 100k req/day).
