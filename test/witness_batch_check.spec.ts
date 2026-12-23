import { env } from 'cloudflare:test';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as ed from '@noble/ed25519';
import { clearWitnessSchemaCache, ensureWitnessSchema, runWitnessAnchorJob } from '../src';
import { checkBatches } from '../scripts/witness-batch-check-core.mjs';
import setAside from '../scripts/witness-set-aside-batches.sql?raw';

// What the owner runs after a theft, before the handover (OPERATOR_RUNBOOK.md section 12), on
// batches that the real job made and on what a thief with the key and the store could add.

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const jcs = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
const sha = async (...p: Uint8Array[]) => new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(p.flatMap((x) => [...x]))));
const db = () => env.WITNESS_DB!;
const T0 = Date.parse('2026-12-22T10:03:00.000Z');
const iso = (t: number) => new Date(t).toISOString();
const secret = () => (env as unknown as { WITNESS_LOG_PRIVATE_KEY: string }).WITNESS_LOG_PRIVATE_KEY;

const land = (n: number, at: number) => db().prepare(`INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at) VALUES ('k', 's', ?1, 'h', '{}', ?4, 'x', ?2, 'false', ?3, 'x')`)
	.bind(n, iso(at), JSON.stringify({ kid: 'k', session_id: 's', count: String(n), received_at: iso(at) }), `sha256:${n}`).run();
const job = (at: number) => runWitnessAnchorJob(env, { now: new Date(at), fetch: async () => new Response('down', { status: 503 }), upkeep: false });
async function check(change: (b: any[], r: any[]) => void = () => {}, key?: string) {
	const { results: batches } = await db().prepare('SELECT * FROM witness_anchors ORDER BY batch').all();
	const { results: receipts } = await db().prepare('SELECT c.receipt_json, l.batch, l.leaf_index FROM witness_checkpoints c LEFT JOIN witness_anchor_leaves l USING (checkpoint_sha256) ORDER BY c.rowid').all();
	change(batches, receipts);
	return checkBatches({ batches, receipts, key: key ?? hex(await ed.getPublicKeyAsync(fromHex(secret()))) });
}
// A statement of the thief's own, signed with the stolen key and stored like the job's.
async function forge(over: Record<string, string>, leaves: Uint8Array[], n: number) {
	const last = await db().prepare('SELECT * FROM witness_anchors ORDER BY batch DESC LIMIT 1').first<any>();
	const { signature: _s, ...body } = { ...JSON.parse(last.statement), batch: String(last.batch + 1), previous_batch_sha256: last.statement_sha256, receipts: String(leaves.length), root: `sha256:${hex(leaves[0])}`, ...over };
	const text = jcs({ ...body, signature: hex(await ed.signAsync(enc.encode(jcs(body)), fromHex(secret()))) });
	await db().batch([
		db().prepare('INSERT INTO witness_anchors SELECT ?1, ?2, ?3, 1, ?4, through_rowid, ?5 FROM witness_anchors WHERE batch = ?1 - 1').bind(last.batch + 1, text, `sha256:${hex(await sha(enc.encode(text)))}`, hex(leaves[0]), body.created_at),
		db().prepare('INSERT INTO witness_anchor_leaves VALUES (?, ?, 0)').bind(`sha256:${n}`, last.batch + 1),
		db().prepare(`INSERT INTO witness_anchor_ots (batch, status, bitcoin_heights, created_at, updated_at) VALUES (?, 'failed', '[]', '', '')`).bind(last.batch + 1),
	]);
}

beforeEach(async () => {
	clearWitnessSchemaCache();
	await ensureWitnessSchema(env);
	for (const t of ['witness_checkpoints', 'witness_anchors', 'witness_anchor_leaves', 'witness_anchor_ots', 'witness_handovers']) await db().prepare(`DELETE FROM ${t}`).run();
	vi.spyOn(console, 'error').mockImplementation(() => {});
	for (let b = 0; b < 4; b++) {
		for (let i = 0; i < 5 + b; i++) await land(b * 10 + i, T0 + b * 600_000 - i * 1000);
		await job(T0 + b * 600_000);
	}
});
afterEach(() => vi.restoreAllMocks());

describe('the check of the batches after a theft', () => {
	it('passes what the job made, and names the first batch that something is wrong with', async () => {
		expect(await check()).toEqual({ last: 4, fault: null, backdated: [] });
		await land(99, T0 + 1_900_000);
		expect(await check()).toEqual({ last: 4, fault: null, backdated: [] });
		const cases: [RegExp, (b: any[], r: any[]) => void][] = [
			[/follows batch 2/, (b) => b.splice(2, 1)],
			[/hash stored beside/, (b) => { b[2].statement = b[2].statement.replace('"receipts":"7"', '"receipts":"8"'); }],
			[/store has 6 of them/, (_b, r) => r.splice(r.findIndex((x) => x.batch === 3), 1)],
			[/root is not/, (_b, r) => { const x = r.find((y) => y.batch === 3); x.receipt_json = x.receipt_json.replace('"count":"', '"count":"1'); }],
		];
		for (const [why, change] of cases) expect(await check(change)).toMatchObject({ last: 2, fault: { batch: change === cases[0][1] ? 4 : 3, why: expect.stringMatching(why) } });
		expect((await check(undefined, hex(await ed.getPublicKeyAsync(ed.utils.randomSecretKey())))).fault).toMatchObject({ batch: 2, why: 'its signature is not by this key' });
	});

	it('finds a batch of the thief\'s that does not go on from the chain or holds no stored receipt, and a receipt dated back', async () => {
		await land(500, T0 - 40 * 86_400_000);
		const leaf = await sha(new Uint8Array([0]), enc.encode(jcs({ kid: 'k', session_id: 's', count: '500', received_at: iso(T0 - 40 * 86_400_000) })));
		await forge({}, [leaf], 500);
		// Whole in itself: only the receipt's date gives it away.
		expect(await check()).toEqual({ last: 5, fault: null, backdated: [{ batch: 5, kid: 'k', session_id: 's', count: '500', received_at: iso(T0 - 40 * 86_400_000) }] });
		await forge({}, [await sha(new Uint8Array([1]))], 501);
		expect((await check()).fault).toEqual({ batch: 6, why: 'it says 1 receipts and the store has 0 of them' });
		for (const t of ['witness_anchors', 'witness_anchor_leaves', 'witness_anchor_ots']) await db().prepare(`DELETE FROM ${t} WHERE batch = 6`).run();
		await forge({ previous_batch_sha256: `sha256:${'0'.repeat(64)}` }, [leaf], 502);
		expect((await check()).fault).toMatchObject({ batch: 6, why: 'it does not name batch 5 as the one before' });
	});

	it('the runbook\'s SQL keeps the later batches aside, and their receipts get a batch again', async () => {
		await forge({ previous_batch_sha256: `sha256:${'0'.repeat(64)}` }, [await sha(new Uint8Array([1]))], 777);
		expect((await check()).last).toBe(4);
		const sql = setAside.replace(/\/\*[\s\S]*?\*\//, '').replaceAll('LAST_GENUINE', '3').split(';').map((s: string) => s.trim()).filter(Boolean);
		await db().batch(sql.map((s: string) => db().prepare(s)));
		expect((await db().prepare('SELECT batch FROM witness_anchors_set_aside ORDER BY batch').all()).results).toEqual([{ batch: 4 }, { batch: 5 }]);
		expect(await check()).toMatchObject({ last: 3, fault: null });
		expect(await job(T0 + 3_600_000)).toMatchObject({ batch: 4, receipts: 8 });
		expect(await check()).toEqual({ last: 4, fault: null, backdated: [] });
	});
});
