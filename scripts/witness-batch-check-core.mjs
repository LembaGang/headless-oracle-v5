// The checks of scripts/witness-batch-check.mjs, without any I/O (test/witness_batch_check.spec.ts).
// Written apart from the worker's own code on purpose, so that both can't be wrong together.
const utf8 = new TextEncoder();
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const bytes = (h) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
const sha = async (...parts) => new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(parts.flatMap((p) => [...p]))));
const jcs = (o) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));

async function root(leaves) {
	if (leaves.length === 1) return leaves[0];
	let k = 1;
	while (k * 2 < leaves.length) k *= 2;
	return sha([1], await root(leaves.slice(0, k)), await root(leaves.slice(k)));
}

// A row lands seconds after its received_at, and batches follow the order of landing.
const MAX_LATE_MS = 15 * 60_000;

// `batches`: rows of witness_anchors in order, the first one only as the starting point.
// `receipts`: { receipt_json, batch, leaf_index } in order of landing, batch null for one
// that waits. `key`: the public half (hex) that signed the batches after the first.
// Returns the last batch that passes, the first that doesn't with the reason, and the
// receipts whose date doesn't fit the order in which they were stored.
export async function checkBatches({ batches, receipts, key }) {
	const publicKey = await crypto.subtle.importKey('raw', bytes(key), { name: 'Ed25519' }, false, ['verify']);
	const why = async (a, before) => {
		if (a.batch !== before.batch + 1) return `it follows batch ${before.batch}`;
		if (`sha256:${hex(await sha(utf8.encode(a.statement)))}` !== a.statement_sha256) return 'its bytes do not have the hash stored beside them';
		const { signature, ...signed } = JSON.parse(a.statement);
		if (jcs({ ...signed, signature }) !== a.statement || signed.batch !== String(a.batch)) return 'its statement is not in the form the job writes';
		if (!await crypto.subtle.verify('Ed25519', publicKey, bytes(signature), utf8.encode(jcs(signed)))) return 'its signature is not by this key';
		if (signed.previous_batch_sha256 !== before.statement_sha256) return `it does not name batch ${before.batch} as the one before`;
		if (signed.created_at < before.created_at || signed.created_at !== a.created_at) return 'its time does not fit';
		const own = receipts.filter((r) => r.batch === a.batch).sort((x, y) => x.leaf_index - y.leaf_index);
		if (String(own.length) !== signed.receipts || own.some((r, i) => r.leaf_index !== i)) return `it says ${signed.receipts} receipts and the store has ${own.length} of them`;
		const leaves = await Promise.all(own.map((r) => sha([0], utf8.encode(jcs(JSON.parse(r.receipt_json))))));
		if (`sha256:${hex(await root(leaves))}` !== signed.root) return 'its root is not that of its receipts';
		return null;
	};
	let last = batches[0].batch;
	let fault = null;
	for (let i = 1; i < batches.length && !fault; i++) {
		const reason = await why(batches[i], batches[i - 1]);
		if (reason) fault = { batch: batches[i].batch, why: reason };
		else last = batches[i].batch;
	}
	let newest = 0;
	const backdated = [];
	for (const r of receipts) {
		const receipt = JSON.parse(r.receipt_json);
		const at = Date.parse(receipt.received_at);
		if (at < newest - MAX_LATE_MS) backdated.push({ batch: r.batch, kid: receipt.kid, session_id: receipt.session_id, count: receipt.count, received_at: receipt.received_at });
		else newest = Math.max(newest, at);
	}
	return { last, fault, backdated };
}
