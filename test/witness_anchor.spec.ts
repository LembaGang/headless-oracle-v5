// Witness spec v0.7: receipt batches tied to Bitcoin (witness-log/1, section 4).
// The tree, the canonical bytes and the .ots checks are done here with code
// written for this file, so the worker and the test can disagree. No live
// network: the calendars and the block explorers are faked through the job's
// fetch seam.

import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as ed from '@noble/ed25519';
import worker, {
	runWitnessAnchorJob, runWatchdog, witnessAnchorSql, ensureWitnessSchema, clearWitnessSchemaCache,
	ensureHoRecordSchema, clearHoRecordSchemaCache,
} from '../src';
import { merkleLeaf, merkleRoot, merklePath } from '../src/rfc6962';
import { parseDetachedFile, pendingAttestations, bitcoinHeights, serializeTimestamp, isCalendar, type OtsNode } from '../src/ots';

type Limiter = { limit: (o: { key: string }) => Promise<{ success: boolean }> };
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
const allow: Limiter = { limit: async () => ({ success: true }) };
const testEnv = { ...(env as unknown as Record<string, unknown>), WITNESS_POST_RL: allow, WITNESS_GET_RL: allow, WITNESS_ACCT_RL: allow } as unknown as typeof env;
const db = () => env.WITNESS_DB!;

const enc = new TextEncoder();
function hex(b: Uint8Array): string { return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''); }
function fromHex(h: string): Uint8Array { return new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16))); }
async function sha(...parts: Uint8Array[]): Promise<Uint8Array> {
	const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) { all.set(p, at); at += p.length; }
	return new Uint8Array(await crypto.subtle.digest('SHA-256', all));
}
function jcs(o: Record<string, unknown>): string {
	return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify(o[k])}`).join(',')}}`;
}

// ── RFC 6962 as its section 2.1 states it: recursion on the split at k, the
// largest power of two smaller than n. The worker builds its tree by levels.
const ZERO = new Uint8Array([0]);
const ONE = new Uint8Array([1]);
function split(n: number): number { let k = 1; while (k * 2 < n) k *= 2; return k; }
async function mth(entries: Uint8Array[]): Promise<Uint8Array> {
	if (entries.length === 1) return sha(ZERO, entries[0]);
	const k = split(entries.length);
	return sha(ONE, await mth(entries.slice(0, k)), await mth(entries.slice(k)));
}
async function auditPath(m: number, entries: Uint8Array[]): Promise<Uint8Array[]> {
	if (entries.length === 1) return [];
	const k = split(entries.length);
	return m < k
		? [...await auditPath(m, entries.slice(0, k)), await mth(entries.slice(k))]
		: [...await auditPath(m - k, entries.slice(k)), await mth(entries.slice(0, k))];
}
// RFC 9162 section 2.1.3.2, step for step.
async function inclusionHolds(leaf: Uint8Array, index: number, size: number, path: Uint8Array[], root: string): Promise<boolean> {
	if (index >= size) return false;
	let fn = index;
	let sn = size - 1;
	let r = leaf;
	for (const p of path) {
		if (sn === 0) return false;
		if (fn % 2 === 1 || fn === sn) {
			r = await sha(ONE, p, r);
			while (fn % 2 === 0 && fn !== 0) { fn >>= 1; sn >>= 1; }
		} else {
			r = await sha(ONE, r, p);
		}
		fn >>= 1; sn >>= 1;
	}
	return sn === 0 && `sha256:${hex(r)}` === root;
}

// ── calendars ──
const CAL = ['https://alice.btc.calendar.opentimestamps.org', 'https://bob.btc.calendar.opentimestamps.org', 'https://finney.calendar.eternitywall.com'];
function pendingAtt(uri: string) {
	const u = enc.encode(uri);
	return { tag: fromHex('83dfe30d2ef90c8e'), payload: new Uint8Array([u.length, ...u]) };
}
const bitcoinAtt = (height: number) => {
	const payload: number[] = [];
	for (let n = height; ; n >>= 7) { if (n < 128) { payload.push(n); break; } payload.push((n & 127) | 128); }
	return { tag: fromHex('0588960d73d71901'), payload: new Uint8Array(payload) };
};
// msg -> append `tail` -> sha256, where the attestations sit.
async function chain(msg: Uint8Array, tail: Uint8Array, attestations: OtsNode['attestations']): Promise<OtsNode> {
	const appended = new Uint8Array([...msg, ...tail]);
	return { msg, attestations: [], ops: [{ op: { tag: 0xf0, arg: tail }, child: { msg: appended, attestations: [], ops: [{ op: { tag: 0x08 }, child: { msg: await sha(appended), attestations, ops: [] } }] } }] };
}
const EXPLORERS = ['https://blockstream.info/api', 'https://mempool.space/api'];
const HEIGHT = 100000;
const BLOCK_TIME = '2026-12-22T11:59:07.000Z';
const blockHash = (height: number) => height.toString(16).padStart(64, '0');
// POST /digest answers a pending timestamp; GET /timestamp/<c> answers 404 until
// `confirmed`. Then block 100000 holds every commitment given out so far: its
// merkle root is SHA-256 over all of them, so the batches share the block. The
// explorers answer for any height; every other block has another root. A test
// replaces what a calendar says through `post` and `get`.
function calendars() {
	const state = { down: [] as string[], confirmed: false };
	const lies: { post?: (cal: string, digest: Uint8Array) => Promise<OtsNode | null>; get?: (cal: string, commitment: Uint8Array, truth: OtsNode | null) => Promise<OtsNode | null> } = {};
	const posted: string[] = [];
	const gets: string[] = [];
	const explorer: string[] = [];
	const urls: string[] = [];
	const redirects = new Set<unknown>();
	const given: Uint8Array[] = [];
	let block: Uint8Array[] | null = null;
	const flat = (parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));
	// Prepend what is before the commitment in the block, append what is after, hash.
	const truthAbout = async (commitment: Uint8Array): Promise<OtsNode | null> => {
		if (!state.confirmed) return null;
		block ??= [...given];
		const at = block.findIndex((c) => hex(c) === hex(commitment));
		if (at < 0) return null;
		const steps = [{ tag: 0xf1, arg: flat(block.slice(0, at)) }, { tag: 0xf0, arg: flat(block.slice(at + 1)) }].filter((o) => o.arg.length > 0);
		const start = flat([steps[0]?.tag === 0xf1 ? steps[0].arg : new Uint8Array(0), commitment]);
		let node: OtsNode = { msg: flat(block), attestations: [], ops: [{ op: { tag: 0x08 }, child: { msg: await sha(...block), attestations: [bitcoinAtt(HEIGHT)], ops: [] } }] };
		for (const op of steps.reverse()) node = { msg: op.tag === 0xf0 ? start : commitment, attestations: [], ops: [{ op, child: node }] };
		return node;
	};
	const answer = (node: OtsNode) => new Response(serializeTimestamp(node), { status: 200 });
	const fetchFn: Fetch = async (input, init) => {
		urls.push(input);
		redirects.add(init?.redirect);
		const api = EXPLORERS.find((e) => input.startsWith(e));
		if (api) {
			explorer.push(input);
			if (state.down.includes(api)) return new Response('down', { status: 503 });
			const [kind, id] = input.slice(api.length + 1).split('/');
			if (kind === 'block-height') return new Response(blockHash(Number(id)));
			const height = parseInt(id, 16);
			const root = height === HEIGHT && block ? await sha(...block) : new Uint8Array(32).fill(1);
			return Response.json({ id, height, merkle_root: hex(root.slice().reverse()), timestamp: Date.parse(BLOCK_TIME) / 1000 });
		}
		const cal = CAL.find((c) => input.startsWith(c));
		if (!cal) return new Response('no', { status: 599 });
		if (init?.method === 'POST') posted.push(hex(new Uint8Array(init.body as Uint8Array))); else gets.push(input);
		if (state.down.includes(cal)) return new Response('down', { status: 503 });
		if (init?.method === 'POST') {
			const body = new Uint8Array(init.body as Uint8Array);
			const lie = await lies.post?.(cal, body);
			if (lie) return answer(lie);
			const node = await chain(body, enc.encode(cal.slice(8, 24)), [pendingAtt(cal)]);
			given.push(node.ops[0].child.ops[0].child.msg);
			return answer(node);
		}
		const commitment = fromHex(input.slice(input.lastIndexOf('/') + 1));
		const truth = await truthAbout(commitment);
		const node = await lies.get?.(cal, commitment, truth) ?? truth;
		return node ? answer(node) : new Response('Pending', { status: 404 });
	};
	return { state, lies, posted, gets, explorer, urls, redirects, fetchFn };
}

// ── requests, receipts, rows ──
async function call(path: string, init: RequestInit = {}, e: typeof env = testEnv): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`http://example.com${path}`, init), e, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}
function b64u(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const SK = new Uint8Array(32).fill(9);
// A real checkpoint through POST, so the receipt is the worker's own.
async function submit(sessionId: string, count: number, e?: typeof env): Promise<{ status: number; text: string; receipt: Record<string, string> }> {
	const x = b64u(await ed.getPublicKeyAsync(SK));
	const kid = b64u(await sha(enc.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)));
	const unsigned = { v: 'evidence.action/1', type: 'checkpoint', session_id: sessionId, count, last_entry_hash: `sha256:${hex(await sha(enc.encode(`${sessionId}${count}`)))}`, ts: '2026-12-22T00:00:00Z', kid };
	const sig = b64u(await ed.signAsync(enc.encode(jcs(unsigned)), SK));
	const res = await call('/v1/witness/checkpoints', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checkpoint: { ...unsigned, sig }, public_key_jwk: { kty: 'OKP', crv: 'Ed25519', x } }) }, e);
	const text = await res.text();
	return { status: res.status, text, receipt: JSON.parse(text) };
}
const KID = 'K'.repeat(43);
const hashOf = (n: number) => `sha256:${n.toString(16).padStart(64, '0')}`;
const iso = (t: number) => new Date(t).toISOString();
// Rows written straight to the table, for counts and clocks POST cannot give.
async function seed(rows: { n: number; at: string; session?: string }[]): Promise<void> {
	const stmt = db().prepare(
		`INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
		 VALUES (?, ?, ?, ?, '{}', ?, 'x', ?, 'false', ?, ?)`);
	const all = rows.map((r) => {
		const s = r.session ?? 'seeded';
		return stmt.bind(KID, s, r.n, hashOf(r.n), `sha256:${s}-${r.n}`, r.at, JSON.stringify({ type: 'witness.checkpoint/1', kid: KID, session_id: s, count: String(r.n), last_entry_hash: hashOf(r.n), received_at: r.at, signature: 'ab' }), r.at);
	});
	for (let i = 0; i < all.length; i += 100) await db().batch(all.slice(i, i + 100));
}
const anchorQuery = (r: Record<string, string>) => `/v1/witness/anchor?${new URLSearchParams({ kid: r.kid, session_id: r.session_id, count: r.count, last_entry_hash: r.last_entry_hash })}`;
const seededQuery = (n: number, session = 'seeded') => anchorQuery({ kid: KID, session_id: session, count: String(n), last_entry_hash: hashOf(n) });

interface Statement extends Record<string, string> { batch: string; root: string; receipts: string; previous_batch_sha256: string; signature: string; created_at: string }
interface AnchorProof { type: string; receipt: Record<string, string>; leaf_index: number; path: string[]; batch: Statement; ots: { status: string; bitcoin_heights: number[]; bitcoin_block_time?: string; proof_base64: string | null } }
interface AnchorList { anchors: { batch: Statement; sha256: string; ots_status: string; bitcoin_heights: number[] }[]; next_after?: number }
const list = async (after?: number | string): Promise<AnchorList> => (await call(`/v1/witness/anchors${after === undefined ? '' : `?after=${after}`}`)).json();
const proofHolds = async (p: AnchorProof): Promise<boolean> =>
	inclusionHolds(await sha(ZERO, enc.encode(jcs(p.receipt))), p.leaf_index, Number(p.batch.receipts), p.path.map((h) => fromHex(h.slice(7))), p.batch.root);
// CHANGED (0.7): the statements are signed by the witness's own key, not the one of /v5/keys.
async function pinnedKey(): Promise<Uint8Array> {
	const keys = await (await call('/v1/witness/keys')).json() as { keys: { key_id: string; public_key: string }[] };
	return fromHex(keys.keys.find((k) => k.key_id === env.WITNESS_LOG_KEY_ID)!.public_key);
}
async function signatureHolds(o: Record<string, string>): Promise<boolean> {
	const { signature, ...rest } = o;
	return ed.verifyAsync(fromHex(signature), enc.encode(jcs(rest)), await pinnedKey());
}

// What must be true of the store after anything at all: batches 1..N, each
// chained to the one before, each receipt in exactly one leaf, each leaf at its
// index in the batch's list, and the root over that list.
async function assertStoreSound(): Promise<{ batches: number; leaves: number }> {
	const { results: a } = await db().prepare('SELECT * FROM witness_anchors ORDER BY batch').all<{ batch: number; statement: string; statement_sha256: string; receipts: number; leaves: string }>();
	const { results: l } = await db().prepare('SELECT l.*, c.receipt_json, c.received_at FROM witness_anchor_leaves l JOIN witness_checkpoints c ON c.checkpoint_sha256 = l.checkpoint_sha256 ORDER BY l.batch, l.leaf_index').all<{ batch: number; leaf_index: number; receipt_json: string; received_at: string }>();
	let prev = '';
	for (const [i, row] of a.entries()) {
		expect(row.batch, 'no gap').toBe(i + 1);
		const st = JSON.parse(row.statement) as Statement;
		expect(st.batch).toBe(String(i + 1));
		expect(st.previous_batch_sha256).toBe(prev);
		expect(row.statement_sha256).toBe(`sha256:${hex(await sha(enc.encode(row.statement)))}`);
		prev = row.statement_sha256;
		const mine = l.filter((x) => x.batch === row.batch);
		expect(mine.map((x) => x.leaf_index)).toEqual(Array.from({ length: row.receipts }, (_, k) => k));
		const entries = mine.map((x) => enc.encode(jcs(JSON.parse(x.receipt_json))));
		expect(row.leaves).toBe((await Promise.all(entries.map((e) => sha(ZERO, e)))).map(hex).join(''));
		expect(st.root).toBe(`sha256:${hex(await mth(entries))}`);
		expect(st.receipts).toBe(String(row.receipts));
		for (const x of mine) expect(st.created_at >= x.received_at, `batch ${row.batch} is not older than its receipts`).toBe(true);
	}
	const ots = await db().prepare('SELECT COUNT(*) AS n FROM witness_anchor_ots').first<{ n: number }>();
	expect(ots!.n).toBe(a.length);
	return { batches: a.length, leaves: l.length };
}

const T0 = Date.parse('2026-12-22T10:03:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const job = (fetchFn: Fetch, at = T0, e: unknown = testEnv, upkeep?: boolean) => runWitnessAnchorJob(e as typeof env, { now: new Date(at), fetch: fetchFn, upkeep });

beforeEach(async () => {
	vi.useRealTimers();
	clearWitnessSchemaCache();
	await ensureWitnessSchema(testEnv);
	for (const t of ['witness_checkpoints', 'witness_usage', 'witness_anchors', 'witness_anchor_leaves', 'witness_anchor_ots']) await db().prepare(`DELETE FROM ${t}`).run();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('witness anchors: the RFC 6962 tree', () => {
	it('root and every path agree with an independent implementation for 1 to 40 leaves, and an altered leaf, index or path fails', async () => {
		for (let n = 1; n <= 40; n++) {
			const entries = Array.from({ length: n }, (_, i) => enc.encode(`entry ${n}/${i}`));
			const leaves = entries.map(merkleLeaf);
			const root = `sha256:${hex(await mth(entries))}`;
			expect(`sha256:${hex(merkleRoot(leaves))}`, `root of ${n}`).toBe(root);
			for (let i = 0; i < n; i++) {
				const path = merklePath(leaves, i);
				expect(path.map(hex), `path ${i} of ${n}`).toEqual((await auditPath(i, entries)).map(hex));
				expect(await inclusionHolds(leaves[i], i, n, path, root)).toBe(true);
				expect(await inclusionHolds(merkleLeaf(enc.encode('other')), i, n, path, root)).toBe(false);
				if (n > 1) {
					expect(await inclusionHolds(leaves[i], (i + 1) % n, n, path, root)).toBe(false);
					const bad = path.map((p) => p.slice());
					bad[bad.length - 1][0] ^= 1;
					expect(await inclusionHolds(leaves[i], i, n, bad, root)).toBe(false);
					expect(await inclusionHolds(leaves[i], i, n, path.slice(1), root)).toBe(false);
				}
			}
		}
	});

	it('matches the RFC 6962 vectors: one empty entry, and the two-leaf node rule', async () => {
		expect(hex(merkleRoot([merkleLeaf(new Uint8Array(0))]))).toBe('6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d');
		const two = [merkleLeaf(new Uint8Array(0)), merkleLeaf(new Uint8Array([0]))];
		expect(hex(merkleRoot(two))).toBe('fac54203e7cc696cf0dfcb42c92a1d9dbaf70ad9e621f4bd8d98662f00e3c125');
		expect(() => merkleRoot([])).toThrow();
		expect(() => merklePath(two, 2)).toThrow();
	});
});

describe('witness anchors: a batch', () => {
	it('ties real receipts to a signed, chained statement whose hash is what the calendars were given', async () => {
		const cal = calendars();
		const receipts: { text: string; receipt: Record<string, string> }[] = [];
		// The first of a witness log carries two fields more (extends_count, extends_receipt_sha256). The others' hashes
		// are made up, so they cannot be shown to extend one another as such a log's must.
		for (let i = 1; i <= 5; i++) receipts.push(await submit(i === 1 ? `wl1-${'a'.repeat(42)}A` : 'anchor-test', i));
		const now = Date.now() + MIN;
		const run = await job(cal.fetchFn, now, testEnv, false);
		expect(run).toMatchObject({ batch: 1, receipts: 5, lost_race: false, submitted: [1], external_subrequests: 3 });
		receipts.push(await submit('anchor-test', 6));
		await job(cal.fetchFn, now + 10 * MIN, testEnv, false);

		const { anchors, next_after } = await list();
		expect(next_after).toBeUndefined();
		expect(anchors.map((a) => a.batch.batch)).toEqual(['1', '2']);
		expect(anchors[0].batch.previous_batch_sha256).toBe('');
		expect(anchors[1].batch.previous_batch_sha256).toBe(anchors[0].sha256);
		for (const [i, a] of anchors.entries()) {
			expect(Object.keys(a.batch).sort()).toEqual(['batch', 'created_at', 'previous_batch_sha256', 'public_key_id', 'receipts', 'root', 'signature', 'tree', 'type', 'witness']);
			expect(Object.values(a.batch).every((v) => typeof v === 'string')).toBe(true);
			expect(a.batch).toMatchObject({ type: 'witness.anchor/1', witness: 'headlessoracle.com', tree: 'rfc6962-sha256', public_key_id: env.WITNESS_LOG_KEY_ID, receipts: i === 0 ? '5' : '1' });
			expect(await signatureHolds(a.batch)).toBe(true);
			expect(await signatureHolds({ ...a.batch, receipts: '99' })).toBe(false);
			// The served file is the statement's JCS bytes; its hash is the one listed,
			// the one every calendar was sent, and the one the .ots file commits to.
			const served = new Uint8Array(await (await call(`/v1/witness/anchors/${i + 1}.json`)).arrayBuffer());
			expect(new TextDecoder().decode(served)).toBe(jcs(a.batch));
			const digest = hex(await sha(served));
			expect(a.sha256).toBe(`sha256:${digest}`);
			expect(cal.posted.slice(i * 3, i * 3 + 3)).toEqual([digest, digest, digest]);
			const ots = parseDetachedFile(new Uint8Array(await (await call(`/v1/witness/anchors/${i + 1}.ots`)).arrayBuffer()));
			expect(hex(ots.digest)).toBe(digest);
			expect(pendingAttestations(ots.node).map((p) => p.uri).sort()).toEqual([...CAL].sort());
			expect(a).toMatchObject({ ots_status: 'pending', bitcoin_heights: [] });
		}
		for (const r of receipts) {
			const res = await call(anchorQuery(r.receipt));
			expect(res.status).toBe(200);
			const p = await res.json() as AnchorProof;
			expect(p.type).toBe('witness.anchor-proof/1');
			expect(p.receipt).toEqual(r.receipt);
			expect(await proofHolds(p)).toBe(true);
			expect(await proofHolds({ ...p, receipt: { ...p.receipt, received_at: '2020-01-01T00:00:00.000Z' } })).toBe(false);
			expect(p.ots.status).toBe('pending');
			expect(hex(parseDetachedFile(Uint8Array.from(atob(p.ots.proof_base64!), (c) => c.charCodeAt(0))).digest)).toBe(anchors[Number(p.batch.batch) - 1].sha256.slice(7));
		}
		expect(await assertStoreSound()).toEqual({ batches: 2, leaves: 6 });
	});

	it('nothing to batch makes no batch and no request; two runs over the same receipts make one', async () => {
		const cal = calendars();
		expect(await job(cal.fetchFn)).toMatchObject({ batch: null, receipts: 0, external_subrequests: 0 });
		expect((await list()).anchors).toEqual([]);
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
		expect((await job(cal.fetchFn)).batch).toBe(1);
		expect((await job(cal.fetchFn, T0 + 10 * MIN)).batch).toBeNull();
		expect(await assertStoreSound()).toEqual({ batches: 1, leaves: 1 });
	});

	it('leaves are ordered by received_at, then kid, session_id, count, last_entry_hash', async () => {
		await seed([
			{ n: 2, at: iso(T0 - 5 * MIN), session: 'b' }, { n: 1, at: iso(T0 - 5 * MIN), session: 'b' },
			{ n: 9, at: iso(T0 - 5 * MIN), session: 'a' }, { n: 7, at: iso(T0 - 6 * MIN), session: 'z' },
		]);
		await job(calendars().fetchFn);
		const { results } = await db().prepare('SELECT checkpoint_sha256 FROM witness_anchor_leaves ORDER BY leaf_index').all<{ checkpoint_sha256: string }>();
		expect(results.map((r) => r.checkpoint_sha256)).toEqual(['sha256:z-7', 'sha256:a-9', 'sha256:b-1', 'sha256:b-2']);
	});

	it('receipts issued before the feature are swept up 100 a batch and three batches a run, oldest first, and created_at says when', async () => {
		const start = Date.parse('2026-11-01T00:00:00.000Z');
		await seed(Array.from({ length: 570 }, (_, i) => ({ n: i + 1, at: iso(start + i * HOUR) })));
		const cal = calendars();
		const runs = [];
		for (let i = 0; i < 4; i++) runs.push(await job(cal.fetchFn, T0 + i * 10 * MIN));
		expect(runs.map((r) => r.receipts)).toEqual([300, 270, 0, 0]);
		expect(runs.map((r) => r.submitted)).toEqual([[1, 2, 3], [4, 5, 6], [], []]);
		expect(await assertStoreSound()).toEqual({ batches: 6, leaves: 570 });
		const p = await (await call(seededQuery(301))).json() as AnchorProof;
		expect(p).toMatchObject({ leaf_index: 0, batch: { batch: '4', created_at: iso(T0 + 10 * MIN) } });
		expect(await proofHolds(p)).toBe(true);
	});

	it('a session_id with quotes, a NUL escape, a lone surrogate or non-ASCII text is batched once and proves', async () => {
		const cal = calendars();
		const odd = ['q"\\\'', 'a\u0000b', 'caf\u00e9 \u{1F512}', 'lone\ud800'];
		const got: Record<string, string>[] = [];
		for (const s of odd) {
			const r = await submit(s, 1);
			expect(r.status).toBe(201);
			got.push(r.receipt);
		}
		expect((await job(cal.fetchFn, Date.now() + MIN, testEnv, false)).receipts).toBe(4);
		expect((await job(cal.fetchFn, Date.now() + 2 * MIN, testEnv, false)).batch).toBeNull();
		expect(await assertStoreSound()).toEqual({ batches: 1, leaves: 4 });
		for (const r of got.slice(0, 3)) expect(await proofHolds(await (await call(anchorQuery(r))).json() as AnchorProof)).toBe(true);
	});
});

describe('witness anchors: nothing is skipped, doubled or left out of the count', () => {
	it('a receipt that lands late, with an earlier received_at than one already batched, is in the next batch', async () => {
		const cal = calendars();
		await seed([{ n: 1, at: iso(T0 - 30_000) }, { n: 2, at: iso(T0 - 5_000) }]);
		await job(cal.fetchFn);
		await seed([{ n: 3, at: iso(T0 - 90_000) }]);
		expect(await job(cal.fetchFn, T0 + 10 * MIN)).toMatchObject({ batch: 2, receipts: 1 });
		expect(await assertStoreSound()).toEqual({ batches: 2, leaves: 3 });
	});

	// CHANGED: a receipt that landed over 15 minutes late used to wait for an hourly check of
	// one past day, which came round to its day in about three weeks for a year of receipts.
	it('a receipt that lands days late, on any day of a long store, is in the very next batch, and the alarm is not needed', async () => {
		const cal = calendars();
		const day = 24 * HOUR;
		await seed(Array.from({ length: 365 }, (_, i) => ({ n: i + 1, at: iso(T0 - (365 - i) * day) })));
		for (let r = 0; r < 2; r++) await job(cal.fetchFn);
		expect((await assertStoreSound()).leaves).toBe(365);
		for (const [i, ago] of [400 * day, 200 * day, 2 * day, 16 * MIN].entries()) {
			const at = T0 + (i + 1) * 10 * MIN;
			await seed([{ n: 1000 + i, at: iso(at - ago), session: 'late' }, { n: 2000 + i, at: iso(at) }]);
			expect(await job(cal.fetchFn, at)).toMatchObject({ receipts: 2 });
			expect((await call(seededQuery(1000 + i, 'late'))).status).toBe(200);
		}
		await assertStoreSound();
	});

	it('receipts with every kind of date, landing between runs that overlap or fail, each have a batch two runs later', async () => {
		const cal = calendars();
		vi.spyOn(console, 'error').mockImplementation(() => {});
		let x = 7;
		const rnd = (n: number) => (x = (x * 48271) % 2147483647) % n;
		const failing = { ...testEnv, WITNESS_DB: { prepare: db().prepare.bind(db()), batch: async () => { throw new Error('D1 is gone'); } } };
		await ensureWitnessSchema(testEnv);
		let n = 0;
		for (let run = 1; run <= 40; run++) {
			const now = T0 + run * 10 * MIN;
			await seed(Array.from({ length: rnd(60) }, () => ({ n: ++n, at: iso(now - [0, rnd(5) * MIN, rnd(48) * HOUR, -rnd(3) * 1000][rnd(4)]) })));
			if (run % 7 === 0) await expect(job(cal.fetchFn, now, failing)).rejects.toThrow();
			else await Promise.all(Array.from({ length: 1 + rnd(3) }, () => job(cal.fetchFn, now)));
			if (run % 5 === 0) {
				await job(cal.fetchFn, now + 4_000);
				await job(cal.fetchFn, now + 5_000);
				expect((await assertStoreSound()).leaves, `run ${run}`).toBe(n);
			}
		}
	});

	it('two overlapping runs: one batch, no gap, and the loser changes nothing and submits nothing', async () => {
		await seed(Array.from({ length: 30 }, (_, i) => ({ n: i + 1, at: iso(T0 - 30 * MIN + i * 1000) })));
		// Both runs read the store before either writes: each waits at its insert
		// until the other is there too.
		let waiting = 0;
		let open!: () => void;
		const gate = new Promise<void>((r) => { open = r; });
		const overlapped = { ...testEnv, WITNESS_DB: new Proxy(db(), {
			get(target, prop) {
				if (prop === 'batch') return async (stmts: D1PreparedStatement[]) => {
					if (stmts.length === 3) { if (++waiting === 2) open(); await gate; }
					return target.batch(stmts);
				};
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			},
		}) };
		const a = calendars();
		const b = calendars();
		const runs = await Promise.all([job(a.fetchFn, T0, overlapped), job(b.fetchFn, T0 + 5, overlapped)]);
		expect(waiting).toBe(2);
		expect(runs.filter((r) => r.lost_race).length).toBe(1);
		expect(runs.filter((r) => r.batch === 1).length).toBe(1);
		expect(a.posted.length + b.posted.length).toBe(3);
		expect(await assertStoreSound()).toEqual({ batches: 1, leaves: 30 });
		expect((await list()).anchors[0].ots_status).toBe('pending');
	});

	it('2,000 receipts from one party hold up another\'s for 8 runs, not 21, inside the request budget', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await seed(Array.from({ length: 2000 }, (_, i) => ({ n: i + 1, at: iso(T0 - 10 * MIN + i), session: 'flood' })));
		await seed([{ n: 1, at: iso(T0 - MIN), session: 'victim' }]);
		const cal = calendars();
		const runs = [];
		do {
			runs.push(await job(cal.fetchFn, T0 + runs.length * 10 * MIN));
		} while (runs.length < 25 && (await call(seededQuery(1, 'victim'))).status !== 200);
		expect(runs.length).toBe(8);
		// The fifth is the hourly upkeep run, which makes one batch.
		expect(runs.map((r) => r.receipts)).toEqual([300, 300, 300, 300, 100, 300, 300, 101]);
		for (const r of runs) expect(r.external_subrequests).toBeLessThanOrEqual(24);
		expect(await assertStoreSound()).toEqual({ batches: 21, leaves: 2001 });
	});

	it('a run that starts while another is between two of its batches: one stops, each receipt is batched once, no gap', async () => {
		await seed(Array.from({ length: 350 }, (_, i) => ({ n: i + 1, at: iso(T0 - 30 * MIN + i * 1000) })));
		// The first run's second insert waits until the other run, which has read the
		// store after the first batch, is about to insert the same batch.
		let inserts = 0;
		let open!: () => void;
		const gate = new Promise<void>((r) => { open = r; });
		let other!: ReturnType<typeof job>;
		const cal = calendars();
		const overlapped: typeof env = { ...testEnv, WITNESS_DB: new Proxy(db(), {
			get(target, prop) {
				if (prop === 'batch') return async (stmts: D1PreparedStatement[]) => {
					if (stmts.length === 3) {
						inserts++;
						if (inserts === 2) { other = job(cal.fetchFn, T0 + 5, overlapped); await gate; }
						if (inserts === 3) open();
					}
					return target.batch(stmts);
				};
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			},
		}) };
		const runs = [await job(cal.fetchFn, T0, overlapped), await other];
		expect(runs.filter((r) => r.lost_race).length).toBe(1);
		expect((await assertStoreSound()).leaves).toBe(runs[0].receipts + runs[1].receipts);
		await job(cal.fetchFn, T0 + 10 * MIN);
		expect(await assertStoreSound()).toEqual({ batches: 4, leaves: 350 });
	});

	it('created_at is never before a received_at: a receipt from a clock that runs ahead waits for a later run', async () => {
		const cal = calendars();
		await seed([{ n: 1, at: iso(T0) }, { n: 2, at: iso(T0 + 1) }, { n: 3, at: iso(T0 + 5_000) }]);
		expect(await job(cal.fetchFn)).toMatchObject({ batch: 1, receipts: 1 });
		expect(await assertStoreSound()).toEqual({ batches: 1, leaves: 1 });
		expect(await job(cal.fetchFn, T0 + 10 * MIN)).toMatchObject({ batch: 2, receipts: 2 });
		expect(await assertStoreSound()).toEqual({ batches: 2, leaves: 3 });
		// Should the clock step back after a later one was selected, nothing is signed.
		await seed([{ n: 4, at: iso(T0 + HOUR) }]);
		let reads = 0;
		const back = { get now() { return new Date(reads++ < 2 ? T0 + 2 * HOUR : T0 + 20 * MIN); }, fetch: cal.fetchFn };
		await expect(runWitnessAnchorJob(testEnv, back)).rejects.toThrow('before a receipt');
		expect(await assertStoreSound()).toEqual({ batches: 2, leaves: 3 });
	});

	it('an insert that fails half-way stores nothing: no statement, no leaf, no gap', async () => {
		await seed([{ n: 1, at: iso(T0 - 2 * MIN) }, { n: 2, at: iso(T0 - MIN) }]);
		// The proof row for batch 1 exists already, so the third statement fails.
		await db().prepare(`INSERT INTO witness_anchor_ots (batch, status, bitcoin_heights, created_at, updated_at) VALUES (1, 'failed', '[]', '', '')`).run();
		const cal = calendars();
		await expect(job(cal.fetchFn)).rejects.toThrow(/UNIQUE/);
		expect(cal.posted).toEqual([]);
		for (const t of ['witness_anchors', 'witness_anchor_leaves']) expect((await db().prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n).toBe(0);
		await db().prepare('DELETE FROM witness_anchor_ots').run();
		expect((await job(cal.fetchFn)).batch).toBe(1);
		expect(await assertStoreSound()).toEqual({ batches: 1, leaves: 2 });
	});

	it('a run that dies between the insert and the submission leaves a batch the hourly upkeep submits', async () => {
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
		const dies = { ...testEnv, WITNESS_DB: new Proxy(db(), {
			get(target, prop) {
				if (prop === 'prepare') return (sql: string) => {
					if (sql.startsWith('UPDATE witness_anchor_ots')) throw new Error('isolate killed');
					return target.prepare(sql);
				};
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			},
		}) };
		const cal = calendars();
		await expect(job(cal.fetchFn, T0, dies)).rejects.toThrow('isolate killed');
		const p = await (await call(seededQuery(1))).json() as AnchorProof;
		expect(p.ots).toEqual({ status: 'failed', bitcoin_heights: [], proof_base64: null });
		expect(await proofHolds(p)).toBe(true);
		const file = await call('/v1/witness/anchors/1.ots');
		expect(file.status).toBe(404);
		expect(await file.json()).toMatchObject({ error: 'no_proof' });
		// Not in an ordinary slot, only in the hourly one.
		expect((await job(cal.fetchFn, T0 + 10 * MIN)).submitted).toEqual([]);
		expect((await job(cal.fetchFn, T0 + 40 * MIN)).submitted).toEqual([1]);
		expect((await (await call(seededQuery(1))).json() as AnchorProof).ots.status).toBe('pending');
	});
});

describe('witness anchors: calendars', () => {
	it('all calendars down leaves the batch failed; the next hour retries it; one calendar is enough', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const cal = calendars();
		cal.state.down = [...CAL];
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
		expect(await job(cal.fetchFn)).toMatchObject({ batch: 1, submitted: [] });
		expect((await list()).anchors[0].ots_status).toBe('failed');
		expect((await job(cal.fetchFn, T0 + 40 * MIN)).submitted).toEqual([]);
		cal.state.down = CAL.slice(1);
		expect((await job(cal.fetchFn, T0 + 100 * MIN)).submitted).toEqual([1]);
		expect((await list()).anchors[0].ots_status).toBe('pending');
		const digest = (await list()).anchors[0].sha256.slice(7);
		expect(new Set(cal.posted)).toEqual(new Set([digest]));
	});

	it('a pending proof is upgraded to complete with its height, hourly and not before two hours; the statement does not change', async () => {
		const cal = calendars();
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
		await job(cal.fetchFn);
		const before = await (await call('/v1/witness/anchors/1.json')).text();
		await job(cal.fetchFn, T0 + 40 * MIN);
		expect(cal.gets, 'too young to ask').toEqual([]);
		expect(await job(cal.fetchFn, T0 + 160 * MIN)).toMatchObject({ upgraded: [], still_pending: 1, external_subrequests: 3 });
		cal.state.confirmed = true;
		expect((await job(cal.fetchFn, T0 + 170 * MIN)).upgraded, 'not the hourly slot').toEqual([]);
		expect(await job(cal.fetchFn, T0 + 220 * MIN)).toMatchObject({ upgraded: [{ batch: 1, bitcoin_heights: [100000] }], external_subrequests: 3 });
		expect((await list()).anchors[0]).toMatchObject({ ots_status: 'complete', bitcoin_heights: [100000] });
		const p = await (await call(seededQuery(1))).json() as AnchorProof;
		expect(p.ots).toMatchObject({ status: 'complete', bitcoin_heights: [100000], bitcoin_block_time: BLOCK_TIME });
		const ots = parseDetachedFile(new Uint8Array(await (await call('/v1/witness/anchors/1.ots')).arrayBuffer()));
		expect(bitcoinHeights(ots.node)).toEqual([100000]);
		expect(await (await call('/v1/witness/anchors/1.json')).text()).toBe(before);
		// Done: nothing is asked about it again.
		const asked = cal.gets.length;
		await job(cal.fetchFn, T0 + 280 * MIN);
		expect(cal.gets.length).toBe(asked);
	});

	it('one run never makes more than 24 external requests, however long the backlog, and a resubmission backlog leaves room for upgrades', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const cal = calendars();
		for (let i = 1; i <= 30; i++) {
			cal.state.down = i > 15 ? [...CAL] : [];
			await seed([{ n: i, at: iso(T0 + i * 10 * MIN - MIN) }]);
			await job(cal.fetchFn, T0 + i * 10 * MIN, testEnv, false);
		}
		cal.state.down = [];
		await seed([{ n: 31, at: iso(T0 + 9 * HOUR) }]);
		const run = await job(cal.fetchFn, T0 + 9 * HOUR + MIN, testEnv, true);
		expect(run.external_subrequests).toBe(24);
		expect(run.submitted).toEqual([31, 16, 17, 18, 19]);
		expect(run.still_pending).toBe(3);
		cal.state.confirmed = true;
		const next = await job(cal.fetchFn, T0 + 10 * HOUR + MIN, testEnv, true);
		// 12 resubmissions, 10 calendars, and 2 for the one block all ten are in.
		expect(next.external_subrequests).toBe(24);
		expect(next.upgraded.map((u) => u.batch)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
	});

	it('a proof still pending after 48 hours is asked about once a day', async () => {
		const cal = calendars();
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
		await job(cal.fetchFn);
		const base = T0 + 72 * HOUR;
		for (let h = 0; h < 24; h++) await job(cal.fetchFn, base + h * HOUR, testEnv, true);
		expect(cal.gets.length).toBe(3);
	});
});

describe('witness anchors: a calendar or an explorer that lies or breaks', () => {
	const salt = enc.encode('made up');
	const stored = async (batch = 1) => (await db().prepare('SELECT * FROM witness_anchor_ots WHERE batch = ?').bind(batch).first<{ status: string; proof: string | null; bitcoin_heights: string }>())!;
	const storedNode = async () => parseDetachedFile(Uint8Array.from(atob((await stored()).proof!), (c) => c.charCodeAt(0))).node;
	beforeEach(async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
	});

	it('a Bitcoin attestation in an answer to POST /digest is dropped, a pending one beside it is kept, and the honest calendars complete the batch', async () => {
		const cal = calendars();
		cal.lies.post = async (c, d) => (c === CAL[0] ? chain(d, salt, [bitcoinAtt(1)]) : c === CAL[2] ? chain(d, salt, [bitcoinAtt(1), pendingAtt(c)]) : null);
		await job(cal.fetchFn);
		expect((await stored()).status).toBe('pending');
		expect(bitcoinHeights(await storedNode())).toEqual([]);
		expect(pendingAttestations(await storedNode()).map((p) => p.uri).sort()).toEqual([CAL[1], CAL[2]]);
		expect(await job(cal.fetchFn, T0 + 3 * HOUR, testEnv, true)).toMatchObject({ upgraded: [], still_pending: 1 });
		cal.state.confirmed = true;
		expect((await job(cal.fetchFn, T0 + 4 * HOUR, testEnv, true)).upgraded).toEqual([{ batch: 1, bitcoin_heights: [HEIGHT] }]);
		expect(bitcoinHeights(await storedNode())).toEqual([HEIGHT]);
	});

	it('answers with only a made-up block or an unreadable attestation are no answer: the batch is failed and submitted again', async () => {
		const cal = calendars();
		const trailing = { ...pendingAtt(CAL[1]), payload: new Uint8Array([...pendingAtt(CAL[1]).payload, 0]) };
		const unreadable = { ...pendingAtt(CAL[2]), payload: new Uint8Array([200]) };
		cal.lies.post = async (c, d) => chain(d, salt, [c === CAL[0] ? bitcoinAtt(1) : c === CAL[1] ? trailing : unreadable]);
		expect((await job(cal.fetchFn)).submitted).toEqual([]);
		expect(await stored()).toMatchObject({ status: 'failed', proof: null });
		cal.lies.post = undefined;
		expect((await job(cal.fetchFn, T0 + HOUR, testEnv, true)).submitted).toEqual([1]);
	});

	it('an upgrade whose merkle root is not the block\'s is dropped, the next calendar completes the batch, and the liar is asked once a run', async () => {
		const cal = calendars();
		await job(cal.fetchFn);
		await seed([{ n: 2, at: iso(T0 + 9 * MIN) }]);
		await job(cal.fetchFn, T0 + 10 * MIN);
		cal.state.confirmed = true;
		cal.lies.get = async (c, m) => (c === CAL[0] ? chain(m, salt, [bitcoinAtt(1)]) : null);
		const run = await job(cal.fetchFn, T0 + 3 * HOUR, testEnv, true);
		expect(run.upgraded).toEqual([{ batch: 1, bitcoin_heights: [HEIGHT] }, { batch: 2, bitcoin_heights: [HEIGHT] }]);
		expect(cal.gets.filter((u) => u.startsWith(CAL[0])).length).toBe(1);
		expect(bitcoinHeights(await storedNode())).toEqual([HEIGHT]);
	});

	it('a real height with the wrong root is refused too: the row stays as it was and a later run completes it', async () => {
		const cal = calendars();
		await job(cal.fetchFn);
		const before = await stored();
		cal.state.confirmed = true;
		cal.lies.get = async (_c, m) => chain(m, salt, [bitcoinAtt(HEIGHT)]);
		expect(await job(cal.fetchFn, T0 + 3 * HOUR, testEnv, true)).toMatchObject({ upgraded: [], still_pending: 1 });
		expect(await stored()).toEqual(before);
		const p = await (await call(seededQuery(1))).json() as AnchorProof;
		expect(p.ots).toEqual({ status: 'pending', bitcoin_heights: [], proof_base64: before.proof });
		cal.lies.get = undefined;
		expect((await job(cal.fetchFn, T0 + 4 * HOUR, testEnv, true)).upgraded.length).toBe(1);
	});

	it('of an answer with a true and a false claim only the true one is stored; an answer with 300 claims costs two blocks', async () => {
		const cal = calendars();
		await job(cal.fetchFn);
		cal.state.confirmed = true;
		cal.lies.get = async (c, m, truth) => (c === CAL[0]
			? chain(m, salt, Array.from({ length: 300 }, (_, i) => bitcoinAtt(i + 1)))
			: { ...truth!, ops: [...truth!.ops, ...(await chain(m, salt, [bitcoinAtt(7)])).ops] });
		const run = await job(cal.fetchFn, T0 + 3 * HOUR, testEnv, true);
		expect(run.upgraded).toEqual([{ batch: 1, bitcoin_heights: [HEIGHT] }]);
		expect(bitcoinHeights(await storedNode())).toEqual([HEIGHT]);
		// alice: 1 and two blocks; the next calendar: 1 and at most two blocks.
		expect(run.external_subrequests).toBeLessThanOrEqual(10);
	});

	it('the second explorer is read when the first is down or answers for another block; with neither the batch stays pending until a later run', async () => {
		const cal = calendars();
		await job(cal.fetchFn);
		cal.state.confirmed = true;
		cal.state.down = [...EXPLORERS];
		const before = await stored();
		expect(await job(cal.fetchFn, T0 + 3 * HOUR, testEnv, true)).toMatchObject({ upgraded: [], still_pending: 1 });
		expect(await stored()).toEqual(before);
		cal.state.down = [EXPLORERS[0]];
		expect((await job(cal.fetchFn, T0 + 4 * HOUR, testEnv, true)).upgraded).toEqual([{ batch: 1, bitcoin_heights: [HEIGHT] }]);
		const p = await (await call(seededQuery(1))).json() as AnchorProof;
		expect(p.ots.bitcoin_block_time).toBe(BLOCK_TIME);

		await seed([{ n: 2, at: iso(T0 + 5 * HOUR) }]);
		const other = calendars();
		await job(other.fetchFn, T0 + 5 * HOUR, testEnv, false);
		other.state.confirmed = true;
		const wrongBlock: Fetch = async (u, i) => (u.startsWith(`${EXPLORERS[0]}/block/`) ? Response.json({ id: blockHash(5), height: 5, merkle_root: 'a'.repeat(64), timestamp: 1 }) : other.fetchFn(u, i));
		expect((await job(wrongBlock, T0 + 8 * HOUR, testEnv, true)).upgraded.map((u) => u.batch)).toEqual([2]);
		expect(other.explorer.filter((u) => u.startsWith(EXPLORERS[1])).length).toBe(2);
	});

	it('only the public calendars\' own https origins are asked, whatever URL an answer names, and no redirect is followed', async () => {
		const refused = [
			'https://attacker.example', 'http://alice.btc.calendar.opentimestamps.org', 'https://alice.btc.calendar.opentimestamps.org.attacker.example',
			'https://attacker.example/a.calendar.opentimestamps.org', 'https://a@attacker.example', 'https://attacker.example#.calendar.opentimestamps.org',
			'https://evilcalendar.opentimestamps.org', 'https://calendar.opentimestamps.org', 'https://bob.btc.calendar.opentimestamps.org:8443',
			'https://bob.btc.calendar.opentimestamps.org/x?', 'https://bob.btc.calendar.opentimestamps.org\n', 'https://127.0.0.1', '',
		];
		for (const [i, uri] of refused.entries()) {
			const cal = calendars();
			const at = T0 + (i + 1) * 24 * HOUR;
			await seed([{ n: 100 + i, at: iso(at - MIN) }]);
			cal.lies.post = async (c, d) => (c === CAL[0] ? chain(d, salt, [pendingAtt(uri)]) : null);
			const { batch } = await job(cal.fetchFn, at, testEnv, false);
			expect((await stored(batch!)).status).toBe('pending');
			await job(cal.fetchFn, at + 3 * HOUR, testEnv, true);
			expect(cal.gets.length, uri).toBeGreaterThanOrEqual(2);
			expect(cal.urls.filter((u) => ![...CAL, ...EXPLORERS].some((o) => u.startsWith(`${o}/`))), uri).toEqual([]);
			expect(cal.gets.filter((u) => u.startsWith(CAL[0])), uri).toEqual([]);
			expect([...cal.redirects]).toEqual(['manual']);
		}
		for (const uri of refused) expect(isCalendar(uri), uri).toBe(false);
		// The four a stock client's proof names (test/record.spec.ts, STOCK_OTS).
		for (const uri of [...CAL, 'https://btc.calendar.catallaxy.com']) expect(isCalendar(uri), uri).toBe(true);
	});
});

describe('witness anchors: cost', () => {
	it('selecting the unbatched reads what has landed since the last batch, not the table; a batch writes one row per receipt plus a handful', async () => {
		const sql = witnessAnchorSql();
		const seedMany = (from: number, to: number, startSec: number, stepSec: number) => db().prepare(
			`WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			 INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
			 SELECT 'seed', 'seed', i, 'h', '{}', 'sha256:' || i, 'x', strftime('%Y-%m-%dT%H:%M:%S.000Z', ? + (i - ?) * ?, 'unixepoch'), 'false', '{}', '' FROM n`,
		).bind(from, to, startSec, from, stepSec).run();
		// 50,000 batched receipts a minute apart, then 100 new ones.
		const start = Date.parse('2026-10-01T00:00:00Z') / 1000;
		await seedMany(1, 50_000, start, 60);
		await db().prepare(`INSERT INTO witness_anchor_leaves (checkpoint_sha256, batch, leaf_index) SELECT checkpoint_sha256, 1, count FROM witness_checkpoints`).run();
		await seedMany(50_001, 50_100, start + 50_000 * 60, 1);
		const res = await db().prepare(sql.select).bind(50_000, 250).all();
		expect(res.results.length).toBe(100);
		// The 100 new ones, two rows each.
		console.log(`WITNESS_ANCHOR_SELECT_COST rows_read=${res.meta.rows_read} for 100 new receipts of 50,100`);
		expect(res.meta.rows_read).toBeLessThanOrEqual(100 * 2 + 5);
		// Nothing new: next to nothing is read.
		expect((await db().prepare(sql.select).bind(50_100, 250).all()).meta.rows_read).toBeLessThanOrEqual(2);
		// Control: from the beginning the same query reads the whole table.
		const whole = await db().prepare(sql.select).bind(0, 250).all();
		expect(whole.meta.rows_read).toBeGreaterThan(50_000);

		const ids = JSON.stringify(Array.from({ length: 100 }, (_, i) => `sha256:${50_001 + i}`));
		const [anchor, leaves] = await db().batch([
			db().prepare(sql.insertAnchor).bind(2, '{}', 'sha256:s', 100, '', 50_100, iso(T0), 0),
			db().prepare(sql.insertLeaves).bind(2, ids),
		]);
		console.log(`WITNESS_ANCHOR_WRITE_COST anchor=${anchor.meta.rows_written} leaves=${leaves.meta.rows_written} for 100 receipts`);
		expect(leaves.meta.rows_written).toBe(100);
		expect(anchor.meta.rows_written).toBeLessThanOrEqual(2);
	});

	it('a whole batch, from its insert to its confirmed proof, writes one row per receipt and at most 10 more', async () => {
		let written = 0;
		const count = <R extends { meta: { rows_written: number } }>(r: R): R => { written += r.meta.rows_written; return r; };
		const statement = (st: D1PreparedStatement): D1PreparedStatement => new Proxy(st, {
			get(target, prop) {
				if (prop === 'run') return async () => count(await target.run());
				if (prop === 'bind') return (...v: unknown[]) => statement(target.bind(...v));
				if (prop === 'raw_statement') return target;
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			},
		});
		const metered = { ...testEnv, WITNESS_DB: new Proxy(db(), {
			get(target, prop) {
				if (prop === 'prepare') return (sql: string) => statement(target.prepare(sql));
				if (prop === 'batch') return async (stmts: D1PreparedStatement[]) => (await target.batch(stmts.map((s) => (s as unknown as { raw_statement: D1PreparedStatement }).raw_statement))).map(count);
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			},
		}) };
		await seed(Array.from({ length: 50 }, (_, i) => ({ n: i + 1, at: iso(T0 - MIN) })));
		const cal = calendars();
		await job(cal.fetchFn, T0, metered);
		cal.state.confirmed = true;
		await job(cal.fetchFn, T0 + 3 * HOUR, metered, true);
		expect((await list()).anchors[0].ots_status).toBe('complete');
		console.log(`WITNESS_ANCHOR_BATCH_ROWS_WRITTEN ${written} for 50 receipts`);
		expect(written).toBeGreaterThan(50);
		expect(written).toBeLessThanOrEqual(60);
	});
});

describe('witness anchors: routes', () => {
	it('anchor: 400 on each missing or malformed parameter, 404 for no such receipt, 202 before the batch', async () => {
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
		const good = { kid: KID, session_id: 'seeded', count: '1', last_entry_hash: hashOf(1) };
		const bad: Record<string, string | null>[] = [
			{ kid: null }, { kid: 'x' }, { session_id: null }, { session_id: '' }, { session_id: 's'.repeat(129) },
			{ count: null }, { count: '0' }, { count: '01' }, { count: '1.5' }, { count: '-1' }, { count: '9007199254740993' },
			{ last_entry_hash: null }, { last_entry_hash: 'sha256:AB' },
		];
		for (const change of bad) {
			const q = new URLSearchParams(Object.entries({ ...good, ...change }).filter(([, v]) => v !== null) as [string, string][]);
			const res = await call(`/v1/witness/anchor?${q}`);
			expect(res.status, JSON.stringify(change)).toBe(400);
			expect(await res.json()).toMatchObject({ error: 'bad_request' });
		}
		const none = await call(seededQuery(2));
		expect(none.status).toBe(404);
		expect(await none.json()).toMatchObject({ error: 'no_receipt' });
		vi.useFakeTimers({ toFake: ['Date'] });
		vi.setSystemTime(new Date('2026-12-22T10:05:30Z'));
		const wait = await call(seededQuery(1));
		expect(wait.status).toBe(202);
		// The next run is at 10:13; a minute is left for it to finish.
		expect(await wait.json()).toEqual({ status: 'not_anchored_yet', retry_after_seconds: 510 });
		expect(wait.headers.get('Retry-After')).toBe('510');
		vi.setSystemTime(new Date('2026-12-22T10:03:50Z'));
		expect(await (await call(seededQuery(1))).json()).toMatchObject({ retry_after_seconds: 10 });
	});

	it('anchors: at most 100 a page, next_after leads to the rest, a bad after is 400', async () => {
		const row = db().prepare(`INSERT INTO witness_anchors (batch, statement, statement_sha256, receipts, leaves, through_rowid, created_at) VALUES (?, ?, ?, 1, ?, 0, '')`);
		const ots = db().prepare(`INSERT INTO witness_anchor_ots (batch, status, bitcoin_heights, created_at, updated_at) VALUES (?, 'failed', '[]', '', '')`);
		await db().batch(Array.from({ length: 101 }, (_, i) => [row.bind(i + 1, `{"batch":"${i + 1}"}`, `sha256:${i}`, 'a'.repeat(64)), ots.bind(i + 1)]).flat());
		const first = await list();
		expect(first.anchors.length).toBe(100);
		expect(first.next_after).toBe(100);
		const second = await list(first.next_after);
		expect(second.anchors.map((a) => a.batch.batch)).toEqual(['101']);
		expect(second.next_after).toBeUndefined();
		expect((await list(1)).next_after, 'exactly 100 left').toBeUndefined();
		expect((await list(0)).anchors.length).toBe(100);
		expect(await list(5000)).toEqual({ anchors: [] });
		for (const after of ['', '-1', 'x', '1.0', '01', '9'.repeat(30)]) expect((await call(`/v1/witness/anchors?after=${after}`)).status, after).toBe(400);
	});

	it('the files: exact bytes, a name the stock client pairs with them, the leaves, and 404 or 400 otherwise', async () => {
		await seed([{ n: 1, at: iso(T0 - 2 * MIN) }, { n: 2, at: iso(T0 - MIN) }, { n: 3, at: iso(T0) }]);
		await job(calendars().fetchFn);
		const j = await call('/v1/witness/anchors/1.json');
		expect(j.status).toBe(200);
		expect(j.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
		expect(await j.text()).toBe((await db().prepare('SELECT statement FROM witness_anchors WHERE batch = 1').first<{ statement: string }>())!.statement);
		const o = await call('/v1/witness/anchors/1.ots');
		expect(o.status).toBe(200);
		expect(o.headers.get('Content-Type')).toBe('application/octet-stream');
		expect(o.headers.get('Content-Disposition')).toBe('attachment; filename="1.json.ots"');
		expect(o.headers.get('Access-Control-Allow-Origin')).toBe('*');
		await o.arrayBuffer();
		const l = await (await call('/v1/witness/anchors/1/leaves')).json() as { batch: number; leaves: string[] };
		expect(l.batch).toBe(1);
		expect(l.leaves.length).toBe(3);
		const p = await (await call(seededQuery(2))).json() as AnchorProof;
		expect(l.leaves[p.leaf_index]).toBe(`sha256:${hex(await sha(ZERO, enc.encode(jcs(p.receipt))))}`);
		for (const suffix of ['.json', '.ots', '/leaves']) {
			const missing = await call(`/v1/witness/anchors/2${suffix}`);
			expect(missing.status).toBe(404);
			expect(await missing.json()).toMatchObject({ error: 'no_batch' });
			for (const b of ['0', '01', 'x', '-1', '1e3', '9'.repeat(30)]) expect((await call(`/v1/witness/anchors/${b}${suffix}`)).status, b + suffix).toBe(400);
		}
	});

	const ROUTES = [seededQuery(1), '/v1/witness/anchors', '/v1/witness/anchors/1.json', '/v1/witness/anchors/1.ots', '/v1/witness/anchors/1/leaves'];

	it('every route: 405 with Allow for another method, 429 from the GET limiter, 503 when the store fails', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const blocked = { ...testEnv, WITNESS_GET_RL: { limit: async () => ({ success: false }) } } as unknown as typeof env;
		const broken = { ...testEnv, WITNESS_DB: { prepare() { throw new Error('down'); }, batch() { throw new Error('down'); } } } as unknown as typeof env;
		const unbound = { ...testEnv, WITNESS_DB: undefined } as unknown as typeof env;
		for (const path of ROUTES) {
			for (const method of ['POST', 'DELETE']) {
				const res = await call(path, { method });
				expect(res.status, `${method} ${path}`).toBe(405);
				expect(res.headers.get('Allow')).toBe('GET');
			}
			expect((await call(path, {}, blocked)).status, path).toBe(429);
			clearWitnessSchemaCache();
			for (const e of [broken, unbound]) {
				const res = await call(path, {}, e);
				expect(res.status, path).toBe(503);
				expect(await res.json()).toMatchObject({ error: 'witness_unavailable' });
			}
		}
		expect((await call('/v1/witness/anchors/1')).status).toBe(404);
	});

	it('/v1/witness/spec describes the batches and keeps the limits that still hold', async () => {
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		expect(doc.version).toBe('witness-spec/0.7');
		expect(doc.changelog.length).toBe(3);
		expect(doc.changelog[2]).toMatch(/^0\.7: additive\./);
		await seed([{ n: 1, at: iso(T0 - MIN) }]);
		await job(calendars().fetchFn);
		const { signature: _s, ...signed } = (await list()).anchors[0].batch;
		expect([...doc.anchors.statement.fields].sort()).toEqual(Object.keys(signed).sort());
		expect(Object.keys(doc.anchors.routes).length).toBe(5);
		expect(doc.anchors.statement.field_notes.receipts).toContain('Publishing these counts shows how many receipts the witness signs.');
		expect(doc.anchors.does_not_show).toContain('a receipt whose received_at is much older than its batch must not be read as proof of the older date');
		expect(doc.anchors.ots_status.complete).toMatch(/bitcoin_block_time.*the explorer's word: it is not part of what is signed/);
		const wrong = doc.honest_limits.does_not_detect.at(-1) as string;
		for (const s of ['omitting receipts from a query', 'false received_at', 'not yet in a confirmed batch rests on Headless Oracle\'s word']) expect(wrong).toContain(s);
		expect(doc.submit.last_entry_hash_meaning).toContain('opaque to the witness');
		expect(doc.submit.last_entry_hash_meaning).toContain('"wl1-"');
	});
});

describe('witness anchors: checkpoints are untouched', () => {
	it('a receipt, its stored row and its repeat POST are byte-identical before and after its batch', async () => {
		const first = await submit('unchanged', 1);
		expect(first.status).toBe(201);
		const row = async () => JSON.stringify(await db().prepare('SELECT * FROM witness_checkpoints').first());
		const listed = async () => (await call(`/v1/witness/checkpoints?kid=${first.receipt.kid}&session_id=unchanged`)).text();
		const [rowBefore, listBefore] = [await row(), await listed()];
		await job(calendars().fetchFn, Date.now() + MIN, testEnv, true);
		expect((await list()).anchors.length).toBe(1);
		expect(await row()).toBe(rowBefore);
		expect(await listed()).toBe(listBefore);
		const again = await submit('unchanged', 1);
		expect(again.status).toBe(200);
		expect(again.text).toBe(first.text);
		expect(Object.keys(first.receipt).sort()).toEqual(['checkpoint_sha256', 'checkpoint_ts', 'count', 'fork', 'kid', 'last_entry_hash', 'public_key_id', 'received_at', 'session_id', 'signature', 'type', 'witness']);
	});

	it('POST still answers 201 when the batch tables cannot be created or are gone, and while the job is failing', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		clearWitnessSchemaCache();
		const noBatchTables = { ...testEnv, WITNESS_DB: new Proxy(db(), {
			get(target, prop) {
				if (prop === 'batch') return async () => { throw new Error('no batch'); };
				const v = Reflect.get(target, prop);
				return typeof v === 'function' ? v.bind(target) : v;
			},
		}) } as unknown as typeof env;
		expect((await submit('robust', 1, noBatchTables)).status).toBe(201);
		await expect(job(calendars().fetchFn, T0, noBatchTables)).rejects.toThrow();
		expect((await submit('robust', 2, noBatchTables)).status).toBe(201);
		clearWitnessSchemaCache();
		await ensureWitnessSchema(testEnv);
		await db().prepare('DROP TABLE witness_anchor_leaves').run();
		await expect(job(calendars().fetchFn, Date.now(), testEnv, false)).rejects.toThrow();
		expect((await submit('robust', 3)).status).toBe(201);
	});

	it('the minute cron runs the job in the minutes that end in 3 and no other, and its failure does not fail the cron', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ['Date'] });
		const at = async (minute: number, e: unknown = testEnv): Promise<void> => {
			const t = new Date(Date.UTC(2026, 11, 22, 10, minute));
			vi.setSystemTime(t);
			const ctx = createExecutionContext();
			await worker.scheduled({ cron: '* * * * *', scheduledTime: t.getTime(), type: 'scheduled', noRetry: () => {} } as unknown as ScheduledController, e as never, ctx);
			await waitOnExecutionContext(ctx);
		};
		await seed([{ n: 1, at: '2026-12-22T09:59:00.000Z' }]);
		for (const m of [2, 4, 7, 10]) await at(m);
		expect((await list()).anchors).toEqual([]);
		await at(13, { ...testEnv, WITNESS_DB: { prepare() { throw new Error('down'); } } });
		expect((await list()).anchors).toEqual([]);
		await at(23);
		// The suite has no network, so the calendars answered 503.
		expect((await list()).anchors.map((a) => [a.batch.batch, a.ots_status])).toEqual([['1', 'failed']]);
	});
});

describe('witness anchors: watchdog', () => {
	const NOW = Date.parse('2026-12-22T12:07:00.000Z');
	const quiet: Fetch = async () => new Response('{}', { status: 200 });
	async function anchorStep(at = NOW): Promise<string | null> {
		await runWatchdog(testEnv, { now: new Date(at), fetch: quiet });
		const idx = await (await call('/record')).json() as { failed_steps: { step: string; message: string }[] };
		return idx.failed_steps.find((s) => s.step === 'watchdog_witness_anchors')?.message ?? null;
	}
	beforeEach(async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		clearHoRecordSchemaCache();
		await ensureHoRecordSchema(testEnv);
		await env.HALT_ARCHIVE!.prepare('DELETE FROM ho_record_proofs').run();
		await env.HALT_ARCHIVE!.prepare('DELETE FROM ho_records').run();
		await env.HALT_ARCHIVE!.prepare(`INSERT INTO ho_records (date, sequence, record_json, record_sha256, entry_hash, created_at) VALUES ('2026-12-21', 1, '{"late":false}', 'x', 'y', 'z')`).run();
	});

	it('names a receipt over two hours old with no batch, not a younger one, not a backlog being worked through, and clears', async () => {
		expect(await anchorStep()).toBeNull();
		await seed([{ n: 1, at: iso(NOW - 119 * MIN) }]);
		expect(await anchorStep()).toBeNull();
		await seed([{ n: 2, at: iso(NOW - 121 * MIN) }]);
		expect(await anchorStep()).toContain(`a receipt of ${iso(NOW - 121 * MIN)} has no batch after 2h (newest batch: none)`);
		await job(calendars().fetchFn, NOW);
		expect(await anchorStep()).toBeNull();
		// One that lands late, dated days before the newest batch, while the job is not running.
		await seed([{ n: 3, at: iso(NOW - 3 * 24 * HOUR) }]);
		expect(await anchorStep(NOW + 2 * HOUR)).toContain(`a receipt of ${iso(NOW - 3 * 24 * HOUR)} has no batch after 2h`);
		await job(calendars().fetchFn, NOW + 2 * HOUR);
		expect(await anchorStep(NOW + 2 * HOUR)).toBeNull();
		// A backlog of 301: three batches in, one receipt left over.
		await seed(Array.from({ length: 301 }, (_, i) => ({ n: 100 + i, at: iso(NOW + i) })));
		await job(calendars().fetchFn, NOW + 3 * HOUR);
		expect(await anchorStep(NOW + 3 * HOUR + 30 * MIN)).toBeNull();
		expect(await anchorStep(NOW + 4 * HOUR + MIN)).toContain('has no batch after 2h (newest batch: 5');
	});

	it('names a receipt that is six hours old while batches are being made, long before the 24 hours promised; one from before batch 1 is under no promise', async () => {
		await seed([{ n: 1, at: iso(NOW - 40 * 24 * HOUR) }, ...Array.from({ length: 301 }, (_, i) => ({ n: 2 + i, at: iso(NOW - 30 * 24 * HOUR + i) }))]);
		await job(calendars().fetchFn, NOW);
		// The backlog from before batch 1 is a month old and still being worked through.
		expect(await anchorStep(NOW + MIN)).toBeNull();
		// 301 later ones against 300 a run: one is left each time, and a batch was made just now.
		await seed(Array.from({ length: 301 }, (_, i) => ({ n: 1000 + i, at: iso(NOW + MIN + i) })));
		await job(calendars().fetchFn, NOW + 5 * HOUR);
		expect(await anchorStep(NOW + 5 * HOUR + MIN)).toBeNull();
		await seed(Array.from({ length: 1 }, () => ({ n: 2000, at: iso(NOW + 6 * HOUR) })));
		await db().prepare('UPDATE witness_anchors SET created_at = ? WHERE batch = (SELECT MAX(batch) FROM witness_anchors)').bind(iso(NOW + 6 * HOUR)).run();
		expect(await anchorStep(NOW + 6 * HOUR + 2 * MIN)).toContain('has no batch after 6h, though batches are being made; each is promised one within 24h');
		await job(calendars().fetchFn, NOW + 6 * HOUR + 3 * MIN);
		expect(await anchorStep(NOW + 6 * HOUR + 4 * MIN)).toBeNull();
		const doc = await (await call('/v1/witness/spec')).json() as Record<string, any>;
		expect(doc.anchors.promise).toContain('within 24 hours of its received_at');
	});

	it('names a batch whose proof is still open after 48 hours, and one no calendar has taken', async () => {
		await seed([{ n: 1, at: iso(NOW - MIN) }]);
		const cal = calendars();
		cal.state.down = [...CAL];
		await job(cal.fetchFn, NOW);
		expect(await anchorStep(NOW + 48 * HOUR)).toBeNull();
		expect(await anchorStep(NOW + 48 * HOUR + MIN)).toMatch(/batch 1 of .* is still failed after 48h: no calendar accepted/);
		cal.state.down = [];
		await job(cal.fetchFn, NOW + 49 * HOUR, testEnv, true);
		expect(await anchorStep(NOW + 49 * HOUR)).toContain('batch 1 of 2026-12-22T12:07:00.000Z is still pending after 48h');
		cal.state.confirmed = true;
		for (let h = 52; h < 76; h++) await job(cal.fetchFn, NOW + h * HOUR, testEnv, true);
		expect(await anchorStep(NOW + 76 * HOUR)).toBeNull();
	});
});
