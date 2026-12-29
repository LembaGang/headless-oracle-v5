// B-438 T2: the watchdog turns /record red when the M-1 snapshot job stops
// reaching our witness or ho-radar skips a day, with nobody watching. No live
// network: every outbound call goes through the fetch seam.

import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import worker, { clearWitnessSchemaCache, ensureWitnessSchema, ensureHoRecordSchema, clearHoRecordSchemaCache } from '../src';

const M1_KID = 'JgXFlLtC88UAIK811_ptXkq5Lb_k6E1rCe0Auahg7G4';
const NOW = new Date('2026-11-03T10:07:00Z');
const RADAR_URL = 'https://raw.githubusercontent.com/LembaGang/ho-radar/main/data/2026-11-02/summary.json';
// B-470 T5: the newest successful run of the mail poller, read with the dispatch token's Actions permission.
const POLLER_URL = 'https://api.github.com/repos/LembaGang/ho-mailwatch/actions/workflows/poll.yml/runs?status=success&per_page=1';
const TOKEN = 'github_pat_test_watchdog_0000';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type Mod = {
	runWatchdog?: (e: unknown, o?: { now?: Date; fetch?: Fetch }) => Promise<Record<string, unknown>>;
	watchdogRadarDate?: (now: Date) => string;
};

async function call(path: string, init: RequestInit = {}): Promise<Response> {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`http://example.com${path}`, init), env as never, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

// The watchdog runs with the dispatch token set, as it does live.
const envWithToken = (): Record<string, unknown> => ({ ...(env as unknown as Record<string, unknown>), GITHUB_DISPATCH_TOKEN: TOKEN });

async function watchdog(opts: { now?: Date; fetch?: Fetch } = {}, e: unknown = envWithToken()): Promise<Record<string, unknown>> {
	const mod = await import('../src') as unknown as Mod;
	expect(typeof mod.runWatchdog, 'runWatchdog is exported').toBe('function');
	return mod.runWatchdog!(e, { now: NOW, ...opts });
}

// GitHub's answer for the newest successful poll run, finished `ageHours` before NOW.
function pollerRuns(ageHours: number): Response {
	const at = new Date(NOW.getTime() - ageHours * 3_600_000).toISOString().replace('.000Z', 'Z');
	return new Response(JSON.stringify({ total_count: 1, workflow_runs: [{ id: 1, status: 'completed', conclusion: 'success', created_at: at, updated_at: at }] }), { status: 200 });
}

// A stub for the outside world: the radar answers `radarStatus`, GitHub answers `poller`
// (a fresh run by default), Resend answers 200. `inits` records each GitHub request's init.
function stub(radarStatus: number | 'throw', calls: string[] = [], poller: () => Response | Promise<Response> = () => pollerRuns(0.25), inits: RequestInit[] = []): Fetch {
	return async (input, init) => {
		calls.push(input);
		if (input.includes('ho-radar')) {
			if (radarStatus === 'throw') throw new Error('network down');
			return new Response(radarStatus === 200 ? '{}' : 'Not Found', { status: radarStatus });
		}
		if (input.startsWith('https://api.github.com/')) {
			inits.push(init ?? {});
			return poller();
		}
		return new Response('{"id":"x"}', { status: 200 });
	};
}

async function seedCheckpoint(kid: string, ageHours: number): Promise<void> {
	const at = new Date(NOW.getTime() - ageHours * 3_600_000).toISOString();
	await env.WITNESS_DB!.prepare(`INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
		VALUES (?, ?, 1, 'h', '{}', 'sha256:x', 'x', ?, 'false', '{}', ?)`).bind(kid, `ho-m1-${ageHours}`, at, at).run();
	// The batch job has taken it (witness spec v0.7), so only its age is on test here.
	await env.WITNESS_DB!.prepare(`INSERT OR IGNORE INTO witness_anchor_leaves (checkpoint_sha256, batch, leaf_index) VALUES ('sha256:x', 1, 0)`).run();
}

async function failedSteps(): Promise<Array<{ step: string; message: string }>> {
	const idx = await (await call('/record', { headers: { Accept: 'application/json' } })).json() as { failed_steps: Array<{ step: string; message: string }> };
	return idx.failed_steps;
}

describe('B-438 T2: the watchdog', () => {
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
	});

	it('a fresh M-1 checkpoint and a published radar summary name no failed step, and metrics show both', async () => {
		await seedCheckpoint(M1_KID, 1);
		const calls: string[] = [];
		await watchdog({ fetch: stub(200, calls) });
		expect(await failedSteps()).toEqual([]);
		expect(calls).toEqual([RADAR_URL, POLLER_URL]);
		const m = await (await call('/v5/metrics/public')).json() as { watchdog: Record<string, unknown> };
		expect(m.watchdog).toMatchObject({
			mailpoller_last_success_age_hours: 0.25,
			mailpoller_last_success_at: '2026-11-03T09:52:00Z',
			m1_newest_checkpoint_age_hours: 1,
			m1_newest_checkpoint_at: '2026-11-03T09:07:00.000Z',
			radar_date: '2026-11-02',
			radar_yesterday_summary: true,
			computed_at: NOW.toISOString(),
		});
		expect(String(m.watchdog.rule)).toContain(M1_KID);
	});

	it('an M-1 checkpoint older than 5 hours names watchdog_m1; a fresh one clears it', async () => {
		await seedCheckpoint(M1_KID, 6);
		await watchdog({ fetch: stub(200) });
		const steps = await failedSteps();
		expect(steps.map((s) => s.step)).toEqual(['watchdog_m1']);
		expect(steps[0].message).toContain('6h ago; limit 5h');
		await seedCheckpoint(M1_KID, 0.5);
		await watchdog({ fetch: stub(200) });
		expect(await failedSteps()).toEqual([]);
	});

	it('exactly 5 hours is still fresh; just over is not', async () => {
		await seedCheckpoint(M1_KID, 5);
		await watchdog({ fetch: stub(200) });
		expect(await failedSteps()).toEqual([]);
		await env.WITNESS_DB!.prepare('DELETE FROM witness_checkpoints').run();
		await seedCheckpoint(M1_KID, 5.02);
		await watchdog({ fetch: stub(200) });
		expect((await failedSteps()).map((s) => s.step)).toEqual(['watchdog_m1']);
	});

	it('no checkpoint at all for the M-1 kid names watchdog_m1, even when another kid is fresh', async () => {
		await seedCheckpoint('pxKjFbY1MyoRwG3ikOUfi0WJ0qKg83_GYUnaiDlR2Ik', 0.1);
		const h = await watchdog({ fetch: stub(200) });
		expect(h.m1_newest_checkpoint_age_hours).toBeNull();
		const steps = await failedSteps();
		expect(steps.map((s) => s.step)).toEqual(['watchdog_m1']);
		expect(steps[0].message).toContain(`no witness checkpoint for kid ${M1_KID}`);
	});

	it('a missing radar summary names watchdog_radar; a 200 does not, and is not fetched again that day', async () => {
		await seedCheckpoint(M1_KID, 1);
		await watchdog({ fetch: stub(404) });
		const steps = await failedSteps();
		expect(steps.map((s) => s.step)).toEqual(['watchdog_radar']);
		expect(steps[0].message).toContain(`GET ${RADAR_URL}: HTTP 404`);
		const m = await (await call('/v5/metrics/public')).json() as { watchdog: Record<string, unknown> };
		expect(m.watchdog.radar_yesterday_summary).toBe(false);

		const calls: string[] = [];
		await watchdog({ fetch: stub(200, calls) });
		expect(await failedSteps()).toEqual([]);
		await watchdog({ fetch: stub(404, calls) });
		expect(calls.filter((u) => u.includes('ho-radar')), 'a summary seen once is not fetched again').toEqual([RADAR_URL]);
		expect(await failedSteps()).toEqual([]);
	});

	it('a radar fetch that throws names watchdog_radar (unknown is stale)', async () => {
		await seedCheckpoint(M1_KID, 1);
		await watchdog({ fetch: stub('throw') });
		const steps = await failedSteps();
		expect(steps.map((s) => s.step)).toEqual(['watchdog_radar']);
		expect(steps[0].message).toContain('network down');
	});

	it('the radar date is yesterday from 06:00Z and the day before until then', async () => {
		const mod = await import('../src') as unknown as Mod;
		expect(mod.watchdogRadarDate!(new Date('2026-11-03T05:59:59Z'))).toBe('2026-11-01');
		expect(mod.watchdogRadarDate!(new Date('2026-11-03T06:00:00Z'))).toBe('2026-11-02');
		expect(mod.watchdogRadarDate!(new Date('2026-11-03T23:59:59Z'))).toBe('2026-11-02');
	});

	it('/v5/metrics/public says null, not a value, before the watchdog has ever run', async () => {
		const m = await (await call('/v5/metrics/public')).json() as { watchdog?: Record<string, unknown> };
		expect(m.watchdog).toMatchObject({ m1_newest_checkpoint_age_hours: null, radar_yesterday_summary: null, computed_at: null });
	});

	it('the minute cron at minute 7 runs the watchdog; at another minute it does not', async () => {
		const at = async (minute: number): Promise<void> => {
			const t = new Date('2026-11-03T10:00:00Z');
			t.setUTCMinutes(minute);
			vi.useFakeTimers({ toFake: ['Date'] });
			vi.setSystemTime(t);
			const ctx = createExecutionContext();
			await worker.scheduled({ cron: '* * * * *', scheduledTime: t.getTime(), type: 'scheduled', noRetry: () => {} } as unknown as ScheduledController, env as never, ctx);
			await waitOnExecutionContext(ctx);
			vi.useRealTimers();
		};
		await at(8);
		expect(await env.ORACLE_TELEMETRY.get('watchdog_health'), 'not run at minute 8').toBeNull();
		await at(7);
		const h = JSON.parse((await env.ORACLE_TELEMETRY.get('watchdog_health'))!) as Record<string, unknown>;
		expect(h.computed_at).toBe('2026-11-03T10:07:00.000Z');
		// The suite has no network (the radar answers 503), no M-1 checkpoint and no dispatch
		// token, so the poller's age is unknown: all three steps are named.
		const steps = await failedSteps();
		expect(steps.map((s) => s.step).sort()).toEqual(['watchdog_m1', 'watchdog_mailpoller', 'watchdog_radar']);
		// The radar request must reach the network (the suite's 503 stub): a request the
		// runtime itself refuses would name the step for the wrong reason, on every run.
		expect(steps.find((s) => s.step === 'watchdog_radar')!.message).toContain(`GET ${RADAR_URL}: HTTP 503`);
	});

	it('B-470 T5: a poller whose newest successful run is over 3 hours old names watchdog_mailpoller; a fresh one clears it', async () => {
		await seedCheckpoint(M1_KID, 1);
		const inits: RequestInit[] = [];
		const h = await watchdog({ fetch: stub(200, [], () => pollerRuns(3.5), inits) });
		expect(h.mailpoller_last_success_age_hours).toBe(3.5);
		const steps = await failedSteps();
		expect(steps.map((s) => s.step)).toEqual(['watchdog_mailpoller']);
		expect(steps[0].message).toContain('3.5h ago; limit 3h');
		// The request carries the token and the headers GitHub's API requires.
		const headers = new Headers(inits[0].headers);
		expect(headers.get('Authorization')).toBe(`Bearer ${TOKEN}`);
		expect(headers.get('User-Agent')).toBeTruthy();
		expect(headers.get('X-GitHub-Api-Version')).toBe('2022-11-28');
		await watchdog({ fetch: stub(200, [], () => pollerRuns(0.5)) });
		expect(await failedSteps()).toEqual([]);
	});

	it('B-470 T5: exactly 3 hours is still fresh; just over is not', async () => {
		await seedCheckpoint(M1_KID, 1);
		await watchdog({ fetch: stub(200, [], () => pollerRuns(3)) });
		expect(await failedSteps()).toEqual([]);
		await watchdog({ fetch: stub(200, [], () => pollerRuns(3.02)) });
		expect((await failedSteps()).map((s) => s.step)).toEqual(['watchdog_mailpoller']);
	});

	it('a stale status=success answer is cross-checked against the newest runs: a fresh success there clears the step', async () => {
		await seedCheckpoint(M1_KID, 1);
		const calls: string[] = [];
		const fresh = new Date(NOW.getTime() - 0.3 * 3_600_000).toISOString().replace('.000Z', 'Z');
		const recent = () => new Response(JSON.stringify({ total_count: 3, workflow_runs: [
			{ id: 3, status: 'completed', conclusion: 'failure', created_at: fresh, updated_at: new Date(NOW.getTime() - 0.1 * 3_600_000).toISOString() },
			{ id: 2, status: 'completed', conclusion: 'success', created_at: fresh, updated_at: fresh },
		] }), { status: 200 });
		const fetch: Fetch = async (input, init) => {
			if (input.includes('runs?per_page=20')) { calls.push(input); return recent(); }
			return stub(200, calls, () => pollerRuns(52.33))(input, init);
		};
		const h = await watchdog({ fetch });
		expect(h.mailpoller_last_success_age_hours).toBe(0.3);
		expect(h.mailpoller_last_success_at).toBe(fresh);
		expect(await failedSteps()).toEqual([]);
		expect(calls.some((u) => u.includes('runs?per_page=20'))).toBe(true);
	});

	it('a stale status=success answer that the newest runs confirm still names watchdog_mailpoller; a fresh answer makes no second call', async () => {
		await seedCheckpoint(M1_KID, 1);
		const calls: string[] = [];
		await watchdog({ fetch: stub(200, calls, () => pollerRuns(5)) });
		expect((await failedSteps()).map((s) => s.step)).toEqual(['watchdog_mailpoller']);
		expect(calls.some((u) => u.includes('runs?per_page=20'))).toBe(true);
		const calls2: string[] = [];
		await watchdog({ fetch: stub(200, calls2, () => pollerRuns(0.5)) });
		expect(await failedSteps()).toEqual([]);
		expect(calls2.some((u) => u.includes('runs?per_page=20'))).toBe(false);
	});

	it('a real outage still names watchdog_mailpoller, whatever the cross-check answers: only failed runs, no run, an old success, a run still going, a 500, broken JSON, a throw', async () => {
		await seedCheckpoint(M1_KID, 1);
		const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString().replace('.000Z', 'Z');
		const runs = (list: unknown[]) => () => new Response(JSON.stringify({ total_count: list.length, workflow_runs: list }), { status: 200 });
		const recents: Array<[string, () => Response, number]> = [
			['only failed runs', runs(Array.from({ length: 20 }, (_, i) => ({ status: 'completed', conclusion: 'failure', updated_at: ago(0.5 * (i + 1)) }))), 9],
			['no run', runs([]), 9],
			['an old success behind failures', runs([{ conclusion: 'failure', updated_at: ago(0.1) }, { conclusion: 'success', updated_at: ago(3.02) }]), 3.02],
			['a success older than the first answer', runs([{ conclusion: 'success', updated_at: ago(12) }]), 9],
			['a run still going', runs([{ status: 'in_progress', conclusion: null, updated_at: ago(0) }]), 9],
			['a success without a readable time', runs([{ conclusion: 'success', updated_at: 'soon' }, { conclusion: 'success' }]), 9],
			['a 500', () => new Response('{}', { status: 500 }), 9],
			['broken JSON', () => new Response('<html>', { status: 200 }), 9],
			['a throw', () => { throw new Error('github unreachable'); }, 9],
		];
		for (const [why, recent, age] of recents) {
			await env.HALT_ARCHIVE!.prepare('DELETE FROM ho_record_proofs').run();
			const fetch: Fetch = async (input, init) => (input.includes('runs?per_page=20') ? recent() : stub(200, [], () => pollerRuns(9))(input, init));
			const h = await watchdog({ fetch });
			expect(h.mailpoller_last_success_age_hours, why).toBe(age);
			expect((await failedSteps()).map((x) => x.step), why).toEqual(['watchdog_mailpoller']);
		}
	});

	it('B-470 T5: unknown is stale: no token, a 403, a throw, no successful run, or an unreadable time each name watchdog_mailpoller', async () => {
		await seedCheckpoint(M1_KID, 1);
		const cases: Array<{ why: string; e?: unknown; poller: () => Response | Promise<Response>; contains: string }> = [
			{ why: 'no token', e: env, poller: () => pollerRuns(0.1), contains: 'GITHUB_DISPATCH_TOKEN is not set' },
			{ why: '403', poller: () => new Response('{"message":"Resource not accessible by personal access token"}', { status: 403 }), contains: 'HTTP 403' },
			{ why: 'throw', poller: () => { throw new Error('github unreachable'); }, contains: 'github unreachable' },
			{ why: 'no run', poller: () => new Response('{"total_count":0,"workflow_runs":[]}', { status: 200 }), contains: 'no successful run' },
			{ why: 'bad time', poller: () => new Response('{"total_count":1,"workflow_runs":[{"updated_at":"soon"}]}', { status: 200 }), contains: 'no successful run' },
		];
		for (const c of cases) {
			await env.HALT_ARCHIVE!.prepare('DELETE FROM ho_record_proofs').run();
			const calls: string[] = [];
			const h = await watchdog({ fetch: stub(200, calls, c.poller) }, c.e ?? envWithToken());
			expect(h.mailpoller_last_success_age_hours, c.why).toBeNull();
			const steps = await failedSteps();
			expect(steps.map((s) => s.step), c.why).toEqual(['watchdog_mailpoller']);
			expect(steps[0].message, c.why).toContain(c.contains);
			if (c.why === 'no token') expect(calls.some((u) => u.startsWith('https://api.github.com/')), 'no token, no GitHub call').toBe(false);
		}
	});

	it('B-470 T5: the metrics rule names the 3-hour limit and what the check does not show', async () => {
		const m = await (await call('/v5/metrics/public')).json() as { watchdog: Record<string, unknown> };
		expect(m.watchdog.mailpoller_last_success_age_hours).toBeNull();
		expect(m.watchdog.mailpoller_last_success_at).toBeNull();
		const rule = String(m.watchdog.rule);
		expect(rule).toContain('LembaGang/ho-mailwatch poll.yml');
		expect(rule).toContain('over 3 hours');
		expect(rule).toContain('watchdog_mailpoller');
		expect(rule).toContain('not that state was saved or mail relayed');
	});

	it('the witness store over 350 MB or 2.5 million rows read in a day names watchdog_witness_store; the figures go in the mail only', async () => {
		await seedCheckpoint(M1_KID, 1);
		await env.WITNESS_DB!.prepare('DELETE FROM witness_usage').run();
		// D1 with the size it reports set by the test; everything else is real.
		const sized = (size: number | undefined) => {
			const wrap = (st: D1PreparedStatement): unknown => new Proxy(st, { get: (o, k) => {
				if (k === 'bind') return (...a: unknown[]) => wrap(o.bind(...a));
				if (k === 'all') return async () => { const r = await o.all(); return { ...r, meta: { ...r.meta, size_after: size } }; };
				const v = Reflect.get(o, k); return typeof v === 'function' ? v.bind(o) : v;
			} });
			return new Proxy(env.WITNESS_DB!, { get: (o, k) => (k === 'prepare' ? (q: string) => wrap(o.prepare(q)) : Reflect.get(o, k).bind(o)) });
		};
		const mails: string[] = [];
		const capture: Fetch = async (input, init) => { if (input === 'https://api.resend.com/emails') mails.push(JSON.parse(String(init!.body)).text); return stub(200)(input, init); };
		const run = async (size: number | undefined, now = NOW) => {
			await watchdog({ fetch: capture, now }, { ...envWithToken(), RESEND_API_KEY: 're_test_watchdog_0000', WITNESS_DB: sized(size) });
			return (await failedSteps()).filter((s) => s.step === 'watchdog_witness_store').map((s) => s.message);
		};
		const rowsRead = (day: string, n: number) => env.WITNESS_DB!.prepare(`INSERT OR REPLACE INTO witness_usage (day, pool, n) VALUES (?, 'rows-read', ?)`).bind(day, n).run();

		await rowsRead('2026-11-03', 2_499_999);
		expect(await run(349_999_999)).toEqual([]);
		const [message] = await run(350_000_000);
		expect(message).toContain('has passed an alarm level');
		expect(message).not.toMatch(/350|\d{3},\d{3}/);
		expect(mails.at(-1)).toContain('the database holds 350,000,000 bytes');
		expect(await run(1000)).toEqual([]);
		await rowsRead('2026-11-03', 2_500_000);
		expect(await run(1000)).toHaveLength(1);
		expect(mails.at(-1)).toContain('at least 2,500,000 rows read on 2026-11-03');
		// The first run after midnight still sees the day before; the next does not.
		expect(await run(1000, new Date('2026-11-04T00:07:00Z'))).toHaveLength(1);
		expect(await run(1000, new Date('2026-11-04T01:07:00Z'))).toEqual([]);
		// Unknown is not a quiet pass.
		expect((await run(undefined))[0]).toContain('D1 gave no size');
		// Counters that should have gone after 90 days: two days' grace, then it says so.
		await env.WITNESS_DB!.prepare('DELETE FROM witness_usage').run();
		await rowsRead('2026-08-03', 1); // 92 days before NOW
		expect(await run(1000)).toEqual([]);
		await rowsRead('2026-08-02', 1);
		expect(await run(1000)).toHaveLength(1);
		expect(mails.at(-1)).toContain('daily counters of 2026-08-02 are still stored');
	});

	it('the rows that reads of the witness cost are added up for the day, one write per 2,000', async () => {
		await env.WITNESS_DB!.prepare('DELETE FROM witness_usage').run();
		await env.WITNESS_DB!.prepare(`WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 600)
			INSERT INTO witness_checkpoints (kid, session_id, count, last_entry_hash, checkpoint_jcs, checkpoint_sha256, public_key_x, received_at, fork, receipt_json, created_at)
			SELECT ?, 's', n, 'h', '{}', 'sha256:' || n, 'x', '2026-11-03', 'false', '{}', 'x' FROM c`).bind(M1_KID).run();
		const total = async () => (await env.WITNESS_DB!.prepare("SELECT n FROM witness_usage WHERE pool = 'rows-read' AND day = ?").bind(new Date().toISOString().slice(0, 10)).first<{ n: number }>())?.n ?? 0;
		for (const expected of [0, 0, 0, 2004, 2004]) {
			expect((await call(`/v1/witness/checkpoints?kid=${M1_KID}&session_id=s`)).status).toBe(200);
			expect(await total()).toBe(expected);
		}
	});

	it('mails the founder once when a step turns failed, not on the next run while it stays failed', async () => {
		const e = { ...envWithToken(), RESEND_API_KEY: 're_test_watchdog_0000' };
		await seedCheckpoint(M1_KID, 6);
		const sent: RequestInit[] = [];
		const capture: Fetch = async (input, init) => {
			if (input.includes('ho-radar')) return new Response('{}', { status: 200 });
			if (input.startsWith('https://api.github.com/')) return pollerRuns(0.25);
			if (input === 'https://api.resend.com/emails') sent.push(init ?? {});
			return new Response('{"id":"x"}', { status: 200 });
		};
		await watchdog({ fetch: capture }, e);
		expect(sent).toHaveLength(1);
		const body = JSON.parse(String(sent[0].body)) as { subject: string; to: string[]; text: string };
		expect(body.subject).toBe('Headless Oracle watchdog: watchdog_m1 failed');
		expect(body.to).toEqual(['mike@headlessoracle.com']);
		expect(body.text).toContain('6h ago');

		await watchdog({ fetch: capture }, e);
		expect(sent, 'no second mail while the step stays failed').toHaveLength(1);

		await seedCheckpoint(M1_KID, 0.5);
		await watchdog({ fetch: capture }, e);
		expect(await failedSteps()).toEqual([]);
		await env.WITNESS_DB!.prepare('DELETE FROM witness_checkpoints').run();
		await seedCheckpoint(M1_KID, 7);
		await watchdog({ fetch: capture }, e);
		expect(sent, 'a step that clears and fails again mails again').toHaveLength(2);
	});
});
