-- Repair partial 003 installations without changing the applied migration.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='request_offers'::regclass AND conname='offers_positive_price') THEN
    ALTER TABLE request_offers ADD CONSTRAINT offers_positive_price CHECK (price > 0 AND price <= 10000000);
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='request_offers'::regclass AND conname='offers_positive_eta') THEN
    ALTER TABLE request_offers ADD CONSTRAINT offers_positive_eta CHECK (eta_minutes IS NULL OR eta_minutes >= 0);
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='orders'::regclass AND conname='orders_valid_slot') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_valid_slot CHECK (
      (scheduled_start IS NULL AND scheduled_end IS NULL) OR
      (scheduled_start IS NOT NULL AND scheduled_end IS NOT NULL AND scheduled_end > scheduled_start));
  END IF;
END $$;

-- Existing rows keep their chronological ordering. New turns get a strict
-- sequence even if concurrent transactions start before acquiring the lock.
CREATE SEQUENCE IF NOT EXISTS messages_turn_seq;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS turn_sequence BIGINT DEFAULT nextval('messages_turn_seq');
ALTER TABLE messages ADD COLUMN IF NOT EXISTS client_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS messages_retry ON messages(conversation_id, client_key)
  WHERE client_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_recent ON messages(conversation_id, created_at DESC, turn_sequence DESC);
CREATE INDEX IF NOT EXISTS market_jobs_recent ON market_jobs(created_at DESC, id DESC);
