/* Read only. Before the first deploy of witness-spec/0.7: does the live store hold any
   session that starts with "wl" and a digit? No row in the answer means none does.
   Prints counts and dates, never a session's name. By hand, in Git Bash:
     node scripts/wrangler-guarded.mjs d1 execute chirindo_witness --remote --command "$(cat scripts/witness-log-sessions.sql)"
   (No comment may start with dashes: wrangler would read the text as an option.) */
SELECT
	CASE WHEN length(session_id) = 47 AND session_id GLOB 'wl1-*' AND substr(session_id, 5) NOT GLOB '*[^A-Za-z0-9_-]*'
		AND substr(session_id, 47) GLOB '[AEIMQUYcgkosw048]' THEN 'accepted by 0.7' ELSE 'refused by 0.7' END AS shape,
	COUNT(*) AS receipts, COUNT(DISTINCT kid || '/' || session_id) AS logs, MIN(received_at) AS oldest, MAX(received_at) AS newest
FROM witness_checkpoints WHERE session_id GLOB 'wl[0-9]*' GROUP BY shape;
