/**
 * vault.js —— 会话生命周期归档、检索与一键还原库（借鉴 dsh-archive-vault）。
 */
import { withTransaction } from './db.js';

export function archiveSession(db, { sessionId, title = '', summary = '', now = Date.now() }) {
	const sid = String(sessionId ?? '').trim();
	if (!sid) throw new Error('sessionId 不能为空');

	return withTransaction(db, () => {
		const sess = db.prepare('SELECT * FROM her_sessions WHERE session_id = ?').get(sid);
		const events = db.prepare('SELECT * FROM event_ledger WHERE session_id = ? ORDER BY created_at ASC').all(sid);
		if (!sess && events.length === 0) {
			throw new Error(`找不到可归档的会话: ${sid}`);
		}

		const ownerId = sess?.owner_id ?? events[0]?.owner_id ?? 'user:master';
		const channelId = sess?.channel_id ?? events[0]?.channel_id ?? '';
		const autoSummary = summary || events.slice(-4).map((e) => `${e.role}: ${String(e.content).slice(0, 40)}`).join(' | ');
		const cleanTitle = title || `${channelId || sid} (${new Date(now).toISOString().slice(0, 10)})`;

		db.prepare(`
			INSERT OR REPLACE INTO session_archives (
				session_id, channel_id, owner_id, title, summary, message_count, archived_at, payload_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`).run(sid, channelId, ownerId, cleanTitle, autoSummary, events.length, now, JSON.stringify({ session: sess, events }));

		db.prepare('DELETE FROM her_sessions WHERE session_id = ?').run(sid);
		return { ok: true, sessionId: sid, messageCount: events.length, title: cleanTitle };
	});
}

export function searchArchives(db, { ownerId = '', query = '', limit = 30 } = {}) {
	const q = String(query ?? '').trim();
	const clauses = [];
	const params = [];
	if (ownerId) {
		clauses.push('owner_id = ?');
		params.push(String(ownerId));
	}
	if (q) {
		clauses.push('(title LIKE ? OR summary LIKE ? OR channel_id LIKE ?)');
		params.push(`%${q}%`, `%${q}%`, `%${q}%`);
	}
	const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
	return db.prepare(`SELECT session_id, channel_id, owner_id, title, summary, message_count, archived_at FROM session_archives ${whereSql} ORDER BY archived_at DESC LIMIT ?`)
		.all(...params, limit);
}

export function restoreArchive(db, sessionId, now = Date.now()) {
	const sid = String(sessionId ?? '').trim();
	const row = db.prepare('SELECT * FROM session_archives WHERE session_id = ?').get(sid);
	if (!row) throw new Error(`找不到归档会话: ${sid}`);

	return withTransaction(db, () => {
		const payload = JSON.parse(row.payload_json || '{}');
		const s = payload.session;
		db.prepare(`
			INSERT OR REPLACE INTO her_sessions (session_id, channel_id, owner_id, preset_id, created_at, last_active_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(sid, row.channel_id, row.owner_id, s?.preset_id ?? '', s?.created_at ?? now, now);

		const insEv = db.prepare(`
			INSERT OR IGNORE INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const ev of Array.isArray(payload.events) ? payload.events : []) {
			insEv.run(ev.id, ev.session_id, ev.channel_id, ev.owner_id, ev.role, ev.content, ev.msg_id ?? '', ev.created_at ?? now);
		}
		db.prepare('DELETE FROM session_archives WHERE session_id = ?').run(sid);
		return { ok: true, sessionId: sid, restoredMessages: payload.events?.length ?? 0 };
	});
}

export function purgeArchive(db, sessionId) {
	return db.prepare('DELETE FROM session_archives WHERE session_id = ?').run(String(sessionId)).changes > 0;
}
