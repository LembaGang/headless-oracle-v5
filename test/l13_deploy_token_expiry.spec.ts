// L-13: the weekly check that the cloud deploy token is active, pinned, and more
// than 21 days from expiry (scripts/deploy-token-expiry-core.mjs, run by
// .github/workflows/deploy-token-expiry.yml). Fixtures are Cloudflare's
// GET /user/tokens/verify response shape: { success, result: { id, status,
// expires_on, not_before }, errors }.
import { describe, it, expect } from 'vitest';
import { checkDeployTokenExpiry, WARN_DAYS } from '../scripts/deploy-token-expiry-core.mjs';

const PIN = '869d6ea95053a0a38fd9ae87c242099c';
const TOKEN = 'deploy-token-value-under-test-0001';
const NOW = new Date('2027-01-04T07:13:00Z');
const DAY = 86_400_000;

type R = { ok: boolean; code: string; message: string; tokenId?: string; expiresOn?: string; daysLeft?: number };

function verifyWith(result: Record<string, unknown> | null, httpStatus = 200) {
	const calls: string[] = [];
	const verify = async (token: string) => {
		calls.push(token);
		return {
			httpStatus,
			body: result ? { success: true, result, errors: [] } : { success: false, result: null, errors: [{ code: 1000, message: 'Invalid API Token' }] },
		};
	};
	return { verify, calls };
}

const expiringIn = (days: number) => new Date(NOW.getTime() + days * DAY).toISOString().replace(/\.000Z$/, 'Z');

async function run(result: Record<string, unknown> | null, opts: { httpStatus?: number; env?: Record<string, string>; pin?: string } = {}) {
	const { verify, calls } = verifyWith(result, opts.httpStatus);
	const r: R = await checkDeployTokenExpiry({
		env: opts.env ?? { CLOUDFLARE_API_TOKEN: TOKEN },
		expectedId: opts.pin ?? PIN,
		verify,
		now: NOW,
	});
	// No outcome ever carries the token value.
	expect(JSON.stringify(r)).not.toContain(TOKEN);
	return { r, calls };
}

describe('L-13 deploy token expiry: passes', () => {
	it('with 30 days left, making exactly one verify call', async () => {
		const exp = expiringIn(30);
		const { r, calls } = await run({ id: PIN, status: 'active', expires_on: exp, not_before: '2026-12-20T00:00:00Z' });
		expect(r.ok).toBe(true);
		expect(r.code).toBe('OK');
		expect(r.daysLeft).toBe(30);
		expect(r.expiresOn).toBe(exp);
		expect(calls).toEqual([TOKEN]);
	});

	it('for the real token on its first Monday run (expires 2027-03-20)', async () => {
		const { r } = await run({ id: PIN, status: 'active', expires_on: '2027-03-20T00:00:00Z' });
		expect(r.ok).toBe(true);
		expect(r.daysLeft).toBe(74);
	});
});

describe('L-13 deploy token expiry: fails', () => {
	it('with 20 days left (inside the 21-day window)', async () => {
		expect(WARN_DAYS).toBe(21);
		const { r } = await run({ id: PIN, status: 'active', expires_on: expiringIn(20) });
		expect(r.ok).toBe(false);
		expect(r.code).toBe('EXPIRES_SOON');
		expect(r.daysLeft).toBe(20);
	});

	it('one second inside 21 days, but not at exactly 21 days', async () => {
		const inside = await run({ id: PIN, status: 'active', expires_on: new Date(NOW.getTime() + 21 * DAY - 1000).toISOString() });
		expect(inside.r.code).toBe('EXPIRES_SOON');
		const edge = await run({ id: PIN, status: 'active', expires_on: expiringIn(21) });
		expect(edge.r.ok).toBe(true);
	});

	it('when expires_on has already passed', async () => {
		const { r } = await run({ id: PIN, status: 'active', expires_on: expiringIn(-1) });
		expect(r.ok).toBe(false);
		expect(r.code).toBe('TOKEN_EXPIRED');
	});

	it('when Cloudflare reports the token status as expired', async () => {
		const { r } = await run({ id: PIN, status: 'expired', expires_on: expiringIn(-1) });
		expect(r.ok).toBe(false);
		expect(r.code).toBe('TOKEN_NOT_ACTIVE');
	});

	it('when expires_on is missing (expiry unknown)', async () => {
		const { r } = await run({ id: PIN, status: 'active' });
		expect(r.ok).toBe(false);
		expect(r.code).toBe('EXPIRY_UNKNOWN');
	});

	it('when expires_on is not a readable UTC timestamp', async () => {
		for (const bad of ['', 'soon', '2027-03-20', 1789862400, null]) {
			const { r } = await run({ id: PIN, status: 'active', expires_on: bad });
			expect(r.code).toBe('EXPIRY_UNKNOWN');
		}
	});

	it('when the token verifies to a different id than the pin', async () => {
		const { r } = await run({ id: 'ffffffffffffffffffffffffffffffff', status: 'active', expires_on: expiringIn(60) });
		expect(r.ok).toBe(false);
		expect(r.code).toBe('TOKEN_ID_MISMATCH');
	});

	it('when Cloudflare rejects the token (invalid)', async () => {
		const { r } = await run(null, { httpStatus: 401 });
		expect(r.ok).toBe(false);
		expect(r.code).toBe('VERIFY_FAILED');
	});

	it('when the verify call itself throws', async () => {
		const verify = async () => {
			throw new Error('network down');
		};
		const r: R = await checkDeployTokenExpiry({ env: { CLOUDFLARE_API_TOKEN: TOKEN }, expectedId: PIN, verify, now: NOW });
		expect(r.ok).toBe(false);
		expect(r.code).toBe('VERIFY_FAILED');
	});

	it('when the secret is not set, without calling verify', async () => {
		const { r, calls } = await run({ id: PIN, status: 'active', expires_on: expiringIn(60) }, { env: {} });
		expect(r.code).toBe('TOKEN_MISSING');
		expect(calls.length).toBe(0);
	});

	it('when the pin variable is missing or malformed, without calling verify', async () => {
		for (const pin of ['', 'not-a-token-id']) {
			const { r, calls } = await run({ id: PIN, status: 'active', expires_on: expiringIn(60) }, { pin });
			expect(r.code).toBe('EXPECTED_ID_MISSING');
			expect(r.message).toContain('CLOUDFLARE_DEPLOY_TOKEN_ID');
			expect(calls.length).toBe(0);
		}
	});
});
