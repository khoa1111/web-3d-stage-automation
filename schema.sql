-- D1 schema for stage saves + usage tracking.
-- Apply with:
--   wrangler d1 execute stage-saves --file schema.sql           (local: add --local)

CREATE TABLE IF NOT EXISTS saves (
  slug        TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  asset_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS usage_events (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  ts   TEXT NOT NULL,
  ua   TEXT
);

CREATE INDEX IF NOT EXISTS idx_usage_slug ON usage_events (slug);
CREATE INDEX IF NOT EXISTS idx_usage_ts   ON usage_events (ts);
