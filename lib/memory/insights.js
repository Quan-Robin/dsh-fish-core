/**
 * insights.js —— STARK 风格可读可证伪洞察图谱（2-5 条真实证据绑定 + 否定句自动证伪 + <=120 字限幅注入）。
 */
import { randomUUID } from 'node:crypto';
import { DURABLE_ATOM_SQL, GROUP_USE_SQL } from './projection.js';
import { buildPrivacyWhereClause } from './store.js';
import {
	defaultAssumptionGapFor,
	evaluateInsightChallenge,
	NEGATION_DENIAL_RE
} from '../cognition/assumption-reopen.js';

/** 从同作用域真实记忆原子（至少 2 条证据 ID）提炼洞察写入 insight_nodes。 */
export function distillInsights(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	now = Date.now()
} = {}) {
	if (!db) return [];
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId });
	const atoms = db.prepare(`
		SELECT id, kind, content, keywords, persona_note FROM memory_atoms m
		WHERE ${where.sql} AND importance >= 0.44 AND m.valid_from <= ? AND m.valid_to = 0 AND ${DURABLE_ATOM_SQL}
		  AND (? <> 'group' OR ${GROUP_USE_SQL})
		ORDER BY updated_at DESC LIMIT 20
	`).all(...where.params, now, scope);

	if (atoms.length < 2) return [];

	// 按主题/偏好或高共现关键词簇聚合 2-5 条证据
	const byKind = new Map();
	for (const a of atoms) {
		const k = a.kind || 'fact';
		if (!byKind.has(k)) byKind.set(k, []);
		byKind.get(k).push(a);
	}

	const created = [];
	const groupKey = scope === 'group' ? String(groupId ?? '') : '';
	const existing = db.prepare(`
		SELECT id, statement FROM insight_nodes
		WHERE owner_id = ? AND scope = ? AND (scope <> 'group' OR group_id = ?)
			AND refuted = 0 AND state IN ('assumed', 'reopened')
	`).all(String(ownerId), String(scope), groupKey);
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
		const gap = defaultAssumptionGapFor(kind);
		db.prepare(`
			INSERT INTO insight_nodes (
				id, owner_id, scope, group_id, state, assumption_gap, source_origin,
				statement, evidence_ids_json, confidence, refuted, use_count, last_used_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, 'assumed', ?, 'distilled', ?, ?, 0.72, 0, 0, 0, ?, ?)
		`).run(id, String(ownerId), String(scope), groupKey, gap, statement, JSON.stringify(evIds), now, now);
		created.push({ id, statement, evidenceIds: evIds, state: 'assumed', assumptionGap: gap });
		if (created.length >= 2) break;
	}
	return created;
}

export function listActiveInsights(db, { ownerId = 'user:master', scope = 'private', groupId = '', limit = 2, now = Date.now() } = {}) {
	if (!db) return [];
	const groupKey = scope === 'group' ? String(groupId ?? '') : '';
	return db.prepare(`
		SELECT * FROM insight_nodes
		WHERE owner_id = ? AND scope = ? AND (scope <> 'group' OR group_id = ?)
			AND refuted = 0 AND state = 'assumed' AND confidence >= 0.45
			AND NOT EXISTS (
				SELECT 1 FROM json_each(insight_nodes.evidence_ids_json) ev LEFT JOIN memory_atoms m ON m.id = ev.value
				WHERE m.id IS NULL OR m.status <> 'active' OR m.valid_from > ?
				  OR (insight_nodes.scope = 'private' AND (m.owner_id <> insight_nodes.owner_id OR m.scope = 'group'))
				  OR (insight_nodes.scope = 'group' AND m.scope <> 'shared' AND (m.scope <> 'group' OR m.group_id <> insight_nodes.group_id))
				  OR NOT ${DURABLE_ATOM_SQL} OR (? = 'group' AND NOT ${GROUP_USE_SQL})
			)
		ORDER BY confidence DESC, updated_at DESC
		LIMIT ?
	`).all(String(ownerId), String(scope), groupKey, now, scope, limit);
}

export function refuteInsight(db, id, { now = Date.now() } = {}) {
	if (!db || !id) return false;
	return db.prepare(`
		UPDATE insight_nodes
		SET refuted = 1, state = 'refuted', confidence = 0.0, updated_at = ?
		WHERE id = ?
	`).run(now, String(id)).changes > 0;
}

export function detectInsightRefutation(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	userText = '',
	cueId = '',
	now = Date.now(),
	assumptionReopenEnabled = true
} = {}) {
	const txt = String(userText ?? '').trim();
	if (!db || !txt) return 0;
	if (assumptionReopenEnabled !== false) {
		return evaluateInsightChallenge(db, { ownerId, scope, groupId, userText: txt, cueId, now, allowRefute: true });
	}
	if (!NEGATION_DENIAL_RE.test(txt)) return 0;
	const active = listActiveInsights(db, { ownerId, scope, groupId, limit: 6, now });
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
export function renderInsightContext(db, { ownerId = 'user:master', scope = 'private', groupId = '', maxChars = 120, now = Date.now() } = {}) {
	const rows = listActiveInsights(db, { ownerId, scope, groupId, limit: 2, now });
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
