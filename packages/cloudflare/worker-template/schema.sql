CREATE TABLE IF NOT EXISTS users (
  game_id TEXT NOT NULL DEFAULT 'default',
  user_ref TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  first_platform TEXT NOT NULL,
  first_version TEXT NOT NULL,
  first_day TEXT NOT NULL,
  device_type TEXT,
  device_os TEXT,
  PRIMARY KEY (game_id, user_ref)
);

CREATE TABLE IF NOT EXISTS sessions (
  session_ref TEXT PRIMARY KEY,
  game_id TEXT NOT NULL DEFAULT 'default',
  user_ref TEXT NOT NULL,
  platform TEXT NOT NULL,
  game_version TEXT NOT NULL,
  device_type TEXT,
  device_os TEXT,
  ab_group TEXT DEFAULT 'none',
  vw INTEGER DEFAULT 0,
  vh INTEGER DEFAULT 0,
  dpr REAL DEFAULT 1,
  started_at INTEGER NOT NULL,
  last_event_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER DEFAULT 0,
  reached_game_ready INTEGER DEFAULT 0,
  reached_30s INTEGER DEFAULT 0,
  reached_60s INTEGER DEFAULT 0,
  has_error INTEGER DEFAULT 0,
  is_bounced INTEGER DEFAULT 1,
  ad_interstitials INTEGER DEFAULT 0,
  ad_rewarded INTEGER DEFAULT 0,
  ad_failed INTEGER DEFAULT 0,
  event_count INTEGER DEFAULT 0,
  has_replay INTEGER DEFAULT 0,
  day_utc TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_game_day ON sessions(game_id, day_utc);
CREATE INDEX IF NOT EXISTS idx_sessions_game_user ON sessions(game_id, user_ref);
CREATE INDEX IF NOT EXISTS idx_sessions_platform ON sessions(platform);
CREATE INDEX IF NOT EXISTS idx_sessions_version ON sessions(game_version);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL DEFAULT 'default',
  session_ref TEXT NOT NULL,
  user_ref TEXT NOT NULL,
  platform TEXT NOT NULL,
  game_version TEXT NOT NULL,
  ab_group TEXT DEFAULT 'none',
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  offset_ms INTEGER NOT NULL,
  day_utc TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_ref, offset_ms);
CREATE INDEX IF NOT EXISTS idx_events_game_day_name ON events(game_id, day_utc, name);
CREATE INDEX IF NOT EXISTS idx_events_name ON events(name);

CREATE TABLE IF NOT EXISTS perf_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL DEFAULT 'default',
  session_ref TEXT NOT NULL,
  user_ref TEXT NOT NULL,
  platform TEXT NOT NULL,
  game_version TEXT NOT NULL,
  device_type TEXT,
  ab_group TEXT DEFAULT 'none',
  day_utc TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  scene TEXT,
  context_id TEXT,
  window_ms INTEGER,
  active_ms INTEGER,
  frame_count INTEGER,
  fps_avg REAL,
  fps_p10 REAL,
  frame_time_p50_ms REAL,
  frame_time_p95_ms REAL,
  frame_time_p99_ms REAL,
  frame_time_max_ms REAL,
  frames_over_50ms INTEGER,
  frames_over_100ms INTEGER,
  frames_over_250ms INTEGER,
  frames_over_500ms INTEGER,
  frames_over_1000ms INTEGER,
  js_error_count INTEGER,
  unhandled_rejection_count INTEGER
);
CREATE INDEX IF NOT EXISTS idx_perf_game_day ON perf_samples(game_id, day_utc, game_version);

CREATE TABLE IF NOT EXISTS error_groups (
  game_id TEXT NOT NULL DEFAULT 'default',
  fingerprint TEXT NOT NULL,
  type TEXT NOT NULL,
  sample_message TEXT NOT NULL,
  source TEXT,
  line INTEGER DEFAULT 0,
  col INTEGER DEFAULT 0,
  latest_stack TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  total_count INTEGER DEFAULT 0,
  PRIMARY KEY (game_id, fingerprint)
);

CREATE TABLE IF NOT EXISTS error_occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_id TEXT NOT NULL DEFAULT 'default',
  fingerprint TEXT NOT NULL,
  session_ref TEXT NOT NULL,
  user_ref TEXT NOT NULL,
  platform TEXT NOT NULL,
  game_version TEXT NOT NULL,
  device_type TEXT,
  day_utc TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  message_masked TEXT NOT NULL,
  count INTEGER DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_err_occ_game_day_fp ON error_occurrences(game_id, day_utc, fingerprint);

CREATE TABLE IF NOT EXISTS replay_inits (
  session_ref TEXT PRIMARY KEY,
  game_id TEXT NOT NULL DEFAULT 'default',
  user_ref TEXT NOT NULL,
  platform TEXT NOT NULL,
  game_version TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  rver INTEGER NOT NULL,
  seed INTEGER NOT NULL,
  vw INTEGER NOT NULL,
  vh INTEGER NOT NULL,
  dpr REAL DEFAULT 1,
  hydrated INTEGER DEFAULT 0,
  init_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS replay_chunks (
  session_ref TEXT NOT NULL,
  seq INTEGER NOT NULL,
  t0 INTEGER NOT NULL,
  ops_json TEXT NOT NULL,
  PRIMARY KEY (session_ref, seq)
);

CREATE TABLE IF NOT EXISTS worker_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
