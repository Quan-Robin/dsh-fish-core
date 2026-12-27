/**
 * db.js —— Node 原生 node:sqlite 单库连接、事务原语与人物/向量元数据辅助。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from '../host/config.js';

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), 'schema.sql');

export const CURRENT_SCHEMA_VERSION = 2;

export function getSchemaVersion(db) {
	return Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
}

export function setSchemaVersion(db, version = CURRENT_SCHEMA_VERSION) {
	const v = Math.max(0, Math.floor(Number(version) || 0));
	db.exec(`PRAGMA user_version = ${v}`);
}

export function databasePath(env = process.env) {
	return join(resolveDataDir(env), 'fish-core.db');
}

export function openDatabase({ filePath = '', env = process.env } = {}) {
	const dbFile = filePath || databasePath(env);
	if (dbFile !== ':memory:') {
		mkdirSync(dirname(dbFile), { recursive: true });
	}
	const db = new DatabaseSync(dbFile);
	db.exec(`
		PRAGMA journal_mode = WAL;
		PRAGMA synchronous = NORMAL;
		PRAGMA foreign_keys = ON;
		PRAGMA busy_timeout = 5000;
	`);
	const schemaSql = readFileSync(SCHEMA_PATH, 'utf8');
	db.exec(schemaSql);
	const personCols = new Set(db.prepare('PRAGMA table_info(person)').all().map((c) => c.name));
	if (!personCols.has('bio')) db.exec("ALTER TABLE person ADD COLUMN bio TEXT NOT NULL DEFAULT ''");
	if (!personCols.has('aliases')) db.exec("ALTER TABLE person ADD COLUMN aliases TEXT NOT NULL DEFAULT ''");
	const relEventCols = new Set(db.prepare('PRAGMA table_info(relation_events)').all().map((c) => c.name));
	if (!relEventCols.has('delta_tension')) db.exec('ALTER TABLE relation_events ADD COLUMN delta_tension REAL NOT NULL DEFAULT 0');
	const slangCols = new Set(db.prepare('PRAGMA table_info(slang_entries)').all().map((c) => c.name));
	if (!slangCols.has('scope_kind')) db.exec("ALTER TABLE slang_entries ADD COLUMN scope_kind TEXT NOT NULL DEFAULT 'group'");
	if (!slangCols.has('example_reply')) db.exec("ALTER TABLE slang_entries ADD COLUMN example_reply TEXT NOT NULL DEFAULT ''");
	if (!slangCols.has('last_hit_at')) db.exec('ALTER TABLE slang_entries ADD COLUMN last_hit_at INTEGER NOT NULL DEFAULT 0');
	if (!slangCols.has('situation')) db.exec("ALTER TABLE slang_entries ADD COLUMN situation TEXT NOT NULL DEFAULT ''");
	if (!slangCols.has('register')) db.exec("ALTER TABLE slang_entries ADD COLUMN register TEXT NOT NULL DEFAULT 'casual'");
	if (!slangCols.has('evidence_json')) db.exec("ALTER TABLE slang_entries ADD COLUMN evidence_json TEXT NOT NULL DEFAULT '[]'");
	if (!slangCols.has('learned_batch')) db.exec("ALTER TABLE slang_entries ADD COLUMN learned_batch TEXT NOT NULL DEFAULT ''");
	if (!slangCols.has('hit_count')) db.exec('ALTER TABLE slang_entries ADD COLUMN hit_count INTEGER NOT NULL DEFAULT 0');
	if (!slangCols.has('good_count')) db.exec('ALTER TABLE slang_entries ADD COLUMN good_count INTEGER NOT NULL DEFAULT 0');
	const memCols = new Set(db.prepare('PRAGMA table_info(memory_atoms)').all().map((c) => c.name));
	if (!memCols.has('speaker_role')) db.exec("ALTER TABLE memory_atoms ADD COLUMN speaker_role TEXT NOT NULL DEFAULT 'user'");
	if (!memCols.has('persona_note')) db.exec("ALTER TABLE memory_atoms ADD COLUMN persona_note TEXT NOT NULL DEFAULT ''");
	if (!memCols.has('source_origin')) db.exec("ALTER TABLE memory_atoms ADD COLUMN source_origin TEXT NOT NULL DEFAULT 'direct_user'");
	if (!memCols.has('policy_json')) db.exec("ALTER TABLE memory_atoms ADD COLUMN policy_json TEXT NOT NULL DEFAULT '{}'");
	if (!memCols.has('epistemic_tier')) db.exec("ALTER TABLE memory_atoms ADD COLUMN epistemic_tier TEXT NOT NULL DEFAULT ''");
	if (!memCols.has('immortal')) db.exec('ALTER TABLE memory_atoms ADD COLUMN immortal INTEGER NOT NULL DEFAULT 0');
	const receiptCols = new Set(db.prepare('PRAGMA table_info(turn_memory_receipts)').all().map((c) => c.name));
	if (!receiptCols.has('injected_json')) db.exec("ALTER TABLE turn_memory_receipts ADD COLUMN injected_json TEXT NOT NULL DEFAULT '[]'");
	if (!receiptCols.has('suppressed_json')) db.exec("ALTER TABLE turn_memory_receipts ADD COLUMN suppressed_json TEXT NOT NULL DEFAULT '[]'");
	if (!receiptCols.has('reply_excerpt')) db.exec("ALTER TABLE turn_memory_receipts ADD COLUMN reply_excerpt TEXT NOT NULL DEFAULT ''");
	const edgeCols = new Set(db.prepare('PRAGMA table_info(memory_edges)').all().map((c) => c.name));
	if (!edgeCols.has('last_touched_at')) db.exec('ALTER TABLE memory_edges ADD COLUMN last_touched_at INTEGER NOT NULL DEFAULT 0');
	const loopCols = new Set(db.prepare('PRAGMA table_info(open_loops)').all().map((c) => c.name));
	if (!loopCols.has('timing_window')) db.exec("ALTER TABLE open_loops ADD COLUMN timing_window TEXT NOT NULL DEFAULT '2-14d'");
	if (!loopCols.has('pickup_strategy')) db.exec("ALTER TABLE open_loops ADD COLUMN pickup_strategy TEXT NOT NULL DEFAULT 'casual_ask'");
	if (!loopCols.has('last_reminded_at')) db.exec('ALTER TABLE open_loops ADD COLUMN last_reminded_at INTEGER NOT NULL DEFAULT 0');
	if (!loopCols.has('reminder_count')) db.exec('ALTER TABLE open_loops ADD COLUMN reminder_count INTEGER NOT NULL DEFAULT 0');
	if (!loopCols.has('broached_count')) db.exec('ALTER TABLE open_loops ADD COLUMN broached_count INTEGER NOT NULL DEFAULT 0');
	if (!loopCols.has('last_broached_at')) db.exec('ALTER TABLE open_loops ADD COLUMN last_broached_at INTEGER NOT NULL DEFAULT 0');
	const relLedgerCols = new Set(db.prepare('PRAGMA table_info(relation_ledger)').all().map((c) => c.name));
	if (!relLedgerCols.has('dependence')) db.exec('ALTER TABLE relation_ledger ADD COLUMN dependence REAL NOT NULL DEFAULT 0.2');
	if (!relLedgerCols.has('respect')) db.exec('ALTER TABLE relation_ledger ADD COLUMN respect REAL NOT NULL DEFAULT 0.5');
	const blockCols = new Set(db.prepare('PRAGMA table_info(episode_blocks)').all().map((c) => c.name));
	if (!blockCols.has('kind')) db.exec("ALTER TABLE episode_blocks ADD COLUMN kind TEXT NOT NULL DEFAULT 'dialogue'");
	const thoughtCols = new Set(db.prepare('PRAGMA table_info(private_thoughts)').all().map((c) => c.name));
	if (!thoughtCols.has('owner_id')) db.exec("ALTER TABLE private_thoughts ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'user:master'");
	if (!thoughtCols.has('scope')) db.exec("ALTER TABLE private_thoughts ADD COLUMN scope TEXT NOT NULL DEFAULT 'private'");
	if (!thoughtCols.has('source_atom_ids_json')) db.exec("ALTER TABLE private_thoughts ADD COLUMN source_atom_ids_json TEXT NOT NULL DEFAULT '[]'");
	if (!thoughtCols.has('status')) db.exec("ALTER TABLE private_thoughts ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
	const insightCols = new Set(db.prepare('PRAGMA table_info(insight_nodes)').all().map((c) => c.name));
	if (insightCols.size > 0) {
		if (!insightCols.has('group_id')) db.exec("ALTER TABLE insight_nodes ADD COLUMN group_id TEXT NOT NULL DEFAULT ''");
		if (!insightCols.has('state')) db.exec("ALTER TABLE insight_nodes ADD COLUMN state TEXT NOT NULL DEFAULT 'assumed'");
		if (!insightCols.has('assumption_gap')) db.exec("ALTER TABLE insight_nodes ADD COLUMN assumption_gap TEXT NOT NULL DEFAULT ''");
		if (!insightCols.has('reopen_reason')) db.exec("ALTER TABLE insight_nodes ADD COLUMN reopen_reason TEXT NOT NULL DEFAULT ''");
		if (!insightCols.has('reopen_cue_id')) db.exec("ALTER TABLE insight_nodes ADD COLUMN reopen_cue_id TEXT NOT NULL DEFAULT ''");
		if (!insightCols.has('reopened_at')) db.exec('ALTER TABLE insight_nodes ADD COLUMN reopened_at INTEGER NOT NULL DEFAULT 0');
		if (!insightCols.has('reopen_broach_count')) db.exec('ALTER TABLE insight_nodes ADD COLUMN reopen_broach_count INTEGER NOT NULL DEFAULT 0');
		if (!insightCols.has('revised_from_id')) db.exec("ALTER TABLE insight_nodes ADD COLUMN revised_from_id TEXT NOT NULL DEFAULT ''");
		if (!insightCols.has('source_origin')) db.exec("ALTER TABLE insight_nodes ADD COLUMN source_origin TEXT NOT NULL DEFAULT 'distilled'");
		db.exec("UPDATE insight_nodes SET state = 'refuted' WHERE refuted = 1 AND state = 'assumed'");
		db.exec('CREATE INDEX IF NOT EXISTS idx_insight_nodes_state ON insight_nodes(owner_id, scope, state, reopened_at DESC)');
	}
	if (getSchemaVersion(db) < CURRENT_SCHEMA_VERSION) {
		setSchemaVersion(db, CURRENT_SCHEMA_VERSION);
	}
	return db;
}

const TX_DEPTH = new WeakMap();

/** 单库可重入原子事务包装（外层 BEGIN IMMEDIATE，内层自动走 SQLite SAVEPOINT）。 */
export function withTransaction(db, fn) {
	const depth = TX_DEPTH.get(db) ?? 0;
	const sp = `sp_${depth}`;
	db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
	TX_DEPTH.set(db, depth + 1);
	try {
		const res = fn(db);
		db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
		return res;
	} catch (err) {
		try {
			if (depth === 0) db.exec('ROLLBACK');
			else {
				db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
				db.exec(`RELEASE SAVEPOINT ${sp}`);
			}
		} catch { /* 忽略二次回滚错误 */ }
		throw err;
	} finally {
		if (depth === 0) TX_DEPTH.delete(db);
		else TX_DEPTH.set(db, depth);
	}
}

export function getKv(db, key, fallback = null) {
	const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(String(key));
	if (!row) return fallback;
	try {
		return JSON.parse(row.value);
	} catch {
		return row.value;
	}
}

export function setKv(db, key, value, now = Date.now()) {
	const encoded = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value ?? null);
	db.prepare(`
		INSERT INTO kv (key, value, updated_at)
		VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`).run(String(key), encoded, now);
}

/** 幂等创建或获取主人 person 记录；绑定 QQ 时自动合并旧 qq_<uin> 数据，防 UNIQUE 崩溃与漏表丢数据。 */
const MASTER_MERGE_PLAIN_TABLES = [
	'her_sessions', 'event_ledger', 'memory_atoms', 'open_loops', 'bookings',
	'relation_events', 'style_exemplar_origins', 'cue', 'memory_notes', 'memory_entities',
	'turn_memory_receipts', 'session_archives', 'proactive_alarms', 'turn_traces',
	'episode_blocks', 'session_checkpoints', 'rituals', 'private_thoughts',
	'emotion_episodes', 'insight_nodes', 'dream_proposals', 'life_draftbox',
	'sticker_events', 'shared_artifacts', 'coplay_sessions', 'desktop_pending_proactives',
	'memory_forgetting_ledger', 'memory_synaptic_tags', 'memory_capture_ledger',
	'cognition_turn_decisions', 'pursuit_arcs', 'room_objects', 'growth_milestones'
];

const MASTER_MERGE_UNIQUE_TABLES = [
	'episode_rollups', 'inside_jokes', 'timeline_signals', 'belief_candidates',
	'style_profiles', 'person_dialect', 'latent_traits'
];

export function ensureMasterPerson(db, now = Date.now(), { masterName = '', masterQqUin = '', relationStartMode = 'familiar' } = {}) {
	const qq = String(masterQqUin ?? '').trim();
	const displayName = String(masterName || '').trim() || '你';
	const isStranger = relationStartMode === 'stranger';
	return withTransaction(db, () => {
		const existing = db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
		if (existing) {
			if (qq && existing.qq_uin !== qq) {
				const clash = db.prepare("SELECT * FROM person WHERE qq_uin = ? AND canonical_id <> 'master'").get(qq);
				if (clash) {
					const oldCid = String(clash.canonical_id);
					const oldOwner = `user:${oldCid}`;
					for (const tbl of MASTER_MERGE_PLAIN_TABLES) {
						try {
							db.prepare(`UPDATE ${tbl} SET owner_id = 'user:master' WHERE owner_id = ?`).run(oldOwner);
						} catch { /* ignore if table absent */ }
					}
					for (const tbl of MASTER_MERGE_UNIQUE_TABLES) {
						try {
							db.prepare(`UPDATE OR IGNORE ${tbl} SET owner_id = 'user:master' WHERE owner_id = ?`).run(oldOwner);
							db.prepare(`DELETE FROM ${tbl} WHERE owner_id = ?`).run(oldOwner);
						} catch { /* ignore if table absent */ }
					}
					try {
						db.prepare("DELETE FROM cognitive_briefs WHERE owner_id IN (?, 'user:master')").run(oldOwner);
					} catch { /* ignore */ }
					try {
						db.prepare("UPDATE OR IGNORE person_edges SET a = 'master' WHERE a = ?").run(oldCid);
						db.prepare("UPDATE OR IGNORE person_edges SET b = 'master' WHERE b = ?").run(oldCid);
						db.prepare('DELETE FROM person_edges WHERE a = ? OR b = ? OR a = b').run(oldCid, oldCid);
					} catch { /* ignore */ }
					try {
						const oldWm = db.prepare('SELECT * FROM working_memory WHERE owner_id = ?').all(oldOwner);
						for (const wm of oldWm) {
							const dup = db.prepare("SELECT id FROM working_memory WHERE owner_id = 'user:master' AND target = ? AND content = ?").get(wm.target, wm.content);
							if (dup) db.prepare('DELETE FROM working_memory WHERE id = ?').run(wm.id);
							else db.prepare("UPDATE working_memory SET owner_id = 'user:master' WHERE id = ?").run(wm.id);
						}
					} catch { /* ignore */ }
					try {
						const oldRel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(oldOwner);
						if (oldRel) {
							const masterRel = db.prepare("SELECT * FROM relation_ledger WHERE owner_id = 'user:master'").get();
							if (masterRel) {
								db.prepare("UPDATE relation_ledger SET affinity = MAX(affinity, ?), trust = MAX(trust, ?), updated_at = ? WHERE owner_id = 'user:master'")
									.run(Number(oldRel.affinity) || 0, Number(oldRel.trust) || 0, now);
								db.prepare('DELETE FROM relation_ledger WHERE owner_id = ?').run(oldOwner);
							} else {
								db.prepare("UPDATE relation_ledger SET owner_id = 'user:master' WHERE owner_id = ?").run(oldOwner);
							}
						}
					} catch { /* ignore */ }
					db.prepare('DELETE FROM person WHERE canonical_id = ?').run(oldCid);
				}
				db.prepare('UPDATE person SET qq_uin = ?, updated_at = ? WHERE canonical_id = ?').run(qq, now, 'master');
				return db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
			}
			return existing;
		}
		const clashNew = qq ? db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ?').get(qq) : null;
		const resolvedQq = (qq && !clashNew) ? qq : null;
		const initStage = isStranger ? 'stranger' : 'close';
		const initTrust = isStranger ? 0.2 : 0.9;
		const initAffinity = isStranger ? 0.15 : 0.85;
		db.prepare(`
			INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, trust_score, intimacy_score, created_at, updated_at)
			VALUES ('master', ?, ?, 1, ?, ?, ?, ?, ?)
		`).run(displayName, resolvedQq, initStage, initTrust, initAffinity, now, now);
		db.prepare(`
			INSERT OR IGNORE INTO relation_ledger (owner_id, stage, affinity, trust, tension, behavior_params_json, updated_at)
			VALUES ('user:master', ?, ?, ?, 0.0, '{}', ?)
		`).run(initStage, initAffinity, initTrust, now);
		if (clashNew) {
			return ensureMasterPerson(db, now, { masterName: displayName, masterQqUin: qq, relationStartMode });
		}
		return db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
	});
}

/** 通过 QQ 号解析人物（主人优先绑定到 master，好友分配独立 qq_<uin>）。 */
export function resolveOrCreateQqPerson(db, { qqUin, nickname = '', masterQqUin = '', now = Date.now() }) {
	const uin = String(qqUin ?? '').trim();
	if (!uin) return ensureMasterPerson(db, now);
	if (masterQqUin && uin === String(masterQqUin).trim()) {
		return ensureMasterPerson(db, now, { masterQqUin: uin });
	}
	const byQq = db.prepare('SELECT * FROM person WHERE qq_uin = ?').get(uin);
	if (byQq) {
		if (nickname && byQq.display_name !== nickname && !byQq.is_master) {
			db.prepare('UPDATE person SET display_name = ?, updated_at = ? WHERE canonical_id = ?')
				.run(String(nickname).slice(0, 32), now, byQq.canonical_id);
		}
		return db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(byQq.canonical_id);
	}
	const canonicalId = `qq_${uin}`;
	const name = String(nickname || `QQ_${uin}`).slice(0, 32);
	db.prepare(`
		INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, trust_score, intimacy_score, created_at, updated_at)
		VALUES (?, ?, ?, 0, 'acquaintance', 0.5, 0.35, ?, ?)
	`).run(canonicalId, name, uin, now, now);
	db.prepare(`
		INSERT OR IGNORE INTO relation_ledger (owner_id, stage, affinity, trust, tension, behavior_params_json, updated_at)
		VALUES (?, 'acquaintance', 0.35, 0.5, 0.0, '{}', ?)
	`).run(`user:${canonicalId}`, now);
	return db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(canonicalId);
}

export function readVecMeta(db) {
	return db.prepare('SELECT * FROM vec_meta WHERE id = 1').get() ?? null;
}

export function writeVecMeta(db, { generationId, baseUrl, model, preset = 'qwen3', dim = 0, now = Date.now() }) {
	db.prepare(`
		INSERT INTO vec_meta (id, generation_id, base_url, model, preset, dim, updated_at)
		VALUES (1, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			generation_id = excluded.generation_id,
			base_url = excluded.base_url,
			model = excluded.model,
			preset = excluded.preset,
			dim = excluded.dim,
			updated_at = excluded.updated_at
	`).run(generationId, String(baseUrl ?? ''), String(model ?? ''), String(preset ?? 'qwen3'), Number(dim) || 0, now);
}

/** 切换向量模型/端点/维度或手动重建时递增世代锁并清空旧向量。 */
export function bumpVecGeneration(db, { baseUrl = '', model = '', preset = 'qwen3', dim = 0, now = Date.now() } = {}) {
	return withTransaction(db, () => {
		const cur = readVecMeta(db);
		const nextGen = (cur?.generation_id ?? 0) + 1;
		db.prepare('DELETE FROM vec').run();
		writeVecMeta(db, { generationId: nextGen, baseUrl, model, preset, dim, now });
		return nextGen;
	});
}
