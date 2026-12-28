/**
 * notes.js —— Tier 2 叙事笔记/日记/长文档层（先搜封面，按需读取全文，严格隐私隔离）。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from './db.js';
import { bm25Search } from '../retrieval/bm25.js';
import { restrictedRefKeys } from './projection.js';
import { buildScopePrivacyClause } from './store.js';

// 依赖只存不可独立还原原话的引用，不往笔记正文、封面或模型提示塞联系人标识。
const noteKey = id => `derived:note:${id}`;
const guideKey = key => `derived:guide:${key}`;

export function mergeSources(...refs) {
	const merged = { privateChat: refs.some(ref => ref?.privateChat === true) };
	for (const field of ['ownerIds', 'memoryIds', 'eventIds', 'groupIds']) {
		merged[field] = [...new Set(refs.flatMap(ref => Array.isArray(ref?.[field]) ? ref[field] : []).filter(Boolean))];
	}
	return merged;
}

// 即使调用方只交了事件或原子 ID，也让“删人”能找到由别人保管的混合封面。
function noteSources(db, sources) {
	const refs = mergeSources(sources);
	const atoms = db.prepare(`SELECT owner_id, source_event_id FROM memory_atoms
		WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(refs.memoryIds));
	const events = db.prepare(`SELECT DISTINCT owner_id FROM event_ledger
		WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(refs.eventIds));
	return mergeSources(refs, { ownerIds: [...atoms, ...events].map(r => r.owner_id), eventIds: atoms.map(r => r.source_event_id) });
}

export function guideSources(db, key) {
	return getKv(db, guideKey(key));
}

export function bindGuideSources(db, key, sources, now) {
	setKv(db, guideKey(key), mergeSources(sources), now);
}

/** 对无法拆分的衍生物整份停用。没有来源关系的手写笔记、旧人格等不按相似度猜归属。 */
export function invalidateDerivedSources(db, { ownerId, eventId, memoryId, groupId, now = Date.now(), deepOnly = false } = {}) {
	return withTransaction(db, () => {
		let notes = 0, guides = 0;
		const keys = db.prepare("SELECT key FROM kv WHERE key GLOB 'derived:*'").all();
		const drop = db.prepare('DELETE FROM kv WHERE key = ?');
		for (const { key } of keys) {
			const refs = getKv(db, key);
			if (!(ownerId && refs?.ownerIds?.includes(ownerId) || eventId && refs?.eventIds?.includes(eventId) ||
				memoryId && refs?.memoryIds?.includes(memoryId) || groupId && refs?.groupIds?.includes(groupId))) continue;
			if (key.startsWith('derived:note:')) {
				const id = key.slice('derived:note:'.length);
				if (deepOnly && !db.prepare("SELECT 1 FROM memory_notes WHERE id = ? AND tags LIKE 'deep_learn,%'").get(id)) continue;
				if (archiveNote(db, id, now)) notes++;
			} else if (key.startsWith('derived:guide:')) {
				const target = key.slice('derived:guide:'.length);
				if (target.startsWith('learning.deep.local:')) drop.run(target);
				else if (target === 'learning.deep.style_guide' || target.startsWith('learning.style.group:')) guides += drop.run(target).changes;
			} else continue;
			drop.run(key);
		}
		return { notes, guides };
	});
}

// 管理面板、显式查阅不受聊天注入开关限制。没有运行时配置时聊天侧默认不带周记。
const chatPolicy = new WeakMap();
export function setDeepNoteChatPolicy(db, enabled) {
	chatPolicy.set(db, enabled);
}

function scopeWhere({ ownerId, scope = 'private', groupId = '' }) {
	const base = buildScopePrivacyClause({ ownerId, scope, groupId, alias: '' });
	return {
		sql: `archived = 0 AND ${base.sql}`,
		params: base.params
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
	sources,
	now = Date.now()
}) {
	const cleanTitle = String(title ?? '').trim();
	const cleanBody = String(body ?? '').trim();
	if (!cleanTitle || !cleanBody) throw new Error('笔记必须同时包含 title 与 body');
	const cleanSummary = String(summary ?? '').trim() || cleanBody.slice(0, 90);
	const id = randomUUID();
	return withTransaction(db, () => {
		db.prepare(`
			INSERT INTO memory_notes (id, owner_id, scope, group_id, title, summary, tags, body, revision, archived, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
		`).run(id, String(ownerId), scope, String(groupId ?? ''), cleanTitle, cleanSummary, String(tags ?? ''), cleanBody, now, now);
		if (sources) setKv(db, noteKey(id), noteSources(db, sources), now);
		return { id, revision: 1 };
	});
}

export function updateNote(db, { id, body, summary, title, tags, expectedRevision, sources, now = Date.now() }) {
	const row = db.prepare('SELECT * FROM memory_notes WHERE id = ? AND archived = 0').get(String(id));
	if (!row) throw new Error(`笔记不存在: ${id}`);
	if (expectedRevision !== undefined && Number(expectedRevision) !== row.revision) {
		throw new Error(`笔记修订号冲突: expected=${expectedRevision}, actual=${row.revision}`);
	}
	const nextRev = row.revision + 1;
	return withTransaction(db, () => {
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
		if (sources) setKv(db, noteKey(row.id), noteSources(db, sources), now);
		return { ok: true, id: row.id, revision: nextRev };
	});
}

function visibleNotes(db, rows, now) {
	if (!rows.length) return [];
	const refs = Object.create(null), invalid = new Set();
	const sources = db.prepare(`SELECT n.value AS id, k.value AS refs FROM json_each(?) n
		JOIN kv k ON k.key = 'derived:note:' || n.value`).all(JSON.stringify(rows.map(r => r.id)));
	for (const { id, refs: raw } of sources) {
		let source;
		try { source = JSON.parse(raw); } catch { /* 破损的依赖不能当作没有来源 */ }
		if (Array.isArray(source?.memoryIds) && Array.isArray(source.eventIds)) refs[id] = source;
		else invalid.add(id);
	}
	const blocked = restrictedRefKeys(db, refs, now, { note:true });
	return rows.filter(row => !invalid.has(row.id) && !blocked.has(row.id));
}

/** Search-Then-Read 第一步：只返回轻量化封面（title + summary + tags），不把长正文直接全塞上下文。 */
export function searchNoteCovers(db, { ownerId = 'user:master', scope = 'private', groupId = '', query = '', limit = 3, forChat = false, now = Date.now() } = {}) {
	const w = scopeWhere({ ownerId, scope, groupId });
	if (forChat && !chatPolicy.get(db)?.()) {
		w.sql += " AND (',' || tags || ',') NOT LIKE '%,deep_learn,%' AND title NOT LIKE '深度复盘周记 · %'";
	}
	const rows = visibleNotes(db, db.prepare(`SELECT id, owner_id, scope, title, summary, tags, revision, updated_at FROM memory_notes WHERE ${w.sql} ORDER BY updated_at DESC LIMIT 100`)
		.all(...w.params), now);
	if (rows.length === 0) return [];
	if (!String(query ?? '').trim()) return rows.slice(0, limit);

	const docs = rows.map((r) => ({ id: r.id, content: `${r.title} ${r.summary}`, keywords: r.tags, raw: r }));
	const ranked = bm25Search(docs, query);
	return ranked.slice(0, limit).map((item) => ({ ...item.doc.raw, score: Number(item.score.toFixed(4)) }));
}

/** Search-Then-Read 第二步：按 ID 安全读取笔记全文（强制检验权限边界）。 */
export function readNote(db, { id, ownerId = 'user:master', scope = 'private', groupId = '', now = Date.now() }) {
	const w = scopeWhere({ ownerId, scope, groupId });
	const row = db.prepare(`SELECT * FROM memory_notes WHERE id = ? AND ${w.sql}`).get(String(id), ...w.params);
	return row && visibleNotes(db, [row], now).length ? row : null;
}

export function archiveNote(db, id, now = Date.now()) {
	const res = db.prepare('UPDATE memory_notes SET archived = 1, updated_at = ? WHERE id = ?').run(now, String(id));
	return res.changes > 0;
}
