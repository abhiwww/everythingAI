-- Production hardening for Bengaluru launch (Phase 0).
-- Safe to replay: every statement is guarded so partial upgrades converge.

-- ---------------------------------------------------------------------------
-- Accounts: phone-first sign-in, passwordless accounts, lockout state.
-- ---------------------------------------------------------------------------
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS users_phone_unique ON users(phone) WHERE phone IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Rotating refresh tokens. Only SHA-256 hashes are stored.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id UUID NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  replaced_by UUID,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refresh_tokens_family ON refresh_tokens(family_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_user ON refresh_tokens(user_id, expires_at);

-- ---------------------------------------------------------------------------
-- Phone OTP challenges (hashed, short-lived, attempt limited).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS phone_verifications (
  id UUID PRIMARY KEY,
  phone TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'login',
  code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  consumed_at TIMESTAMPTZ,
  ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS phone_verifications_lookup
  ON phone_verifications(phone, purpose, created_at DESC);

-- ---------------------------------------------------------------------------
-- Marketplace workers mirrored into indexed columns for SQL matching.
-- `profile` remains the API document so existing clients are unchanged.
-- ---------------------------------------------------------------------------
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS area TEXT;
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS skills TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS revision UUID;
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS reviewed_by UUID REFERENCES users(id);
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE market_workers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

UPDATE market_workers w SET
  name = COALESCE(w.name, w.profile->>'name'),
  area = COALESCE(w.area, w.profile->>'area'),
  skills = CASE
    WHEN cardinality(w.skills) = 0 AND jsonb_typeof(w.profile->'skills') = 'array'
      THEN ARRAY(SELECT jsonb_array_elements_text(w.profile->'skills'))
    ELSE w.skills
  END,
  verified = COALESCE((w.profile->>'verified')::boolean, w.verified),
  revision = COALESCE(w.revision, NULLIF(w.profile->>'revision', '')::uuid)
WHERE w.name IS NULL OR w.area IS NULL OR cardinality(w.skills) = 0 OR w.revision IS NULL;

UPDATE market_workers w SET lat = a.lat, lng = a.lng
FROM (VALUES
  ('Indiranagar', 12.9784, 77.6408), ('Koramangala', 12.9352, 77.6245),
  ('HSR Layout', 12.9116, 77.6389), ('Whitefield', 12.9698, 77.75),
  ('Hebbal Kempapura', 13.054, 77.601), ('Hebbal', 13.035, 77.597),
  ('MG Road', 12.9748, 77.6034), ('Jayanagar', 12.93, 77.583),
  ('JP Nagar', 12.907, 77.585), ('Malleshwaram', 13.003, 77.57),
  ('Marathahalli', 12.959, 77.697), ('Electronic City', 12.845, 77.66),
  ('Yelahanka', 13.1, 77.596), ('Bellandur', 12.93, 77.678),
  ('BTM', 12.916, 77.61), ('Rajajinagar', 12.99, 77.55),
  ('Banashankari', 12.925, 77.547), ('RT Nagar', 13.024, 77.594),
  ('Nagawara', 13.044, 77.625), ('Devanahalli', 13.2468, 77.7138),
  ('Doddaballapur', 13.2927, 77.5389), ('Chikkaballapur', 13.4355, 77.7315),
  ('Kolar', 13.1362, 78.1292), ('Tumakuru', 13.3379, 77.1173),
  ('Ramanagara', 12.7159, 77.2813), ('Channapatna', 12.6513, 77.206),
  ('Kanakapura', 12.5462, 77.4205), ('Mandya', 12.5218, 76.8951),
  ('Mysuru', 12.2958, 76.6394), ('Chamarajanagar', 11.9261, 76.9437),
  ('Tiptur', 13.2563, 76.4775)
) AS a(area, lat, lng)
WHERE w.lat IS NULL AND w.area = a.area;

CREATE INDEX IF NOT EXISTS market_workers_skilled ON market_workers USING gin(skills);
CREATE INDEX IF NOT EXISTS market_workers_verified ON market_workers(verified) WHERE verified;
CREATE INDEX IF NOT EXISTS market_workers_unverified ON market_workers(updated_at DESC) WHERE NOT verified;

-- ---------------------------------------------------------------------------
-- Marketplace jobs mirrored into indexed columns for radius + keyset queries.
-- ---------------------------------------------------------------------------
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS category TEXT;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS area TEXT;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS agreed_amount INTEGER;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS rating SMALLINT;
ALTER TABLE market_jobs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

UPDATE market_jobs j SET
  category = COALESCE(j.category, j.details->>'category', 'other'),
  area = COALESCE(j.area, j.details->>'area', 'Unknown'),
  lat = COALESCE(j.lat, CASE WHEN jsonb_typeof(j.details->'pin') = 'object' THEN (j.details->'pin'->>'lat')::double precision END),
  lng = COALESCE(j.lng, CASE WHEN jsonb_typeof(j.details->'pin') = 'object' THEN (j.details->'pin'->>'lng')::double precision END),
  agreed_amount = COALESCE(j.agreed_amount, CASE WHEN j.details ? 'agreed' THEN (j.details->>'agreed')::integer END),
  rating = COALESCE(j.rating, CASE WHEN j.details ? 'rating' THEN (j.details->>'rating')::smallint END)
WHERE j.category IS NULL OR j.area IS NULL OR j.lat IS NULL OR j.agreed_amount IS NULL OR j.rating IS NULL;

UPDATE market_jobs j SET lat = a.lat, lng = a.lng
FROM (VALUES
  ('Indiranagar', 12.9784, 77.6408), ('Koramangala', 12.9352, 77.6245),
  ('HSR Layout', 12.9116, 77.6389), ('Whitefield', 12.9698, 77.75),
  ('Hebbal Kempapura', 13.054, 77.601), ('Hebbal', 13.035, 77.597),
  ('MG Road', 12.9748, 77.6034), ('Jayanagar', 12.93, 77.583),
  ('JP Nagar', 12.907, 77.585), ('Malleshwaram', 13.003, 77.57),
  ('Marathahalli', 12.959, 77.697), ('Electronic City', 12.845, 77.66),
  ('Yelahanka', 13.1, 77.596), ('Bellandur', 12.93, 77.678),
  ('BTM', 12.916, 77.61), ('Rajajinagar', 12.99, 77.55),
  ('Banashankari', 12.925, 77.547), ('RT Nagar', 13.024, 77.594),
  ('Nagawara', 13.044, 77.625), ('Devanahalli', 13.2468, 77.7138),
  ('Doddaballapur', 13.2927, 77.5389), ('Chikkaballapur', 13.4355, 77.7315),
  ('Kolar', 13.1362, 78.1292), ('Tumakuru', 13.3379, 77.1173),
  ('Ramanagara', 12.7159, 77.2813), ('Channapatna', 12.6513, 77.206),
  ('Kanakapura', 12.5462, 77.4205), ('Mandya', 12.5218, 76.8951),
  ('Mysuru', 12.2958, 76.6394), ('Chamarajanagar', 11.9261, 76.9437),
  ('Tiptur', 13.2563, 76.4775)
) AS a(area, lat, lng)
WHERE j.lat IS NULL AND j.area = a.area;

UPDATE market_jobs SET category = 'other' WHERE category IS NULL;
UPDATE market_jobs SET area = 'Unknown' WHERE area IS NULL;
UPDATE market_jobs SET lat = 12.9716, lng = 77.5946 WHERE lat IS NULL OR lng IS NULL;
ALTER TABLE market_jobs ALTER COLUMN category SET NOT NULL;
ALTER TABLE market_jobs ALTER COLUMN area SET NOT NULL;
ALTER TABLE market_jobs ALTER COLUMN lat SET NOT NULL;
ALTER TABLE market_jobs ALTER COLUMN lng SET NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'market_jobs'::regclass AND conname = 'market_jobs_state_valid') THEN
    ALTER TABLE market_jobs ADD CONSTRAINT market_jobs_state_valid
      CHECK (state IN ('open','accepted','travelling','done','cancelled'));
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'market_jobs'::regclass AND conname = 'market_jobs_rating_valid') THEN
    ALTER TABLE market_jobs ADD CONSTRAINT market_jobs_rating_valid
      CHECK (rating IS NULL OR (rating >= 1 AND rating <= 5));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS market_jobs_open_match
  ON market_jobs(category, created_at DESC, id DESC) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS market_jobs_customer_recent
  ON market_jobs(customer, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS market_jobs_worker_recent
  ON market_jobs(worker, created_at DESC, id DESC);

-- ---------------------------------------------------------------------------
-- Photos and samples live outside the job JSON document.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS market_job_media (
  id UUID PRIMARY KEY,
  job_id UUID NOT NULL REFERENCES market_jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'sample')),
  mime TEXT NOT NULL DEFAULT 'image/jpeg',
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS market_job_media_lookup
  ON market_job_media(job_id, kind, created_at);

INSERT INTO market_job_media (id, job_id, kind, mime, data)
SELECT gen_random_uuid(), j.id, 'photo', 'image/jpeg', decode(split_part(j.details->>'photo', ',', 2), 'base64')
FROM market_jobs j
WHERE j.details ? 'photo' AND j.details->>'photo' LIKE 'data:image/jpeg;base64,%'
ON CONFLICT DO NOTHING;

INSERT INTO market_job_media (id, job_id, kind, mime, data)
SELECT gen_random_uuid(), j.id, 'sample', 'image/jpeg', decode(split_part(s.value, ',', 2), 'base64')
FROM market_jobs j
CROSS JOIN LATERAL jsonb_array_elements_text(j.details->'samples') AS s(value)
WHERE jsonb_typeof(j.details->'samples') = 'array'
  AND s.value LIKE 'data:image/jpeg;base64,%'
ON CONFLICT DO NOTHING;

UPDATE market_jobs SET details = details - 'photo' - 'samples'
WHERE details ? 'photo' OR details ? 'samples';

-- ---------------------------------------------------------------------------
-- Membership, worker review history and marketplace audit trail.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS market_memberships (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS market_worker_reviews (
  id BIGSERIAL PRIMARY KEY,
  worker_id UUID NOT NULL REFERENCES market_workers(id) ON DELETE CASCADE,
  reviewer_id UUID NOT NULL REFERENCES users(id),
  revision UUID NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('verified', 'rejected', 'suspended')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (worker_id, revision)
);

CREATE TABLE IF NOT EXISTS market_audit_events (
  id BIGSERIAL PRIMARY KEY,
  actor_id UUID,
  action TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS market_audit_recent ON market_audit_events(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS market_audit_subject ON market_audit_events(subject_type, subject_id, created_at DESC);
