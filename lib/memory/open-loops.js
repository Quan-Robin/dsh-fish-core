/**
 * open-loops.js —— 用户未完成叙事捕获（替代脆正则）、2-14 天回收窗口与温和追问策略。
 */
import { buildPrivacyWhereClause } from './store.js';

const DAY_MS = 86_400_000;

export const USER_OPEN_LOOP_RE = /(?:(?:明天|后天|大后天|下周[一二三四五六日天末]?|这周[一二三四五六日天末]?|本周末|周末|月底|等下|回头|改天|过几天|最近|有空|哪天|这阵子).{0,12}(?:打算|准备|计划|要去|想学|想买|要考|要面试|面试|看牙|体检|复查|出差|搬家|出门|开始|学|买|做|试|练|写)|(?:我|咱)(?:最近|正)?(?:打算|准备|计划|想抽空).{1,16}(?:学|买|做|去|看|考|换|练|试|弄|搬|戒|早睡)|(?:说好|答应了?)(?:这周|明天|周末|最近|之后)?.{1,14}(?:去|做|发|看|改|早睡|运动))/;

const STRATEGY_BY_TONE = [
	{ re: /(?:早睡|熬夜|戒|减肥|运动|打卡|背单词|学)/, strategy: 'teasing_check', label: '带笑问责' },
	{ re: /(?:面试|考试|复试|答辩|体检|看牙|医院|出差)/, strategy: 'casual_ask', label: '顺口关心' }
];

export function detectUserOpenLoop(text, now = Date.now()) {
	const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
	if ([...clean].length < 5 || [...clean].length > 160) {
		return { matched: false };
	}
	if (!USER_OPEN_LOOP_RE.test(clean)) {
		return { matched: false };
	}
	// 推断大概到期时间，用于 2-14 天自然回收节奏
	let offsetDays = 3;
	if (/等下|今晚/.test(clean)) offsetDays = 1;
	else if (/明天/.test(clean)) offsetDays = 1.5;
	else if (/后天|过几天/.test(clean)) offsetDays = 2.5;
	else if (/周末/.test(clean)) offsetDays = 4;
	else if (/下周|这阵子|最近/.test(clean)) offsetDays = 6;
	else if (/月底/.test(clean)) offsetDays = 10;

	const strat = STRATEGY_BY_TONE.find((s) => s.re.test(clean));
	const pickupStrategy = strat ? strat.strategy : 'casual_ask';
	const dueAt = Number(now) + Math.round(offsetDays * DAY_MS);
	const topic = clean
		.replace(/^(?:我|咱)(?:最近|明天|后天|下周|这周|等下)?(?:打算|准备|计划|想要?)?/, '')
		.slice(0, 32)
		.trim() || clean.slice(0, 32);

	return {
		matched: true,
		topic,
		detail: clean.slice(0, 96),
		dueAt,
		timingWindow: '2-14d',
		pickupStrategy
	};
}

/**
 * 选出一条时机成熟、不给人审讯感的用户未完成事项（危机/痛苦/冲撞时刻静默让路）。
 */
export function pickDueOpenLoop(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	now = Date.now(),
	affectState = {}
} = {}) {
	if (!db || affectState.crisis || affectState.distress || affectState.hostile) {
		return null;
	}
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: '' });
	const sql = where.sql.replace("status = 'active'", "status = 'open'");
	const rows = db.prepare(`
		SELECT * FROM open_loops
		WHERE ${sql}
		ORDER BY due_at ASC, created_at ASC
		LIMIT 12
	`).all(...where.params);

	for (const r of rows) {
		if ((Number(r.reminder_count) || 0) >= 2) continue;
		const lastRem = Number(r.last_reminded_at) || 0;
		if (lastRem > 0 && now - lastRem < DAY_MS) continue;
		const ageMs = now - (Number(r.created_at) || now);
		const dueReached = Number(r.due_at) > 0 && now >= Number(r.due_at);
		const inWindow = ageMs >= 2 * DAY_MS && ageMs <= 14 * DAY_MS;
		if (!dueReached && !inWindow) continue;

		const hintPrefix = r.pickup_strategy === 'teasing_check' ? '顺路带笑念叨' : '顺嘴轻问一句';
		return {
			loop: r,
			hint: `${hintPrefix}：${r.topic}`
		};
	}
	return null;
}

export function markLoopBroached(db, id, now = Date.now()) {
	if (!db || !id) return false;
	const res = db.prepare(`
		UPDATE open_loops
		SET broached_count = broached_count + 1, last_broached_at = ?, last_reminded_at = ?, updated_at = ?
		WHERE id = ?
	`).run(now, now, now, String(id));
	return res.changes > 0;
}

/** 仅当用户在 30 分钟内针对该挂念线索给出实质回应，才递增 reminder_count（避免自顾自累计）。 */
export function confirmLoopResponse(db, ownerId, userText = '', now = Date.now()) {
	if (!db || !ownerId || !userText) return 0;
	const rows = db.prepare(`
		SELECT id, topic, last_broached_at FROM open_loops
		WHERE owner_id = ? AND status = 'open' AND last_broached_at > 0 AND ? - last_broached_at <= 1800000
		ORDER BY last_broached_at DESC LIMIT 4
	`).all(String(ownerId), now);
	let confirmed = 0;
	const clean = String(userText).trim();
	if ([...clean].length < 2) return 0;
	for (const r of rows) {
		const frag = String(r.topic || '').slice(0, 4);
		if (!frag || clean.includes(frag) || [...clean].length >= 4) {
			db.prepare('UPDATE open_loops SET reminder_count = reminder_count + 1, last_broached_at = 0, updated_at = ? WHERE id = ?')
				.run(now, r.id);
			confirmed += 1;
		}
	}
	return confirmed;
}

export function markOpenLoopReminded(db, id, now = Date.now()) {
	if (!db || !id) return false;
	const res = db.prepare(`
		UPDATE open_loops
		SET last_reminded_at = ?, reminder_count = reminder_count + 1, updated_at = ?
		WHERE id = ?
	`).run(now, now, String(id));
	return res.changes > 0;
}
