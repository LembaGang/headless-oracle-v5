/* After a theft of the witness's key, and only when scripts/witness-batch-check.mjs says that a
   batch does not pass: OPERATOR_RUNBOOK.md section 12. Put the last batch that passes in place
   of LAST_GENUINE. The later ones are kept in witness_anchors_set_aside, and the receipts in
   them get a batch of the new key. */
CREATE TABLE IF NOT EXISTS witness_anchors_set_aside AS SELECT * FROM witness_anchors WHERE 0;
INSERT INTO witness_anchors_set_aside SELECT * FROM witness_anchors WHERE batch > LAST_GENUINE;
DELETE FROM witness_anchor_ots WHERE batch > LAST_GENUINE;
DELETE FROM witness_anchor_leaves WHERE batch > LAST_GENUINE;
DELETE FROM witness_anchors WHERE batch > LAST_GENUINE;
