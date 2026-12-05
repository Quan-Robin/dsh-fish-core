/**
 * entities.js —— Tier 3 轻量实体索引与 1-hop 图谱关联检索（借鉴 dsh-mnemon entity-index）。
 *
 * 将跨事件出现的共同主体（人名、宠物、地点、设备、习惯）在写入时索引进 memory_entities，
 * 查询提到某实体时可 1-hop 捞回同一主体的关联记忆，且全程保持 SQL 作用域隐私隔离。
 */
import { extractCues } from '../retrieval/segment.js';
import { buildPrivacyWhereClause } from './store.js';

export function normalizeEntityKey(raw) {
	return String(raw ?? '')
		.normalize('NFKC')
		.toLowerCase()
		.replace(/\s+/g, '')
		.trim();
}

export function indexMemoryEntities(db, {
	memoryId,
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	content = '',
	keywords = '',
	explicitEntities = [],
	now = Date.now()
}) {
	const candidates = [
		...(Array.isArray(explicitEntities) ? explicitEntities : []),
		...extractCues(`${content} ${keywords}`, 8)
	];
	const stmt = db.prepare(`
		INSERT OR IGNORE INTO memory_entities (entity_key, display_name, memory_id, owner_id, scope, group_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`);
	const seen = new Set();
	for (const raw of candidates) {
		const disp = String(raw ?? '').normalize('NFKC').trim();
		const key = normalizeEntityKey(disp);
		if (!key || key.length < 2 || seen.has(key)) continue;
		seen.add(key);
		stmt.run(key, disp, String(memoryId), String(ownerId), scope, String(groupId ?? ''), now);
	}
	return [...seen];
}

export function listTopEntities(db, { ownerId = 'user:master', scope = 'private', groupId = '', limit = 30 } = {}) {
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
	return db.prepare(`
		SELECT e.entity_key, MAX(e.display_name) AS entity, COUNT(DISTINCT e.memory_id) AS count
		FROM memory_entities e
		JOIN memory_atoms m ON m.id = e.memory_id
		WHERE ${where.sql}
		GROUP BY e.entity_key
		ORDER BY count DESC, entity ASC
		LIMIT ?
	`).all(...where.params, limit);
}

/** 1-hop 实体关联记忆召回（按重要度与时间倒序）。 */
export function findRelatedByEntity(db, { ownerId = 'user:master', scope = 'private', groupId = '', entity = '', limit = 8 } = {}) {
	const key = normalizeEntityKey(entity);
	if (!key) return [];
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
	return db.prepare(`
		SELECT DISTINCT m.*
		FROM memory_entities e
		JOIN memory_atoms m ON m.id = e.memory_id
		WHERE ${where.sql} AND (e.entity_key = ? OR e.entity_key LIKE ?)
		ORDER BY CASE WHEN m.kind = 'correction' THEN 0 ELSE 1 END, m.importance DESC, m.updated_at DESC
		LIMIT ?
	`).all(...where.params, key, `%${key}%`, limit);
}
