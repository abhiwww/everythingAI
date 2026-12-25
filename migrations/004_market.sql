CREATE TABLE IF NOT EXISTS market_workers (
  id uuid PRIMARY KEY REFERENCES users(id),
  profile jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS market_jobs (
  id uuid PRIMARY KEY,
  customer uuid NOT NULL REFERENCES users(id),
  worker uuid REFERENCES users(id),
  state text NOT NULL,
  details jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS market_by_customer ON market_jobs(customer,created_at);
CREATE INDEX IF NOT EXISTS market_by_worker ON market_jobs(worker,created_at);
CREATE INDEX IF NOT EXISTS market_open ON market_jobs(created_at) WHERE state='open';
CREATE UNIQUE INDEX IF NOT EXISTS market_active_worker ON market_jobs(worker) WHERE state IN ('accepted','travelling');
