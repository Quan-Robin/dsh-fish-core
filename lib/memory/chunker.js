/**
 * chunker.js —— 零 LLM 成本话题边界切片器（episode_blocks）与跨重启/长间隔断点续接（session_checkpoints）。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from './db.js';
import { workEditionId } from './work-edition.js';
import { declinesMemory } from './write-gate.js';
import { followupBoundary, staleFollowupCue } from './open-loops.js';
import { DURABLE_ATOM_SQL, GROUP_USE_SQL, mayProjectEvent } from './projection.js';
import { isLiveEvent } from './store.js';
import { tokenizeForBm25, withoutReportedSpeech } from '../retrieval/segment.js';

function cosineJaccard(aText, bText) {
	const ta = new Set(tokenizeForBm25(String(aText || '')).map((t) => t.term));
	const tb = new Set(tokenizeForBm25(String(bText || '')).map((t) => t.term));
	if (ta.size === 0 || tb.size === 0) return 0;
	let inter = 0;
	for (const tok of ta) {
		if (tb.has(tok)) inter += 1;
	}
	const union = ta.size + tb.size - inter;
	return union > 0 ? inter / union : 0;
}

function deriveTopicLabel(rows = []) {
	const counts = new Map();
	for (const r of rows) {
		for (const t of tokenizeForBm25(String(r.content || ''))) {
			if (!t.term || [...t.term].length < 2) continue;
			counts.set(t.term, (counts.get(t.term) || 0) + 1);
		}
	}
	const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
	if (top.length > 0) return top.join(' / ');
	const first = String(rows[0]?.content || '').trim().replace(/\s+/g, ' ');
	return first.slice(0, 18) || '日常对话';
}

/** 将未切片的 event_ledger 对话流按时间间隔 (>gapMs) 与词汇主题跳跃 (<simThreshold) 切为连贯 episode_blocks。 */
export function chunkEventLedgerToBlocks(db, {
	ownerId = 'user:master',
	channelId = '',
	scope = 'private',
	groupId = '',
	gapMs = 20 * 60_000,
	simThreshold = 0.40,
	maxBlocks = 20,
	minTurnsPerBlock = 2,
	now = Date.now()
} = {}) {
	const cid = String(channelId || '').trim();
	const oid = String(ownerId ?? '').trim();
	const gid = String(groupId ?? '').trim();
	const isGroup = scope === 'group';
	if (!oid || (isGroup ? !gid || (cid && cid !== `group:${gid}`) : scope !== 'private' || gid || cid.startsWith('group:'))) {
		return { ok: false, created: 0, lastTs: 0 };
	}
	const wmKey = cid ? `chunker.last_ts.ch:${cid}` : `chunker.last_ts.owner:${oid}:${scope}:${gid}`;
	const lastTs = Number(getKv(db, wmKey, 0)) || 0;

	// 群聊按群共享；私聊即使指定了频道也必须核对归属。先隔离再分页和推进水位。
	const filter = isGroup ? 'channel_id = ?' : `owner_id = ? AND channel_id NOT LIKE 'group:%'${cid ? ' AND channel_id = ?' : ''}`;
	const args = isGroup ? [`group:${gid}`] : cid ? [oid, cid] : [oid];
	const raw = db.prepare(`
		SELECT id, role, content, created_at FROM event_ledger
		WHERE ${filter} AND created_at > ? AND created_at <= ?
		  AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'group:withdrawn:' || event_ledger.id)
		  AND TRIM(content) NOT IN ('', '[本轮不记忆]')
		  AND NOT EXISTS (SELECT 1 FROM memory_atoms m WHERE m.source_event_id <> '' AND m.source_event_id = event_ledger.id
		    AND (m.status <> 'active' OR m.valid_from > ? OR m.valid_to <> 0 OR NOT ${DURABLE_ATOM_SQL}
		      OR (? AND NOT ${GROUP_USE_SQL})))
		ORDER BY created_at ASC, id ASC LIMIT 240
	`).all(...args, lastTs, now, now, Number(isGroup));
	const valid = raw.filter(r => isGroup || r.role !== 'user' || !exitHandoffFrom(r.content));
	if (valid.length === 0) {
		const at = raw.at(-1)?.created_at ?? lastTs;
		if (at > lastTs) setKv(db, wmKey, at, now);
		return { ok: true, created: 0, lastTs: at };
	}

	const groups = [];
	let cur = [valid[0]];
	for (let i = 1; i < valid.length; i++) {
		const prev = cur[cur.length - 1];
		const row = valid[i];
		const dt = Math.max(0, Number(row.created_at) - Number(prev.created_at));
		const sim = cosineJaccard(prev.content, row.content);
		const longGap = dt > gapMs;
		const topicShift = cur.length >= 4 && sim < simThreshold && dt > 90_000;
		if (longGap || topicShift) {
			groups.push(cur);
			cur = [row];
		} else {
			cur.push(row);
		}
	}
	if (cur.length > 0) groups.push(cur);

	const inserted = [];
	// 超出本次上限的段还没处理，不能把水位推进到查询结果的末尾。
	const batch = groups.slice(0, Math.max(0, maxBlocks));
	if (!batch.length) return { ok: true, created: 0, lastTs };
	const maxCreatedAt = Number(batch.at(-1).at(-1).created_at);
	withTransaction(db, () => {
		for (const g of batch) {
			if (g.length < minTurnsPerBlock) continue;
			const fromTs = Number(g[0].created_at) || now;
			const toTs = Number(g[g.length - 1].created_at) || fromTs;
			const topic = deriveTopicLabel(g);
			const text = g.map((r) => `${r.role === 'assistant' ? '我' : '对方'}: ${String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 120)}`).join('\n');
			const id = `blk_${randomUUID()}`;
			db.prepare(`
				INSERT INTO episode_blocks (id, owner_id, scope, group_id, from_ts, to_ts, topic, text, turn_count, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(id, oid, scope, gid, fromTs, toTs, topic, text.slice(0, 1600), g.length, now);
			inserted.push({ id, topic, turnCount: g.length, fromTs, toTs });
		}
		setKv(db, wmKey, maxCreatedAt, now);
	});

	return { ok: true, created: inserted.length, blocks: inserted, lastTs: maxCreatedAt };
}

export function listEpisodeBlocks(db, { ownerId = 'user:master', scope = 'private', groupId = '', limit = 8 } = {}) {
	const lim = Math.max(1, Math.min(30, Number(limit) || 8));
	return db.prepare(`
		SELECT * FROM episode_blocks
		WHERE owner_id = ? AND scope = ? AND group_id = ?
		ORDER BY to_ts DESC
		LIMIT ?
	`).all(String(ownerId), String(scope), String(groupId || ''), lim);
}

// 保留主人和已含 owner 的旧频道键，便于管线按输入时间拒绝迟到写入。
function channelOwner(cid) {
	return /^private:(user:[^:]+)$/u.exec(cid)?.[1] ?? 'user:master';
}

function checkpointKey(cid, ownerId) {
	return channelOwner(cid) === ownerId ? cid : `checkpoint:${JSON.stringify([cid, ownerId])}`;
}

function checkpoint(db, cid, ownerId) {
	const find = db.prepare('SELECT * FROM session_checkpoints WHERE channel_id = ?');
	const row = find.get(checkpointKey(cid, ownerId)) ?? find.get(cid);
	if (!row || (row.owner_id || 'user:master') !== ownerId) return null;
	return { ...row, channel_id: cid, owner_id: ownerId };
}

const HANDOFF_TTL = 30 * 86_400_000;
const handoffKey = (cid, oid) => `companion:${JSON.stringify(oid)}:handoff:${cid}`;
const exitLine = /(?:^|[，,。！!；;\s])我?(?:先|得先|要先)?(?:走了|下了|下线了?|去忙了?|去睡了)(?:[，,。！!；;\s]|$)/u;

// 只认用户明确交代的那一步；没有明确作品、引用他人或提问时不猜。
function explicitHandoff(line) {
	const clause = line.split(/[，,。！!；;\n]/u).map(x => x.trim()).filter(Boolean).at(-1) || '';
	const match = /^(?:《([^《》]{2,32})》|([\p{L}\p{N}·_-]{2,32}?))(?:(?:第[一二三四五六七八九十\d]+|上一|新一?|这)版)?(?:的?(封面|封底|扉页|插图|题记|目录|结尾|开头|下一页)|那一步|这一步)?(?:留给([我你])(?:来)?(?:做|写|画)?|帮我留着|交给你了)$/u.exec(clause);
	const workId = match?.[1] || match?.[2];
	if (!workId || (!match[1] && /^(?:封面|封底|扉页|插图|题记|目录|结尾|开头|下一页)$/u.test(workId)) ||
		/^(?:这个|那个|剩下的|最后|这件事|那件事)$/u.test(workId)) return null;
	return { workId, part: match[3] || '', assignee: match[4] === '你' || clause.endsWith('交给你了') ? 'assistant' : 'user' };
}

function handoffValid(db, item, channelId, ownerId, now) {
	const anchorTs = Number(item.lastActiveAt || item.createdAt);
	if (!Number.isFinite(item.createdAt) || item.createdAt > now || !Number.isFinite(anchorTs) || now - anchorTs > HANDOFF_TTL) return false;
	if (!item.sourceEventId) return true;
	const event = db.prepare('SELECT * FROM event_ledger WHERE id = ?').get(item.sourceEventId);
	if (!mayProjectEvent(db, item.sourceEventId, { now }) || event?.owner_id !== ownerId || event.channel_id !== channelId || event.role !== 'user' || !isLiveEvent(db, event, now)) return false;
	const line = withoutReportedSpeech(event.content);
	const explicit = explicitHandoff(line);
	return explicit ? explicit.workId === item.workId && (explicit.part || '') === (item.part || '') && explicit.assignee === item.assignee : line.includes(item.workId);
}

/** 仅留交接所需的最小字段。不保存对话，不能从这里生成主动提示。 */
export function saveHandoffState(db, {
	channelId = 'dsh:main', ownerId = 'user:master', workId, part = '', assignee, sourceEventId = '',
	allowMemory = true, now = Date.now(), createdAt = now
} = {}) {
	const name = String(workId ?? '').trim();
	if (!allowMemory || !ownerId || !channelId || channelId.startsWith('group:') || channelId === 'qq_group' ||
		!name || name.length > 48 || declinesMemory(name) || !['user', 'assistant'].includes(assignee)) return null;
	const key = handoffKey(channelId, ownerId);
	const origin = sourceEventId && db.prepare('SELECT content, created_at FROM event_ledger WHERE id = ?').get(sourceEventId);
	const editionId = workEditionId(db, ownerId, name, origin?.content || '', origin?.created_at ?? createdAt);
	if (editionId === null) return null;
	const item = { workId: name, editionId, ...(part ? { part:String(part).slice(0, 16) } : {}), assignee, sourceEventId, createdAt, lastActiveAt: createdAt };
	if (!handoffValid(db, item, channelId, ownerId, now)) return null;
	const previous = getKv(db, key, []);
	const same = x => x.workId === name && (x.part || '') === (item.part || '') &&
		(x.editionId ?? workEditionId(db, ownerId, name, '', x.createdAt)) === editionId;
	if (previous.some(x => same(x) && x.createdAt > createdAt)) return null;
	setKv(db, key, [item, ...previous.filter(x => !same(x) && now - (x.lastActiveAt || x.createdAt) <= HANDOFF_TTL)].slice(0, 32), now);
	return item;
}

// 约定只能在点名时读。自动日结、消化和学习都复用这一个判定，避免生成无期限的旁路副本。
export function exitHandoffFrom(content) {
	if (!exitLine.test(content) || declinesMemory(content)) return null;
	const line = withoutReportedSpeech(content);
	if (!exitLine.test(line) || followupBoundary(line)) return null;
	return explicitHandoff(line);
}

// 以用户事件实际入账为准，兼容旧桌面宿主在 finish 后补记；不造无来源的替身。
export function bindExitHandoff(db, { content, channelId, ownerId, sourceEventId, now }) {
	if (!/^(?:dsh|private):.+/u.test(channelId)) return null;
	const assignment = exitHandoffFrom(content);
	if (assignment) return saveHandoffState(db, { ...assignment, channelId, ownerId, sourceEventId, now });
	// 明确结题只结束本版这一部分，不把“做完没？”、转述或笼统的“好了”当完成。
	if (declinesMemory(content) || content !== withoutReportedSpeech(content)) return null;
	const done = /^《([^《》]{2,32})》(?:(?:第[一二三四五六七八九十\d]+|上一|新一?|这)版)?的?(封面|封底|扉页|插图|题记|目录|结尾|开头|下一页)(?:我|你)?(?:已经|已)?(?:做|写|画)(?:好|完)了(?:[，,]不再分工了)?[。！!]?$/u.exec(content.trim());
	if (!done) return null;
	const [,name,part] = done;
	const edition = workEditionId(db, ownerId, name, content, now);
	const key = handoffKey(channelId, ownerId);
	const old = getKv(db, key, []);
	const kept = old.filter(x => x.workId !== name || x.part !== part || x.createdAt > now || edition === null ||
		(x.editionId ?? workEditionId(db, ownerId, name, '', x.createdAt)) !== edition);
	if (kept.length !== old.length) setKv(db, key, kept, now);
	return null;
}

// 回执只核验归属，不用一句“我来”推断其后的改口或已交稿。允许重复确认与独立的进度未知。
function confirmsAssignee(clause, item) {
	let line = clause.trim();
	const title = '《' + item.workId + '》';
	if (line.startsWith(title)) line = line.slice(title.length).replace(/^[的\s]+/u, '');
	if (item.part && line.startsWith(item.part)) line = line.slice(item.part.length).trim();
	line = line.replace(/^(?:这块儿?)?(?:说好了?|定好了?)?(?:还是|就)?是?/u, '')
		.replace(/[啦呀啊哦呢]+$/u, '');
	const assigned = /^(?:由|交给|留给|分给|归)(你|我|小鱼)(?:来|负责|做|写|画)?[的了]?$/u.exec(line);
	const action = /^(你|我|小鱼)(?:自己|那边|这边)?(?:来(?:做|写|画|负责)?|负责的?|接手|接的|的活儿?|做|写|画)$/u.exec(line);
	const who = (assigned || action)?.[1];
	return !!who && (who === '你' ? 'user' : 'assistant') === item.assignee;
}

function answersHandoff(item, reply) {
	const line = String(reply).trim();
	if (!line || line.length > 180) return false;
	const [head, ...rest] = line.replace(/^[嗯好行呀啊，,。\s]+/u, '')
		.split(/[，,。；;！!\n]|——/u).map(s => s.trim()).filter(Boolean);
	if (!head || !confirmsAssignee(head, item)) return false;
	if (!rest.length || (rest.length === 1 && confirmsAssignee(rest[0], item))) return true;
	// 进度不明 ≠ 归属不明。完整检查后半句；自由叙述、推测、问句均不当作续期依据。
	const tail = rest.join('').replace(/^(?:这个分工没变|这个没跑|这我记得)/u, '');
	const progress = /^(?:不过|但|可)?(?:至于)?(?:进度|做没做完|做完了?没有|做到哪一步了?|做完没|完成了?没(?:有)?)/u.exec(tail);
	if (!progress) return false;
	const evidence = tail.slice(progress[0].length)
		.replace(/^[…：:\s]*(?:这块)?(?:我(?:这(?:边|里|儿))?)?(?:还真|真|也|确实|现在|这会儿|有点){0,2}/u, '');
	return /^(?:不(?:知道|晓得|清楚|确定|掌握|敢确定)|没(?:个?准信|数|把握|消息)|记不清楚?|说不准|看不到|看不见|翻不到)(?:进度|进展|消息|记录|完成的记录)?[了呢啊呀]?$/u.test(evidence);
}

export function resolveWorkHandoff(db, {
	channelId = 'dsh:main', ownerId = 'user:master', query = '', now = Date.now(), touch = true, expectedEventId = '', expectedAt, reply
} = {}) {
	const text = withoutReportedSpeech(query).trim();
	if (!text || declinesMemory(text) || followupBoundary(text) || exitLine.test(text)) return null;
	const key = handoffKey(channelId, ownerId);
	const list = getKv(db, key, []);
	if (!/(?:接着|继续|分工|谁(?:来|负责|接手|做|画|写)|留给|写到哪|做完没|轮到|进度|接手)/u.test(text) ||
		/(?:同名|重名|另一本|别继续|不要继续|先不|不接着)/u.test(text)) return null;
	const titles = [...text.matchAll(/《([^《》]+)》/gu)];
	if (titles.length > 1 || /报价|定价|多少钱|价格|谁来买|不再分工/u.test(text)) return null;
	const part = text.replace(/《[^》]*》/gu, '').match(/封面|封底|扉页|插图|题记|目录|结尾|开头|下一页/u)?.[0];
	const matches = list.filter(item => {
		const { workId, part: itemPart } = item;
		if ((part && itemPart !== part) || (titles.length && titles[0][1] !== workId) || !text.includes(workId)) return false;
		const edition = workEditionId(db, ownerId, workId, text, now);
		if (edition === null || edition !== (item.editionId ?? workEditionId(db, ownerId, workId, '', item.createdAt))) return false;
		if (titles.length) return true;
		const at = text.indexOf(workId);
		if (at < 0 || text[at - 1] === '《') return false;
		return /^(?:$|[，,。！!？?；;\s]|第|上|新版|接着|继续|那一步|的分工|的?(?:封面|封底|扉页|插图|题记|目录|结尾|开头|下一页)|谁来|怎么|还没|写到)/u.test(text.slice(at + workId.length));
	});
	if (matches.length !== 1 || (expectedEventId && matches[0].sourceEventId !== expectedEventId) || !handoffValid(db, matches[0], channelId, ownerId, now)) return null;
	// 跨日持续被重访的作品交接滑动续期（>=2 天间隔才刷新，保留 createdAt 不变），无人再提 30 天后照常过期
	const prevAnchor = Number(matches[0].lastActiveAt || matches[0].createdAt) || 0;
	if (expectedAt != null && matches[0].createdAt !== expectedAt) return null;
	if (touch && now - prevAnchor >= 2 * 86_400_000 && (reply === undefined || answersHandoff(matches[0], reply))) {
		const refreshed = { ...matches[0], lastActiveAt: now };
		setKv(db, key, list.map(x => x === matches[0] ? refreshed : x), now);
		return refreshed;
	}
	return matches[0];
}

/** createdAt 是输入次序，不是异步回复完成次序。离场仅关自动续接，交接与它分开。 */
export function saveSessionCheckpoint(db, {
	channelId = 'dsh:main', sessionId = '', ownerId = 'user:master', lastTopic = '', unresolvedCue = '',
	lastTone = '', lastUserText = '', userText = lastUserText, handoff = null, sourceEventId = '',
	allowMemory = true, leaving = false, now = Date.now(), createdAt = now
} = {}) {
	const cid = String(channelId || '').trim(), oid = String(ownerId || 'user:master');
	if (!cid || cid.startsWith('checkpoint:') || !Number.isFinite(createdAt) || createdAt > now) return null;
	const line = withoutReportedSpeech(userText || unresolvedCue).trim();
	const declined = !allowMemory || [userText, lastUserText, unresolvedCue, lastTopic].some(s =>
		s === '[本轮不记忆]' || declinesMemory(s));
	const exit = leaving || exitLine.test(line);
	const closed = declined || exit || Boolean(followupBoundary(line));
	return withTransaction(db, () => {
		const key = checkpointKey(cid, oid);
		// 升级前若共用裸键已有另一位的断点，先原样移入其专属槽，不能覆盖。
		if (key === cid) {
			const legacy = db.prepare('SELECT owner_id FROM session_checkpoints WHERE channel_id = ?').get(cid);
			const prior = legacy?.owner_id || 'user:master';
			if (legacy && prior !== oid) db.prepare('UPDATE OR IGNORE session_checkpoints SET channel_id = ? WHERE channel_id = ?')
				.run(checkpointKey(cid, prior), cid);
		}
		const previous = checkpoint(db, cid, oid);
		if (previous && previous.updated_at > createdAt) return previous;
		if (exit && !declined && !followupBoundary(line)) {
			const assignment = handoff ?? explicitHandoff(line);
			if (assignment) saveHandoffState(db, { channelId: cid, ownerId: oid, workId: assignment.workId,
				part: assignment.part, assignee: assignment.assignee, sourceEventId, createdAt, now });
		}
		const clip = (s, n) => closed ? '' : String(s || '').trim().slice(0, n);
		db.prepare(`INSERT INTO session_checkpoints
			(channel_id, session_id, owner_id, last_topic, unresolved_cue, last_tone, last_user_text, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(channel_id) DO UPDATE SET owner_id = excluded.owner_id, session_id = excluded.session_id,
			last_topic = excluded.last_topic, unresolved_cue = excluded.unresolved_cue,
			last_tone = excluded.last_tone, last_user_text = excluded.last_user_text, updated_at = excluded.updated_at`)
			.run(key, String(sessionId || ''), oid, clip(lastTopic, 64), clip(unresolvedCue, 96),
				clip(lastTone, 16), clip(lastUserText, 96), createdAt);
		return checkpoint(db, cid, oid);
	});
}

/** 读取断点并在间隔超过 minGapMs（默认 30 分钟）或重启换新会话时生成极短自然续接线索。 */
export function loadSessionCheckpoint(db, channelId = '', {
	ownerId = channelOwner(String(channelId)), currentSessionId = '', minGapMs = 30 * 60_000,
	maxAgeMs = 7 * 86_400_000, now = Date.now()
} = {}) {
	const cid = String(channelId || '').trim();
	const row = cid && !cid.startsWith('checkpoint:') && checkpoint(db, cid, ownerId);
	if (!row) return { checkpoint: null, resumeHint: '' };
	const age = now - (Number(row.updated_at) || 0);
	if (age < 0 || age > maxAgeMs) return { checkpoint: row, resumeHint: '' };

	const switchedSession = Boolean(currentSessionId && row.session_id && currentSessionId !== row.session_id);
	if (!switchedSession && age < minGapMs) {
		return { checkpoint: row, resumeHint: '' };
	}

	const cue = String(row.unresolved_cue || row.last_topic || row.last_user_text || '').trim();
	const groupId = cid.startsWith('group:') ? cid.slice(6) : '';
	if (!cue || cue === '[本轮不记忆]' || declinesMemory(cue) || exitLine.test(cue) ||
		staleFollowupCue(db, cue, row.updated_at, { ownerId, scope: groupId ? 'group' : 'private', groupId, now })) return { checkpoint: row, resumeHint: '' };
	// 旧断点没有原子来源 ID。私聊断点之后有事实被撤销或人物被重建，则宁可不自动续接。
	if (!cid.startsWith('group:')) {
		const stale = db.prepare(`
			SELECT 1 FROM memory_atoms m WHERE owner_id = ? AND scope = 'private'
			  AND (status IN ('deleted', 'superseded') OR NOT ${DURABLE_ATOM_SQL} OR valid_to <> 0) AND updated_at >= ?
			UNION ALL SELECT 1 FROM person WHERE canonical_id = ? AND is_master = 0 AND created_at > ?
			LIMIT 1
		`).get(row.owner_id, row.updated_at, row.owner_id.replace(/^user:/, ''), row.updated_at);
		if (stale) return { checkpoint: row, resumeHint: '' };
	}
	const tonePart = row.last_tone ? `（当时语气偏「${row.last_tone}」）` : '';
	const resumeHint = `[上次话题续接] 上回刚聊到「${cue.slice(0, 48)}」${tonePart}，有自然接点可顺嘴续上，不必强行总结。`;
	return { checkpoint: row, resumeHint };
}
