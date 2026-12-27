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
  speaker_role    TEXT NOT NULL DEFAULT 'user',
  persona_note    TEXT NOT NULL DEFAULT '',
  source_origin   TEXT NOT NULL DEFAULT 'direct_user',
  importance      REAL NOT NULL DEFAULT 0.5,
  confidence      REAL NOT NULL DEFAULT 0.85,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'deleted')),
  superseded_by   TEXT NOT NULL DEFAULT '',
  source_event_id TEXT NOT NULL DEFAULT '',
  valid_from      INTEGER NOT NULL DEFAULT 0,
  valid_to        INTEGER NOT NULL DEFAULT 0,
  access_count    INTEGER NOT NULL DEFAULT 0,
  last_used_at    INTEGER NOT NULL DEFAULT 0,
  policy_json     TEXT NOT NULL DEFAULT '{}',
  epistemic_tier  TEXT NOT NULL DEFAULT '',
  immortal        INTEGER NOT NULL DEFAULT 0,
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
  timing_window   TEXT NOT NULL DEFAULT '2-14d',
  pickup_strategy TEXT NOT NULL DEFAULT 'casual_ask',
  last_reminded_at INTEGER NOT NULL DEFAULT 0,
  reminder_count  INTEGER NOT NULL DEFAULT 0,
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
  dependence          REAL NOT NULL DEFAULT 0.2,
  respect             REAL NOT NULL DEFAULT 0.5,
  tension             REAL NOT NULL DEFAULT 0.0,
  behavior_params_json TEXT NOT NULL DEFAULT '{}',
  updated_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS relation_events (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  delta_affinity  REAL NOT NULL DEFAULT 0,
  delta_trust     REAL NOT NULL DEFAULT 0,
  delta_tension   REAL NOT NULL DEFAULT 0,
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

-- 仅记录有明确对象的新问答；旧样例和公开种子没有个人归属。
CREATE TABLE IF NOT EXISTS style_exemplar_origins (
  exemplar_id  TEXT PRIMARY KEY NOT NULL REFERENCES style_exemplars(id) ON DELETE CASCADE,
  owner_id     TEXT NOT NULL,
  channel      TEXT NOT NULL CHECK (channel IN ('qq_private', 'qq_group', 'dsh')),
  group_id     TEXT NOT NULL DEFAULT '',
  full_hash    TEXT NOT NULL,
  row_hash     TEXT NOT NULL,
  CHECK ((channel = 'qq_group') = (group_id <> ''))
);
CREATE INDEX IF NOT EXISTS idx_exemplar_origin_scope ON style_exemplar_origins(owner_id, channel, group_id);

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
  injected_json    TEXT NOT NULL DEFAULT '[]',
  suppressed_json  TEXT NOT NULL DEFAULT '[]',
  reply_excerpt    TEXT NOT NULL DEFAULT '',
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
  scope_kind          TEXT NOT NULL DEFAULT 'group',
  term                TEXT NOT NULL,
  meaning             TEXT NOT NULL,
  example_reply       TEXT NOT NULL DEFAULT '',
  confidence          REAL NOT NULL DEFAULT 0.7,
  use_count           INTEGER NOT NULL DEFAULT 1,
  last_hit_at         INTEGER NOT NULL DEFAULT 0,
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

-- ── 硅基保留纪律层：日/周/月/年分层记忆骨架与轮次观测轨迹 ──
CREATE TABLE IF NOT EXISTS episode_rollups (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  scope           TEXT NOT NULL DEFAULT 'private' CHECK (scope IN ('private', 'group', 'shared')),
  group_id        TEXT NOT NULL DEFAULT '',
  level           TEXT NOT NULL CHECK (level IN ('day', 'week', 'month', 'year')),
  period_key      TEXT NOT NULL,
  text            TEXT NOT NULL,
  from_ts         INTEGER NOT NULL DEFAULT 0,
  to_ts           INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (owner_id, scope, group_id, level, period_key)
);
CREATE INDEX IF NOT EXISTS idx_rollups_scope ON episode_rollups(owner_id, scope, group_id, level, from_ts DESC);

CREATE TABLE IF NOT EXISTS turn_traces (
  turn_id         TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL DEFAULT '',
  channel         TEXT NOT NULL DEFAULT 'dsh',
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  scene           TEXT NOT NULL DEFAULT 'casual_chat',
  shape           TEXT NOT NULL DEFAULT '',
  strategy        TEXT NOT NULL DEFAULT '',
  model           TEXT NOT NULL DEFAULT '',
  path_mode       TEXT NOT NULL DEFAULT 'fast_single_pass',
  recalled_count  INTEGER NOT NULL DEFAULT 0,
  fp_gated        INTEGER NOT NULL DEFAULT 0,
  slop_score      REAL NOT NULL DEFAULT 0,
  slop_hits_json  TEXT NOT NULL DEFAULT '[]',
  rewritten       INTEGER NOT NULL DEFAULT 0,
  reply_chars     INTEGER NOT NULL DEFAULT 0,
  prefix_hash     TEXT NOT NULL DEFAULT '',
  mood_pct        INTEGER NOT NULL DEFAULT 60,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_traces_created ON turn_traces(created_at DESC);

-- ── Kurolace V4 句级 MaxSim/SQ8 索引、五维关系网与人格偏好怪癖账本 ──
CREATE TABLE IF NOT EXISTS memory_sentences (
  id              TEXT PRIMARY KEY,
  memory_id       TEXT NOT NULL,
  idx             INTEGER NOT NULL,
  span_start      INTEGER NOT NULL DEFAULT 0,
  span_end        INTEGER NOT NULL DEFAULT 0,
  text            TEXT NOT NULL,
  vec_sq8         BLOB,
  vec_scale       REAL NOT NULL DEFAULT 0,
  generation_id   INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mem_sent_mem ON memory_sentences(memory_id, idx);

CREATE TABLE IF NOT EXISTS person_edges (
  a               TEXT NOT NULL,
  b               TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'knows',
  weight          REAL NOT NULL DEFAULT 0.5,
  evidence        TEXT NOT NULL DEFAULT '',
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (a, b, kind)
);
CREATE INDEX IF NOT EXISTS idx_person_edges_a ON person_edges(a, weight DESC);

CREATE TABLE IF NOT EXISTS preference_ledger (
  id              TEXT PRIMARY KEY,
  topic           TEXT NOT NULL UNIQUE,
  polarity        TEXT NOT NULL DEFAULT 'like',
  strength        REAL NOT NULL DEFAULT 0.65,
  reason          TEXT NOT NULL DEFAULT '',
  origin          TEXT NOT NULL DEFAULT '',
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS persona_quirks (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL DEFAULT 'habit',
  description     TEXT NOT NULL,
  trigger_cue     TEXT NOT NULL DEFAULT '',
  active          INTEGER NOT NULL DEFAULT 1,
  updated_at      INTEGER NOT NULL
);

-- ── Phase 3：自我连续性、词汇趋同、分人语言习惯、话题分块、断点续接与健康 telemetry ──
CREATE TABLE IF NOT EXISTS self_identity (
  self_id               TEXT PRIMARY KEY,
  persona_id            TEXT NOT NULL DEFAULT 'whale_girl',
  persona_revision      INTEGER NOT NULL DEFAULT 1,
  born_at               INTEGER NOT NULL,
  continuity_key        TEXT NOT NULL,
  knowledge_bounds_json TEXT NOT NULL DEFAULT '{}',
  presence_mode         TEXT NOT NULL DEFAULT 'candid',
  updated_at            INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS style_profiles (
  owner_id        TEXT PRIMARY KEY,
  vector_json     TEXT NOT NULL,
  alpha           REAL NOT NULL DEFAULT 0.15,
  samples         INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS person_dialect (
  owner_id          TEXT PRIMARY KEY,
  nickname          TEXT NOT NULL DEFAULT '',
  length_pref       TEXT NOT NULL DEFAULT 'balanced',
  catchphrases_json TEXT NOT NULL DEFAULT '[]',
  inside_jokes_json TEXT NOT NULL DEFAULT '[]',
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS episode_blocks (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  scope           TEXT NOT NULL DEFAULT 'private',
  group_id        TEXT NOT NULL DEFAULT '',
  from_ts         INTEGER NOT NULL,
  to_ts           INTEGER NOT NULL,
  topic           TEXT NOT NULL DEFAULT '',
  text            TEXT NOT NULL,
  turn_count      INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episode_blocks_owner_ts ON episode_blocks(owner_id, scope, group_id, to_ts DESC);

CREATE TABLE IF NOT EXISTS session_checkpoints (
  channel_id      TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL DEFAULT '',
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  last_topic      TEXT NOT NULL DEFAULT '',
  unresolved_cue  TEXT NOT NULL DEFAULT '',
  last_tone       TEXT NOT NULL DEFAULT '',
  last_user_text  TEXT NOT NULL DEFAULT '',
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS metric_daily (
  date_key        TEXT PRIMARY KEY,
  metrics_json    TEXT NOT NULL DEFAULT '{}',
  lights_json     TEXT NOT NULL DEFAULT '{}',
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rituals (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL,
  pattern         TEXT NOT NULL,
  day_of_week     INTEGER NOT NULL DEFAULT -1,
  hour_hint       INTEGER NOT NULL DEFAULT -1,
  count           INTEGER NOT NULL DEFAULT 1,
  last_seen_at    INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rituals_owner ON rituals(owner_id, count DESC);

CREATE TABLE IF NOT EXISTS private_thoughts (
  id                   TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL DEFAULT 'cringe',
  content              TEXT NOT NULL,
  used_count           INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  owner_id             TEXT NOT NULL DEFAULT 'user:master',
  scope                TEXT NOT NULL DEFAULT 'private',
  source_atom_ids_json TEXT NOT NULL DEFAULT '[]',
  status               TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS value_nodes (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL UNIQUE,
  weight          REAL NOT NULL DEFAULT 0.65,
  origin          TEXT NOT NULL DEFAULT '',
  updated_at      INTEGER NOT NULL
);

-- ── v0.2.5 五层情绪、持久生理、洞察图谱、仿生生活与私生活、表情包 Bandit、13 灯告警 ──
CREATE TABLE IF NOT EXISTS emotion_episodes (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL DEFAULT 'user:master',
  trigger_event_id    TEXT NOT NULL DEFAULT '',
  occ_emotion         TEXT NOT NULL DEFAULT 'calm',
  appraisal_json      TEXT NOT NULL DEFAULT '{}',
  regulation_strategy TEXT NOT NULL DEFAULT 'discharge',
  felt_label          TEXT NOT NULL DEFAULT 'calm',
  shown_label         TEXT NOT NULL DEFAULT 'calm',
  status              TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'broached', 'resolved', 'suppressed', 'expired')),
  intensity           REAL NOT NULL DEFAULT 0.5,
  broached_count      INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL,
  resolved_at         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_emotion_episodes_owner ON emotion_episodes(owner_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS body_state (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  hunger          REAL NOT NULL DEFAULT 0.25,
  energy          REAL NOT NULL DEFAULT 0.78,
  sleep_debt      REAL NOT NULL DEFAULT 0.1,
  cold            REAL NOT NULL DEFAULT 0.0,
  health          REAL NOT NULL DEFAULT 1.0,
  pain            REAL NOT NULL DEFAULT 0.0,
  cycle_day       INTEGER NOT NULL DEFAULT 1,
  cycle_enabled   INTEGER NOT NULL DEFAULT 0,
  illness_stage   TEXT NOT NULL DEFAULT 'none',
  illness_until   INTEGER NOT NULL DEFAULT 0,
  last_meal_at    INTEGER NOT NULL DEFAULT 0,
  last_sleep_at   INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS body_events (
  id              TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  delta_json      TEXT NOT NULL DEFAULT '{}',
  note            TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_body_events_created ON body_events(created_at DESC);

CREATE TABLE IF NOT EXISTS insight_nodes (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL DEFAULT 'user:master',
  scope               TEXT NOT NULL DEFAULT 'private',
  group_id            TEXT NOT NULL DEFAULT '',
  state               TEXT NOT NULL DEFAULT 'assumed',
  assumption_gap      TEXT NOT NULL DEFAULT '',
  reopen_reason       TEXT NOT NULL DEFAULT '',
  reopen_cue_id       TEXT NOT NULL DEFAULT '',
  reopened_at         INTEGER NOT NULL DEFAULT 0,
  reopen_broach_count INTEGER NOT NULL DEFAULT 0,
  revised_from_id     TEXT NOT NULL DEFAULT '',
  source_origin       TEXT NOT NULL DEFAULT 'distilled',
  statement           TEXT NOT NULL,
  evidence_ids_json   TEXT NOT NULL DEFAULT '[]',
  confidence          REAL NOT NULL DEFAULT 0.65,
  refuted             INTEGER NOT NULL DEFAULT 0,
  use_count           INTEGER NOT NULL DEFAULT 0,
  last_used_at        INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_insight_nodes_owner ON insight_nodes(owner_id, scope, refuted, confidence DESC);
CREATE INDEX IF NOT EXISTS idx_insight_nodes_state ON insight_nodes(owner_id, scope, state, reopened_at DESC);

CREATE TABLE IF NOT EXISTS dream_proposals (
  id                   TEXT PRIMARY KEY,
  owner_id             TEXT NOT NULL DEFAULT 'user:master',
  scope                TEXT NOT NULL DEFAULT 'private',
  kind                 TEXT NOT NULL,
  summary              TEXT NOT NULL,
  payload_json         TEXT NOT NULL DEFAULT '{}',
  source_atom_ids_json TEXT NOT NULL DEFAULT '[]',
  status               TEXT NOT NULL DEFAULT 'pending',
  applied_result_json  TEXT NOT NULL DEFAULT '{}',
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dream_proposals_owner ON dream_proposals(owner_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS life_events (
  id              TEXT PRIMARY KEY,
  day_key         TEXT NOT NULL,
  kind            TEXT NOT NULL,
  title           TEXT NOT NULL,
  detail          TEXT NOT NULL DEFAULT '',
  witnessed       INTEGER NOT NULL DEFAULT 1,
  source          TEXT NOT NULL DEFAULT 'tick',
  slot            TEXT NOT NULL DEFAULT '',
  duration_min    INTEGER NOT NULL DEFAULT 15,
  energy_delta    REAL NOT NULL DEFAULT 0,
  mood_delta      REAL NOT NULL DEFAULT 0,
  shared          INTEGER NOT NULL DEFAULT 0,
  seed            INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_life_events_day ON life_events(day_key, created_at DESC);

CREATE TABLE IF NOT EXISTS private_events (
  id              TEXT PRIMARY KEY,
  day_key         TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'private_log',
  content         TEXT NOT NULL,
  fragment_hint   TEXT NOT NULL DEFAULT '',
  mood_tint       TEXT NOT NULL DEFAULT '',
  share_policy    TEXT NOT NULL DEFAULT 'private_only',
  ask_count       INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_private_events_day ON private_events(day_key, created_at DESC);

CREATE TABLE IF NOT EXISTS life_draftbox (
  id              TEXT PRIMARY KEY,
  day_key         TEXT NOT NULL,
  source_event_id TEXT NOT NULL DEFAULT '',
  topic           TEXT NOT NULL,
  draft_text      TEXT NOT NULL,
  repeat_rate     REAL NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'rephrase', 'ready', 'sent', 'dropped')),
  revived_count   INTEGER NOT NULL DEFAULT 0,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_life_draftbox_status ON life_draftbox(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS sticker_items (
  id               TEXT PRIMARY KEY,
  file             TEXT NOT NULL,
  source           TEXT NOT NULL DEFAULT 'bundled',
  origin_group     TEXT NOT NULL DEFAULT '',
  phash            TEXT NOT NULL DEFAULT '',
  title            TEXT NOT NULL DEFAULT '',
  caption          TEXT NOT NULL DEFAULT '',
  tags_json        TEXT NOT NULL DEFAULT '[]',
  emotions_json    TEXT NOT NULL DEFAULT '[]',
  tones_json       TEXT NOT NULL DEFAULT '[]',
  scenes_json      TEXT NOT NULL DEFAULT '[]',
  safe_in_distress INTEGER NOT NULL DEFAULT 0,
  enabled          INTEGER NOT NULL DEFAULT 1,
  reward_alpha     REAL NOT NULL DEFAULT 1.0,
  reward_beta      REAL NOT NULL DEFAULT 1.0,
  use_count        INTEGER NOT NULL DEFAULT 0,
  complaint_count  INTEGER NOT NULL DEFAULT 0,
  last_used_at     INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sticker_items_phash ON sticker_items(phash);
CREATE INDEX IF NOT EXISTS idx_sticker_items_group ON sticker_items(origin_group, enabled);

CREATE TABLE IF NOT EXISTS sticker_events (
  id              TEXT PRIMARY KEY,
  sticker_id      TEXT NOT NULL,
  owner_id        TEXT NOT NULL DEFAULT '',
  channel_id      TEXT NOT NULL DEFAULT '',
  outcome         TEXT NOT NULL,
  reward          REAL NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sticker_events_sticker ON sticker_events(sticker_id, created_at DESC);

CREATE TABLE IF NOT EXISTS alert_log (
  id              TEXT PRIMARY KEY,
  date_key        TEXT NOT NULL,
  metric_key      TEXT NOT NULL,
  level           TEXT NOT NULL CHECK (level IN ('yellow', 'red')),
  value           REAL NOT NULL DEFAULT 0,
  threshold       REAL NOT NULL DEFAULT 0,
  message         TEXT NOT NULL DEFAULT '',
  resolved        INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_alert_log_date ON alert_log(date_key, level, resolved);

-- === Track A: Shared Space ===
CREATE TABLE IF NOT EXISTS inside_jokes (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  phrase          TEXT NOT NULL,
  meaning         TEXT NOT NULL DEFAULT '',
  origin_context  TEXT NOT NULL DEFAULT '',
  use_count       INTEGER NOT NULL DEFAULT 0,
  last_used_at    INTEGER NOT NULL DEFAULT 0,
  cooldown_until  INTEGER NOT NULL DEFAULT 0,
  archived        INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  UNIQUE (owner_id, phrase)
);
CREATE INDEX IF NOT EXISTS idx_inside_jokes_owner ON inside_jokes(owner_id, archived, cooldown_until);

CREATE TABLE IF NOT EXISTS shared_artifacts (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  kind            TEXT NOT NULL DEFAULT 'moment',
  title           TEXT NOT NULL,
  detail          TEXT NOT NULL DEFAULT '',
  media_ref       TEXT NOT NULL DEFAULT '',
  mood_tint       TEXT NOT NULL DEFAULT '',
  pinned          INTEGER NOT NULL DEFAULT 0,
  dedupe_key      TEXT NOT NULL DEFAULT '',
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shared_artifacts_owner ON shared_artifacts(owner_id, pinned DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS coplay_sessions (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  channel_id      TEXT NOT NULL DEFAULT 'dsh:main',
  game_type       TEXT NOT NULL,
  state_json      TEXT NOT NULL DEFAULT '{}',
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coplay_active ON coplay_sessions(owner_id, channel_id, status);

-- === Track B: Cognitive Core ===
-- One plan per legacy alarm. Deleting a person/alarm also revokes outstanding desktop receipts.
CREATE TABLE IF NOT EXISTS timeline_intents (
  alarm_id       TEXT PRIMARY KEY REFERENCES proactive_alarms(id) ON DELETE CASCADE,
  intent         TEXT NOT NULL,
  window_start   INTEGER NOT NULL,
  window_end     INTEGER NOT NULL CHECK (window_end > window_start),
  angles_json    TEXT NOT NULL DEFAULT '[]',
  loop_id        TEXT NOT NULL DEFAULT '',
  last_decision  TEXT NOT NULL DEFAULT 'scheduled',
  reason         TEXT NOT NULL DEFAULT '',
  decided_at     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS timeline_signals (
  owner_id       TEXT NOT NULL,
  channel_id     TEXT NOT NULL,
  busy_until     INTEGER NOT NULL DEFAULT 0,
  mood           TEXT NOT NULL DEFAULT 'neutral',
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (owner_id, channel_id)
);
CREATE TABLE IF NOT EXISTS desktop_pending_proactives (
  id             TEXT PRIMARY KEY,
  alarm_id       TEXT NOT NULL UNIQUE REFERENCES proactive_alarms(id) ON DELETE CASCADE,
  owner_id       TEXT NOT NULL,
  channel_id     TEXT NOT NULL,
  prompt         TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS idx_desktop_scope ON desktop_pending_proactives(owner_id, channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_desktop_expiry ON desktop_pending_proactives(expires_at);
CREATE INDEX IF NOT EXISTS idx_timeline_loop ON timeline_intents(loop_id);
-- Close pending occurrences atomically for every resolution path, including nightly expiry.
CREATE TRIGGER IF NOT EXISTS track_b_close_followup AFTER UPDATE OF status ON open_loops
WHEN OLD.status = 'open' AND NEW.status <> 'open'
BEGIN
  UPDATE timeline_intents SET last_decision = 'cancel', reason = 'closed', decided_at = NEW.updated_at
    WHERE loop_id = NEW.id AND alarm_id IN (SELECT id FROM proactive_alarms WHERE owner_id = NEW.owner_id AND status IN ('active','paused'));
  DELETE FROM desktop_pending_proactives WHERE owner_id = NEW.owner_id AND alarm_id IN (SELECT alarm_id FROM timeline_intents WHERE loop_id = NEW.id);
  UPDATE proactive_alarms SET status = 'cancelled', updated_at = NEW.updated_at
    WHERE owner_id = NEW.owner_id AND status IN ('active','paused') AND id IN (SELECT alarm_id FROM timeline_intents WHERE loop_id = NEW.id);
END;

CREATE TABLE IF NOT EXISTS cognitive_briefs (
  owner_id       TEXT PRIMARY KEY,
  brief          TEXT NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS belief_candidates (
  owner_id       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  group_id       TEXT NOT NULL DEFAULT '',
  fingerprint    TEXT NOT NULL,
  evidence_hash  TEXT NOT NULL,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (owner_id, scope, group_id, fingerprint)
);
-- Derived private facts must not live past deletion, edits, correction or refutation.
CREATE TRIGGER IF NOT EXISTS track_b_invalidate_atom AFTER UPDATE OF status, content ON memory_atoms
WHEN OLD.scope = 'private' AND (OLD.status <> NEW.status OR OLD.content <> NEW.content)
BEGIN
  DELETE FROM cognitive_briefs WHERE owner_id = OLD.owner_id;
END;
CREATE TRIGGER IF NOT EXISTS track_b_remove_atom AFTER DELETE ON memory_atoms WHEN OLD.scope = 'private'
BEGIN
  DELETE FROM cognitive_briefs WHERE owner_id = OLD.owner_id;
END;
CREATE TRIGGER IF NOT EXISTS track_b_invalidate_insight AFTER UPDATE OF refuted, statement ON insight_nodes
WHEN OLD.scope = 'private' AND (OLD.refuted <> NEW.refuted OR OLD.statement <> NEW.statement)
BEGIN
  DELETE FROM cognitive_briefs WHERE owner_id = OLD.owner_id;
END;
CREATE TRIGGER IF NOT EXISTS track_b_remove_insight AFTER DELETE ON insight_nodes WHEN OLD.scope = 'private'
BEGIN
  DELETE FROM cognitive_briefs WHERE owner_id = OLD.owner_id;
END;

-- === Track B Wave 2: Relational & Forgetting ===
CREATE TABLE IF NOT EXISTS memory_forgetting_ledger (
  id             TEXT PRIMARY KEY,
  memory_id      TEXT NOT NULL REFERENCES memory_atoms(id) ON DELETE CASCADE,
  owner_id       TEXT NOT NULL,
  scope          TEXT NOT NULL,
  group_id       TEXT NOT NULL DEFAULT '',
  reason         TEXT NOT NULL,
  utility        REAL NOT NULL,
  snapshot_json  TEXT NOT NULL,
  archived_at    INTEGER NOT NULL,
  restored_at    INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_forgetting_open ON memory_forgetting_ledger(memory_id) WHERE restored_at = 0;
CREATE INDEX IF NOT EXISTS idx_forgetting_memory ON memory_forgetting_ledger(memory_id);
CREATE INDEX IF NOT EXISTS idx_forgetting_scope ON memory_forgetting_ledger(owner_id, scope, group_id, archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_fact_successor ON memory_atoms(superseded_by) WHERE superseded_by <> '';
CREATE TABLE IF NOT EXISTS memory_favorites (
  memory_id TEXT PRIMARY KEY REFERENCES memory_atoms(id) ON DELETE CASCADE,
  saved_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_forgetting_source ON memory_atoms(source_event_id) WHERE source_event_id <> '';
CREATE INDEX IF NOT EXISTS idx_forgetting_receipt ON turn_memory_receipts(created_at);

-- A QQ -> master rebind changes the current custodian, not the original snapshot or disclosure scope.
CREATE TRIGGER IF NOT EXISTS track_b_rebind_archive AFTER UPDATE OF owner_id ON memory_atoms
WHEN NEW.owner_id <> OLD.owner_id
BEGIN
  UPDATE memory_forgetting_ledger SET owner_id = NEW.owner_id
    WHERE memory_id = NEW.id AND owner_id = OLD.owner_id;
END;

-- === v0.3 FBC-Loop 功能级仿生认知闭环（混搭 Build vs. Borrow）===
CREATE TABLE IF NOT EXISTS memory_synaptic_tags (
  id             TEXT PRIMARY KEY,
  atom_id        TEXT NOT NULL,
  owner_id       TEXT NOT NULL DEFAULT 'user:master',
  scope          TEXT NOT NULL DEFAULT 'private',
  group_id       TEXT NOT NULL DEFAULT '',
  salience       REAL NOT NULL DEFAULT 0.25,
  occ_emotion    TEXT NOT NULL DEFAULT 'calm',
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  captured_count INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL DEFAULT 'tagged'
);
CREATE INDEX IF NOT EXISTS idx_syn_tags_part ON memory_synaptic_tags(owner_id, scope, group_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_syn_tags_atom ON memory_synaptic_tags(atom_id);

CREATE TABLE IF NOT EXISTS memory_capture_ledger (
  id                  TEXT PRIMARY KEY,
  src_id              TEXT NOT NULL,
  dst_id              TEXT NOT NULL,
  edge_type           TEXT NOT NULL,
  tag_atom_id         TEXT NOT NULL,
  captured_by_atom_id TEXT NOT NULL,
  owner_id            TEXT NOT NULL DEFAULT 'user:master',
  scope               TEXT NOT NULL DEFAULT 'private',
  group_id            TEXT NOT NULL DEFAULT '',
  delta               REAL NOT NULL DEFAULT 0,
  prev_weight         REAL NOT NULL DEFAULT 0,
  existed_before      INTEGER NOT NULL DEFAULT 1,
  status              TEXT NOT NULL DEFAULT 'active',
  created_at          INTEGER NOT NULL,
  revoked_at          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cap_ledger_atoms ON memory_capture_ledger(tag_atom_id, captured_by_atom_id, status);
CREATE INDEX IF NOT EXISTS idx_cap_ledger_edge ON memory_capture_ledger(src_id, dst_id, edge_type, status);

CREATE TABLE IF NOT EXISTS cognition_evc_bandit (
  bucket_key TEXT NOT NULL,
  action     TEXT NOT NULL,
  alpha      REAL NOT NULL DEFAULT 2.0,
  beta       REAL NOT NULL DEFAULT 2.0,
  w_rel      REAL NOT NULL DEFAULT 1.0,
  w_mem      REAL NOT NULL DEFAULT 0.85,
  w_int      REAL NOT NULL DEFAULT 0.95,
  w_tok      REAL NOT NULL DEFAULT 0.35,
  trials     INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (bucket_key, action)
);

CREATE TABLE IF NOT EXISTS cognition_turn_decisions (
  turn_id       TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  scope         TEXT NOT NULL DEFAULT 'private',
  group_id      TEXT NOT NULL DEFAULT '',
  bucket_key    TEXT NOT NULL,
  action        TEXT NOT NULL,
  evc_score     REAL NOT NULL DEFAULT 0,
  features_json TEXT NOT NULL DEFAULT '{}',
  credited      INTEGER NOT NULL DEFAULT 0,
  credit_reward REAL NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  credited_at   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_evc_dec_part ON cognition_turn_decisions(owner_id, scope, group_id, credited, created_at DESC);

-- Wave 2 (v0.4.0): B-PACE 分叉式自主追求、房间物件、成长里程碑与双向发现特征
CREATE TABLE IF NOT EXISTS pursuit_arcs (
  id                TEXT PRIMARY KEY,
  owner_id          TEXT NOT NULL DEFAULT 'user:master',
  topic             TEXT NOT NULL,
  title             TEXT NOT NULL,
  category          TEXT NOT NULL DEFAULT 'general',
  stage             TEXT NOT NULL DEFAULT 'spark' CHECK (stage IN ('spark','prepare','attempt','friction','completed','pivoted','shelved')),
  progress          REAL NOT NULL DEFAULT 0,
  reality_mode      TEXT NOT NULL DEFAULT 'room_imaginal' CHECK (reality_mode IN ('room_imaginal','verified_shared')),
  friction_note     TEXT NOT NULL DEFAULT '',
  outcome_summary   TEXT NOT NULL DEFAULT '',
  crystallized_taste TEXT NOT NULL DEFAULT '',
  room_object_id    TEXT NOT NULL DEFAULT '',
  started_at        INTEGER NOT NULL,
  last_step_at      INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pursuit_arcs_owner ON pursuit_arcs(owner_id, stage, updated_at DESC);

CREATE TABLE IF NOT EXISTS pursuit_steps (
  id              TEXT PRIMARY KEY,
  arc_id          TEXT NOT NULL REFERENCES pursuit_arcs(id) ON DELETE CASCADE,
  day_key         TEXT NOT NULL,
  stage           TEXT NOT NULL,
  progress_delta  REAL NOT NULL DEFAULT 0,
  progress_after  REAL NOT NULL DEFAULT 0,
  summary         TEXT NOT NULL,
  fork_cause      TEXT NOT NULL DEFAULT 'autonomous',
  user_input      TEXT NOT NULL DEFAULT '',
  witnessed       INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pursuit_steps_arc ON pursuit_steps(arc_id, created_at DESC);

CREATE TABLE IF NOT EXISTS room_objects (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL DEFAULT 'user:master',
  kind        TEXT NOT NULL DEFAULT 'keepsake',
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  origin_ref  TEXT NOT NULL DEFAULT '',
  placement   TEXT NOT NULL DEFAULT 'desk',
  pinned      INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_room_objects_owner ON room_objects(owner_id, pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS growth_milestones (
  id          TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL DEFAULT 'user:master',
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  ref_id      TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_growth_milestones_owner ON growth_milestones(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS latent_traits (
  id              TEXT PRIMARY KEY,
  owner_id        TEXT NOT NULL DEFAULT 'user:master',
  topic           TEXT NOT NULL,
  trait_text      TEXT NOT NULL,
  clue_text       TEXT NOT NULL DEFAULT '',
  visibility      TEXT NOT NULL DEFAULT 'unrevealed' CHECK (visibility IN ('unrevealed','hinted','noticed_by_user','shared_canon')),
  core_anchor     INTEGER NOT NULL DEFAULT 0,
  hint_count      INTEGER NOT NULL DEFAULT 0,
  last_hinted_at  INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_latent_traits_owner_topic ON latent_traits(owner_id, topic);
