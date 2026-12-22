// RFC 6962 section 2.1 Merkle tree over SHA-256, for the witness's anchor
// batches: leaf = SHA-256(0x00 || bytes), node = SHA-256(0x01 || left || right).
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
