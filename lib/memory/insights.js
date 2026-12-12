/**
 * insights.js —— STARK 风格可读可证伪洞察图谱（2-5 条真实证据绑定 + 否定句自动证伪 + <=120 字限幅注入）。
 */
import { randomUUID } from 'node:crypto';
import { buildPrivacyWhereClause } from './store.js';

const NEGATION_DENIAL_RE = /(?:不是这样|哪有|胡说|别瞎猜|你记错了|才没有|早就不是|没这回事|瞎说)/;

/** 从同作用域真实记忆原子（至少 2 条证据 ID）提炼洞察写入 insight_nodes。 */
export function distillInsights(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	now = Date.now()
} = {}) {
	if (!db) return [];
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: '' });
	const atoms = db.prepare(`
		SELECT id, kind, content, keywords, persona_note FROM memory_atoms
		WHERE ${where.sql} AND importance >= 0.44
		ORDER BY updated_at DESC LIMIT 20
	`).all(...where.params);

	if (atoms.length < 2) return [];

	// 按主题/偏好或高共现关键词簇聚合 2-5 条证据
	const byKind = new Map();
	for (const a of atoms) {
		const k = a.kind || 'fact';
		if (!byKind.has(k)) byKind.set(k, []);
		byKind.get(k).push(a);
	}

	const created = [];
	const existing = db.prepare('SELECT id, statement FROM insight_nodes WHERE owner_id = ? AND scope = ? AND refuted = 0')
		.all(String(ownerId), String(scope));
	const existingTexts = new Set(existing.map((e) => e.statement));

	for (const [kind, rows] of byKind.entries()) {
		if (rows.length < 2) continue;
		const evRows = rows.slice(0, Math.min(5, rows.length));
		const evIds = evRows.map((r) => r.id);
		const snippetA = String(evRows[0].content || '').replace(/\s+/g, ' ').trim().slice(0, 18);
		const snippetB = String(evRows[1].content || '').replace(/\s+/g, ' ').trim().slice(0, 18);
		const label = kind === 'preference' ? '偏好脉络' : (kind === 'promise' ? '近期惦记' : '相处印象');
		const statement = `${label}：平时聊得比较多的是「${snippetA}」和「${snippetB}」这几块`.slice(0, 56);
		if (existingTexts.has(statement)) continue;

		const id = `ins_${randomUUID()}`;
		db.prepare(`
			INSERT INTO insight_nodes (id, owner_id, scope, statement, evidence_ids_json, confidence, refuted, use_count, last_used_at, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, 0.72, 0, 0, 0, ?, ?)
		`).run(id, String(ownerId), String(scope), statement, JSON.stringify(evIds), now, now);
		created.push({ id, statement, evidenceIds: evIds });
		if (created.length >= 2) break;
	}
	return created;
}

export function listActiveInsights(db, { ownerId = 'user:master', scope = 'private', limit = 2 } = {}) {
	if (!db) return [];
	return db.prepare(`
		SELECT * FROM insight_nodes
		WHERE owner_id = ? AND scope = ? AND refuted = 0 AND confidence >= 0.45
		ORDER BY confidence DESC, updated_at DESC
		LIMIT ?
	`).all(String(ownerId), String(scope), limit);
}

export function refuteInsight(db, id, { now = Date.now() } = {}) {
	if (!db || !id) return false;
	return db.prepare(`
		UPDATE insight_nodes
		SET refuted = 1, confidence = 0.0, updated_at = ?
		WHERE id = ?
	`).run(now, String(id)).changes > 0;
}

export function detectInsightRefutation(db, { ownerId = 'user:master', scope = 'private', userText = '', now = Date.now() } = {}) {
	const txt = String(userText ?? '').trim();
	if (!db || !txt || !NEGATION_DENIAL_RE.test(txt)) return 0;
	const active = listActiveInsights(db, { ownerId, scope, limit: 6 });
	let refuted = 0;
	for (const ins of active) {
		// 仅当用户否定与最近一条注入过/相关洞察语义有 overlap 或刚使用过才证伪
		const keyFrag = String(ins.statement || '').replace(/^[^：]+：/, '').slice(0, 8);
		const recentlyUsed = ins.last_used_at > 0 && now - Number(ins.last_used_at) <= 600_000;
		if (recentlyUsed || (keyFrag && txt.includes(keyFrag.slice(0, 3)))) {
			if (refuteInsight(db, ins.id, { now })) refuted += 1;
		}
	}
	return refuted;
}

/** 渲染最多 2 条洞察且总字符严格 <= 120 字。 */
export function renderInsightContext(db, { ownerId = 'user:master', scope = 'private', maxChars = 120, now = Date.now() } = {}) {
	const rows = listActiveInsights(db, { ownerId, scope, limit: 2 });
	if (rows.length === 0) return '';
	const chosen = [];
	let totalLen = 0;
	for (const r of rows) {
		const s = String(r.statement || '').trim();
		if (!s) continue;
		if (totalLen + s.length > maxChars && chosen.length > 0) break;
		chosen.push(s.slice(0, maxChars - totalLen));
		totalLen += s.length;
		try {
			db.prepare('UPDATE insight_nodes SET use_count = use_count + 1, last_used_at = ?, updated_at = ? WHERE id = ?')
				.run(now, now, r.id);
		} catch { /* ignore */ }
	}
	return chosen.join('；').slice(0, maxChars);
}
