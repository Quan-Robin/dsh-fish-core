/**
 * quality.js —— 可配置 Recall Quality 过滤策略引擎（借鉴 dsh-mnemon recall-quality）。
 *
 * 支持 strict / balanced / exhaustive 三档策略，对归一化相关性分数进行门控拦截，
 * 把纯噪声候选从上下文里剔除（但绝不误杀 correction / boundary / 强时间意图命中条目）。
 */

export const DEFAULT_QUALITY_CONFIG = Object.freeze({
	lowScoreThreshold: 0.22,
	highScoreThreshold: 0.62,
	maxMediumResults: 3
});

function isProtectedCandidate(item, policy = 'balanced', candidates = []) {
	const kind = item?.mem?.kind;
	if (kind === 'correction' || kind === 'boundary') return true;
	if ((item?.debug?.recencyBoost ?? 1) > 1) return true;
	const fallbackHighImp = candidates.length <= 4 && (kind === 'promise' || Number(item?.mem?.importance) >= 0.8);
	const hasExplicitRel = Boolean(item?.debug?.entityHit || item?.debug?.graphEdge || (item?.debug?.cueHits ?? 0) >= 1);
	if (policy === 'balanced' && (fallbackHighImp || hasExplicitRel)) return true;
	return false;
}

/** 将 RRF/混合得分结合相对峰值与绝对地板归一化到 [0, 1]。 */
export function normalizeScores(candidates) {
	if (!Array.isArray(candidates) || candidates.length === 0) return [];
	const maxScore = Math.max(...candidates.map((c) => Number(c.finalScore) || 0), 1e-6);
	return candidates.map((c) => {
		const raw = Number(c.finalScore) || 0;
		const rel = raw / maxScore;
		// 若连 BM25 / 向量 / Cue / 实体 / 图边 均无命中且分值极微弱，压低归一化分以允许 strict/balanced 剔除
		const hasSignal = Boolean(
			c.debug?.bm25Rank !== null ||
			c.debug?.vecRank !== null ||
			(c.debug?.cueHits ?? 0) > 0 ||
			(c.debug?.entityHit ?? false) ||
			Boolean(c.debug?.graphEdge) ||
			(c.debug?.recencyBoost ?? 1) > 1
		);
		const normalizedScore = hasSignal ? Math.min(1, Number((0.35 * rel + 0.65 * Math.min(1, raw * 22)).toFixed(4))) : 0.08;
		return { ...c, normalizedScore };
	});
}

export function applyRecallQualityPolicy(candidates, {
	policy = 'balanced', // 'strict' | 'balanced' | 'exhaustive'
	requestedLimit = 6,
	config = DEFAULT_QUALITY_CONFIG
} = {}) {
	const withNorm = normalizeScores(candidates);
	if (policy === 'exhaustive') {
		return {
			policyId: 'exhaustive',
			selected: withNorm.slice(0, requestedLimit),
			droppedLowScoreCount: 0,
			evaluatedCount: withNorm.length
		};
	}

	const evaluated = withNorm.map((c) => {
		if (isProtectedCandidate(c, policy, withNorm)) {
			return { candidate: c, action: 'keep', tier: 'high', reason: 'protected-kind' };
		}
		const ns = c.normalizedScore;
		if (ns <= 0) {
			return { candidate: c, action: 'drop', tier: 'low', reason: 'non-positive-score' };
		}
		if (ns < config.lowScoreThreshold) {
			const action = policy === 'strict' || c.debug?.bm25Rank === null && c.debug?.vecRank === null ? 'drop' : 'keep';
			return { candidate: c, action, tier: 'low', reason: 'low-score' };
		}
		if (ns < config.highScoreThreshold) {
			return { candidate: c, action: 'keep', tier: 'medium', reason: 'medium-score' };
		}
		return { candidate: c, action: 'keep', tier: 'high', reason: 'high-score' };
	});

	const kept = evaluated.filter((e) => e.action === 'keep');
	let selected;
	if (policy === 'strict') {
		const high = kept.filter((e) => e.tier === 'high').map((e) => e.candidate);
		const medium = kept.filter((e) => e.tier === 'medium').slice(0, config.maxMediumResults).map((e) => e.candidate);
		selected = [...high, ...medium].slice(0, requestedLimit);
	} else {
		// balanced: 优先高/中相关性，剩余位置允许低相关兜底
		const nonLow = kept.filter((e) => e.tier !== 'low').map((e) => e.candidate);
		const low = kept.filter((e) => e.tier === 'low').map((e) => e.candidate);
		selected = [...nonLow, ...low].slice(0, requestedLimit);
	}

	const droppedLowScoreCount = evaluated.length - kept.length;
	return {
		policyId: policy,
		selected,
		droppedLowScoreCount,
		evaluatedCount: evaluated.length
	};
}
