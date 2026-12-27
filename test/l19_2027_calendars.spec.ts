// L-19 (2026-12-27): the 2027 calendars three exchanges published after the
// checks of 2026-11-21, loaded so that their 2027 trading days answer OPEN or
// CLOSED instead of UNKNOWN (ruling R5 kept them UNKNOWN until an official
// calendar existed).
//
//   XNSE  NSE circular 173/2026 (NSE/CMTR/78111), 22 Dec 2026, "Trading holidays
//         for the calendar year 2027". NSE trades on Friday 1 Jan 2027.
//   XBSP  B3 "Calendário do mercado 2027" (holidays page, Portuguese edition).
//   XIST  Borsa Istanbul "Equity Market 2027 Holiday Schedule"; half days close at
//         12:30, the end of continuous trading on half days (trading-hours page).
//
// Every date here is in data/calendar-sources.json with its source; the B-498
// agreement test ties the two together. On origin/main before L-19 every 2027
// weekday at these venues answers UNKNOWN, so each CLOSED and OPEN case below
// fails there. XBOM and XDFM stay UNKNOWN: no official 2027 calendar of theirs
// could be read (see years_without_list in the source file). XSAU's 2027 list,
// the late opens, KRX's year-end and the NZX abbreviated days are in
// test/l19_late_open.spec.ts.
import { describe, it, expect } from 'vitest';
import { getScheduleStatus, getScheduleDetail } from '../src';

const at = (mic: string, utc: string) => getScheduleStatus(mic, new Date(utc)).status;

// [date, what, UTC instant mid-session on that date]
// IST = UTC+05:30 (11:00 IST = 05:30Z); TRT = UTC+03:00 (12:00 TRT = 09:00Z);
// BRT = UTC-03:00 (12:00 BRT = 15:00Z). None of the three observes DST.
const CLOSURES: Record<string, [string, string, string][]> = {
	XNSE: [
		['2027-01-26', 'Republic Day', '2027-01-26T05:30:00Z'],
		['2027-03-10', 'Id-Ul-Fitr (Ramadan Eid)', '2027-03-10T05:30:00Z'],
		['2027-03-22', 'Holi', '2027-03-22T05:30:00Z'],
		['2027-03-26', 'Good Friday', '2027-03-26T05:30:00Z'],
		['2027-04-14', 'Dr. Baba Saheb Ambedkar Jayanti', '2027-04-14T05:30:00Z'],
		['2027-04-15', 'Shri Ram Navami', '2027-04-15T05:30:00Z'],
		['2027-04-19', 'Shri Mahavir Jayanti', '2027-04-19T05:30:00Z'],
		['2027-05-17', 'Bakri Id', '2027-05-17T05:30:00Z'],
		['2027-06-16', 'Muharram', '2027-06-16T05:30:00Z'],
		['2027-10-29', 'Diwali Laxmi Pujan', '2027-10-29T05:30:00Z'],
	],
	XBSP: [
		['2027-01-01', 'Confraternizacao Universal', '2027-01-01T15:00:00Z'],
		['2027-02-08', 'Carnaval', '2027-02-08T15:00:00Z'],
		['2027-02-09', 'Carnaval', '2027-02-09T15:00:00Z'],
		['2027-03-26', 'Sexta-feira Santa', '2027-03-26T15:00:00Z'],
		['2027-04-21', 'Tiradentes', '2027-04-21T15:00:00Z'],
		['2027-05-27', 'Corpus Christi', '2027-05-27T15:00:00Z'],
		['2027-09-07', 'Independencia do Brasil', '2027-09-07T15:00:00Z'],
		['2027-10-12', 'Nossa Sra. Aparecida', '2027-10-12T15:00:00Z'],
		['2027-11-02', 'Finados', '2027-11-02T15:00:00Z'],
		['2027-11-15', 'Proclamacao da Republica', '2027-11-15T15:00:00Z'],
		['2027-12-24', 'Vespera de Natal, no trading session', '2027-12-24T15:00:00Z'],
		['2027-12-31', 'Expediente interno, no trading session', '2027-12-31T15:00:00Z'],
	],
	XIST: [
		['2027-01-01', "New Year's Day", '2027-01-01T09:00:00Z'],
		['2027-03-09', 'Ramadan Feast', '2027-03-09T09:00:00Z'],
		['2027-03-10', 'Ramadan Feast', '2027-03-10T09:00:00Z'],
		['2027-03-11', 'Ramadan Feast', '2027-03-11T09:00:00Z'],
		['2027-04-23', "National Sovereignty and Children's Day", '2027-04-23T09:00:00Z'],
		['2027-05-17', 'Eid Al-Adha', '2027-05-17T09:00:00Z'],
		['2027-05-18', 'Eid Al-Adha', '2027-05-18T09:00:00Z'],
		['2027-05-19', 'Eid Al-Adha / Commemoration of Ataturk, Youth and Sports Day', '2027-05-19T09:00:00Z'],
		['2027-07-15', 'Democracy and National Unity Day', '2027-07-15T09:00:00Z'],
		['2027-08-30', 'Victory Day', '2027-08-30T09:00:00Z'],
		['2027-10-29', 'Republic Day', '2027-10-29T09:00:00Z'],
	],
};

describe('L-19: every 2027 closure on the three new lists answers CLOSED, as a holiday', () => {
	for (const [mic, rows] of Object.entries(CLOSURES)) {
		for (const [date, what, utc] of rows) {
			it(`${mic} ${date} ${what}: CLOSED (holiday) mid-session`, () => {
				const d = getScheduleDetail(mic, new Date(utc));
				expect(d.status).toBe('CLOSED');
				expect(d.closure).toBe('holiday');
			});
		}
	}
});

describe('L-19: XIST 2027 half days close at 12:30 TRT', () => {
	for (const [date, what] of [['2027-03-08', 'Eve of Ramadan Feast'], ['2027-10-28', 'Eve of Republic Day']] as const) {
		it(`XIST ${date} ${what}: OPEN at 12:29, CLOSED (early close) at 12:30 and at 13:00 TRT`, () => {
			expect(at('XIST', `${date}T09:29:00Z`)).toBe('OPEN');
			const closed = getScheduleDetail('XIST', new Date(`${date}T09:30:00Z`));
			expect(closed.status).toBe('CLOSED');
			expect(closed.closure).toBe('early_close');
			expect(at('XIST', `${date}T10:00:00Z`)).toBe('CLOSED');
		});
	}
});

describe('L-19: ordinary 2027 trading days answer OPEN mid-session', () => {
	const cases: [string, string, string][] = [
		// NSE trades on Friday 1 Jan 2027: no row on circular 173/2026 names it.
		['XNSE', '2027-01-01T05:30:00Z', 'Fri 1 Jan 2027 11:00 IST (no NSE holiday that day)'],
		['XNSE', '2027-01-13T05:30:00Z', 'Wed 13 Jan 2027 11:00 IST'],
		['XNSE', '2027-07-05T08:00:00Z', 'Mon 5 Jul 2027 13:30 IST'],
		['XBSP', '2027-01-13T15:00:00Z', 'Wed 13 Jan 2027 12:00 BRT'],
		['XBSP', '2027-03-02T17:00:00Z', 'Tue 2 Mar 2027 14:00 BRT'],
		['XIST', '2027-01-13T09:00:00Z', 'Wed 13 Jan 2027 12:00 TRT'],
		['XIST', '2027-06-02T12:00:00Z', 'Wed 2 Jun 2027 15:00 TRT'],
	];
	for (const [mic, utc, what] of cases) {
		it(`${mic} ${what}: OPEN`, () => {
			expect(at(mic, utc)).toBe('OPEN');
		});
	}
});

describe('L-19: XNSE on Friday 1 Jan 2027, the first 2027 trading day, around the open', () => {
	it('09:14 IST CLOSED (pre-open), 09:15 IST OPEN, 15:29 IST OPEN, 15:30 IST CLOSED', () => {
		expect(getScheduleDetail('XNSE', new Date('2027-01-01T03:44:00Z')).phase).toBe('pre_open');
		expect(at('XNSE', '2027-01-01T03:44:00Z')).toBe('CLOSED');
		expect(at('XNSE', '2027-01-01T03:45:00Z')).toBe('OPEN');
		expect(at('XNSE', '2027-01-01T09:59:00Z')).toBe('OPEN');
		expect(at('XNSE', '2027-01-01T10:00:00Z')).toBe('CLOSED');
	});
});

describe('L-19: the two venues whose official 2027 calendar could not be read stay UNKNOWN on 2027 trading days (ruling R5)', () => {
	const cases: [string, string, string][] = [
		['XBOM', '2027-01-01T05:30:00Z', 'Fri 1 Jan 2027 11:00 IST'],
		['XDFM', '2027-01-04T07:00:00Z', 'Mon 4 Jan 2027 11:00 GST'],
	];
	for (const [mic, utc, what] of cases) {
		it(`${mic} ${what}: UNKNOWN (NO_HOLIDAY_DATA_FOR_YEAR)`, () => {
			const r = getScheduleStatus(mic, new Date(utc));
			expect(r.status).toBe('UNKNOWN');
			expect(r.reason).toBe('NO_HOLIDAY_DATA_FOR_YEAR');
		});
	}
});
