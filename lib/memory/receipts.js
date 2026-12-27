/**
 * receipts.js —— 每轮透明记忆回执（Turn Memory Bar）与一键沉淀分类器（Capture）。
 */
import { addMemory, applyCorrection } from './store.js';
import { addNote } from './notes.js';
import { WorkingMemoryStore } from './runtime.js';

export class TurnReceiptStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	upsert({
		turnId,
		sessionId = '',
		ownerId = 'user:master',
		viewRevision = '',
		reads = [],
		writes = [],
		superseded = [],
		injected = [],
		suppressed = [],
		replyExcerpt = '',
		droppedLowScoreCount = 0
	}) {
		if (!turnId) return null;
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO turn_memory_receipts (
				turn_id, session_id, owner_id, view_revision, reads_json, writes_json, superseded_json,
				injected_json, suppressed_json, reply_excerpt, dropped_low_score, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(turn_id) DO UPDATE SET
				reads_json = excluded.reads_json,
				writes_json = excluded.writes_json,
				superseded_json = excluded.superseded_json,
				injected_json = excluded.injected_json,
				suppressed_json = excluded.suppressed_json,
				reply_excerpt = CASE WHEN excluded.reply_excerpt <> '' THEN excluded.reply_excerpt ELSE turn_memory_receipts.reply_excerpt END,
				dropped_low_score = excluded.dropped_low_score
		`).run(
			String(turnId),
			String(sessionId),
			String(ownerId),
			String(viewRevision),
			JSON.stringify(reads),
			JSON.stringify(writes),
			JSON.stringify(superseded),
			JSON.stringify(injected),
			JSON.stringify(suppressed),
			String(replyExcerpt ?? '').slice(0, 320),
			Number(droppedLowScoreCount) || 0,
			ts
		);
		return this.get(turnId);
	}

	setReplyExcerpt(turnId, replyExcerpt = '') {
		if (!turnId) return false;
		const res = this.db.prepare('UPDATE turn_memory_receipts SET reply_excerpt = ? WHERE turn_id = ?')
			.run(String(replyExcerpt ?? '').slice(0, 320), String(turnId));
		return res.changes > 0;
	}

	appendWrite(turnId, writeItem) {
		const existing = this.get(turnId);
		if (!existing) return null;
		const nextWrites = [...existing.writes, writeItem];
		this.db.prepare('UPDATE turn_memory_receipts SET writes_json = ? WHERE turn_id = ?')
			.run(JSON.stringify(nextWrites), String(turnId));
		return this.get(turnId);
	}

	get(turnId) {
		const row = this.db.prepare('SELECT * FROM turn_memory_receipts WHERE turn_id = ?').get(String(turnId));
		if (!row) return null;
		return {
			turnId: row.turn_id,
			sessionId: row.session_id,
			ownerId: row.owner_id,
			viewRevision: row.view_revision,
			reads: JSON.parse(row.reads_json || '[]'),
			writes: JSON.parse(row.writes_json || '[]'),
			superseded: JSON.parse(row.superseded_json || '[]'),
			injected: JSON.parse(row.injected_json || '[]'),
			suppressed: JSON.parse(row.suppressed_json || '[]'),
			replyExcerpt: String(row.reply_excerpt || ''),
			droppedLowScoreCount: row.dropped_low_score,
			createdAt: row.created_at
		};
	}

	listRecent({ ownerId = 'user:master', sessionId = '', limit = 20 } = {}) {
		const rows = sessionId
			? this.db.prepare('SELECT * FROM turn_memory_receipts WHERE owner_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), String(sessionId), limit)
			: this.db.prepare('SELECT * FROM turn_memory_receipts WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), limit);
		return rows.map((row) => ({
			turnId: row.turn_id,
			sessionId: row.session_id,
			ownerId: row.owner_id,
			viewRevision: row.view_revision,
			reads: JSON.parse(row.reads_json || '[]'),
			writes: JSON.parse(row.writes_json || '[]'),
			superseded: JSON.parse(row.superseded_json || '[]'),
			injected: JSON.parse(row.injected_json || '[]'),
			suppressed: JSON.parse(row.suppressed_json || '[]'),
			replyExcerpt: String(row.reply_excerpt || ''),
			droppedLowScoreCount: row.dropped_low_score,
			createdAt: row.created_at
		}));
	}
}

/** 一键记忆捕获（对应 dsh-mnemon 回复下脑图标：自动去重、判定落点并返回明确回执）。 */
export function captureToMemory(db, {
	ownerId = 'user:master',
	scope = 'private',
	text,
	title = '',
	target = 'auto', // 'auto' | 'working_memory' | 'atoms' | 'notes'
	importance = 'normal',
	supersedeTopic = '',
	worker = null,
	now = Date.now()
}) {
	const clean = String(text ?? '').trim();
	if (!clean) throw new Error('捕获内容不能为空');

	if (supersedeTopic) {
		const corr = applyCorrection(db, { ownerId, scope, newContent: clean, supersedeTopic, now });
		if (!corr.ok) return corr;
		worker?.enqueueRealtime?.(corr.id);
		return { ok: true, destination: 'atoms:correction', id: corr.id, superseded: corr.superseded };
	}

	let dest = target;
	if (dest === 'auto') {
		if (clean.length >= 160 || title) dest = 'notes';
		else if (importance === 'critical' || clean.length <= 45 && /(叫我|别叫我|忌口|习惯|永远|喜欢|不喜欢)/.test(clean)) dest = 'working_memory';
		else dest = 'atoms';
	}

	if (dest === 'working_memory') {
		const wm = new WorkingMemoryStore(db, { now: () => now });
		const res = wm.mutate(ownerId, {
			action: 'add',
			target: /(叫我|忌口|喜欢|习惯)/.test(clean) ? 'user' : 'memory',
			content: clean,
			importance: importance === 'critical' ? 'critical' : 'normal',
			pinned: importance === 'critical'
		});
		return { ok: true, destination: 'working_memory', revision: res.revision, deduplicated: !res.changed };
	}

	if (dest === 'notes') {
		const noteTitle = String(title || clean.slice(0, 20)).trim();
		const note = addNote(db, { ownerId, scope, title: noteTitle, body: clean, now });
		return { ok: true, destination: 'notes', id: note.id, revision: note.revision };
	}

	const atom = addMemory(db, {
		ownerId,
		scope,
		kind: 'fact',
		content: clean,
		importance: importance === 'critical' ? 0.92 : (importance === 'low' ? 0.28 : 0.64),
		now
	});
	if (atom.id) worker?.enqueueRealtime?.(atom.id);
	return {
		ok: true,
		destination: 'atoms',
		id: atom.id ?? atom.duplicateId ?? null,
		deduplicated: atom.reason === 'duplicate',
		stored: atom.stored
	};
}
