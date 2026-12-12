-- Fail migration rather than silently discard pre-existing duplicates.
CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE UNIQUE INDEX IF NOT EXISTS provider_profiles_user_unique ON provider_profiles(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS orders_request_unique ON orders(request_id);
CREATE UNIQUE INDEX IF NOT EXISTS offers_provider_request_unique ON request_offers(request_id, provider_id);
ALTER TABLE provider_profiles ADD COLUMN IF NOT EXISTS city TEXT NOT NULL DEFAULT 'Bengaluru';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_start TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_end TIMESTAMPTZ;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_provider_slot_exclusion') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_provider_slot_exclusion
      EXCLUDE USING gist (provider_id WITH =, tstzrange(scheduled_start, scheduled_end, '[)') WITH &&)
      WHERE (scheduled_start IS NOT NULL AND status IN ('confirmed','preparing','in_progress','disputed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_valid_slot') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_valid_slot CHECK
      ((scheduled_start IS NULL AND scheduled_end IS NULL) OR
       (scheduled_start IS NOT NULL AND scheduled_end IS NOT NULL AND scheduled_end > scheduled_start));
    ALTER TABLE request_offers ADD CONSTRAINT offers_positive_price CHECK (price > 0 AND price <= 10000000);
    ALTER TABLE request_offers ADD CONSTRAINT offers_positive_eta CHECK (eta_minutes IS NULL OR eta_minutes >= 0);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS request_events (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  request_id UUID NOT NULL REFERENCES requests(id),
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS order_id UUID REFERENCES orders(id);
