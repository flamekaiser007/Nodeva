ALTER TABLE jobs ADD COLUMN cancel_requested_at timestamptz;
CREATE INDEX jobs_pending_cancellation_idx ON jobs (cancel_requested_at)
  WHERE cancel_requested_at IS NOT NULL AND status IN ('starting', 'running');
