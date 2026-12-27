// L-19, late-open extension (2026-12-27): days on which an exchange's hours
// change for one date, each read from the exchange's own page or notice.
//
//   XBSP  Ash Wednesday opens at 13:00 ("A negociação e o registro terão início
//         às 13h", B3 Calendário do mercado 2026 and 2027): a per-date late open.
//   XKRX  31 Dec 2026 and 31 Dec 2027 are KRX "End of Year Holiday" days (KRX's
//         own holiday table). Mon 4 Jan 2027: KRX says trading hours are
//         "temporarily adjusted" but the hours are in an attachment that could
//         not be read, so the day answers UNKNOWN (HOURS_NOT_CONFIRMED_FOR_DATE).
//   XNZE  24 and 31 Dec 2026 close at 13:30 (NZX announcement 484967); 24 and
//         31 Dec 2027 are abbreviated with no published time, so UNKNOWN.
//   XSAU  the Saudi Exchange's own 2027 holiday calendar.
//   XNSE  Muhurat on 29 Oct 2027 has no published time; the day is a listed
//         holiday and answers CLOSED, never OPEN.
//
// On origin/main (972fffb, deployed) and on 831e72a every OPEN/CLOSED below that
// differs from the old answer is marked "(was ...)"; the test fails there.
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, it, expect, vi, afterEach } from 'vitest';
import worker, { getScheduleStatus, getScheduleDetail, edgeCaseCount, clearOverrideCache } from '../src';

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

// BRT = UTC-03:00 (no DST since 2019), KST = UTC+09:00, NZDT = UTC+13:00 (Dec),
// AST = UTC+03:00, IST = UTC+05:30.

describe('L-19: B3 (XBSP) Ash Wednesday opens at 13:00', () => {
	for (const [date, y] of [['2027-02-10', '2027'], ['2026-02-18', '2026']] as const) {
		it(`${date}: 12:59 BRT CLOSED (pre_open, outside_hours), 13:00 BRT OPEN (was ${y === '2027' ? 'UNKNOWN' : 'OPEN'} at 12:59)`, () => {
			const before = getScheduleDetail('XBSP', new Date(`${date}T15:59:00Z`));
			expect(before.status).toBe('CLOSED');
			expect(before.phase).toBe('pre_open');
			expect(before.closure).toBe('outside_hours');
			expect(at('XBSP', `${date}T16:00:00Z`)).toBe('OPEN');
		});
		it(`${date}: 10:00 BRT (the normal open) CLOSED, 17:54 OPEN, 17:55 CLOSED (normal close kept)`, () => {
			expect(at('XBSP', `${date}T13:00:00Z`)).toBe('CLOSED');
			expect(at('XBSP', `${date}T20:54:00Z`)).toBe('OPEN');
			expect(at('XBSP', `${date}T20:55:00Z`)).toBe('CLOSED');
		});
	}
	it('the day after Ash Wednesday 2027 opens at 10:00 again', () => {
		expect(at('XBSP', '2027-02-11T12:59:00Z')).toBe('CLOSED');
		expect(at('XBSP', '2027-02-11T13:00:00Z')).toBe('OPEN');
	});
	it('/v5/schedule on Ash Wednesday 2027 morning gives next_open 13:00 BRT (16:00Z), not 10:00', async () => {
		vi.setSystemTime(new Date('2027-02-10T12:00:00Z')); // 09:00 BRT
		const b = await (await call('/v5/schedule?mic=XBSP')).json() as Record<string, unknown>;
		expect(b.current_status).toBe('CLOSED');
		expect(b.next_open).toBe('2027-02-10T16:00:00.000Z');
		expect(b.next_close).toBe('2027-02-10T20:55:00.000Z');
	});
});

describe('L-19: KRX (XKRX) year-end holidays, from KRX\'s own holiday table', () => {
	it('Thu 31 Dec 2026 09:30 and 14:00 KST: CLOSED, holiday (was OPEN on origin/main 972fffb, which is deployed)', () => {
		for (const t of ['2026-12-31T00:30:00Z', '2026-12-31T05:00:00Z']) {
			const d = getScheduleDetail('XKRX', new Date(t));
			expect(d.status).toBe('CLOSED');
			expect(d.closure).toBe('holiday');
		}
	});
	it('Fri 31 Dec 2027 10:00 KST: CLOSED (was OPEN)', () => {
		expect(at('XKRX', '2027-12-31T01:00:00Z')).toBe('CLOSED');
	});
	it('Wed 30 Dec 2026 10:00 KST, the last 2026 trading day: OPEN (unchanged)', () => {
		expect(at('XKRX', '2026-12-30T01:00:00Z')).toBe('OPEN');
	});
});

describe('L-19: KRX (XKRX) Mon 4 Jan 2027, hours changed but not read: UNKNOWN all day, never OPEN', () => {
	const instants: [string, string][] = [
		['2027-01-03T23:59:00Z', '08:59 KST'],
		['2027-01-04T00:00:00Z', '09:00 KST, the normal open (was OPEN)'],
		['2027-01-04T00:59:00Z', '09:59 KST (was OPEN)'],
		['2027-01-04T01:00:00Z', '10:00 KST (was OPEN)'],
		['2027-01-04T06:29:00Z', '15:29 KST (was OPEN)'],
		['2027-01-04T07:00:00Z', '16:00 KST'],
	];
	for (const [t, what] of instants) {
		it(`${what}: UNKNOWN (HOURS_NOT_CONFIRMED_FOR_DATE)`, () => {
			const r = st('XKRX', t);
			expect(r.status).toBe('UNKNOWN');
			expect(r.reason).toBe('HOURS_NOT_CONFIRMED_FOR_DATE');
			expect(getScheduleDetail('XKRX', new Date(t)).closure).toBe('calendar_unavailable');
		});
	}
	it('Tue 5 Jan 2027: 08:59 CLOSED, 09:00 OPEN (normal hours)', () => {
		expect(at('XKRX', '2027-01-04T23:59:00Z')).toBe('CLOSED');
		expect(at('XKRX', '2027-01-05T00:00:00Z')).toBe('OPEN');
	});
	it('the signed receipt on 4 Jan 2027 says UNKNOWN with coverage.unknown_reason HOURS_NOT_CONFIRMED_FOR_DATE', async () => {
		vi.setSystemTime(new Date('2027-01-04T01:30:00Z'));
		const r = (await (await call('/v5/demo?mic=XKRX')).json() as { receipt: Record<string, string> }).receipt;
		expect(r.status).toBe('UNKNOWN');
		expect(JSON.parse(r.coverage).unknown_reason).toBe('HOURS_NOT_CONFIRMED_FOR_DATE');
	});
	it('/v5/schedule after the last 2026 session gives no next_open (the next session, 4 Jan, is not confirmed): null, fail closed', async () => {
		vi.setSystemTime(new Date('2026-12-30T07:00:00Z')); // Wed 30 Dec 16:00 KST
		const b = await (await call('/v5/schedule?mic=XKRX')).json() as Record<string, unknown>;
		expect(b.next_open).toBeNull();
		expect(b.next_close).toBeNull();
	});
	it('/v5/schedule before the 30 Dec session still gives it: 09:00 KST', async () => {
		vi.setSystemTime(new Date('2026-12-29T07:00:00Z')); // Tue 29 Dec 16:00 KST
		const b = await (await call('/v5/schedule?mic=XKRX')).json() as Record<string, unknown>;
		expect(b.next_open).toBe('2026-12-30T00:00:00.000Z');
	});
});

describe('L-19: NZX (XNZE) abbreviated trading days', () => {
	for (const date of ['2026-12-24', '2026-12-31']) {
		const prev = new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
		it(`${date}: 13:29 NZDT OPEN, 13:30 NZDT CLOSED (early_close) (was OPEN to 16:45)`, () => {
			expect(at('XNZE', `${prev}T23:00:00Z`)).toBe('OPEN'); // 12:00 NZDT
			expect(at('XNZE', `${date}T00:29:00Z`)).toBe('OPEN');
			const d = getScheduleDetail('XNZE', new Date(`${date}T00:30:00Z`));
			expect(d.status).toBe('CLOSED');
			expect(d.closure).toBe('early_close');
		});
	}
	for (const date of ['2027-12-24', '2027-12-31']) {
		const prev = new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
		it(`${date}: abbreviated with no published time: UNKNOWN at 11:00 and 15:00 NZDT (was OPEN)`, () => {
			expect(st('XNZE', `${prev}T22:00:00Z`).reason).toBe('HOURS_NOT_CONFIRMED_FOR_DATE');
			expect(st('XNZE', `${date}T02:00:00Z`).reason).toBe('HOURS_NOT_CONFIRMED_FOR_DATE');
		});
	}
});

describe('L-19: Saudi Exchange (XSAU) 2027, from its own holiday calendar', () => {
	const closures: [string, string][] = [
		['2027-02-22', 'Founding Day'],
		['2027-03-07', 'Eid Al Fiter'], ['2027-03-08', 'Eid Al Fiter'], ['2027-03-09', 'Eid Al Fiter'], ['2027-03-10', 'Eid Al Fiter'], ['2027-03-11', 'Eid Al Fiter'],
		['2027-05-16', 'Eid Al Adha'], ['2027-05-17', 'Eid Al Adha'], ['2027-05-18', 'Eid Al Adha'], ['2027-05-19', 'Eid Al Adha'], ['2027-05-20', 'Eid Al Adha'],
		['2027-09-23', 'National Day'],
	];
	for (const [date, what] of closures) {
		it(`${date} ${what} 11:00 AST: CLOSED (was UNKNOWN)`, () => {
			expect(at('XSAU', `${date}T08:00:00Z`)).toBe('CLOSED');
		});
	}
	const open: [string, string][] = [
		['2027-03-04', 'Thu 4 Mar, the last trading day before Eid Al Fiter'],
		['2027-03-14', 'Sun 14 Mar, trading resumes after Eid Al Fiter'],
		['2027-05-13', 'Thu 13 May, the last trading day before Eid Al Adha'],
		['2027-05-23', 'Sun 23 May, trading resumes after Eid Al Adha'],
		['2027-01-03', 'Sun 3 Jan, an ordinary trading day'],
		['2027-06-15', 'Tue 15 Jun, an ordinary trading day'],
	];
	for (const [date, what] of open) {
		it(`${what} 11:00 AST: OPEN (was UNKNOWN)`, () => {
			expect(at('XSAU', `${date}T08:00:00Z`)).toBe('OPEN');
		});
	}
	it('Fri 5 Mar and Sat 6 Mar 2027: CLOSED, its weekend', () => {
		expect(getScheduleDetail('XSAU', new Date('2027-03-05T08:00:00Z')).closure).toBe('weekend');
		expect(getScheduleDetail('XSAU', new Date('2027-03-06T08:00:00Z')).closure).toBe('weekend');
	});
});

describe('L-19: NSE (XNSE) Muhurat on 29 Oct 2027 (time unpublished) is never OPEN', () => {
	it('every quarter hour of 29 Oct 2027 IST answers CLOSED (holiday); none answers OPEN', () => {
		const seen = new Set<string>();
		for (let m = 0; m < 24 * 60; m += 15) {
			const t = new Date(Date.parse('2027-10-28T18:30:00Z') + m * 60000); // 00:00 IST onward
			const d = getScheduleDetail('XNSE', t);
			seen.add(`${d.status}/${d.closure}`);
		}
		expect([...seen]).toEqual(['CLOSED/holiday']);
	});
});

describe('L-19: the edge-case counter counts late opens with early closes', () => {
	it('2026: halfDays = 25 early closes before L-19 + 2 NZX abbreviated days + 1 B3 late open + 1 SGX half day (16 Feb, final pass) = 29', () => {
		expect(edgeCaseCount(2026).halfDays).toBe(29);
	});
});
