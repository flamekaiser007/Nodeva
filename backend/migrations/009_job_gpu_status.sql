BEGIN;

ALTER TABLE jobs
    ADD COLUMN gpu_requested BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN gpu_attached BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN gpu_model TEXT,
    ADD COLUMN gpu_attached_at TIMESTAMPTZ;

COMMIT;
