import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import * as ed from '@noble/ed25519';
import worker, { clearWitnessSchemaCache, ensureWitnessSchema, clearApiKeyCache, witnessSql } from '../src';
import { consistencyHolds } from '../src/rfc6962';

// Witness logs, witness-spec/0.7 submit.witness_logs: a checkpoint of a session_id that
// begins with "wl1-" gets a receipt only when a consistency proof shows that it extends
// the latest one. The trees and proofs here are written out from RFC 6962 sections 2.1
// and 2.1.2, not made with the worker's own code. Keys are made on each run.

const PATH = '/v1/witness/checkpoints';
const LOG = 'wl1-test';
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
	const { keys } = await (await call('/v5/keys')).json() as { keys: { key_id: string; public_key: string }[] };
	return ed.verifyAsync(fromHex(signature), enc.encode(sortedJson(signed)), fromHex(keys.find((k) => k.key_id === receipt.public_key_id)!.public_key));
}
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
			expect(r.status, error).toBe(409);
			expect(r.body).toEqual({ error, message: doc.submit.witness_logs.refusals.errors[error], latest: last, docs: 'https://api.headlessoracle.com/v1/witness/spec' });
		}
		expect(new Set(cases.map((c) => c[0]))).toEqual(new Set(Object.keys(doc.submit.witness_logs.refusals.errors)));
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
		expect((await send(id, upTo(2), undefined, { session: 'wl1-other' })).body.extends_count).toBe('0');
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
		// The longest one passes this check, in a body with the longest session_id.
		const r = await send(id, upTo(9), undefined, { consistency: { from_count: Number.MAX_SAFE_INTEGER, path: Array(40).fill(h) }, session: LOG.padEnd(128, 'x'), sig: 'A'.repeat(86), env: noStore });
		expect(r.body.error).toBe('bad_signature');
	});

	it('is refused before any payment is looked at, and also when its key has no allowance left', async () => {
		const id = await makeIdentity();
		await send(id, upTo(5));
		const paid = { headers: { 'Witness-Spec': '0.6', 'X-Payment': 'not a payment' }, env: { ...testEnv, ORACLE_PAYMENT_ADDRESS: `0x${'1'.repeat(40)}` } };
		expect(await send(id, upTo(9, { 1: 'x' }), 5, paid)).toMatchObject({ status: 409, body: { error: 'consistency_proof_invalid' } });
		expect((await send(id, upTo(9), 5, paid)).status).toBe(402);
		await db().prepare('UPDATE witness_usage SET n = 600 WHERE pool = ?').bind(`key:${id.kid}`).run();
		expect((await send(id, upTo(9, { 1: 'x' }), 5)).status).toBe(409);
		expect((await send(id, upTo(9), 5)).status).toBe(429);
		expect(await rows()).toHaveLength(1);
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
		const values = (n: number, after: number) => [id.kid, LOG, n, 'h', '{}', `sha256:${n}`, 'x', '2026-12-22', 'false', '{}', 'x', null, null, after];
		const stale = await db().prepare(logInsert).bind(...values(3002, 2999)).run();
		expect([stale.meta.changes, stale.meta.rows_written]).toEqual([0, 0]);
		const next = await db().prepare(logInsert).bind(...values(3001, 3000)).run();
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
		expect(post.responses['409'].content['application/json'].schema.properties.error.enum).toEqual(Object.keys(doc.submit.witness_logs.refusals.errors));
		expect(api.components.schemas.WitnessReceipt.properties.extends_count).toBeTruthy();
		expect(api.components.schemas.WitnessReceipt.required).not.toContain('extends_count');
	});
});
