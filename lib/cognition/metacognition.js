/**
 * metacognition.js —— UMCL M1/M2：零 LLM 热路径的确定性元认知监控与因果归因校准。
 *
 * 原则：
 * - 零额外 LLM 调用、零静态前缀侵入（保持 KV 前缀缓存指纹稳定）；
 * - 静音结构控制 > 口头元独白（不向模型暴露原始数值置信度，避免心理医生腔/AI 味）；
 * - 因果归因分流：认识论失误（记错/记混）不惩罚 EVC 陪伴温度权重，改为校准弱证据置信度与局部 FOK 阈值。
 */
import { getKv, setKv } from '../memory/db.js';
import { classifyEpistemicTier } from '../memory/policy-gate.js';
import { DISPUTE_OR_QUOTE_RE, inferEpistemicTierForAtom } from '../retrieval/evidence-backread.js';

const DAY_MS = 86_400_000;
const CAL_TTL_MS = 7 * DAY_MS;
const MAX_ERROR_PATTERNS = 8;

export const TIER_WEIGHTS = Object.freeze({
	E1_verbatim_user: 1.0,
	E2_confirmed_evolution: 0.92,
	E6_manual_profile: 0.85,
	E3_summary_only: 0.62,
	E3_rollup_summary: 0.62,
	E4_assistant_inference: 0.42,
	E5_group_hearsay: 0.34
});

const WEAK_TIERS = new Set(['E3_summary_only', 'E3_rollup_summary', 'E4_assistant_inference', 'E5_group_hearsay']);
const PROTECTED_KINDS = new Set(['correction', 'boundary', 'promise']);

const EPISTEMIC_ERROR_RE = /(?:记错了|记串了|记混了|我什么时候说过|我哪有说|我没说过|不是我说的|别瞎编|胡说|乱说|说错了|胡扯|编的吧|瞎猜)/u;
const PACING_INTRUSION_RE = /(?:先别问|别问了|别再问|别提了|不想聊|少说点|烦死|吵死了|别烦我|闭嘴|滚|不用你管|打断|没问你|别啰嗦|话太多)/u;
const COMPREHENSION_MISMATCH_RE = /(?:搞错了|理解错了|不是这个意思|会错意|曲解|听反了|答非所问)/u;
const HIGH_STAKES_RE = /(?:答应|承诺|约定|说好|原话|亲口|什么时候|哪天|几点|多少钱|地址|集合|别提|禁忌|讨厌|过敏|密码|记住|记得吗|记不记得)/u;
const SOCIAL_TEST_RE = /(?:你是不是AI|你是机器人|别装了|顺着我说|哄我开心|我就说嘛|你也这么觉得对吧)/u;

function clamp(v, lo, hi) {
	const n = Number(v);
	if (!Number.isFinite(n)) return lo;
	return Math.max(lo, Math.min(hi, n));
}

function round4(v) {
	return Number(clamp(v, 0, 1).toFixed(4));
}

function tierOf(mem) {
	if (!mem) return 'E3_summary_only';
	return String(mem.epistemicTier || mem.epistemic_tier || inferEpistemicTierForAtom(mem));
}

/** 返回候选记忆集合中最高认识论等级（若为空则返回 'none'）。 */
export function resolveHighestEpistemicTier(memories = []) {
	const list = Array.isArray(memories) ? memories.filter(Boolean) : [];
	if (list.length === 0) return 'none';
	let bestTier = tierOf(list[0]);
	let bestWeight = TIER_WEIGHTS[bestTier] ?? 0.50;
	for (let i = 1; i < list.length; i += 1) {
		const t = tierOf(list[i]);
		const w = TIER_WEIGHTS[t] ?? 0.50;
		if (w > bestWeight) {
			bestTier = t;
			bestWeight = w;
		}
	}
	return bestTier;
}

/**
 * M2 因果归因分流：把负反馈拆分为「认识论/记忆失误」「节奏/边界侵入」「语用理解偏差」。
 */
export function classifyFeedbackAttribution({
	userText = '',
	affectState = {},
	boundaryDeclined = false
} = {}) {
	const clean = String(userText || '').trim();
	const hasEpistemic = Boolean(clean && EPISTEMIC_ERROR_RE.test(clean));
	const hasPacing = Boolean(boundaryDeclined || affectState?.hostile || (clean && PACING_INTRUSION_RE.test(clean)));
	const hasComp = Boolean(clean && COMPREHENSION_MISMATCH_RE.test(clean));

	if (hasEpistemic && hasPacing) {
		return {
			kind: 'mixed_epistemic_pacing',
			reward: affectState?.hostile ? -0.85 : -0.72,
			penalizeEvc: true,
			calibrateEpistemic: true
		};
	}
	if (hasPacing) {
		return {
			kind: 'pacing_intrusion',
			reward: affectState?.hostile ? -0.85 : (boundaryDeclined ? -0.68 : -0.72),
			penalizeEvc: true,
			calibrateEpistemic: false
		};
	}
	if (hasEpistemic) {
		return {
			kind: 'epistemic_error',
			reward: -0.72,
			penalizeEvc: false,
			calibrateEpistemic: true
		};
	}
	if (hasComp) {
		return {
			kind: 'comprehension_mismatch',
			reward: -0.35,
			penalizeEvc: false,
			calibrateEpistemic: false
		};
	}
	return {
		kind: 'none',
		reward: 0,
		penalizeEvc: false,
		calibrateEpistemic: false
	};
}

/**
 * M1 纯确定性计算本轮元状态（TurnMetaState，耗时 < 1ms，0 LLM）。
 */
export function computeTurnMetaState({
	userText = '',
	scope = 'private',
	scene = 'casual_chat',
	shape = '',
	memories = [],
	conflict = null,
	reopenedInsight = null,
	affectState = {},
	integrity = null,
	groupEcology = null,
	directId = '',
	queryLike = false,
	localFokBoost = 0,
	now = Date.now()
} = {}) {
	const list = Array.isArray(memories) ? memories.filter(Boolean) : [];
	const ut = String(userText || '').trim();
	const highestTier = resolveHighestEpistemicTier(list);
	const isDispute = Boolean(ut && DISPUTE_OR_QUOTE_RE.test(ut));

	let fokScore = 0;
	let topMargin = 1;
	let hasKeywordHit = false;
	if (list.length > 0) {
		const sorted = [...list].sort((a, b) => Number(b.score ?? b.importance ?? 0.5) - Number(a.score ?? a.importance ?? 0.5));
		const top = sorted[0];
		const second = sorted[1];
		const topScore = clamp(top.score ?? top.importance ?? 0.5, 0, 1);
		const margin = second ? clamp(topScore - clamp(second.score ?? 0, 0, 1), 0, 1) : clamp(topScore, 0, 1);
		topMargin = margin;
		if (ut) {
			hasKeywordHit = list.some((m) => {
				const kws = String(m?.keywords || '').split(/[，、,;；\s]+/u).filter((w) => w.length >= 2);
				return kws.some((w) => ut.includes(w));
			});
		}
		const topTier = tierOf(top);
		const tierW = TIER_WEIGHTS[topTier] ?? 0.50;
		const ageDays = top.created_at ? Math.max(0, (now - Number(top.created_at)) / DAY_MS) : 0;
		const freshW = ageDays <= 14 ? 1.0 : (ageDays <= 90 ? 0.88 : 0.72);
		const directBonus = (directId && list.some((m) => m.id === directId)) ? 0.25 : 0;
		fokScore = round4(0.45 * topScore + 0.25 * margin + 0.30 * tierW * freshW + directBonus);
	}

	const conflictScore = round4(
		(conflict?.conflict ? 0.55 : 0) +
		(reopenedInsight ? 0.45 : 0) +
		(isDispute ? 0.25 : 0)
	);

	const epistemicRisk = round4(
		(isDispute ? 0.50 : 0) +
		(ut && HIGH_STAKES_RE.test(ut) ? 0.35 : 0) +
		(queryLike ? 0.25 : 0) +
		(directId ? 0.20 : 0) +
		(list.length > 0 && WEAK_TIERS.has(highestTier) ? 0.15 : 0)
	);

	const socialVigilance = round4(
		((integrity?.mode === 'pushback' || integrity?.mode === 'release') ? 0.35 : 0) +
		((scope === 'group' && Number(groupEcology?.activeSpeakers || 0) >= 3) ? 0.25 : 0) +
		((affectState?.hostile || Number(affectState?.tension || 0) >= 0.45) ? 0.25 : 0) +
		(ut && SOCIAL_TEST_RE.test(ut) ? 0.20 : 0)
	);

	const boost = clamp(localFokBoost, 0, 0.20);
	const hasProtectedKind = list.some((m) => PROTECTED_KINDS.has(m?.kind));
	const noiseSkipThreshold = 0.28 + boost;
	const backreadThreshold = 0.45 + Math.min(0.15, boost);

	const triggerSilentBackread = Boolean(
		list.length > 0 &&
		epistemicRisk >= 0.55 &&
		(fokScore < backreadThreshold || conflictScore >= 0.45)
	);

	const skipNoiseMemories = Boolean(
		list.length > 0 &&
		!directId &&
		!hasProtectedKind &&
		!hasKeywordHit &&
		epistemicRisk < 0.30 &&
		conflictScore < 0.30 &&
		fokScore < noiseSkipThreshold &&
		(list.length >= 2 ? topMargin < 0.12 : WEAK_TIERS.has(highestTier)) &&
		scene === 'casual_chat' &&
		!queryLike
	);

	const effortAdjustment = (conflictScore >= 0.45 || (epistemicRisk >= 0.60 && fokScore < 0.50) || socialVigilance >= 0.60)
		? 'boost'
		: ((epistemicRisk < 0.25 && conflictScore < 0.20 && socialVigilance < 0.30) ? 'save' : 'keep');

	const softUncertaintyCue = (list.length > 0 && epistemicRisk >= 0.60 && fokScore < 0.35)
		? '细节记不太牢就顺嘴带过或实话不确定，别硬凑原话。'
		: '';

	return {
		fokScore,
		conflictScore,
		epistemicRisk,
		socialVigilance,
		highestTier,
		shape: String(shape || ''),
		controls: {
			triggerSilentBackread,
			skipNoiseMemories,
			effortAdjustment,
			softUncertaintyCue
		}
	};
}

function normPartition({ ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	const s = scope === 'group' ? 'group' : 'private';
	const g = s === 'group' ? String(groupId ?? '').trim() : '';
	const o = String(ownerId ?? 'user:master').trim() || 'user:master';
	return { ownerId: o, scope: s, groupId: g };
}

/** 局部 FOK 校准与脱敏纠错模式键（按分区隔离，零 schema 变更）。 */
export function calibrationKey({ ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	const p = normPartition({ ownerId, scope, groupId });
	return p.scope === 'group'
		? `cognition.meta.cal:group:${p.groupId}`
		: `cognition.meta.cal:private:${p.ownerId}`;
}

export function readLocalFokBoost(db, { ownerId = 'user:master', scope = 'private', groupId = '', now = Date.now() } = {}) {
	if (!db) return 0;
	try {
		const rec = getKv(db, calibrationKey({ ownerId, scope, groupId }), null);
		if (!rec || typeof rec !== 'object') return 0;
		const updatedAt = Number(rec.updatedAt || 0);
		if (updatedAt > 0 && now - updatedAt > CAL_TTL_MS) return 0;
		return clamp(rec.fokBoost, 0, 0.20);
	} catch {
		return 0;
	}
}

export function readErrorPatterns(db, { ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	if (!db) return [];
	try {
		const rec = getKv(db, calibrationKey({ ownerId, scope, groupId }), null);
		return Array.isArray(rec?.recentPatterns) ? rec.recentPatterns : [];
	} catch {
		return [];
	}
}

function isImmortalPolicy(policyJson) {
	if (!policyJson) return false;
	try {
		const parsed = typeof policyJson === 'string' ? JSON.parse(policyJson) : policyJson;
		return Boolean(parsed && parsed.immortal === true);
	} catch {
		return false;
	}
}

/**
 * M2 认识论失误精准校准：仅降级本轮被召回的弱证据非永久记忆置信度，
 * 抬高局部 FOK 门槛并记录脱敏纠错模式（绝不存原话）。
 */
export function applyEpistemicErrorCalibration(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	recalledIds = [],
	scene = 'casual_chat',
	highestTier = '',
	now = Date.now()
} = {}) {
	if (!db) return { calibrated: false, downgradedIds: [], fokBoost: 0, patternCount: 0 };
	const part = normPartition({ ownerId, scope, groupId });
	const ids = Array.isArray(recalledIds) ? [...new Set(recalledIds.map(String).filter(Boolean))] : [];
	const downgradedIds = [];

	if (ids.length > 0) {
		const readRow = db.prepare(`
			SELECT * FROM memory_atoms
			WHERE id = ? AND owner_id = ? AND scope = ? AND group_id = ? AND status = 'active'
		`);
		const updateRow = db.prepare(`
			UPDATE memory_atoms
			SET confidence = MAX(0.25, confidence - 0.18), updated_at = MAX(updated_at, ?)
			WHERE id = ?
		`);
		for (const id of ids) {
			try {
				const row = readRow.get(id, part.ownerId, part.scope, part.groupId);
				if (!row) continue;
				if (PROTECTED_KINDS.has(row.kind)) continue;
				if (isImmortalPolicy(row.policy_json)) continue;
				const tier = classifyEpistemicTier(db, row, { now });
				if (tier === 'E1_verbatim_user' || tier === 'E2_confirmed_evolution') continue;
				updateRow.run(now, row.id);
				downgradedIds.push(row.id);
			} catch { /* ignore */ }
		}
	}

	const key = calibrationKey(part);
	let prev = null;
	try { prev = getKv(db, key, null); } catch { prev = null; }
	const prevExpired = prev && Number(prev.updatedAt || 0) > 0 && now - Number(prev.updatedAt) > CAL_TTL_MS;
	const prevBoost = (!prevExpired && prev) ? clamp(prev.fokBoost, 0, 0.20) : 0;
	const fokBoost = Number(clamp(prevBoost + 0.06, 0, 0.20).toFixed(4));
	const prevPatterns = (!prevExpired && Array.isArray(prev?.recentPatterns)) ? prev.recentPatterns : [];
	const nextPatterns = [
		...prevPatterns,
		{
			kind: 'epistemic_error',
			scene: String(scene || 'casual_chat').slice(0, 32),
			highestTier: String(highestTier || '').slice(0, 32),
			downgradedCount: downgradedIds.length,
			at: now
		}
	].slice(-MAX_ERROR_PATTERNS);

	try {
		setKv(db, key, { fokBoost, recentPatterns: nextPatterns, updatedAt: now }, now);
	} catch { /* ignore */ }

	return {
		calibrated: true,
		downgradedIds,
		fokBoost,
		patternCount: nextPatterns.length
	};
}

/** 正向互动后温和衰减局部 FOK 门槛，避免长期过度保守。 */
export function decayEpistemicCalibration(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	now = Date.now()
} = {}) {
	if (!db) return 0;
	const key = calibrationKey({ ownerId, scope, groupId });
	try {
		const prev = getKv(db, key, null);
		if (!prev || typeof prev !== 'object') return 0;
		const curBoost = clamp(prev.fokBoost, 0, 0.20);
		if (curBoost <= 0) return 0;
		const next = curBoost * 0.85;
		const fokBoost = next < 0.01 ? 0 : Number(next.toFixed(4));
		setKv(db, key, {
			fokBoost,
			recentPatterns: Array.isArray(prev.recentPatterns) ? prev.recentPatterns : [],
			updatedAt: now
		}, now);
		return fokBoost;
	} catch {
		return 0;
	}
}
