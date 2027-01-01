/**
 * reunion.js —— 久别重逢与重新校准引擎。
 *
 * 原则：
 * 1. 允许用户拥有不需要小鱼的现实生活，严禁把离开解释为冷落或内疚施压；
 * 2. 取消过期闹钟与陈旧待发草稿，不倾倒堆积问候；
 * 3. 降低离线前临时预测（temporary_foresight）置信度，完整保留 immortal 记忆与共同物件；
 * 4. 严格诚实边界：仅在离线期间确实运行过 life_events / pursuit_steps 时才可提及真实进展，
 *    未运行则绝不编造“一个月里的生活经历”。
 */
import { DRAFT_LIFETIME } from './draftbox.js';
import { recordGrowthMilestone } from './pursuits.js';

const DAY_MS = 86_400_000;

export function evaluateReunionState(db, {
	ownerId = 'user:master',
	lastChatAt = 0,
	now = Date.now(),
	hibernationEnded = false
} = {}) {
	const prev = Number(lastChatAt) || 0;
	if (!prev || prev >= now) {
		return { triggered: Boolean(hibernationEnded), absentDays: 0, tier: hibernationEnded ? 'short_gap' : 'none', realLifeCount: 0, offlineHonest: true, highlight: '' };
	}
	const absentDays = Math.floor((now - prev) / DAY_MS);
	const tier = absentDays >= 90 ? 'deep_reunion'
		: absentDays >= 30 ? 'long_gap'
		: (absentDays >= 14 || hibernationEnded) ? 'short_gap'
		: 'none';
	if (tier === 'none') {
		return { triggered: false, absentDays, tier, realLifeCount: 0, offlineHonest: true, highlight: '' };
	}

	let realLifeCount = 0;
	let highlight = '';
	if (db) {
		try {
			// life_events 是主人生活钟，不是访客的个人经历；挂念不是可在重逢时复述的生活成果。
			const latest = ownerId === 'user:master' && db.prepare(`
				SELECT title FROM life_events
				WHERE witnessed = 1 AND created_at > ? AND created_at <= ? AND source NOT GLOB 'db:open_loops:*'
				ORDER BY created_at DESC LIMIT 1`).get(prev, now);
			const lifeCnt = ownerId === 'user:master' ? Number(db.prepare(`
				SELECT COUNT(*) AS n FROM life_events
				WHERE witnessed = 1 AND created_at > ? AND created_at <= ?
				  AND source NOT GLOB 'db:open_loops:*' AND kind <> 'pursuit'`).get(prev, now)?.n || 0) : 0;
			const doneArc = db.prepare(`
				SELECT title FROM pursuit_arcs
				WHERE owner_id = ? AND stage = 'completed' AND updated_at > ? AND updated_at <= ?
				ORDER BY updated_at DESC LIMIT 1
			`).get(String(ownerId || 'user:master'), prev, now);
			const stepCnt = Number(db.prepare(`
				SELECT COUNT(*) AS c FROM pursuit_steps ps
				JOIN pursuit_arcs pa ON pa.id = ps.arc_id
				WHERE pa.owner_id = ? AND ps.fork_cause = 'autonomous' AND ps.witnessed = 1 AND ps.created_at > ? AND ps.created_at <= ?
			`).get(String(ownerId || 'user:master'), prev, now)?.c || 0);
			realLifeCount = lifeCnt + stepCnt;
			if (doneArc?.title) highlight = `这段时间自己把「${doneArc.title}」做完了`;
			else if (latest?.title) highlight = latest.title;
			else if (stepCnt) highlight = '房间里的作品有了些进展';
		} catch { /* ignore */ }
	}
	return {
		triggered: true,
		absentDays,
		tier,
		realLifeCount,
		offlineHonest: realLifeCount === 0,
		highlight
	};
}

export function applyReunionRecalibration(db, {
	ownerId = 'user:master',
	lastChatAt = 0,
	now = Date.now(),
	hibernationEnded = false,
	record = true
} = {}) {
	const state = evaluateReunionState(db, { ownerId, lastChatAt, now, hibernationEnded });
	if (!state.triggered || !db) return { ...state, cancelledAlarms: 0, expiredDrafts: 0, softenedMemories: 0, directive: '' };

	const owner = String(ownerId || 'user:master');
	let cancelledAlarms = 0;
	let expiredDrafts = 0;
	let softenedMemories = 0;

	try {
		cancelledAlarms = db.prepare(`
			UPDATE proactive_alarms SET status = 'cancelled', updated_at = ?
			WHERE owner_id = ? AND status = 'active' AND next_at < ?
		`).run(now, owner, now).changes;
	} catch { /* table may omit updated_at in minimal schema */ }
	if (cancelledAlarms === 0) {
		try {
			cancelledAlarms = db.prepare(`
				UPDATE proactive_alarms SET status = 'cancelled'
				WHERE owner_id = ? AND status = 'active' AND next_at < ?
			`).run(owner, now).changes;
		} catch { /* ignore */ }
	}

	try {
		expiredDrafts = db.prepare(`
			UPDATE life_draftbox SET status = 'dropped', updated_at = ?
			WHERE owner_id = ? AND status IN ('held','ready','rephrase') AND created_at < ?
		`).run(now, owner, now - DRAFT_LIFETIME).changes;
	} catch { /* ignore */ }

	try {
		softenedMemories = db.prepare(`
			UPDATE memory_atoms
			SET confidence = MIN(confidence, 0.52), updated_at = ?
			WHERE owner_id = ? AND status = 'active' AND immortal = 0
			  AND created_at <= ?
			  AND policy_json LIKE '%"temporary_foresight"%'
		`).run(now, owner, Number(lastChatAt) || now).changes;
	} catch { /* ignore */ }

	if (record) recordReunionMilestone(db, owner, state, now);

	const parts = [
		`[久别重逢校准] 对方距离上次联系过了约 ${state.absentDays} 天（或刚结束暂离）。`,
		'先像老朋友一样自然接住此刻，绝不埋怨冷落、不制造内疚、不补发堆积问候或旧待办。',
		state.offlineHonest
			? '这段离线时间程序未持续运行，绝不要编造自己这期间做过什么具体事情。'
			: `若话题顺路，可顺带提一句真实记录过的进展：${state.highlight}。`,
		'旧的日常临时状态按“可能已经变了”来对待，重要共同回忆照常保留。'
	];

	return {
		...state,
		cancelledAlarms,
		expiredDrafts,
		softenedMemories,
		directive: parts.join('')
	};
}

export function recordReunionMilestone(db, ownerId, state, now) {
	if (!state?.triggered) return;
	return recordGrowthMilestone(db, {
		ownerId, kind: 'reunion',
		title: state.absentDays >= 1 ? `隔了 ${state.absentDays} 天又重新聊上了` : '暂离回来重新打了个招呼',
		detail: state.offlineHonest ? '安安静静从当下接着聊' : state.highlight,
		refId: `reunion:${Math.floor(now / DAY_MS)}`,
		now
	});
}
