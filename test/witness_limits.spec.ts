import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as ed from '@noble/ed25519';
import worker, { deleteOldWitnessUsage, clearWitnessSchemaCache, ensureWitnessSchema, clearApiKeyCache, submitHoRecordCheckpoint, witnessAddressHash, witnessAddressReads, witnessClientKey, witnessNetworks, witnessSql } from '../src';

// The free witness service's limits (witness-spec/0.7 submit.daily_cap): per log key, per
// client address, on new keys, and over everybody. Keys are made on each run; addresses
// are from the documentation ranges.

const PATH = '/v1/witness/checkpoints';
const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sortedJson = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
const sha = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));

type Limiter = { limit: (o: { key: string }) => Promise<{ success: boolean }> };
const allow: Limiter = { limit: async () => ({ success: true }) };
const testEnv: Record<string, unknown> = { ...(env as unknown as Record<string, unknown>), WITNESS_POST_RL: allow, WITNESS_GET_RL: allow, WITNESS_ACCT_RL: allow };
const asEnv = testEnv as unknown as typeof env;
const db = () => env.WITNESS_DB!;
const today = () => new Date().toISOString().slice(0, 10);

interface Identity { sk: Uint8Array; x: string; kid: string }
async function makeIdentity(): Promise<Identity> {
	const sk = ed.utils.randomSecretKey();
	const x = b64u(await ed.getPublicKeyAsync(sk));
	return { sk, x, kid: b64u(await sha(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)) };
}
const jwk = (id: Identity) => ({ kty: 'OKP', crv: 'Ed25519', x: id.x });
async function checkpoint(id: Identity, count: number, session = 'limits') {
	const unsigned = { v: 'evidence.action/1', type: 'checkpoint', session_id: session, count, last_entry_hash: `sha256:${hex(await sha(`${session} ${count}`))}`, ts: '2026-12-23T00:00:00.000Z', kid: id.kid };
	return { ...unsigned, sig: b64u(await ed.signAsync(enc.encode(sortedJson(unsigned)), id.sk)) };
}
async function send(id: Identity, count: number, ip: string | null, x: { headers?: Record<string, string>; env?: Record<string, unknown>; session?: string } = {}) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`http://example.com${PATH}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(ip ? { 'CF-Connecting-IP': ip } : {}), ...x.headers },
		body: JSON.stringify({ checkpoint: await checkpoint(id, count, x.session), public_key_jwk: jwk(id) }),
	}), (x.env ?? testEnv) as unknown as typeof env, ctx);
	await waitOnExecutionContext(ctx);
	return { status: res.status, body: await res.json() as Record<string, any>, headers: res.headers };
}
// A key this witness knew before today: one receipt from an earlier day.
async function knownIdentity(): Promise<Identity> {
	const id = await makeIdentity();
	await db().prepare(`INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at) VALUES (?, 'before', 1, 'h', '{}', ?, 'x', '2026-12-01T23:59:59.999Z', 'false', '{}', 'x')`)
		.bind(id.kid, `sha256:${id.kid}`).run();
	return id;
}
const set = (pool: string, n: number) => db().prepare('INSERT INTO witness_usage (day, pool, n) VALUES (?, ?, ?) ON CONFLICT (day, pool) DO UPDATE SET n = excluded.n').bind(today(), pool, n).run();
const usage = async () => Object.fromEntries((await db().prepare('SELECT pool, n FROM witness_usage ORDER BY pool').all<{ pool: string; n: number }>()).results.map((r) => [r.pool, r.n]));
const stored = async () => (await db().prepare("SELECT count(*) AS c FROM witness_checkpoints WHERE session_id != 'before'").first<{ c: number }>())!.c;
const hash = (ip: string) => witnessAddressHash(asEnv, today(), ip);

beforeEach(async () => {
	clearWitnessSchemaCache();
	clearApiKeyCache();
	await ensureWitnessSchema(asEnv);
	for (const t of ['witness_checkpoints', 'witness_usage', 'witness_anchors', 'witness_anchor_ots']) await db().prepare(`DELETE FROM ${t}`).run();
});
afterEach(() => vi.restoreAllMocks());

const secondsToMidnight = () => { const t = new Date(); return (Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + 1) - t.getTime()) / 1000; };
function isRefusal(r: Awaited<ReturnType<typeof send>>, limit: string, status = 429) {
	expect([r.status, r.body.error, r.body.limit]).toEqual([status, status === 429 ? 'quota_exceeded' : 'witness_unavailable', limit]);
	expect(Math.abs(Number(r.headers.get('Retry-After')) - secondsToMidnight())).toBeLessThanOrEqual(5);
	expect(r.body.retry_after_seconds).toBe(Number(r.headers.get('Retry-After')));
	expect(r.body.upgrade.plans).toHaveLength(2);
	expect(r.body.reason).toBe(status === 503 ? 'daily_limit' : undefined);
}

describe('witness limits: one address', () => {
	it('has 1,200 a day over all its log keys; the next is 429, another address is not touched', async () => {
		const [a, b, c] = [await knownIdentity(), await knownIdentity(), await knownIdentity()];
		await set(`addr:${await hash('203.0.113.5')}`, 1199);
		expect((await send(a, 1, '203.0.113.5')).status).toBe(201);
		isRefusal(await send(b, 1, '203.0.113.5'), 'address');
		expect((await send(b, 1, '203.0.113.6')).status).toBe(201);
		expect((await send(c, 1, '203.0.113.6')).status).toBe(201);
		expect(await usage()).toMatchObject({ [`addr:${await hash('203.0.113.5')}`]: 1200, [`addr:${await hash('203.0.113.6')}`]: 2, anon: 3 });
	});

	it('may bring 30 new log keys a day; keys the witness knows go on, and are not counted as new', async () => {
		const ids = await Promise.all(Array.from({ length: 31 }, makeIdentity));
		for (const id of ids.slice(0, 30)) expect((await send(id, 1, '203.0.113.7')).status).toBe(201);
		const before = [await usage(), await stored()];
		isRefusal(await send(ids[30], 1, '203.0.113.7'), 'new_keys_per_address');
		expect([await usage(), await stored()]).toEqual(before);
		expect((await send(ids[0], 2, '203.0.113.7')).status).toBe(201);
		const known = await knownIdentity();
		expect((await send(known, 1, '203.0.113.7')).status).toBe(201);
		expect((await send(ids[30], 1, '203.0.113.8')).status).toBe(201);
		const u = await usage();
		expect([u[`new:${await hash('203.0.113.7')}`], u[`new:${await hash('203.0.113.8')}`], u['new-keys'], u.anon]).toEqual([30, 1, 32, 33]);
		expect(u[`first:${known.kid}`]).toBeUndefined();
	});

	// CHANGED (round 3): the /56 and the /48 around a /64 are counted too.
	it('is an IPv6 /64, or the IPv4 address an IPv4-mapped one names; X-Original-IP is not read', async () => {
		const id = await knownIdentity();
		for (const [n, ip] of ['2001:db8:1:2::1', '2001:0db8:0001:0002:ffff:0:0:9', '2001:db8:1:3::1', '198.51.100.4', '::ffff:198.51.100.4'].entries()) {
			expect((await send(id, n + 1, ip, { headers: { 'X-Original-IP': `10.0.0.${n}` } })).status).toBe(201);
		}
		const u = await usage();
		expect([u[`addr:${await hash('2001:db8:1:2::/64')}`], u[`addr:${await hash('2001:db8:1:3::/64')}`], u[`addr:${await hash('198.51.100.4')}`]]).toEqual([2, 1, 2]);
		expect([u[`addr:${await hash('2001:db8:1:0::/56')}`], u[`addr:${await hash('2001:db8:1::/48')}`]]).toEqual([3, 3]);
		expect(Object.keys(u).filter((p) => p.startsWith('addr:'))).toHaveLength(5);
	});

	it('requests without CF-Connecting-IP share one address and its limits', async () => {
		const [a, b] = [await knownIdentity(), await knownIdentity()];
		await set(`addr:${await hash('none')}`, 1199);
		expect((await send(a, 1, null)).status).toBe(201);
		isRefusal(await send(b, 1, null, { headers: { 'X-Original-IP': '10.0.0.1' } }), 'address');
	});

	it('is stored only as a keyed hash that changes daily, and is in no table and no log line', async () => {
		const lines: string[] = [];
		for (const m of ['log', 'error', 'warn', 'info'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
		const id = await knownIdentity();
		await set(`addr:${await hash('203.0.113.9')}`, 1199);
		await send(id, 1, '203.0.113.9');
		await send(id, 2, '203.0.113.9');
		await set('anon', 5000);
		await send(id, 3, '203.0.113.10');
		await send(id, 3, '2001:db8:aa:bb::7');
		const dump = JSON.stringify([(await db().prepare('SELECT * FROM witness_usage').all()).results, (await db().prepare('SELECT * FROM witness_checkpoints').all()).results, lines]);
		expect(dump).toContain(`addr:${await hash('203.0.113.9')}`);
		expect(lines.join()).toContain('WITNESS_DAILY_CAP_REACHED');
		expect(dump).not.toMatch(/203\.0\.113|2001:db8:aa/);
		// Another day, another address or another key: another hash.
		const h = await hash('203.0.113.9');
		expect(h).toMatch(/^[0-9a-f]{32}$/);
		const others = [await witnessAddressHash(asEnv, '2026-12-24', '203.0.113.9'), await hash('203.0.113.10'), await witnessAddressHash({ ...asEnv, ED25519_PRIVATE_KEY: 'ab'.repeat(32) }, today(), '203.0.113.9')];
		expect(new Set([h, ...others]).size).toBe(4);
	});
});

describe('witness limits: the networks around an IPv6 address', () => {
	it('are its /56 and its /48; an IPv4 address and anything unreadable have none', () => {
		expect(witnessNetworks(witnessClientKey('2001:0db8:0077:12fe:1::9'))).toEqual(['2001:db8:77:1200::/56', '2001:db8:77::/48']);
		expect(witnessNetworks(witnessClientKey('2001:db8:77:fe::1'))).toEqual(['2001:db8:77:0::/56', '2001:db8:77::/48']);
		expect(witnessNetworks(witnessClientKey('::1'))).toEqual(['0:0:0:0::/56', '0:0:0::/48']);
		for (const ip of ['203.0.113.5', '::ffff:203.0.113.5', '1:2:3', null, '']) expect(witnessNetworks(witnessClientKey(ip)), String(ip)).toEqual([null, null]);
	});

	it('have 1,500 a day for a /56 and 1,800 for a /48, however many /64s send; another /48 and IPv4 are not touched', async () => {
		const id = await knownIdentity();
		const [net56, net48] = [`addr:${await hash('2001:db8:77:1200::/56')}`, `addr:${await hash('2001:db8:77::/48')}`];
		await set(net56, 1499);
		await set(net48, 1798);
		expect((await send(id, 1, '2001:db8:77:1201::1')).status).toBe(201);
		const before = await usage();
		const refused = await send(id, 2, '2001:db8:77:1202::1');
		isRefusal(refused, 'network');
		expect(refused.body.message).toContain('the next receipt covers it');
		expect(await usage()).toEqual(before);
		expect((await send(id, 2, '2001:db8:77:1301::1')).status).toBe(201);
		for (const forget of [true, false]) {
			if (forget) clearWitnessSchemaCache();
			isRefusal(await send(await knownIdentity(), 1, '2001:db8:77:ff00::1'), 'network');
		}
		expect((await send(id, 3, '2001:db8:78:1201::1')).status).toBe(201);
		expect((await send(id, 4, '203.0.113.50')).status).toBe(201);
		expect(await usage()).toMatchObject({ [net56]: 1500, [net48]: 1800, anon: 4 });
	});

	it('once full, are refused from memory: another /64 of them costs no statement that counts', async () => {
		const counting: string[] = [];
		const store = { prepare: (q: string) => { if (/^\s*WITH k\(age\)|FROM witness_usage/.test(q)) counting.push(q); return db().prepare(q); } };
		for (const [net, cap, others] of [['2001:db8:7c:1200::/56', 1500, '2001:db8:7c:12'], ['2001:db8:7c::/48', 1800, '2001:db8:7c:ff']] as const) {
			await db().prepare('DELETE FROM witness_usage').run();
			clearWitnessSchemaCache();
			await set(`addr:${await hash(net)}`, cap);
			isRefusal(await send(await knownIdentity(), 1, `${others}01::1`, { env: { ...testEnv, WITNESS_DB: store } }), 'network');
			expect(counting.length, net).toBeGreaterThan(0);
			counting.length = 0;
			for (const last of ['02', '03']) isRefusal(await send(await knownIdentity(), 1, `${others}${last}::1`, { env: { ...testEnv, WITNESS_DB: store } }), 'network');
			expect(counting, net).toEqual([]);
		}
	});

	// Review round 2, fault 12: 84 /64s of one /48 used up the day for every new log.
	it('one /48 may bring 60 new log keys a day; a key the witness knows goes on', async () => {
		const got: Awaited<ReturnType<typeof send>>[] = [];
		for (let net = 0; net < 3; net++) for (let i = 0; i < 25; i++) got.push(await send(await makeIdentity(), 1, `2001:db8:79:${net}00::1`));
		expect(got.map((r) => r.status)).toEqual([...Array(60).fill(201), ...Array(15).fill(429)]);
		isRefusal(got[74], 'new_keys_per_network');
		expect((await send(await knownIdentity(), 1, '2001:db8:79:300::1')).status).toBe(201);
		expect((await send(await makeIdentity(), 1, '2001:db8:7a::1')).status).toBe(201);
	});

	it('are stored as keyed hashes only', async () => {
		await send(await makeIdentity(), 1, '2001:db8:7b:1234::1');
		const pools = Object.keys(await usage()).filter((p) => /^(addr|new):/.test(p));
		expect(pools).toHaveLength(5);
		for (const p of pools) expect(p).toMatch(/^(addr|new):[0-9a-f]{32}$/);
	});
});

describe('witness limits: over everybody', () => {
	it('keys of the last 7 days have at most 3,500 of the 5,000 with today\'s; the rest is kept for older ones', async () => {
		const ip = '203.0.113.26';
		const day = (ago: number) => new Date(Date.parse(today()) - ago * 86_400_000).toISOString();
		const seen = async (at: string) => { const id = await knownIdentity(); await db().prepare('UPDATE witness_checkpoints SET received_at = ? WHERE kid = ?').bind(at, id.kid).run(); return id; };
		const [yesterday, week, older] = [await seen(day(1)), await seen(day(7)), await seen(new Date(Date.parse(day(7)) - 1).toISOString())];
		const early = await makeIdentity();
		expect((await send(early, 1, ip)).status).toBe(201);
		expect((await send(yesterday, 1, ip)).status).toBe(201);
		expect((await send(week, 1, ip)).status).toBe(201);
		expect((await send(older, 1, ip)).status).toBe(201);
		expect(await usage()).toMatchObject({ 'new-keys': 1, 'recent-keys': 2, anon: 4 });
		await set('new-keys', 2000);
		await set('recent-keys', 1499);
		await set('anon', 3600);
		expect((await send(yesterday, 2, ip)).status).toBe(201);
		const before = await usage();
		for (const forget of [true, false]) {
			if (forget) clearWitnessSchemaCache();
			for (const id of [yesterday, week, early, await makeIdentity()]) isRefusal(await send(id, 3, ip), 'recent_keys');
		}
		expect(await usage()).toEqual(before);
		for (const n of [2, 3]) expect((await send(older, n, ip)).status).toBe(201);
		// With today's part full as well, the reason is the one that holds for the key.
		clearWitnessSchemaCache();
		await set('new-keys', 2500);
		await set('recent-keys', 1000);
		await set(`new:${await hash(ip)}`, 30);
		isRefusal(await send(yesterday, 4, ip), 'recent_keys');
		isRefusal(await send(early, 4, ip), 'new_keys');
		clearWitnessSchemaCache();
		isRefusal(await send(await makeIdentity(), 1, ip), 'new_keys_per_address');
	});

	it('a refusal never says when the entries will be covered', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await set('new-keys', 2500);
		const a = await send(await makeIdentity(), 1, '203.0.113.27');
		await set('anon', 5000);
		const b = await send(await knownIdentity(), 1, '203.0.113.27');
		for (const r of [a, b]) {
			expect(r.body.message).toContain('Nothing was stored for this checkpoint; the next receipt covers it.');
			expect(r.body.message).not.toMatch(/will be|covered (then|at|by)/);
		}
	});

	it('log keys first seen today use at most 2,500 of the 5,000; the others go on', async () => {
		const early = await makeIdentity();
		expect((await send(early, 1, '203.0.113.20')).status).toBe(201);
		await set('new-keys', 2500);
		await set('anon', 2500);
		isRefusal(await send(await makeIdentity(), 1, '203.0.113.21'), 'new_keys');
		// A key that began today is new until midnight.
		isRefusal(await send(early, 2, '203.0.113.20'), 'new_keys');
		expect((await send(await knownIdentity(), 1, '203.0.113.21')).status).toBe(201);
		expect(await usage()).toMatchObject({ 'new-keys': 2500, anon: 2501 });
	});

	it('the 5,000 stay 503 witness_unavailable, now with Retry-After and the limit\'s name', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await set('anon', 5000);
		const r = await send(await knownIdentity(), 1, '203.0.113.22');
		isRefusal(r, 'all_free', 503);
		expect(r.body.message).toContain('used up until 00:00 UTC');
	});

	// The isolate remembers a full limit so as not to ask the store again. It must forget it at
	// midnight, or every free user is refused until the isolate ends.
	it('is over at 00:00 UTC in the isolate that remembers it, as is every other limit', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const raw = `ho_live_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
		await env.ORACLE_API_KEYS.put(hex(await sha(raw)), JSON.stringify({ plan: 'evidence_starter', status: 'active' }));
		const account = hex(await sha(raw)).slice(0, 32);
		const [ip, ip6] = ['203.0.113.28', '2001:db8:28:1::1'];
		const midnight = Date.parse(today()) + 86_400_000;
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			let end = midnight;
			for (const [what, pool, n, status, from, headers] of [
				['everybody', () => 'anon', 5000, 503, ip, {}],
				['the log key', (id: Identity) => `key:${id.kid}`, 600, 429, ip, {}],
				['the address', async () => `addr:${await hash(ip)}`, 1200, 429, ip, {}],
				['the network', async () => `addr:${await hash('2001:db8:28::/48')}`, 1800, 429, ip6, {}],
				['new keys', () => 'new-keys', 2500, 429, ip, {}],
				['an Evidence key', () => account, 1000, 429, ip, { Authorization: `Bearer ${raw}` }],
			] as [string, (id: Identity) => string | Promise<string>, number, number, string, Record<string, string>][]) {
				vi.setSystemTime(end - 1);
				const id = what === 'new keys' ? await makeIdentity() : await knownIdentity();
				await set(await pool(id), n);
				expect((await send(id, 1, from, { headers })).status, what).toBe(status);
				// The store has room again, so only the isolate's memory can refuse now.
				await db().prepare('DELETE FROM witness_usage').run();
				expect((await send(id, 1, from, { headers })).status, `${what}, the last moment of the day`).toBe(status);
				vi.setSystemTime(end);
				expect((await send(id, 1, from, { headers })).status, `${what}, at midnight`).toBe(201);
				end += 86_400_000;
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it('Headless Oracle\'s daily record has its own count: nobody starves it and it takes nothing', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const ho = await makeIdentity();
		const record = async (n: number, e = asEnv) => submitHoRecordCheckpoint(e, await checkpoint(ho, n, 'ho-record'), jwk(ho), new Date());
		for (const [p, n] of [['anon', 5000], ['new-keys', 2500], [`addr:${await hash('none')}`, 1200], [`new:${await hash('none')}`, 30]] as const) await set(p, n);
		const before = await usage();
		const deny = { limit: async () => ({ success: false }) };
		expect((await record(1, { ...asEnv, WITNESS_POST_RL: deny } as typeof env)).status).toBe(201);
		expect(await usage()).toEqual({ ...before, 'ho-record': 1 });
		await set('ho-record', 50);
		expect((await record(2)).status).toBe(429);
		// Nobody outside gets into that count by naming the session or by a header.
		const out = await send(ho, 2, '203.0.113.23', { session: 'ho-record', headers: { 'X-HO-Record': '1' } });
		expect([out.status, out.body.limit]).toEqual([503, 'all_free']);
		expect(await usage()).toEqual({ ...before, 'ho-record': 50 });
	});

	it('an Evidence key is counted by its own quota alone, with every free limit reached', async () => {
		const raw = `ho_live_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
		const keyHash = hex(await sha(raw));
		await env.ORACLE_API_KEYS.put(keyHash, JSON.stringify({ plan: 'evidence_starter', status: 'active' }));
		const id = await makeIdentity();
		for (const [p, n] of [['anon', 5000], ['new-keys', 2500], [`key:${id.kid}`, 600], [`addr:${await hash('203.0.113.24')}`, 1200], [`new:${await hash('203.0.113.24')}`, 30]] as const) await set(p, n);
		const before = await usage();
		expect((await send(id, 1, '203.0.113.24', { headers: { Authorization: `Bearer ${raw}` } })).status).toBe(201);
		expect(await usage()).toEqual({ ...before, [keyHash.slice(0, 32)]: 1 });
	});

	it('under Witness-Spec: 0.6 each refusal is the 402 challenge', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const paid = { headers: { 'Witness-Spec': '0.6' }, env: { ...testEnv, ORACLE_PAYMENT_ADDRESS: `0x${'1'.repeat(40)}` } };
		await set(`new:${await hash('203.0.113.25')}`, 30);
		const r = await send(await makeIdentity(), 1, '203.0.113.25', paid);
		expect([r.status, r.body.error, r.body.message.includes('30 new log keys')]).toEqual([402, 'payment_required', true]);
	});
});

describe('witness limits: counting', () => {
	it('a refusal uses up nothing, whichever limit it met, in this isolate or a new one', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const ip = '203.0.113.30';
		const cases: [string, string, number, () => Promise<Identity>][] = [
			['log_key', 'KEY', 600, knownIdentity], ['address', `addr:${await hash(ip)}`, 1200, knownIdentity], ['address', `addr:${await hash(ip)}`, 1200, makeIdentity],
			['new_keys_per_address', `new:${await hash(ip)}`, 30, makeIdentity], ['new_keys', 'new-keys', 2500, makeIdentity], ['all_free', 'anon', 5000, makeIdentity],
		];
		for (const [limit, pool, n, make] of cases) {
			await db().prepare('DELETE FROM witness_usage').run();
			const id = await make();
			await set(pool === 'KEY' ? `key:${id.kid}` : pool, n);
			const before = await usage();
			for (const forget of [true, false, true]) {
				if (forget) clearWitnessSchemaCache();
				isRefusal(await send(id, 1, ip), limit, limit === 'all_free' ? 503 : 429);
			}
			expect(await usage(), limit).toEqual(before);
		}
		expect(await stored()).toBe(0);
	});

	it('a flood of fresh keys against a full limit costs a few rows read each and no write', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		let [read, written] = [0, 0];
		const wrap = (st: D1PreparedStatement): unknown => {
			const all = async () => { const r = await st.all(); read += r.meta.rows_read; written += r.meta.rows_written; return r; };
			return { bind: (...a: unknown[]) => wrap(st.bind(...a)), all, run: all, first: async () => (await all()).results[0] ?? null };
		};
		const metered = { env: { ...testEnv, WITNESS_DB: { prepare: (q: string) => wrap(db().prepare(q)) } } };
		for (const pool of [`new:${await hash('203.0.113.34')}`, 'new-keys']) {
			await db().prepare('DELETE FROM witness_usage').run();
			clearWitnessSchemaCache();
			await set(pool, 2500);
			expect((await send(await makeIdentity(), 1, '203.0.113.34', metered)).status).toBe(429);
			[read, written] = [0, 0];
			for (let i = 0; i < 5; i++) expect((await send(await makeIdentity(), 1, '203.0.113.34', metered)).status).toBe(429);
			expect(read).toBeLessThanOrEqual(5 * 4);
			expect(written).toBe(0);
			// A key the witness knows is not held up by it.
			expect((await send(await knownIdentity(), 1, '203.0.113.34', metered)).status).toBe(201);
		}
		// Nor does one key of yesterday that asks again and again once its share is used up.
		await set('recent-keys', 3500);
		const recent = await knownIdentity();
		await db().prepare('UPDATE witness_checkpoints SET received_at = ? WHERE kid = ?').bind(new Date(Date.now() - 86_400_000).toISOString(), recent.kid).run();
		isRefusal(await send(recent, 1, '203.0.113.36', metered), 'recent_keys');
		[read, written] = [0, 0];
		for (let n = 1; n <= 5; n++) isRefusal(await send(recent, n, '203.0.113.36', metered), 'recent_keys');
		expect([read <= 5, written]).toEqual([true, 0]);
	});

	it('a key with thousands of paid rows of today costs no more to refuse', async () => {
		const id = await makeIdentity();
		const ip = '203.0.113.35';
		await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3000)
			INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at, account_id)
			SELECT ?1, 'paid', n, 'h', '{}', 'sha256:p' || n, 'x', ?2, 'false', '{}', 'x', 'acct' FROM c`).bind(id.kid, `${today()}T00:00:00.000Z`).run();
		await set(`new:${await hash(ip)}`, 30);
		const { meta, results } = await db().prepare(witnessSql().countFree).bind(today(), id.kid, await hash(ip), null, null).all();
		console.log(`WITNESS_REFUSED_PAID_KEY rows_read=${meta.rows_read}`);
		expect(results).toEqual([]);
		// CHANGED (round 3): 60 before a key's first 20 rows were also compared with 7 days ago.
		expect(meta.rows_read).toBeLessThanOrEqual(70);
		isRefusal(await send(id, 1, ip), 'new_keys_per_address');
	});

	it('requests at the same moment cannot pass a limit together', async () => {
		const ip = '203.0.113.31';
		const known = await Promise.all(Array.from({ length: 20 }, knownIdentity));
		await set(`addr:${await hash(ip)}`, 1193);
		let got = await Promise.all(known.map((id) => send(id, 1, ip)));
		expect(got.filter((r) => r.status === 201)).toHaveLength(7);
		expect(got.filter((r) => r.body.limit === 'address')).toHaveLength(13);
		const fresh = await Promise.all(Array.from({ length: 12 }, makeIdentity));
		await set(`new:${await hash('203.0.113.32')}`, 26);
		got = await Promise.all(fresh.map((id) => send(id, 1, '203.0.113.32')));
		expect(got.filter((r) => r.status === 201)).toHaveLength(4);
		const u = await usage();
		expect([u[`addr:${await hash(ip)}`], u[`new:${await hash('203.0.113.32')}`], u['new-keys'], u.anon]).toEqual([1200, 30, 4, 11]);
		expect(await stored()).toBe(11);
	});

	it('the same new checkpoint several times at once is stored once and counted once', async () => {
		const id = await makeIdentity();
		const got = await Promise.all(Array.from({ length: 6 }, () => send(id, 1, '203.0.113.33')));
		expect(got.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
		const h = await hash('203.0.113.33');
		expect(await usage()).toEqual({ [`addr:${h}`]: 1, [`key:${id.kid}`]: 1, [`first:${id.kid}`]: 1, [`new:${h}`]: 1, 'new-keys': 1, anon: 1 });
	});

	// The arithmetic beside WITNESS_DAILY_CAP rests on the rows written.
	it('costs a few rows, with 50,000 stored and however many the key has', async () => {
		const old = await knownIdentity();
		await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 50000)
			INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
			SELECT CASE WHEN n % 2 THEN ?1 ELSE 'other' END, 's', n, 'h', '{}', 'sha256:' || n, 'x', '2026-12-02', 'false', '{}', 'x' FROM c`).bind(old.kid).run();
		const { countFree, countOne } = witnessSql();
		const recent = await knownIdentity();
		await db().prepare('UPDATE witness_checkpoints SET received_at = ? WHERE kid = ?').bind(new Date(Date.now() - 86_400_000).toISOString(), recent.kid).run();
		const run = async (kid: string, ...address: (string | null)[]) => { const { meta, results } = await db().prepare(countFree).bind(today(), kid, address[0], address[1] ?? null, address[2] ?? null).all(); return { read: meta.rows_read, written: meta.rows_written, pools: results.length }; };
		await run('warm-up', 'a'); // the day's shared rows exist
		await run(recent.kid, 'a', '56', '48');
		await run('warm-up-6', 'a', '56', '48');
		const cost = {
			known_first: await run(old.kid, 'a'), known: await run(old.kid, 'a'), recent: await run(recent.kid, 'a'), new_first: await run('k', 'a'), new_later: await run('k', 'a'), new_first_of_address: await run('k2', 'b'),
			v6_known: await run(old.kid, 'a', '56', '48'), v6_recent: await run(recent.kid, 'a', '56', '48'), v6_new_first: await run('k6', 'a', '56', '48'), v6_new_later: await run('k6', 'a', '56', '48'), v6_all_first: await run('k7', 'c', '56b', '48b'),
		};
		await set('anon', 5000);
		const refused = await run('k3', 'a');
		await db().prepare(countOne).bind(today(), 'acct', 10).run();
		const one = (await db().prepare(countOne).bind(today(), 'acct', 10).run()).meta;
		console.log(`WITNESS_COUNT_COST ${JSON.stringify({ ...cost, refused, account: { read: one.rows_read, written: one.rows_written } })}`);
		expect(Object.fromEntries(Object.entries(cost).map(([k, c]) => [k, c.written]))).toEqual({
			known_first: 4, known: 3, recent: 4, new_first: 8, new_later: 4, new_first_of_address: 10,
			v6_known: 5, v6_recent: 6, v6_new_first: 11, v6_new_later: 6, v6_all_first: 16,
		});
		expect(refused).toMatchObject({ written: 0, pools: 0 });
		expect(one.rows_written).toBe(1);
		// CHANGED (round 3): 40 before the /56, the /48 and the keys of the last 7 days were counted.
		for (const c of [...Object.values(cost), refused]) expect(c.read).toBeLessThanOrEqual(70);
		expect(one.rows_read).toBeLessThanOrEqual(4);
	});
});

describe('witness limits: reading', () => {
	const COLUMNS = 'kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at';
	const LOG = `wl1-${'r'.repeat(42)}A`;
	const KID = 'K'.repeat(43);
	const fill = (session: string, n: number) => db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?3)
		INSERT INTO witness_checkpoints (${COLUMNS}) SELECT ?1, ?2, n, 'sha256:' || printf('%064x', n), '{}', 'sha256:' || ?2 || n, 'x', '2026-12-22', 'false', json_object('count', n), 'x' FROM c`).bind(KID, session, n).run();
	const get = async (path: string, ip: string, headers: Record<string, string> = {}) => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(new Request(`http://example.com${path}`, { headers: { 'CF-Connecting-IP': ip, ...headers } }), asEnv, ctx);
		await waitOnExecutionContext(ctx);
		return { status: res.status, body: await res.json() as Record<string, any>, headers: res.headers };
	};
	const listOf = (session: string, after?: number) => `${PATH}?${new URLSearchParams({ kid: KID, session_id: session, ...(after ? { after: `${after}:sha256:${after.toString(16).padStart(64, '0')}` } : {}) })}`;
	const readBy = async (ip: string) => (await usage())[`read:${await hash(ip)}`] ?? 0;

	it('one address may have 400,000 rows read a day by both lists, old sessions included; then 429 until midnight, for nobody else', async () => {
		await fill('gate', 600);
		await fill(LOG, 600);
		const ip = '203.0.113.40';
		const paths = [listOf('gate'), listOf(LOG), '/v1/witness/anchors'];
		await set(`read:${await hash(ip)}`, 399_999);
		clearWitnessSchemaCache();
		expect((await get(listOf('gate'), ip)).status).toBe(200);
		expect(await readBy(ip)).toBe(400_500);
		for (const forget of [false, true]) {
			if (forget) clearWitnessSchemaCache();
			for (const path of paths) isRefusal(await get(path, ip), 'address_reads');
		}
		expect(await readBy(ip)).toBe(400_500);
		for (const path of paths) expect((await get(path, '203.0.113.41')).status, path).toBe(200);
		// That one's full page of the log is in the cache now, and costs nobody anything.
		expect((await get(listOf(LOG), ip)).status).toBe(200);
		isRefusal(await get(listOf(LOG, 500), ip), 'address_reads');
		// Reading one proof and sending checkpoints go on.
		expect((await get(`/v1/witness/anchor?kid=${KID}&session_id=gate&count=1&last_entry_hash=sha256:${'1'.padStart(64, '0')}`, ip)).status).toBe(202);
		expect((await send(await makeIdentity(), 1, ip)).status).toBe(201);
	});

	it('an auditor of a year-old log at 520 receipts a day, and of a year of batches, stays under it, in one go', async () => {
		await fill('gate', 5_000);
		const ip = '203.0.113.42';
		let read = 0;
		for (let after: number | undefined, more = true; more;) {
			const r = await get(listOf('gate', after), ip);
			read += r.body.receipts.length;
			more = !!r.body.next_after;
			after = read;
		}
		expect(read).toBe(5_000);
		const perReceipt = (await readBy(ip)) / 5_000;
		expect(perReceipt).toBeLessThan(1.01);
		await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 300) INSERT INTO witness_anchors (batch, statement, statement_sha256, receipts, leaves, through_rowid, created_at) SELECT n, '{}', 's', 1, '', n, 'x' FROM c`).run();
		await db().prepare(`INSERT INTO witness_anchor_ots (batch, status, bitcoin_heights, created_at, updated_at) SELECT batch, 'pending', '[]', 'x', 'x' FROM witness_anchors`).run();
		const before = await readBy(ip);
		for (let after = 0; after < 300; after += 100) await get(`/v1/witness/anchors?after=${after}`, ip);
		const perBatch = ((await readBy(ip)) - before) / 300;
		const year = Math.ceil(520 * 365 * perReceipt + 6 * 24 * 365 * perBatch);
		console.log(`WITNESS_READ_YEAR rows=${year} per_receipt=${perReceipt} per_batch=${perBatch}`);
		expect(perBatch).toBeGreaterThan(1.5);
		expect(year).toBeLessThan(400_000);
	});

	it('asking only for what is new costs no write until a page\'s worth has been read, and an Evidence key is not counted', async () => {
		await fill('gate', 600);
		const ip = '203.0.113.43';
		for (let i = 0; i < 20; i++) expect((await get(listOf('gate', 599), ip)).body.receipts).toHaveLength(1);
		expect(await readBy(ip)).toBe(0);
		const raw = `ho_live_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
		const put = (status: string) => env.ORACLE_API_KEYS.put(hex(keyHash), JSON.stringify({ plan: 'evidence_starter', status }));
		const keyHash = await sha(raw);
		await put('active');
		await set(`read:${await hash(ip)}`, 400_000);
		clearWitnessSchemaCache();
		expect((await get(listOf('gate'), ip, { Authorization: `Bearer ${raw}` })).status).toBe(200);
		expect(await readBy(ip)).toBe(400_000);
		isRefusal(await get(listOf('gate'), ip), 'address_reads');
		// A key that is not active, unknown or malformed is an address like any other.
		await put('cancelled');
		clearApiKeyCache();
		for (const k of [raw, raw.replace(/.$/, (c) => (c === '0' ? '1' : '0')), 'x']) isRefusal(await get(listOf('gate'), ip, { Authorization: `Bearer ${k}` }), 'address_reads');
	});

	it('latest=1 counts as the one row that it costs, and is refused like the list when the day is used up', async () => {
		await fill('gate', 600);
		const ip = '203.0.113.45';
		const latest = `${listOf('gate')}&latest=1`;
		for (let i = 0; i < 500; i++) expect((await get(latest, ip)).body.receipts).toEqual([{ count: 600 }]);
		expect(await readBy(ip)).toBe(500);
		await set(`read:${await hash(ip)}`, 399_999);
		clearWitnessSchemaCache();
		expect((await get(latest, ip)).status).toBe(200);
		isRefusal(await get(latest, ip), 'address_reads');
		expect((await get(latest, '203.0.113.46')).status).toBe(200);
	});

	it('one isolate remembers 5,000 addresses at most, and asks the store again for one it forgot', async () => {
		let asked = 0;
		const store = { prepare: () => ({ bind: () => ({ first: async () => { asked++; return { n: 7 }; } }) }) } as unknown as D1Database;
		const now = new Date();
		const first = await witnessAddressReads(asEnv, store, now, 'a0');
		first.pending = 3;
		for (let n = 1; n < 5_000; n++) await witnessAddressReads(asEnv, store, now, `a${n}`);
		expect(await witnessAddressReads(asEnv, store, now, 'a0')).toBe(first);
		await witnessAddressReads(asEnv, store, now, 'a5000');
		expect(await witnessAddressReads(asEnv, store, now, 'a0')).toMatchObject({ stored: 7, pending: 0 });
		expect(asked).toBe(5_002);
	});

	// The alarm on rows read (watchdog_witness_store) goes by this figure; the list of receipts is in watchdog.spec.ts.
	it('the rows of the list of batches, and those of counting a free checkpoint, are in the day\'s figure for the alarm', async () => {
		await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 100) INSERT INTO witness_anchors (batch, statement, statement_sha256, receipts, leaves, through_rowid, created_at) SELECT n, '{}', 's', 1, '', n, 'x' FROM c`).run();
		await db().prepare(`INSERT INTO witness_anchor_ots (batch, status, bitcoin_heights, created_at, updated_at) SELECT batch, 'pending', '[]', 'x', 'x' FROM witness_anchors`).run();
		for (let i = 0; i < 11; i++) expect((await get('/v1/witness/anchors', '203.0.113.47')).status).toBe(200);
		expect((await usage())['rows-read']).toBeGreaterThanOrEqual(2_000);
		await db().prepare('DELETE FROM witness_usage').run();
		clearWitnessSchemaCache();
		const id = await makeIdentity();
		for (let n = 1; n <= 70; n++) expect((await send(id, n, '203.0.113.47')).status).toBe(201);
		expect((await usage())['rows-read']).toBeGreaterThanOrEqual(2_000);
	});

	it('the one row that latest=1 costs is in that figure too', async () => {
		await fill('gate', 600);
		const ip = '203.0.113.48';
		// A little under the 2,000 rows at which the isolate writes them down; the rest is one by one.
		for (const after of [undefined, undefined, undefined, 115]) expect((await get(listOf('gate', after), ip)).status).toBe(200);
		expect((await usage())['rows-read']).toBeUndefined();
		for (let i = 0; i < 20; i++) expect((await get(`${listOf('gate')}&latest=1`, ip)).body.receipts).toEqual([{ count: 600 }]);
		expect((await usage())['rows-read']).toBe(2_000);
	});

	it('the /64s of one IPv6 /48 share the 400,000: one person has 65,536 of them', async () => {
		await fill('gate', 600);
		await set(`read:${await hash('2001:db8:55::/48')}`, 399_999);
		expect((await get(listOf('gate'), '2001:db8:55:1::1')).status).toBe(200);
		isRefusal(await get(listOf('gate'), '2001:db8:55:ff02::1'), 'address_reads');
		expect((await get(listOf('gate'), '2001:db8:56:1::1')).status).toBe(200);
	});

	it('the spec and OpenAPI state it', async () => {
		const [doc, api] = [(await get('/v1/witness/spec', '203.0.113.44')).body, (await get('/openapi.json', '203.0.113.44')).body];
		expect(doc.query.daily_reads).toContain('400,000 rows');
		expect(doc.query.daily_reads).toContain('"limit": "address_reads"');
		expect(api.paths[PATH].get.responses['429'].description).toContain('address_reads');
	});
});

describe('witness limits: what is served about them', () => {
	it('the spec, OpenAPI, the prices and the plan texts name every limit and its code', async () => {
		const get = async (path: string, init?: RequestInit) => { const ctx = createExecutionContext(); const r = await worker.fetch(new Request(`http://example.com${path}`, init), asEnv, ctx); await waitOnExecutionContext(ctx); return r.text(); };
		const doc = JSON.parse(await get('/v1/witness/spec'));
		const api = JSON.parse(await get('/openapi.json'));
		const codes = ['log_key', 'address', 'network', 'new_keys_per_address', 'new_keys_per_network', 'new_keys', 'recent_keys', 'all_free'];
		expect(Object.keys(doc.submit.limits)).toEqual(codes);
		expect(api.paths[PATH].post.responses['429'].content['application/json'].schema.properties.limit.enum).toEqual(codes);
		for (const n of ['600', '1,200', '30 ', '1,800', '2,500', '3,500', '5,000']) {
			expect(doc.submit.daily_cap, n).toContain(n);
			expect(await get('/llms.txt'), n).toContain(n);
		}
		expect(doc.submit.client_address).toContain('keyed hash that changes every UTC day');
		expect(JSON.parse(await get('/v5/pricing')).tiers.find((t: { id: string }) => t.id === 'witness_free')).toMatchObject({ per_address_per_day: 1200, new_log_keys_per_address_per_day: 30, safety_limit_for_new_log_keys_per_day: 2500, safety_limit_for_log_keys_of_the_last_7_days_per_day: 3500 });
	});
});

describe('witness limits: the counters of a day go after 90 days', () => {
	const NOW = new Date('2027-04-10T12:27:00.000Z');
	const ago = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString().slice(0, 10);
	const put = (day: string, pool: string, n = 1) => db().prepare('INSERT INTO witness_usage (day, pool, n) VALUES (?, ?, ?)').bind(day, pool, n).run();
	// Every row of every table, and every index, as text.
	const dump = async () => {
		const { results: objects } = await db().prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' ORDER BY name").all<{ type: string; name: string; sql: string }>();
		const all: Record<string, string[]> = { schema: objects.map((o) => JSON.stringify(o)) };
		for (const o of objects) if (o.type === 'table') all[o.name] = (await db().prepare(`SELECT * FROM ${o.name}`).all()).results.map((r) => JSON.stringify(r)).sort();
		return all;
	};
	const cron = async (at: Date, e: Record<string, unknown> = testEnv) => {
		const ctx = createExecutionContext();
		await worker.scheduled({ cron: '* * * * *', scheduledTime: at.getTime(), type: 'scheduled', noRetry: () => {} } as unknown as ScheduledController, e as unknown as typeof env, ctx);
		await waitOnExecutionContext(ctx);
	};

	it('takes exactly the rows older than 90 days, of every kind, and nothing else in the store', async () => {
		// Real rows in the other tables, among them an old receipt and one of today.
		await knownIdentity();
		const id = await makeIdentity();
		expect((await send(id, 1, '203.0.113.5')).status).toBe(201);
		await db().prepare("UPDATE witness_checkpoints SET received_at = '2025-01-01T00:00:00.000Z' WHERE session_id = 'before'").run();
		await db().prepare('DELETE FROM witness_usage').run();
		const pools = ['anon', 'new-keys', 'recent-keys', 'rows-read', 'ho-record', 'key:k', 'first:k', `addr:${'a'.repeat(32)}`, `new:${'a'.repeat(32)}`, `read:${'a'.repeat(32)}`, 'c'.repeat(32)];
		for (const day of ['2026-01-01', ago(92), ago(91), ago(90), ago(89), ago(1), ago(0)]) for (const pool of pools) await put(day, pool);
		const before = await dump();
		expect(Object.keys(before)).toEqual(expect.arrayContaining(['witness_checkpoints', 'witness_usage', 'witness_anchors', 'witness_anchor_leaves', 'witness_anchor_ots', 'witness_handovers']));
		const old = (r: string) => (JSON.parse(r) as { day: string }).day < ago(90);
		expect(before.witness_usage.filter(old)).toHaveLength(33);
		expect(await deleteOldWitnessUsage(asEnv, NOW)).toBe(33);
		expect(await dump()).toEqual({ ...before, witness_usage: before.witness_usage.filter((r) => !old(r)) });
		// Again: nothing.
		expect(await deleteOldWitnessUsage(asEnv, NOW)).toBe(0);
		expect(await dump()).toEqual({ ...before, witness_usage: before.witness_usage.filter((r) => !old(r)) });
	});

	it('writes with one statement only, and that one names no other table', async () => {
		await put('2026-01-01', 'anon');
		const said: string[] = [];
		const store = new Proxy(db(), { get: (o, k) => (k === 'prepare' ? (q: string) => { said.push(q); return o.prepare(q); } : Reflect.get(o, k).bind(o)) });
		expect(await deleteOldWitnessUsage({ ...testEnv, WITNESS_DB: store } as unknown as typeof env, NOW)).toBe(1);
		const writes = said.filter((q) => /^\s*(DELETE|UPDATE|INSERT|REPLACE|DROP|ALTER)/i.test(q));
		expect(writes).toHaveLength(1);
		expect(writes[0]).toMatch(/^DELETE FROM witness_usage WHERE rowid IN \(SELECT rowid FROM witness_usage WHERE day < \? ORDER BY day LIMIT 2000\)$/);
	});

	it('today counts as before: what was used stays used, for the address, the key and everybody', async () => {
		const [a, b] = [await knownIdentity(), await knownIdentity()];
		await set(`addr:${await hash('203.0.113.5')}`, 1199);
		await set(`key:${b.kid}`, 599);
		await set('anon', 4997);
		await put('2026-01-01', `addr:${await hash('203.0.113.5')}`, 5);
		expect(await deleteOldWitnessUsage(asEnv)).toBe(1);
		expect((await send(a, 1, '203.0.113.5')).status).toBe(201);
		isRefusal(await send(a, 2, '203.0.113.5'), 'address');
		expect((await send(b, 1, '203.0.113.6')).status).toBe(201);
		isRefusal(await send(b, 2, '203.0.113.6'), 'log_key');
		expect((await send(a, 2, '203.0.113.7')).status).toBe(201);
		isRefusal(await send(a, 3, '203.0.113.7'), 'all_free', 503);
	});

	it('runs by itself in minute 27 of every hour and in no other, 2,000 rows at a time', async () => {
		await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 4500) INSERT INTO witness_usage (day, pool, n) SELECT '2026-01-01', 'key:' || n, 1 FROM c`).run();
		const left = async () => (await db().prepare('SELECT count(*) AS c FROM witness_usage').first<{ c: number }>())!.c;
		for (const m of [0, 7, 17, 26, 28, 47]) await cron(new Date(Date.UTC(2027, 3, 10, 12, m)));
		expect(await left()).toBe(4500);
		for (const [h, expected] of [[12, 2500], [13, 500], [14, 0], [15, 0]]) {
			await cron(new Date(Date.UTC(2027, 3, 10, h, 27)));
			expect(await left()).toBe(expected);
		}
	}, 60_000);

	it('a store that fails, or none, stops nothing else in the run', async () => {
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		await cron(NOW, { ...testEnv, WITNESS_DB: undefined });
		expect(await deleteOldWitnessUsage({ ...testEnv, WITNESS_DB: undefined } as unknown as typeof env, NOW)).toBe(0);
		clearWitnessSchemaCache();
		await cron(NOW, { ...testEnv, WITNESS_DB: { prepare: () => { throw new Error('store down'); } } });
		expect(errors.mock.calls.flat().join(' ')).toContain('WITNESS_USAGE_DELETE_ERROR: store down');
	});
});
