/**
 * notes.js —— Tier 2 叙事笔记/日记/长文档层（先搜封面，按需读取全文，严格隐私隔离）。
 */
import { randomUUID } from 'node:crypto';
import { bm25Search } from '../retrieval/bm25.js';

function scopeWhere({ ownerId, scope = 'private', groupId = '' }) {
	if (scope === 'group') {
		return {
			sql: "archived = 0 AND ((scope = 'group' AND group_id = ?) OR scope = 'shared')",
			params: [String(groupId ?? '')]
		};
	}
	return {
		sql: "archived = 0 AND owner_id = ? AND scope IN ('private', 'shared')",
		params: [String(ownerId || 'user:master')]
	};
}

export function addNote(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	title,
	summary = '',
	tags = '',
	body,
	now = Date.now()
}) {
	const cleanTitle = String(title ?? '').trim();
	const cleanBody = String(body ?? '').trim();
	if (!cleanTitle || !cleanBody) throw new Error('笔记必须同时包含 title 与 body');
	const cleanSummary = String(summary ?? '').trim() || cleanBody.slice(0, 90);
	const id = randomUUID();
	db.prepare(`
		INSERT INTO memory_notes (id, owner_id, scope, group_id, title, summary, tags, body, revision, archived, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
	`).run(id, String(ownerId), scope, String(groupId ?? ''), cleanTitle, cleanSummary, String(tags ?? ''), cleanBody, now, now);
	return { id, revision: 1 };
}

export function updateNote(db, { id, body, summary, title, tags, expectedRevision, now = Date.now() }) {
	const row = db.prepare('SELECT * FROM memory_notes WHERE id = ? AND archived = 0').get(String(id));
	if (!row) throw new Error(`笔记不存在: ${id}`);
	if (expectedRevision !== undefined && Number(expectedRevision) !== row.revision) {
		throw new Error(`笔记修订号冲突: expected=${expectedRevision}, actual=${row.revision}`);
	}
	const nextRev = row.revision + 1;
	db.prepare(`
		UPDATE memory_notes
		SET title = ?, summary = ?, tags = ?, body = ?, revision = ?, updated_at = ?
		WHERE id = ?
	`).run(
		title ?? row.title,
		summary ?? row.summary,
		tags ?? row.tags,
		body ?? row.body,
		nextRev,
		now,
		row.id
	);
	return { ok: true, id: row.id, revision: nextRev };
}

/** Search-Then-Read 第一步：只返回轻量化封面（title + summary + tags），不把长正文直接全塞上下文。 */
export function searchNoteCovers(db, { ownerId = 'user:master', scope = 'private', groupId = '', query = '', limit = 3 } = {}) {
	const w = scopeWhere({ ownerId, scope, groupId });
	const rows = db.prepare(`SELECT id, owner_id, scope, title, summary, tags, revision, updated_at FROM memory_notes WHERE ${w.sql} ORDER BY updated_at DESC LIMIT 100`)
		.all(...w.params);
	if (rows.length === 0) return [];
	if (!String(query ?? '').trim()) return rows.slice(0, limit);

	const docs = rows.map((r) => ({ id: r.id, content: `${r.title} ${r.summary}`, keywords: r.tags, raw: r }));
	const ranked = bm25Search(docs, query);
	return ranked.slice(0, limit).map((item) => ({ ...item.doc.raw, score: Number(item.score.toFixed(4)) }));
}

/** Search-Then-Read 第二步：按 ID 安全读取笔记全文（强制检验权限边界）。 */
export function readNote(db, { id, ownerId = 'user:master', scope = 'private', groupId = '' }) {
	const w = scopeWhere({ ownerId, scope, groupId });
	return db.prepare(`SELECT * FROM memory_notes WHERE id = ? AND ${w.sql}`).get(String(id), ...w.params) ?? null;
}

export function archiveNote(db, id, now = Date.now()) {
	const res = db.prepare('UPDATE memory_notes SET archived = 1, updated_at = ? WHERE id = ?').run(now, String(id));
	return res.changes > 0;
}
