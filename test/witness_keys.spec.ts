import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as ed from '@noble/ed25519';
import worker, {
	clearWitnessSchemaCache, ensureWitnessSchema, ensureHoRecordSchema, clearHoRecordSchemaCache,
	pendingWitnessKeyChange, runWatchdog, runWitnessAnchorJob, witnessHandoverFault,
} from '../src';
import vectors from './fixtures/witness-handover-vectors.json';

// The witness's own signing key: what it signs, what happens without one, the check of a
// chain of handovers, and a change of key walked through receipts, batches and routes, once
// planned and once after a theft. All keys are made on each run. What a verifier decides is
// written out here from the served rules, not taken from the worker.

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jcs = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
const sha = async (...p: Uint8Array[]) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(p.flatMap((x) => [...x]))));
const tag = (h: Uint8Array) => `sha256:${hex(h)}`;
const hashOf = async (o: Record<string, unknown>) => tag(await sha(enc.encode(jcs(o))));

type Str = Record<string, string>;
interface Key { sk: Uint8Array; pub: string; id: string }
const makeKey = async (id: string): Promise<Key> => { const sk = ed.utils.randomSecretKey(); return { sk, pub: hex(await ed.getPublicKeyAsync(sk)), id }; };
const pledgeOf = async (k: Key) => tag(await sha(fromHex(k.pub)));
const sign = async (o: Str, k: Key) => hex(await ed.signAsync(enc.encode(jcs(o)), k.sk));
const verifies = (o: Str, pub: string) => { const { signature, ...rest } = o; return ed.verifyAsync(fromHex(signature), enc.encode(jcs(rest)), fromHex(pub)); };

async function handover(from: Key, to: Key, next: Key, previous: Str | null, change: Str = {}, signers: [Key, Key] = [from, to]): Promise<Str> {
	const body: Str = {
		type: 'witness.key-handover/1', witness: 'headlessoracle.com', sequence: previous ? String(Number(previous.sequence) + 1) : '1',
		previous_handover_sha256: previous ? await hashOf(previous) : '', from_key_id: from.id, from_key: from.pub, to_key_id: to.id, to_key: to.pub, algorithm: 'ed25519',
		reason: 'planned', effective_at: previous ? '2028-03-01T00:00:00.000Z' : '2027-03-01T00:00:00.000Z', last_batch: '412', last_batch_sha256: `sha256:${'4'.repeat(64)}`, next_key_sha256: await pledgeOf(next), ...change,
	};
	const h = { from_signature: body.reason === 'planned' ? await sign(body, signers[0]) : '', ...body };
	return { ...h, signature: await sign(h, signers[1]) };
}

const allow = { limit: async () => ({ success: true }) };
const base = { ...env, WITNESS_POST_RL: allow, WITNESS_GET_RL: allow, WITNESS_ACCT_RL: allow } as unknown as typeof env;
const withKey = (k: Key, more: Str = {}) => ({ ...base, WITNESS_LOG_PRIVATE_KEY: hex(k.sk), WITNESS_LOG_KEY_ID: k.id, ...more }) as typeof env;
const changeTo = async (from: Key, to: Key, next: Key, reason: string, more: Record<string, unknown> = {}): Promise<Str> => ({
	WITNESS_FIRST_PLEDGE_SHA256: await pledgeOf(to), WITNESS_LOG_NEXT_PRIVATE_KEY: hex(to.sk),
	WITNESS_KEY_CHANGE: JSON.stringify({ from_key_id: from.id, from_key: from.pub, to_key_id: to.id, to_key: to.pub, reason, next_key_sha256: await pledgeOf(next), ...more }),
});
async function call(path: string, e: typeof env, init: RequestInit = {}) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`http://example.com${path}`, init), e, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}
const getJson = async (path: string, e: typeof env = base) => (await call(path, e)).json() as Promise<any>;
const noCalendar = async () => new Response('down', { status: 503 });
const job = (e: typeof env, upkeep = false) => runWitnessAnchorJob(e, { fetch: noCalendar, upkeep });

// A log that grows by one entry at a time, with its RFC 6962 proofs.
const largestBelow = (n: number) => { let k = 1; while (k * 2 < n) k *= 2; return k; };
async function mth(d: string[]): Promise<Uint8Array> {
	if (d.length === 1) return sha(new Uint8Array([0]), enc.encode(d[0]));
	const k = largestBelow(d.length);
	return sha(new Uint8Array([1]), await mth(d.slice(0, k)), await mth(d.slice(k)));
}
async function subproof(m: number, d: string[], whole: boolean): Promise<Uint8Array[]> {
	if (m === d.length) return whole ? [] : [await mth(d)];
	const k = largestBelow(d.length);
	return m <= k ? [...await subproof(m, d.slice(0, k), whole), await mth(d.slice(k))] : [...await subproof(m - k, d.slice(k), false), await mth(d.slice(0, k))];
}
const LOG = `wl1-${'k'.repeat(42)}A`;
async function makeLog(session = LOG) {
	const sk = ed.utils.randomSecretKey();
	const x = b64u(await ed.getPublicKeyAsync(sk));
	const kid = b64u(await sha(enc.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)));
	const entries: string[] = [];
	const post = async (e: typeof env, d: string[], from: number, isLog: boolean) => {
		const cp = { v: 'evidence.action/1', type: 'checkpoint', session_id: session, count: d.length, last_entry_hash: tag(await mth(d)), ts: '2026-12-23T00:00:00.000Z', kid };
		const sig = b64u(await ed.signAsync(enc.encode(jcs(cp)), sk));
		const consistency = isLog && from ? { consistency: { from_count: from, path: (await subproof(from, d, true)).map(tag) } } : {};
		const res = await call('/v1/witness/checkpoints', e, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checkpoint: { ...cp, sig }, public_key_jwk: { kty: 'OKP', crv: 'Ed25519', x }, ...consistency }) });
		return { status: res.status, headers: res.headers, body: await res.json() as Str };
	};
	return {
		kid, query: `kid=${kid}&session_id=${session}`,
		add: async (e: typeof env) => {
			const next = [...entries, `entry ${entries.length + 1}`];
			const r = await post(e, next, entries.length, session.startsWith('wl1-'));
			if (r.status === 201) entries.push(next[next.length - 1]);
			return r;
		},
		repeat: (e: typeof env, n: number) => post(e, entries.slice(0, n), 0, false),
	};
}
const statements = async (): Promise<{ batch: Str; sha256: string }[]> => (await getJson('/v1/witness/anchors')).anchors;
const receiptsOf = async (query: string): Promise<Str[]> => (await getJson(`/v1/witness/checkpoints?${query}`)).receipts;

beforeEach(async () => {
	clearWitnessSchemaCache();
	await ensureWitnessSchema(env);
	for (const t of ['witness_checkpoints', 'witness_usage', 'witness_anchors', 'witness_anchor_leaves', 'witness_anchor_ots', 'witness_handovers']) await env.WITNESS_DB!.prepare(`DELETE FROM ${t}`).run();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('witness keys: what each signs', () => {
	it('receipts of witness logs and every batch statement by the witness\'s own key, other receipts by the key of /v5/keys', async () => {
		const [log, gate] = [await makeLog(), await makeLog('gate')];
		const [a, b] = [await log.add(base), await gate.add(base)];
		await job(base);
		const res = await call('/v1/witness/keys', base);
		expect([res.status, res.headers.get('Cache-Control'), res.headers.get('Access-Control-Allow-Origin')]).toEqual([200, 'public, max-age=300', '*']);
		const { keys, handovers } = await res.json() as { keys: (Str & { signs: string[] })[]; handovers: unknown[] };
		const v5 = (await getJson('/v5/keys')).keys;
		expect(handovers).toEqual([]);
		expect(keys.map((k) => [k.key_id, k.signs])).toEqual([[env.WITNESS_LOG_KEY_ID, ['witness_log_receipts', 'batch_statements']], [env.PUBLIC_KEY_ID, ['other_receipts', 'payment_attestations']]]);
		const { signs: _s, ...main } = keys[1];
		expect([main]).toEqual(v5);
		const [{ batch }] = await statements();
		expect([a.body.public_key_id, batch.public_key_id, b.body.public_key_id]).toEqual([keys[0].key_id, keys[0].key_id, keys[1].key_id]);
		expect([await verifies(a.body, keys[0].public_key), await verifies(batch, keys[0].public_key), await verifies(b.body, keys[1].public_key)]).toEqual([true, true, true]);
		expect([await verifies(a.body, keys[1].public_key), await verifies(batch, keys[1].public_key), await verifies(b.body, keys[0].public_key)]).toEqual([false, false, false]);
		expect(JSON.stringify(keys)).not.toContain(env.WITNESS_LOG_PRIVATE_KEY);
		expect((await call('/v1/witness/keys', base, { method: 'POST' })).status).toBe(405);
		expect((await call('/v1/witness/keys', { ...base, WITNESS_DB: undefined } as typeof env)).status).toBe(503);
	});

	it('the spec and OpenAPI name the fields a handover has', async () => {
		const [doc, api] = [await getJson('/v1/witness/spec'), await getJson('/openapi.json')];
		const [a, b, c] = await Promise.all(['a', 'b', 'c'].map(makeKey));
		const members = Object.keys(await handover(a, b, c, null)).sort();
		expect([...doc.keys.handover.fields, 'signature'].sort()).toEqual(members);
		expect(api.paths['/v1/witness/keys'].get.responses['200'].content['application/json'].schema.properties.handovers.items.required.slice().sort()).toEqual(members);
	});
});

describe('witness keys: without a usable key of its own', () => {
	const recordMessage = async (e: typeof env, now: Date) => {
		clearHoRecordSchemaCache();
		await ensureHoRecordSchema(e);
		await env.HALT_ARCHIVE!.prepare(`INSERT OR IGNORE INTO ho_records (date, sequence, record_json, record_sha256, entry_hash, created_at) VALUES ('2026-12-22', 1, '{}', 'x', 'x', 'x')`).run();
		const mails: string[] = [];
		await runWatchdog({ ...e, RESEND_API_KEY: 're_x' } as typeof env, { now, fetch: async (u, i) => { if (u.includes('resend')) mails.push(JSON.parse(String(i?.body)).subject + JSON.parse(String(i?.body)).text); return new Response('no', { status: u.includes('resend') ? 200 : 500 }); } });
		return mails.filter((m) => m.includes('watchdog_witness_anchors'));
	};

	it('a log\'s checkpoint is 503 witness_key_unconfigured and leaves no trace; everything else works; no batch; the alarm says so once', async () => {
		const main = env.ED25519_PRIVATE_KEY;
		const own = env.WITNESS_LOG_PRIVATE_KEY!;
		const [log, gate] = [await makeLog(), await makeLog('gate')];
		expect((await log.add(base)).status).toBe(201);
		const cases: [string, Record<string, string | undefined>][] = [
			['unset', { WITNESS_LOG_PRIVATE_KEY: undefined, WITNESS_LOG_KEY_ID: undefined }], ['no id', { WITNESS_LOG_KEY_ID: undefined }], ['no key', { WITNESS_LOG_PRIVATE_KEY: undefined }],
			['malformed', { WITNESS_LOG_PRIVATE_KEY: own.slice(1) }], ['the key of everything else', { WITNESS_LOG_PRIVATE_KEY: main }], ['the id of everything else', { WITNESS_LOG_KEY_ID: env.PUBLIC_KEY_ID }], ['an id that clients refuse', { WITNESS_LOG_KEY_ID: 'witness 2026 v1' }],
		];
		const usage = async () => (await env.WITNESS_DB!.prepare(`SELECT pool, n FROM witness_usage WHERE pool != 'rows-read' ORDER BY pool`).all()).results;
		for (const [what, change] of cases) {
			const without = { ...base, ...change } as typeof env;
			const before = await usage();
			const r = await log.add(without);
			expect([r.status, r.body.error, r.headers.get('Retry-After')], what).toEqual([503, 'witness_key_unconfigured', '3600']);
			expect(await usage(), what).toEqual(before);
			// Stored ones are still answered, listed and checked; other sessions get receipts.
			expect((await log.repeat(without, 1)).status, what).toBe(200);
			expect((await gate.add(without)).body.public_key_id, what).toBe(env.PUBLIC_KEY_ID);
			expect(await job(without), what).toMatchObject({ batch: null, receipts: 0 });
		}
		expect(await receiptsOf(log.query)).toHaveLength(1);
		const without = { ...base, WITNESS_LOG_PRIVATE_KEY: undefined } as unknown as typeof env;
		expect((await getJson('/v1/witness/keys', without)).keys.map((k: Str) => k.key_id)).toEqual([env.PUBLIC_KEY_ID]);
		const mails = await recordMessage(without, new Date());
		expect(mails).toHaveLength(1);
		expect(mails[0]).toContain('no signing key of its own');
		expect(await recordMessage(without, new Date(Date.now() + 3 * 3600_000))).toEqual([]);
		// With the key, the waiting receipts get their batch.
		expect(await job(base)).toMatchObject({ batch: 1, receipts: 8 });
	});
});

describe('witness keys: a chain of handovers', () => {
	it('is accepted when whole, with members nobody knows yet, and refused for every way we know to get one wrong', async () => {
		const [a, b, c, d, thief] = await Promise.all(['a', 'b', 'c', 'd', 'x'].map(makeKey));
		const pledge = await pledgeOf(b);
		const first = await handover(a, b, c, null);
		const stolen = await handover(b, c, d, first, { reason: 'key_stolen' });
		for (const chain of [[], [first], [first, stolen], [first, await handover(b, c, d, first, { reason: 'key_lost' })], [await handover(a, b, c, null, { last_batch: '0', last_batch_sha256: '' })], [await handover(a, b, c, null, { note: 'from later' })]]) {
			expect(await witnessHandoverFault(chain, pledge)).toBeNull();
		}
		const { from_signature: _f, ...lacking } = first;
		const back = await handover(a, b, a, null);
		const bad: [string, Str[], RegExp][] = [
			['a thief of the old key names its own', [await handover(a, thief, c, null)], /not the pledged one/],
			['a thief of the offline key alone hands over, planned', [await handover(a, b, thief, null, {}, [thief, b])], /old key's signature/],
			['signed by the old key only', [await handover(a, b, c, null, {}, [a, a])], /not the new key's/],
			['a member changed after signing', [{ ...first, last_batch: '413' }], /signature/],
			['a member added after signing', [{ ...first, note: 'x' }], /signature/],
			['the old key\'s signature on a theft', [first, { ...stolen, from_signature: first.from_signature }], /any other has none/],
			['another witness', [await handover(a, b, c, null, { witness: 'example.com' })], /witness/],
			['another algorithm', [await handover(a, b, c, null, { algorithm: 'other' })], /algorithm/],
			['a member missing', [lacking as Str], /members/],
			['a member that is no string', [{ ...first, last_batch: 412 as unknown as string }], /all strings/],
			['an unknown reason', [await handover(a, b, c, null, { reason: 'other' })], /reason/],
			['no time', [await handover(a, b, c, null, { effective_at: 'soon' })], /time/],
			['a time in another form', [await handover(a, b, c, null, { effective_at: '2027-03-01T00:00:00Z' })], /time/],
			['no next pledge', [await handover(a, b, c, null, { next_key_sha256: '' })], /malformed/],
			['a batch without its hash', [await handover(a, b, c, null, { last_batch_sha256: '' })], /do not go together/],
			['no batch with a hash', [await handover(a, b, c, null, { last_batch: '0' })], /do not go together/],
			['starting at 2', [await handover(a, b, c, null, { sequence: '2' })], /next one/],
			['the second alone', [stolen], /next one/],
			['twice the first', [first, first], /next one/],
			['another predecessor', [await handover(a, b, c, null, { last_batch: '411' }), stolen], /next one/],
			['a gap', [first, await handover(a, c, d, first)], /key before/],
			['not the second pledge', [first, await handover(b, d, c, first)], /not the pledged one/],
			['an earlier second one', [first, await handover(b, c, d, first, { effective_at: '2027-02-01T00:00:00.000Z' })], /later/],
			// CHANGED (round 3): refused one step earlier, where the pledge names a used key (was /used before/).
			['back to an old key', [back, await handover(b, a, d, back)], /never be changed again/],
			['the old key\'s id on the new one', [await handover(a, { ...b, id: 'a' }, c, null)], /used before/],
		];
		for (const [what, chain, why] of bad) expect(await witnessHandoverFault(chain, pledge), what).toMatch(why);
		expect(await witnessHandoverFault([first], '')).toMatch(/not the pledged one/);
		expect(await witnessHandoverFault([await handover(a, { ...a, id: 'b' }, c, null)], await pledgeOf(a))).toMatch(/used before/);
	});

	it('is accepted and refused as in the vectors that the chirindo client is held to as well', async () => {
		expect(vectors.vectors.filter((v) => v.accept).length).toBeGreaterThan(5);
		for (const v of vectors.vectors) expect(await witnessHandoverFault(v.statements as unknown as Str[], vectors.pledge) === null, v.name).toBe(v.accept);
	});
});

// The served rule keys.handover.old_receipts: the receipts that count, by received_at after
// a planned change or a loss, by the chain of batches after a theft.
async function counted(all: Str[], proofs: Map<string, { batch: Str }>, chain: { batch: Str; sha256: string }[], keys: Str[], h: Str): Promise<Str[]> {
	const pub = new Map(keys.map((k) => [k.key_id, k.public_key]));
	for (const r of all) if (!await verifies(r, pub.get(r.public_key_id)!)) throw new Error('a signature is wrong');
	if (h.reason !== 'key_stolen') return all.filter((r) => (r.public_key_id === h.from_key_id ? r.received_at < h.effective_at : r.received_at >= h.effective_at));
	const genuine = new Set<string>();
	for (let i = chain.findIndex((s) => s.sha256 === h.last_batch_sha256); i >= 0; i = chain.findIndex((s) => s.sha256 === chain[i].batch.previous_batch_sha256)) genuine.add(chain[i].sha256);
	const good = new Set<string>();
	const byHash = new Map(await Promise.all(all.map(async (r) => [await hashOf(r), r] as const)));
	for (const [hash, r] of byHash) {
		const batch = proofs.get(hash)?.batch;
		const batched = batch && await verifies(batch, pub.get(batch.public_key_id)!) && (batch.public_key_id === h.to_key_id || genuine.has(await hashOf(batch)));
		if (r.public_key_id === h.to_key_id || batched) good.add(hash);
	}
	for (let grew = true; grew;) {
		grew = false;
		for (const hash of [...good]) {
			const before = byHash.get(hash)!.extends_receipt_sha256;
			if (before && byHash.has(before) && !good.has(before)) { good.add(before); grew = true; }
		}
	}
	return all.filter((r) => [...good].some((g) => byHash.get(g) === r));
}
const proofsOf = async (receipts: Str[]) => {
	const out = new Map<string, { batch: Str }>();
	for (const r of receipts) {
		const res = await call(`/v1/witness/anchor?${new URLSearchParams({ kid: r.kid, session_id: r.session_id, count: r.count, last_entry_hash: r.last_entry_hash })}`, base);
		if (res.status === 200) out.set(await hashOf(r), await res.json());
	}
	return out;
};
// One chain of batches, each signed by the key that was in use, and one chain of receipts.
async function assertChains(receipts: Str[], keys: Str[]) {
	const all = await statements();
	for (const [i, s] of all.entries()) {
		expect(s.batch.previous_batch_sha256).toBe(i ? all[i - 1].sha256 : '');
		expect(await verifies(s.batch, keys.find((k) => k.key_id === s.batch.public_key_id)!.public_key)).toBe(true);
	}
	for (const [i, r] of receipts.entries()) {
		expect([r.extends_count, r.extends_receipt_sha256]).toEqual(i ? [receipts[i - 1].count, await hashOf(receipts[i - 1])] : ['0', '']);
		if (i) expect(r.received_at > receipts[i - 1].received_at).toBe(true);
	}
	return all;
}

describe('witness keys: a planned change', () => {
	it('every receipt gets a batch of the old key, then the new one takes over; all of it verifies by the served rules', async () => {
		const [a, b, c, d] = await Promise.all(['witness_test_a', 'witness_test_b', 'c', 'd'].map(makeKey));
		const before = withKey(a);
		const [log, gate] = [await makeLog(), await makeLog('gate')];
		await log.add(before);
		await job(before);
		await log.add(before);
		await gate.add(before);
		// The new worker: the old key signs on until the job has run.
		const during = withKey(a, await changeTo(a, b, c, 'planned'));
		expect((await log.add(during)).body.public_key_id).toBe(a.id);
		expect((await getJson('/v1/witness/keys', during)).handovers).toEqual([]);
		expect(await job(during)).toMatchObject({ batch: 2, receipts: 3 });
		const { keys, handovers } = await getJson('/v1/witness/keys', during) as { keys: Str[]; handovers: Str[] };
		expect(handovers).toHaveLength(1);
		const [h] = handovers;
		expect(h).toMatchObject({ sequence: '1', previous_handover_sha256: '', reason: 'planned', last_batch: '2', last_batch_sha256: (await statements())[1].sha256 });
		expect(await witnessHandoverFault(handovers, await pledgeOf(b))).toBeNull();
		expect(keys.map((k) => [k.key_id, k.public_key, k.valid_from, k.valid_until])).toEqual([
			[b.id, b.pub, h.effective_at, null], [a.id, a.pub, null, h.effective_at], [env.PUBLIC_KEY_ID, env.ED25519_PUBLIC_KEY, expect.any(String), null],
		]);
		// A second run makes no second handover.
		expect(await job(during)).toMatchObject({ batch: null });
		// After it the secrets may be moved one at a time, and the change stays configured or not.
		const moved = [during, withKey(b, { WITNESS_LOG_NEXT_PRIVATE_KEY: hex(b.sk) }), withKey(b), { ...withKey(b), WITNESS_LOG_KEY_ID: a.id } as typeof env];
		for (const e of moved) expect((await log.add(e)).body.public_key_id).toBe(b.id);
		expect((await gate.add(during)).body.public_key_id).toBe(env.PUBLIC_KEY_ID);
		// The old key alone signs nothing any more.
		expect((await log.add(before)).body.error).toBe('witness_key_unconfigured');
		expect(await job(before)).toMatchObject({ batch: null });
		expect(await job(during)).toMatchObject({ batch: 3, receipts: 5 });

		const receipts = await receiptsOf(log.query);
		const chain = await assertChains(receipts, keys);
		expect(chain.map((s) => s.batch.public_key_id)).toEqual([a.id, a.id, b.id]);
		expect(chain[2].batch.previous_batch_sha256).toBe(h.last_batch_sha256);
		expect(chain[2].batch.created_at >= h.effective_at).toBe(true);
		const own = receipts.map((r) => r.public_key_id);
		expect(own).toEqual([a.id, a.id, a.id, b.id, b.id, b.id, b.id]);
		expect(await counted(receipts, await proofsOf(receipts), chain, keys, h)).toEqual(receipts);
		// The thief of the retired key can't go on from here: its receipt is dated too late.
		const late = { ...receipts[2], received_at: receipts[3].received_at };
		const { signature: _s, ...unsigned } = late;
		expect(await counted([{ ...unsigned, signature: await sign(unsigned, a) }], new Map(), chain, keys, h)).toEqual([]);

		// The next change goes on from this one; the first pledge stays what it was.
		const again = withKey(b, { ...await changeTo(b, c, d, 'planned'), WITNESS_FIRST_PLEDGE_SHA256: await pledgeOf(b) });
		expect(await job(again)).toMatchObject({ batch: null });
		const later = (await getJson('/v1/witness/keys', again)).handovers as Str[];
		expect(later.map((x) => [x.sequence, x.from_key_id, x.to_key_id, x.last_batch])).toEqual([['1', a.id, b.id, '2'], ['2', b.id, c.id, '3']]);
		expect(await witnessHandoverFault(later, await pledgeOf(b))).toBeNull();
	});

	it('waits while a receipt has no batch, and a receipt or batch that meant to use the old key is not stored after it', async () => {
		const [a, b, c] = await Promise.all(['witness_test_a', 'witness_test_b', 'c'].map(makeKey));
		const during = withKey(a, await changeTo(a, b, c, 'planned'));
		const log = await makeLog();
		// D1 as a request sees it that reads the handovers and is then overtaken by `meanwhile`.
		const overtaken = (e: typeof env, meanwhile: () => Promise<unknown>) => {
			let done = false;
			const real = env.WITNESS_DB!;
			return { ...e, WITNESS_DB: { batch: real.batch.bind(real), prepare: (q: string) => {
				const st = real.prepare(q);
				if (done || !q.startsWith('SELECT statement FROM witness_handovers')) return st;
				return { all: async () => { const r = await st.all(); done = true; await meanwhile(); return r; } };
			} } } as unknown as typeof env;
		};
		await log.add(during);
		// A receipt that lands while the job is between its batch and the change: no change yet.
		await job(during);
		await env.WITNESS_DB!.prepare('DELETE FROM witness_handovers').run();
		const late = await makeLog(`wl1-${'l'.repeat(42)}A`);
		let landed = 0;
		const slow = { ...during, WITNESS_DB: new Proxy(env.WITNESS_DB!, { get: (t, p) => (p === 'prepare' ? (q: string) => {
			if (!q.includes('INSERT OR IGNORE INTO witness_handovers')) return t.prepare(q);
			return { bind: (...v: unknown[]) => ({ run: async () => { if (!landed++) await late.add(during); return t.prepare(q).bind(...v).run(); } }) };
		} : (t[p as keyof D1Database] as (...x: unknown[]) => unknown).bind(t)) }) } as typeof env;
		await job(slow);
		expect((await getJson('/v1/witness/keys', during)).handovers).toEqual([]);

		// A checkpoint that chose the old key just before the change: 503, and the next try works.
		const r = await log.add(overtaken(during, () => job(during)));
		expect((await getJson('/v1/witness/keys', during)).handovers).toHaveLength(1);
		expect([r.status, r.body.error, r.headers.get('Retry-After')]).toEqual([503, 'witness_unavailable', '1']);
		expect((await log.add(during)).body.public_key_id).toBe(b.id);
		// The same for a batch.
		await env.WITNESS_DB!.prepare('DELETE FROM witness_handovers').run();
		const batches = (await statements()).length;
		await expect(job(overtaken(withKey(a), () => env.WITNESS_DB!.prepare(`INSERT INTO witness_handovers (sequence, statement, created_at) VALUES (1, '{}', '')`).run()))).rejects.toThrow(/NOT NULL/);
		expect((await statements()).length).toBe(batches);
	});

	// D1 as the job sees it when `meanwhile` happens between its reading and its storing the change.
	const beforeStored = (e: typeof env, meanwhile: () => Promise<unknown>) => {
		let n = 0;
		return { ...e, WITNESS_DB: new Proxy(env.WITNESS_DB!, { get: (t, p) => (p === 'prepare' ? (q: string) => {
			if (!q.includes('INSERT OR IGNORE INTO witness_handovers')) return t.prepare(q);
			return { bind: (...v: unknown[]) => ({ run: async () => { if (!n++) await meanwhile(); return t.prepare(q).bind(...v).run(); } }) };
		} : (t[p as keyof D1Database] as (...x: unknown[]) => unknown).bind(t)) }) } as typeof env;
	};
	const made = async (e: typeof env) => (await getJson('/v1/witness/keys', e)).handovers as Str[];

	it('is not stored when the old key made a batch in between, which it could not name', async () => {
		const [a, b, c] = await Promise.all(['witness_test_a', 'witness_test_b', 'c'].map(makeKey));
		const during = withKey(a, await changeTo(a, b, c, 'planned'));
		const log = await makeLog('gate');
		await job(beforeStored(during, async () => {
			await log.add(withKey(a));
			await job(withKey(a));
			await env.WITNESS_DB!.prepare("UPDATE witness_checkpoints SET received_at = '2020-01-01T00:00:00.000Z'").run(); // only the batch is in its way
		}));
		expect(await statements()).toHaveLength(1);
		expect(await made(during)).toEqual([]);
		await job(during);
		expect((await made(during))[0].last_batch).toBe('1');
	});

	it('is not stored when a receipt was dated at or after effective_at in between, also for a lost key', async () => {
		const [a, b, c] = await Promise.all(['witness_test_a', 'witness_test_b', 'c'].map(makeKey));
		const during = withKey(a, await changeTo(a, b, c, 'key_lost'));
		const log = await makeLog();
		await job(beforeStored(during, async () => { await new Promise((r) => setTimeout(r, 5)); expect((await log.add(withKey(a))).status).toBe(201); }));
		expect(await made(during)).toEqual([]);
		await job(during);
		const [h] = await made(during);
		expect(h.effective_at > (await receiptsOf(log.query))[0].received_at).toBe(true);
	});

	it('waits while more receipts wait than one run can put in batches', async () => {
		const [a, b, c] = await Promise.all(['witness_test_a', 'witness_test_b', 'c'].map(makeKey));
		const during = withKey(a, await changeTo(a, b, c, 'planned'));
		await env.WITNESS_DB!.prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 350)
			INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
			SELECT 'k', 's', n, 'h', '{}', 'sha256:' || n, 'x', '2026-12-01T00:00:00.000Z', 'false', '{"count":"' || n || '"}', 'x' FROM c`).run();
		await job(during);
		expect(await made(during)).toEqual([]);
		await job(during);
		expect(await made(during)).toHaveLength(1);
	});

	it('the new key dates no receipt and no batch before it took over, though the clock is behind', async () => {
		const [a, b, c] = await Promise.all(['witness_test_a', 'witness_test_b', 'c'].map(makeKey));
		const during = withKey(a, await changeTo(a, b, c, 'planned'));
		await runWitnessAnchorJob(during, { fetch: noCalendar, upkeep: false, now: new Date(Date.now() + 3600_000) });
		const [h] = await made(during);
		const r = (await (await makeLog()).add(during)).body;
		expect([r.public_key_id, r.received_at >= h.effective_at]).toEqual([b.id, true]);
		// A batch by itself: its receipt is of another session, dated by this clock.
		await env.WITNESS_DB!.prepare('DELETE FROM witness_checkpoints').run();
		await (await makeLog('gate')).add(during);
		await new Promise((done) => setTimeout(done, 5));
		await job(during);
		const [s] = await statements();
		expect([s.batch.public_key_id, s.batch.created_at >= h.effective_at]).toEqual([b.id, true]);
	});

	it('is not made, and says why, when anything about it is wrong; the old key signs on', async () => {
		const [a, b, c, x] = await Promise.all(['witness_test_a', 'witness_test_b', 'c', 'x'].map(makeKey));
		const good = await changeTo(a, b, c, 'planned');
		const set = (change: Str) => ({ ...good, WITNESS_KEY_CHANGE: JSON.stringify({ ...JSON.parse(good.WITNESS_KEY_CHANGE), ...change }) });
		const log = await makeLog();
		for (const [what, more, why] of [
			['no pledge recorded', { ...good, WITNESS_FIRST_PLEDGE_SHA256: '' }, /not the pledged one/],
			['another key than pledged', { ...good, WITNESS_FIRST_PLEDGE_SHA256: await pledgeOf(x) }, /not the pledged one/],
			['the secret of another key', { ...good, WITNESS_LOG_NEXT_PRIVATE_KEY: hex(x.sk) }, /not the private half/],
			['not from the key in use', set({ from_key: x.pub }), /not start from the key in use/],
			['the same id', set({ to_key_id: a.id }), /used before/],
			['no next pledge', set({ next_key_sha256: '' }), /malformed/],
			// Review round 2, fault 13: these two were stored, for ever.
			['an id that clients refuse', set({ to_key_id: 'witness 2027 v1' }), /malformed/],
			['the pledge for the key after it is the new key itself', set({ next_key_sha256: await pledgeOf(b) }), /never be changed again/],
			['the pledge for the key after it is the old key', set({ next_key_sha256: await pledgeOf(a) }), /never be changed again/],
			['the id of the key of everything else', set({ to_key_id: env.PUBLIC_KEY_ID }), /signs everything else/],
		] as [string, Str, RegExp][]) {
			await expect(job(withKey(a, more)), what).rejects.toThrow(why);
			expect((await log.add(withKey(a, more))).body.public_key_id, what).toBe(a.id);
		}
		for (const more of [set({ reason: 'other' }), set({ note: 'x' }), { ...good, WITNESS_KEY_CHANGE: 'soon' }]) await expect(job(withKey(a, more))).rejects.toThrow();
		expect((await getJson('/v1/witness/keys')).handovers).toEqual([]);
		// What this commit would deploy is well formed.
		expect(() => pendingWitnessKeyChange(env, [])).not.toThrow();
	});
});

describe('witness keys: a stolen key', () => {
	it('the successor takes over at once; genuine old receipts still count, the thief\'s do not, whatever date they carry', async () => {
		const [a, b, c] = await Promise.all(['witness_test_a', 'witness_test_b', 'c'].map(makeKey));
		const before = withKey(a);
		const log = await makeLog();
		await log.add(before);
		await job(before);
		await log.add(before);
		const after = withKey(a, await changeTo(a, b, c, 'key_stolen', { last_batch: '1' }));
		// Until the job has run, the stolen key already signs nothing.
		expect((await log.add(after)).body.error).toBe('witness_key_unconfigured');
		expect(await job(after)).toMatchObject({ batch: 2, receipts: 1 });
		const { keys, handovers } = await getJson('/v1/witness/keys', after) as { keys: Str[]; handovers: Str[] };
		const [h] = handovers;
		expect(h).toMatchObject({ reason: 'key_stolen', from_signature: '', last_batch: '1', last_batch_sha256: (await statements())[0].sha256 });
		expect(await witnessHandoverFault(handovers, await pledgeOf(b))).toBeNull();
		expect((await log.add(after)).body.public_key_id).toBe(b.id);
		const receipts = await receiptsOf(log.query);
		const chain = await assertChains(receipts, keys);
		expect([receipts.map((r) => r.public_key_id), chain.map((s) => s.batch.public_key_id)]).toEqual([[a.id, a.id, b.id], [a.id, b.id]]);

		// The thief signs a receipt dated before the theft for a log of its own, one that goes
		// on from a genuine receipt, and a batch that holds both and goes on from batch 1.
		const forge = async (change: Str) => { const { signature: _s, ...r } = receipts[0]; const u = { ...r, ...change }; return { ...u, signature: await sign(u, a) }; };
		const forged = [
			await forge({ session_id: `wl1-${'z'.repeat(42)}A`, received_at: '2026-01-05T00:00:00.000Z' }),
			await forge({ count: '7', extends_count: '1', extends_receipt_sha256: await hashOf(receipts[0]), received_at: receipts[1].received_at }),
		];
		const { signature: _b, ...statement } = chain[0].batch;
		const fake = { ...statement, batch: '2', previous_batch_sha256: chain[0].sha256, created_at: '2026-01-06T00:00:00.000Z' };
		const fakeBatch: Str = { ...fake, signature: await sign(fake, a) };
		const proofs = await proofsOf(receipts);
		for (const f of forged) proofs.set(await hashOf(f), { batch: fakeBatch });
		const seen = [...chain, { batch: fakeBatch, sha256: await hashOf(fakeBatch) }];
		expect(await counted([...receipts, ...forged], proofs, seen, keys, h)).toEqual(receipts);
		// With no proof at hand the genuine ones still count: a receipt of the new key names them.
		expect(await counted([...receipts, ...forged], new Map(), seen, keys, h)).toEqual(receipts);
	});

	it('is never handed over without the number of the last genuine batch, nor when the store has gone on from there', async () => {
		const [a, b, c, x] = await Promise.all(['witness_test_a', 'witness_test_b', 'c', 'x'].map(makeKey));
		const log = await makeLog();
		for (let i = 0; i < 2; i++) { await log.add(withKey(a)); await job(withKey(a)); }
		const none = async () => expect((await getJson('/v1/witness/keys')).handovers).toEqual([]);
		const stolen = async (more: Record<string, unknown>, from = a) => withKey(a, await changeTo(from, b, c, 'key_stolen', more));
		for (const more of [{}, { last_batch: '' }, { last_batch: 2 }, { last_batch: '02' }, { last_batch: 'all' }]) {
			const e = await stolen(more);
			await expect(job(e)).rejects.toThrow(typeof more.last_batch === 'number' ? /last_batch/ : /last_batch is the number of the last batch you have checked/);
			// The stolen key signs nothing meanwhile.
			expect((await log.add(e)).status).toBe(503);
		}
		for (const last_batch of ['1', '3', '0']) await expect(job(await stolen({ last_batch }))).rejects.toThrow(`batch ${last_batch} is the last genuine one, and the store's newest is 2`);
		await none();
		// A number where none belongs is refused too.
		await expect(job(withKey(a, await changeTo(a, b, c, 'key_lost', { last_batch: '2' })))).rejects.toThrow(/exactly/);
		// With the old secret deleted, as the runbook has it, the newest batch shows which key it was.
		const gone = (e: typeof env) => ({ ...e, WITNESS_LOG_PRIVATE_KEY: undefined }) as unknown as typeof env;
		await expect(job(gone(await stolen({ last_batch: '2' }, x)))).rejects.toThrow('does not start from the key in use');
		await expect(job(gone(await stolen({ last_batch: '2' }, { ...a, id: 'x' })))).rejects.toThrow('does not start from the key in use');
		await none();
		await job(gone(await stolen({ last_batch: '2' })));
		expect((await getJson('/v1/witness/keys')).handovers).toMatchObject([{ reason: 'key_stolen', last_batch: '2', last_batch_sha256: (await statements())[1].sha256 }]);
	});

	it('a WITNESS_KEY_CHANGE that is not JSON is never quoted: the watchdog\'s message is public', () => {
		const pasted = hex(crypto.getRandomValues(new Uint8Array(32)));
		expect(() => pendingWitnessKeyChange({ ...env, WITNESS_KEY_CHANGE: pasted } as typeof env, [])).toThrow(/needs exactly/);
		try { pendingWitnessKeyChange({ ...env, WITNESS_KEY_CHANGE: pasted } as typeof env, []); } catch (err) { expect(String(err)).not.toContain(pasted.slice(0, 6)); }
	});

	it('a lost key: the same without the old key\'s secret, and its receipts count by their date', async () => {
		const [a, b, c] = await Promise.all(['witness_test_a', 'witness_test_b', 'c'].map(makeKey));
		const log = await makeLog();
		await log.add(withKey(a));
		const after = { ...withKey(a, await changeTo(a, b, c, 'key_lost')), WITNESS_LOG_PRIVATE_KEY: undefined } as unknown as typeof env;
		expect(await job(after)).toMatchObject({ batch: 1, receipts: 1 });
		await log.add(after);
		const { keys, handovers } = await getJson('/v1/witness/keys', after) as { keys: Str[]; handovers: Str[] };
		expect(handovers[0]).toMatchObject({ reason: 'key_lost', last_batch: '0', last_batch_sha256: '' });
		expect(await witnessHandoverFault(handovers, await pledgeOf(b))).toBeNull();
		const receipts = await receiptsOf(log.query);
		expect(await counted(receipts, new Map(), await assertChains(receipts, keys), keys, handovers[0])).toEqual(receipts);
	});
});
