ALTER TABLE membership_receipts ADD COLUMN replay_until INTEGER NOT NULL DEFAULT 0;
-- Legacy receipts remain irreversible tombstones.
UPDATE membership_receipts SET result_json='{}';
CREATE INDEX membership_receipt_expiry ON membership_receipts(replay_until) WHERE replay_until>0;
