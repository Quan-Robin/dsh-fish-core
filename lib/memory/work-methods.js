// 仅在具名作品里回用本人明确验证过的纸上做法。KV 只保留事件引用，不保存原句、作品名或好感分。
import { createHash } from 'node:crypto';
import { getKv, setKv } from './db.js';
import { workEditionId } from './work-edition.js';
import { isLiveEvent } from './store.js';
import { mayProjectEvent } from './projection.js';
import { declinesMemory } from './write-gate.js';
import { withoutReportedSpeech } from '../retrieval/segment.js';

const key = owner => `companion:${JSON.stringify(owner)}:methods`;
const delivered = new WeakMap();
const permissions = new WeakMap();

// QQ 先写入用户消息，桌面后写；都在实际入账时读取当前开关，不沿用生成之初的许可。
export function bindMethodPolicy(db, getConfig) {
	permissions.set(db, getConfig);
}

function enabled(db, channelId) {
	const read = permissions.get(db);
	if (!read) return false;
	const cfg = read()?.learning;
	return cfg?.enabled !== false && (channelId.startsWith('dsh:') ||
		(channelId.startsWith('private:') && cfg?.learnInPrivate === true));
}
const fingerprint = text => createHash('sha256').update(text.trim()).digest('hex');
const partition = (ownerId, channelId) => JSON.stringify([ownerId, channelId]);
const receiptWindow = 10_000;
const lifetime = 90 * 86_400_000;
const ways = ['折角', '贴标签', '夹纸签', '按主题排', '按时间排', '按声音分组', '按轮廓分组'];
const feedback = /确实有用|真的有用|很管用|帮上忙了|试了有效/u;
const retract = /(?:撤回|收回|忘掉|别(?:再)?推荐|别再用|不用了|没用|没效果|不管用|不再有用|并不有用)/u;
const question = /怎么|如何|有什么办法|想个办法|给个建议|还记得.*办法/u;
const marking = /标页|页码|书签|记页|折角|贴标签|夹纸签/u;
function methodDomain(text) {
	const body = text.replace(/《[^》]*》/gu, '');
	if (!question.test(body) || /(?:报价|定价|价格|多少钱|别.{0,4}(?:出主意|建议|推荐)|只想|就想|先听|不想|不用|别再|撤回)/u.test(body)) return '';
	if (marking.test(body)) return 'page';
	return /排|分组|分法/u.test(body) ? 'order' : '';
}

export function clearPendingMethods(db, ownerId) {
	const pending = delivered.get(db);
	if (!pending) return;
	for (const [id, item] of pending) if (item.ownerId === ownerId) pending.delete(id);
}

function work(text, withdrawal = false) {
	const names = [...text.matchAll(/《([^《》\n]{2,32})》/gu)];
	if (names.length !== 1 || declinesMemory(text) || text !== withoutReportedSpeech(text) || (!withdrawal && /别(?:再)?推荐/u.test(text)) ||
		/重名|同名|朋友说|同事说|别人说|朋友提起|[他她]觉得|别主动提|只准理解|别再问/u.test(text)) return '';
	return names[0][1];
}

function method(text) {
	const body = text.replace(/《[^》]*》/gu, '');
	const choices = ways.filter(way => body.includes(way));
	return choices.length === 1 ? choices[0] : '';
}

// 两个宿主都是先确认送达再记录助手事件。只在这段极短间隙持有候选；不能拿日志里的任意助手话冒充已送达。
export function awaitMethodReceipt(db, { ownerId, channelId, text, reply, now, askedAt = now }) {
	const id = partition(ownerId, channelId);
	let pending = delivered.get(db);
	pending?.delete(id);
	if (!enabled(db, channelId)) return;
	const topic = work(text);
	const way = method(reply);
	if (!topic || !way || methodDomain(text) !== (marking.test(way) ? 'page' : 'order') || !/试试|不妨|可以|建议|要不/u.test(reply) ||
		/别|不要|不用|不建议|不必|不能|不妨别/u.test(reply) || (reply.includes('《') && work(reply) !== topic)) return;
	if (!pending) delivered.set(db, pending = new Map());
	for (const [k, item] of pending) if (now - item.now > receiptWindow) pending.delete(k);
	if (pending.size >= 32) pending.delete(pending.keys().next().value);
	const editionId = workEditionId(db, ownerId, topic, text, askedAt);
	if (editionId === null) return;
	pending.set(id, { ownerId, editionId, ask: fingerprint(text), offer: fingerprint(reply), now });
}

function evidence(db, ref, ownerId, channelId, now) {
	const read = db.prepare('SELECT * FROM event_ledger WHERE id = ? AND owner_id = ? AND channel_id = ?');
	const [ask, offer, accepted] = [ref.ask, ref.offer, ref.accepted].map(id => id && read.get(id, ownerId, channelId));
	if (!ask || !offer || (ref.accepted && !accepted) || ask.role !== 'user' || offer.role !== 'assistant' ||
		ask.session_id !== offer.session_id || ask.created_at > offer.created_at || offer.created_at < now - lifetime ||
		(accepted && (accepted.role !== 'user' || accepted.created_at <= offer.created_at))) return null;
	for (const e of [ask, offer, accepted].filter(Boolean)) {
		if (e.created_at > now || !isLiveEvent(db, e, now) || !mayProjectEvent(db, e.id, { now })) return null;
	}
	const topic = work(ask.content), way = method(offer.content);
	const domain = methodDomain(ask.content);
	if (!domain || domain !== (marking.test(way) ? 'page' : 'order')) return null;
	if (!topic || !way || (accepted && (work(accepted.content) !== topic || method(accepted.content) !== way ||
		!feedback.test(accepted.content) || retract.test(accepted.content)))) return null;
	const edition = ref.editionId ?? workEditionId(db, ownerId, topic, ask.content, ask.created_at);
	if (edition === null) return null;
	return { topic, way, domain, edition };
}

// 用户的确认在用户事件入账时就成立，并不依赖鱼有没有再回一句。拒记、转述、对象含混时不猜。
export function bindMethodEvent(db, { ownerId, channelId, role, content, id, now }) {
	if (!/^(?:dsh|private):.+/u.test(channelId) || !content) return;
	if (role === 'assistant') {
		const slot = partition(ownerId, channelId);
		const pending = delivered.get(db)?.get(slot);
		if (!pending) return;
		delivered.get(db).delete(slot);
		if (!enabled(db, channelId) || pending.offer !== fingerprint(content) || now < pending.now || now - pending.now > receiptWindow) return;
		const ask = db.prepare(`SELECT id, content, created_at FROM event_ledger WHERE owner_id = ? AND channel_id = ?
			AND role = 'user' AND created_at BETWEEN ? AND ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
			.get(ownerId, channelId, now - 600_000, now);
		if (!ask || fingerprint(ask.content) !== pending.ask) return;
		const editionId = workEditionId(db, ownerId, work(ask.content), ask.content, ask.created_at);
		if (editionId === null || pending.editionId !== editionId) return;
		const ref = { ask:ask.id, offer:id, editionId };
		if (!evidence(db, ref, ownerId, channelId, now)) return;
		setKv(db, key(ownerId), [ref, ...getKv(db, key(ownerId), [])].slice(0, 32), now);
		return;
	}
	if (role !== 'user' || (!feedback.test(content) && !retract.test(content))) return;
	const topic = work(content, retract.test(content)), way = method(content);
	if (!topic || !way || /[?？]|听说|未必|好像|不确定|不是|不觉得|没说|并非|不一定|没觉得/u.test(content)) return;
	// 停用后仍能撤回，不能在停用期间补认旧建议。
	if (!retract.test(content) && !enabled(db, channelId)) return;
	const edition = workEditionId(db, ownerId, topic, content, now);
	if (edition === null) return;
	const refs = getKv(db, key(ownerId), []);
	const matches = refs.filter(ref => {
		const item = evidence(db, ref, ownerId, channelId, now);
		return item?.topic === topic && item.way === way && item.edition === edition;
	});
	if (!matches.length) return;
	if (retract.test(content)) {
		setKv(db, key(ownerId), refs.filter(ref => !matches.includes(ref)), now);
	} else if (!matches[0].accepted) {
		matches[0].accepted = id;
		if (evidence(db, matches[0], ownerId, channelId, now)) setKv(db, key(ownerId), refs, now);
	}
}

export function verifiedMethodHint(db, { ownerId, channelId, text, now }) {
	const domain = methodDomain(text);
	if (!enabled(db, channelId) || !domain) return '';
	const topic = work(text);
	if (!topic) return '';
	const edition = workEditionId(db, ownerId, topic, text, now);
	if (edition === null) return '';
	const matches = new Set();
	for (const ref of getKv(db, key(ownerId), [])) {
		if (!ref.accepted) continue;
		const item = evidence(db, ref, ownerId, channelId, now);
		if (item?.topic === topic && item.edition === edition && item.domain === domain) matches.add(item.way);
	}
	const selected = method(text) || (matches.size === 1 && !ways.some(way => text.includes(way)) ? [...matches][0] : '');
	return matches.has(selected) ? `[同一作品的反馈] 对方曾明确说「${selected}」有用。仅供这次参考，不推断长期偏好。` : '';
}
