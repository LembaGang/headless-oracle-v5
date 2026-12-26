#!/usr/bin/env node
// Makes the witness's own signing key and stores it as two secrets of the worker. Run by
// .github/workflows/witness-key.yml only; rehearsed by scripts/test-make-witness-key.mjs.
//
// The private half exists in the memory of this process and is handed to wrangler through a
// pipe. It is never an argument, an environment variable, a file or a line of output: what
// wrangler prints is shown only after it was searched for the key.
//
// Refuses unless Cloudflare answers with the list of the worker's secrets and
// WITNESS_LOG_PRIVATE_KEY is not in it. A list that cannot be read is a refusal too.
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCloudflareToken } from './cf-token-guard-core.mjs';

const KEY_ID = 'witness_2026_v1';
const KEY = 'WITNESS_LOG_PRIVATE_KEY';
const ID = 'WITNESS_LOG_KEY_ID';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wranglerBin = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
const logs = mkdtempSync(join(tmpdir(), 'witness-key-'));
// Whatever the caller's environment says: no debug output, no request bodies in wrangler's log.
const childEnv = { ...process.env, WRANGLER_LOG: 'log', WRANGLER_LOG_SANITIZE: 'true', WRANGLER_LOG_PATH: logs, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
for (const v of ['CF_API_TOKEN', 'NODE_OPTIONS', 'NODE_DEBUG', 'WRANGLER_OUTPUT_FILE_PATH', 'WRANGLER_OUTPUT_FILE_DIRECTORY']) delete childEnv[v];
const wrangler = (args, input = '') => spawnSync(process.execPath, [wranglerBin, ...args], { cwd: root, env: childEnv, input, encoding: 'utf8', timeout: 120_000 });

class Refusal extends Error {}
const say = (text) => console.log(text);

function secretNames() {
	const r = wrangler(['secret', 'list', '--format', 'json']);
	let list = null;
	try { list = JSON.parse(r.stdout.slice(r.stdout.indexOf('['))); } catch { /* not a list */ }
	if (r.status !== 0 || !Array.isArray(list) || !list.every((s) => typeof s?.name === 'string')) {
		throw new Refusal(`the worker's secrets could not be listed (wrangler exit ${r.status}), so it is not known whether a key exists:\n${r.stderr}${r.stdout}`);
	}
	return list.map((s) => s.name);
}

try {
	const api = process.env.CLOUDFLARE_API_BASE_URL ?? 'https://api.cloudflare.com/client/v4';
	const check = await checkCloudflareToken({ env: process.env, expectedId: process.env.TOKEN_ID_PIN ?? '', verify: async (token) => {
		const r = await fetch(`${api}/user/tokens/verify`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
		return { httpStatus: r.status, body: await r.json().catch(() => null) };
	} });
	if (!check.ok) throw new Refusal(`[cf-guard] ${check.code}: ${check.message}`);

	const before = secretNames();
	// The worker is live and has other secrets: an empty list means the wrong worker.
	if (!before.includes('ED25519_PRIVATE_KEY')) throw new Refusal('the secrets listed are not those of the live worker (ED25519_PRIVATE_KEY is not among them)');
	if (before.includes(KEY)) throw new Refusal(`${KEY} exists already. A key in use is changed by a handover (OPERATOR_RUNBOOK.md section 12), never replaced`);

	const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
	const seed = Buffer.from(jwk.d, 'base64url');
	const publicKey = Buffer.from(jwk.x, 'base64url').toString('hex');
	const forms = [seed.toString('hex'), seed.toString('hex').toUpperCase(), jwk.d, seed.toString('base64')];
	const shown = (r) => { const out = `${r.stdout}${r.stderr}`; return forms.some((f) => out.includes(f)) ? '(wrangler\'s output is not shown: it holds the key)' : out.trim(); };
	const put = (name, value) => {
		const r = wrangler(['secret', 'put', name], value);
		say(shown(r));
		return r.status === 0;
	};
	// The ID first: alone it does nothing, so a failure in between can simply be run again.
	if (!put(ID, KEY_ID)) throw new Refusal(`${ID} could not be set. No key was stored; run this again`);
	const stored = put(KEY, forms[0]);
	const after = secretNames();
	if (!stored || ![KEY, ID].every((n) => after.includes(n))) {
		throw new Refusal(`storing ${KEY} was not confirmed; Cloudflare ${after.includes(KEY) ? 'lists it, so GET /v1/witness/keys will show its public half after the deploy' : 'does not list it, so run this again'}. Public half of the key that was sent: ${publicKey}`);
	}
	const lines = ['Witness signing key made and stored.', `key id:     ${KEY_ID}`, `public key: ${publicKey}`, `sha256:     ${createHash('sha256').update(Buffer.from(publicKey, 'hex')).digest('hex')}`];
	say(lines.join('\n'));
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${lines[0]}\n\n\`\`\`\n${lines.slice(1).join('\n')}\n\`\`\`\n`);
} catch (err) {
	say(`::error::${err instanceof Refusal ? err.message : `unexpected ${err instanceof Error ? err.name : 'error'}`}`);
	process.exitCode = 1;
} finally {
	rmSync(logs, { recursive: true, force: true });
}
