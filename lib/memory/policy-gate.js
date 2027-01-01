/**
 * policy-gate.js —— 原创机制 #2：EP-CIG 认识论溯源防火墙与六维记忆使用策略门。
 * (Epistemic Provenance Firewall & 6-Axis Contextual-Integrity Governance Gate)
 *
 * 目标：
 * 1. 六维记忆使用策略：区分「理解」「主动提起(记住但别主动提)」「直接询问回应」「群聊可用」「参与学习」「有效期」；
 * 2. E1–E6 认识论分级 + 防溯源洗白防火墙（严禁将摘要/推测/转述洗白为 E1 原话或 E2 确认演化）；
 * 3. 「你为什么这么说？」可验证证据抽屉（explainTurnReply）与 6 项一键治理动作。
 */
import { withTransaction } from './db.js';
import { TurnReceiptStore } from './receipts.js';
import { isLiveEvent, applyCorrection, deactivateMemories, invalidatePolicyCopies } from './store.js';

export const EPISTEMIC_TIERS = Object.freeze({
	E1_verbatim_user: 'E1_verbatim_user',
	E2_confirmed_evolution: 'E2_confirmed_evolution',
	E3_summary_only: 'E3_summary_only',
	E4_assistant_inference: 'E4_assistant_inference',
	E5_group_hearsay: 'E5_group_hearsay',
	E6_manual_profile: 'E6_manual_profile'
});

export const EPISTEMIC_LABELS = Object.freeze({
	E1_verbatim_user: '原话实证',
	E2_confirmed_evolution: '后来确认',
	E3_summary_only: '模糊摘要',
	E4_assistant_inference: '我的推测',
	E5_group_hearsay: '群里听来的',
	E6_manual_profile: '档案录入'
});

export const EPISTEMIC_RANK = Object.freeze({
	E1_verbatim_user: 6,
	E2_confirmed_evolution: 5,
	E6_manual_profile: 4,
	E3_summary_only: 3,
	E5_group_hearsay: 2,
	E4_assistant_inference: 1
});

import { DEFAULT_MEMORY_POLICY, mayProject, normalizeMemoryPolicy } from './projection.js';
export { DEFAULT_MEMORY_POLICY, normalizeMemoryPolicy } from './projection.js';

export function getMemoryPolicy(db, memoryId) {
	if (!db || !memoryId) return { ...DEFAULT_MEMORY_POLICY };
	try {
		const row = db.prepare('SELECT scope, policy_json FROM memory_atoms WHERE id = ?').get(String(memoryId));
		if (!row) return { ...DEFAULT_MEMORY_POLICY };
		return normalizeMemoryPolicy(row.policy_json, { scope: row.scope });
	} catch {
		return { ...DEFAULT_MEMORY_POLICY };
	}
}

export function setMemoryPolicy(db, {
	memoryId,
	ownerId = 'user:master',
	scope = '',
	groupId = '',
	patch = {},
	now = Date.now()
} = {}) {
	if (!db || !memoryId) return { ok: false, error: '缺少记忆 ID' };
	const row = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(String(memoryId));
	if (!row) return { ok: false, error: '记忆不存在' };
	if (ownerId && row.owner_id !== ownerId) return { ok: false, error: '无权修改他人记忆' };
	if (scope && row.scope !== scope) return { ok: false, error: '记忆分区不匹配' };
	if (scope === 'group' && String(row.group_id || '') !== String(groupId || '')) return { ok: false, error: '群聊分区不匹配' };
	const current = normalizeMemoryPolicy(row.policy_json, { scope: row.scope });
	const merged = normalizeMemoryPolicy({ ...current, ...(patch || {}) }, { scope: row.scope });
	withTransaction(db, () => {
		db.prepare('UPDATE memory_atoms SET policy_json = ?, updated_at = ? WHERE id = ?')
			.run(JSON.stringify(merged), now, row.id);
		if (!mayProject({ ...row, policy_json: merged }) || (current.allowInGroup && !merged.allowInGroup)) {
			invalidatePolicyCopies(db, row, now);
		}
	});
	return { ok: true, memoryId: row.id, policy: merged };
}

/** 核验记忆的真实认识论等级（E1–E6），严禁无 event_ledger 依据却伪装成 E1 原话。 */
export function classifyEpistemicTier(db, atom, { now = Date.now() } = {}) {
	if (!atom) return EPISTEMIC_TIERS.E3_summary_only;
	const explicit = String(atom.epistemic_tier || '').trim();
	const origin = String(atom.source_origin || '').trim();
	const evtId = String(atom.source_event_id || '').trim();
	const hasVerifiedUserEvent = (() => {
		if (!db || !evtId) return false;
		try {
			const evt = db.prepare('SELECT id, owner_id, role, channel_id, content, created_at FROM event_ledger WHERE id = ?').get(evtId);
			if (!evt || evt.role !== 'user') return false;
			if (atom.owner_id && evt.owner_id !== atom.owner_id) return false;
			return isLiveEvent(db, evt, now);
		} catch {
			return false;
		}
	})();

	if (explicit && explicit in EPISTEMIC_RANK) {
		if (explicit === EPISTEMIC_TIERS.E1_verbatim_user && !hasVerifiedUserEvent) {
			return atom.kind === 'correction' ? EPISTEMIC_TIERS.E2_confirmed_evolution : EPISTEMIC_TIERS.E3_summary_only;
		}
		return explicit;
	}
	if (atom.kind === 'correction' || origin === 'user_correction') {
		return EPISTEMIC_TIERS.E2_confirmed_evolution;
	}
	if (origin === 'third_party' || (atom.scope === 'group' && atom.speaker_role !== 'assistant' && !hasVerifiedUserEvent)) {
		return EPISTEMIC_TIERS.E5_group_hearsay;
	}
	if (atom.speaker_role === 'assistant' || origin === 'assistant_inference') {
		return EPISTEMIC_TIERS.E4_assistant_inference;
	}
	if (hasVerifiedUserEvent) {
		return atom.scope === 'group' ? EPISTEMIC_TIERS.E5_group_hearsay : EPISTEMIC_TIERS.E1_verbatim_user;
	}
	if (origin === 'manual' || origin === 'panel' || origin === 'import') {
		return EPISTEMIC_TIERS.E6_manual_profile;
	}
	return EPISTEMIC_TIERS.E3_summary_only;
}

/**
 * 防溯源洗白防火墙（Non-Amplification Firewall）：
 * 后台汇总/巩固/梦境尝试写回或升格一条记忆时，绝不允许在无 verified user event_ledger 证据的情况下
 * 将低权威等级（E3/E4/E5）升格洗白为高权威（E1/E2）。
 */
export function enforceNonAmplification({
	prevTier = EPISTEMIC_TIERS.E4_assistant_inference,
	nextTier = EPISTEMIC_TIERS.E1_verbatim_user,
	hasVerifiedUserEvent = false
} = {}) {
	const prev = prevTier in EPISTEMIC_RANK ? prevTier : EPISTEMIC_TIERS.E3_summary_only;
	const next = nextTier in EPISTEMIC_RANK ? nextTier : prev;
	const prevRank = EPISTEMIC_RANK[prev];
	const nextRank = EPISTEMIC_RANK[next];
	if (nextRank > prevRank && (next === EPISTEMIC_TIERS.E1_verbatim_user || next === EPISTEMIC_TIERS.E2_confirmed_evolution) && !hasVerifiedUserEvent) {
		return { allowed: false, tier: prev, launderBlocked: true, reason: 'missing_verified_user_event' };
	}
	return { allowed: true, tier: next, launderBlocked: false, reason: '' };
}

/**
 * 在每轮组装动态上下文前执行六维情境完整性过滤：
 * - mentionable：可自然带出的记忆；
 * - silentConstraints：记住用于理解/避雷，但绝不可主动提起的静默背景约束；
 * - suppressed：本轮因策略（如仅私聊、已过期、禁止理解）而被拦截的记录（供透明回执审计）。
 */
export function filterMemoriesForTurn(db, memories = [], {
	scope = 'private',
	isDirectQuery = false,
	// 含混的提问只能收紧禁答项，不应反过来解锁整轮静默事实。
	queryLike = false,
	directId = '',
	now = Date.now()
} = {}) {
	const list = Array.isArray(memories) ? memories.filter(Boolean) : [];
	const mentionable = [];
	const silentConstraints = [];
	const suppressed = [];
	const isGroup = scope === 'group';

	for (const mem of list) {
		const policy = normalizeMemoryPolicy(mem.policy_json ?? mem.policy, { scope: mem.scope || scope });
		const epistemicTier = classifyEpistemicTier(db, mem, { now });
		const epistemicLabel = EPISTEMIC_LABELS[epistemicTier] || '模糊摘要';
		const annotated = { ...mem, policy, epistemicTier, epistemicLabel };

		if (policy.validScope === 'valid_until' && policy.validUntil > 0 && now >= policy.validUntil) {
			suppressed.push({ id: mem.id, reason: 'policy_expired', epistemicTier });
			continue;
		}
		if (isGroup && !policy.allowInGroup) {
			suppressed.push({ id: mem.id, reason: 'private_only_in_group', epistemicTier });
			continue;
		}
		if (!policy.canUnderstand) {
			suppressed.push({ id: mem.id, reason: 'cannot_understand', epistemicTier });
			continue;
		}
		const asked = isDirectQuery || (directId && directId === mem.id);
		if ((asked || queryLike) && !policy.canAnswerDirectQuery) {
			// 直接拒答时，不能靠“别主动提”约束：对方此刻已经主动问了。
			suppressed.push({ id: mem.id, reason: 'direct_query_disabled', epistemicTier });
			continue;
		}
		if (!asked && !policy.canProactivelyMention) {
			silentConstraints.push(annotated);
			suppressed.push({ id: mem.id, reason: 'silent_do_not_broach', epistemicTier });
			continue;
		}
		mentionable.push(annotated);
	}
	return { mentionable, silentConstraints, suppressed };
}

function extractDistinctiveTerms(text) {
	const cleaned = String(text ?? '')
		.replace(/[，。！？、；："'“”‘’()（）\[\]【】\s]+/g, ' ')
		.trim();
	const stop = new Set(['今天', '昨天', '明天', '最近', '以前', '后来', '喜欢', '不喜欢', '讨厌', '觉得', '因为', '所以', '但是', '不过', '已经', '可能', '应该', '记住', '不要', '别提', '我们', '你们', '他们', '自己', '这个', '那个', '事情', '时候', '东西', '可以', '不能', '没有', '不是']);
	const terms = [];
	const parts = cleaned.split(' ').filter((w) => w.length >= 2);
	for (const p of parts) {
		if (!stop.has(p)) terms.push(p);
		if (p.length >= 4) {
			for (let i = 0; i <= p.length - 2; i += 2) {
				const bi = p.slice(i, i + 2);
				if (!stop.has(bi) && bi.length === 2) terms.push(bi);
			}
		}
	}
	return [...new Set(terms)].slice(0, 8);
}

/** 轻量出站核验：若某条静默约束未获用户主动追问，检测回复是否误主动挑起其关键词。 */
export function checkSilentPolicyLeak(replyText = '', silentConstraints = []) {
	const reply = String(replyText ?? '').trim();
	if (!reply || !Array.isArray(silentConstraints) || silentConstraints.length === 0) {
		return { leaked: false, matchedIds: [], matchedTokens: [] };
	}
	const matchedIds = [];
	const matchedTokens = [];
	for (const item of silentConstraints) {
		const terms = extractDistinctiveTerms(item?.content || '');
		const hit = terms.find((t) => reply.includes(t));
		if (hit) {
			matchedIds.push(item.id || '');
			matchedTokens.push(hit);
		}
	}
	return { leaked: matchedIds.length > 0, matchedIds, matchedTokens };
}

const WEAK_EVIDENCE = new Set(['E3_summary_only', 'E3_rollup_summary', 'E4_assistant_inference', 'E5_group_hearsay']);
// 只处理有归属的强断言，不把「我猜」「你提过」等一般回忆也改成模板话。
const CERTAIN_ATTRIBUTION = /(?:你(?:上次|那天|之前|当时|刚才|以前)?(?:明明|明确|确实|亲自|亲口|自己){0,2}(?:答应过|承诺过|保证过|答应了|承诺了|保证了|的?原话(?:就是|是)|亲口说过|亲口说的|亲口说了|一字不差地说过)|你(?:上次|那天|之前|当时|刚才|以前)?(?:明明|明确|亲口|自己)说过|(?:我们|咱们)(?:上次|当时|之前)?(?:明明|早就|已经)?(?:说好了|约好了|达成了共识|和好了|和解了)|你(?:明明|早就|已经)原谅我了)/gu;

const WITH_QUOTE = new RegExp(`(${CERTAIN_ATTRIBUTION.source})(?:[：:]?[ \\t]*[“「『"]([^”」』"\\n]+)[”」』"])?`, 'gu');
function softenAttributions(text, matched) {
	return text.replace(WITH_QUOTE, (span, phrase, quote, at) => {
		const lead = text.slice(Math.max(0, at - 12), at);
		if (/(?:不是|并非|没有说|没说|没觉得|不确定|不记得|例如|比如|举例|别说|不要说|他说|她说)[：“「『"‘\s]*$/u.test(lead)) return span;
		matched.push(phrase);
		if (quote) return '我印象里好像是' + quote;
		const rest = text.slice(at + phrase.length);
		if (/和好|和解|原谅/u.test(phrase)) return '我还不确定咱俩是不是和好了';
		if (/^[，。！!？?；;、\s]|^$/u.test(rest)) return '这事我可能记岔了';
		return '我印象里好像是';
	});
}

function detectSilentLeak(text, constraints) {
	const silentLeak = checkSilentPolicyLeak(text, constraints);
	// 结构化关键词可能不在正文，尤其是短物件名，按整个标签匹配，不再拆成无关字片。
	for (const row of constraints) {
		const labels = Array.isArray(row?.keywords) ? row.keywords : String(row?.keywords || '').split(/[、，,；;\s]+/u);
		const hit = labels.find(s => typeof s === 'string' && s.length >= 2 && text.includes(s));
		if (hit && !silentLeak.matchedIds.includes(String(row.id || ''))) {
			silentLeak.leaked = true;
			silentLeak.matchedIds.push(String(row.id || ''));
			silentLeak.matchedTokens.push(hit);
		}
	}
	return silentLeak;
}

/** Stage 7：只根据本轮交来的证据上限裁决。候选或群聊身份均不能解锁静默项。 */
export function evaluateOutboundEpistemicGate(replyText, {
	silentConstraints = [], recalledMemories = [], highestTier = 'E1_verbatim_user',
	scope = 'private', isDirectQuery = false
} = {}) {
	const text = String(replyText ?? '');
	const constraints = isDirectQuery === true || !Array.isArray(silentConstraints) ? [] : silentConstraints;
	const matchedPhrases = [];
	const softened = WEAK_EVIDENCE.has(highestTier) ? softenAttributions(text, matchedPhrases) : text;
	const overclaim = { detected: matchedPhrases.length > 0, matchedPhrases, highestTier };
	// 两个门串联：降级的新措辞也不能把静默项带回来。
	const original = detectSilentLeak(text, constraints);
	const silentLeak = original.leaked || softened === text ? original : detectSilentLeak(softened, constraints);
	if (silentLeak.leaked) {
		// 单字不可能包含检测器识别的任何二字及以上特征；不要在替代句里解释拦截原因。
		return { ok:false, action:'block', silentLeak, overclaim, sanitizedText:'嗯', reason:'silent_policy_leak' };
	}
	if (overclaim.detected) {
		return { ok:false, action:'downgrade', silentLeak, overclaim, sanitizedText:softened, reason:'weak_evidence_overclaim' };
	}
	return { ok:true, action:'allow', silentLeak, overclaim, sanitizedText:text, reason:'' };
}

/**
 * 「你为什么这么说？」可验证证据抽屉数据构建。
 */
export function explainTurnReply(db, { turnId, ownerId = 'user:master', now = Date.now() } = {}) {
	if (!db || !turnId) return { ok: false, error: '缺少回合 ID' };
	const receipt = new TurnReceiptStore(db, { now: () => now }).get(turnId);
	if (!receipt) return { ok: false, error: '未找到该回合的记忆回执' };
	if (ownerId && receipt.ownerId !== ownerId) return { ok: false, error: '无权查看其他人的回合依据' };

	// “读到过”不代表“用了”。尤其是被策略阻断的候选，不能从解释抽屉反向公开。
	const citations = [];
	for (const ref of receipt.injected) {
		if (ref.redacted) continue;
		const id = ref?.id || ref?.memoryId;
		if (!id) continue;
		const atom = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(String(id));
		if (!atom || atom.owner_id !== receipt.ownerId) continue;
		const tier = classifyEpistemicTier(db, atom, { now });
		const policy = normalizeMemoryPolicy(atom.policy_json, { scope: atom.scope });
		const d = new Date(Number(atom.created_at) || now);
		const dateLabel = `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
		const reasonPhrase = tier === EPISTEMIC_TIERS.E1_verbatim_user
			? `${dateLabel}，你当时直接提到过`
			: tier === EPISTEMIC_TIERS.E2_confirmed_evolution
				? `${dateLabel}，你后来确认更新过`
				: tier === EPISTEMIC_TIERS.E4_assistant_inference
					? '这是我结合以往聊天形成的推测，不是你明确说过的结论'
					: tier === EPISTEMIC_TIERS.E5_group_hearsay
						? `${dateLabel}，这是我在群里听来的`
						: tier === EPISTEMIC_TIERS.E6_manual_profile
							? '这是记录档案里手动填的资料'
							: `${dateLabel}，我记得大概是这样（无原话核对）`;
		citations.push({
			memoryId: atom.id,
			content: atom.content,
			dateLabel,
			epistemicTier: tier,
			epistemicLabel: EPISTEMIC_LABELS[tier] || '模糊摘要',
			explanation: reasonPhrase,
			immortal: Boolean(atom.immortal),
			policy
		});
	}

	return {
		ok: true,
		turnId: receipt.turnId,
		replyExcerpt: receipt.replyExcerpt,
		citations,
		suppressed: receipt.suppressed,
		availableActions: [
			{ id: 'misunderstood', label: '你理解错了' },
			{ id: 'evolved_now', label: '以前是这样，现在变了' },
			{ id: 'not_my_words', label: '这不是我说的' },
			{ id: 'remember_dont_broach', label: '记住，但别主动提' },
			{ id: 'private_only', label: '只在私聊里使用' },
			{ id: 'forget_all', label: '忘掉这件事' }
		]
	};
}

/** 6 项一键治理动作（从「你为什么这么说？」抽屉直接落库并可审计）。 */
export function applyReplyGovernanceAction(db, {
	memoryId,
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	action = '',
	newContent = '',
	now = Date.now()
} = {}) {
	if (!db || !memoryId) return { ok: false, error: '缺少记忆 ID' };
	const atom = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(String(memoryId));
	if (!atom) return { ok: false, error: '记忆不存在' };
	if (ownerId && atom.owner_id !== ownerId) return { ok: false, error: '无权修改他人记忆' };

	const effScope = scope || atom.scope || 'private';
	const effGroup = effScope === 'group' ? String(groupId || atom.group_id || '') : '';

	switch (action) {
		case 'misunderstood': {
			const policy = normalizeMemoryPolicy(atom.policy_json, { scope: atom.scope });
			policy.allowInLearning = false;
			withTransaction(db, () => {
				db.prepare('UPDATE memory_atoms SET confidence = MIN(confidence, 0.35), policy_json = ?, updated_at = ? WHERE id = ?')
					.run(JSON.stringify(policy), now, atom.id);
				invalidatePolicyCopies(db, atom, now);
			});
			return { ok: true, action, memoryId: atom.id, confidence: 0.35, policy };
		}
		case 'evolved_now': {
			const nextText = String(newContent || '').trim();
			if (!nextText) return { ok: false, error: '请填写现在的新情况' };
			const corr = applyCorrection(db, {
				ownerId: atom.owner_id,
				scope: atom.scope,
				groupId: atom.group_id || effGroup,
				newContent: nextText,
				supersedeIds: [atom.id],
				now
			});
			if (corr?.id) {
				db.prepare('UPDATE memory_atoms SET epistemic_tier = ? WHERE id = ?')
					.run(EPISTEMIC_TIERS.E2_confirmed_evolution, corr.id);
			}
			return { ok: Boolean(corr?.ok), action, oldMemoryId: atom.id, newMemoryId: corr?.id || null };
		}
		case 'not_my_words': {
			const policy = normalizeMemoryPolicy(atom.policy_json, { scope: atom.scope });
			policy.canProactivelyMention = false;
			policy.allowInLearning = false;
			withTransaction(db, () => {
				db.prepare(`
					UPDATE memory_atoms
					SET speaker_role = 'assistant', epistemic_tier = ?, confidence = 0.25, policy_json = ?, updated_at = ?
					WHERE id = ?
				`).run(EPISTEMIC_TIERS.E4_assistant_inference, JSON.stringify(policy), now, atom.id);
				invalidatePolicyCopies(db, atom, now);
			});
			return { ok: true, action, memoryId: atom.id, epistemicTier: EPISTEMIC_TIERS.E4_assistant_inference, policy };
		}
		case 'remember_dont_broach': {
			return {
				...setMemoryPolicy(db, {
					memoryId: atom.id,
					ownerId: atom.owner_id,
					scope: atom.scope,
					groupId: atom.group_id || effGroup,
					patch: { canProactivelyMention: false },
					now
				}),
				action
			};
		}
		case 'private_only': {
			return {
				...setMemoryPolicy(db, {
					memoryId: atom.id,
					ownerId: atom.owner_id,
					scope: atom.scope,
					groupId: atom.group_id || effGroup,
					patch: { allowInGroup: false },
					now
				}),
				action
			};
		}
		case 'forget_all': {
			const res = withTransaction(db, () => deactivateMemories(db, [atom.id], now));
			return { ok: res.count > 0, action, memoryId: atom.id, deactivated: res.count };
		}
		default:
			return { ok: false, error: `未知治理动作: ${action}` };
	}
}
