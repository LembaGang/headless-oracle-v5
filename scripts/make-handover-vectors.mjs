#!/usr/bin/env node
// Writes test/fixtures/witness-handover-vectors.json: changes of the witness's signing key that
// this worker (witnessHandoverFault) and the chirindo client (followHandovers) must both accept
// or both refuse. The keys are made here on each run and only their public halves are written.
// Each vector: the pinned key `first`, its `pledge`, and `statements` in order. accept true: all
// of them apply. false: not all do.
// Usage: node scripts/make-handover-vectors.mjs <file>
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const jcs = (o) => JSON.stringify(Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])));
const hash = (b) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const make = (id) => {
	const { privateKey, publicKey } = generateKeyPairSync('ed25519');
	const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
	return { id, hex: raw.toString('hex'), pledge: hash(raw), sign: (o) => sign(null, Buffer.from(jcs(o)), privateKey).toString('hex') };
};
const [a, b, c, d, thief] = ['key_a', 'key_b', 'key_c', 'key_d', 'key_x'].map(make);
const batch = (n) => hash(`batch ${n}`);

// `change` goes in before the signatures, `after` once they are made.
function handover(from, to, next, previous, change = {}, { signers = [from, to], after = {} } = {}) {
	const o = {
		type: 'witness.key-handover/1', witness: 'headlessoracle.com', sequence: previous ? String(Number(previous.sequence) + 1) : '1',
		previous_handover_sha256: previous ? hash(jcs(previous)) : '', from_key_id: from.id, from_key: from.hex, to_key_id: to.id, to_key: to.hex, algorithm: 'ed25519', reason: 'planned',
		effective_at: previous ? '2028-03-01T00:00:00.000Z' : '2027-03-01T00:00:00.000Z', last_batch: previous ? '900' : '412', last_batch_sha256: batch(previous ? 900 : 412), next_key_sha256: next.pledge, ...change,
	};
	const both = { from_signature: o.reason === 'planned' ? signers[0].sign(o) : '', ...o };
	return { ...both, signature: signers[1].sign(both), ...after };
}
const one = handover(a, b, c, null);
const first = (change, how) => [handover(a, b, c, null, change, how)];
const second = (change, how) => [one, handover(b, c, d, one, change, how)];
const { from_signature: _, ...lacking } = one;
const named = (id) => [handover(a, { ...b, id }, c, null)];
const back = handover(a, b, a, null);

const accept = {
	'no change': [], 'a planned change': [one], 'two planned changes': second(),
	'the key was lost': first({ reason: 'key_lost' }), 'the second key was stolen': second({ reason: 'key_stolen' }),
	'before the first batch': first({ last_batch: '0', last_batch_sha256: '' }), 'two changes with no batch in between': second({ last_batch: '412', last_batch_sha256: batch(412) }),
	'a member that nobody knows yet, signed': first({ note: 'from a later version' }), 'an id of 64 characters': named('Ab9_.-'.padEnd(64, 'z')),
};
const refuse = {
	'to_key_id with a space': named('key b'), 'to_key_id empty': named(''), 'to_key_id of 65 characters': named('k'.repeat(65)), 'to_key_id with a line break at its end': named('key_b\n'), 'to_key_id not ASCII': named('schlüssel_b'), 'to_key_id with a slash': named('../key_b'),
	'from_key_id with a space': [handover({ ...a, id: 'key a' }, b, c, null)],
	'the pledge is the new key itself': first({ next_key_sha256: b.pledge }), 'the pledge is the key that was replaced': [back], 'the second pledge is the first key': second({ next_key_sha256: a.pledge }),
	'back to a key that was in use': [back, handover(b, a, d, back)], 'the id of the key that was replaced': [handover(a, { ...b, id: a.id }, c, null)], 'the id of the first key, later': [one, handover(b, { ...c, id: a.id }, d, one)],
	'not the pledged key': [handover(a, thief, c, null)], 'not the second pledge': [one, handover(b, d, c, one)],
	'the pledge without its prefix': first({ next_key_sha256: c.pledge.slice(7) }), 'no pledge': first({ next_key_sha256: '' }), 'the pledge in capitals': first({ next_key_sha256: `sha256:${c.pledge.slice(7).toUpperCase()}` }),
	'a planned change that the old key did not sign': first({}, { signers: [thief, b] }), 'not signed by the new key': first({}, { signers: [a, a] }), 'a planned change without the old signature': first({ from_signature: '' }),
	'an old signature on a lost key': first({ reason: 'key_lost', from_signature: one.from_signature }), 'the signature in capitals': first({}, { after: { signature: one.signature.toUpperCase() } }),
	'a member changed after signing': [{ ...one, last_batch: '413' }], 'a member added after signing': [{ ...one, note: 'x' }], 'a member missing': [lacking], 'a member that is a number': first({ last_batch: 412 }), 'an added member that is no string': first({ note: true }),
	'another type': first({ type: 'witness.key-handover/2' }), 'another witness': first({ witness: 'example.com' }), 'another algorithm': first({ algorithm: 'ed25519ph' }), 'an unknown reason': first({ reason: 'other' }),
	'sequence 2 first': first({ sequence: '2' }), 'sequence 01': first({ sequence: '01' }), 'sequence 0': first({ sequence: '0' }), 'a first one that names one before': first({ previous_handover_sha256: batch(1) }),
	'the second without the first': second().slice(1), 'the second names another one before': second({ previous_handover_sha256: batch(1) }), 'the second from another key': [one, handover(a, c, d, one)],
	'no time': first({ effective_at: 'soon' }), 'a time with an offset': first({ effective_at: '2027-03-01T00:00:00.000+00:00' }), 'a date only': first({ effective_at: '2027-03-01' }), 'a month 13': first({ effective_at: '2027-13-01T00:00:00.000Z' }),
	'a time without milliseconds': first({ effective_at: '2027-03-01T00:00:00Z' }), 'a day that does not exist': first({ effective_at: '2027-02-30T00:00:00.000Z' }),
	'the second is earlier': second({ effective_at: '2027-02-01T00:00:00.000Z' }), 'the second at the same time': second({ effective_at: one.effective_at }),
	'the second names an earlier batch': second({ last_batch: '411', last_batch_sha256: batch(411) }), 'the second names the same batch with another hash': second({ last_batch: '412', last_batch_sha256: batch(413) }),
	'a batch without its hash': first({ last_batch_sha256: '' }), 'no batch with a hash': first({ last_batch: '0' }), 'a batch number with a zero in front': first({ last_batch: '0412' }), 'a negative batch': first({ last_batch: '-1' }),
};
// One vector to a line, each with the words that keep secret scanners off the public keys in it.
const scan = 'gitleaks:allow, public keys only';
const line = (accepts) => ([name, statements]) => JSON.stringify({ name, accept: accepts, scan, statements });
const vectors = [...Object.entries(accept).map(line(true)), ...Object.entries(refuse).map(line(false))];
const top = JSON.stringify({ type: 'witness.key-handover/1 test vectors', witness: 'headlessoracle.com', scan, first: { id: a.id, hex: a.hex }, pledge: b.pledge }).slice(0, -1);
writeFileSync(process.argv[2], `${top},"vectors":[\n${vectors.join(',\n')}\n]}\n`);
console.log(`${vectors.length} vectors`);
