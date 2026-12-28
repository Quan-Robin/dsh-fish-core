/**
 * assumption-reopen.js —— FBC-Loop 2.0 模块 1：三态洞察占位与温和重审。
 *
 * 状态语义（受连续认知原型 □ 占位符与 reopens_pass 启发，独立设计）：
 *   assumed  —— 暂默认成立，但显式保留未展开的适用边界（assumption_gap）
 *   reopened —— 被限定词/极性张力/外围线索撞开存疑（不直接清零、不滑跪）
 *   revised  —— 经核实后已被新洞察替代（保留 revised_from_id 溯源链）
 *   refuted  —— 明确强否认或源原子撤回
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from '../memory/db.js';
import { tokenizeForBm25 } from '../retrieval/segment.js';

export const VALID_INSIGHT_STATES = Object.freeze(['assumed', 'reopened', 'revised', 'refuted']);

export const NEGATION_DENIAL_RE = /(?:不是这样|哪有|胡说|别瞎猜|你记错了|才没有|早就不是|没这回事|瞎说)/;

export const QUALIFIER_REOPEN_RE = /(?:也不是|不完全是|只是不|其实只|看情况|分场合|偶尔|以前是|之前是|最近变|最近改|现在不|换口味|改口|改成|改吃|改喝|改看|改玩|不一定|说不准|没那么)/;

export const CLARIFICATION_CONFIRM_RE = /(?:对|没错|是的|确实|就是这样|我就是|只吃|只喝|改成|现在喜欢|其实爱|还是爱)/;

const POS_POLARITY_RE = /(?:喜欢|爱吃|爱喝|爱看|爱玩|常去|习惯|总是|每天|偏爱|想吃|超爱|最爱|爱用)/;
const NEG_POLARITY_RE = /(?:讨厌|不爱|不吃|不喝|戒了|很少|不想|厌烦|过敏|受不了|不太|不再|从不|拒绝|忌口)/;
const QUALIFIER_SHIFT_RE = /(?:以前|原来|其实只|只吃|只喝|不吃麻|不吃辣|微辣|免辣|去冰|无糖|换口味|看情况)/;

const STOP_TERMS = new Set([
	'平时', '时候', '觉得', '感觉', '比较', '经常', '最近', '现在', '以前', '原来',
	'其实', '只是', '不是', '没有', '有点', '一点', '这个', '那个', '什么', '怎么',
	'为什么', '因为', '所以', '但是', '不过', '偏好', '脉络', '近期', '惦记', '相处',
	'印象', '这几块', '聊得', '很多', '可以', '还是', '已经', '确实', '大概', '应该'
]);

const DEFAULT_GAPS = Object.freeze({
	preference: '适用场景、近期是否变化、是否有例外忌口尚未展开',
	promise: '当前进度、时间窗与是否已取消尚未展开',
	fact: '具体边界条件与近期变动尚未展开'
});

const DAY_MS = 86_400_000;

export function defaultAssumptionGapFor(kind = 'fact') {
	return DEFAULT_GAPS[kind] || DEFAULT_GAPS.fact;
}

function coreTermsOf(text = '') {
	const cleaned = String(text ?? '')
		.replace(/^[^：:]+[：:]/, '')
		.replace(/[「」『』“”"'()（）【】[\]，。；：！？,.;:!?]/g, ' ');
	const out = new Set();
	for (const tok of tokenizeForBm25(cleaned)) {
		const term = String(tok?.term || '').trim();
		if (term.length >= 2 && !STOP_TERMS.has(term)) out.add(term);
	}
	return out;
}

function chineseBigrams(text = '') {
	const cleaned = String(text ?? '')
		.replace(/^[^：:]+[：:]/, '')
		.replace(/[^\u4e00-\u9fa5]/g, '');
	const set = new Set();
	for (let i = 0; i + 1 < cleaned.length; i++) {
		const bg = cleaned.slice(i, i + 2);
		if (!STOP_TERMS.has(bg)) set.add(bg);
	}
	return set;
}

function sharedTerms(textA, textB) {
	const tA = coreTermsOf(textA);
	const tB = coreTermsOf(textB);
	const hits = [];
	for (const t of tA) {
		if (tB.has(t)) hits.push(t);
	}
	if (hits.length > 0) return hits;
	const bgA = chineseBigrams(textA);
	const bgB = chineseBigrams(textB);
	for (const bg of bgA) {
		if (bgB.has(bg)) hits.push(bg);
	}
	return hits;
}

function polarityOf(text = '') {
	const s = String(text ?? '');
	const pos = POS_POLARITY_RE.test(s);
	const neg = NEG_POLARITY_RE.test(s);
	if (pos && neg) return 'mixed';
	if (neg) return 'neg';
	if (pos) return 'pos';
	return 'neutral';
}

/**
 * 检测两条陈述之间是否存在主题重叠上的极性冲突或限定条件偏移。
 */
export function hasPolarityTension(textA = '', textB = '') {
	const shared = sharedTerms(textA, textB);
	if (shared.length === 0) return { tension: false, shared: [], kind: '' };
	const pA = polarityOf(textA);
	const pB = polarityOf(textB);
	const polarFlip = (pA === 'pos' && (pB === 'neg' || pB === 'mixed'))
		|| (pA === 'neg' && (pB === 'pos' || pB === 'mixed'))
		|| (pA === 'mixed' && (pB === 'pos' || pB === 'neg'));
	if (polarFlip) return { tension: true, shared, kind: 'polarity_flip' };
	if (QUALIFIER_SHIFT_RE.test(String(textB ?? '')) || QUALIFIER_SHIFT_RE.test(String(textA ?? ''))) {
		return { tension: true, shared, kind: 'qualifier_shift' };
	}
	return { tension: false, shared, kind: '' };
}

function normalizeScopeArgs(scope = 'private', groupId = '') {
	const s = scope === 'group' ? 'group' : 'private';
	return { scope: s, groupId: s === 'group' ? String(groupId ?? '') : '' };
}

/**
 * 温和重审：仅将活跃 assumed 洞察迁为 reopened（保留原陈述与置信度，绝不清零）。
 * absent-site 安全：行不存在、已撤回或已处于其他状态时静默返回 false。
 */
export function reopenInsight(db, id, { reason = '', cueId = '', now = Date.now() } = {}) {
	if (!db || !id) return false;
	const cleanReason = String(reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
	const cleanCueId = String(cueId ?? '').trim().slice(0, 120);
	return db.prepare(`
		UPDATE insight_nodes
		SET state = 'reopened',
			reopen_reason = ?,
			reopen_cue_id = ?,
			reopened_at = ?,
			updated_at = ?
		WHERE id = ? AND refuted = 0 AND state = 'assumed'
	`).run(cleanReason, cleanCueId, now, now, String(id)).changes > 0;
}

/**
 * 核实修订：在事务内把旧洞察标为 revised 并新建继承溯源链（revised_from_id）的洞察。
 */
export function reviseInsight(db, id, { statement = '', reason = '', evidenceIds = null, now = Date.now() } = {}) {
	if (!db || !id) return null;
	const cleanStmt = String(statement ?? '').replace(/\s+/g, ' ').trim().slice(0, 96);
	if (!cleanStmt) return null;
	return withTransaction(db, () => {
		const old = db.prepare('SELECT * FROM insight_nodes WHERE id = ?').get(String(id));
		if (!old || Number(old.refuted) === 1 || old.state === 'refuted' || old.state === 'revised') return null;

		let prevEv = [];
		try {
			const parsed = JSON.parse(String(old.evidence_ids_json || '[]'));
			if (Array.isArray(parsed)) prevEv = parsed;
		} catch { /* ignore */ }
		const nextEv = Array.isArray(evidenceIds)
			? [...new Set([...prevEv, ...evidenceIds].filter(Boolean))].slice(0, 8)
			: prevEv;

		db.prepare(`
			UPDATE insight_nodes
			SET state = 'revised',
				reopen_reason = CASE WHEN ? <> '' THEN ? ELSE reopen_reason END,
				updated_at = ?
			WHERE id = ?
		`).run(String(reason ?? '').slice(0, 80), String(reason ?? '').slice(0, 80), now, old.id);

		const newId = `ins_${randomUUID()}`;
		db.prepare(`
			INSERT INTO insight_nodes (
				id, owner_id, scope, group_id, state, assumption_gap,
				reopen_reason, reopen_cue_id, reopened_at, reopen_broach_count,
				revised_from_id, source_origin, statement, evidence_ids_json,
				confidence, refuted, use_count, last_used_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, 'assumed', ?, '', '', 0, 0, ?, 'direct_user', ?, ?, ?, 0, 0, 0, ?, ?)
		`).run(
			newId,
			old.owner_id,
			old.scope,
			String(old.group_id || ''),
			defaultAssumptionGapFor('fact'),
			old.id,
			cleanStmt,
			JSON.stringify(nextEv),
			Math.max(0.75, Number(old.confidence) || 0.72),
			now,
			now
		);
		return { id: newId, revisedFromId: old.id, statement: cleanStmt, evidenceIds: nextEv };
	});
}

function insightMatchesTopicOrRecent(ins, txt, now) {
	const recentlyUsed = Number(ins.last_used_at) > 0 && (now - Number(ins.last_used_at)) <= 600_000;
	const shared = sharedTerms(ins.statement, txt);
	const keyFrag = String(ins.statement || '').replace(/^[^：:]+[：:]/, '').slice(0, 8);
	const fragHit = Boolean(keyFrag && keyFrag.length >= 2 && txt.includes(keyFrag.slice(0, 3)));
	return { matched: recentlyUsed || shared.length > 0 || fragHit, shared, recentlyUsed };
}

/**
 * 评估用户输入对活跃洞察的挑战：区分「修订」「温和重审」「强否认」。
 * 返回本轮受影响的洞察数量（reopened + revised + refuted）。
 */
export function evaluateInsightChallenge(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	userText = '',
	cueId = '',
	now = Date.now(),
	allowRefute = true,
	ttlMs = 72 * 3_600_000
} = {}) {
	const txt = String(userText ?? '').trim();
	if (!db || !txt) return 0;
	const part = normalizeScopeArgs(scope, groupId);
	const rows = db.prepare(`
		SELECT * FROM insight_nodes
		WHERE owner_id = ? AND scope = ? AND (scope <> 'group' OR group_id = ?)
			AND refuted = 0 AND state IN ('assumed', 'reopened')
		ORDER BY CASE WHEN state = 'reopened' THEN 0 ELSE 1 END, updated_at DESC
		LIMIT 10
	`).all(String(ownerId), part.scope, part.groupId);

	let affected = 0;
	const hasQualifier = QUALIFIER_REOPEN_RE.test(txt);
	const hasHardDenial = NEGATION_DENIAL_RE.test(txt);
	const hasClarify = CLARIFICATION_CONFIRM_RE.test(txt);

	for (const ins of rows) {
		const check = insightMatchesTopicOrRecent(ins, txt, now);
		const tensionRes = hasPolarityTension(ins.statement, txt);

		if (ins.state === 'reopened') {
			const fresh = Number(ins.reopened_at) > 0 && (now - Number(ins.reopened_at)) <= ttlMs;
			if (!fresh) continue;
			if (!hasHardDenial && (check.shared.length > 0 || (check.recentlyUsed && hasClarify))) {
				const basePrefix = String(ins.statement || '').split(/[：:]/)[0] || '相处印象';
				const nextStmt = `${basePrefix}：${txt.slice(0, 48)}`.slice(0, 64);
				if (reviseInsight(db, ins.id, { statement: nextStmt, reason: `user_clarified:${txt.slice(0, 32)}`, now })) {
					affected += 1;
				}
			} else if (allowRefute && hasHardDenial && check.matched) {
				const ch = db.prepare(`
					UPDATE insight_nodes
					SET refuted = 1, state = 'refuted', confidence = 0.0, updated_at = ?
					WHERE id = ? AND refuted = 0
				`).run(now, ins.id).changes;
				if (ch > 0) affected += 1;
			}
			continue;
		}

		// state === 'assumed'
		if ((hasQualifier && check.matched) || tensionRes.tension) {
			const reason = tensionRes.tension
				? `${tensionRes.kind}:${txt.slice(0, 40)}`
				: `qualifier:${txt.slice(0, 40)}`;
			if (reopenInsight(db, ins.id, { reason, cueId, now })) {
				affected += 1;
			}
			continue;
		}

		if (allowRefute && hasHardDenial && check.matched) {
			const ch = db.prepare(`
				UPDATE insight_nodes
				SET refuted = 1, state = 'refuted', confidence = 0.0, updated_at = ?
				WHERE id = ? AND refuted = 0
			`).run(now, ins.id).changes;
			if (ch > 0) affected += 1;
		}
	}
	return affected;
}

/**
 * 选出最多 1 条待核实旧印象并自动冷却超时/超频条目。
 */
export function pickReopenedInsightHint(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	maxChars = 90,
	ttlMs = 72 * 3_600_000,
	maxBroaches = 2,
	onAccept = fn => fn(),
	now = Date.now()
} = {}) {
	if (!db) return { hint: '', insight: null };
	const part = normalizeScopeArgs(scope, groupId);
	// 自动冷却：超出 TTL 或达到最大求证次数后回退 assumed（不丢失历史证据）
	db.prepare(`
		UPDATE insight_nodes
		SET state = 'assumed', updated_at = ?
		WHERE owner_id = ? AND scope = ? AND (scope <> 'group' OR group_id = ?)
			AND refuted = 0 AND state = 'reopened'
			AND ((reopened_at > 0 AND ? - reopened_at > ?) OR reopen_broach_count >= ?)
	`).run(now, String(ownerId), part.scope, part.groupId, now, ttlMs, maxBroaches);

	const row = db.prepare(`
		SELECT * FROM insight_nodes
		WHERE owner_id = ? AND scope = ? AND (scope <> 'group' OR group_id = ?)
			AND refuted = 0 AND state = 'reopened' AND reopen_broach_count < ?
		ORDER BY reopened_at DESC, updated_at DESC
		LIMIT 1
	`).get(String(ownerId), part.scope, part.groupId, maxBroaches);
	if (!row) return { hint: '', insight: null };

	onAccept(() => db.prepare(`
		UPDATE insight_nodes
		SET reopen_broach_count = reopen_broach_count + 1, last_used_at = ?, updated_at = ?
		WHERE id = ? AND state = 'reopened' AND reopened_at = ? AND refuted = 0 AND reopen_broach_count < ?
	`).run(now, now, row.id, row.reopened_at, maxBroaches));

	const oldText = String(row.statement || '').replace(/\s+/g, ' ').trim().slice(0, 24);
	const rawReason = String(row.reopen_reason || '').replace(/^[a-z_]+:/, '').replace(/\s+/g, ' ').trim().slice(0, 18);
	const body = rawReason
		? `[待核实旧印象] 你原以为「${oldText}」，刚提到「${rawReason}」似有出入；气氛自然可顺嘴求证，别咬死也别立刻滑跪。`
		: `[待核实旧印象] 你原以为「${oldText}」，最近有点对不上；气氛自然可顺嘴求证，别咬死也别立刻滑跪。`;
	const hint = body.slice(0, Math.max(24, Number(maxChars) || 90));
	return { hint, insight: { ...row, reopen_broach_count: Number(row.reopen_broach_count || 0) + 1 } };
}

export function countReopenedInsights(db, { ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	if (!db) return 0;
	try {
		const part = normalizeScopeArgs(scope, groupId);
		const row = db.prepare(`
			SELECT COUNT(*) AS n FROM insight_nodes
			WHERE owner_id = ? AND scope = ? AND (scope <> 'group' OR group_id = ?)
				AND refuted = 0 AND state = 'reopened'
		`).get(String(ownerId), part.scope, part.groupId);
		return Number(row?.n) || 0;
	} catch {
		return 0;
	}
}

/** 源原子被拒记/删档时，级联撤销引用它的活跃洞察。 */
export function revokeInsightsByAtomIds(db, atomIds = [], { now = Date.now() } = {}) {
	if (!db) return 0;
	const idSet = new Set((Array.isArray(atomIds) ? atomIds : [atomIds]).map((x) => String(x || '').trim()).filter(Boolean));
	if (idSet.size === 0) return 0;
	let revoked = 0;
	try {
		const rows = db.prepare("SELECT id, evidence_ids_json FROM insight_nodes WHERE refuted = 0 AND state IN ('assumed', 'reopened')").all();
		const upd = db.prepare("UPDATE insight_nodes SET refuted = 1, state = 'refuted', confidence = 0.0, updated_at = ? WHERE id = ?");
		for (const row of rows) {
			let evIds = [];
			try {
				const parsed = JSON.parse(String(row.evidence_ids_json || '[]'));
				if (Array.isArray(parsed)) evIds = parsed;
			} catch { continue; }
			if (evIds.some((eid) => idSet.has(String(eid)))) {
				if (upd.run(now, row.id).changes > 0) revoked += 1;
			}
		}
	} catch { /* table absent */ }
	return revoked;
}

export function purgeInsightsForOwner(db, ownerId) {
	const oid = String(ownerId || '').trim();
	if (!db || !oid) return 0;
	try {
		return db.prepare('DELETE FROM insight_nodes WHERE owner_id = ?').run(oid).changes;
	} catch {
		return 0;
	}
}
