# GitHub billing-hold fixtures (L-04, rule R455)

## What the watchdog reads now (L-04b, 21 Dec 2026)

The watchdog token is a fine-grained token, and GitHub offers fine-grained
tokens no Checks permission, so it cannot read check-run annotations. L-04b
reads only the run and its jobs (Actions: read). A run is labelled
blocked_on_billing only when it failed and every non-skipped job on it shows
the shape GitHub gives a job it never started: conclusion `failure`, no steps,
no runner (`runner_id` 0 or null, `runner_name` empty or null), and done
within 60 seconds from its start time to its completion time.

- `adw-platform_jobs_2026-12-16.json`: real jobs API output for adw-platform
  run 49870965871 (16 Dec 2026, during the billing hold). The first job failed
  with no steps, `runner_id` 0 and `runner_name` "" in 3 seconds; the second
  was skipped.
- `adw-platform_jobs_ran_and_failed.json`: real jobs API output for
  adw-platform run 50258801543 (18 Dec 2026, after billing was fixed). Both
  jobs had runners and ran their steps, then failed. Note that
  `runner_group_id` is 0 here too, which is why the watchdog does not use it.

In both files the job names are replaced with `job-1` and `job-2` and the step
names are removed, because adw-platform is a private repository. Nothing the
watchdog reads was changed.

- `ho-mailwatch_runs_newest.json` and `ho-mailwatch_jobs.json`: run 49717018600
  and job 153151133316 (16 Dec 2026), filled from GitHub's documented response
  shapes with the ids the 16 Dec report names (`runner_id` and `runner_name`
  null rather than 0 and "", so both forms are covered).

## Historical (no longer read by any test)

`annotations_billing.json` and `annotations_exit_code.json` hold the
check-run annotation messages quoted verbatim in
`CC_REPORT_2026-12-16_actions-failures.md` (16 Dec 2026). L-04 first read
these annotations; they are kept as the record of what GitHub said about the
billing hold.
