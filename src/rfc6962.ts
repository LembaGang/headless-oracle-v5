// RFC 6962 section 2.1 Merkle tree over SHA-256, for the witness's anchor
// batches, and the check that a witness log extends an earlier state: leaf = SHA-256(0x00 || bytes), node = SHA-256(0x01 || left || right).
// Built level by level: a last node without a sibling moves up unchanged, which
// gives the same tree as the RFC's split at the largest power of two below n.
// No Worker-specific imports, so Node can run this file directly.

import { sha256 } from '@noble/hashes/sha2.js';

export function merkleLeaf(bytes: Uint8Array): Uint8Array {
	const b = new Uint8Array(1 + bytes.length);
	b.set(bytes, 1);
	return sha256(b);
}

function parentLevel(level: Uint8Array[]): Uint8Array[] {
	const up: Uint8Array[] = [];
	const buf = new Uint8Array(65);
	buf[0] = 1;
	for (let i = 0; i < level.length; i += 2) {
		if (i + 1 === level.length) { up.push(level[i]); break; }
		buf.set(level[i], 1);
		buf.set(level[i + 1], 33);
		up.push(sha256(buf));
	}
	return up;
}

export function merkleRoot(leaves: Uint8Array[]): Uint8Array {
	if (leaves.length === 0) throw new Error('merkle: no leaves');
	let level = leaves;
	while (level.length > 1) level = parentLevel(level);
	return level[0];
}

// The audit path of leaf `index`, deepest sibling first (RFC 6962 section 2.1.1).
export function merklePath(leaves: Uint8Array[], index: number): Uint8Array[] {
	if (!Number.isInteger(index) || index < 0 || index >= leaves.length) throw new Error('merkle: index out of range');
	const path: Uint8Array[] = [];
	let level = leaves;
	let i = index;
	while (level.length > 1) {
		const sibling = i ^ 1;
		if (sibling < level.length) path.push(level[sibling]);
		level = parentLevel(level);
		i >>= 1;
	}
	return path;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((x, i) => x === b[i]);
}

// WebCrypto, not noble: this runs inside a checkpoint POST, often the first of an
// isolate. Measured in workerd for a log of 1,000,000 entries (21 nodes): about 1 ms for
// the first proof of an isolate, where noble took 5.5, and 0.2 ms for the later ones.
async function node(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
	const b = new Uint8Array(65);
	b[0] = 1;
	b.set(left, 1);
	b.set(right, 33);
	return new Uint8Array(await crypto.subtle.digest('SHA-256', b));
}

// RFC 9162 section 2.1.4.2: whether `path` shows that the tree of `from` leaves with
// root `fromRoot` is the beginning of the tree of `size` leaves with root `root`. At
// most two hashes per path node. Divisions, not shifts: sizes go beyond 32 bits.
export async function consistencyHolds(from: number, fromRoot: Uint8Array, size: number, root: Uint8Array, path: Uint8Array[]): Promise<boolean> {
	if (!Number.isSafeInteger(from) || !Number.isSafeInteger(size) || from < 1 || from >= size) return false;
	let fn = from - 1;
	let sn = size - 1;
	while (fn % 2 === 1) {
		fn = (fn - 1) / 2;
		sn = Math.floor(sn / 2);
	}
	// Only a power of two ends here at 0: its root is itself a node of the larger tree.
	const nodes = fn === 0 ? [fromRoot, ...path] : path;
	if (nodes.length === 0) return false;
	let fr = nodes[0];
	let sr = nodes[0];
	for (const c of nodes.slice(1)) {
		if (sn === 0) return false;
		if (fn % 2 === 1 || fn === sn) {
			fr = await node(c, fr);
			sr = await node(c, sr);
			while (fn % 2 === 0 && fn !== 0) {
				fn /= 2;
				sn = Math.floor(sn / 2);
			}
		} else {
			sr = await node(sr, c);
		}
		fn = Math.floor(fn / 2);
		sn = Math.floor(sn / 2);
	}
	return sn === 0 && sameBytes(fr, fromRoot) && sameBytes(sr, root);
}
