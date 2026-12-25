ALTER TABLE jobs ADD COLUMN provider_stopped BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE compute_nodes
  ADD COLUMN disconnected_at TIMESTAMPTZ,
  ADD COLUMN disconnect_warnings INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reservations ADD COLUMN listing_retired_at TIMESTAMPTZ;
