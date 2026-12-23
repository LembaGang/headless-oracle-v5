import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import * as ed from '@noble/ed25519';
import worker, { clearWitnessSchemaCache, ensureWitnessSchema, runWitnessAnchorJob, witnessHandoverFault, witnessKeys } from '../src';

// GET /v1/witness/keys, the check of a chain of key handovers, and what each route returns
// when the witness's signing key changes in the middle of a log. Keys are made on each run.

const enc = new TextEncoder();
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jcs = (o: Record<string, unknown>) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
const sha = async (...p: Uint8Array[]) => new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(p.flatMap((x) => [...x]))));

interface Key { sk: Uint8Array; pub: string; id: string }
const makeKey = async (id: string): Promise<Key> => { const sk = ed.utils.randomSecretKey(); return { sk, pub: hex(await ed.getPublicKeyAsync(sk)), id }; };
const pledgeOf = async (k: Key) => `sha256:${hex(await sha(fromHex(k.pub)))}`;
async function handover(from: Key, to: Key, next: Key, change: Record<string, string> = {}, signer = to): Promise<Record<string, string>> {
	const h: Record<string, string> = {
		type: 'witness.key-handover/1', witness: 'headlessoracle.com', from_key_id: from.id, from_key: from.pub, to_key_id: to.id, to_key: to.pub,
		effective_at: '2027-03-01T00:00:00.000Z', reason: 'planned', next_key_sha256: await pledgeOf(next), ...change,
	};
	return { ...h, signature: hex(await ed.signAsync(enc.encode(jcs(h)), signer.sk)) };
}

const allow = { limit: async () => ({ success: true }) };
const withKey = (k: Key) => ({ ...env, WITNESS_POST_RL: allow, WITNESS_GET_RL: allow, PUBLIC_KEY_ID: k.id, ED25519_PRIVATE_KEY: hex(k.sk), ED25519_PUBLIC_KEY: k.pub }) as unknown as typeof env;
async function call(path: string, e: typeof env, init: RequestInit = {}) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`http://example.com${path}`, init), e, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}
const verifies = (o: Record<string, string>, k: Key) => { const { signature, ...rest } = o; return ed.verifyAsync(fromHex(signature), enc.encode(jcs(rest)), fromHex(k.pub)); };

beforeEach(async () => {
	clearWitnessSchemaCache();
	await ensureWitnessSchema(env);
	for (const t of ['witness_checkpoints', 'witness_usage', 'witness_anchors', 'witness_anchor_leaves', 'witness_anchor_ots']) await env.WITNESS_DB!.prepare(`DELETE FROM ${t}`).run();
});

describe('witness keys: the route', () => {
	it('serves the key of /v5/keys and no handover yet; the ones it will serve must pass the check', async () => {
		const res = await call('/v1/witness/keys', env);
		expect([res.status, res.headers.get('Cache-Control'), res.headers.get('Access-Control-Allow-Origin')]).toEqual([200, 'public, max-age=300', '*']);
		const body = await res.json() as { keys: unknown[]; handovers: Record<string, string>[] };
		expect(body.handovers).toEqual([]);
		expect(body.keys).toEqual((await (await call('/v5/keys', env)).json() as { keys: unknown[] }).keys);
		// With the first handover in WITNESS_HANDOVERS, put the pledge the client pins here.
		expect(await witnessHandoverFault(body.handovers, '')).toBeNull();
		expect((await call('/v1/witness/keys', env, { method: 'POST' })).status).toBe(405);
		const doc = await (await call('/v1/witness/spec', env)).json() as Record<string, any>;
		const api = await (await call('/openapi.json', env)).json() as Record<string, any>;
		expect(api.paths['/v1/witness/keys'].get.responses['200'].content['application/json'].schema.properties.handovers.items.required).toEqual([...doc.keys.handover.fields, 'signature']);
	});

	it('after changes of key it lists the current one, then the replaced ones with the time they ended', async () => {
		const [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map(makeKey));
		const chain = [await handover(a, b, c), await handover(b, c, d, { effective_at: '2028-03-01T00:00:00.000Z', reason: 'key_lost_or_stolen' })];
		expect(await witnessHandoverFault(chain, await pledgeOf(b))).toBeNull();
		const { keys, handovers } = witnessKeys({ ...withKey(c), PUBLIC_KEY_VALID_FROM: '2028-03-01T00:00:00.000Z' } as never, chain);
		expect(handovers).toEqual(chain);
		expect(keys.map((k) => [k.key_id, k.public_key, k.valid_from, k.valid_until])).toEqual([
			['c', c.pub, '2028-03-01T00:00:00.000Z', null], ['b', b.pub, '2027-03-01T00:00:00.000Z', '2028-03-01T00:00:00.000Z'], ['a', a.pub, null, '2027-03-01T00:00:00.000Z'],
		]);
	});
});

describe('witness keys: a chain of handovers', () => {
	it('is refused for every way we know to get one wrong', async () => {
		const [a, b, c, d, thief] = await Promise.all(['a', 'b', 'c', 'd', 'x'].map(makeKey));
		const pledge = await pledgeOf(b);
		const later = { effective_at: '2028-03-01T00:00:00.000Z' };
		const first = await handover(a, b, c);
		const bad: [string, Record<string, string>[], RegExp][] = [
			['a thief of the old key names its own', [await handover(a, thief, c)], /not the pledged one/],
			['signed by the old key', [await handover(a, b, c, {}, a)], /signature/],
			['a member changed after signing', [{ ...first, effective_at: later.effective_at }], /signature/],
			['another witness', [await handover(a, b, c, { witness: 'example.com' })], /witness/],
			['a member more', [{ ...first, note: 'x' }], /members/],
			['a member that is no string', [{ ...first, reason: 1 as unknown as string }], /members/],
			['an unknown reason', [await handover(a, b, c, { reason: 'other' })], /reason/],
			['no time', [await handover(a, b, c, { effective_at: 'soon' })], /time/],
			['no next pledge', [await handover(a, b, c, { next_key_sha256: '' })], /malformed/],
			['a gap', [first, await handover(a, c, d, later)], /key before/],
			['not the second pledge', [first, await handover(b, d, c, later)], /not the pledged one/],
			['an earlier second one', [first, await handover(b, c, d, { effective_at: '2027-02-01T00:00:00.000Z' })], /later/],
			['back to an old key', [await handover(a, b, a), await handover(b, a, d, later)], /used before/],
			['the old key\'s id on the new one', [await handover(a, { ...b, id: 'a' }, c)], /used before/],
		];
		expect(await witnessHandoverFault([first, await handover(b, c, d, later)], pledge)).toBeNull();
		for (const [what, chain, why] of bad) expect(await witnessHandoverFault(chain, pledge), what).toMatch(why);
		expect(await witnessHandoverFault([first], '')).toMatch(/not the pledged one/);
	});
});

describe('witness keys: a change in the middle of a log', () => {
	it('every route returns each receipt and statement with the key that signed it, and both verify', async () => {
		const [a, b] = [await makeKey('key_test_a'), await makeKey('key_test_b')];
		const [ea, eb] = [withKey(a), withKey(b)];
		const sk = ed.utils.randomSecretKey();
		const x = b64u(await ed.getPublicKeyAsync(sk));
		const kid = b64u(await sha(enc.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)));
		// Two entries, then four: RFC 6962 by hand, so the proof from 2 to 4 is the right half.
		const leaves = await Promise.all(['1', '2', '3', '4'].map((e) => sha(new Uint8Array([0]), enc.encode(e))));
		const node = (l: Uint8Array, r: Uint8Array) => sha(new Uint8Array([1]), l, r);
		const [left, right] = [await node(leaves[0], leaves[1]), await node(leaves[2], leaves[3])];
		const tag = (h: Uint8Array) => `sha256:${hex(h)}`;
		const send = async (e: typeof env, count: number, root: Uint8Array, consistency?: unknown) => {
			const cp = { v: 'evidence.action/1', type: 'checkpoint', session_id: 'wl1-rotate', count, last_entry_hash: tag(root), ts: '2026-12-23T00:00:00.000Z', kid };
			const sig = b64u(await ed.signAsync(enc.encode(jcs(cp)), sk));
			const res = await call('/v1/witness/checkpoints', e, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checkpoint: { ...cp, sig }, public_key_jwk: { kty: 'OKP', crv: 'Ed25519', x }, ...(consistency ? { consistency } : {}) }) });
			return { status: res.status, body: await res.json() as Record<string, any> };
		};
		const noCalendar = async () => new Response('down', { status: 503 });

		const one = await send(ea, 2, left);
		await runWitnessAnchorJob(ea, { fetch: noCalendar, upkeep: false });
		// The key changes here.
		const refused = await send(eb, 4, await node(left, right));
		expect([refused.status, refused.body.latest]).toEqual([409, one.body]);
		const two = await send(eb, 4, await node(left, right), { from_count: 2, path: [tag(right)] });
		await runWitnessAnchorJob(eb, { fetch: noCalendar, upkeep: false });
		expect([one.status, one.body.public_key_id, two.status, two.body.public_key_id, two.body.extends_count]).toEqual([201, a.id, 201, b.id, '2']);

		const signedBy = async (o: Record<string, string>, k: Key, other: Key) => {
			expect(o.public_key_id).toBe(k.id);
			expect([await verifies(o, k), await verifies(o, other)]).toEqual([true, false]);
		};
		await signedBy(one.body, a, b);
		await signedBy(two.body, b, a);
		// A repeat is the stored receipt, not a new signature.
		expect(await send(eb, 2, left)).toEqual({ status: 200, body: one.body });
		const q = `kid=${kid}&session_id=wl1-rotate`;
		expect((await (await call(`/v1/witness/checkpoints?${q}`, eb)).json() as { receipts: unknown[] }).receipts).toEqual([one.body, two.body]);
		const { anchors } = await (await call('/v1/witness/anchors', eb)).json() as { anchors: { batch: Record<string, string>; sha256: string }[] };
		expect(anchors).toHaveLength(2);
		await signedBy(anchors[0].batch, a, b);
		await signedBy(anchors[1].batch, b, a);
		expect(anchors[1].batch.previous_batch_sha256).toBe(anchors[0].sha256);
		for (const [r, k, other, i] of [[one.body, a, b, 0], [two.body, b, a, 1]] as const) {
			const proof = await (await call(`/v1/witness/anchor?${q}&count=${r.count}&last_entry_hash=${r.last_entry_hash}`, eb)).json() as { receipt: Record<string, string>; batch: Record<string, string> };
			expect([proof.receipt, proof.batch]).toEqual([r, anchors[i].batch]);
			await signedBy(proof.batch, k, other);
		}
		// /v5/keys has the key in use; the witness's own list, with the handover, has both.
		const v5 = await (await call('/v5/keys', eb)).json() as { keys: { key_id: string }[] };
		expect(v5.keys.map((k) => k.key_id)).toEqual([b.id]);
		const listed = witnessKeys(eb as never, [await handover(a, b, await makeKey('next'))]).keys;
		for (const r of [one.body, two.body, anchors[0].batch, anchors[1].batch]) {
			const k = listed.find((e) => e.key_id === r.public_key_id)!;
			expect(await verifies(r, { sk, pub: k.public_key, id: k.key_id })).toBe(true);
		}
	});
});
