# GitHub billing-hold fixtures (L-04, rule R455)

The annotation messages are recorded: both texts are quoted verbatim from the
check-run annotations API output in `CC_REPORT_2026-12-16_actions-failures.md`
(16 Dec 2026), which read `gh api repos/LembaGang/<repo>/check-runs/<job_id>/annotations`
for every blocked job.

- `annotations_billing.json`: the message on every job of ho-mailwatch,
  m1-xagent-card and adw-platform that GitHub did not start (for example
  ho-mailwatch run 49717018600, job 153151133316).
- `annotations_exit_code.json`: the message on ho-radar run 49718695909, a job
  that ran and failed for another reason.

The run, job and the other annotation fields (path, lines, level) were not in
the report. They are filled from GitHub's documented response shapes, with the
run and job ids the report names; the watchdog reads only the run's id, status
and conclusion, each job's id and conclusion, and each annotation's message.
