/**
 * db.js —— Node 原生 node:sqlite 单库连接、事务原语与人物/向量元数据辅助。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from '../host/config.js';

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), 'schema.sql');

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

/** 幂等创建或获取主人 person 记录。 */
export function ensureMasterPerson(db, now = Date.now(), { masterName = '主人', masterQqUin = '' } = {}) {
	const existing = db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
	if (existing) {
		const qq = String(masterQqUin ?? '').trim();
		if (qq && existing.qq_uin !== qq) {
			db.prepare('UPDATE person SET qq_uin = ?, updated_at = ? WHERE canonical_id = ?').run(qq, now, 'master');
			return db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
		}
		return existing;
	}
	const qq = String(masterQqUin ?? '').trim() || null;
	db.prepare(`
		INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, trust_score, intimacy_score, created_at, updated_at)
		VALUES ('master', ?, ?, 1, 'close', 0.9, 0.85, ?, ?)
	`).run(String(masterName || '主人'), qq, now, now);
	db.prepare(`
		INSERT OR IGNORE INTO relation_ledger (owner_id, stage, affinity, trust, tension, behavior_params_json, updated_at)
		VALUES ('user:master', 'close', 0.85, 0.9, 0.0, '{}', ?)
	`).run(now);
	return db.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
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
