/**
 * drives.js —— 四大互斥驱动力账本与疲劳/拖延/中途放弃留痕机制。
 */
import { randomUUID } from 'node:crypto';
import { addOpenLoop } from '../memory/store.js';

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

/** 更新 4 个互相抑制的驱动力：sleepPressure / social_hunger / curiosity / tension。 */
export function updateDrives(prev = {}, {
	dtMinutes = 15,
	sleepPressure = 0.15,
	isAsleep = false,
	hoursSinceChat = 2,
	tension = 0,
	actedKind = ''
} = {}) {
	const dtH = Math.max(0, Number(dtMinutes) || 0) / 60;
	let socialHunger = clamp01((prev.social_hunger ?? 0.35) + dtH * (isAsleep ? 0.01 : 0.055));
	// 睡眠按实际时长渐进恢复，不在跨日或醒来时强制重置，也不因睡觉继续扣探索欲。
	const previousCuriosity = clamp01(prev.curiosity ?? 0.45);
	let curiosity = isAsleep
		? previousCuriosity + Math.max(0, 0.55 - previousCuriosity) * (1 - Math.exp(-dtH / 3))
		: clamp01(previousCuriosity + dtH * 0.05);
	let drvTension = clamp01(Math.max(Number(tension) || 0, (prev.tension ?? 0) * Math.exp(-dtH / 6)));

	if (actedKind === 'social' || actedKind === 'share') {
		socialHunger = clamp01(socialHunger - 0.28);
	} else if (actedKind && actedKind !== 'idle' && actedKind !== 'meal') {
		curiosity = clamp01(curiosity - 0.22);
	}

	// 互斥抑制：高睡压或高张力压制社交饥渴与探索欲，防“又困又疯聊”
	const intervals = dtH / 0.25; // 原抑制强度以 15 分钟为单位
	const fatigueDamp = isAsleep ? 0 : Math.max(0, clamp01(sleepPressure) - 0.65) * 0.5 * intervals;
	const tensionDamp = drvTension * 0.35 * intervals;
	socialHunger = clamp01(socialHunger - fatigueDamp * 0.25);
	curiosity = clamp01(curiosity - (fatigueDamp + tensionDamp) * 0.3);

	return {
		sleepPressure: Number(clamp01(sleepPressure).toFixed(4)),
		social_hunger: Number(socialHunger.toFixed(4)),
		curiosity: Number(curiosity.toFixed(4)),
		tension: Number(drvTension.toFixed(4))
	};
}

/** 疲劳/拖延/中途放弃判定：留下真实的“那个我一直没弄完”未结痕迹。 */
export function evaluateProcrastinationOrAbandon({
	db = null,
	activeTask = null,
	energy = 0.7,
	sleepPressure = 0.2,
	now = Date.now()
} = {}) {
	if (!activeTask) return { abandoned: false, traceText: '' };
	// 累了可以打断任务，但不能因此打断休息本身；自然结束与入睡仍由心流和睡压控制。
	const tired = activeTask.slot !== 'rest' && (Number(sleepPressure) >= 0.85 || Number(energy) <= 0.26);
	const overBudget = Number(activeTask.elapsedMin || 0) >= Number(activeTask.fatigueCapMin || 90);
	if (!tired && !overBudget) {
		return { abandoned: false, traceText: '' };
	}
	const rawTitle = String(activeTask.title || activeTask.topic || '手头那件事')
		.replace(/^(?:没弄完的)+/, '')
		.replace(/^琢磨着之前提到的「?/, '')
		.replace(/」$/, '')
		.slice(0, 20);
	const topic = rawTitle || '手头那件事';
	const traceText = `那个「${topic}」中途犯懒搁下了，一直没弄完`;
	// 角色日常和一闪而过的喜好不是需要下次追问用户的任务。
	if (/^(?:life_pool:routine:|db:preference_ledger:)/.test(activeTask.source)) {
		return { abandoned: true, traceText: '' };
	}
	if (db && activeTask.kind !== 'social') {
		try {
			const isSelfPacedLifeTask = activeTask.kind === 'pursuit' || activeTask.kind === 'private_log'
				|| /^(?:life:pursuit:|life_pool:|db:preference_ledger:)/.test(String(activeTask.source || ''));
			if (!isSelfPacedLifeTask) {
				addOpenLoop(db, {
					ownerId: 'user:master',
					scope: 'private',
					topic: `没弄完：${topic}`.slice(0, 26),
					detail: traceText,
					dueAt: now + 36 * 3600_000,
					now
				});
			}
			db.prepare(`
				INSERT INTO life_events (id, day_key, kind, title, detail, witnessed, source, slot, duration_min, energy_delta, mood_delta, shared, seed, created_at)
				VALUES (?, ?, 'abandoned', ?, ?, 1, 'drives', ?, 0, -0.02, -0.02, 0, 0, ?)
			`).run(
				`lev_${randomUUID()}`,
				new Date(now + 8 * 3600_000).toISOString().slice(0, 10),
				topic,
				traceText,
				String(activeTask.slot || ''),
				now
			);
		} catch { /* ignore */ }
	}
	return { abandoned: true, traceText, topic };
}
