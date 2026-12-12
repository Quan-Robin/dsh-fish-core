/**
 * circadian.js —— 确定性 PRNG、Beta 分布自然醒作息时钟与 7 天滚动中位数防漂移稳定器。
 */

export function mulberry32(seed = 1) {
	let a = (Number(seed) || 1) >>> 0;
	return function next() {
		a = (a + 0x6D2B79F5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function dateSeed(dayKey = '2026-12-12', salt = 0) {
	let h = 2166136261 ^ (Number(salt) || 0);
	const s = String(dayKey || '2026-12-12');
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

/** 轻量 Beta(2.4, 2.4) 钟形采样（Irwin-Hall 映射 [0, 1]）。 */
export function sampleBetaBell(rand = Math.random) {
	const u = (Number(rand()) + Number(rand()) + Number(rand())) / 3;
	return Math.max(0, Math.min(1, u));
}

export function beijingDateParts(ts = Date.now()) {
	const bj = new Date(Number(ts) + 8 * 3600_000);
	const yyyy = bj.getUTCFullYear();
	const mm = String(bj.getUTCMonth() + 1).padStart(2, '0');
	const dd = String(bj.getUTCDate()).padStart(2, '0');
	const dow = bj.getUTCDay(); // 0=Sun .. 6=Sat
	const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
	return {
		dayKey: `${yyyy}-${mm}-${dd}`,
		dow,
		isWeekend: dow === 0 || dow === 6,
		hour: bj.getUTCHours(),
		minute: bj.getUTCMinutes(),
		minutes
	};
}

function median(arr) {
	const nums = arr.map(Number).filter(Number.isFinite).sort((a, b) => a - b);
	if (nums.length === 0) return null;
	const mid = Math.floor(nums.length / 2);
	return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/**
 * 计算当日自然醒与入睡窗口：
 * - 工作日醒来：07:00–09:30（420–570 分）；
 * - 周末/节假日后移 +45–90 分；
 * - 7 天滚动中位数 phaseAnchor 防长期作息漂移。
 */
export function computeCircadianWindow({
	dayKey = '2026-12-12',
	seed = 0,
	wakeHistoryMin = []
} = {}) {
	const parts = beijingDateParts(Date.parse(`${dayKey}T12:00:00+08:00`) || Date.now());
	const rng = mulberry32(dateSeed(dayKey, seed || 101));

	const bellWake = 420 + Math.round(sampleBetaBell(rng) * 150); // 07:00 - 09:30
	const weekendShift = parts.isWeekend ? (45 + Math.round(rng() * 45)) : 0;
	let rawWakeMin = bellWake + weekendShift;

	const hist7 = Array.isArray(wakeHistoryMin) ? wakeHistoryMin.slice(-7) : [];
	const med = median(hist7);
	const phaseAnchorMin = med !== null ? Math.round(0.65 * med + 0.35 * 495) : 495;
	// 向 7 天锚点温和拉回 35%，防止日积月累漂成日夜颠倒
	rawWakeMin = Math.round(0.65 * rawWakeMin + 0.35 * phaseAnchorMin);
	const wakeMinute = Math.max(410, Math.min(660, rawWakeMin));

	const rawBed = 23 * 60 + 20 + Math.round(sampleBetaBell(rng) * 90) + (parts.isWeekend ? 30 : 0);
	const bedMinute = Math.max(22 * 60 + 45, Math.min(25 * 60 + 30, rawBed)); // 22:45..01:30

	return {
		dayKey,
		isWeekend: parts.isWeekend,
		wakeMinute,
		bedMinute,
		phaseAnchorMin,
		wakeLabel: `${String(Math.floor(wakeMinute / 60)).padStart(2, '0')}:${String(wakeMinute % 60).padStart(2, '0')}`
	};
}

export function isInScheduledSleepWindow(minutesOfDay, schedule) {
	const bed = Number(schedule?.bedMinute ?? 1430);
	const wake = Number(schedule?.wakeMinute ?? 495);
	const cur = Number(minutesOfDay ?? 0);
	if (bed >= 1440) {
		const bedWrap = bed - 1440;
		return cur >= bedWrap && cur < wake;
	}
	return cur >= bed || cur < wake;
}
