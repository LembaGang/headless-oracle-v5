#!/usr/bin/env node
// deploy.yml's refusal while the witness could not sign, or could never change its key. Exit 0: go on.
//   node scripts/witness-deploy-check.mjs             wrangler.toml only
//   node scripts/witness-deploy-check.mjs --secrets   also the names of the live worker's secrets (never a value)
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { witnessDeployProblem } from './witness-deploy-check-core.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function secretNames() {
	const wrangler = join(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin', 'wrangler.js');
	const r = spawnSync(process.execPath, [wrangler, 'secret', 'list', '--format', 'json'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
	try { return JSON.parse(r.stdout.slice(r.stdout.indexOf('['))).map((s) => s.name); } catch { return []; }
}

const problem = witnessDeployProblem(readFileSync(join(root, 'wrangler.toml'), 'utf8'), process.argv.includes('--secrets') ? secretNames() : null);
if (problem) {
	console.log(`::error::Not deployed: ${problem}`);
	process.exitCode = 1;
} else {
	console.log('The witness\'s key and the pledge for the next one are in place.');
}
