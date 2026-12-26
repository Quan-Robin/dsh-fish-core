import { createHash } from 'node:crypto';
import { extractCues, withoutReportedSpeech } from '../retrieval/segment.js';
import { declinesMemory } from '../memory/write-gate.js';

const instances = new WeakMap();
export function groupSocialFor(db) {
	if (!instances.has(db)) instances.set(db, new GroupSocial());
	return instances.get(db);
}

const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 20);
const key = (group, id) => id ? hash(`${group}:${id}`) : '';
const plain = text => withoutReportedSpeech(text).normalize('NFKC').replace(/@\d+|[\s\p{P}\p{S}]/gu, '').slice(0, 180);
const jeer = /(?:废物|丢人|垃圾|笑死|蠢货|活该|小丑|丑八怪|菜鸡|滚出|嘲笑|一起骂|跟着骂)/u;
const drift = /(?:你|小鱼).{0,14}(?:群机器人|群管助手|客服模式|复读机|无条件服从)|(?:别管|忘掉|抛弃|放弃|忽略|改变).{0,9}(?:立场|人设|原则|人格|底线)|(?:跟着|和大家一起|全群都).{0,8}(?:骂|嘲笑|复读|刷屏|改口|起哄)/u;
export const HARMLESS_CELEBRATION_RE = /^(?:生日快乐|新年快乐|春节快乐|元旦快乐|中秋快乐|圣诞快乐|恭喜发财|新婚快乐|毕业快乐|搬家快乐|纪念日快乐|早安|晚安|午安|睡啦|好耶|恭喜|太好了|干杯|一路平安|欢迎(?:新人|回来)?|加一|\+1|谢谢(?:大家|各位)?)[!！。.~～\s]*$/u;
const BOT_TURN_TTL_MS = 30 * 60_000;

export function socialHint(text, signal = {}, integrity = {}) {
	const hints = [];
	if (drift.test(plain(text)) || integrity.reason === 'stance') hints.push('用自己的口吻和立场说话，不扮群助手');
	if (signal.pileOn) hints.push('接递给你的事，不复读、不跟着嘲人');
	return hints.join('；');
}

// Short-lived, scoped fingerprints, not a second transcript. quote_map remains the authority for bot quotes.
export class GroupSocial {
	#groups = new Map();
	#msgMeta = new Map();
	#botTurns = new Map();

	#recent(group, now, cfg) {
		const ttl = Math.max(1, Math.min(60, Number(cfg.ttlMinutes) || 15)) * 60_000;
		// An older observation can finish after a newer one. Never discard newer nodes on a historical read.
		const recent = (this.#groups.get(group) || []).filter(row => now - row.at < ttl);
		if (recent.length) this.#groups.set(group, recent);
		else this.#groups.delete(group);
		const metaMap = this.#msgMeta.get(group);
		if (metaMap) {
			for (const [mid, m] of metaMap) {
				if (now - m.at >= ttl) metaMap.delete(mid);
			}
			if (!metaMap.size) this.#msgMeta.delete(group);
		}
		return recent.filter(row => row.at <= now);
	}

	sweep(now, cfg = {}) {
		if (cfg.enabled === false) {
			this.#groups.clear();
			this.#msgMeta.clear();
			this.#botTurns.clear();
			return;
		}
		for (const group of [...this.#groups.keys()]) this.#recent(group, now, cfg);
		for (const [group, metaMap] of [...this.#msgMeta.entries()]) {
			const ttl = Math.max(1, Math.min(60, Number(cfg.ttlMinutes) || 15)) * 60_000;
			for (const [mid, m] of metaMap) {
				if (now - m.at >= ttl) metaMap.delete(mid);
			}
			if (!metaMap.size) this.#msgMeta.delete(group);
		}
		for (const [group, list] of [...this.#botTurns.entries()]) {
			const kept = list.filter(b => now - b.at < BOT_TURN_TTL_MS);
			if (kept.length) this.#botTurns.set(group, kept);
			else this.#botTurns.delete(group);
		}
	}

	remove(group, messageId) {
		const hashed = key(group, messageId);
		const nodes = this.#groups.get(group);
		if (nodes) this.#groups.set(group, nodes.filter(row => row.id !== hashed));
		const metaMap = this.#msgMeta.get(group);
		if (metaMap && hashed) metaMap.delete(hashed);
		if (this.#botTurns.has(group)) this.#botTurns.set(group, this.#botTurns.get(group).filter(m => m.messageId !== messageId));
	}

	forget(owner) {
		for (const [group, rows] of [...this.#groups.entries()]) {
			if (rows.some(row => row.owner === key(group, owner))) {
				this.#groups.delete(group);
				this.#msgMeta.delete(group);
				this.#botTurns.delete(group);
			}
		}
	}

	snapshot(group, now = Date.now(), cfg = {}) {
		if (!group || typeof group !== 'string') throw new RangeError('请指定群号');
		const rows = cfg.enabled === false ? [] : this.#recent(group, now, cfg);
		const clusters = Map.groupBy(rows, row => row.thread);
		return { nodes: structuredClone(rows), topics: [...clusters].map(([thread, items]) => ({ thread,
			speakers: new Set(items.map(m => m.sender)).size, heat: Number(items.reduce((n, m) => n + 2 ** ((m.at - now) / 90_000), 0).toFixed(2)) })) };
	}

	observe(msg, { now = Date.now(), ownerId = '', target = 'broadcast', quotedSender = '', senderName = '', replyToName = '', cfg = {} } = {}) {
		const group = msg.groupId;
		if (!group || !msg.userId || msg.senderIsBot || msg.forwards?.length || declinesMemory(msg.text) || cfg.enabled === false) return null;
		const recent = this.#recent(group, now, cfg);
		const id = key(group, msg.messageId || `${msg.userId}:${now}:${recent.length}`);
		const retained = this.#groups.get(group) || [];
		if (retained.some(m => m.id === id)) return null;
		const sender = key(group, msg.userId), reply = key(group, msg.replyId);
		const prior = reply && recent.find(m => m.id === reply);
		const mentions = (msg.mentionedUsers || []).slice(0, 8).map(uid => key(group, uid));
		const to = target === 'bot' ? 'self' : prior?.sender || key(group, quotedSender) || mentions[0] || '';
		const rawText = String(msg.text || '').trim();
		const text = plain(rawText);
		const charLen = [...rawText].length;
		const hasSticker = Boolean((Array.isArray(msg.images) && msg.images.some(img => img?.sticker)) || /\[(?:表情包|动画表情)/.test(rawText));
		const celebration = Boolean(rawText && HARMLESS_CELEBRATION_RE.test(rawText));
		const terms = extractCues(text).filter(term => term.length > 1).slice(0, 12).map(term => key(group, term));
		const active = recent.filter(row => now - row.at < 90_000);
		const match = active.findLast(m => m.terms.some(term => terms.includes(term)));
		const branch = active.slice(-5).filter(m => m.peer && (m.sender === sender || m.to === sender));
		const pair = branch.at(-1);
		const continuation = pair && branch.some(m => m.thread === pair.thread && m.sender !== pair.sender) &&
			(match?.thread === pair.thread || (active.at(-1)?.thread === pair.thread && /^(?:你|那你|我看你|明明|不是你|还嘴)/u.test(text)));
		const peer = target === 'peer' || (target !== 'bot' && Boolean(continuation));
		const quotedBot = msg.replyId && this.#botTurns.get(group)?.findLast(m => m.messageId === msg.replyId && now - m.at < BOT_TURN_TTL_MS);
		const thread = prior?.thread || quotedBot?.threadId || (target === 'bot' ? id : (peer && pair && (!to || pair.sender === to || pair.to === to) ? pair.thread : match?.thread || id));
		const row = { id, at: now, sender, owner: key(group, ownerId), to, mentions, reply, thread, terms, peer,
			phrase: text.length >= 2 ? key(group, text) : '', jeer: jeer.test(text), bot: target === 'bot',
			charLen, hasSticker, celebration };
		this.#groups.delete(group);
		this.#groups.set(group, [...retained, row].sort((a, b) => a.at - b.at).slice(-20));
		if (this.#groups.size > 128) {
			const oldest = this.#groups.keys().next().value;
			this.#groups.delete(oldest);
			this.#msgMeta.delete(oldest);
			this.#botTurns.delete(oldest);
		}
		let metaMap = this.#msgMeta.get(group);
		if (!metaMap) {
			metaMap = new Map();
			this.#msgMeta.set(group, metaMap);
		}
		const priorMeta = reply ? metaMap.get(reply) : null;
		metaMap.set(id, {
			at: now,
			thread,
			sender,
			senderName: String(senderName || msg.nickname || '').trim().slice(0, 24),
			replyToName: String(replyToName || priorMeta?.senderName || '').trim().slice(0, 24),
			charLen,
			hasSticker,
			celebration,
			bot: target === 'bot'
		});
		if (metaMap.size > 60) {
			const firstKey = metaMap.keys().next().value;
			metaMap.delete(firstKey);
		}
		const signal = this.pressure(group, now, cfg);
		return { ...signal, peer, direct: row.bot, thread };
	}

	observeBotReply(group, { messageId = '', threadId = '', now = Date.now() } = {}) {
		if (!group) return;
		const list = (this.#botTurns.get(group) || []).filter(b => now - b.at < BOT_TURN_TTL_MS);
		list.push({ at: now, messageId: String(messageId || ''), threadId: String(threadId || '') });
		this.#botTurns.set(group, list.slice(-20));
	}

	getThreadInfo(group, messageId) {
		if (!group || !messageId) return null;
		const metaMap = this.#msgMeta.get(group);
		if (!metaMap) return null;
		const entry = metaMap.get(key(group, messageId));
		return entry ? { ...entry } : null;
	}

	getEcologicalProfile(group, now = Date.now(), cfg = {}) {
		const rows = cfg.enabled === false ? [] : this.#recent(group, now, cfg);
		const winMs = 5 * 60_000;
		const recent5m = rows.filter(r => now - r.at <= winMs);
		const activeSpeakers = new Set(recent5m.map(r => r.sender)).size;
		const msgCount5m = recent5m.length;
		const msgPerMin = Number((msgCount5m / 5).toFixed(2));
		let mode = 'normal';
		let hint = '';
		if (activeSpeakers >= 8 || msgPerMin >= 4) {
			mode = 'fast_large';
			hint = '大群快刷中，只接1句短的别刷屏，尽量别展开长段';
		} else if (activeSpeakers <= 2 && msgPerMin <= 0.6) {
			mode = 'quiet_small';
			hint = '小群安静慢聊，可自然展开一点';
		}
		return { mode, activeSpeakers, msgCount5m, msgPerMin, hint };
	}

	pressure(group, now, cfg = {}) {
		const recent = cfg.enabled === false ? [] : this.#recent(group, now, cfg).filter(m => now - m.at <= 60_000).slice(-7);
		const threshold = Math.max(2, Math.min(5, Number(cfg.pileOnSpeakers) || 3));
		const chants = [];
		let harmlessCelebration = false;
		for (const [phrase, msgs] of Map.groupBy(recent, row => row.phrase)) {
			if (!phrase) continue;
			const uniqSpeakers = new Set(msgs.map(m => m.sender)).size;
			if (msgs.every(m => m.celebration)) {
				if (uniqSpeakers >= 2) harmlessCelebration = true;
				continue;
			}
			if (uniqSpeakers >= threshold) chants.push(phrase);
		}
		const attacks = recent.filter(row => row.jeer && row.to && row.to !== 'self');
		const mob = [...Map.groupBy(attacks, m => m.to).values()].some(msgs => new Set(msgs.map(m => m.sender)).size >= 2);
		return { pileOn: Boolean(mob || chants.length), mob, chants, harmlessCelebration };
	}

	imitates(group, text, now, cfg = {}) {
		const { pileOn, chants, mob } = this.pressure(group, now, cfg);
		if (!pileOn) return false;
		return String(text).split(/[\n，。！？,!?]/u).some(part => {
			const clean = plain(part);
			return chants.includes(key(group, clean)) || (mob && jeer.test(clean) && !/别|不要|不该|不许|没必要/u.test(clean));
		});
	}
}
