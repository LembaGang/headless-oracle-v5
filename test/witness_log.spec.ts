import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as ed from '@noble/ed25519';
import worker, { clearWitnessSchemaCache, ensureWitnessSchema, clearApiKeyCache, witnessSql } from '../src';
import { consistencyHolds } from '../src/rfc6962';

// Witness logs, witness-spec/0.7 submit.witness_logs: a checkpoint of a session_id that
// begins with "wl1-" gets a receipt only when a consistency proof shows that it extends
// the latest one. The trees and proofs here are written out from RFC 6962 sections 2.1
// and 2.1.2, not made with the worker's own code. Keys are made on each run.

const PATH = '/v1/witness/checkpoints';
// "wl1-" and 32 bytes in base64url; the tests use fixed ones.
const logId = (c: string) => `wl1-${c.repeat(42)}A`;
const LOG = logId('t');
const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sortedJson = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
async function sha(...parts: Uint8Array[]): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(parts.flatMap((p) => [...p]))));
}

const memo = new Map<string, Promise<Uint8Array>>();
const largestBelow = (n: number) => { let k = 1; while (k * 2 < n) k *= 2; return k; };
function mth(d: string[]): Promise<Uint8Array> {
	const key = d.join('\n');
	let r = memo.get(key);
	if (!r) memo.set(key, (r = (async () => {
		if (d.length === 1) return sha(new Uint8Array([0]), enc.encode(d[0]));
		const k = largestBelow(d.length);
		return sha(new Uint8Array([1]), await mth(d.slice(0, k)), await mth(d.slice(k)));
	})()));
	return r;
}
async function subproof(m: number, d: string[], whole: boolean): Promise<Uint8Array[]> {
	if (m === d.length) return whole ? [] : [await mth(d)];
	const k = largestBelow(d.length);
	return m <= k ? [...await subproof(m, d.slice(0, k), whole), await mth(d.slice(k))] : [...await subproof(m - k, d.slice(k), false), await mth(d.slice(0, k))];
}
const tag = (h: Uint8Array) => `sha256:${hex(h)}`;
const upTo = (n: number, change: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => change[i + 1] ?? `entry ${i + 1}`);

type Limiter = { limit: (o: { key: string }) => Promise<{ success: boolean }> };
const allow: Limiter = { limit: async () => ({ success: true }) };
const testEnv: Record<string, unknown> = { ...(env as unknown as Record<string, unknown>), WITNESS_POST_RL: allow, WITNESS_GET_RL: allow, WITNESS_ACCT_RL: allow };
async function call(path: string, init: RequestInit = {}, e: Record<string, unknown> = testEnv): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`http://example.com${path}`, init), e as unknown as typeof env, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

interface Identity { sk: Uint8Array; x: string; kid: string }
async function makeIdentity(): Promise<Identity> {
	const sk = ed.utils.randomSecretKey();
	const x = b64u(await ed.getPublicKeyAsync(sk));
	return { sk, x, kid: b64u(await sha(enc.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`))) };
}
type Extra = { session?: string; consistency?: unknown; sig?: string; ts?: string; headers?: Record<string, string>; env?: Record<string, unknown> };
async function send(id: Identity, entries: string[], from?: number, x: Extra = {}): Promise<{ status: number; body: any; headers: Headers }> {
	const unsigned = { v: 'evidence.action/1', type: 'checkpoint', session_id: x.session ?? LOG, count: entries.length, last_entry_hash: tag(await mth(entries)), ts: x.ts ?? '2026-12-22T10:00:00.000Z', kid: id.kid };
	const sig = x.sig ?? b64u(await ed.signAsync(enc.encode(sortedJson(unsigned)), id.sk));
	const consistency = 'consistency' in x ? { consistency: x.consistency } : from === undefined ? {} : { consistency: { from_count: from, path: (await subproof(from, entries, true)).map(tag) } };
	const res = await call(PATH, {
		method: 'POST', headers: { 'Content-Type': 'application/json', ...x.headers },
		body: JSON.stringify({ checkpoint: { ...unsigned, sig }, public_key_jwk: { kty: 'OKP', crv: 'Ed25519', x: id.x }, ...consistency }),
	}, x.env);
	return { status: res.status, body: await res.json(), headers: res.headers };
}
async function verifies(receipt: Record<string, string>): Promise<boolean> {
	const { signature, ...signed } = receipt;
	const { keys } = await (await call('/v1/witness/keys')).json() as { keys: { key_id: string; public_key: string }[] };
	return ed.verifyAsync(fromHex(signature), enc.encode(sortedJson(signed)), fromHex(keys.find((k) => k.key_id === receipt.public_key_id)!.public_key));
}
const hashOf = async (receipt: Record<string, unknown>) => tag(await sha(enc.encode(sortedJson(receipt))));
const db = () => env.WITNESS_DB!;
const rows = async () => (await db().prepare('SELECT count, last_entry_hash, receipt_json FROM witness_checkpoints ORDER BY count, last_entry_hash').all<{ count: number; last_entry_hash: string; receipt_json: string }>()).results;
// The key's count and the one over all anonymous callers; the others are in witness_limits.spec.ts.
const usage = async () => Object.fromEntries((await db().prepare("SELECT pool, n FROM witness_usage WHERE pool = 'anon' OR pool LIKE 'key:%'").all<{ pool: string; n: number }>()).results.map((r) => [r.pool, r.n]));

beforeEach(async () => {
	clearWitnessSchemaCache();
	clearApiKeyCache();
	await ensureWitnessSchema(testEnv as unknown as typeof env);
	for (const t of ['witness_checkpoints', 'witness_usage']) await db().prepare(`DELETE FROM ${t}`).run();
});

describe('witness logs: the proof', () => {
	const N = 64;
	it('is accepted exactly as RFC 6962 makes it, for every m < n <= 64, and refused for m = n', async () => {
		for (let n = 1; n <= N; n++) {
			const d = upTo(n);
			const root = await mth(d);
			for (let m = 1; m < n; m++) {
				if (!await consistencyHolds(m, await mth(upTo(m)), n, root, await subproof(m, d, true))) throw new Error(`${m} to ${n} refused`);
			}
			expect(await consistencyHolds(n, root, n, root, [])).toBe(false);
			expect(await consistencyHolds(n, root, n, root, [root])).toBe(false);
		}
	});

	it('is refused when a node, a root, a size or its length is altered', async () => {
		const other = await sha(enc.encode('other'));
		let tried = 0;
		for (let n = 2; n <= N; n++) for (let m = 1; m < n; m++) {
			const p = await subproof(m, upTo(n), true);
			const [r1, r2] = [await mth(upTo(m)), await mth(upTo(n))];
			const no = async (what: string, ...a: Parameters<typeof consistencyHolds>) => {
				tried++;
				if (await consistencyHolds(...a)) throw new Error(`${what} accepted for ${m} to ${n}`);
			};
			for (let i = 0; i < p.length; i++) {
				await no(`node ${i} replaced`, m, r1, n, r2, p.map((x, j) => (j === i ? other : x)));
				await no(`node ${i} left out`, m, r1, n, r2, p.filter((_, j) => j !== i));
				if (i > 0) await no(`nodes ${i - 1} and ${i} swapped`, m, r1, n, r2, p.map((x, j) => (j === i ? p[i - 1] : j === i - 1 ? p[i] : x)));
			}
			await no('a node more at the end', m, r1, n, r2, [...p, other]);
			await no('a node more at the start', m, r1, n, r2, [other, ...p]);
			await no('another earlier root', m, other, n, r2, p);
			await no('another later root', m, r1, n, other, p);
			await no('an earlier size one off', m + 1, r1, n, r2, p);
			if (n <= 24) for (let s = 1; s <= 24; s++) {
				if (s !== m && s < n) await no(`the earlier size ${s}`, s, await mth(upTo(s)), n, r2, p);
				if (s !== n && s > m) await no(`the later size ${s}`, m, r1, s, await mth(upTo(s)), p);
			}
		}
		expect(tried).toBeGreaterThan(20_000);
	}, 60_000);

	it('works beyond 32 bits', async () => {
		const leaf = await mth(['x']);
		let full = leaf;
		for (let i = 0; i < 33; i++) full = await sha(new Uint8Array([1]), full, full);
		const after = await sha(new Uint8Array([1]), full, leaf);
		expect(await consistencyHolds(2 ** 33, full, 2 ** 33 + 1, after, [leaf])).toBe(true);
		expect(await consistencyHolds(2 ** 33 + 1, full, 2 ** 33 + 2, after, [leaf])).toBe(false);
	});
});

describe('witness logs: what is signed', () => {
	it('each receipt says what it extends, and the published signing rule verifies it', async () => {
		const id = await makeIdentity();
		const got = [await send(id, upTo(3)), await send(id, upTo(8), 3), await send(id, upTo(9), 8)];
		expect(got.map((r) => [r.status, r.body.extends_count, r.body.fork])).toEqual([[201, '0', 'false'], [201, '3', 'false'], [201, '8', 'false']]);
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		for (const { body } of got) {
			expect(Object.keys(body).sort()).toEqual([...doc.receipt.fields, ...doc.receipt.witness_log_fields, 'signature'].sort());
			expect(await verifies(body)).toBe(true);
			expect(await verifies({ ...body, extends_count: '1' })).toBe(false);
			const { extends_count: _x, ...without } = body;
			expect(await verifies(without)).toBe(false);
		}
		expect((await rows()).map((r) => JSON.parse(r.receipt_json))).toEqual(got.map((r) => r.body));
		const listed = await (await call(`${PATH}?kid=${id.kid}&session_id=${LOG}`)).json() as { receipts: unknown[] };
		expect(listed.receipts).toEqual(got.map((r) => r.body));
	});

	it('every other session is as before: twelve fields, forks marked, no proof taken or asked for', async () => {
		const id = await makeIdentity();
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		for (const session of ['gate', 'WL1-x', 'wl1', 'x-wl1-']) {
			const a = await send(id, upTo(9), undefined, { session });
			const fork = await send(id, upTo(9, { 1: 'x' }), undefined, { session });
			const less = await send(id, upTo(4, { 1: 'y' }), undefined, { session });
			expect([a, fork, less].map((r) => [r.status, r.body.fork])).toEqual([[201, 'false'], [201, 'true'], [201, 'false']]);
			for (const r of [a, fork, less]) expect(Object.keys(r.body)).toEqual([...doc.receipt.fields, 'signature']);
			expect(await send(id, upTo(12), 9, { session })).toMatchObject({ status: 400, body: { error: 'bad_request' } });
		}
	});

	it('a log that began before the rule goes on from its latest receipt, which stays as it was', async () => {
		const id = await makeIdentity();
		// Rows as the worker before this change stored them.
		for (const [n, fork] of [[2, 'false'], [5, 'false']] as const) {
			await db().prepare(`INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
				.bind(id.kid, LOG, n, tag(await mth(upTo(n))), '{}', `sha256:${n}`, id.x, '2026-12-22T00:00:00.000Z', fork, `{"old":"${n}"}`, '2026-12-22T00:00:00.000Z').run();
		}
		const refused = await send(id, upTo(7));
		expect([refused.status, refused.body.error, refused.body.latest]).toEqual([409, 'consistency_proof_required', { old: '5' }]);
		expect((await send(id, upTo(5))).body).toEqual({ old: '5' });
		expect((await send(id, upTo(7), 5)).body.extends_count).toBe('5');
	});
});

describe('witness logs: what is refused', () => {
	it('a fork at any count, a rollback and a missing or wrong proof: 409 with the latest receipt; nothing stored, signed or counted', async () => {
		const id = await makeIdentity();
		await send(id, upTo(5));
		const last = (await send(id, upTo(8), 5)).body;
		const [storedBefore, usageBefore] = [await rows(), await usage()];
		const forged = { consistency: { from_count: 8, path: (await subproof(8, upTo(12), true)).map(tag) } };
		const cases: [string, string[], number | undefined, Extra][] = [
			['consistency_proof_required', upTo(12), undefined, {}],
			['consistency_proof_required', upTo(12, { 2: 'changed' }), undefined, {}],
			['consistency_proof_invalid', upTo(12, { 2: 'changed' }), 8, {}],
			['consistency_proof_invalid', upTo(12, { 8: 'changed' }), 8, {}],
			['consistency_proof_invalid', upTo(12, { 8: 'changed' }), undefined, forged],
			['consistency_from_count_mismatch', upTo(12, { 8: 'changed' }), 5, {}],
			['consistency_from_count_mismatch', upTo(12), 9, {}],
			['other_log_at_count', upTo(8, { 2: 'changed' }), undefined, {}],
			['other_log_at_count', upTo(8, { 2: 'changed' }), 5, {}],
			['count_behind_latest', upTo(7), 5, {}],
			['count_behind_latest', upTo(7, { 2: 'changed' }), undefined, {}],
		];
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		for (const [error, entries, from, x] of cases) {
			const r = await send(id, entries, from, x);
			// CHANGED (0.7, review of 23 December): a proof that is wrong is 422 (was 409).
			expect(r.status, error).toBe(error === 'consistency_proof_invalid' ? 422 : 409);
			expect(r.body).toEqual({ error, message: doc.submit.witness_logs.refusals.errors[error], latest: last, docs: 'https://api.headlessoracle.com/v1/witness/spec' });
		}
		expect(new Set(cases.map((c) => c[0]))).toEqual(new Set(Object.keys(doc.submit.witness_logs.refusals.errors)));
		expect([doc.submit.witness_logs.refusals.status, doc.submit.witness_logs.refusals.status_of]).toEqual([409, { consistency_proof_invalid: 422 }]);
		expect(await rows()).toEqual(storedBefore);
		expect(await usage()).toEqual(usageBefore);
		// Every stored one, the latest or not, is still answered with its receipt.
		expect(await send(id, upTo(5), undefined, { ts: '2026-12-22T11:00:00.000Z' })).toMatchObject({ status: 200, body: { count: '5', extends_count: '0' } });
		expect(await send(id, upTo(8), 5)).toMatchObject({ status: 200, body: last });
		// And the honest log goes on from what the refusal named.
		expect((await send(id, upTo(12), Number(last.count))).body.extends_count).toBe('8');
	});

	it('a proof for a log it holds nothing of; logs of other keys and names are their own', async () => {
		const id = await makeIdentity();
		expect(await send(id, upTo(9), 4)).toMatchObject({ status: 409, body: { error: 'consistency_from_count_mismatch', latest: null } });
		await send(id, upTo(9));
		expect((await send(id, upTo(2), undefined, { session: logId('o') })).body.extends_count).toBe('0');
		expect((await send(await makeIdentity(), upTo(2))).body.extends_count).toBe('0');
	});

	it('a malformed proof is 400 bad_consistency before the signature is checked or the store is asked', async () => {
		const id = await makeIdentity();
		const h = tag(await mth(['x']));
		const bad: unknown[] = [
			null, [], 'x', {}, { from_count: 4 }, { path: [h] }, { from_count: '4', path: [h] }, { from_count: 0, path: [h] }, { from_count: 1.5, path: [h] },
			{ from_count: 4, path: [] }, { from_count: 4, path: h }, { from_count: 4, path: [h.slice(7)] }, { from_count: 4, path: [h.toUpperCase()] }, { from_count: 4, path: [4] },
			{ from_count: 4, path: Array(41).fill(h) }, { from_count: 4, path: [h], more: 1 },
		];
		const noStore = { ...testEnv, WITNESS_DB: undefined };
		for (const consistency of bad) {
			const r = await send(id, upTo(9), undefined, { consistency, sig: 'A'.repeat(86), env: noStore });
			expect([r.status, r.body.error], JSON.stringify(consistency)).toEqual([400, 'bad_consistency']);
		}
		// The longest one passes this check. (Until 0.7's ID rule, with a session_id of 128 characters.)
		const r = await send(id, upTo(9), undefined, { consistency: { from_count: Number.MAX_SAFE_INTEGER, path: Array(40).fill(h) }, sig: 'A'.repeat(86), env: noStore });
		expect(r.body.error).toBe('bad_signature');
	});

	it('is refused before any payment is looked at, and also when its key has no allowance left', async () => {
		const id = await makeIdentity();
		await send(id, upTo(5));
		const paid = { headers: { 'Witness-Spec': '0.6', 'X-Payment': 'not a payment' }, env: { ...testEnv, ORACLE_PAYMENT_ADDRESS: `0x${'1'.repeat(40)}` } };
		expect(await send(id, upTo(9, { 1: 'x' }), 5, paid)).toMatchObject({ status: 422, body: { error: 'consistency_proof_invalid' } });
		expect((await send(id, upTo(9), 5, paid)).status).toBe(402);
		await db().prepare('UPDATE witness_usage SET n = 600 WHERE pool = ?').bind(`key:${id.kid}`).run();
		expect((await send(id, upTo(9, { 1: 'x' }), 5)).status).toBe(422);
		expect((await send(id, upTo(9), 5)).status).toBe(429);
		expect(await rows()).toHaveLength(1);
	});
});

describe('witness logs: a member named twice', () => {
	it('is 400 anywhere in the body, whichever value comes last; other sessions are as before', async () => {
		const id = await makeIdentity();
		const make = async (session: string) => {
			const unsigned = { v: 'evidence.action/1', type: 'checkpoint', session_id: session, count: 1, last_entry_hash: tag(await mth(['a'])), ts: '2026-12-22T10:00:00.000Z', kid: id.kid };
			return JSON.stringify({ checkpoint: { ...unsigned, sig: b64u(await ed.signAsync(enc.encode(sortedJson(unsigned)), id.sk)) }, public_key_jwk: { kty: 'OKP', crv: 'Ed25519', x: id.x } });
		};
		const post = async (body: string) => { const r = await call(PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }); return [r.status, (await r.json() as { error?: string }).error]; };
		const log = await make(LOG);
		const twice = (b: string) => [b.replace('"count":1', '"count":2,"count":1'), b.replace('"count":1', '"count":1, "co\\u0075nt" : 1'), b.replace('"kty"', '"kty":"x","kty"'), b.replace('{"checkpoint"', '{"checkpoint":1,"checkpoint"'), b.replace('"session_id"', '"session_id":"gate","session_id"')];
		for (const b of twice(log)) expect(await post(b), b).toEqual([400, 'bad_request']);
		expect(await rows()).toHaveLength(0);
		// White space is no second member. (A name inside a string value can no longer be tried:
		// since the ID has one exact shape, no string of a log's body can hold a quote.)
		expect(await post(log.replace(/([{,])"/g, '$1\n\t "').replace('"count":', '"count" :'))).toEqual([201, undefined]);
		const other = await make('gate');
		expect(await post(twice(other)[0])).toEqual([201, undefined]);
	});
});

describe('witness logs: pages that can never change', () => {
	const COLUMNS = 'kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at';
	const seed = (id: Identity, session: string, count: number, h: string) => db().prepare(`INSERT INTO witness_checkpoints (${COLUMNS}) VALUES (?1, ?2, ?3, ?4, '{}', 'sha256:' || ?3 || ?4, 'x', '2026-12-22', 'false', json_object('count', ?3, 'last_entry_hash', ?4), 'x')`).bind(id.kid, session, count, h);
	const page = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
	const url = (id: Identity, session: string, after?: string) => `${PATH}?${new URLSearchParams({ kid: id.kid, session_id: session, ...(after ? { after } : {}) })}`;
	// D1 with the rows each request reads summed.
	function metered() {
		const seen = { read: 0, statements: 0 };
		const wrap = (st: D1PreparedStatement): unknown => {
			const all = async () => { const r = await st.all(); seen.read += r.meta.rows_read; seen.statements++; return r; };
			return { bind: (...a: unknown[]) => wrap(st.bind(...a)), all, run: all, first: async () => (await all()).results[0] ?? null };
		};
		return { seen, env: { ...testEnv, WITNESS_DB: { prepare: (q: string) => wrap(db().prepare(q)) } } };
	}
	// Rows from before the one-history rule: two forks on the last place of the first page
	// and just after it, so that the page's edge runs through one count.
	async function oldLog(id: Identity, session: string, real?: string): Promise<void> {
		const all: D1PreparedStatement[] = [];
		for (let n = 1; n <= 498; n++) all.push(seed(id, session, n, page(n)));
		for (const h of [1, 2, 3, 4]) all.push(seed(id, session, 499, page(h)));
		all.push(seed(id, session, 600, real ?? page(600)));
		await db().batch(all);
	}

	it('whatever is sent, a full page of a log stays the same bytes; a page of another session does not', async () => {
		const id = await makeIdentity();
		const e = upTo(600);
		await oldLog(id, LOG, tag(await mth(e)));
		await oldLog(id, 'gate');
		const fresh = async (session: string, after?: [number, string]) => (await db().prepare(witnessSql().page).bind(id.kid, session, ...(after ?? [0, '']), 501).all()).results;
		const afters: ([number, string] | undefined)[] = [undefined, [1, page(1)], [2, ''], [2, page(9)]];
		const before = await Promise.all(afters.map((a) => fresh(LOG, a)));
		for (const b of before) expect(b).toHaveLength(501);
		expect(before[0].slice(498, 501).map((r) => r.count)).toEqual([499, 499, 499]);
		// A fork on the page, on its edge, just after it, below every count and at the last one.
		for (const [n, from] of [[3, undefined], [498, 497], [499, 498], [499, undefined], [500, 499], [599, 499], [600, 499]] as const) {
			expect((await send(id, upTo(n, { 1: 'fork' }), from)).status, String(n)).toBe(409);
		}
		expect((await send(id, upTo(601, { 1: 'fork' }), 600)).status).toBe(422);
		expect((await send(id, upTo(601), 600)).status).toBe(201);
		expect((await send(id, upTo(640), 601)).status).toBe(201);
		expect(await Promise.all(afters.map((a) => fresh(LOG, a)))).toEqual(before);
		// The control: the same rows under another session, where a row lands on the page.
		const gate = await fresh('gate');
		expect((await send(id, upTo(3), undefined, { session: 'gate' })).status).toBe(201);
		expect(await fresh('gate')).not.toEqual(gate);
	}, 60_000);

	it('are served from the cache: the same body, no row read, and even with the store gone', async () => {
		const id = await makeIdentity();
		await oldLog(id, LOG);
		const m = metered();
		const first = await call(url(id, LOG), {}, m.env);
		const text = await first.text();
		const readByPage = m.seen.read;
		expect(first.headers.get('Cache-Control')).toBe('public, max-age=86400, immutable');
		expect(JSON.parse(text).receipts).toHaveLength(500);
		m.seen.statements = 0;
		const again = await call(`${url(id, LOG)}&other=1`, {}, m.env);
		expect(await again.text()).toBe(text);
		expect(m.seen.statements).toBe(0);
		expect(Object.fromEntries(again.headers)).toEqual(Object.fromEntries(first.headers));
		expect((await call(url(id, LOG), {}, { ...testEnv, WITNESS_DB: undefined })).status).toBe(200);
		// The rest: the last page changes, so it is asked for each time.
		const rest = url(id, LOG, JSON.parse(text).next_after);
		const last = await call(rest, {}, m.env);
		expect([last.headers.get('Cache-Control'), (await last.json() as { receipts: unknown[] }).receipts.length]).toEqual(['no-store', 3]);
		expect((await call(rest, {}, { ...testEnv, WITNESS_DB: undefined })).status).toBe(503);
		console.log(`WITNESS_PAGE_COST full_page_rows_read=${readByPage}`);
	});

	it('exactly 500 receipts are not a full page: the 501st shows', async () => {
		const id = await makeIdentity();
		const e = upTo(500);
		await db().batch([...Array.from({ length: 499 }, (_, i) => seed(id, LOG, i + 1, page(i + 1))), seed(id, LOG, 500, tag(await mth(e)))]);
		const get = async () => { const r = await call(url(id, LOG)); return [r.headers.get('Cache-Control'), await r.json() as { next_after?: string }] as const; };
		const [cc, p] = await get();
		expect([cc, p.next_after]).toEqual(['no-store', undefined]);
		expect((await send(id, upTo(501), 500)).status).toBe(201);
		const [cc2, p2] = await get();
		expect([cc2, p2.next_after]).toEqual(['public, max-age=86400, immutable', `500:${tag(await mth(e))}`]);
	});

	it('are never kept for another session, whose headers are as before', async () => {
		const id = await makeIdentity();
		await oldLog(id, 'gate');
		const one = await call(url(id, 'gate'));
		const text = await one.text();
		expect([one.headers.get('Cache-Control'), JSON.parse(text).receipts.length]).toEqual([null, 500]);
		expect((await send(id, upTo(3), undefined, { session: 'gate' })).status).toBe(201);
		const two = await (await call(url(id, 'gate'))).text();
		expect(two).not.toBe(text);
		expect(two).toContain(tag(await mth(upTo(3))));
	});

	it('a page reads the rows it asks for and one more; asking for what is new reads next to none', async () => {
		const id = await makeIdentity();
		await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 20000)
			INSERT INTO witness_checkpoints (${COLUMNS}) SELECT ?1, ?2, n, 'sha256:' || printf('%064x', n), '{}', 'sha256:' || n, 'x', '2026-12-22', 'false', json_object('count', n), 'x' FROM c`).bind(id.kid, LOG).run();
		const cost = async (after: [number, string]) => { const r = await db().prepare(witnessSql().page).bind(id.kid, LOG, ...after, 501).all(); return [r.results.length, r.meta.rows_read]; };
		for (const [at, returned] of [[0, 501], [1, 501], [9_000, 501], [19_499, 501], [19_990, 10], [19_999, 1], [20_000, 0]]) {
			const [n, read] = await cost([at, at ? page(at) : '']);
			expect(n, String(at)).toBe(returned);
			expect(read, String(at)).toBeLessThanOrEqual(returned + 1);
		}
		const got = await (await call(url(id, LOG, `19998:${page(19_998)}`))).json() as { receipts: { count: number }[]; next_after?: string };
		expect([got.receipts.map((r) => r.count), got.next_after]).toEqual([[19_999, 20_000], undefined]);
		expect((await (await call(url(id, LOG, `20000:${page(20_000)}`))).json() as { receipts: unknown[] }).receipts).toEqual([]);
	});
});

describe('witness: latest=1, the newest receipt only', () => {
	const COLUMNS = 'kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at';
	const url = (kid: string, session: string, more = '&latest=1') => `${PATH}?${new URLSearchParams({ kid, session_id: session })}${more}`;
	const get = async (path: string, e?: Record<string, unknown>) => { const r = await call(path, {}, e); return { status: r.status, cache: r.headers.get('Cache-Control'), body: await r.json() as Record<string, any> }; };

	it('is the last one of the list, in the same form, and never kept: the next receipt shows at once', async () => {
		const id = await makeIdentity();
		for (const session of [LOG, 'gate']) {
			expect(await get(url(id.kid, session))).toEqual({ status: 200, cache: 'no-store', body: { kid: id.kid, session_id: session, receipts: [] } });
			let from: number | undefined;
			for (const n of [2, 3, 7]) {
				expect((await send(id, upTo(n), session === LOG ? from : undefined, { session })).status).toBe(201);
				from = n;
				const all = await get(url(id.kid, session, ''));
				expect(await get(url(id.kid, session))).toEqual({ status: 200, cache: 'no-store', body: { ...all.body, receipts: [all.body.receipts.at(-1)] } });
				expect(all.body.receipts.at(-1).count).toBe(String(n));
			}
		}
	});

	it('reads one row of 20,000, and the first page in the cache is not its answer', async () => {
		const id = await makeIdentity();
		for (const session of [LOG, 'gate']) {
			await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 20000)
				INSERT INTO witness_checkpoints (${COLUMNS}) SELECT ?1, ?2, n, 'sha256:' || printf('%064x', n), '{}', 'sha256:' || ?2 || n, 'x', '2026-12-22', 'false', json_object('count', n), 'x' FROM c`).bind(id.kid, session).run();
			await get(url(id.kid, session, '')); // also asks for the address's count of the day, once an isolate
			const rows: number[] = [];
			const wrap = (st: D1PreparedStatement): unknown => {
				const all = async () => { const r = await st.all(); rows.push(r.meta.rows_read); return r; };
				return { bind: (...a: unknown[]) => wrap(st.bind(...a)), all, run: all, first: async () => (await all()).results[0] ?? null };
			};
			const got = await get(url(id.kid, session), { ...testEnv, WITNESS_DB: { prepare: (q: string) => wrap(db().prepare(q)) } });
			expect(got.body).toEqual({ kid: id.kid, session_id: session, receipts: [{ count: 20_000 }] });
			console.log(`WITNESS_LATEST_COST session=${session} rows_read=${JSON.stringify(rows)}`);
			expect(rows).toEqual([1]);
			expect((await get(url(id.kid, session), { ...testEnv, WITNESS_DB: undefined })).status).toBe(503);
		}
	}, 60_000);

	it('does not go with after and takes no other value: 400, never a list that could pass for it', async () => {
		const id = await makeIdentity();
		for (const more of ['&latest=1&after=1:' + tag(await mth(upTo(1))), '&latest=0', '&latest=', '&latest=true', '&latest=1&after=']) {
			expect(await get(url(id.kid, LOG, more)), more).toMatchObject({ status: 400, body: { error: 'bad_request' } });
		}
	});

	it('the spec and OpenAPI state it', async () => {
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		expect(doc.query.path).toContain('&latest=1');
		expect(doc.query.latest).toContain('costs one row however long the session is');
		expect(doc.query.errors).toContain('a latest that is not 1 or comes with after');
		const api = await (await call('/openapi.json')).json() as Record<string, any>;
		expect(api.paths[PATH].get.parameters.find((p: { name: string }) => p.name === 'latest')).toMatchObject({ in: 'query', required: false, schema: { type: 'string', enum: ['1'] } });
	});
});

describe('witness logs: two at once', () => {
	it('one of several different extensions is stored; the others are refused with it, and count against nothing', async () => {
		const id = await makeIdentity();
		let base = upTo(3);
		await send(id, base);
		for (let round = 0; round < 6; round++) {
			const versions = [0, 1, 2, 3].map((v) => [...base, ...Array.from({ length: 1 + (v % 3) }, (_, i) => `round ${round} version ${v} entry ${i}`)]);
			const got = await Promise.all(versions.map((v) => send(id, v, base.length)));
			expect(got.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
			const at = got.findIndex((r) => r.status === 201);
			for (const [i, r] of got.entries()) if (i !== at) expect(r.body.latest).toEqual(got[at].body);
			base = versions[at];
		}
		const all = await rows();
		expect(all).toHaveLength(7);
		// One chain: each extends the one stored before it.
		expect(all.map((r) => JSON.parse(r.receipt_json).extends_count)).toEqual(['0', ...all.slice(0, -1).map((r) => String(r.count))]);
		const receipts = all.map((r) => JSON.parse(r.receipt_json));
		expect(receipts.map((r) => r.extends_receipt_sha256)).toEqual(['', ...await Promise.all(receipts.slice(0, -1).map(hashOf))]);
		expect(await usage()).toEqual({ [`key:${id.kid}`]: 7, anon: 7 });
	});

	it('the same extension twice at once is one row, counted once, and both get its receipt', async () => {
		const id = await makeIdentity();
		await send(id, upTo(3));
		const got = await Promise.all([send(id, upTo(6), 3), send(id, upTo(6), 3)]);
		expect(got.map((r) => r.status).sort()).toEqual([200, 201]);
		expect(got[0].body).toEqual(got[1].body);
		expect(await usage()).toEqual({ [`key:${id.kid}`]: 2, anon: 2 });
	});

	it('two first checkpoints at once: one is stored', async () => {
		const id = await makeIdentity();
		const got = await Promise.all([send(id, upTo(3)), send(id, upTo(4, { 1: 'x' })), send(id, upTo(3, { 2: 'x' }))]);
		expect(got.map((r) => r.status).sort()).toEqual([201, 409, 409]);
		expect(await rows()).toHaveLength(1);
	});
});

// The rule on which everything rests holds for whoever pays, too.
describe('witness logs: one history for paying customers', () => {
	const account = async () => {
		const raw = `ho_live_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
		await env.ORACLE_API_KEYS.put(hex(await sha(enc.encode(raw))), JSON.stringify({ plan: 'evidence_starter', status: 'active' }));
		return { headers: { Authorization: `Bearer ${raw}` } };
	};
	// One x402 payment, and a facilitator that accepts every one and counts its settlements.
	const payment = () => {
		const settled = { n: 0 };
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input instanceof Request ? input.url : input);
			if (!url.includes('cdp.coinbase.com')) return new Response('{}', { status: 503 });
			if (url.includes('/settle')) settled.n++;
			return Response.json(url.includes('/verify') ? { isValid: true } : { success: true, txHash: `0x${'b5'.repeat(32)}` });
		});
		return { settled, headers: { 'Witness-Spec': '0.6', 'X-Payment': btoa(JSON.stringify({ x402Version: 1, scheme: 'exact', network: 'base', payload: { signature: '0x1' } })) } };
	};
	afterEach(() => vi.restoreAllMocks());

	for (const [who, prepare, code] of [['an Evidence key', account, 409], ['an x402 payment', async () => payment(), 409]] as const) {
		it(`${who} gets no receipt for a fork, a rollback or a wrong proof`, async () => {
			const [id, x] = [await makeIdentity(), await prepare()];
			expect((await send(id, upTo(5), undefined, x)).status).toBe(201);
			const before = await rows();
			for (const [entries, from, error] of [[upTo(5, { 2: 'x' }), undefined, 'other_log_at_count'], [upTo(4), undefined, 'count_behind_latest'], [upTo(8), undefined, 'consistency_proof_required'], [upTo(8, { 2: 'x' }), 5, 'consistency_proof_invalid']] as const) {
				const r = await send(id, entries, from, x);
				expect([r.status, r.body.error, r.body.latest?.count]).toEqual([error === 'consistency_proof_invalid' ? 422 : code, error, '5']);
			}
			expect(await rows()).toEqual(before);
			expect((await send(id, upTo(8), 5, x)).status).toBe(201);
			if ('settled' in x) expect(x.settled.n).toBe(2);
		});

		it(`${who}: of several versions that arrive at once one is stored, the first ones too`, async () => {
			const x = await prepare();
			for (const [base, from] of [[3, 3], [0, undefined]] as const) {
				const id = await makeIdentity();
				await db().prepare('DELETE FROM witness_checkpoints').run();
				if (from) await send(id, upTo(base), undefined, x);
				const settledBefore = 'settled' in x ? x.settled.n : 0;
				const got = await Promise.all([0, 1, 2, 3].map((v) => send(id, [...upTo(base), `v${v}`], from, x)));
				expect(got.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
				expect(await rows()).toHaveLength(from ? 2 : 1);
				// Nobody pays for a receipt that he didn't get.
				if ('settled' in x) expect(x.settled.n - settledBefore).toBe(1);
			}
		});
	}
});

describe('witness logs: the receipt before', () => {
	it('is named by its hash, signed, and always earlier, even when this server\'s clock is behind', async () => {
		const id = await makeIdentity();
		const one = (await send(id, upTo(3))).body;
		const two = (await send(id, upTo(8), 3)).body;
		expect([one.extends_receipt_sha256, two.extends_receipt_sha256]).toEqual(['', await hashOf(one)]);
		expect(await verifies({ ...two, extends_receipt_sha256: await hashOf(two) })).toBe(false);
		// The latest one as another server with a clock two days ahead would have stored it.
		const ahead = new Date(Date.now() + 2 * 86_400_000).toISOString();
		await db().prepare('UPDATE witness_checkpoints SET received_at = ?1, receipt_json = json_set(receipt_json, \'$.received_at\', ?1) WHERE count = 8').bind(ahead).run();
		const stored = JSON.parse((await rows())[1].receipt_json);
		const three = (await send(id, upTo(9), 8)).body;
		expect(three).toMatchObject({ received_at: new Date(Date.parse(ahead) + 1).toISOString(), extends_count: '8', extends_receipt_sha256: await hashOf(stored) });
		expect(await verifies(three)).toBe(true);
	});

	it('is the one it was stored after, also when another arrives between the reading and the storing', async () => {
		const id = await makeIdentity();
		await send(id, upTo(3));
		// D1 where a second request is answered in full just before the first one's insert.
		let between: (() => Promise<unknown>) | null = async () => expect((await send(id, upTo(5), 3)).status).toBe(201);
		const overtaken = { ...testEnv, WITNESS_DB: new Proxy(db(), { get: (t, p) => (p === 'prepare' ? (q: string) => {
			if (!between || !q.startsWith('INSERT OR IGNORE INTO witness_checkpoints')) return t.prepare(q);
			return { bind: (...v: unknown[]) => ({ run: async () => { const f = between!; between = null; await f(); return t.prepare(q).bind(...v).run(); } }) };
		} : (t[p as keyof D1Database] as (...x: unknown[]) => unknown).bind(t)) }) };
		const r = await send(id, upTo(9), 3, { env: overtaken });
		expect([r.status, r.body.error, r.body.latest.count]).toEqual([409, 'consistency_from_count_mismatch', '5']);
		expect(await rows()).toHaveLength(2);
	});
});

describe('witness logs: the name', () => {
	const ID = /^wl1-[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
	it('has one spelling; every other "wl<digits>-" is 400 unknown_log_version, whatever else is in the body', async () => {
		const id = await makeIdentity();
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		expect(doc.submit.witness_logs.applies_to).toContain(ID.source);
		// 43 characters that end in each of the 64: 16 name 32 bytes in the one form.
		const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
		let good = 0;
		for (const c of alphabet) {
			const session = `wl1-${'x'.repeat(42)}${c}`;
			const canonical = b64u(Uint8Array.from(atob(session.slice(4).replace(/-/g, '+').replace(/_/g, '/') + '='), (x) => x.charCodeAt(0))) === session.slice(4);
			const r = await send(id, upTo(1), undefined, { session });
			expect([r.status, r.body.error], session).toEqual(canonical ? [201, undefined] : [400, 'unknown_log_version']);
			if (canonical) good++;
		}
		expect(good).toBe(16);
		const uuid = crypto.randomUUID();
		for (const session of ['wl1-', `wl1-${uuid}`, 'wl1-test', LOG.slice(0, -1), `${LOG}A`, LOG.replace('t', '+'), LOG.replace('wl1', 'wl2'), LOG.replace('wl1', 'wl01'), 'wl0-x', 'wl12345-', `${LOG}\n`]) {
			for (const x of [{ session }, { session, consistency: { from_count: 1, path: [] } }, { session, sig: 'x' }]) {
				const r = await send(id, upTo(1), undefined, x);
				expect([r.status, r.body.error], JSON.stringify(x)).toEqual([400, 'unknown_log_version']);
			}
		}
		for (const session of ['wl-x', 'wlx1-a', 'Wl1-a', ' wl1-a', 'wl1', 'wl1_a']) expect((await send(id, upTo(1), undefined, { session })).status, session).toBe(201);
	});

	it('receipts already stored under a refused name stay as they are: listed, in batches, and never added to', async () => {
		const id = await makeIdentity();
		const session = `wl1-${crypto.randomUUID()}`;
		await send(id, upTo(2), undefined, { session: 'gate' });
		await db().prepare('UPDATE witness_checkpoints SET session_id = ?').bind(session).run();
		const before = await rows();
		expect((await send(id, upTo(2), undefined, { session })).body.error).toBe('unknown_log_version');
		const res = await call(`${PATH}?kid=${id.kid}&session_id=${session}`);
		expect([res.status, (await res.json() as { receipts: unknown[] }).receipts]).toEqual([200, before.map((r) => JSON.parse(r.receipt_json))]);
		expect(await rows()).toEqual(before);
	});

	it('has at most 2^39 entries', async () => {
		const id = await makeIdentity();
		const at = async (count: number, session: string) => {
			const unsigned = { v: 'evidence.action/1', type: 'checkpoint', session_id: session, count, last_entry_hash: tag(await mth(['x'])), ts: '2026-12-22T10:00:00.000Z', kid: id.kid };
			const r = await call(PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checkpoint: { ...unsigned, sig: b64u(await ed.signAsync(enc.encode(sortedJson(unsigned)), id.sk)) }, public_key_jwk: { kty: 'OKP', crv: 'Ed25519', x: id.x } }) });
			return [r.status, (await r.json() as { error?: string }).error];
		};
		expect(await at(2 ** 39 + 1, LOG)).toEqual([400, 'bad_checkpoint_field']);
		expect(await at(2 ** 39, LOG)).toEqual([201, undefined]);
		expect(await at(2 ** 39 + 1, 'gate')).toEqual([201, undefined]);
	});
});

describe('witness logs: cost', () => {
	it('finding the latest and storing the next read a few rows, however long the log', async () => {
		const id = await makeIdentity();
		const { latest, logInsert } = witnessSql();
		await db().prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 3000)
			INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
			SELECT ?1, ?2, n, 'h', '{}', 'sha256:' || n, 'x', '2026-12-22', 'false', '{}', 'x' FROM c`).bind(id.kid, LOG).run();
		const read = await db().prepare(latest).bind(id.kid, LOG).all<{ count: number }>();
		expect(read.results[0].count).toBe(3000);
		expect(read.meta.rows_read).toBeLessThanOrEqual(2);
		// CHANGED (0.7): the insert depends on the latest receipt itself, not on its count alone.
		const values = (n: number, after: string) => [id.kid, LOG, n, 'h', '{}', `sha256:${n}`, 'x', '2026-12-22', 'false', '{}', 'x', null, null, after, 0];
		const stale = await db().prepare(logInsert).bind(...values(3002, '{ }')).run();
		expect([stale.meta.changes, stale.meta.rows_written]).toEqual([0, 0]);
		const next = await db().prepare(logInsert).bind(...values(3001, '{}')).run();
		expect([next.meta.changes, next.meta.rows_written]).toEqual([1, 5]);
		expect(next.meta.rows_read).toBeLessThanOrEqual(6);
	});
});

describe('witness logs: what is served about it', () => {
	it('the spec states the rule, the field and the limit; OpenAPI has the member, the 409 and the field', async () => {
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		expect(doc.submit.witness_logs.does_not_show).toContain('That the witness itself did not sign two versions.');
		expect(doc.submit.checks.find((c: { error: string }) => c.error === 'bad_consistency').rule).toContain('1 to 40 strings');
		expect(doc.receipt.field_notes.extends_count).toContain('"0" for the log\'s first');
		expect(doc.receipt.fields).not.toContain('extends_count');
		const api = await (await call('/openapi.json')).json() as Record<string, any>;
		const post = api.paths[PATH].post;
		const body = post.requestBody.content['application/json'].schema;
		expect(body.required).toEqual(['checkpoint', 'public_key_jwk']);
		expect(body.properties.consistency.properties.path.maxItems).toBe(40);
		const named = (status: string) => post.responses[status].content['application/json'].schema.properties.error.enum;
		expect(named('422')).toEqual(['consistency_proof_invalid']);
		expect([...named('409'), ...named('422')]).toEqual(Object.keys(doc.submit.witness_logs.refusals.errors));
		expect(api.components.schemas.WitnessReceipt.properties.extends_count).toBeTruthy();
		expect(api.components.schemas.WitnessReceipt.properties.extends_receipt_sha256).toBeTruthy();
		expect(api.components.schemas.WitnessReceipt.required).not.toContain('extends_count');
		expect(doc.unknown_fields).toContain('accepts members it does not know');
		expect(doc.origins.batch_log).toContain('"headlessoracle.com/witness/batches"');
	});
});
