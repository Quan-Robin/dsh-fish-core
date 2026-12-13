/**
 * compete.js —— 竞争网络与归一化熵动态冲动阈值（自然产生 40%-70% 空闲退出率，防伪自主）。
 */

export function normalizedEntropy(scores = []) {
	const arr = (Array.isArray(scores) ? scores : []).map((x) => Math.max(0.0001, Number(x) || 0.0001));
	if (arr.length <= 1) return 0;
	const sum = arr.reduce((s, x) => s + x, 0);
	let h = 0;
	for (const x of arr) {
		const p = x / sum;
		h -= p * Math.log(p);
	}
	const maxH = Math.log(arr.length);
	return maxH > 0 ? Math.max(0, Math.min(1, h / maxH)) : 0;
}

/** threshold = 0.55 + 0.25 * normalizedEntropy(candidates) */
export function dynamicImpulseThreshold(candidates = []) {
	const scores = candidates.map((c) => Math.max(0.01, Number(c?.score ?? 0.01)));
	const hNorm = normalizedEntropy(scores);
	return {
		entropy: Number(hNorm.toFixed(4)),
		threshold: Number((0.55 + 0.25 * hNorm).toFixed(4))
	};
}

/**
 * 在候选池与当前驱动力之间竞争：若最高激活值未越过动态冲动阈值（或血糖/睡压不支），自然退出为空闲状态。
 */
export function competeAction({
	candidates = [],
	drives = {},
	energy = 0.7,
	metabolismTier = 'abundant',
	rand = Math.random
} = {}) {
	if (!Array.isArray(candidates) || candidates.length === 0) {
		return { acted: false, reason: 'empty_pool', threshold: 0.65, topActivation: 0 };
	}
	if (Number(drives.sleepPressure ?? 0) >= 0.92 || metabolismTier === 'overdraft') {
		return { acted: false, reason: 'fatigue_rest', threshold: 0.80, topActivation: 0 };
	}

	const { entropy, threshold } = dynamicImpulseThreshold(candidates);
	const curiosity = Number(drives.curiosity ?? 0.4);
	const socialHunger = Number(drives.social_hunger ?? 0.35);
	const ranked = candidates.map((c) => {
		const baseScore = Number(c.score ?? 0.3);
		let driveTerm = curiosity * 0.40 + socialHunger * 0.10;
		if (c.kind === 'social') driveTerm = socialHunger * 0.42 + curiosity * 0.12;
		if (c.slot === 'rest') driveTerm = Number(drives.sleepPressure ?? 0) * 0.40;
		// 进食由饥饿而非好奇心驱动，仍受能量、睡压、预算和竞争阈值限制。
		const rawBoost = c.slot === 'meal' ? 0.55 + baseScore * 0.50 : 0.26 + baseScore * 0.55 + driveTerm;
		let mod = 0;
		if (metabolismTier === 'low') mod -= 0.12;
		else if (metabolismTier === 'tight') mod -= 0.04;
		const jitter = (Number(rand()) - 0.5) * 0.18;
		const activation = Math.max(0, Math.min(1, rawBoost + mod + jitter));
		return { candidate: c, activation: Number(activation.toFixed(4)) };
	}).sort((a, b) => b.activation - a.activation);

	const winner = ranked[0];
	if (!winner || winner.activation < threshold || Number(energy) < 0.22) {
		return {
			acted: false,
			reason: 'idle_below_threshold',
			entropy,
			threshold,
			topActivation: winner ? winner.activation : 0,
			runnerUp: winner?.candidate ?? null
		};
	}

	return {
		acted: true,
		reason: 'won_competition',
		entropy,
		threshold,
		topActivation: winner.activation,
		winner: winner.candidate
	};
}
