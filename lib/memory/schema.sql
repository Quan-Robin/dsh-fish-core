-- fish-core.db —— 单库 WAL 原子事务存储模式

CREATE TABLE IF NOT EXISTS person (
  canonical_id    TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL DEFAULT '朋友',
  qq_uin          TEXT UNIQUE,
  is_master       INTEGER NOT NULL DEFAULT 0,
  relation_stage  TEXT NOT NULL DEFAULT 'acquaintance',
  trust_score     REAL NOT NULL DEFAULT 0.5,
  intimacy_score  REAL NOT NULL DEFAULT 0.3,
  bio             TEXT NOT NULL DEFAULT '',
  aliases         TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS her_sessions (
  session_id      TEXT PRIMARY KEY,
  channel_id      TEXT NOT NULL DEFAULT '',
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  preset_id       TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  last_active_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS event_ledger (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,
  channel_id      TEXT NOT NULL DEFAULT '',
  owner_id        TEXT NOT NULL,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  msg_id          TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_ledger_session ON event_ledger(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_event_ledger_owner ON event_ledger(owner_id, created_at);

CREATE TABLE IF NOT EXISTS memory_atoms (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK (scope IN ('private', 'group', 'shared')),
  group_id        TEXT NOT NULL DEFAULT '',
  kind            TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'event', 'promise', 'boundary', 'correction', 'episode')),
  content         TEXT NOT NULL,
  keywords        TEXT NOT NULL DEFAULT '',
  importance      REAL NOT NULL DEFAULT 0.5,
  confidence      REAL NOT NULL DEFAULT 0.85,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
  superseded_by   TEXT NOT NULL DEFAULT '',
  source_event_id TEXT NOT NULL DEFAULT '',
  valid_from      INTEGER NOT NULL DEFAULT 0,
  valid_to        INTEGER NOT NULL DEFAULT 0,
  access_count    INTEGER NOT NULL DEFAULT 0,
  last_used_at    INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_atoms(status, scope, owner_id, group_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_kind ON memory_atoms(status, kind, owner_id);

CREATE TABLE IF NOT EXISTS open_loops (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  scope           TEXT NOT NULL DEFAULT 'private' CHECK (scope IN ('private', 'group', 'shared')),
  group_id        TEXT NOT NULL DEFAULT '',
  topic           TEXT NOT NULL,
  detail          TEXT NOT NULL DEFAULT '',
  due_at          INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'expired')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_open_loops_owner ON open_loops(status, owner_id, due_at);

CREATE TABLE IF NOT EXISTS bookings (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  channel_id      TEXT NOT NULL,
  title           TEXT NOT NULL,
  remind_at       INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'cancelled')),
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relation_ledger (
  owner_id            TEXT PRIMARY KEY,
  stage               TEXT NOT NULL DEFAULT 'acquaintance',
  affinity            REAL NOT NULL DEFAULT 0.4,
  trust               REAL NOT NULL DEFAULT 0.5,
  tension             REAL NOT NULL DEFAULT 0.0,
  behavior_params_json TEXT NOT NULL DEFAULT '{}',
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relation_events (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  delta_affinity  REAL NOT NULL DEFAULT 0,
  delta_trust     REAL NOT NULL DEFAULT 0,
  reason          TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS belief_stances (
  id              TEXT PRIMARY KEY,
  topic           TEXT NOT NULL UNIQUE,
  stance          TEXT NOT NULL,
  strength        REAL NOT NULL DEFAULT 0.6,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS style_exemplars (
  id              TEXT PRIMARY KEY,
  scene_tag       TEXT NOT NULL,
  user_cue        TEXT NOT NULL,
  reply_text      TEXT NOT NULL,
  score           REAL NOT NULL DEFAULT 1.0,
  source          TEXT NOT NULL DEFAULT 'seed' CHECK (source IN ('praise', 'distill', 'seed')),
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exemplar_scene ON style_exemplars(scene_tag, score DESC);

CREATE TABLE IF NOT EXISTS style_fingerprint (
  key             TEXT PRIMARY KEY,
  value_json      TEXT NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vec (
  memory_id       TEXT PRIMARY KEY,
  generation_id   INTEGER NOT NULL,
  dim             INTEGER NOT NULL,
  blob            BLOB NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vec_gen ON vec(generation_id);

CREATE TABLE IF NOT EXISTS vec_meta (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  generation_id   INTEGER NOT NULL DEFAULT 1,
  base_url        TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  preset          TEXT NOT NULL DEFAULT 'qwen3',
  dim             INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cue (
  id              TEXT PRIMARY KEY,
  memory_id       TEXT NOT NULL,
  owner_id        TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK (scope IN ('private', 'group', 'shared')),
  group_id        TEXT NOT NULL DEFAULT '',
  term            TEXT NOT NULL,
  weight          REAL NOT NULL DEFAULT 1.0
);
CREATE INDEX IF NOT EXISTS idx_cue_term ON cue(term, scope, owner_id);
CREATE INDEX IF NOT EXISTS idx_cue_mem ON cue(memory_id);

CREATE TABLE IF NOT EXISTS quote_map (
  channel_id      TEXT NOT NULL,
  msg_id          TEXT NOT NULL,
  sender_id       TEXT NOT NULL DEFAULT '',
  is_self         INTEGER NOT NULL DEFAULT 0,
  text            TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (channel_id, msg_id)
);

CREATE TABLE IF NOT EXISTS outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id      TEXT NOT NULL,
  target_id       TEXT NOT NULL DEFAULT '',
  segs_json       TEXT NOT NULL,
  text            TEXT NOT NULL DEFAULT '',
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_at         INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued',
  last_error      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_outbox_queued ON outbox(status, channel_id, id);

CREATE TABLE IF NOT EXISTS usage_daily (
  date_key          TEXT NOT NULL,
  model             TEXT NOT NULL,
  task_type         TEXT NOT NULL,
  calls             INTEGER NOT NULL DEFAULT 0,
  input_tokens      INTEGER NOT NULL DEFAULT 0,
  output_tokens     INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_cny          REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (date_key, model, task_type)
);

CREATE TABLE IF NOT EXISTS kv (
  key             TEXT PRIMARY KEY,
  value           TEXT NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- ── 融合 dsh-mnemon 三层记忆、实体图谱与回合回执 ──

CREATE TABLE IF NOT EXISTS working_memory (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  target          TEXT NOT NULL CHECK (target IN ('user', 'memory')),
  content         TEXT NOT NULL,
  importance      TEXT NOT NULL DEFAULT 'normal' CHECK (importance IN ('critical', 'normal', 'low')),
  pinned          INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_working_mem_owner ON working_memory(owner_id, target, pinned, updated_at);

CREATE TABLE IF NOT EXISTS memory_notes (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  scope           TEXT NOT NULL DEFAULT 'private' CHECK (scope IN ('private', 'group', 'shared')),
  group_id        TEXT NOT NULL DEFAULT '',
  title           TEXT NOT NULL,
  summary         TEXT NOT NULL DEFAULT '',
  tags            TEXT NOT NULL DEFAULT '',
  body            TEXT NOT NULL,
  revision        INTEGER NOT NULL DEFAULT 1,
  archived        INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_scope ON memory_notes(owner_id, scope, group_id, archived, updated_at);

CREATE TABLE IF NOT EXISTS memory_entities (
  entity_key      TEXT NOT NULL,
  display_name    TEXT NOT NULL,
  memory_id       TEXT NOT NULL,
  owner_id        TEXT NOT NULL,
  scope           TEXT NOT NULL CHECK (scope IN ('private', 'group', 'shared')),
  group_id        TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (entity_key, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_entities_lookup ON memory_entities(entity_key, scope, owner_id);
CREATE INDEX IF NOT EXISTS idx_entities_mem ON memory_entities(memory_id);

CREATE TABLE IF NOT EXISTS turn_memory_receipts (
  turn_id          TEXT PRIMARY KEY,
  session_id       TEXT NOT NULL DEFAULT '',
  owner_id         TEXT NOT NULL DEFAULT 'user:master',
  view_revision    TEXT NOT NULL DEFAULT '',
  reads_json       TEXT NOT NULL DEFAULT '[]',
  writes_json      TEXT NOT NULL DEFAULT '[]',
  superseded_json  TEXT NOT NULL DEFAULT '[]',
  dropped_low_score INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_receipts_owner ON turn_memory_receipts(owner_id, session_id, created_at DESC);

-- ── 融合世界书、梗库、会话归档与主动唤醒表 ──

CREATE TABLE IF NOT EXISTS worldbook_entries (
  id                  TEXT PRIMARY KEY,
  scope               TEXT NOT NULL DEFAULT 'global',
  name                TEXT NOT NULL DEFAULT '',
  keys_json           TEXT NOT NULL DEFAULT '[]',
  secondary_keys_json TEXT NOT NULL DEFAULT '[]',
  selective_logic     TEXT NOT NULL DEFAULT 'ANY',
  constant            INTEGER NOT NULL DEFAULT 0,
  priority            INTEGER NOT NULL DEFAULT 100,
  enabled             INTEGER NOT NULL DEFAULT 1,
  content             TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_worldbook_scope ON worldbook_entries(enabled, scope, constant DESC, priority DESC);

CREATE TABLE IF NOT EXISTS slang_entries (
  id                  TEXT PRIMARY KEY,
  scope               TEXT NOT NULL DEFAULT 'global',
  term                TEXT NOT NULL,
  meaning             TEXT NOT NULL,
  confidence          REAL NOT NULL DEFAULT 0.7,
  use_count           INTEGER NOT NULL DEFAULT 1,
  updated_at          INTEGER NOT NULL,
  UNIQUE (scope, term)
);

CREATE TABLE IF NOT EXISTS session_archives (
  session_id          TEXT PRIMARY KEY,
  channel_id          TEXT NOT NULL DEFAULT '',
  owner_id            TEXT NOT NULL DEFAULT 'user:master',
  title               TEXT NOT NULL DEFAULT '',
  summary             TEXT NOT NULL DEFAULT '',
  message_count       INTEGER NOT NULL DEFAULT 0,
  archived_at         INTEGER NOT NULL,
  payload_json        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS proactive_alarms (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL DEFAULT 'user:master',
  channel_id          TEXT NOT NULL DEFAULT 'dsh:main',
  title               TEXT NOT NULL DEFAULT '',
  prompt              TEXT NOT NULL,
  kind                TEXT NOT NULL DEFAULT 'once' CHECK (kind IN ('once', 'daily', 'interval')),
  next_at             INTEGER NOT NULL,
  interval_ms         INTEGER NOT NULL DEFAULT 0,
  jitter_ms           INTEGER NOT NULL DEFAULT 120000,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'paused', 'cancelled')),
  unanswered_count    INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proactive_due ON proactive_alarms(status, next_at);

CREATE TABLE IF NOT EXISTS shielded_bots (
  user_id          TEXT PRIMARY KEY,
  source           TEXT NOT NULL CHECK (source IN ('manual', 'auto')),
  status           TEXT NOT NULL DEFAULT 'shielded' CHECK (status IN ('shielded', 'whitelisted')),
  score            REAL NOT NULL DEFAULT 0,
  nickname         TEXT NOT NULL DEFAULT '',
  group_id         TEXT NOT NULL DEFAULT '',
  reason           TEXT NOT NULL DEFAULT '',
  evidence_json    TEXT NOT NULL DEFAULT '[]',
  hit_count        INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shielded_status ON shielded_bots(status, source, updated_at DESC);

-- ── 借鉴 Mnemon Native：四图显式边（时序 / 实体 / 因果 / 语义） ──
CREATE TABLE IF NOT EXISTS memory_edges (
  src_id          TEXT NOT NULL,
  dst_id          TEXT NOT NULL,
  edge_type       TEXT NOT NULL CHECK (edge_type IN ('temporal', 'entity', 'causal', 'semantic')),
  weight          REAL NOT NULL DEFAULT 1.0,
  reason          TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (src_id, dst_id, edge_type)
);
CREATE INDEX IF NOT EXISTS idx_edges_src ON memory_edges(src_id, edge_type, weight DESC);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON memory_edges(dst_id, edge_type, weight DESC);
