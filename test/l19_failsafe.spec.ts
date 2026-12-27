// L-19, final fail-safe pass (2026-12-27). The rule: this service fails safe. If a
// venue's hours on a date are not confirmed by the exchange's own published source
// and an error could be a wrong OPEN, the engine answers UNKNOWN with
// coverage.unknown_reason HOURS_NOT_CONFIRMED_FOR_DATE for the uncertain part of the
// day (the whole day when the time of an early close or late open is unknown).
//
//   XJSE  31 Dec 2026, 24 and 31 Dec 2027: JSE closes early, but no JSE notice giving
//         the time could be read (its notice pages refuse this service's browser).
//         UNKNOWN all day, at the open and mid-day.
//   XPAR  half days (24 and 31 Dec 2026 and 2027): Euronext's own page gives no Paris
//         time, so the close is 14:00 (the end of continuous trading), not 14:05.
//   XSES  half days 16 Feb 2026, 5 Feb 2027, 24 and 31 Dec 2027 from SGX's own page
//         ("Open: 09:00am - 12:00pm"); 2026's 24 and 31 Dec were already there.
//   XCBT, XNYM  CME's 2027 holiday hours are "usually finalized approximately two weeks
//         prior to the holiday": the evening session before each 2027 holiday, Good
//         Friday and Juneteenth (to 16:00 CT), and the Sunday evenings that end the
//         Good Friday and Christmas periods answer UNKNOWN for that window only.
//   XJPX  Mon 4 Jan 2027: JPX's own pages give normal hours (first-day half-day trading
//         "Abolished" from 2009). Unchanged, tested.
//
// Each case marked "(was ...)" reads the old answer on 1d84eae and fails there.
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker, { getScheduleStatus, getScheduleDetail, clearOverrideCache } from '../src';

const st = (mic: string, utc: string) => getScheduleStatus(mic, new Date(utc));
const at = (mic: string, utc: string) => st(mic, utc).status;

async function call(path: string): Promise<Response> {
	clearOverrideCache();
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`https://headlessoracle.com${path}`) as never, env as never, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}
afterEach(() => { vi.useRealTimers(); });

function expectUnknownNotConfirmed(mic: string, t: string) {
	const r = st(mic, t);
	expect(r.status, `${mic} ${t}`).toBe('UNKNOWN');
	expect(r.reason, `${mic} ${t}`).toBe('HOURS_NOT_CONFIRMED_FOR_DATE');
	const d = getScheduleDetail(mic, new Date(t));
	expect(d.phase).toBe('unknown');
	expect(d.closure).toBe('calendar_unavailable');
}

// SAST = UTC+02:00, CET = UTC+01:00 (Dec), SGT = UTC+08:00, JST = UTC+09:00,
// CT = UTC-06:00 (CST) or UTC-05:00 (CDT, 14 Mar to 7 Nov 2027).

describe('L-19 final: JSE (XJSE) early-close days with no JSE time: UNKNOWN all day', () => {
	const days: [string, string, string, string, string][] = [
		// date, 23:59 the night before (UTC), 00:00 (UTC), 09:00 open (UTC), 13:00 mid-day (UTC)
		['2026-12-31', '2026-12-30T21:59:00Z', '2026-12-30T22:00:00Z', '2026-12-31T07:00:00Z', '2026-12-31T11:00:00Z'],
		['2027-12-24', '2027-12-23T21:59:00Z', '2027-12-23T22:00:00Z', '2027-12-24T07:00:00Z', '2027-12-24T11:00:00Z'],
		['2027-12-31', '2027-12-30T21:59:00Z', '2027-12-30T22:00:00Z', '2027-12-31T07:00:00Z', '2027-12-31T11:00:00Z'],
	];
	for (const [date, before, midnight, open, mid] of days) {
		it(`${date}: 23:59 SAST the night before CLOSED, 00:00 UNKNOWN (was CLOSED)`, () => {
			expect(at('XJSE', before)).toBe('CLOSED');
			expectUnknownNotConfirmed('XJSE', midnight);
		});
		it(`${date}: 09:00 SAST, the normal open, UNKNOWN (was OPEN)`, () => {
			expectUnknownNotConfirmed('XJSE', open);
		});
		it(`${date}: 13:00 SAST, mid-day, UNKNOWN (was OPEN)`, () => {
			expectUnknownNotConfirmed('XJSE', mid);
		});
	}
	it('Wed 30 Dec 2026 13:00 SAST and Mon 4 Jan 2027 09:00 SAST: OPEN (normal days, unchanged)', () => {
		expect(at('XJSE', '2026-12-30T11:00:00Z')).toBe('OPEN');
		expect(at('XJSE', '2027-01-04T07:00:00Z')).toBe('OPEN');
	});
	it('Thu 24 Dec 2026 (past) is not changed: 13:00 SAST OPEN (historical answers keep it)', () => {
		expect(at('XJSE', '2026-12-24T11:00:00Z')).toBe('OPEN');
	});
	it('the signed receipt on 31 Dec 2026 says UNKNOWN with coverage.unknown_reason HOURS_NOT_CONFIRMED_FOR_DATE (was OPEN)', async () => {
		vi.setSystemTime(new Date('2026-12-31T08:00:00Z')); // 10:00 SAST
		const r = (await (await call('/v5/demo?mic=XJSE')).json() as { receipt: Record<string, string> }).receipt;
		expect(r.status).toBe('UNKNOWN');
		expect(JSON.parse(r.coverage).unknown_reason).toBe('HOURS_NOT_CONFIRMED_FOR_DATE');
	});
	it('/v5/schedule after the 30 Dec 2026 close: no next_open (the next session, 31 Dec, is not confirmed): null, fail closed (was 31 Dec 09:00)', async () => {
		vi.setSystemTime(new Date('2026-12-30T16:00:00Z')); // 18:00 SAST
		const b = await (await call('/v5/schedule?mic=XJSE')).json() as Record<string, unknown>;
		expect(b.next_open).toBeNull();
		expect(b.next_close).toBeNull();
	});
	it('/v5/historical reasoning names the reason for 31 Dec 2026 10:00 SAST', async () => {
		vi.setSystemTime(new Date('2027-01-05T00:00:00Z'));
		const b = await (await call('/v5/historical?mic=XJSE&at=2026-12-31T08:00:00Z')).json() as Record<string, unknown>;
		expect(JSON.stringify(b)).toContain('the new hours are not confirmed');
	});
});

describe('L-19 final: Euronext Paris (XPAR) half days close at 14:00, not 14:05', () => {
	const days: [string, string, string, string][] = [
		// date, 13:59 CET, 14:00 CET, 14:04 CET (UTC)
		['2026-12-31', '2026-12-31T12:59:00Z', '2026-12-31T13:00:00Z', '2026-12-31T13:04:00Z'],
		['2027-12-24', '2027-12-24T12:59:00Z', '2027-12-24T13:00:00Z', '2027-12-24T13:04:00Z'],
		['2027-12-31', '2027-12-31T12:59:00Z', '2027-12-31T13:00:00Z', '2027-12-31T13:04:00Z'],
		['2026-12-24', '2026-12-24T12:59:00Z', '2026-12-24T13:00:00Z', '2026-12-24T13:04:00Z'],
	];
	for (const [date, m1359, m1400, m1404] of days) {
		it(`${date}: 13:59 CET OPEN, 14:00 CET CLOSED early_close (was OPEN), 14:04 CLOSED (was OPEN)`, () => {
			expect(at('XPAR', m1359)).toBe('OPEN');
			const d = getScheduleDetail('XPAR', new Date(m1400));
			expect(d.status).toBe('CLOSED');
			expect(d.phase).toBe('post_close');
			expect(d.closure).toBe('early_close');
			expect(at('XPAR', m1404)).toBe('CLOSED');
		});
	}
	it('Wed 30 Dec 2026 14:00 and 17:29 CET: OPEN (a normal day, unchanged)', () => {
		expect(at('XPAR', '2026-12-30T13:00:00Z')).toBe('OPEN');
		expect(at('XPAR', '2026-12-30T16:29:00Z')).toBe('OPEN');
	});
});

describe("L-19 final: SGX (XSES) half days from SGX's own page close at 12:00", () => {
	const days: [string, string, string, string][] = [
		// date, 11:59 SGT, 12:00 SGT, 13:00 SGT (UTC; 13:00 is when a normal day's afternoon opens)
		['2027-02-05', '2027-02-05T03:59:00Z', '2027-02-05T04:00:00Z', '2027-02-05T05:00:00Z'],
		['2027-12-24', '2027-12-24T03:59:00Z', '2027-12-24T04:00:00Z', '2027-12-24T05:00:00Z'],
		['2027-12-31', '2027-12-31T03:59:00Z', '2027-12-31T04:00:00Z', '2027-12-31T05:00:00Z'],
		['2026-02-16', '2026-02-16T03:59:00Z', '2026-02-16T04:00:00Z', '2026-02-16T05:00:00Z'],
	];
	for (const [date, m1159, m1200, m1300] of days) {
		it(`${date}: 11:59 SGT OPEN, 12:00 CLOSED early_close (was CLOSED lunch_break), 13:00 CLOSED (was OPEN)`, () => {
			expect(at('XSES', m1159)).toBe('OPEN');
			const d = getScheduleDetail('XSES', new Date(m1200));
			expect(d.status).toBe('CLOSED');
			expect(d.closure).toBe('early_close');
			expect(at('XSES', m1300)).toBe('CLOSED');
		});
	}
	it('Thu 4 Feb 2027 13:00 SGT: OPEN (a normal day, unchanged)', () => {
		expect(at('XSES', '2027-02-04T05:00:00Z')).toBe('OPEN');
	});
});

describe('L-19 final: CME (XCBT, XNYM) 2027 holiday windows whose hours CME has not finalized: UNKNOWN for the window only', () => {
	// [date, what, minute before the window (UTC) and its status, first minute (UTC), last minute (UTC), first minute after (UTC) and its status]
	const evenings: [string, string, string, string, string, string, string][] = [
		['2027-01-17', 'Sun, evening before MLK Day', '2027-01-17T22:59:00Z', '2027-01-17T23:00:00Z', '2027-01-18T05:59:00Z', '2027-01-18T06:00:00Z', 'CLOSED'],
		['2027-02-14', "Sun, evening before Presidents' Day", '2027-02-14T22:59:00Z', '2027-02-14T23:00:00Z', '2027-02-15T05:59:00Z', '2027-02-15T06:00:00Z', 'CLOSED'],
		['2027-03-25', 'Thu, evening before Good Friday', '2027-03-25T21:59:00Z', '2027-03-25T22:00:00Z', '2027-03-26T04:59:00Z', '2027-03-26T05:00:00Z', 'UNKNOWN'],
		['2027-03-28', 'Sun, end of the Good Friday period', '2027-03-28T21:59:00Z', '2027-03-28T22:00:00Z', '2027-03-29T04:59:00Z', '2027-03-29T05:00:00Z', 'OPEN'],
		['2027-05-30', 'Sun, evening before Memorial Day', '2027-05-30T21:59:00Z', '2027-05-30T22:00:00Z', '2027-05-31T04:59:00Z', '2027-05-31T05:00:00Z', 'CLOSED'],
		['2027-06-17', 'Thu, evening before Juneteenth', '2027-06-17T21:59:00Z', '2027-06-17T22:00:00Z', '2027-06-18T04:59:00Z', '2027-06-18T05:00:00Z', 'UNKNOWN'],
		['2027-07-04', 'Sun, evening before Independence Day (observed)', '2027-07-04T21:59:00Z', '2027-07-04T22:00:00Z', '2027-07-05T04:59:00Z', '2027-07-05T05:00:00Z', 'CLOSED'],
		['2027-09-05', 'Sun, evening before Labor Day', '2027-09-05T21:59:00Z', '2027-09-05T22:00:00Z', '2027-09-06T04:59:00Z', '2027-09-06T05:00:00Z', 'CLOSED'],
		['2027-11-24', 'Wed, evening before Thanksgiving', '2027-11-24T22:59:00Z', '2027-11-24T23:00:00Z', '2027-11-25T05:59:00Z', '2027-11-25T06:00:00Z', 'CLOSED'],
		['2027-12-23', 'Thu, evening before Christmas (observed Fri 24)', '2027-12-23T22:59:00Z', '2027-12-23T23:00:00Z', '2027-12-24T05:59:00Z', '2027-12-24T06:00:00Z', 'CLOSED'],
		['2027-12-26', 'Sun, end of the Christmas period', '2027-12-26T22:59:00Z', '2027-12-26T23:00:00Z', '2027-12-27T05:59:00Z', '2027-12-27T06:00:00Z', 'OPEN'],
	];
	for (const mic of ['XCBT', 'XNYM']) {
		for (const [date, what, before, first, last, after, afterStatus] of evenings) {
			it(`${mic} ${date} (${what}): 16:59 CT CLOSED, 17:00 CT UNKNOWN (was OPEN), 23:59 CT UNKNOWN (was OPEN), next 00:00 CT ${afterStatus}`, () => {
				const b = getScheduleDetail(mic, new Date(before));
				expect(b.status).toBe('CLOSED');
				expect(b.phase).toBe('maintenance');
				expectUnknownNotConfirmed(mic, first);
				expectUnknownNotConfirmed(mic, last);
				expect(at(mic, after)).toBe(afterStatus);
			});
		}
		for (const [date, what, start, m1559, m1600, m1700] of [
			['2027-03-26', 'Good Friday', '2027-03-26T05:00:00Z', '2027-03-26T20:59:00Z', '2027-03-26T21:00:00Z', '2027-03-26T22:00:00Z'],
			['2027-06-18', 'Juneteenth', '2027-06-18T05:00:00Z', '2027-06-18T20:59:00Z', '2027-06-18T21:00:00Z', '2027-06-18T22:00:00Z'],
		] as const) {
			it(`${mic} ${date} (${what}, not a full closure here): 00:00 and 15:59 CT UNKNOWN (was OPEN), 16:00 CT CLOSED maintenance, 17:00 CT CLOSED (weekend next)`, () => {
				expectUnknownNotConfirmed(mic, start);
				expectUnknownNotConfirmed(mic, m1559);
				const d = getScheduleDetail(mic, new Date(m1600));
				expect(d.status).toBe('CLOSED');
				expect(d.phase).toBe('maintenance');
				expect(at(mic, m1700)).toBe('CLOSED');
			});
		}
		it(`${mic}: the day session before each evening window is unchanged (Thu 25 Mar 2027 15:59 CDT OPEN, Wed 24 Nov 2027 15:59 CST OPEN)`, () => {
			expect(at(mic, '2027-03-25T20:59:00Z')).toBe('OPEN');
			expect(at(mic, '2027-11-24T21:59:00Z')).toBe('OPEN');
		});
		it(`${mic}: Fri 31 Dec 2027 ("Markets Open" in CME's 2027 table) reads as a normal day: 15:59 CST OPEN, 16:00 CLOSED (unchanged)`, () => {
			expect(at(mic, '2027-12-31T21:59:00Z')).toBe('OPEN');
			expect(at(mic, '2027-12-31T22:00:00Z')).toBe('CLOSED');
		});
		it(`${mic}: an ordinary Sunday evening (10 Jan 2027 17:00 CST) still opens (unchanged)`, () => {
			expect(at(mic, '2027-01-10T23:00:00Z')).toBe('OPEN');
		});
	}
});

describe("L-19 final: Tokyo (XJPX) Mon 4 Jan 2027, the first trading day: normal hours per JPX's own pages (unchanged)", () => {
	const cases: [string, string, string][] = [
		['2027-01-03T23:59:00Z', '08:59 JST', 'CLOSED'],
		['2027-01-04T00:00:00Z', '09:00 JST', 'OPEN'],
		['2027-01-04T02:29:00Z', '11:29 JST', 'OPEN'],
		['2027-01-04T02:30:00Z', '11:30 JST, lunch', 'CLOSED'],
		['2027-01-04T03:30:00Z', '12:30 JST', 'OPEN'],
		['2027-01-04T06:29:00Z', '15:29 JST', 'OPEN'],
		['2027-01-04T06:30:00Z', '15:30 JST, the close', 'CLOSED'],
	];
	for (const [t, what, want] of cases) {
		it(`${what}: ${want}`, () => {
			expect(at('XJPX', t)).toBe(want);
		});
	}
});
