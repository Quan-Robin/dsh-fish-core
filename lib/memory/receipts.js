/**
 * receipts.js —— 每轮透明记忆回执（Turn Memory Bar）与一键沉淀分类器（Capture）。
 */
import { addMemory, applyCorrection, isLiveAtom } from './store.js';
import { mayProject } from './projection.js';
import { addNote, readNote } from './notes.js';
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
		return row ? this._project([row])[0] : null;
	}

	listRecent({ ownerId = 'user:master', sessionId = '', limit = 20 } = {}) {
		const rows = sessionId
			? this.db.prepare('SELECT * FROM turn_memory_receipts WHERE owner_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), String(sessionId), limit)
			: this.db.prepare('SELECT * FROM turn_memory_receipts WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), limit);
		return this._project(rows);
	}

	// 旧回执也按当前权限展示。保留检索诊断 ID，不把同一段混合回答猜拆成“安全”的半句。
	_project(rows) {
		const now = this.now();
		const allowed = new Map();
		const atom = this.db.prepare('SELECT * FROM memory_atoms WHERE id = ? AND owner_id = ?');
		return rows.map(row => {
			const parse = raw => {
				try {
					const list = JSON.parse(raw || '[]');
					return Array.isArray(list) ? list.filter(Boolean) : [];
				} catch { return []; }
			};
			const ownerId = row.owner_id;
			let hideExcerpt = false;
			const project = ref => {
				const id = ref.id || ref.memoryId;
				const note = ref.tier === 'notes';
				const key = JSON.stringify([ownerId, note, id]);
				if (!allowed.has(key)) {
					const m = !note && id && atom.get(id, ownerId);
					allowed.set(key, note ? !!readNote(this.db, { id, ownerId, now }) :
						isLiveAtom(this.db, m, { now }) && mayProject(m, { group:m.scope === 'group' }));
				}
				if (allowed.get(key)) return ref;
				if (ref.preview || note || !ref.tier) hideExcerpt = true;
				return { id, tier:ref.tier, kind:ref.kind, score:ref.score, preview:'', redacted:true };
			};
			const reads = parse(row.reads_json).map(project);
			const injected = parse(row.injected_json).map(project);
			// 旧格式可能只留 tier 和 ID。注入有一项已失效就不能再给出混合摘录。
			if (injected.some(ref => ref.redacted)) hideExcerpt = true;
			return {
				turnId: row.turn_id, sessionId: row.session_id, ownerId, viewRevision: row.view_revision,
				reads, injected,
				writes: parse(row.writes_json),
				superseded: parse(row.superseded_json),
				suppressed: parse(row.suppressed_json),
				replyExcerpt: hideExcerpt ? '' : String(row.reply_excerpt || ''),
				droppedLowScoreCount: row.dropped_low_score,
				createdAt: row.created_at
			};
		});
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
