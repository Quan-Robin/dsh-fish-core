/**
 * expectation.js —— 连续时间 4 档回复预期引擎（启发自 VA-CfC expectLevel，纯本地零依赖）。
 */

export const EXPECT_TIERS = Object.freeze({
	0: 'none',
	1: 'casual',
	2: 'hopeful',
	3: 'eager'
});

const TIER_CUES = Object.freeze({
	0: '',
	1: '淡淡惦记着，对方忙的话就不急着打扰',
	2: '有点想搭句话，遇合适时机可以轻轻冒个泡',
	3: '蛮期待对方回音，有具体想聊的事可以主动开口'
});

function clamp01(v) {
	const n = Number(v);
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(1, n));
}

export function describeExpectationTier(level = 0) {
	const idx = Math.max(0, Math.min(3, Math.floor(Number(level) || 0)));
	return { expectLevel: idx, label: EXPECT_TIERS[idx], cue: TIER_CUES[idx] };
}

/**
 * 计算平滑连续的 4 档回复预期（无硬锁死等待门控）：
 * - 随空闲时长按 1 - exp(-hoursIdle / 6) 连续抬升；
 * - 随连续未回复次数按 0.55^n 平滑衰减；
 * - 危机或高紧张度直接归零。
 */
export function computeReplyExpectation({
	valence = 0.2,
	arousal = 0.45,
	energy = 0.7,
	tension = 0,
	hoursIdle = 0,
	unansweredCount = 0,
	hasDueOpenLoop = false,
	relationStage = 'close',
	period = 'day',
	initiativeBias = 1.0,
	crisis = false
} = {}) {
	if (crisis || Number(tension) >= 0.65) {
		return { score: 0, expectLevel: 0, label: EXPECT_TIERS[0], cue: TIER_CUES[0] };
	}
	const stageBonus = ['partner', 'confidant', 'close'].includes(relationStage)
		? 0.16
		: (['friend', 'buddy', 'warm_ambiguous'].includes(relationStage) ? 0.08 : 0.0);
	const idlePull = 1 - Math.exp(-Math.max(0, Number(hoursIdle) || 0) / 6);
	const unansweredDecay = 0.55 ** Math.max(0, Math.floor(Number(unansweredCount) || 0));
	const periodFactor = period === 'late_night' ? 0.45 : 1.0;
	const affectPull = Math.max(0, Number(valence) || 0) * 0.16
		+ Math.max(0, Number(energy) || 0) * 0.12
		+ Math.max(0, Number(arousal) || 0) * 0.08;
	const loopPull = hasDueOpenLoop ? 0.22 : 0;
	const raw = (0.18 + stageBonus + affectPull + loopPull + idlePull * 0.26)
		* Math.max(0.35, Math.min(1.25, (Number(initiativeBias) || 1.0) * 0.85))
		* unansweredDecay
		* periodFactor;
	const score = Number(clamp01(raw).toFixed(3));
	const expectLevel = score < 0.25 ? 0 : (score < 0.50 ? 1 : (score < 0.75 ? 2 : 3));
	return { score, expectLevel, label: EXPECT_TIERS[expectLevel], cue: TIER_CUES[expectLevel] };
}
