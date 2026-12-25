-- Only bookings confirmed under the new policy can settle automatically
-- without a job. Historical no-shows require their original terms.
ALTER TABLE reservations ADD COLUMN settle_at_slot_end boolean NOT NULL DEFAULT false;
CREATE INDEX reservations_due_at_end ON reservations (upper(slot))
  WHERE status = 'confirmed' AND settle_at_slot_end;

-- One claim on the remaining customer escrow per settled reservation.
CREATE TABLE provider_earnings (
  reservation_id uuid PRIMARY KEY REFERENCES reservations (reservation_id),
  provider_id uuid NOT NULL REFERENCES providers (provider_id),
  charge_paise bigint NOT NULL CHECK (charge_paise > 0),
  provider_paise bigint NOT NULL CHECK (provider_paise BETWEEN 0 AND charge_paise),
  release_at timestamptz NOT NULL,
  released_at timestamptz CHECK (released_at >= release_at)
);
CREATE INDEX provider_earnings_due ON provider_earnings (release_at) WHERE released_at IS NULL;
CREATE INDEX provider_earnings_pending ON provider_earnings (provider_id) WHERE released_at IS NULL;

ALTER TABLE ledger_transactions DROP CONSTRAINT ledger_transactions_kind_check;
ALTER TABLE ledger_transactions ADD CONSTRAINT ledger_transactions_kind_check
  CHECK (kind IN ('authorize','capture','settle','refund','payout','release_earnings'));
