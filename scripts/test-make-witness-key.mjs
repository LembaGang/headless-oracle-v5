#!/usr/bin/env node
// Rehearses scripts/make-witness-key.mjs with the repository's own wrangler against a
// stand-in for Cloudflare's API on this machine. witness-key.yml runs it before the real
// thing, without credentials. Usage: node scripts/test-make-witness-key.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = join(dirname(fileURLToPath(import.meta.url)), 'make-witness-key.mjs');
const pin = randomBytes(16).toString('hex');
const token = randomBytes(20).toString('hex');
let secrets, calls, fault, sent;

const server = createServer((req, res) => {
	let body = '';
	req.on('data', (c) => { body += c; }).on('end', () => {
		calls.push(`${req.method} ${req.url}`);
		const send = (status, result, errors = []) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ success: status < 400, result, errors, messages: [] })); };
		if (req.headers.authorization !== `Bearer ${token}`) return send(403, null, [{ code: 10000, message: 'Authentication error' }]);
		if (req.url.endsWith('/user/tokens/verify')) return send(200, { id: pin, status: 'active' });
		if (!/\/workers\/scripts\/headless-oracle-v5\/secrets(\?|$)/.test(req.url)) return send(404, null, [{ code: 7003, message: 'no such route in the rehearsal' }]);
		if (req.method === 'GET') return fault === 'list' ? send(403, null, [{ code: 10000, message: 'Authentication error' }]) : fault === 'no worker' ? send(404, null, [{ code: 10007, message: 'This Worker does not exist on your account.' }]) : send(200, [...secrets.keys()].map((name) => ({ name, type: 'secret_text' })));
		const { name, text } = JSON.parse(body);
		if (name === 'WITNESS_LOG_PRIVATE_KEY') sent = text;
		if (fault === `put ${name}`) return send(400, null, [{ code: 10021, message: `refused: ${body}` }]);
		secrets.set(name, text);
		send(200, { name, type: 'secret_text' });
	});
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

async function run({ have = ['ED25519_PRIVATE_KEY'], breaks = null, env = {} } = {}) {
	secrets = new Map(have.map((n) => [n, 'kept']));
	calls = [];
	fault = breaks;
	const dir = mkdtempSync(join(tmpdir(), 'witness-rehearsal-'));
	for (const f of ['summary', 'output', 'env']) writeFileSync(join(dir, f), '');
	const child = spawn(process.execPath, [script], { env: {
		PATH: process.env.PATH, HOME: dir, TMPDIR: dir, TOKEN_ID_PIN: pin, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
		CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${server.address().port}/client/v4`,
		GITHUB_STEP_SUMMARY: join(dir, 'summary'), GITHUB_OUTPUT: join(dir, 'output'), GITHUB_ENV: join(dir, 'env'), ...env,
	} });
	let out = '';
	for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { out += c; });
	const exit = await new Promise((r) => child.on('close', r));
	const files = readdirSync(dir, { recursive: true }).map((f) => join(dir, f)).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, 'latin1'));
	const summary = readFileSync(join(dir, 'summary'), 'utf8');
	rmSync(dir, { recursive: true, force: true });
	const puts = calls.filter((c) => !c.startsWith('GET'));
	return { exit, out, files, summary, puts, key: secrets.get('WITNESS_LOG_PRIVATE_KEY') };
}
const publicOf = (seed) => Buffer.from(createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' })).export({ format: 'jwk' }).x, 'base64url').toString('hex');
function absent(seed, r) {
	const raw = Buffer.from(seed, 'hex');
	for (const text of [r.out, ...r.files]) for (const f of [seed, seed.toUpperCase(), raw.toString('base64').replace(/=+$/, ''), raw.toString('base64url'), raw.toString('latin1')]) assert(!text.includes(f), 'the private half was found outside the request to Cloudflare');
}

const cases = {
	'a first run stores both and prints only the public half, whatever debug settings are on': async () => {
		const loud = { WRANGLER_LOG: 'debug', WRANGLER_LOG_SANITIZE: 'false', ACTIONS_STEP_DEBUG: 'true', RUNNER_DEBUG: '1', NODE_DEBUG: 'http,net', DEBUG: '*' };
		const seen = new Set();
		for (const env of [{}, loud]) {
			const r = await run({ env });
			assert.equal(r.exit, 0, r.out);
			assert.match(r.key, /^[0-9a-f]{64}$/);
			assert.equal(secrets.get('WITNESS_LOG_KEY_ID'), 'witness_2026_v1');
			assert.equal(secrets.get('ED25519_PRIVATE_KEY'), 'kept');
			for (const t of [r.out, r.summary]) { assert(t.includes(publicOf(r.key))); assert(t.includes('witness_2026_v1')); }
			absent(r.key, r);
			assert(!r.out.includes(token));
			seen.add(r.key);
		}
		assert.equal(seen.size, 2);
	},
	'an existing key is never replaced': async () => {
		const r = await run({ have: ['ED25519_PRIVATE_KEY', 'WITNESS_LOG_PRIVATE_KEY'] });
		assert.equal(r.exit, 1);
		assert.match(r.out, /exists already/);
		assert.deepEqual([r.puts, r.key], [[], 'kept']);
	},
	'nothing is sent when the list cannot be read, is of another worker, or the token is not the pinned one': async () => {
		for (const [o, why] of [[{ breaks: 'list' }, /could not be listed/], [{ breaks: 'no worker' }, /could not be listed/], [{ have: [] }, /not those of the live worker/], [{ env: { TOKEN_ID_PIN: '1'.repeat(32) } }, /TOKEN_ID_MISMATCH/], [{ env: { TOKEN_ID_PIN: '' } }, /EXPECTED_ID_MISSING/]]) {
			const r = await run(o);
			assert.equal(r.exit, 1);
			assert.match(r.out, why);
			assert.deepEqual(r.puts, []);
		}
	},
	'a failure on the way is safe to repeat, and an answer that quotes the key is not shown': async () => {
		let r = await run({ breaks: 'put WITNESS_LOG_KEY_ID' });
		assert.deepEqual([r.exit, r.key, r.puts.length], [1, undefined, 1]);
		r = await run({ breaks: 'put WITNESS_LOG_PRIVATE_KEY' });
		assert.deepEqual([r.exit, r.key], [1, undefined]);
		assert.match(r.out, /not shown: it holds the key/);
		assert.match(r.out, /run this again/);
		absent(sent, r);
		r = await run({ have: ['ED25519_PRIVATE_KEY', 'WITNESS_LOG_KEY_ID'] });
		assert.equal(r.exit, 0, r.out);
		absent(r.key, r);
	},
};
for (const [name, test] of Object.entries(cases)) { await test(); console.log(`ok: ${name}`); }
server.close();
