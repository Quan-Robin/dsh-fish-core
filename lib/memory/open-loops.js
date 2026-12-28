/**
 * open-loops.js —— 用户未完成叙事捕获（替代脆正则）、2-14 天回收窗口与温和追问策略。
 */
import { extractCues, withoutReportedSpeech } from '../retrieval/segment.js';
import { getKv, setKv, withTransaction } from './db.js';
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
		const refusal = DECLINE.exec(clause) ?? /明天再(?:追问|问|聊)(?:我)?$/u.exec(clause);
		if (refusal) {
			let topic = (clause.slice(0, refusal.index) + clause.slice(refusal.index + refusal[0].length))
				.replace(/[了吧啊呀啦~～]+$/u, '').trim();
			// “我明天要面试”是计划时间，不是“明天再问”的授权。
			const defer = !/以后|永远/u.test(clause) && (/今天(?:先)?(?:别|不要|不用|不想)/u.test(clause) ||
				/明天再(?:追问|问|聊)/u.test(clause + (clauses[i + 1] || '')));
			topic = topic.replace(/今天$/u, '');
			if (!topic && i && !NON_ASSERTION.test(clauses[i - 1])) topic = clauses[i - 1];
			if (/^(?:这|那)?(?:个话题|件事|事|些|个)?$/u.test(topic)) topic = '';
			return { declined: true, topic, mode: defer ? 'defer' : 'stop' };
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

// 只保存有明确对象的拒问边界，不把拒记原话另存为挂念。按人和会话范围分桶。
function muteKey(ownerId, scope, groupId) {
	return `companion:${JSON.stringify(ownerId)}:mute:${JSON.stringify([scope, groupId])}`;
}

// DMN 的近锚可能只出现在正文，远锚则可在润色后只剩原子 ID。两路都要核对。
// private_thoughts 没有群号：群内只信本群的来源原子，不能借相同正文停掉另一群的念头。
function thoughtEvidence(db, { ownerId, scope, groupId }, cue, createdAt) {
	return db.prepare(`SELECT t.id, t.content, t.status, t.kind, m.content AS source, m.created_at AS source_at
		FROM private_thoughts t
		LEFT JOIN json_each(CASE WHEN json_valid(t.source_atom_ids_json) THEN t.source_atom_ids_json ELSE '[]' END) src
		LEFT JOIN memory_atoms m ON m.id = src.value AND m.owner_id = t.owner_id AND m.scope = t.scope AND m.group_id = ?
		WHERE t.owner_id = ? AND t.scope = ?
		AND ((t.scope = 'private' AND ? = '') OR m.id IS NOT NULL)
		${cue ? 'AND t.created_at = ? AND t.content = ?' : "AND t.created_at <= ? AND t.status = 'active'"}`)
		.iterate(groupId, ownerId, scope, groupId, createdAt, ...(cue ? [cue] : []));
}

function revokeFollowupThoughts(db, partition, topics, now) {
	if (!topics.length) return;
	const ids = new Set();
	for (const row of thoughtEvidence(db, partition, '', now)) {
		if (topics.some(topic => mentionsLoop(topic, row.source) ||
			(partition.scope === 'private' && mentionsLoop(topic, row.content)))) ids.add(row.id);
	}
	if (ids.size) db.prepare(`UPDATE private_thoughts SET status = 'revoked'
		WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify([...ids]));
}

// 草稿按完整来源 ID 退出，不用话题相似度误伤旁边的作品。
function dropLoopDrafts(db, rows, now) {
	if (!rows.length) return;
	db.prepare(`UPDATE life_draftbox SET status = 'dropped', updated_at = ?
		WHERE status IN ('held','rephrase','ready') AND source_event_id IN (
			SELECT e.id FROM life_events e JOIN open_loops l ON e.source = 'db:open_loops:' || l.id
			WHERE l.owner_id = life_draftbox.owner_id AND l.id IN (SELECT value FROM json_each(?)))`)
		.run(now, JSON.stringify(rows.map(r => r.id)));
}

// 面板直接结题和超过截止期的批清理共用，按分区批量回收，不在查询时改写念头。
function finishFollowups(db, rows, now) {
	dropLoopDrafts(db, rows, now);
	for (const group of Map.groupBy(rows, r => JSON.stringify([r.owner_id, r.scope, r.group_id])).values()) {
		const { owner_id: ownerId, scope, group_id: groupId } = group[0];
		revokeFollowupThoughts(db, { ownerId, scope, groupId }, group.map(r => r.topic), now);
	}
	return rows.length;
}

export function resolveFollowupById(db, id, now = Date.now()) {
	return withTransaction(db, () => {
		const rows = db.prepare(`UPDATE open_loops SET status = 'resolved', updated_at = ? WHERE id = ? AND status = 'open'
			RETURNING id, owner_id, scope, group_id, topic`).all(now, String(id));
		return finishFollowups(db, rows, now) > 0;
	});
}

/** 结题只停掉自动跟进和明确关联的时间线，不改独立的日历提醒。 */
export function closeFollowup(db, { ownerId = 'user:master', scope = 'private', groupId = '', now = Date.now() }, boundary) {
	if (!boundary) return;
	// 时间明确才延期；延期不是新增计划，也不改变更远的原约定。
	const until = boundary.mode === 'defer' ? (Math.floor((now + 8 * 3600_000) / DAY_MS) + 1) * DAY_MS - 8 * 3600_000 : 0;
	const rows = db.prepare(`SELECT id, topic, due_at, last_broached_at FROM open_loops
		WHERE owner_id = ? AND scope = ? AND group_id = ? AND status = 'open'`).all(ownerId, scope, groupId);
	let targets = boundary.topic
		? rows.filter(row => mentionsLoop(row.topic, boundary.topic))
		: rows.filter(row => row.last_broached_at > 0 && now >= row.last_broached_at && now - row.last_broached_at <= RESPONSE_WINDOW);
	if (!boundary.topic && targets.length !== 1) return;
	if (targets.length > 1) {
		const exact = targets.filter(row => subject(row.topic) === subject(boundary.topic));
		targets = exact.length === 1 ? exact : [];
	}
	withTransaction(db, () => {
		if (boundary.declined && boundary.topic && !declinesMemory(boundary.topic)) {
			const key = muteKey(ownerId, scope, groupId);
			const topic = subject(boundary.topic).slice(0, 64);
			const previous = getKv(db, key, []).filter(m => !m.until || m.until > now);
			if (topic && !previous.some(m => m.topic === topic && !m.until)) {
				setKv(db, key, [{ topic, until }, ...previous.filter(m => m.topic !== topic)].slice(0, 64), now);
			}
		}
		dropLoopDrafts(db, targets, now);
		for (const row of targets) {
			if (until) {
				// 明天再问不等于零点唤醒；主动项至少延到北京时间上午九点。
				const next = Math.max(until + 9 * 3600_000, row.due_at);
				deferLinkedPlans(db, ownerId, row.id, next, now);
				db.prepare(`UPDATE open_loops SET due_at = MAX(?, due_at), updated_at = ?, last_broached_at = 0,
					last_reminded_at = 0 WHERE id = ? AND status = 'open'`).run(next, now, row.id);
			} else {
				db.prepare("UPDATE open_loops SET status = 'resolved', updated_at = ? WHERE id = ? AND status = 'open'").run(now, row.id);
			}
		}
		if (!until) {
			const topics = targets.map(row => row.topic);
			if (boundary.declined && boundary.topic && !declinesMemory(boundary.topic)) topics.push(boundary.topic);
			revokeFollowupThoughts(db, { ownerId, scope, groupId }, topics, now);
		}
	});
	for (const job of pendingByDb.get(db) ?? []) {
		if (job.ownerId === ownerId && job.scope === scope && job.groupId === groupId) {
			job.blocked.push(boundary.topic, ...targets.map(row => row.topic));
		}
	}
}

// 仅移动明确关联、尚未触达的窗口。手动暂停、在途未知以及独立提醒都不重发。
function deferLinkedPlans(db, ownerId, loopId, until, now) {
	const plans = db.prepare(`SELECT a.id, a.status, d.id AS queued FROM timeline_intents p
		JOIN proactive_alarms a ON a.id = p.alarm_id
		LEFT JOIN desktop_pending_proactives d ON d.alarm_id = a.id
		WHERE p.loop_id = ? AND a.owner_id = ? AND p.window_start < ? AND a.status IN ('active', 'paused')`)
		.all(loopId, ownerId, until);
	for (const plan of plans) {
		if (plan.queued) db.prepare('DELETE FROM desktop_pending_proactives WHERE id = ?').run(plan.queued);
		db.prepare(`UPDATE timeline_intents SET window_end = ? + (window_end - window_start), window_start = ?,
			last_decision = 'defer', reason = 'user_deferred', decided_at = ? WHERE alarm_id = ?`)
			.run(until, until, now, plan.id);
		if (plan.queued || plan.status === 'active') {
			db.prepare(`UPDATE proactive_alarms SET next_at = MAX(next_at, ?), status = 'active', updated_at = ? WHERE id = ?`)
				.run(until, now, plan.id);
		}
	}
}

export function mutedFollowup(db, cue, { ownerId = 'user:master', scope = 'private', groupId = '', now = Date.now() } = {}) {
	return getKv(db, muteKey(ownerId, scope, groupId), []).some(m =>
		(!m.until || m.until > now) && mentionsLoop(m.topic, cue));
}

/** 活跃事项只由 pickDueOpenLoop 决定时机。结题后只拦截早于结题的旧断点和生活片段。 */
export function staleFollowupCue(db, cue, createdAt, { ownerId = 'user:master', scope = 'private', groupId = '', now = Date.now() } = {}) {
	if (!cue) return false;
	const partition = { ownerId, scope, groupId, now };
	// 本人重新点名只授权当前回合；不解除自动追问的禁令。
	if (mutedFollowup(db, cue, partition)) return true;
	const match = db.prepare(`SELECT topic FROM open_loops
		WHERE owner_id = ? AND scope = ? AND group_id = ? AND (status = 'open' OR updated_at >= ?)`);
	const stale = (text, at) => match.all(ownerId, scope, groupId, at).some(row => mentionsLoop(row.topic, text));
	if (stale(cue, createdAt)) return true;
	// 兼容夜间直接 SQL 过期及结题后才生成的双锚。只回溯这条念头，不压制正常的新对话。
	if (createdAt > 0) {
		for (const row of thoughtEvidence(db, partition, cue, createdAt)) {
			if (row.status === 'revoked') return true;
			if (row.source && (mutedFollowup(db, row.source, partition) || stale(row.source, row.source_at))) return true;
			if (row.kind.startsWith('dmn_') && stale(cue, row.source_at ?? 0)) return true;
		}
	}
	return false;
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

// 从约定日期而非建档日期计时。沿用表的 expired 状态和既有联动取消触发器。
export const LOOP_OVERDUE_MS = 180 * DAY_MS;
export function expireDueOpenLoops(db, { ownerId, now = Date.now() } = {}) {
	return withTransaction(db, () => {
		const rows = db.prepare(`UPDATE open_loops SET status = 'expired', updated_at = ?
			WHERE status = 'open' AND due_at > 0 AND due_at < ? ${ownerId ? 'AND owner_id = ?' : ''}
			RETURNING id, owner_id, scope, group_id, topic`)
			.all(now, now - LOOP_OVERDUE_MS, ...(ownerId ? [ownerId] : []));
		return finishFollowups(db, rows, now);
	});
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
	expireDueOpenLoops(db, { ownerId, now });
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

// 剥掉问题框架而非拆碎作品名。“周五面试结果”和“面试的事”是同一主体。
function subject(text) {
	return String(text ?? '').toLowerCase().trim()
		.replace(/^(?:(?:我|咱们?)(?:的)?|问问|打算|计划|准备|要去|上次|下次|下一次|今天|昨天|明天|后天|最近|(?:上|下|这|本)?(?:周|星期)[一二三四五六日天末]?)+的?/u, '')
		.replace(/^(?:再)?去(?=面试|考试|看牙|体检|复查)/u, '')
		.replace(/(?:那家公司|这家公司|的?(?:结果|这件事|那件事|的事)|怎么样|已经)+$/u, '').trim();
}

export function mentionsLoop(topic, text) {
	const name = subject(topic), clean = String(text || '').toLowerCase();
	if (name.length < 2 || /^(?:\d+|一起|公司|已经|结果)$/u.test(name)) return false;
	if (clean.includes(name)) return true;
	// 一项共同兴趣不是两件事的共同标识；短专名只能完整命中。
	if (name.length <= 4 || /初试|复试/u.test(name)) return false;
	const hits = extractCues(name).filter(t => t.length >= 2 && subject(t).length >= 2 && clean.includes(t));
	// 分词器可能同时返回“乌龙茶 / 乌龙 / 龙茶”。相互重叠的三个词仍然只有一份证据。
	return hits.some(a => hits.some(b => clean.indexOf(a) + a.length <= clean.lastIndexOf(b) && a !== b));
}

// A plan bound to a different speaker, private chat or group must never borrow this topic.
export function linkedLoop(db, { loopId, ownerId, channelId, now = Date.now() }) {
	const group = channelId.startsWith('group:') ? channelId.slice(6) : '';
	return db.prepare(`SELECT topic, status, last_broached_at FROM open_loops
		WHERE id = ? AND owner_id = ? AND scope = ? AND group_id = ? AND (due_at = 0 OR due_at >= ?)`
	).get(loopId, ownerId, group ? 'group' : 'private', group, now - LOOP_OVERDUE_MS);
}

export function markLoopBroached(db, id, now = Date.now(), expectedDueAt = null) {
	if (!db || !id) return false;
	const res = db.prepare(`
		UPDATE open_loops
		SET broached_count = broached_count + 1, last_broached_at = ?, last_reminded_at = ?, updated_at = ?
		WHERE id = ? AND status = 'open' AND last_broached_at = 0 AND (last_reminded_at = 0 OR last_reminded_at <= ?)
		  AND due_at = COALESCE(?, due_at) AND (due_at = 0 OR due_at >= ?)
	`).run(now, now, now, String(id), now - DAY_MS, expectedDueAt, now - LOOP_OVERDUE_MS);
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
