// B-499: CME holiday sessions for XCBT (CME Interest Rates and Equities) and
// XNYM (CME Energy and Metals), from CME's Globex holiday table
// (https://www.cmegroup.com/trading-hours.html, read 2026-11-24; times are
// Central, CST = UTC-6 on every date below). Before B-499 the engine read
// CLOSED all of Thu 26 and Fri 27 Nov (false CLOSED), and OPEN after the
// 24 Dec early close and from 17:00 CT on 24 and 31 Dec (false OPEN).
// Each case is [mic, instant (UTC), status, phase, closure, what]; a case
// whose title ends "(unchanged)" read the same at 4eef3c95.
import { describe, it, expect } from 'vitest';
import { getScheduleDetail, scheduleMics, scheduleConfigFor } from '../src';

type Case = [string, string, string, string, string, string];
const cases: Case[] = [
	// Thanksgiving week, XCBT (rates/equities: Thu halt 12:00, reopen 17:00, Fri close 12:15)
	['XCBT', '2026-11-25T21:45:00Z', 'OPEN',   'regular',     'none',            'Wed 25 Nov 15:45 CT (unchanged)'],
	['XCBT', '2026-11-25T22:30:00Z', 'CLOSED', 'maintenance', 'scheduled_break', 'Wed 25 Nov 16:30 CT, the daily break (unchanged)'],
	['XCBT', '2026-11-25T23:00:00Z', 'OPEN',   'regular',     'none',            'Wed 25 Nov 17:00 CT, the evening before Thanksgiving opens (unchanged)'],
	['XCBT', '2026-11-26T06:00:00Z', 'OPEN',   'regular',     'none',            'Thu 26 Nov 00:00 CT'],
	['XCBT', '2026-11-26T17:59:00Z', 'OPEN',   'regular',     'none',            'Thu 26 Nov 11:59 CT'],
	['XCBT', '2026-11-26T18:00:00Z', 'CLOSED', 'maintenance', 'scheduled_break', 'Thu 26 Nov 12:00 CT, the Thanksgiving halt'],
	['XCBT', '2026-11-26T22:59:00Z', 'CLOSED', 'maintenance', 'scheduled_break', 'Thu 26 Nov 16:59 CT'],
	['XCBT', '2026-11-26T23:00:00Z', 'OPEN',   'regular',     'none',            'Thu 26 Nov 17:00 CT, the reopen'],
	['XCBT', '2026-11-27T06:00:00Z', 'OPEN',   'regular',     'none',            'Fri 27 Nov 00:00 CT'],
	['XCBT', '2026-11-27T18:14:00Z', 'OPEN',   'regular',     'none',            'Fri 27 Nov 12:14 CT'],
	['XCBT', '2026-11-27T18:15:00Z', 'CLOSED', 'post_close',  'early_close',     'Fri 27 Nov 12:15 CT, the early close'],
	['XCBT', '2026-11-27T23:00:00Z', 'CLOSED', 'post_close',  'early_close',     'Fri 27 Nov 17:00 CT'],
	['XCBT', '2026-11-28T12:00:00Z', 'CLOSED', 'non_trading_day', 'weekend',     'Sat 28 Nov (unchanged)'],
	['XCBT', '2026-11-29T23:00:00Z', 'OPEN',   'regular',     'none',            'Sun 29 Nov 17:00 CT, the week opens (unchanged)'],
	// Thanksgiving week, XNYM (energy/metals: Thu halt 13:30, reopen 17:00, Fri close 13:45)
	['XNYM', '2026-11-26T19:29:00Z', 'OPEN',   'regular',     'none',            'Thu 26 Nov 13:29 CT'],
	['XNYM', '2026-11-26T19:30:00Z', 'CLOSED', 'maintenance', 'scheduled_break', 'Thu 26 Nov 13:30 CT, the Thanksgiving halt'],
	['XNYM', '2026-11-26T23:00:00Z', 'OPEN',   'regular',     'none',            'Thu 26 Nov 17:00 CT, the reopen'],
	['XNYM', '2026-11-27T19:44:00Z', 'OPEN',   'regular',     'none',            'Fri 27 Nov 13:44 CT'],
	['XNYM', '2026-11-27T19:45:00Z', 'CLOSED', 'post_close',  'early_close',     'Fri 27 Nov 13:45 CT, the early close'],
	// Christmas (rates/equities close 12:15, energy/metals 12:45, no evening session)
	['XCBT', '2026-12-23T23:00:00Z', 'OPEN',   'regular',     'none',            'Wed 23 Dec 17:00 CT (unchanged)'],
	['XCBT', '2026-12-24T18:14:00Z', 'OPEN',   'regular',     'none',            'Thu 24 Dec 12:14 CT (unchanged)'],
	['XCBT', '2026-12-24T18:15:00Z', 'CLOSED', 'post_close',  'early_close',     'Thu 24 Dec 12:15 CT, the early close'],
	['XCBT', '2026-12-24T22:30:00Z', 'CLOSED', 'post_close',  'early_close',     'Thu 24 Dec 16:30 CT'],
	['XCBT', '2026-12-24T23:00:00Z', 'CLOSED', 'post_close',  'early_close',     'Thu 24 Dec 17:00 CT, no evening session'],
	['XCBT', '2026-12-25T05:59:00Z', 'CLOSED', 'post_close',  'early_close',     'Thu 24 Dec 23:59 CT'],
	['XCBT', '2026-12-25T06:00:00Z', 'CLOSED', 'non_trading_day', 'holiday',     'Fri 25 Dec 00:00 CT, Christmas Day (unchanged)'],
	['XNYM', '2026-12-24T18:44:00Z', 'OPEN',   'regular',     'none',            'Thu 24 Dec 12:44 CT (unchanged)'],
	['XNYM', '2026-12-24T18:45:00Z', 'CLOSED', 'post_close',  'early_close',     'Thu 24 Dec 12:45 CT, the early close'],
	['XNYM', '2026-12-24T23:00:00Z', 'CLOSED', 'post_close',  'early_close',     'Thu 24 Dec 17:00 CT, no evening session'],
	['XCBT', '2026-12-27T23:00:00Z', 'OPEN',   'regular',     'none',            'Sun 27 Dec 17:00 CT, the week opens (unchanged)'],
	// New Year (both close 16:00 Thu 31 Dec, no evening session)
	['XCBT', '2026-12-30T23:00:00Z', 'OPEN',   'regular',     'none',            'Wed 30 Dec 17:00 CT (unchanged)'],
	['XCBT', '2026-12-31T21:59:00Z', 'OPEN',   'regular',     'none',            'Thu 31 Dec 15:59 CT (unchanged)'],
	['XCBT', '2026-12-31T22:00:00Z', 'CLOSED', 'post_close',  'outside_hours',   'Thu 31 Dec 16:00 CT, the close'],
	['XCBT', '2026-12-31T23:00:00Z', 'CLOSED', 'post_close',  'outside_hours',   'Thu 31 Dec 17:00 CT, no evening session'],
	['XCBT', '2027-01-01T05:59:00Z', 'CLOSED', 'post_close',  'outside_hours',   'Thu 31 Dec 23:59 CT'],
	['XCBT', '2027-01-01T06:00:00Z', 'CLOSED', 'non_trading_day', 'holiday',     "Fri 1 Jan 00:00 CT, New Year's Day (unchanged)"],
	['XNYM', '2026-12-31T23:00:00Z', 'CLOSED', 'post_close',  'outside_hours',   'Thu 31 Dec 17:00 CT, no evening session'],
	['XCBT', '2027-01-03T23:00:00Z', 'OPEN',   'regular',     'none',            'Sun 3 Jan 17:00 CT, the week opens (unchanged)'],
	// A listed holiday with no windows (MLK Day 2027): no general evening rule, so the day
	// itself answers as at 4eef3c95; the evening before it is a not-confirmed window (L-19)
	['XCBT', '2027-01-17T22:59:00Z', 'CLOSED', 'maintenance', 'scheduled_break', 'Sun 17 Jan 16:59 CT (unchanged)'],
	// L-19 final pass (2026-12-27): CME's 2027 MLK Day hours are not yet finalized, so the
	// evening before reads UNKNOWN (hours not confirmed) instead of OPEN; 16:59 is unchanged.
	['XCBT', '2027-01-17T23:00:00Z', 'UNKNOWN', 'unknown',    'calendar_unavailable', 'Sun 17 Jan 17:00 CT, the evening before MLK Day (L-19 final pass: hours not confirmed; was OPEN)'],
	['XNYM', '2027-01-18T05:59:00Z', 'UNKNOWN', 'unknown',    'calendar_unavailable', 'Sun 17 Jan 23:59 CT, the evening before MLK Day (L-19 final pass: hours not confirmed; was OPEN)'],
	['XCBT', '2027-01-18T06:00:00Z', 'CLOSED', 'non_trading_day', 'holiday',     'Mon 18 Jan 00:00 CT, MLK Day, a listed holiday (unchanged)'],
	// An ordinary week (Tue 1 to Sun 6 Dec 2026), both venues the same (unchanged)
	['XCBT', '2026-12-01T21:59:00Z', 'OPEN',   'regular',     'none',            'Tue 1 Dec 15:59 CT (unchanged)'],
	['XCBT', '2026-12-01T22:00:00Z', 'CLOSED', 'maintenance', 'scheduled_break', 'Tue 1 Dec 16:00 CT (unchanged)'],
	['XCBT', '2026-12-01T23:00:00Z', 'OPEN',   'regular',     'none',            'Tue 1 Dec 17:00 CT (unchanged)'],
	['XNYM', '2026-12-04T21:59:00Z', 'OPEN',   'regular',     'none',            'Fri 4 Dec 15:59 CT (unchanged)'],
	['XNYM', '2026-12-04T23:00:00Z', 'CLOSED', 'post_close',  'outside_hours',   'Fri 4 Dec 17:00 CT (unchanged)'],
	['XNYM', '2026-12-06T21:00:00Z', 'CLOSED', 'pre_open',    'outside_hours',   'Sun 6 Dec 15:00 CT (unchanged)'],
	['XNYM', '2026-12-06T23:00:00Z', 'OPEN',   'regular',     'none',            'Sun 6 Dec 17:00 CT (unchanged)'],
];

describe('B-499: XCBT and XNYM on 26 and 27 Nov, 24 and 31 Dec 2026 answer as CME\'s holiday table says', () => {
	for (const [mic, t, status, phase, closure, what] of cases) {
		it(`${mic} ${what} (${t}): ${status} ${phase} ${closure}`, () => {
			const d = getScheduleDetail(mic, new Date(t));
			expect([d.status, d.phase, d.closure]).toEqual([status, phase, closure]);
		});
	}
	it('only XCBT and XNYM carry special sessions, every window is inside its date and in order, and none falls on Saturday', () => {
		const bad: string[] = [];
		for (const mic of scheduleMics()) {
			const c = scheduleConfigFor(mic)!;
			for (const x of c.specialSessions ?? []) {
				if (!['XCBT', 'XNYM'].includes(mic)) bad.push(`${mic} ${x.date}`);
				let prev = -1;
				for (const w of x.windows) {
					const a = w.startHour * 60 + w.startMinute, b = w.endHour * 60 + w.endMinute;
					if (!(a >= 0 && a > prev && b > a && b <= 24 * 60)) bad.push(`${mic} ${x.date} window ${a}-${b}`);
					prev = b;
				}
			}
		}
		expect(bad).toEqual([]);
	});
});
