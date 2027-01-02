-- Phase 1: payments, notifications, object-storage media, admin MFA and device tokens.
-- Replay-safe: every statement converges if the migration is run again.

-- ---------------------------------------------------------------------------
-- Admin MFA (TOTP) and short-lived step-up grants.
-- Secrets are AES-256-GCM encrypted in application code before storage.
-- ---------------------------------------------------------------------------
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_secret_encrypted TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enabled_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_updated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS admin_step_up_grants (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE admin_step_up_grants ADD COLUMN IF NOT EXISTS token_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS admin_step_up_token_hash
  ON admin_step_up_grants(token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS admin_step_up_user_expiry
  ON admin_step_up_grants(user_id, expires_at DESC);

-- ---------------------------------------------------------------------------
-- Market payments. Amounts are integer paise throughout.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS market_payments (
  id UUID PRIMARY KEY,
  job_id UUID NOT NULL REFERENCES market_jobs(id) ON DELETE CASCADE,
  payer_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  worker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay', 'mock')),
  status TEXT NOT NULL CHECK (status IN ('created','authorized','captured','failed','refunded','partially_refunded')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  fee_paise INTEGER NOT NULL DEFAULT 0 CHECK (fee_paise >= 0 AND fee_paise <= amount_paise),
  net_paise INTEGER NOT NULL CHECK (net_paise >= 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  provider_order_id TEXT UNIQUE,
  provider_payment_id TEXT UNIQUE,
  idempotency_key TEXT NOT NULL UNIQUE,
  failure_code TEXT,
  failure_message TEXT,
  authorized_at TIMESTAMPTZ,
  captured_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS market_payments_job ON market_payments(job_id, created_at DESC);
CREATE INDEX IF NOT EXISTS market_payments_payer ON market_payments(payer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS market_payments_worker_status
  ON market_payments(worker_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS market_payments_status_created
  ON market_payments(status, created_at DESC);

CREATE TABLE IF NOT EXISTS market_payment_events (
  id BIGSERIAL PRIMARY KEY,
  payment_id UUID REFERENCES market_payments(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  provider_event_id TEXT,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}',
  signature_valid BOOLEAN NOT NULL DEFAULT false,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS market_payment_events_provider_id
  ON market_payment_events(provider, provider_event_id)
  WHERE provider_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS market_payment_events_payment
  ON market_payment_events(payment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS market_payouts (
  id UUID PRIMARY KEY,
  worker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'mock' CHECK (provider IN ('razorpay', 'mock')),
  status TEXT NOT NULL CHECK (status IN ('queued','processing','processed','failed','reversed')),
  amount_paise INTEGER NOT NULL CHECK (amount_paise > 0),
  currency TEXT NOT NULL DEFAULT 'INR',
  provider_payout_id TEXT UNIQUE,
  failure_code TEXT,
  failure_message TEXT,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS market_payouts_worker_status
  ON market_payouts(worker_id, status, created_at DESC);

-- One captured job payment settles into exactly one payout credit row.
CREATE TABLE IF NOT EXISTS market_payout_credits (
  id UUID PRIMARY KEY,
  payout_id UUID REFERENCES market_payouts(id) ON DELETE CASCADE,
  payment_id UUID NOT NULL UNIQUE REFERENCES market_payments(id) ON DELETE CASCADE,
  worker_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS market_payout_credits_worker
  ON market_payout_credits(worker_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Durable notifications and Expo push device registrations.
-- Queue delivery is attempted here; rows remain the audit/retry source.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS user_devices (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('expo', 'web')),
  token TEXT NOT NULL,
  platform TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, provider, token)
);
CREATE INDEX IF NOT EXISTS user_devices_user ON user_devices(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  data JSONB NOT NULL DEFAULT '{}',
  channels TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','processing','sent','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  read_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A previously interrupted run may have created a narrower notifications
-- table before failing. Converge it before creating partial indexes.
-- Migration 001 also created notifications(id, user_id, channel, template,
-- status, external_reference, created_at, sent_at): converge that shape too.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS type TEXT NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS title TEXT NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS body TEXT NOT NULL DEFAULT '';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'notifications' AND column_name = 'channel') THEN
    ALTER TABLE notifications ALTER COLUMN channel DROP NOT NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'notifications' AND column_name = 'template') THEN
    ALTER TABLE notifications ALTER COLUMN template DROP NOT NULL;
  END IF;
END $$;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS channels TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'queued';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS notifications_user_recent
  ON notifications(user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS notifications_status_created
  ON notifications(status, created_at);
CREATE INDEX IF NOT EXISTS notifications_unread
  ON notifications(user_id, created_at DESC) WHERE read_at IS NULL;

-- ---------------------------------------------------------------------------
-- Object-storage references for market media. Existing bytea rows remain
-- readable until their storage migration is explicitly verified by media MD5.
-- ---------------------------------------------------------------------------
ALTER TABLE market_job_media ADD COLUMN IF NOT EXISTS storage_provider TEXT NOT NULL DEFAULT 'postgres';
ALTER TABLE market_job_media ADD COLUMN IF NOT EXISTS storage_key TEXT;
ALTER TABLE market_job_media ADD COLUMN IF NOT EXISTS storage_etag TEXT;
ALTER TABLE market_job_media ADD COLUMN IF NOT EXISTS byte_size INTEGER;
ALTER TABLE market_job_media ADD COLUMN IF NOT EXISTS content_md5 TEXT;
ALTER TABLE market_job_media ADD COLUMN IF NOT EXISTS migrated_at TIMESTAMPTZ;

UPDATE market_job_media
SET byte_size = octet_length(data)
WHERE byte_size IS NULL AND data IS NOT NULL;

CREATE INDEX IF NOT EXISTS market_job_media_storage_pending
  ON market_job_media(created_at) WHERE storage_key IS NULL;

-- Payment status is also mirrored on the job for fast feed reads.
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS payment_status TEXT;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS payment_id UUID REFERENCES market_payments(id);
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS paid_amount_paise INTEGER;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS paid_fee_paise INTEGER;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS paid_net_paise INTEGER;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'market_jobs'::regclass AND conname = 'market_jobs_payment_status_valid') THEN
    ALTER TABLE market_jobs ADD CONSTRAINT market_jobs_payment_status_valid
      CHECK (payment_status IS NULL OR payment_status IN ('created','authorized','captured','failed','refunded','partially_refunded'));
  END IF;
END $$;

-- Backfill only historically simulated local payments are intentionally not
-- represented here: Phase 0 demo rows were ephemeral and never real money.
