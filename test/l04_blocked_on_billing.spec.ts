// L-04 (R455): a stale producer that GitHub stopped for billing is named on
// /record as blocked_on_billing, a non-failing state, and the founder is still
// mailed. Any other failure is unchanged. No live network: every outbound call
// goes through the fetch seam, served from the recorded fixtures in
// test/fixtures/github-billing (see its README). L-04b (21 Dec 2026): the hold
// is read from the Actions jobs API (a job GitHub never started), not from
// check-run annotations, which a fine-grained token cannot read.

import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach } from 'vitest';
import worker, { clearWitnessSchemaCache, ensureWitnessSchema, ensureHoRecordSchema, clearHoRecordSchemaCache } from '../src';
import * as src from '../src';
import RUNS from './fixtures/github-billing/ho-mailwatch_runs_newest.json';
import JOBS from './fixtures/github-billing/ho-mailwatch_jobs.json';
import ADW_BLOCKED from './fixtures/github-billing/adw-platform_jobs_2026-12-16.json';
import ADW_RAN from './fixtures/github-billing/adw-platform_jobs_ran_and_failed.json';
import { recordProblems } from '../scripts/record-check.mjs';

const M1_KID = 'JgXFlLtC88UAIK811_ptXkq5Lb_k6E1rCe0Auahg7G4';
const NOW = new Date('2026-11-03T10:07:00Z');
const TOKEN = 'github_pat_test_watchdog_0000';
const GH = 'https://api.github.com/repos/';
const POLLER_SUCCESS_URL = `${GH}LembaGang/ho-mailwatch/actions/workflows/poll.yml/runs?status=success&per_page=1`;
const POLLER_NEWEST_URL = `${GH}LembaGang/ho-mailwatch/actions/workflows/poll.yml/runs?per_page=1`;
// The watchdog's cross-check of a stale status=success answer (28 Dec 2026).
const POLLER_RECENT_URL = `${GH}LembaGang/ho-mailwatch/actions/workflows/poll.yml/runs?per_page=20`;
const POLLER_JOBS_URL = `${GH}LembaGang/ho-mailwatch/actions/runs/49717018600/jobs?per_page=30`;
const SENTENCE = (repo: string, wf: string) => `Blocked on billing: GitHub Actions did not start the newest run of ${repo} ${wf} (no runner was assigned and no step ran, which is how GitHub stops jobs when the account's billing needs attention: a failed payment or a spending limit), so this check is paused, not failed, until billing is fixed.`;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type Mod = {
	runWatchdog: (e: unknown, o?: { now?: Date; fetch?: Fetch }) => Promise<Record<string, unknown>>;
	isNeverStartedJob: (j: unknown) => boolean;
};
const mod = src as unknown as Mod;

async function call(path: string, init: RequestInit = {}): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`http://example.com${path}`, init), env as never, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}
const envWith = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...(env as unknown as Record<string, unknown>), GITHUB_DISPATCH_TOKEN: TOKEN, ...extra });
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });

function successRun(ageHours: number): Response {
	const at = new Date(NOW.getTime() - ageHours * 3_600_000).toISOString().replace('.000Z', 'Z');
	return json({ total_count: 1, workflow_runs: [{ id: 1, status: 'completed', conclusion: 'success', created_at: at, updated_at: at }] });
}

type Answers = { newest?: () => Response; jobs?: () => Response; pollerAge?: number };
// The radar is published, Resend answers 200, and GitHub answers from the
// recorded fixtures: the poller's newest success is `pollerAge` hours old
// (4.5 by default, stale), and its newest run is the blocked one.
function stub(a: Answers = {}, calls: string[] = [], mails: RequestInit[] = []): Fetch {
	return async (input, init) => {
		calls.push(input);
		if (input.includes('raw.githubusercontent.com/LembaGang/ho-radar')) return new Response('{}', { status: 200 });
		if (input === POLLER_SUCCESS_URL) return successRun(a.pollerAge ?? 4.5);
		if (input === POLLER_NEWEST_URL) return (a.newest ?? (() => json(RUNS)))();
		if (input === POLLER_RECENT_URL) return (a.newest ?? (() => json(RUNS)))();
		if (input === POLLER_JOBS_URL) return (a.jobs ?? (() => json(JOBS)))();
		if (input === 'https://api.resend.com/emails') { mails.push(init ?? {}); return json({ id: 'x' }); }
		return new Response('not routed', { status: 404 });
	};
}

async function seedCheckpoint(kid: string, ageHours: number): Promise<void> {
	const at = new Date(NOW.getTime() - ageHours * 3_600_000).toISOString();
	await env.WITNESS_DB!.prepare(`INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
		VALUES (?, ?, 1, 'h', '{}', 'sha256:x', 'x', ?, 'false', '{}', ?)`).bind(kid, `ho-m1-${ageHours}`, at, at).run();
	// The batch job has taken it (witness spec v0.7), so only its age is on test here.
	await env.WITNESS_DB!.prepare(`INSERT OR IGNORE INTO witness_anchor_leaves (checkpoint_sha256, batch, leaf_index) VALUES ('sha256:x', 1, 0)`).run();
}

type Step = { date: string; step: string; message: string; at: string; state?: string; detail?: string };
async function index(): Promise<{ failed_steps: Step[]; blocked_steps: Step[]; newest: { date: string } }> {
	return await (await call('/record', { headers: { Accept: 'application/json' } })).json() as never;
}

describe('L-04 (R455): blocked on billing', () => {
	beforeEach(async () => {
		clearWitnessSchemaCache();
		await ensureWitnessSchema(env as never);
		await env.WITNESS_DB!.prepare('DELETE FROM witness_checkpoints').run();
		clearHoRecordSchemaCache();
		await ensureHoRecordSchema(env as never);
		await env.HALT_ARCHIVE!.prepare('DELETE FROM ho_record_proofs').run();
		await env.HALT_ARCHIVE!.prepare('DELETE FROM ho_records').run();
		await env.HALT_ARCHIVE!.prepare('INSERT INTO ho_records (date, sequence, record_json, record_sha256, entry_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)')
			.bind('2026-11-02', 1, '{"late":false}', 'sha256:' + '0'.repeat(64), 'sha256:' + '1'.repeat(64), NOW.toISOString()).run();
		for (const k of ['watchdog_health', 'watchdog_radar_seen:2026-11-02', 'watchdog_radar_seen:2026-11-01']) await env.ORACLE_TELEMETRY.delete(k);
		await seedCheckpoint(M1_KID, 1);
	});

	it('a job GitHub never started is recognised from its recorded shape; a job that ran is not', () => {
		// Recorded 16 Dec 2026: runner_id 0, runner_name '', no steps, 3 seconds.
		expect(mod.isNeverStartedJob(ADW_BLOCKED.jobs[0])).toBe(true);
		expect(mod.isNeverStartedJob(JOBS.jobs[0])).toBe(true);
		// Its dependent job was skipped, not failed.
		expect(mod.isNeverStartedJob(ADW_BLOCKED.jobs[1])).toBe(false);
		// Recorded 18 Dec 2026: jobs that got a runner, ran steps and failed.
		for (const j of ADW_RAN.jobs) expect(mod.isNeverStartedJob(j)).toBe(false);
		const blocked = ADW_BLOCKED.jobs[0];
		expect(mod.isNeverStartedJob({ ...blocked, steps: [{ number: 1, status: 'completed', conclusion: 'failure' }] })).toBe(false);
		expect(mod.isNeverStartedJob({ ...blocked, runner_id: 7 })).toBe(false);
		expect(mod.isNeverStartedJob({ ...blocked, runner_name: 'GitHub Actions 7' })).toBe(false);
		expect(mod.isNeverStartedJob({ ...blocked, conclusion: 'cancelled' })).toBe(false);
		expect(mod.isNeverStartedJob({ ...blocked, completed_at: '2026-12-16T18:24:00Z' })).toBe(false);
		expect(mod.isNeverStartedJob({ ...blocked, started_at: null })).toBe(false);
		expect(mod.isNeverStartedJob({ ...blocked, steps: undefined })).toBe(false);
		expect(mod.isNeverStartedJob(undefined)).toBe(false);
	});

	it('a stale producer whose newest run GitHub never started is blocked_on_billing, not a failed step', async () => {
		const calls: string[] = [];
		await mod.runWatchdog(envWith(), { now: NOW, fetch: stub({}, calls) });
		const idx = await index();
		expect(idx.failed_steps).toEqual([]);
		expect(idx.blocked_steps).toHaveLength(1);
		const b = idx.blocked_steps[0];
		expect(b).toMatchObject({ date: '2026-11-02', step: 'watchdog_mailpoller', state: 'blocked_on_billing' });
		expect(b.message).toBe(SENTENCE('LembaGang/ho-mailwatch', 'poll.yml'));
		expect(b.detail).toContain('4.5h ago; limit 3h');
		// No check-runs call: the token's Actions permission covers all of it.
		expect(calls.filter((u) => u.startsWith(GH))).toEqual([POLLER_SUCCESS_URL, POLLER_RECENT_URL, POLLER_NEWEST_URL, POLLER_JOBS_URL]);
		// Non-failing: the health check's rule passes on it.
		expect(recordProblems({ ...idx, newest: { date: '2026-11-02' } }, NOW)).toEqual([]);
		// The other surfaces say the same.
		const md = await (await call('/record.md')).text();
		expect(md).toContain('- Failed steps: none');
		expect(md).toContain(`- Blocked on billing (watchdog_mailpoller): ${b.message}`);
		const proofs = await (await call('/record/2026-11-02/proofs')).json() as { failed_steps: Step[]; blocked_steps: Step[] };
		expect(proofs.failed_steps).toEqual([]);
		expect(proofs.blocked_steps.map((s) => s.step)).toEqual(['watchdog_mailpoller']);
	});

	it('any other failure keeps the old verdict: a failed step with the same message as before', async () => {
		const cases: Array<{ why: string; a: Answers }> = [
			{ why: 'the jobs ran and failed (recorded 18 Dec)', a: { jobs: () => json(ADW_RAN) } },
			{ why: 'one job never started, another ran and failed', a: { jobs: () => json({ total_count: 2, jobs: [JOBS.jobs[0], ADW_RAN.jobs[0]] }) } },
			{ why: 'not started, but it failed after waiting over a minute', a: { jobs: () => json({ total_count: 1, jobs: [{ ...JOBS.jobs[0], completed_at: '2026-12-16T04:19:00Z' }] }) } },
			{ why: 'a job was cancelled, not failed', a: { jobs: () => json({ total_count: 1, jobs: [{ ...JOBS.jobs[0], conclusion: 'cancelled' }] }) } },
			{ why: 'more jobs than this page holds', a: { jobs: () => json({ total_count: 31, jobs: [JOBS.jobs[0]] }) } },
			{ why: 'run failed at startup (workflow file), not billing', a: { newest: () => json({ total_count: 1, workflow_runs: [{ ...RUNS.workflow_runs[0], conclusion: 'startup_failure' }] }) } },
			{ why: 'jobs not readable', a: { jobs: () => json({}, 500) } },
			{ why: 'jobs answer throws', a: { jobs: () => { throw new Error('github unreachable'); } } },
			{ why: 'newest run succeeded', a: { newest: () => successRun(4.5) } },
			{ why: 'newest run still running', a: { newest: () => json({ total_count: 1, workflow_runs: [{ ...RUNS.workflow_runs[0], status: 'in_progress', conclusion: null }] }) } },
			{ why: 'no run at all', a: { newest: () => json({ total_count: 0, workflow_runs: [] }) } },
			{ why: 'every job was skipped', a: { jobs: () => json({ total_count: 1, jobs: [{ ...JOBS.jobs[0], conclusion: 'skipped' }] }) } },
		];
		for (const c of cases) {
			await env.HALT_ARCHIVE!.prepare('DELETE FROM ho_record_proofs').run();
			await mod.runWatchdog(envWith(), { now: NOW, fetch: stub(c.a) });
			const idx = await index();
			expect(idx.blocked_steps, c.why).toEqual([]);
			expect(idx.failed_steps.map((s) => s.step), c.why).toEqual(['watchdog_mailpoller']);
			expect(idx.failed_steps[0].message, c.why).toBe("the mail poller's newest successful run (LembaGang/ho-mailwatch poll.yml) finished 2026-11-03T05:37:00Z, 4.5h ago; limit 3h (see /v5/metrics/public watchdog)");
			expect(Object.keys(idx.failed_steps[0]).sort(), c.why).toEqual(['at', 'date', 'message', 'step']);
		}
	});

	it('a stale M-1 snapshot job stopped for billing reads its own repository', async () => {
		await env.WITNESS_DB!.prepare('DELETE FROM witness_checkpoints').run();
		await seedCheckpoint(M1_KID, 6);
		const m1 = `${GH}LembaGang/m1-xagent-card/`;
		const calls: string[] = [];
		const base = stub({ pollerAge: 0.5 }, calls);
		const f: Fetch = async (input, init) => {
			if (input === `${m1}actions/workflows/snapshot.yml/runs?per_page=1`) { calls.push(input); return json({ total_count: 1, workflow_runs: [{ id: 49717843710, status: 'completed', conclusion: 'failure' }] }); }
			if (input === `${m1}actions/runs/49717843710/jobs?per_page=30`) { calls.push(input); return json(ADW_BLOCKED); }
			return base(input, init);
		};
		await mod.runWatchdog(envWith(), { now: NOW, fetch: f });
		const idx = await index();
		expect(idx.failed_steps).toEqual([]);
		expect(idx.blocked_steps.map((s) => [s.step, s.state])).toEqual([['watchdog_m1', 'blocked_on_billing']]);
		expect(idx.blocked_steps[0].message).toContain('LembaGang/m1-xagent-card snapshot.yml');
		expect(idx.blocked_steps[0].detail).toContain('6h ago; limit 5h');
	});

	it('without the token nothing is read and the step stays failed', async () => {
		const calls: string[] = [];
		await mod.runWatchdog(env, { now: NOW, fetch: stub({}, calls) });
		expect(calls.some((u) => u.startsWith(GH))).toBe(false);
		const idx = await index();
		expect(idx.blocked_steps).toEqual([]);
		expect(idx.failed_steps.map((s) => s.step)).toEqual(['watchdog_mailpoller']);
	});

	it('the founder is still mailed: once when the step turns blocked, with the cause; not again while it stays blocked', async () => {
		const e = envWith({ RESEND_API_KEY: 're_test_watchdog_0000' });
		const mails: RequestInit[] = [];
		// First the step fails for another reason: the old mail.
		await mod.runWatchdog(e, { now: NOW, fetch: stub({ jobs: () => json(ADW_RAN) }, [], mails) });
		expect(mails).toHaveLength(1);
		expect(JSON.parse(String(mails[0].body)).subject).toBe('Headless Oracle watchdog: watchdog_mailpoller failed');
		// Then GitHub's billing hold is found: mailed again, naming it.
		await mod.runWatchdog(e, { now: NOW, fetch: stub({}, [], mails) });
		expect(mails).toHaveLength(2);
		const body = JSON.parse(String(mails[1].body)) as { subject: string; to: string[]; text: string };
		expect(body.subject).toBe('Headless Oracle watchdog: watchdog_mailpoller blocked on billing');
		expect(body.to).toEqual(['mike@headlessoracle.com']);
		expect(body.text).toContain('Blocked on billing: GitHub Actions did not start the newest run of LembaGang/ho-mailwatch poll.yml');
		expect(body.text).toContain('4.5h ago; limit 3h');
		expect(body.text).toContain('Billing & plans');
		// Still blocked: no new mail.
		await mod.runWatchdog(e, { now: NOW, fetch: stub({}, [], mails) });
		expect(mails).toHaveLength(2);
		// Billing fixed but the producer not yet fresh: back to failed, no new mail.
		await mod.runWatchdog(e, { now: NOW, fetch: stub({ newest: () => successRun(4.5) }, [], mails) });
		expect(mails).toHaveLength(2);
		expect((await index()).failed_steps.map((s) => s.step)).toEqual(['watchdog_mailpoller']);
		// Fresh: cleared everywhere.
		await mod.runWatchdog(e, { now: NOW, fetch: stub({ pollerAge: 0.5 }, [], mails) });
		const idx = await index();
		expect(idx.failed_steps).toEqual([]);
		expect(idx.blocked_steps).toEqual([]);
	});

	it('a blocked step first seen as blocked mails once', async () => {
		const e = envWith({ RESEND_API_KEY: 're_test_watchdog_0000' });
		const mails: RequestInit[] = [];
		await mod.runWatchdog(e, { now: NOW, fetch: stub({}, [], mails) });
		await mod.runWatchdog(e, { now: NOW, fetch: stub({}, [], mails) });
		expect(mails).toHaveLength(1);
		expect(JSON.parse(String(mails[0].body)).subject).toBe('Headless Oracle watchdog: watchdog_mailpoller blocked on billing');
	});

	it('with nothing stale, /record carries an empty blocked_steps beside the same failed_steps', async () => {
		await mod.runWatchdog(envWith(), { now: NOW, fetch: stub({ pollerAge: 0.5 }) });
		const idx = await index();
		expect(idx.failed_steps).toEqual([]);
		expect(idx.blocked_steps).toEqual([]);
		const md = await (await call('/record.md')).text();
		expect(md).not.toContain('Blocked on billing');
	});

	it('the metrics rule names the state', async () => {
		const m = await (await call('/v5/metrics/public')).json() as { watchdog: { rule: string } };
		expect(m.watchdog.rule).toContain('blocked_steps on /record as blocked_on_billing, not as a failed step');
	});
});
