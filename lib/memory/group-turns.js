/** 群内问答只索引事件 ID、线程和回执；正文始终从本群账本按来源重读。 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from './db.js';
import { isLiveEvent } from './store.js';
import { revokeCognitionForAtomIds } from '../cognition/synaptic-tag.js';
import { invalidateDerivedSources } from './notes.js';
import { invalidateRollups } from './rollups.js';
import { loadSessionCheckpoint, saveSessionCheckpoint } from './chunker.js';
import { declinesMemory } from './write-gate.js';
import { isConversationClose } from '../scene/compiler.js';

const slot = (owner, group) => `companion:${JSON.stringify(owner)}:group:${group}:`;
const lookup = (channel, msg) => `group:ref:${JSON.stringify([channel, String(msg)])}`;
const revision = channel => `group:revision:${channel}`;

export function setGroupName(db, groupId, ownerId, name, now) {
	if (!groupId || !ownerId) return;
	const clean = String(name || '').replace(/[:：\r\n]+/gu, ' ').trim().slice(0, 48);
	if (getKv(db, slot(ownerId, groupId) + 'name') !== clean) setKv(db, slot(ownerId, groupId) + 'name', clean, now);
}

export function groupName(db, groupId, ownerId, fallback = '群友') {
	return getKv(db, slot(ownerId, groupId) + 'name', '') || fallback || '群友';
}

export function groupRevision(db, channel) {
	return getKv(db, revision(channel), '');
}

export function rotateGroupHistory(db, channel, now) {
	setKv(db, revision(channel), randomUUID(), now);
}

// 反查只记本群消息 ID → 首个事件 ID。删人后不得按残留回执从远端重建原话。
function byMessage(db, channel, msgId) {
	const id = msgId && getKv(db, lookup(channel, msgId));
	if (!id) return null;
	const row = db.prepare('SELECT owner_id FROM event_ledger WHERE id = ? AND channel_id = ?').get(id, channel);
	if (!row) return { revoked: true };
	const turn = getKv(db, slot(row.owner_id, channel.slice(6)) + id);
	if (turn?.id !== id || turn.channel !== channel || turn.owner !== row.owner_id ||
		![...turn.questions, ...turn.receipts].includes(String(msgId))) return { revoked: true };
	return turn;
}

function liveEvents(db, turn, now) {
	if (!turn || turn.revoked) return [];
	const ids = [...turn.events, ...(turn.answer ? [turn.answer] : [])];
	const rows = db.prepare(`SELECT * FROM event_ledger WHERE channel_id = ? AND owner_id = ?
		AND id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid`).all(turn.channel, turn.owner, JSON.stringify(ids));
	if (rows.length !== ids.length || rows.some(r => r.created_at > now || !isLiveEvent(db, r, now) ||
		r.role !== (r.id === turn.answer ? 'assistant' : 'user'))) return [];
	return rows;
}

export function unavailableQuote(db, channel, msgId, now) {
	if (!msgId || !channel.startsWith('group:')) return false;
	const turn = byMessage(db, channel, msgId);
	return Boolean(turn && !liveEvents(db, turn, now).length);
}

// 拒记标记不依赖 quote_map 的保留期限，正文和回执都不能经 get_msg 回填。
export function suppressGroupQuote(db, channel, msgId, now) {
	if (msgId && channel.startsWith('group:')) setKv(db, lookup(channel, msgId), 'revoked', now);
}

function retireQuote(db, channel, mid, now) {
	const key = lookup(channel, mid);
	suppressGroupQuote(db, channel, mid, now);
	db.prepare('DELETE FROM quote_map WHERE channel_id = ? AND msg_id = ?').run(channel, mid);
	return getKv(db, `${key}:replies`, []);
}

// 删人前先从按人索引拿到出站回执。普通旁聊不建 turn，也要封住远端引用回填。
export function forgetGroupOwner(db, owner, now) {
	const groups = new Map();
	for (const row of db.prepare(`SELECT id, channel_id, msg_id FROM event_ledger
		WHERE owner_id = ? AND channel_id LIKE 'group:%'`).iterate(owner)) {
		const cid = row.channel_id;
		if (!groups.has(cid)) groups.set(cid, new Set());
		const ids = groups.get(cid);
		if (row.msg_id) ids.add(row.msg_id);
		const turn = getKv(db, slot(owner, cid.slice(6)) + row.id);
		for (const mid of turn?.receipts ?? []) ids.add(mid);
	}
	for (const [channel, ids] of groups) {
		for (const mid of ids) {
			for (const reply of retireQuote(db, channel, mid, now)) {
				if (!ids.has(reply)) withdrawGroupMessage(db, channel, reply, now);
			}
		}
		rotateGroupHistory(db, channel, now);
	}
}

// 显式忘记不是 QQ 撤回，不把同一事件上其他仍有效的原子标为已撤回。
export function forgetGroupSource(db, eventId, now) {
	const row = db.prepare("SELECT channel_id, msg_id FROM event_ledger WHERE id = ? AND channel_id LIKE 'group:%'").get(eventId);
	if (!row) return;
	const { channel_id: channel, msg_id: mid } = row;
	if (mid) {
		const turn = byMessage(db, channel, mid);
		const answer = turn?.answer === eventId;
		const replies = new Set(answer ? [] : turn?.receipts);
		for (const receipt of answer ? turn.receipts : [mid]) {
			for (const reply of retireQuote(db, channel, receipt, now)) replies.add(reply);
		}
		if (answer) setKv(db, slot(turn.owner, channel.slice(6)) + turn.id, { ...turn, answer: '', receipts: [] }, now);
		for (const reply of replies) withdrawGroupMessage(db, channel, reply, now);
	}
	rotateGroupHistory(db, channel, now);
}

// 先按发言人登记未答。只有受答人且实际取得发送回执才补上答句。
export function beginGroupTurns(db, groupId, messages, now) {
	const channel = `group:${groupId}`;
	return withTransaction(db, () => {
		const turns = new Map();
		for (const [owner, lines] of Map.groupBy(messages, m => `user:${m._person.canonical_id}`)) {
			const last = lines.at(-1), key = slot(owner, groupId);
			const events = lines.map(m => m._eventId), questions = lines.map(m => m.messageId).filter(Boolean).map(String);
			if (events.some(id => !id) || questions.some(mid => getKv(db, lookup(channel, mid)))) continue;
			const turn = { id: events[0], channel, owner, events, questions, quoted: last.replyId || '',
				thread: last._threadId || events[0], answer: '', receipts: [], at: now, closed: isConversationClose(last.text) };
			if (!liveEvents(db, turn, now).length) continue;
			const recent = getKv(db, key + 'recent', []);
			if (turn.closed) {
				for (const id of recent) {
					const prior = getKv(db, key + id);
					if (prior && !prior.closed) setKv(db, key + id, { ...prior, closed: true }, now);
				}
			}
			setKv(db, key + turn.id, turn, now);
			setKv(db, key + 'recent', [turn.id, ...recent].slice(0, 24), now);
			for (const mid of questions) setKv(db, lookup(channel, mid), turn.id, now);
			turns.set(owner, turn.id);
		}
		return turns;
	});
}

export function confirmGroupTurn(db, groupId, owner, id, answer, sent, now, parents = []) {
	const receipts = [...(sent || [])].filter(Boolean).map(String);
	if (!id || !answer || !receipts.length) return;
	withTransaction(db, () => {
		const key = slot(owner, groupId) + id, turn = getKv(db, key);
		if (!turn || turn.answer || turn.revoked || receipts.some(mid => getKv(db, lookup(turn.channel, mid)))) return;
		const updated = { ...turn, answer, receipts };
		if (!liveEvents(db, updated, now).length) return;
		setKv(db, key, updated, now);
		for (const mid of receipts) setKv(db, lookup(turn.channel, mid), id, now);
		for (const parent of new Set([turn.quoted, ...parents].filter(Boolean))) {
			const replies = `${lookup(turn.channel, parent)}:replies`;
			setKv(db, replies, [...getKv(db, replies, []), receipts[0]], now);
		}
	});
}

// 沿引用和实际选中的续接关系传播至派生答句，不删除后来群友自己的问题。
export function withdrawGroupMessage(db, channel, msgId, now) {
	return withTransaction(db, () => {
		const affected = new Set(), pending = new Set([String(msgId)]);
		for (const mid of pending) {
			if (affected.has(mid)) continue;
			for (const removed of withdrawOne(db, channel, mid, now)) {
				affected.add(removed);
				for (const next of retireQuote(db, channel, removed, now)) pending.add(next);
			}
		}
		rotateGroupHistory(db, channel, now);
		return affected;
	});
}

function withdrawOne(db, channel, recalled, now) {
	const turn = byMessage(db, channel, recalled);
	const question = turn?.questions?.includes(recalled);
	const affected = new Set([recalled, ...(turn?.receipts || [])]);
	const events = db.prepare(`SELECT id, channel_id, owner_id, content, created_at FROM event_ledger
		WHERE channel_id = ? AND (msg_id = ? OR id = ?)`).all(channel, recalled, turn?.answer || '');
	for (const row of events) {
		// 不改写原日志；撤回标记也挡住检索与在途复盘。
		setKv(db, `group:withdrawn:${row.id}`, true, now);
		invalidateRollups(db, { groupEvent: row, now });
		invalidateDerivedSources(db, { eventId: row.id, now });
		const atomIds = db.prepare(`SELECT id FROM memory_atoms WHERE source_event_id = ? AND scope = 'group' AND group_id = ?`)
			.all(row.id, channel.slice(6)).map(a => a.id);
		if (atomIds.length) revokeCognitionForAtomIds(db, atomIds, { now });
		const { checkpoint } = loadSessionCheckpoint(db, channel, { ownerId: row.owner_id, now });
		if (checkpoint && (checkpoint.updated_at === turn?.at || checkpoint.last_user_text?.includes(row.content.slice(0, 64)))) {
			saveSessionCheckpoint(db, { channelId: channel, ownerId: row.owner_id, allowMemory: false, now });
		}
	}
	if (turn?.id) setKv(db, slot(turn.owner, channel.slice(6)) + turn.id,
		question ? { ...turn, revoked: true } : { ...turn, answer: '', receipts: [] }, now);
	return affected;
}

// 公共口头语不是话题证据。此选择器不参与是否发言的判断。
const change = /换(?:个|一下)?(?:话题|一件事)|说点别的|不聊这个|先不说这个|另(?:外|一件事)[，,：:]/u;
const resume = /刚(?:刚|才)|接着|继续|说到哪|上次|之前|那(?:个|件事|张票|事)|后来呢|然后呢|还记得/u;
function topicTerms(text) {
	const pieces = text.toLowerCase().replace(/你觉得呢?|你怎么看|怎么办|怎么样|然后呢|刚才|那个|这个|上次|之前|继续|刚刚|还记得|我觉得|怎么说/gu, ' ');
	return new Set(pieces.match(/(?:[a-z0-9]{3,}|[\p{Script=Han}]{2,})/gu)?.flatMap(chunk =>
		/^[a-z0-9]/u.test(chunk) ? [chunk] : Array.from({ length: chunk.length - 1 }, (_, i) => chunk.slice(i, i + 2))) || []);
}

export function selectGroupContext(db, { groupId, ownerId, text, replyId, currentEventIds = [], now }) {
	const channel = `group:${groupId}`, key = slot(ownerId, groupId), none = { ids: [] };
	const current = new Set(currentEventIds);
	if (!groupId || !ownerId || declinesMemory(text)) return none;
	const pick = ({ turn, rows }) => ({ ids: rows.map(r => r.id).slice(-6), thread: turn.thread,
		parents: turn.receipts.length ? [turn.receipts[0]] : turn.questions });
	if (replyId) {
		const turn = byMessage(db, channel, replyId), rows = liveEvents(db, turn, now);
		return rows.length && rows.every(r => !current.has(r.id)) ? pick({ turn, rows }) : none;
	}
	if (change.test(text) || isConversationClose(text)) return { ...none, stop: true };
	const explicit = resume.test(text), terms = topicTerms(text);
	if (!explicit && !terms.size) return none;
	const candidates = new Map();
	for (const id of getKv(db, key + 'recent', [])) {
		const turn = getKv(db, key + id);
		if (turn?.channel !== channel || turn.owner !== ownerId || turn.events.some(e => current.has(e))) continue;
		const age = now - turn.at;
		if (age < 0 || age > 7 * 86_400_000 || (turn.closed && !explicit)) continue;
		const rows = liveEvents(db, turn, now);
		if (!rows.length || isConversationClose(rows.filter(r => r.role === 'user').at(-1)?.content)) continue;
		const prior = topicTerms(rows.map(r => r.content).join(' '));
		const score = [...terms].filter(t => prior.has(t)).length;
		if (!score && (!explicit || age > 30 * 60_000)) continue;
		if (!candidates.has(turn.thread) || candidates.get(turn.thread).score < score) candidates.set(turn.thread, { turn, rows, score });
	}
	const [first, second] = [...candidates.values()].sort((a, b) => b.score - a.score);
	if (!first) return none;
	if (second && first.score === second.score) return { ...none, clarify: true };
	return pick(first);
}
