import { randomUUID } from 'node:crypto';
import { withTransaction } from './db.js';
import { deactivateMemory, restoreMemory } from './store.js';

const DAY = 86_400_000;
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

// Fast context fades over weeks; familiarity and repeated use last for months. Eligibility is stricter than ranking.
export function temporalValue(row, now, config = {}) {
	const age = Math.max(0, (now - Math.max(row.created_at, row.valid_from)) / DAY);
	const idle = Math.min(age, Math.max(0, (now - Math.max(row.last_used_at, row.recalled_at || 0)) / DAY));
	const protectedAnchor = anchorKinds.has(row.kind) || row.importance >= 0.55 || row.access_count >= 3 ||
		Boolean(row.pinned || row.favorite || row.restored || row.linked || row.scope === 'shared');
	const utility = Number((0.55 * row.importance + 0.10 * row.confidence + 0.12 * 2 ** (-idle / 7) +
		0.13 * 2 ** (-age / 90) + 0.10 * Math.min(1, row.access_count / 3) * 2 ** (-idle / 365)).toFixed(5));
	const stale = age >= Math.max(30, Number(config.minAgeDays) || 90) && idle >= Math.max(14, Number(config.idleDays) || 60);
	return { utility, protectedAnchor, eligible: !protectedAnchor && stale && utility < 0.44 };
}

// Receipts distinguish an actual retrieval from an atom merely touched by nightly confidence decay.
// Recovered records remain protected: restoring one is an explicit signal of value.
function archive(db, scope, config, now, dryRun) {
	const batch = Math.min(300, Math.max(1, Math.floor(Number(config.batchSize) || 100)));
	const cutoff = now - Math.max(30, Number(config.minAgeDays) || 90) * DAY;
	const params = scope ? partition(scope) : [];
	if (config.enabled === false) return { dryRun, archived: 0, candidates: [], disabled: true };
	return withTransaction(db, () => {
		const recent = db.prepare(`SELECT json_extract(j.value, '$.id') AS id, MAX(r.created_at) AS ts
			FROM turn_memory_receipts r, json_each(CASE WHEN json_valid(r.reads_json) THEN r.reads_json ELSE '[]' END) j
			WHERE r.created_at >= ? AND j.type = 'object' AND json_extract(j.value, '$.tier') = 'atoms' GROUP BY 1`)
			.all(now - Math.max(60, Number(config.idleDays) || 60) * DAY);
		const reads = new Map(recent.map(r => [r.id, r.ts]));
		const rows = db.prepare(`SELECT m.* FROM memory_atoms m WHERE status = 'active' AND scope <> 'shared'
			${scope ? 'AND ' + exact : ''} AND kind IN ('episode','event','fact') AND importance < 0.55 AND access_count < 3
			AND created_at <= ? AND valid_from <= ? AND superseded_by = ''
			AND NOT EXISTS (SELECT 1 FROM memory_favorites WHERE memory_id = m.id)
			AND NOT EXISTS (SELECT 1 FROM working_memory w WHERE w.owner_id = m.owner_id AND (w.pinned = 1 OR w.importance = 'critical')
				AND (w.id = 'atom:' || m.id OR w.content = m.content))
			AND NOT EXISTS (SELECT 1 FROM memory_atoms old WHERE old.superseded_by <> '' AND old.superseded_by = m.id)
			AND NOT EXISTS (SELECT 1 FROM memory_forgetting_ledger f WHERE f.memory_id = m.id)
			ORDER BY m.created_at, m.id`).iterate(...params, cutoff, cutoff);
		const selected = [];
		for (const row of rows) {
			const value = temporalValue({ ...row, recalled_at: reads.get(row.id) }, now, config);
			if (value.eligible) selected.push({ row, utility: value.utility });
			if (selected.length === batch) break;
		}
		const save = db.prepare(`INSERT INTO memory_forgetting_ledger
			(id, memory_id, owner_id, scope, group_id, reason, utility, snapshot_json, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
		const candidates = selected.map(({ row, utility }) => {
			const reason = 'stale_low_utility';
			if (!dryRun) {
				save.run(randomUUID(), row.id, row.owner_id, row.scope, row.group_id, reason, utility, JSON.stringify(row), now);
				if (!deactivateMemory(db, row.id, now).deleted) throw new Error('归档状态已变化');
			}
			return { memoryId: row.id, reason, utility };
		});
		return { dryRun, archived: dryRun ? 0 : selected.length, candidates };
	});
}

export function runSelectiveForgetting(db, { config = {}, now = Date.now(), dryRun = false, ...scope } = {}) {
	return archive(db, scope, config, now, dryRun);
}

export function nightlyForgetting(db, config, now) {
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
