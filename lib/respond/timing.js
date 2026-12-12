/**
 * timing.js —— 四向回应时机决策器（置于 typing.js 打字延迟之前）。
 *
 * 输出 4 态之一：
 * - `now`: 立即接话（默认/危机/痛苦强制）
 * - `after(min)`: 略停一会儿（如刚倒水/刚垫口吃的）并附可解释理由
 * - `afterTask`: 当前正处在较高沉浸度心流事件中，收手后回，附可解释理由
 * - `silent(reason)`: 处于睡眠态，静默并在醒来下一次对话带出解释
 */
import { getKv, setKv } from '../memory/db.js';

export function decideResponseTiming({
	db = null,
	lifeState = {},
	affectState = {},
	bodyState = {},
	isMaster = false,
	isUrgent = false,
	now = Date.now()
} = {}) {
	// 危机、明显低落或紧急消息强制立即回复
	if (affectState?.crisis || affectState?.distress || isUrgent) {
		return { mode: 'now', delayMs: 0, afterMinutes: 0, excuseHint: '', reason: 'crisis_or_urgent_bypass' };
	}

	if (lifeState?.isAsleep && !isMaster) {
		const reason = '在睡觉（睡压/生物钟夜间窗）';
		const excuseHint = '刚迷迷糊糊睡醒看见消息，顺嘴带一句刚睡醒';
		if (db) setKv(db, 'life.pending_wake_excuse', excuseHint, now);
		return { mode: 'silent', delayMs: 0, afterMinutes: 0, excuseHint, reason };
	}

	if (lifeState?.isAsleep && isMaster) {
		// 对主人不彻底失联，仅按微醒慢速回应并带出“刚迷糊醒过来”理由
		return {
			mode: 'after',
			afterMinutes: 1,
			delayMs: 1800,
			excuseHint: '刚才迷糊眯着了，刚醒过来回得慢了半拍',
			reason: 'master_light_wake'
		};
	}

	const flow = lifeState?.flow || {};
	if (flow.active && Number(flow.engagement ?? 0) >= 0.65 && !isMaster) {
		const mins = Math.max(1, Math.min(8, Math.round((Number(flow.fatigueCapMin || 60) - Number(flow.elapsedMin || 0)) / 12)));
		return {
			mode: 'afterTask',
			afterMinutes: mins,
			delayMs: mins * 1200,
			excuseHint: `刚才正弄「${String(flow.title || '手头的事').slice(0, 18)}」，刚弄完看见消息`,
			reason: 'flow_after_task'
		};
	}

	if (Number(bodyState?.hunger ?? 0) >= 0.78 || Number(affectState?.energy ?? 0.7) <= 0.28) {
		return {
			mode: 'after',
			afterMinutes: 2,
			delayMs: 1200,
			excuseHint: '刚才去倒杯水垫口东西慢了点',
			reason: 'body_brief_pause'
		};
	}

	return { mode: 'now', delayMs: 0, afterMinutes: 0, excuseHint: '', reason: 'immediate' };
}

export function consumePendingWakeExcuse(db, now = Date.now()) {
	if (!db) return '';
	const val = String(getKv(db, 'life.pending_wake_excuse', '') || '');
	if (val) setKv(db, 'life.pending_wake_excuse', '', now);
	return val;
}
