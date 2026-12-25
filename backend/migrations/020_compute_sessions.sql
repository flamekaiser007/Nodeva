-- Preserve the quoted window for history. Once settled, the session no
-- longer owns the unused portion of that window.
ALTER TABLE reservations DROP CONSTRAINT reservations_node_id_slot_excl;
ALTER TABLE reservations ADD CONSTRAINT reservations_node_id_slot_excl
  EXCLUDE USING gist (node_id WITH =, slot WITH &&)
  WHERE (status IN ('held','confirmed','running'));

ALTER TABLE jobs ADD COLUMN slot_retained boolean NOT NULL DEFAULT false;
