CREATE TABLE archive_request_nonces (
  token_id uuid NOT NULL REFERENCES archive_access_tokens(id) ON DELETE CASCADE,
  nonce_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (token_id, nonce_hash)
);
--> statement-breakpoint
CREATE INDEX archive_request_nonces_expiry_idx ON archive_request_nonces(expires_at);
