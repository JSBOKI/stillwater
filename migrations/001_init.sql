CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  ingest_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS presets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  protocol_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_presets_user ON presets (user_id, created_at);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL,
  protocol_json TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  rpe INTEGER,
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_started ON sessions (user_id, started_at);

CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  client_id TEXT,
  kind TEXT NOT NULL,
  round_index INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  inhale_sec REAL,
  hold_top_sec REAL,
  exhale_sec REAL,
  hold_bottom_sec REAL,
  planned_sec REAL
);

CREATE INDEX IF NOT EXISTS idx_blocks_session ON blocks (session_id, started_at);

CREATE TABLE IF NOT EXISTS urges (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  block_client_id TEXT,
  client_id TEXT,
  kind TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_urges_session ON urges (session_id, at);

CREATE TABLE IF NOT EXISTS health_samples (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  value REAL NOT NULL,
  ts TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  is_sample INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, type, ts, source)
);

CREATE INDEX IF NOT EXISTS idx_health_user_type_ts ON health_samples (user_id, type, ts);
