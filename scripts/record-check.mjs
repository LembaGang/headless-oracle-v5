// H6: the daily-record freshness rule the health check applies to GET /record.
// Pure, no I/O, so the unit suite can run it against mutated bodies. The worker
// imports recordExpectedNewestDate too, for /record's expected_newest_date, so
// the public index and every check of it follow one rule.
//
// L-12 (lesson R362): the rule is build-aware. Yesterday's record is built by
// the 0 9 * * * job, so until then the newest record is the day before
// yesterday's, and a test that compares the newest date with yesterday's is
// false every day from 00:00 UTC until the build (a deploy check that crossed
// midnight would have rolled back a good worker). So:
// - from 10:00 UTC (an hour after the build) the record owed is yesterday's;
//   before 10:00 it is the day before yesterday's;
// - the newest record must be the owed day's, or yesterday's once it is built;
// - the owed day must have no failed step, and the newest record must not be
//   marked late.
// Returns the problems found; empty means healthy.

export const RECORD_CHECK_FROM_UTC_HOUR = 10;
// The first day a record is owed for. The job was deployed 2026-10-09 after
// that day's cron, and no master key was available to trigger it, so the
// 2026-10-10 cron builds the first record (D = 2026-10-09). Before that no
// day is owed; from it on, every day is.
export const RECORD_CHECK_FIRST_DAY = '2026-10-09';

function utcDayBefore(now, days) {
	const d = new Date(now);
	d.setUTCDate(d.getUTCDate() - days);
	return d.toISOString().slice(0, 10);
}

// The newest day a record is owed for at `now`.
export function recordOwedDate(now = new Date()) {
	return utcDayBefore(now, now.getUTCHours() < RECORD_CHECK_FROM_UTC_HOUR ? 2 : 1);
}

// The date /record should name as newest at `now`, given the date it does name:
// yesterday once yesterday's record is built, otherwise the owed day.
export function recordExpectedNewestDate(now, newestDate) {
	const yesterday = utcDayBefore(now, 1);
	return newestDate === yesterday ? yesterday : recordOwedDate(now);
}

export function recordProblems(body, now = new Date(), firstDay = RECORD_CHECK_FIRST_DAY) {
	const owed = recordOwedDate(now);
	if (owed < firstDay) return [];
	if (typeof body !== 'object' || body === null) return ['GET /record did not return a JSON object'];
	const problems = [];
	const newest = body.newest && typeof body.newest === 'object' ? body.newest : null;
	const newestDate = newest ? newest.date : null;
	const expected = recordExpectedNewestDate(now, newestDate);
	if (newestDate !== expected) problems.push(`newest record is ${newestDate ?? 'none'}, expected ${expected}`);
	else if (newest.late === true) problems.push(`newest record ${newestDate} was built late`);
	if (!Array.isArray(body.failed_steps)) {
		problems.push('failed_steps is missing');
	} else {
		for (const f of body.failed_steps) {
			if (f && f.date === owed) problems.push(`failed step for ${owed}: ${f.step}: ${f.message}`);
		}
	}
	return problems;
}
