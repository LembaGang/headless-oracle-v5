-- Migration 0005 (chirindo_witness) — receipt batches tied to Bitcoin (witness spec v0.7)
--
-- Every ten minutes the witness puts the receipts that have no batch yet, at
-- most 100, into one RFC 6962 tree (up to three such batches while more are
-- waiting), signs a statement about its root and timestamps the statement's
-- SHA-256 with OpenTimestamps (witness-log/1, section 4).
--
-- witness_anchors and witness_anchor_leaves are insert-only and are written
-- together in one db.batch() transaction. The two primary keys carry the
-- guarantees: a batch number exists once, and a receipt is in one batch. The
-- loser of a race hits one of them and its whole transaction is rolled back.
-- witness_anchor_ots holds the timestamp proof, which changes as it is submitted
-- and then confirmed.
--
-- A leaf names its receipt by witness_checkpoints.checkpoint_sha256, the hash of
-- the stored checkpoint. That checkpoint contains the row's identity (kid,
-- session_id, count, last_entry_hash) and an identity is stored once, so no two
-- rows share it. witness_checkpoints itself is not changed and gets no new index.
--
-- Mirrors ensureWitnessAnchorSchema() in src/index.ts, which ensureWitnessSchema()
-- calls (IF NOT EXISTS throughout, so a repeat is a no-op).

CREATE TABLE IF NOT EXISTS witness_anchors (
  batch            INTEGER PRIMARY KEY CHECK (batch >= 1), -- from 1, no gaps
  statement        TEXT NOT NULL,     -- the exact signed bytes served and timestamped
  statement_sha256 TEXT NOT NULL,     -- sha256:<hex> of statement
  receipts         INTEGER NOT NULL,  -- leaves in this batch
  leaves           TEXT NOT NULL,     -- the leaf hashes in order, 64 hex characters each, no separator
  through_rowid    INTEGER NOT NULL,  -- every witness_checkpoints row up to this rowid has a batch
  created_at       TEXT NOT NULL      -- ISO 8601, as signed into the statement
);

CREATE TABLE IF NOT EXISTS witness_anchor_leaves (
  checkpoint_sha256 TEXT PRIMARY KEY, -- witness_checkpoints.checkpoint_sha256
  batch             INTEGER NOT NULL,
  leaf_index        INTEGER NOT NULL  -- from 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS witness_anchor_ots (
  batch           INTEGER PRIMARY KEY,
  status          TEXT NOT NULL,      -- 'failed' (no calendar holds it) | 'pending' | 'complete'
  proof           TEXT,               -- base64 of the .ots file, NULL while no calendar holds it
  bitcoin_heights TEXT NOT NULL,      -- JSON array: the height of the block whose merkle root the proof matched
  bitcoin_block_time TEXT,            -- that block's time as the explorer gave it, ISO 8601, NULL until complete
  created_at      TEXT NOT NULL,      -- the batch's created_at
  submitted_at    TEXT,               -- when a calendar first took it
  updated_at      TEXT NOT NULL,
  detail          TEXT                -- why the last submission failed, NULL otherwise
);

-- Open proofs only, so it stays small. A query uses it only if it repeats
-- `status != 'complete'`.
CREATE INDEX IF NOT EXISTS idx_witness_anchor_open ON witness_anchor_ots (status, batch) WHERE status != 'complete';
