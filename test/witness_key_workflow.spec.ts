import { describe, it, expect } from 'vitest';
import file from '../.github/workflows/witness-key.yml?raw';
import deploy from '../.github/workflows/deploy.yml?raw';

// witness-key.yml makes the key that signs every witness log's receipts, once. Nothing else
// runs it before that day, so what must be true of it is read from its text here. What the
// script does with the key is rehearsed by scripts/test-make-witness-key.mjs.

const lines = file.split(/\r?\n/).filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
// The lines under `key:` at this depth, without their first `depth + 2` spaces.
function block(from: string[], key: string, depth = 0): string[] {
	const pad = ' '.repeat(depth);
	const at = from.indexOf(`${pad}${key}:`);
	expect(at, `${key}: is there`).toBeGreaterThanOrEqual(0);
	expect(from.indexOf(`${pad}${key}:`, at + 1), `${key}: is there once`).toBe(-1);
	const rest = from.slice(at + 1);
	const end = rest.findIndex((l) => !l.startsWith(`${pad}  `));
	return (end < 0 ? rest : rest.slice(0, end)).map((l) => l.slice(depth + 2));
}
const keys = (b: string[]) => b.filter((l) => /^\S/.test(l)).map((l) => l.replace(/:.*$/, ''));
interface Step { name?: string; uses?: string; run?: string; keys: string[]; text: string }
function steps(job: string[]): Step[] {
	const all: string[][] = [];
	for (const l of block(job, 'steps')) l.startsWith('- ') ? all.push([l.slice(2)]) : all[all.length - 1].push(l.slice(2));
	return all.map((s) => {
		const one = (k: string) => s.find((l) => l.startsWith(`${k}: `))?.slice(k.length + 2);
		const script = one('run');
		return { name: one('name'), uses: one('uses'), run: script === '|' ? block(s.map((l) => (l === 'run: |' ? 'run:' : l)), 'run').join('\n') : script, keys: keys(s), text: s.join('\n') };
	});
}
const jobs = block(lines, 'jobs');
const [rehearse, makeKey] = ['rehearse', 'make-key'].map((j) => block(jobs, j));
const refusal = (test: string) => new RegExp(`^if ${test.replace(/[$[\]|()]/g, '\\$&')}; then\\n  echo "::error::[^\\n]+"\\n  exit 1\\nfi`, 'm');

describe('witness-key.yml, which makes the witness signing key', () => {
	it('is started by hand only, with the word typed in, and one run at a time beside a deploy', () => {
		expect(keys(lines)).toEqual(['name', 'on', 'permissions', 'concurrency', 'jobs']);
		expect(block(lines, 'on')).toEqual([
			'workflow_dispatch:', '  inputs:', '    confirm:',
			"      description: 'Type witness-key to make the key and store it in production'", '      required: true', '      type: string',
		]);
		expect(block(lines, 'permissions')).toEqual(['contents: read']);
		expect(block(lines, 'concurrency')).toEqual(['group: production-deploy-headless-oracle-v5', 'cancel-in-progress: false']);
		expect(deploy).toContain('  group: production-deploy-headless-oracle-v5\n  cancel-in-progress: false');
	});

	it('refuses first of all without the word or off main, and nothing makes the other job run then', () => {
		expect(keys(jobs)).toEqual(['rehearse', 'make-key']);
		const [first] = steps(rehearse);
		expect(first.text).toContain('env:\n  CONFIRM: ${{ inputs.confirm }}\n  REF: ${{ github.ref }}\n');
		expect(first.run).toMatch(refusal('[ "$CONFIRM" != "witness-key" ]'));
		expect(first.run).toMatch(refusal('[ "$REF" != "refs/heads/main" ]'));
		// A job runs only after the one it needs has passed, unless a condition says otherwise.
		expect(makeKey[0]).toBe('needs: rehearse');
		expect(file).not.toMatch(/^\s*(- )?(if|continue-on-error):/m);
	});

	it('refuses without a credential, and compares secrets without showing them', () => {
		const [first] = steps(makeKey);
		expect(first.run).toMatch(refusal('[ "$HAS_TOKEN" != "true" ] || [ "$HAS_ACCOUNT" != "true" ] || [ -z "$TOKEN_ID_PIN" ]'));
		expect(first.text).toContain("HAS_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN != '' }}\n  HAS_ACCOUNT: ${{ secrets.CLOUDFLARE_ACCOUNT_ID != '' }}\n");
	});

	it('on the machine that makes the key nothing runs but the locked install, without scripts, and the one script', () => {
		expect(keys(makeKey)).toEqual(['needs', 'runs-on', 'name', 'timeout-minutes', 'steps']);
		expect(makeKey).toContain('runs-on: ubuntu-latest');
		const all = steps(makeKey);
		expect(all.map((s) => s.uses?.replace(/@.*/, '') ?? (s === all[0] ? 'refuse' : s.run))).toEqual([
			'refuse', 'actions/checkout', 'actions/setup-node', 'npm ci --ignore-scripts', 'node scripts/make-witness-key.mjs',
		]);
		// The refusal is a test and a message, no program of its own.
		expect(all[0].run!.split('\n')).toHaveLength(4);
		for (const s of all.slice(3)) expect(s.keys.filter((k) => k !== 'env')).toEqual(['name', 'run']);
		// No cache of packages, which another workflow could have written.
		expect(all[2].text).toMatch(/^uses: \S+ # v[\d.]+\nwith:\n {2}node-version-file: '\.nvmrc'$/);
	});

	it('installs without the packages\' scripts in both jobs', () => {
		const run = [...steps(rehearse), ...steps(makeKey)].map((s) => s.run ?? '');
		expect(run.filter((r) => /\bnp[mx]\b|yarn|pnpm/.test(r))).toEqual(['npm ci --ignore-scripts', 'npm ci --ignore-scripts']);
		expect(steps(rehearse).map((s) => s.run).at(-1)).toBe('node scripts/test-make-witness-key.mjs');
	});

	it('takes every action by its commit, and leaves no GitHub credential behind', () => {
		const used = [...steps(rehearse), ...steps(makeKey)].filter((s) => s.uses);
		expect(used).toHaveLength(4);
		for (const s of used) expect(s.uses).toMatch(/^actions\/(checkout|setup-node)@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
		expect(lines.filter((l) => /uses:/.test(l))).toHaveLength(4);
		for (const s of used.filter((u) => u.uses!.startsWith('actions/checkout@'))) expect(s.text).toContain('with:\n  persist-credentials: false');
	});

	it('gives the secrets to the one script that needs them, through its environment, and prints none', () => {
		const last = steps(makeKey).at(-1)!;
		expect(last.text).toContain('env:\n  CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}\n  CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}\n  TOKEN_ID_PIN: ${{ vars.CLOUDFLARE_DEPLOY_TOKEN_ID }}\n');
		// These and the two comparisons in the refusal: nowhere else, the rehearsal included.
		expect(lines.filter((l) => /\$\{\{.*secrets/.test(l))).toHaveLength(4);
		expect(lines.join('\n')).not.toMatch(/github\.token|GITHUB_TOKEN|toJSON|WITNESS_LOG_/);
		for (const { run = '' } of [...steps(rehearse), ...steps(makeKey)]) {
			// GitHub puts nothing into a script's text, and no script shows its commands or its environment.
			expect(run).not.toMatch(/\$\{\{|set -\w*x|printenv|\benv\b|GITHUB_(ENV|OUTPUT)/);
			// The one value that a message names is the branch.
			for (const l of run.split('\n').filter((x) => /echo|printf|cat/.test(x))) expect(l.match(/\$\{?\w+/g) ?? []).toEqual(l.includes('this runs on main only') ? ['$REF'] : []);
		}
	});
});
