-- The existing digest check covers every legacy payload. Keep IDs, timestamps
-- and message identities stable, including attachments in the recycle bin.
LOCK TABLE conversation_attachments IN ACCESS EXCLUSIVE MODE;
CREATE TABLE attachment_blobs (
  digest text PRIMARY KEY CHECK (digest ~ '^[a-f0-9]{64}$'),
  byte_size integer NOT NULL CHECK (byte_size BETWEEN 1 AND 536870912),
  link_count integer NOT NULL DEFAULT 0 CHECK (link_count >= 0)
);
CREATE TABLE attachment_parts (
  digest text NOT NULL REFERENCES attachment_blobs(digest) ON DELETE CASCADE,
  part integer NOT NULL CHECK (part BETWEEN 0 AND 127),
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 33554432),
  part_hash text NOT NULL CHECK (part_hash = encode(sha256(payload),'hex')),
  PRIMARY KEY (digest, part)
);
INSERT INTO attachment_blobs(digest,byte_size,link_count)
  SELECT digest,max(octet_length(payload)),count(*) FROM conversation_attachments GROUP BY digest;
INSERT INTO attachment_parts(digest,part,payload,part_hash)
  SELECT DISTINCT ON (digest) digest,0,payload,digest FROM conversation_attachments ORDER BY digest;
-- Force a heap rewrite while removing the old bytea column so PostgreSQL can
-- release its old TOAST storage in the same migration. Retain the original
-- relation, access grants, identity constraint and foreign keys.
ALTER TABLE conversation_attachments
  DROP COLUMN payload,
  ALTER COLUMN digest TYPE text USING lower(digest);
ALTER TABLE conversation_attachments ADD FOREIGN KEY(digest) REFERENCES attachment_blobs(digest);
CREATE INDEX conversation_attachments_digest_idx ON conversation_attachments(digest);

-- Row locks on the content counter serialize concurrent last-unlink/new-link
-- operations. A rollback also undoes the counter and all chunk changes.
CREATE FUNCTION track_attachment_links() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.digest = NEW.digest THEN RETURN NEW; END IF;
  IF TG_OP <> 'DELETE' THEN
    UPDATE attachment_blobs SET link_count=link_count+1 WHERE digest=NEW.digest;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing attachment content'; END IF;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    UPDATE attachment_blobs SET link_count=link_count-1 WHERE digest=OLD.digest;
    DELETE FROM attachment_blobs WHERE digest=OLD.digest AND link_count=0;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER attachment_link_count AFTER INSERT OR DELETE OR UPDATE OF digest ON conversation_attachments
  FOR EACH ROW EXECUTE FUNCTION track_attachment_links();

-- Incomplete uploads are transient, inaccessible to readers and excluded
-- from application backups. Each authenticated uploader owns its own parts.
CREATE UNLOGGED TABLE attachment_upload_parts (
  actor text NOT NULL,
  digest text NOT NULL,
  part integer NOT NULL CHECK (part BETWEEN 0 AND 127),
  payload bytea NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 4194304),
  touched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor,digest,part)
);
CREATE INDEX attachment_upload_age_idx ON attachment_upload_parts(touched_at);
