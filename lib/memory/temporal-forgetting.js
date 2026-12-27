import { randomUUID } from 'node:crypto';
import { expireDueOpenLoops } from './open-loops.js';
import { withTransaction } from './db.js';
import { deactivateMemories, hasCaptureLedger, restoreMemory } from './store.js';

const DAY = 86_400_000;
const CAPTURE_PROTECTION_MS = 30 * DAY;
const anchorKinds = new Set(['correction', 'boundary', 'promise', 'preference']);
const safeId = value => typeof value === 'string' && /^[^\s\0]{1,180}$/u.test(value);

function partition({ ownerId = 'user:master', scope = 'private', groupId = '' }) {
	if (!safeId(ownerId) || !/^user:[^:]+$/u.test(ownerId) || !['private', 'group', 'shared'].includes(scope) ||
		(scope === 'group' ? !safeId(groupId) : groupId !== '')) throw new RangeError('无效记忆范围');
	return [ownerId, scope, groupId];
}

const exact = 'owner_id = ? AND scope = ? AND group_id = ?';
export function setMemoryFavorite(db, { memoryId, favorite, now = Date.now(), ...scope }) {
	if (!safeId(memoryId) || typeof favorite !== 'boolean') throw new RangeError('请指定记忆和收藏状态');
	return withTransaction(db, () => {
		if (!db.prepare(`SELECT 1 FROM memory_atoms WHERE id = ? AND ${exact} AND status = 'active'`).get(memoryId, ...partition(scope))) return false;
		if (favorite) db.prepare('INSERT OR IGNORE INTO memory_favorites VALUES (?, ?)').run(memoryId, now);
		else db.prepare('DELETE FROM memory_favorites WHERE memory_id = ?').run(memoryId);
		return true;
	});
}

/** 一键「永远记得」：标记 memory_atoms.immortal，彻底免疫自然遗忘与重逢置信度软化。 */
export function setMemoryImmortal(db, { memoryId, immortal, now = Date.now(), ...scope }) {
	if (!safeId(memoryId) || typeof immortal !== 'boolean') throw new RangeError('请指定记忆和永久保留状态');
	return withTransaction(db, () => {
		const res = db.prepare(`UPDATE memory_atoms SET immortal = ?, updated_at = ? WHERE id = ? AND ${exact} AND status = 'active'`)
			.run(immortal ? 1 : 0, now, memoryId, ...partition(scope));
		return res.changes > 0;
	});
}

// Fast context fades over weeks; familiarity and repeated use last for months. Eligibility is stricter than ranking.
export function temporalValue(row, now, config = {}, lastCaptureAt = row.last_capture_at) {
	const age = Math.max(0, (now - Math.max(row.created_at, row.valid_from)) / DAY);
	const idle = Math.min(age, Math.max(0, (now - (Number(row.last_used_at) || 0)) / DAY));
	const captured = Number.isFinite(lastCaptureAt) && lastCaptureAt >= now - CAPTURE_PROTECTION_MS && lastCaptureAt <= now;
	const protectedAnchor = captured || anchorKinds.has(row.kind) || row.importance >= 0.55 || row.access_count >= 3 ||
		Boolean(row.immortal || row.pinned || row.favorite || row.restored || row.linked || row.scope === 'shared');
	const utility = Number((0.55 * row.importance + 0.10 * row.confidence + 0.12 * 2 ** (-idle / 7) +
		0.13 * 2 ** (-age / 90) + 0.10 * Math.min(1, row.access_count / 3) * 2 ** (-idle / 365)).toFixed(5));
	const stale = age >= Math.max(30, Number(config.minAgeDays) || 90) && idle >= Math.max(14, Number(config.idleDays) || 60);
	return { utility, protectedAnchor, eligible: !protectedAnchor && stale && utility < 0.44 };
}

// 账本两端各自核对归属。夜间全库扫描也不能用甲的捕获给乙续期；不更新真实使用时钟。
function protectedCaptures(db, params, now) {
	if (!hasCaptureLedger(db)) return new Map();
	const rows = db.prepare(`SELECT m.id, MAX(c.created_at) AS captured_at FROM memory_capture_ledger c
		JOIN memory_atoms m ON m.id IN (c.tag_atom_id, c.captured_by_atom_id)
			AND m.owner_id = c.owner_id AND m.scope = c.scope AND m.group_id = c.group_id
		WHERE c.status = 'active' AND c.created_at BETWEEN ? AND ?
			${params.length ? 'AND c.owner_id = ? AND c.scope = ? AND c.group_id = ?' : ''}
		GROUP BY m.id`).all(now - CAPTURE_PROTECTION_MS, now, ...params);
	return new Map(rows.map(row => [row.id, row.captured_at]));
}

// 回执记录看过什么，不是使用证据。只有真实使用时钟和次数参与价值计算。
// Recovered records remain protected: restoring one is an explicit signal of value.
function archive(db, scope, config, now, dryRun) {
	const batch = Math.min(300, Math.max(1, Math.floor(Number(config.batchSize) || 100)));
	const cutoff = now - Math.max(30, Number(config.minAgeDays) || 90) * DAY;
	const params = scope ? partition(scope) : [];
	if (config.enabled === false) return { dryRun, archived: 0, candidates: [], disabled: true };
	return withTransaction(db, () => {
		// 兼容旧前台手工归档：无视图版本的同一时点读写冲突让前台先完成。
		// 不延长 idle 窗口；新管线的准备/陪练回执和所有夜间归档均不参与此互斥。
		const busy = new Set();
		if (scope) {
			const reads = db.prepare(`SELECT json_extract(j.value, '$.id') AS id
				FROM turn_memory_receipts r, json_each(CASE WHEN json_valid(r.reads_json) THEN r.reads_json ELSE '[]' END) j
				WHERE r.owner_id = ? AND r.created_at = ? AND r.view_revision = ''
				AND j.type = 'object' AND json_extract(j.value, '$.tier') = 'atoms'`).all(params[0], now);
			for (const read of reads) busy.add(read.id);
		}
		const captures = protectedCaptures(db, params, now);
		const rows = db.prepare(`SELECT m.* FROM memory_atoms m WHERE status = 'active' AND scope <> 'shared'
			${scope ? 'AND ' + exact : ''} AND kind IN ('episode','event','fact') AND importance < 0.55 AND access_count < 3 AND immortal = 0
			AND created_at <= ? AND valid_from <= ? AND superseded_by = ''
			AND NOT EXISTS (SELECT 1 FROM memory_favorites WHERE memory_id = m.id)
			AND NOT EXISTS (SELECT 1 FROM working_memory w WHERE w.owner_id = m.owner_id AND (w.pinned = 1 OR w.importance = 'critical')
				AND (w.id = 'atom:' || m.id OR w.content = m.content))
			AND NOT EXISTS (SELECT 1 FROM memory_atoms old WHERE old.superseded_by <> '' AND old.superseded_by = m.id)
			AND NOT EXISTS (SELECT 1 FROM memory_forgetting_ledger f WHERE f.memory_id = m.id)
			ORDER BY m.created_at, m.id`).iterate(...params, cutoff, cutoff);
		const selected = [];
		for (const row of rows) {
			if (busy.has(row.id)) continue;
			const value = temporalValue(row, now, config, captures.get(row.id));
			if (value.eligible) selected.push({ row, utility: value.utility });
			if (selected.length === batch) break;
		}
		const save = db.prepare(`INSERT INTO memory_forgetting_ledger
			(id, memory_id, owner_id, scope, group_id, reason, utility, snapshot_json, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
		const candidates = selected.map(({ row, utility }) => {
			const reason = 'stale_low_utility';
			if (!dryRun) {
				save.run(randomUUID(), row.id, row.owner_id, row.scope, row.group_id, reason, utility, JSON.stringify(row), now);
			}
			return { memoryId: row.id, reason, utility };
		});
		// 在上述同一事务内，经公共失效入口批量调用 revokeCognitionForAtomIds，保留恢复账本。
		const archivedIds = candidates.map(c => c.memoryId);
		if (!dryRun && deactivateMemories(db, archivedIds, now).count !== archivedIds.length) throw new Error('归档状态已变化');
		return { dryRun, archived: dryRun ? 0 : selected.length, candidates };
	});
}

export function listUpcomingFadeMemories(db, { lookaheadDays = 14, config = {}, now = Date.now(), limit = 10, ...scope } = {}) {
	if (config?.enabled === false) return [];
	const params = partition(scope);
	const minAge = Math.max(30, Number(config.minAgeDays) || 90);
	const minIdle = Math.max(14, Number(config.idleDays) || 60);
	const lookahead = Math.max(1, Math.min(60, Number(lookaheadDays) || 14));
	const cap = Math.max(1, Math.min(50, Number(limit) || 10));
	const rows = db.prepare(`SELECT m.* FROM memory_atoms m WHERE status = 'active' AND scope <> 'shared'
		AND ${exact} AND kind IN ('episode','event','fact') AND importance < 0.55 AND access_count < 3 AND immortal = 0
		AND superseded_by = ''
		AND NOT EXISTS (SELECT 1 FROM memory_favorites WHERE memory_id = m.id)
		AND NOT EXISTS (SELECT 1 FROM memory_forgetting_ledger f WHERE f.memory_id = m.id)
		ORDER BY m.created_at ASC LIMIT 200`).all(...params);
	const captures = protectedCaptures(db, params, now);
	const out = [];
	for (const row of rows) {
		const val = temporalValue(row, now, config, captures.get(row.id));
		if (val.protectedAnchor || val.utility >= 0.44) continue;
		const age = Math.max(0, (now - Math.max(row.created_at, row.valid_from)) / DAY);
		const idle = Math.min(age, Math.max(0, (now - (Number(row.last_used_at) || 0)) / DAY));
		const remAge = Math.max(0, minAge - age);
		const remIdle = Math.max(0, minIdle - idle);
		const daysUntilFade = Math.ceil(Math.max(remAge, remIdle));
		if (daysUntilFade <= lookahead) {
			out.push({
				memoryId: row.id,
				content: row.content,
				kind: row.kind,
				importance: row.importance,
				utility: val.utility,
				createdAt: row.created_at,
				lastUsedAt: row.last_used_at,
				daysUntilFade
			});
			if (out.length >= cap) break;
		}
	}
	return out.sort((a, b) => a.daysUntilFade - b.daysUntilFade);
}

export function runSelectiveForgetting(db, { config = {}, now = Date.now(), dryRun = false, ...scope } = {}) {
	return archive(db, scope, config, now, dryRun);
}

export function nightlyForgetting(db, config, now) {
	if (config?.enabled !== false) expireDueOpenLoops(db, { now });
	return archive(db, null, config, now, false);
}

export function listForgettingLedger(db, { limit = 50, offset = 0, ...scope } = {}) {
	if (!Number.isSafeInteger(Number(offset)) || Number(offset) < 0 || !Number.isSafeInteger(Number(limit)) || Number(limit) < 1) {
		throw new RangeError('无效的翻页范围');
	}
	return db.prepare(`SELECT id, memory_id, reason, utility, archived_at, restored_at, snapshot_json
		FROM memory_forgetting_ledger f WHERE ${exact}
		AND EXISTS (SELECT 1 FROM memory_atoms m WHERE m.id = f.memory_id AND m.owner_id = f.owner_id
			AND m.scope = f.scope AND m.group_id = f.group_id)
		ORDER BY archived_at DESC, rowid DESC LIMIT ? OFFSET ?`)
		.all(...partition(scope), Math.min(200, Number(limit)), Number(offset))
		.map(({ snapshot_json, ...row }) => ({ ...row, snapshot: JSON.parse(snapshot_json) }));
}

export function restoreForgottenMemory(db, { memoryId, now = Date.now(), ...scope } = {}) {
	if (!safeId(memoryId)) throw new RangeError('请指定要恢复的记忆');
	return withTransaction(db, () => {
		const ledger = db.prepare(`SELECT * FROM memory_forgetting_ledger WHERE memory_id = ? AND ${exact} AND restored_at = 0`)
			.get(memoryId, ...partition(scope));
		const row = db.prepare(`SELECT * FROM memory_atoms WHERE id = ? AND ${exact} AND status = 'deleted' AND superseded_by = ''`)
			.get(memoryId, ...partition(scope));
		if (!ledger || !row || row.updated_at !== ledger.archived_at || row.content !== JSON.parse(ledger.snapshot_json).content) {
			return { ok: false, reason: 'not_archived' };
		}
		return restoreMemory(db, memoryId, now);
	});
}

// No fuzzy linking: two people or two facts with the same keywords must not acquire a shared history.
export function getFactEvolutionChain(db, { memoryId, now = Date.now(), ...scope } = {}) {
	if (!safeId(memoryId)) throw new RangeError('请指定事实 ID');
	const params = partition(scope);
	const fields = 'rowid AS seq, id, content, kind, status, superseded_by, valid_from, valid_to, created_at, updated_at';
	const get = db.prepare(`SELECT ${fields} FROM memory_atoms WHERE id = ? AND ${exact} AND status <> 'deleted'`);
	const parents = db.prepare(`SELECT id FROM memory_atoms WHERE superseded_by <> '' AND superseded_by = ? AND ${exact} AND status = 'superseded' LIMIT 256`);
	const pending = new Set([memoryId]), nodes = new Map();
	for (const id of pending) {
		if (nodes.size >= 256) throw new RangeError('事实链过长');
		const row = get.get(id, ...params);
		if (!row) continue;
		nodes.set(id, row);
		if (row.superseded_by) pending.add(row.superseded_by);
		for (const parent of parents.all(id, ...params)) pending.add(parent.id);
	}
	const from = new Map();
	for (const row of nodes.values()) {
		if (row.superseded_by) from.set(row.superseded_by, Math.max(from.get(row.superseded_by) || 0, row.valid_to || row.updated_at));
	}
	return [...nodes.values()].map(row => {
		const validFrom = row.valid_from || from.get(row.id) || row.created_at;
		const validTo = row.valid_to || (row.status === 'superseded' ? row.updated_at : 0);
		return { id: row.id, content: row.content, kind: row.kind, validFrom, validTo, status: row.status,
			supersededBy: nodes.has(row.superseded_by) ? row.superseded_by : null,
			current: row.status === 'active' && validFrom <= now && (!validTo || now < validTo) };
	}).sort((a, b) => a.validFrom - b.validFrom || nodes.get(a.id).seq - nodes.get(b.id).seq);
}
