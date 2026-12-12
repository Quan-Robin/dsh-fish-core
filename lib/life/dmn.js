/**
 * dmn.js —— 默认模式网络（Default Mode Network）：
 * 仅在 idleMs > 90s 且无活跃任务/睡眠时蓄能，蓄满后从真实记忆/挂念生成一条联想链。
 */
import { randomUUID } from 'node:crypto';
import { addOpenLoop } from '../memory/store.js';
import { recordNocturnalThought } from '../persona/inner-life.js';

export function stepDmn({
	db = null,
	prevCharge = 0,
	idleMs = 0,
	hasActiveTask = false,
	isAsleep = false,
	dtMinutes = 15,
	hour = 14,
	now = Date.now()
} = {}) {
	if (isAsleep || hasActiveTask || Number(idleMs) <= 90_000) {
		return {
			charge: Number(Math.max(0, Number(prevCharge) || 0).toFixed(4)),
			fired: false,
			reason: isAsleep ? 'asleep' : (hasActiveTask ? 'active_task' : 'not_idle_90s'),
			thought: ''
		};
	}

	const gain = Math.min(0.65, (Math.max(1, Number(dtMinutes) || 15) / 60) * 1.15);
	const nextCharge = Number(prevCharge || 0) + gain;
	if (nextCharge < 1.0) {
		return {
			charge: Number(nextCharge.toFixed(4)),
			fired: false,
			reason: 'charging',
			thought: ''
		};
	}

	let seedCue = '';
	if (db) {
		try {
			const loop = db.prepare("SELECT topic FROM open_loops WHERE status = 'open' ORDER BY updated_at DESC LIMIT 1").get();
			const mem = db.prepare("SELECT content FROM memory_atoms WHERE status = 'active' AND scope = 'private' ORDER BY updated_at DESC LIMIT 1").get();
			seedCue = String(loop?.topic || mem?.content || '').replace(/\s+/g, ' ').trim().slice(0, 32);
		} catch { /* ignore */ }
	}
	const thought = seedCue
		? `发呆走神时又顺带想起了「${seedCue}」，改天找个顺嘴的时机问一句`
		: '放空发呆了一会儿，突然意识到最近熬夜比想象中多';

	if (db) {
		try {
			if (hour >= 22 || hour < 5) {
				recordNocturnalThought(db, { kind: 'dmn_wander', content: thought, now });
			} else if (seedCue) {
				addOpenLoop(db, {
					ownerId: 'user:master',
					scope: 'private',
					topic: seedCue.slice(0, 24),
					detail: thought,
					dueAt: now + 48 * 3600_000,
					now
				});
			}
		} catch { /* ignore */ }
	}

	return {
		charge: 0,
		fired: true,
		reason: 'dmn_triggered',
		thought,
		seedCue
	};
}
