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
import { isLiveEvent, applyCorrection, deactivateMemories } from './store.js';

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

export const DEFAULT_MEMORY_POLICY = Object.freeze({
	canUnderstand: true,
	canProactivelyMention: true,
	canAnswerDirectQuery: true,
	allowInGroup: false,
	allowInLearning: true,
	validScope: 'permanent', // 'permanent' | 'temporary_foresight' | 'valid_until'
	validUntil: 0
});

export function normalizeMemoryPolicy(raw = {}, { scope = 'private' } = {}) {
	let parsed = raw;
	if (typeof raw === 'string') {
		try { parsed = JSON.parse(raw || '{}'); } catch { parsed = {}; }
	}
	const src = parsed && typeof parsed === 'object' ? parsed : {};
	const defaultGroup = scope === 'group' || scope === 'shared';
	const validScope = ['permanent', 'temporary_foresight', 'valid_until'].includes(src.validScope)
		? src.validScope
		: 'permanent';
	return {
		canUnderstand: src.canUnderstand !== false,
		canProactivelyMention: src.canProactivelyMention !== false,
		canAnswerDirectQuery: src.canAnswerDirectQuery !== false,
		allowInGroup: typeof src.allowInGroup === 'boolean' ? src.allowInGroup : defaultGroup,
		allowInLearning: src.allowInLearning !== false,
		validScope,
		validUntil: Math.max(0, Number(src.validUntil) || 0)
	};
}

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
	const row = db.prepare('SELECT id, owner_id, scope, group_id, policy_json FROM memory_atoms WHERE id = ?').get(String(memoryId));
	if (!row) return { ok: false, error: '记忆不存在' };
	if (ownerId && row.owner_id !== ownerId) return { ok: false, error: '无权修改他人记忆' };
	if (scope && row.scope !== scope) return { ok: false, error: '记忆分区不匹配' };
	if (scope === 'group' && String(row.group_id || '') !== String(groupId || '')) return { ok: false, error: '群聊分区不匹配' };
	const current = normalizeMemoryPolicy(row.policy_json, { scope: row.scope });
	const merged = normalizeMemoryPolicy({ ...current, ...(patch || {}) }, { scope: row.scope });
	db.prepare('UPDATE memory_atoms SET policy_json = ?, updated_at = ? WHERE id = ?')
		.run(JSON.stringify(merged), now, row.id);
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

		if (policy.validScope === 'valid_until' && policy.validUntil > 0 && now > policy.validUntil) {
			suppressed.push({ id: mem.id, reason: 'policy_expired', epistemicTier });
			continue;
		}
		if (isGroup && !policy.allowInGroup && mem.scope !== 'group') {
			suppressed.push({ id: mem.id, reason: 'private_only_in_group', epistemicTier });
			continue;
		}
		if (!policy.canUnderstand) {
			suppressed.push({ id: mem.id, reason: 'cannot_understand', epistemicTier });
			continue;
		}
		if (!policy.canProactivelyMention && !(isDirectQuery && policy.canAnswerDirectQuery)) {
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

/**
 * 「你为什么这么说？」可验证证据抽屉数据构建。
 */
export function explainTurnReply(db, { turnId, ownerId = 'user:master', now = Date.now() } = {}) {
	if (!db || !turnId) return { ok: false, error: '缺少回合 ID' };
	const row = db.prepare('SELECT * FROM turn_memory_receipts WHERE turn_id = ?').get(String(turnId));
	if (!row) return { ok: false, error: '未找到该回合的记忆回执' };
	if (ownerId && row.owner_id !== ownerId) return { ok: false, error: '无权查看其他人的回合依据' };

	const safeParse = (s) => { try { return JSON.parse(s || '[]'); } catch { return []; } };
	const reads = safeParse(row.reads_json);
	const injected = safeParse(row.injected_json);
	const suppressed = safeParse(row.suppressed_json);

	const refs = (injected.length > 0 ? injected : reads.filter((r) => r?.tier === 'atoms'));
	const citations = [];
	for (const ref of refs) {
		const id = ref?.id || ref?.memoryId;
		if (!id) continue;
		const atom = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(String(id));
		if (!atom || atom.owner_id !== row.owner_id) continue;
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
		turnId: row.turn_id,
		replyExcerpt: String(row.reply_excerpt || ''),
		citations,
		suppressed,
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
			db.prepare('UPDATE memory_atoms SET confidence = MIN(confidence, 0.35), policy_json = ?, updated_at = ? WHERE id = ?')
				.run(JSON.stringify(policy), now, atom.id);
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
			db.prepare(`
				UPDATE memory_atoms
				SET speaker_role = 'assistant', epistemic_tier = ?, confidence = 0.25, policy_json = ?, updated_at = ?
				WHERE id = ?
			`).run(EPISTEMIC_TIERS.E4_assistant_inference, JSON.stringify(policy), now, atom.id);
			return { ok: true, action, memoryId: atom.id, epistemicTier: EPISTEMIC_TIERS.E4_assistant_inference, policy };
		}
		case 'remember_dont_broach': {
			return {
				...setMemoryPolicy(db, {
					memoryId: atom.id,
					ownerId: atom.owner_id,
					scope: atom.scope,
					groupId: atom.group_id || effGroup,
					patch: { canUnderstand: true, canProactivelyMention: false, canAnswerDirectQuery: true },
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
