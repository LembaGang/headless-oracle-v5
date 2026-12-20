// Pure check behind scripts/deploy-token-expiry.mjs and
// .github/workflows/deploy-token-expiry.yml (queue row L-13). No Node imports, so
// the workers test suite can import it (test/l13_deploy_token_expiry.spec.ts).
//
// Why: the cloud deploy (.github/workflows/deploy.yml) runs on a Cloudflare token
// stored as the repository secret CLOUDFLARE_API_TOKEN. That token expires
// (ho-github-deploy-2026-12-20 expires 2027-03-20). The day it does, the cloud
// deploy stops working and the only way to deploy is the founder's laptop again.
// This check goes red three weeks before that, so the token is rolled in time.
//
// One Cloudflare call: GET /client/v4/user/tokens/verify, the same call the deploy
// guard (scripts/cf-token-guard-core.mjs) makes. Its result carries
// { id, status, expires_on, not_before }; expires_on is only present when the
// token was created with an end date (Cloudflare API reference, User > Tokens >
// Verify Token). A token with no expires_on is reported as UNKNOWN expiry and
// fails, because the deploy token is meant to have one.
//
// Every refusal is fail-closed, and no message ever contains a token value: only
// the token id (not a secret), the status and dates.

import { checkCloudflareToken } from './cf-token-guard-core.mjs';

/** Days before expiry at which the check goes red. */
export const WARN_DAYS = 21;

const DAY_MS = 86_400_000;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** The verify call, as deploy.yml makes it. Returns { httpStatus, body }. */
export async function cloudflareVerify(token) {
	const r = await fetch('https://api.cloudflare.com/client/v4/user/tokens/verify', {
		headers: { authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(15000),
	});
	let body = null;
	try {
		body = await r.json();
	} catch {
		body = null;
	}
	return { httpStatus: r.status, body };
}

/**
 * @param {{ env: Record<string, string | undefined>, expectedId: string,
 *   verify: (token: string) => Promise<{ httpStatus: number, body: any }>,
 *   now?: Date, warnDays?: number }} args
 * @returns {Promise<{ ok: boolean, code: string, message: string, tokenId?: string,
 *   expiresOn?: string, daysLeft?: number }>}
 */
export async function checkDeployTokenExpiry({ env, expectedId, verify, now = new Date(), warnDays = WARN_DAYS }) {
	if (!expectedId || !/^[0-9a-f]{32}$/.test(expectedId)) {
		return { ok: false, code: 'EXPECTED_ID_MISSING', message: 'the Actions variable CLOUDFLARE_DEPLOY_TOKEN_ID is missing or not a 32-hex token id' };
	}

	// Reuse the deploy guard's checks (token set, verifies, pinned id, active) and
	// keep the one verify response it was given, so expiry costs no second call.
	let seen = null;
	const capture = async (token) => {
		seen = await verify(token);
		return seen;
	};
	const guard = await checkCloudflareToken({ env, expectedId, verify: capture });
	if (!guard.ok) {
		return { ok: false, code: guard.code, message: guard.message };
	}

	const result = seen && seen.body ? seen.body.result : null;
	const raw = result ? result.expires_on : undefined;
	if (typeof raw !== 'string' || !ISO_UTC.test(raw) || !Number.isFinite(Date.parse(raw))) {
		return {
			ok: false,
			code: 'EXPIRY_UNKNOWN',
			tokenId: guard.tokenId,
			message: `token ${guard.tokenId} is active, but Cloudflare's verify response gives no readable expires_on, so its expiry date is unknown`,
		};
	}

	const expiresAt = Date.parse(raw);
	const msLeft = expiresAt - now.getTime();
	const daysLeft = Math.floor(msLeft / DAY_MS);
	const base = { tokenId: guard.tokenId, expiresOn: raw, daysLeft };
	if (msLeft <= 0) {
		return { ok: false, code: 'TOKEN_EXPIRED', ...base, message: `token ${guard.tokenId} expired on ${raw}; cloud deploys cannot run until a new token is stored` };
	}
	if (msLeft < warnDays * DAY_MS) {
		return {
			ok: false,
			code: 'EXPIRES_SOON',
			...base,
			message: `token ${guard.tokenId} expires on ${raw}, in ${daysLeft} day(s), within the ${warnDays}-day warning window; roll it and update the secret CLOUDFLARE_API_TOKEN and the variable CLOUDFLARE_DEPLOY_TOKEN_ID`,
		};
	}
	return { ok: true, code: 'OK', ...base, message: `token ${guard.tokenId} is active and pinned; expires on ${raw}, in ${daysLeft} days` };
}
