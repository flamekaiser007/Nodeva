ALTER TABLE reservations
    ADD COLUMN idle_release_at TIMESTAMPTZ,
    ADD COLUMN idle_released_at TIMESTAMPTZ;

CREATE INDEX reservations_idle_release_due
    ON reservations (idle_release_at)
    WHERE status = 'confirmed' AND idle_release_at IS NOT NULL;
