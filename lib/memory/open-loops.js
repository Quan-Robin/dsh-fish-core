/**
 * open-loops.js —— 用户未完成叙事捕获（替代脆正则）、2-14 天回收窗口与温和追问策略。
 */
import { extractCues, withoutReportedSpeech } from '../retrieval/segment.js';
import { declinesMemory } from './write-gate.js';

const DAY_MS = 86_400_000;
const RESPONSE_WINDOW = 30 * 60_000;

// 只认用户自己的陈述。拒绝可以在主语前后，也可以紧跟在计划的下一行。
const DECLINE = /(?:请)?(?:你)?(?:以后|暂时|先)?(?:(?<![特分识区])别|不要|不用)(?:再|继续)?(?:追问|问起|问|提起|提(?!醒)|聊)(?:我)?|(?:我)?(?:暂时|先|现在)?不想(?:再|继续)?(?:聊|谈|说|提)(?:起)?/u;
const DONE = /(?:已经|都)?(?:结束|完成|解决|搞定|取消|办完|处理完|告一段落)了$/u;
const NON_ASSERTION = /(?:如果|假如|要是|是不是|不是不想|(?:他|她|你|朋友|别人|同事|对方)(?:也|先|暂时)?不想|说[：:]?(?:先)?(?:别|不要|不用)|[“”「」"？?]|[吗呢么]$)/u;
const NOT_DONE = /(?:差点|快要?|马上|将要|可能|就要|即将|没|尚未|并未|才算|^(?:他|她|朋友|同事|别人|对方))/u;

export function followupBoundary(text) {
	const clauses = withoutReportedSpeech(text).split(/[，,。！!；;\n]/u).map(s => s.trim()).filter(Boolean);
	let completed = null;
	for (const [i, raw] of clauses.entries()) {
		const politeRequest = /^(?:你)?(?:能不能|可不可以)先?别|(?:好吗|好不好)[？?]$/u.test(raw);
		const clause = politeRequest ? raw.replace(/^(?:你)?(?:能不能|可不可以)/u, '').replace(/(?:好吗|好不好)?[？?]$/u, '') : raw;
		if (NON_ASSERTION.test(clause)) continue;
		const refusal = DECLINE.exec(clause);
		if (refusal) {
			let topic = (clause.slice(0, refusal.index) + clause.slice(refusal.index + refusal[0].length))
				.replace(/[了吧啊呀啦~～]+$/u, '').trim();
			if (!topic && i && !NON_ASSERTION.test(clauses[i - 1])) topic = clauses[i - 1];
			if (/^(?:这|那)?(?:个话题|件事|事|些|个)?$/u.test(topic)) topic = '';
			return { declined: true, topic };
		}
		if (!NOT_DONE.test(clause) && DONE.test(clause)) completed = { declined: false, topic: clause.replace(DONE, '').trim() };
	}
	return completed;
}

// 只在模型提取请求飞行期间保留边界，同库不同管线共用，结束即释放。
const pendingByDb = new WeakMap();
export function trackDigest(db, job) {
	if (!pendingByDb.has(db)) pendingByDb.set(db, new Set());
	const jobs = pendingByDb.get(db);
	jobs.add(job);
	return () => jobs.delete(job);
}

// 仅在联系人删除事务提交后撤销在途提取。重新加回同一号码的任务不受影响。
export function cancelPersonDigests(db, ownerId) {
	for (const job of pendingByDb.get(db) ?? []) if (job.ownerId === ownerId) job.forgotten = true;
}

/** 结题只停掉自动跟进和明确关联的时间线，不改独立的日历提醒。 */
export function closeFollowup(db, { ownerId, scope, groupId, now }, boundary) {
	const rows = db.prepare(`SELECT id, topic, last_broached_at FROM open_loops
		WHERE owner_id = ? AND scope = ? AND group_id = ? AND status = 'open'`).all(ownerId, scope, groupId);
	const targets = boundary.topic
		? rows.filter(row => mentionsLoop(row.topic, boundary.topic))
		: rows.filter(row => row.last_broached_at > 0 && now >= row.last_broached_at && now - row.last_broached_at <= RESPONSE_WINDOW);
	if (!boundary.topic && targets.length !== 1) return;
	for (const row of targets) {
		db.prepare("UPDATE open_loops SET status = 'resolved', updated_at = ? WHERE id = ? AND status = 'open'").run(now, row.id);
	}
	for (const job of pendingByDb.get(db) ?? []) {
		if (job.ownerId === ownerId && job.scope === scope && job.groupId === groupId) {
			job.blocked.push(boundary.topic, ...targets.map(row => row.topic));
		}
	}
}

/** 活跃事项只由 pickDueOpenLoop 决定时机。结题后只拦截早于结题的旧断点和生活片段。 */
export function staleFollowupCue(db, cue, createdAt, { ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	if (!cue) return false;
	return db.prepare(`SELECT topic FROM open_loops
		WHERE owner_id = ? AND scope = ? AND group_id = ?
		  AND (status = 'open' OR updated_at >= ?)`)
		.all(ownerId, scope, groupId, createdAt).some(row => mentionsLoop(row.topic, cue));
}

export const USER_OPEN_LOOP_RE = /(?:(?:明天|后天|大后天|下周[一二三四五六日天末]?|这周[一二三四五六日天末]?|本周末|周末|月底|等下|回头|改天|过几天|最近|有空|哪天|这阵子).{0,12}(?:打算|准备|计划|要去|想学|想买|要考|要面试|面试|看牙|体检|复查|出差|搬家|出门|开始|学|买|做|试|练|写)|(?:我|咱)(?:最近|正)?(?:打算|准备|计划|想抽空).{1,16}(?:学|买|做|去|看|考|换|练|试|弄|搬|戒|早睡)|(?:说好|答应了?)(?:这周|明天|周末|最近|之后)?.{1,14}(?:去|做|发|看|改|早睡|运动))/;

const STRATEGY_BY_TONE = [
	{ re: /(?:早睡|熬夜|戒|减肥|运动|打卡|背单词|学)/, strategy: 'teasing_check', label: '带笑问责' },
	{ re: /(?:面试|考试|复试|答辩|体检|看牙|医院|出差)/, strategy: 'casual_ask', label: '顺口关心' }
];

export function detectUserOpenLoop(text, now = Date.now()) {
	const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
	if (declinesMemory(clean) || [...clean].length < 5 || [...clean].length > 160 || followupBoundary(text)) {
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
	// 可见的群聊素材不等于可以向另一位说话人追问。先过滤时机再限量。
	const loop = db.prepare(`
		SELECT * FROM open_loops
		WHERE status = 'open' AND owner_id = ? AND scope = ? AND group_id = ?
		  AND last_broached_at = 0 AND reminder_count < 2 AND (last_reminded_at = 0 OR last_reminded_at <= ?)
		  AND ((due_at > 0 AND due_at <= ?) OR (due_at = 0 AND created_at BETWEEN ? AND ?))
		ORDER BY due_at ASC, created_at ASC
		LIMIT 1
	`).get(ownerId, scope, groupId, now - DAY_MS, now, now - 14 * DAY_MS, now - 2 * DAY_MS);
	if (!loop) return null;
	const hintPrefix = loop.pickup_strategy === 'teasing_check' ? '顺路带笑念叨' : '顺嘴轻问一句';
	return { loop, hint: `${hintPrefix}：${loop.topic}` };
}

/** 保守地要求命中话题实词，日期、泛指和句子长度都不算证据。 */
export function mentionsLoop(topic, text) {
	const clean = String(text || '').toLowerCase();
	if (String(topic).includes('看牙') && clean.includes('看牙')) return true;
	return extractCues(topic).some(term => term.length >= 2 &&
		!/^(?:\d+|今天|昨天|明天|后天|最近|(?:上|下|这|本)?(?:周|星期)[一二三四五六日天末]?|结果|打算|准备|计划|一起|公司|怎么样|要去|问问|已经)$/.test(term) &&
		clean.includes(term));
}

// A plan bound to a different speaker, private chat or group must never borrow this topic.
export function linkedLoop(db, { loopId, ownerId, channelId }) {
	const group = channelId.startsWith('group:') ? channelId.slice(6) : '';
	return db.prepare(`SELECT topic, status, last_broached_at FROM open_loops
		WHERE id = ? AND owner_id = ? AND scope = ? AND group_id = ?`).get(loopId, ownerId, group ? 'group' : 'private', group);
}

export function markLoopBroached(db, id, now = Date.now(), expectedDueAt = null) {
	if (!db || !id) return false;
	const res = db.prepare(`
		UPDATE open_loops
		SET broached_count = broached_count + 1, last_broached_at = ?, last_reminded_at = ?, updated_at = ?
		WHERE id = ? AND status = 'open' AND last_broached_at = 0 AND (last_reminded_at = 0 OR last_reminded_at <= ?)
		  AND due_at = COALESCE(?, due_at)
	`).run(now, now, now, String(id), now - DAY_MS, expectedDueAt);
	return res.changes > 0;
}

/** 仅当用户在 30 分钟内针对该挂念线索给出实质回应，才递增 reminder_count（避免自顾自累计）。 */
export function confirmLoopResponse(db, ownerId, userText = '', now = Date.now(), { scope = 'private', groupId = '' } = {}) {
	if (!db || !ownerId || !userText || declinesMemory(userText) || followupBoundary(userText)?.declined) return 0;
	const clean = withoutReportedSpeech(userText).trim();
	if ([...clean].length < 2 || /[?？]|[吗呢么]$/u.test(clean)) return 0;
	const rows = db.prepare(`
		SELECT id, topic, last_broached_at FROM open_loops
		WHERE owner_id = ? AND scope = ? AND group_id = ? AND status = 'open'
		  AND last_broached_at > 0 AND ? - last_broached_at BETWEEN 0 AND ?
		ORDER BY last_broached_at DESC LIMIT 4
	`).all(String(ownerId), scope, groupId, now, RESPONSE_WINDOW);
	let confirmed = 0;
	for (const r of rows) {
		if (mentionsLoop(r.topic, clean)) {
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
