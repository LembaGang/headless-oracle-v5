-- 0006: changes of the witness's own signing key (witness-spec/0.7, keys.handover).
-- Insert-only, one signed statement per sequence. Empty until the first change of key.
-- The worker creates it on first use as well (ensureWitnessSchema); keep them in step.
CREATE TABLE IF NOT EXISTS witness_handovers (
	sequence   INTEGER PRIMARY KEY CHECK (sequence >= 1),
	statement  TEXT NOT NULL,
	created_at TEXT NOT NULL
);
