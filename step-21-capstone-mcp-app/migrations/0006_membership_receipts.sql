CREATE TABLE membership_receipts (
  org_id TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  PRIMARY KEY (org_id, operation_key)
);
-- A failed assertion aborts the D1 batch. Successful assertions leave no rows.
CREATE TABLE membership_batch_assertion (ok INTEGER NOT NULL CHECK (ok = 1));
CREATE TRIGGER clear_membership_assertion AFTER INSERT ON membership_batch_assertion
BEGIN
  DELETE FROM membership_batch_assertion WHERE rowid = NEW.rowid;
END;
