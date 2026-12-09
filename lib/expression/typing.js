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

/**
 * 规划单条发送气泡的四段拟人耗时拆解。
 * @returns {{ totalMs: number, readMs: number, thinkMs: number, typeMs: number, gapMs: number }}
 */
export function planTypingTiming(bubbleText, {
	isFirst = false,
	incomingLength = 0,
	affectParams = null,
	isGroup = false,
	random = Math.random
} = {}) {
	const text = String(bubbleText ?? '');
	const chars = Math.max(1, [...text].length);
	const delayScale = clamp(Number(affectParams?.delayScale ?? 1.0) || 1.0, 0.7, 2.1);
	const groupFactor = isGroup ? 0.85 : 1.0;

	// 首条气泡包含「读对方上一句话 + 起意停顿」，后续气泡仅保留短停顿切换感
	const readBase = isFirst
		? Math.min(950, 140 + Math.max(0, Number(incomingLength) || 0) * 14)
		: 0;
	const thinkBase = isFirst
		? (240 + Math.min(620, chars * 12))
		: 0;
	const typeBase = 240 + Math.min(2600, chars * 42);
	const gapBase = isFirst ? 0 : (220 + Math.min(480, chars * 8));

	const jitterRead = isFirst ? (0.8 + random() * 0.45) : 1;
	const jitterThink = isFirst ? logNormalJitter(random, 0.25) : 1;
	const jitterType = logNormalJitter(random, 0.22);
	const jitterGap = isFirst ? 1 : (0.75 + random() * 0.55);

	const readMs = Math.round(readBase * jitterRead * delayScale * groupFactor);
	const thinkMs = Math.round(thinkBase * jitterThink * delayScale * groupFactor);
	const typeMs = Math.round(typeBase * jitterType * delayScale * groupFactor);
	const gapMs = Math.round(gapBase * jitterGap * delayScale * groupFactor);
	const totalMs = Math.round(clamp(readMs + thinkMs + typeMs + gapMs, 350, 6500));

	return { totalMs, readMs, thinkMs, typeMs, gapMs };
}

export function computeFourStageDelayMs(bubbleText, opts = {}) {
	return planTypingTiming(bubbleText, opts).totalMs;
}
