ALTER TABLE devices ADD COLUMN IF NOT EXISTS outbox_count integer,
  ADD COLUMN IF NOT EXISTS adapter_health jsonb;
