/**
 * typing.js —— 四段拟人打字延迟引擎（阅读 → 停顿思考 → 分段输入 → 气泡间隔）+ 心情参数调制。
 *
 * 铁律：绝不使用固定等间隔；支持注入 random 保证单测可确定复现。
 */

function clamp(v, lo, hi) {
	return Math.max(lo, Math.min(hi, v));
}

function logNormalJitter(random = Math.random, spread = 0.28) {
	// Box-Muller 对数正态右偏分布：多数自然迅速，偶有略久停顿，并夹紧极端尾部
	const u1 = Math.max(1e-6, Math.min(1 - 1e-6, Number(random()) || 0.5));
	const u2 = Math.max(1e-6, Math.min(1 - 1e-6, Number(random()) || 0.5));
	const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
	return clamp(Math.exp(z * spread), 0.6, 1.85);
}

export const AFTERTHOUGHT_RE = /^(?:等等|不对|哦不对|哦对|对了|忘了说|刚忘了说|顺便|算了|其实|突然想到|话说回来)/u;

/** H2: 估算语音、合并转发与图片/表情包的物理消费耗时（毫秒，封顶 7200ms）。 */
export function estimateMediaConsumeMs(mediaMeta = null) {
	if (!mediaMeta || typeof mediaMeta !== 'object') return 0;
	const voiceSec = Math.max(0, Number(mediaMeta.voiceSeconds) || 0);
	const voiceMs = voiceSec > 0
		? Math.min(5500, Math.max(voiceSec >= 2 ? 1200 : 0, Math.round(voiceSec * 420)))
		: 0;
	const forwardNodes = Math.max(0, Number(mediaMeta.forwardNodes) || 0);
	const forwardMs = forwardNodes > 0
		? Math.min(2800, Math.round(Math.log2(1 + forwardNodes) * 750))
		: 0;
	const imageCount = Math.max(0, Number(mediaMeta.imageCount) || 0);
	const imageMs = imageCount > 0
		? Math.min(2200, 950 + Math.max(0, imageCount - 1) * 550)
		: 0;
	return Math.min(7200, voiceMs + forwardMs + imageMs);
}

/**
 * 规划单条发送气泡的四段拟人耗时拆解。
 * @returns {{ totalMs: number, readMs: number, thinkMs: number, typeMs: number, gapMs: number, mediaConsumeMs: number, afterthoughtMs: number }}
 */
export function planTypingTiming(bubbleText, {
	isFirst = false,
	incomingLength = 0,
	affectParams = null,
	isGroup = false,
	recentlyActiveInGroup = false,
	mediaMeta = null,
	random = Math.random
} = {}) {
	const text = String(bubbleText ?? '');
	const chars = Math.max(1, [...text].length);
	const delayScale = clamp(Number(affectParams?.delayScale ?? 1.0) || 1.0, 0.7, 2.1);
	const groupFactor = isGroup ? 0.85 : 1.0;
	const activeFactor = (isGroup && recentlyActiveInGroup) ? 0.6 : 1.0;

	// 首条气泡包含「读对方上一句话 + 起意停顿」，后续气泡仅保留短停顿切换感
	const readBase = isFirst
		? Math.min(950, 140 + Math.max(0, Number(incomingLength) || 0) * 14) * activeFactor
		: 0;
	const thinkBase = isFirst
		? (240 + Math.min(620, chars * 12)) * activeFactor
		: 0;
	const typeBase = 240 + Math.min(2600, chars * 42);
	const gapBase = isFirst ? 0 : (220 + Math.min(480, chars * 8));

	const jitterRead = isFirst ? (0.8 + random() * 0.45) : 1;
	const jitterThink = isFirst ? logNormalJitter(random, 0.25) : 1;
	const jitterType = logNormalJitter(random, 0.22);
	const jitterGap = isFirst ? 1 : (0.75 + random() * 0.55);

	const mediaConsumeMs = isFirst ? estimateMediaConsumeMs(mediaMeta) : 0;
	const afterthoughtMs = (!isFirst && AFTERTHOUGHT_RE.test(text.trim()))
		? Math.round((1400 + random() * 1200) * delayScale)
		: 0;

	const readMs = Math.round(readBase * jitterRead * delayScale * groupFactor) + mediaConsumeMs;
	const thinkMs = Math.round(thinkBase * jitterThink * delayScale * groupFactor);
	const typeMs = Math.round(typeBase * jitterType * delayScale * groupFactor);
	const gapMs = Math.round(gapBase * jitterGap * delayScale * groupFactor) + afterthoughtMs;
	const maxCap = (mediaConsumeMs > 0 || afterthoughtMs > 0) ? 10500 : 6500;
	const totalMs = Math.round(clamp(readMs + thinkMs + typeMs + gapMs, 350, maxCap));

	return { totalMs, readMs, thinkMs, typeMs, gapMs, mediaConsumeMs, afterthoughtMs };
}

export function computeFourStageDelayMs(bubbleText, opts = {}) {
	return planTypingTiming(bubbleText, opts).totalMs;
}
