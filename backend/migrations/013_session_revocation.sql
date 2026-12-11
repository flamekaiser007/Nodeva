ALTER TABLE users ADD COLUMN session_version integer NOT NULL DEFAULT 0;

CREATE TABLE revoked_sessions (
    token_hash text PRIMARY KEY,
    expires_at timestamptz NOT NULL
);

CREATE INDEX revoked_sessions_expiry_idx ON revoked_sessions (expires_at);
