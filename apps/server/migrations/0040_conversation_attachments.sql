CREATE TABLE conversation_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_key text NOT NULL,
  filename text NOT NULL,
  digest text NOT NULL,
  payload bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (octet_length(payload) BETWEEN 1 AND 16777216),
  CHECK (digest = encode(sha256(payload), 'hex')),
  UNIQUE (conversation_id, message_key, filename, digest)
);
