// L-24 (2026-12-27): every explanation of a status names what decided it.
//
// The fault, live on db3207a: /v5/historical?mic=XPAR&at=2026-12-24T13:02:00Z answered
// CLOSED with "Euronext Paris (XPAR) regular hours 09:00-17:30 Europe/Paris. At
// 2026-12-24T13:02:00Z, local time was Thu 14:02. Exchange was outside trading hours."
// 14:02 is inside 09:00-17:30, so a model reading it concluded the status looked wrong.
// The status was right (Euronext closes at 14:00 on 24 Dec); the explanation left out
// the early close that decided it. NZX on 24 Dec read the same (10:00-16:45, 13:35
// "outside"). Before L-19 (972fffb) every half day read this way too.
//
// Each case below reads the real calendar entry and asserts that the explanation names
// the deciding fact and its time, and that it no longer says only "outside trading
// hours". Every case fails on db3207a (run there: see the L-24 report) and passes here.
// Driven through the served routes only, so the file runs unchanged on db3207a.
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker, { clearOverrideCache } from '../src';

afterEach(() => { vi.useRealTimers(); });

async function call(path: string, init?: RequestInit): Promise<Response> {
	clearOverrideCache();
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`https://headlessoracle.com${path}`, init) as never, env as never, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

async function historical(mic: string, at: string): Promise<{ computed_status: string; reasoning: string }> {
	vi.setSystemTime(new Date('2027-12-31T23:00:00Z')); // every case is in the past
	const res = await call(`/v5/historical?mic=${mic}&at=${at}`);
	expect(res.status).toBe(200);
	return await res.json() as { computed_status: string; reasoning: string };
}

// [what decides it, MIC, instant (UTC), status, phrases the explanation must hold]
// Local times: CET = UTC+1, NZDT = UTC+13, BRT = UTC-3, KST = UTC+9, SAST = UTC+2,
// IST = UTC+5:30, ET = UTC-5, HKT/CST(China) = UTC+8, CT = UTC-6.
const CASES: [string, string, string, string, string[]][] = [
	['early close, after it: Euronext Paris 24 Dec 2026 14:02 CET', 'XPAR', '2026-12-24T13:02:00Z', 'CLOSED',
		['early-close day', 'Christmas Eve', 'early close at 14:00', '14:02 was after the early close at 14:00']],
	['early close day, before it: Euronext Paris 24 Dec 2026 13:00 CET', 'XPAR', '2026-12-24T12:00:00Z', 'OPEN',
		['early-close day', 'trading ran 09:00-14:00', '13:00 was within that day\'s session']],
	['abbreviated day: NZX 24 Dec 2026 13:35 NZDT', 'XNZE', '2026-12-24T00:35:00Z', 'CLOSED',
		['early-close day', 'abbreviated trading', 'early close at 13:30', '13:35 was after the early close at 13:30']],
	['late open, one minute before: B3 Ash Wednesday 10 Feb 2027 12:59 BRT', 'XBSP', '2027-02-10T15:59:00Z', 'CLOSED',
		['late-open day', 'Ash Wednesday', 'opened at 13:00 instead of the regular 10:00', '12:59 was before the late open at 13:00']],
	['late open, at it: B3 Ash Wednesday 10 Feb 2027 13:00 BRT', 'XBSP', '2027-02-10T16:00:00Z', 'OPEN',
		['late-open day', 'session ran 13:00-17:55', '13:00 was within those hours']],
	['holiday by name: KRX 31 Dec 2026', 'XKRX', '2026-12-31T01:00:00Z', 'CLOSED',
		['exchange holiday (End of Year Holiday)', 'closed all day']],
	['holiday by name: NSE Republic Day 26 Jan 2027', 'XNSE', '2027-01-26T04:30:00Z', 'CLOSED',
		['exchange holiday (Republic Day)', 'closed all day']],
	['unconfirmed hours, whole day, and why: JSE 31 Dec 2026 10:00 SAST', 'XJSE', '2026-12-31T08:00:00Z', 'UNKNOWN',
		['time not confirmed by JSE', 'the new hours are not confirmed', 'unconfirmed for the whole local day', 'Treat UNKNOWN as CLOSED']],
	['unconfirmed hours, whole day, and why: KRX 4 Jan 2027 10:00 KST', 'XKRX', '2027-01-04T01:00:00Z', 'UNKNOWN',
		['First trading day of 2027', 'the new hours are not confirmed', 'unconfirmed for the whole local day', 'Treat UNKNOWN as CLOSED']],
	['unconfirmed window of a day: CME evening before MLK Day 2027, 17:30 CT', 'XCBT', '2027-01-17T23:30:00Z', 'UNKNOWN',
		['evening before MLK Day', 'unconfirmed for 17:00 local time to the end of the day', '17:30 falls in that window']],
	['no calendar for the year: BSE 5 Jan 2027', 'XBOM', '2027-01-05T05:00:00Z', 'UNKNOWN',
		['No 2027 holiday calendar is loaded', 'Treat UNKNOWN as CLOSED']],
	['weekend: NYSE Sat 26 Dec 2026', 'XNYS', '2026-12-26T15:00:00Z', 'CLOSED',
		['Sat is a weekend day', 'Sat and Sun', 'closed all day']],
	['lunch break: HKEX 29 Dec 2026 12:30 HKT', 'XHKG', '2026-12-29T04:30:00Z', 'CLOSED',
		['12:30 falls in the lunch break 12:00-13:00', 'resumed at 13:00']],
	['lunch break: Shanghai 29 Dec 2026 12:00 CST', 'XSHG', '2026-12-29T04:00:00Z', 'CLOSED',
		['12:00 falls in the lunch break 11:30-13:00', 'resumed at 13:00']],
	['regular open: NYSE 22 Dec 2026 10:00 ET', 'XNYS', '2026-12-22T15:00:00Z', 'OPEN',
		['regular trading day', '09:30-16:00', '10:00 was within those hours']],
	['regular closed, after the close: NYSE 22 Dec 2026 17:00 ET', 'XNYS', '2026-12-22T22:00:00Z', 'CLOSED',
		['regular trading day', '17:00 was after the close at 16:00']],
	['regular closed, before the open: NYSE 22 Dec 2026 08:00 ET', 'XNYS', '2026-12-22T13:00:00Z', 'CLOSED',
		['regular trading day', '08:00 was before the open at 09:30']],
	['special holiday hours of an overnight venue: CME 24 Dec 2026 13:00 CT', 'XCBT', '2026-12-24T19:00:00Z', 'CLOSED',
		['special holiday hours', 'close 12:15, no evening session', 'ended early, at 12:15', '13:00 was after that']],
	['daily break of an overnight venue: CME 22 Dec 2026 16:30 CT', 'XCBT', '2026-12-22T22:30:00Z', 'CLOSED',
		['16:30 falls in the daily break 16:00-17:00']],
];

describe('L-24: /v5/historical reasoning names what decided the status', () => {
	for (const [label, mic, at, status, phrases] of CASES) {
		it(label, async () => {
			const b = await historical(mic, at);
			expect(b.computed_status, `${mic} ${at}`).toBe(status);
			for (const p of phrases) expect(b.reasoning, `${mic} ${at}: "${p}"`).toContain(p);
			// The db3207a wording that read as a contradiction on special days.
			expect(b.reasoning).not.toContain('outside trading hours');
			expect(b.reasoning).not.toContain('within trading hours');
			// The status is named once and agrees with the answer: a CLOSED explanation
			// ends "closed", an OPEN one "open", an UNKNOWN one says UNKNOWN.
			if (status === 'OPEN') expect(b.reasoning).toMatch(/so it was open\.$/);
			if (status === 'CLOSED') expect(b.reasoning).toMatch(/so it was closed( all day)?\.$/);
			if (status === 'UNKNOWN') expect(b.reasoning).toContain('UNKNOWN');
		});
	}
	it('the regular-hours-only sentence of db3207a is gone on an early-close day (the live fault, verbatim)', async () => {
		const b = await historical('XPAR', '2026-12-24T13:02:00Z');
		expect(b.reasoning).not.toContain('Euronext Paris (XPAR) regular hours 09:00-17:30 Europe/Paris.');
		expect(b.reasoning).toContain('instead of the regular 17:30');
	});
});

describe('L-24: /v5/schedule and MCP get_market_schedule say why current_status is what it is', () => {
	it('/v5/schedule on Euronext Paris, 24 Dec 2026 14:02 CET: the note names the early close at 14:00', async () => {
		vi.setSystemTime(new Date('2026-12-24T13:02:00Z'));
		const b = await (await call('/v5/schedule?mic=XPAR')).json() as Record<string, string>;
		expect(b.current_status).toBe('CLOSED');
		expect(b.note).toContain('Times are UTC.'); // the old note is kept, first
		expect(b.note).toContain('Why current_status is CLOSED');
		expect(b.note).toContain('early close at 14:00');
		expect(b.note).toContain('14:02 is after the early close at 14:00');
	});
	it('/v5/schedule on JSE, 31 Dec 2026 10:00 SAST: the note names the unconfirmed hours and why', async () => {
		vi.setSystemTime(new Date('2026-12-31T08:00:00Z'));
		const b = await (await call('/v5/schedule?mic=XJSE')).json() as Record<string, string>;
		expect(b.current_status).toBe('UNKNOWN');
		expect(b.note).toContain('time not confirmed by JSE');
		expect(b.note).toContain('Treat UNKNOWN as CLOSED');
	});
	it('MCP get_market_schedule on NZX, 24 Dec 2026 13:35 NZDT: the note names the abbreviated day and its 13:30 close', async () => {
		vi.setSystemTime(new Date('2026-12-24T00:35:00Z'));
		const res = await call('/mcp', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_market_schedule', arguments: { mic: 'XNZE' } } }),
		});
		const body = await res.json() as { result: { content: { text: string }[] } };
		const s = JSON.parse(body.result.content[0].text) as Record<string, string>;
		expect(s.current_status).toBe('CLOSED');
		expect(s.note).toContain('abbreviated trading');
		expect(s.note).toContain('early close at 13:30');
	});
});
