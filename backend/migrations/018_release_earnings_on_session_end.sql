-- Earnings rows are created after settlement. Release any older credits
-- that were waiting for the original slot end.
UPDATE provider_earnings SET release_at = LEAST(release_at, statement_timestamp())
WHERE released_at IS NULL;
