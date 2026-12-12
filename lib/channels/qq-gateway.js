/**
 * qq-gateway.js —— QQ 私聊网关：防抖合并 + 白名单 + 限流/熔断 + S5 回复 + 反AI味门控 + 气泡慢速发送。
 */
import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { buildGroupAtTextSegments, buildRecordSegment, buildTextSegments, formatForwardNodes, normalizeMessageEvent, parseCqString, segmentsToText } from './onebot.js';
import { classifySendError, syncGroupBlocklistFile } from './anti-ban.js';
import { parseAfengVerdictReports } from './fish-shield.js';
import { runSlopGate } from '../expression/slop-gate.js';
import { splitIntoBubbles } from '../expression/splitter.js';
import { computeFourStageDelayMs } from '../expression/typing.js';
import { injectControlledTypo } from '../expression/typo.js';
import { extractStickerTagDirective } from '../media/stickers.js';
import { decideResponseTiming } from '../respond/timing.js';
import { auditAndRepairConsistency, collectDayFactTriples } from '../life/audit.js';
import { recordShareFeedback } from '../life/draftbox.js';
import { appendRawTurn } from '../memory/raw-log.js';
import { downloadInboundMedia } from './media-fetch.js';
import { detectGroupAddressee } from './addressee.js';
import { resolveOrCreateQqPerson } from '../memory/db.js';
import { recordEvent } from '../memory/store.js';

export function sleepMs(ms) {
	if (!ms || ms <= 0) return Promise.resolve();
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		t.unref?.();
	});
}

export class QqGateway {
	constructor({
		db,
		channel,
		antiBan,
		outbox,
		pipeline,
		digester,
		consolidator,
		proactive = null,
		fishShield = null,
		groupLearner = null,
		interjectController = null,
		capabilities = null,
		voiceManager = null,
		stickerStore = null,
		lifeEngine = null,
		dataDir = '',
		isConservativeMode = null,
		getConfig,
		saveConfig = null,
		blocklistFilePath = '',
		generateReplyFn,
		regenerateFn = null,
		delayFn = sleepMs,
		random = Math.random,
		log = () => {},
		now = () => Date.now()
	}) {
		this.db = db;
		this.channel = channel;
		this.antiBan = antiBan;
		this.outbox = outbox;
		this.pipeline = pipeline;
		this.digester = digester;
		this.consolidator = consolidator;
		this.proactive = proactive;
		this.fishShield = fishShield;
		this.groupLearner = groupLearner;
		this.interjectController = interjectController;
		this.capabilities = capabilities;
		this.voiceManager = voiceManager;
		this.stickerStore = stickerStore;
		this.lifeEngine = lifeEngine;
		this.dataDir = dataDir;
		this.isConservativeMode = isConservativeMode;
		this.getConfig = getConfig;
		this.saveConfig = saveConfig;
		this.blocklistFilePath = blocklistFilePath;
		this.generateReplyFn = generateReplyFn;
		this.regenerateFn = regenerateFn;
		this.delayFn = delayFn;
		this.random = random;
		this.log = log;
		this.now = now;

		this.paused = false;
		this.buffers = new Map(); // channelId -> { timer, startedAt, messages: [], person, chatType, groupId }
		this.channelGenChains = new Map(); // channelId -> Promise (生成阶段同频道串行)
		this.channelSendChains = new Map(); // channelId -> Promise (发送与落库阶段同频道串行，不阻塞后续生成排队)
		this.lastTurnByChannel = new Map(); // channelId -> { userText, replyText, scene }
		this.lastSentStickerByChannel = new Map(); // channelId -> { stickerId, at }
		this.lastSharedDraftByChannel = new Map(); // channelId -> { draftId, at, rated }
		this.lastBotGroupReply = new Map(); // groupId -> { at, targetUserId }
		this.pokeCooldowns = new Map(); // userId -> lastHandledAtMs
		this.pendingRequests = new Map(); // flag -> normalized request event
		this.recentDetectorCmds = new Map(); // groupId -> Array<{ msgId, senderId, targetUin, isSelfTarget, at, consumed }>
		this._diag = {
			lastInboundAt: 0,
			lastOutboundAt: 0,
			lastError: '',
			recent: []
		};
		this._warnThrottle = new Map();
	}

	_noteDiag(kind, detail = '') {
		const ts = this.now();
		if (kind.startsWith('inbound')) this._diag.lastInboundAt = ts;
		if (kind.startsWith('outbound')) this._diag.lastOutboundAt = ts;
		if (detail && /error|failed|tripped|paused|dropped|skipped/i.test(kind)) {
			this._diag.lastError = String(detail).slice(0, 160);
		}
		this._diag.recent.unshift({ at: ts, kind: String(kind), detail: String(detail || '').slice(0, 160) });
		if (this._diag.recent.length > 20) this._diag.recent.length = 20;
	}

	_warnOncePerMin(key, msg) {
		const ts = this.now();
		const prev = this._warnThrottle.get(key) ?? 0;
		if (ts - prev >= 60_000) {
			this._warnThrottle.set(key, ts);
			this.log('warn', msg);
		}
	}

	diagnostics() {
		return {
			lastInboundAt: this._diag.lastInboundAt,
			lastOutboundAt: this._diag.lastOutboundAt,
			lastError: this._diag.lastError,
			recent: [...this._diag.recent],
			bufferedChannels: [...this.buffers.keys()]
		};
	}

	/** 断线重连后静默补拉离线漏收私聊记录，只补库进上下文不触发补发抢答。 */
	async syncMissedHistory(count = 12) {
		const qqCfg = this.getConfig?.()?.qq ?? {};
		if (qqCfg.enabled !== true || qqCfg.offlineSyncOnConnect === false) return { synced: 0 };
		if (typeof this.channel?.fetchFriendHistory !== 'function') return { synced: 0 };

		const targets = new Set();
		if (qqCfg.masterQqUin) targets.add(String(qqCfg.masterQqUin));
		for (const uin of Array.isArray(qqCfg.privateAllowList) ? qqCfg.privateAllowList : []) {
			if (uin) targets.add(String(uin));
		}

		let synced = 0;
		for (const uid of targets) {
			if (this.antiBan.isUserBlocked(uid)) continue;
			const rows = await this.channel.fetchFriendHistory(uid, count);
			const person = resolveOrCreateQqPerson(this.db, { qqUin: uid, masterQqUin: qqCfg.masterQqUin, now: this.now() });
			const ownerId = `user:${person.canonical_id}`;
			const channelId = `private:${uid}`;
			for (const r of rows) {
				const ev = normalizeMessageEvent({ post_type: 'message', message_type: 'private', sub_type: 'friend', ...r }, { selfId: this.channel?.selfId ?? '' });
				if (!ev || !ev.messageId || !ev.text) continue;
				const dup = this.db.prepare('SELECT 1 FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(channelId, ev.messageId);
				if (dup) continue;
				const isSelf = ev.userId === String(this.channel?.selfId ?? '');
				this.recordQuote({ channelId, msgId: ev.messageId, senderId: ev.userId, isSelf: isSelf ? 1 : 0, text: ev.text });
				recordEvent(this.db, {
					sessionId: channelId,
					channelId,
					ownerId,
					role: isSelf ? 'assistant' : 'user',
					content: ev.text,
					msgId: ev.messageId,
					now: ev.timeMs
				});
				synced += 1;
			}
		}
		return { synced };
	}

	/** 发送收藏动画表情（独立消息，不与文字混发）。 */
	async sendCustomFaceBubble(channelId, targetId, emojiId, { isMaster = false, replyTo = '' } = {}) {
		const rate = this.antiBan.checkOutboundAllowed({ targetId, bubbleCount: 1, isMaster });
		if (!rate.allow) return { sent: false, blockedReason: rate.reason };
		const msgId = await this.channel.sendCustomFace(targetId, emojiId, replyTo || undefined);
		this.antiBan.recordOutboundSent({ targetId, bubbleCount: 1 });
		this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: '[动画表情]' });
		return { sent: true, msgId };
	}

	/** 发送本地鲸鱼娘表情包（image sub_type=1，独立气泡发送）。 */
	async sendStickerBubble(channelId, targetId, sticker, { chatType = 'private', isMaster = false, replyTo = '' } = {}) {
		if (!this.stickerStore || !sticker?.id) return { sent: false, blockedReason: 'no_sticker_store' };
		const img = this.stickerStore.readImage(sticker.id);
		if (!img.ok || !img.base64) return { sent: false, blockedReason: img.error || 'sticker_read_failed' };
		const rate = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: 1, isMaster });
		if (!rate.allow) return { sent: false, blockedReason: rate.reason };
		const data = { file: `base64://${img.base64}`, sub_type: 1, summary: `[${sticker.title || sticker.id}]` };
		const segs = replyTo ? [{ type: 'reply', data: { id: String(replyTo) } }, { type: 'image', data }] : [{ type: 'image', data }];
		const msgId = await this.channel.send(channelId, segs);
		this.antiBan.recordOutboundSent({ targetId, bubbleCount: 1 });
		this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: `[表情包:${sticker.title || sticker.id}]` });
		return { sent: true, msgId, stickerId: sticker.id };
	}

	stop() {
		for (const [, buf] of this.buffers) {
			if (buf.timer) clearTimeout(buf.timer);
		}
		this.buffers.clear();
		this.outbox?.stop?.();
	}

	recordQuote({ channelId, msgId, senderId = '', isSelf = 0, text = '' }) {
		if (!channelId || !msgId) return;
		this.db.prepare(`
			INSERT OR REPLACE INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(String(channelId), String(msgId), String(senderId), isSelf ? 1 : 0, String(text).slice(0, 1200), this.now());
	}

	async expandForwards(forwards, { maxForwards = 2, maxDepth = 2, depth = 0 } = {}) {
		if (!Array.isArray(forwards) || forwards.length === 0) {
			return { expandedText: '', images: [], totalNodes: 0 };
		}
		const selfId = String(this.channel?.selfId ?? '');
		const blocks = [];
		const images = [];
		let totalNodes = 0;

		for (const fw of forwards.slice(0, maxForwards)) {
			if (!fw) continue;
			let rawData = Array.isArray(fw.content) ? fw.content : null;
			if (!rawData && fw.id && typeof this.channel?.getForwardMessage === 'function') {
				try {
					rawData = await this.channel.getForwardMessage(fw.id);
				} catch {
					rawData = null;
				}
			}
			if (!rawData) continue;
			const formatted = formatForwardNodes(rawData, { selfId, depth });
			if (!formatted.text) continue;
			let blockText = formatted.text;
			totalNodes += formatted.totalCount;
			for (const img of formatted.images) {
				if (images.length < 3) images.push(img);
			}
			if (formatted.nestedForwardIds.length > 0 && depth + 1 < maxDepth && typeof this.channel?.getForwardMessage === 'function') {
				const nested = await this.expandForwards(
					formatted.nestedForwardIds.slice(0, 1).map((id) => ({ id, content: null })),
					{ maxForwards: 1, maxDepth, depth: depth + 1 }
				);
				if (nested.expandedText) {
					blockText = `${blockText}\n${'  '.repeat(depth + 1)}[嵌套转发]\n${nested.expandedText}`;
					totalNodes += nested.totalNodes;
				}
			}
			blocks.push(blockText);
		}
		return {
			expandedText: blocks.join('\n---\n'),
			images,
			totalNodes
		};
	}

	async resolveQuoteText(channelId, replyId) {
		if (!replyId) return '';
		const local = this.db.prepare('SELECT sender_id, is_self, text FROM quote_map WHERE channel_id = ? AND msg_id = ?')
			.get(String(channelId), String(replyId));
		if (local) {
			return `${local.is_self ? '我刚才说' : '对方说'}: ${local.text}`;
		}
		const remote = await this.channel?.getMessage?.(replyId);
		if (remote?.raw_message || remote?.message) {
			const segs = Array.isArray(remote.message) ? remote.message : parseCqString(remote.raw_message ?? '');
			const parsed = segmentsToText(segs, { selfId: String(this.channel?.selfId ?? '') });
			let quoteBody = parsed.text || (typeof remote.raw_message === 'string' ? remote.raw_message : '');
			if (parsed.forwards.length > 0) {
				const fwRes = await this.expandForwards(parsed.forwards, { maxForwards: 1 });
				if (fwRes.expandedText) {
					quoteBody = quoteBody.replace(/【合并转发】/, `【合并转发记录】\n${fwRes.expandedText}`);
				}
			}
			if (quoteBody) return `引用消息: ${quoteBody.slice(0, 900)}`;
		}
		return '';
	}

	resolveTargetUserId(msg, argText = '') {
		const m = /\b(\d{5,13})\b/.exec(String(argText ?? ''));
		if (m) return m[1];
		if (Array.isArray(msg.mentionedUsers) && msg.mentionedUsers.length > 0) return msg.mentionedUsers[0];
		if (msg.replyId) {
			const qRow = this.db.prepare('SELECT sender_id, is_self FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(msg.channelId, msg.replyId);
			if (qRow?.sender_id && qRow.is_self !== 1) return String(qRow.sender_id);
		}
		return '';
	}

	_recordDetectorCommandIfMatched(msg, ingestTs) {
		if (!msg || msg.chatType !== 'group' || !msg.groupId) return;
		const rawText = String(msg.text ?? '');
		if (!/(?:人机分|人机检测|AI味检测|测人机)/i.test(rawText)) return;
		if (rawText.includes('采样消息量') && rawText.includes('最终鉴定为')) return;
		const selfId = String(this.channel?.selfId ?? '').trim();
		const senderId = String(msg.userId ?? '').trim();
		const mentionedList = Array.isArray(msg.mentionedUsers) ? msg.mentionedUsers : [];
		const nonAssistantAts = mentionedList
			.map((u) => String(u ?? '').trim())
			.filter((u) => /^\d{5,13}$/.test(u) && !this.fishShield?.isAfengAssistant?.({ userId: u, groupId: msg.groupId }));

		let targetUin = '';
		let isSelfTarget = false;
		if (nonAssistantAts.length > 0) {
			targetUin = nonAssistantAts[nonAssistantAts.length - 1];
			isSelfTarget = Boolean(selfId && targetUin === selfId);
		} else if (msg.mentioned === true && selfId) {
			targetUin = selfId;
			isSelfTarget = true;
		} else {
			targetUin = senderId;
			isSelfTarget = Boolean(selfId && targetUin === selfId);
		}

		const list = (this.recentDetectorCmds.get(msg.groupId) ?? [])
			.filter((c) => ingestTs - c.at <= 10 * 60_000)
			.slice(-29);
		list.push({
			msgId: String(msg.messageId || ''),
			senderId,
			targetUin,
			isSelfTarget,
			at: ingestTs,
			consumed: false
		});
		this.recentDetectorCmds.set(msg.groupId, list);
	}

	/** 处理控制指令（仅主人可执行开关/屏蔽/恢复风控）。 */
	async handleCommand(msg, check) {
		const cmd = String(msg.text ?? '').replace(/^(?:@\S+\s*)+/, '').trim();
		if (!cmd.startsWith('/鱼') && cmd !== '/夸') return false;
		if (!check.isMaster) return false;

		if (cmd === '/夸') {
			const last = this.lastTurnByChannel.get(msg.channelId);
			if (last && this.consolidator) {
				this.consolidator.savePraisedExemplar({
					sceneTag: last.scene || 'casual_chat',
					userCue: last.userText,
					replyText: last.replyText,
					score: 1.5,
					source: 'praise'
				});
				await this.sendDirectText(msg.channelId, msg.targetId, '记下啦 刚才那种口吻我留作样本', { isMaster: check.isMaster });
			} else {
				await this.sendDirectText(msg.channelId, msg.targetId, '刚开聊还没有上一轮样本呢', { isMaster: check.isMaster });
			}
			return true;
		}

		if (!check.isMaster) return false;

		if (cmd === '/鱼 暂停') {
			this.paused = true;
			await this.sendDirectText(msg.channelId, msg.targetId, '好，QQ 私聊回复先暂停了，随时发 `/鱼 继续` 叫我', { isMaster: true });
			return true;
		}
		if (cmd === '/鱼 继续') {
			this.paused = false;
			await this.sendDirectText(msg.channelId, msg.targetId, '好，我回来继续看着 QQ 啦', { isMaster: true });
			return true;
		}
		if (cmd === '/鱼 恢复风控') {
			this.antiBan.resetCircuitBreaker();
			await this.sendDirectText(msg.channelId, msg.targetId, '风控熔断已解除，先慢速恢复发送', { isMaster: true });
			return true;
		}
		if (cmd === '/鱼 状态') {
			const ab = this.antiBan.status();
			const blocked = this.getConfig?.()?.qq?.groupBlockList ?? [];
			await this.sendDirectText(
				msg.channelId,
				msg.targetId,
				`QQ=${this.channel?.connected ? '已连' : '断开'} | 暂停=${this.paused} | 风控熔断=${ab.tripped} | 屏蔽群=${blocked.length}个 | 近1h发送=${ab.globalLastHourCount}`,
				{ isMaster: true, chatType: msg.chatType }
			);
			return true;
		}
		if (cmd.startsWith('/鱼 屏蔽群 ')) {
			const gid = cmd.slice('/鱼 屏蔽群 '.length).trim();
			if (/^\d{5,13}$/.test(gid) && this.saveConfig) {
				const cur = Array.isArray(this.getConfig?.()?.qq?.groupBlockList) ? this.getConfig().qq.groupBlockList.map(String) : [];
				const next = cur.includes(gid) ? cur : [...cur, gid];
				this.saveConfig({ qq: { groupBlockList: next } });
				if (this.blocklistFilePath) syncGroupBlocklistFile(this.blocklistFilePath, next);
				const buf = this.buffers.get(`group:${gid}`);
				if (buf?.timer) clearTimeout(buf.timer);
				this.buffers.delete(`group:${gid}`);
				await this.sendDirectText(msg.channelId, msg.targetId, `已把群 ${gid} 加入屏蔽名单（协议与插件双层拦截）`, { isMaster: true, chatType: msg.chatType });
				return true;
			}
		}
		if (cmd.startsWith('/鱼 解除屏蔽群 ')) {
			const gid = cmd.slice('/鱼 解除屏蔽群 '.length).trim();
			if (/^\d{5,13}$/.test(gid) && this.saveConfig) {
				const cur = Array.isArray(this.getConfig?.()?.qq?.groupBlockList) ? this.getConfig().qq.groupBlockList.map(String) : [];
				const next = cur.filter((x) => x !== gid);
				this.saveConfig({ qq: { groupBlockList: next } });
				if (this.blocklistFilePath) syncGroupBlocklistFile(this.blocklistFilePath, next);
				await this.sendDirectText(msg.channelId, msg.targetId, `已从屏蔽名单移除群 ${gid}`, { isMaster: true, chatType: msg.chatType });
				return true;
			}
		}
		if (cmd === '/鱼 屏蔽名单') {
			const cur = Array.isArray(this.getConfig?.()?.qq?.groupBlockList) ? this.getConfig().qq.groupBlockList : [];
			await this.sendDirectText(msg.channelId, msg.targetId, cur.length ? `当前群屏蔽名单：${cur.join(', ')}` : '当前群屏蔽名单为空', { isMaster: true, chatType: msg.chatType });
			return true;
		}
		if (this.fishShield && /^\/鱼\s+(?:屏蔽鱼|屏蔽其他鱼|屏蔽机器人|不学他)(?:\s|$)/.test(cmd)) {
			const arg = cmd.replace(/^\/鱼\s+(?:屏蔽鱼|屏蔽其他鱼|屏蔽机器人|不学他)\s*/, '').trim();
			const targetUid = this.resolveTargetUserId(msg, arg);
			if (!targetUid) {
				await this.sendDirectText(msg.channelId, msg.targetId, '请指定目标 QQ 号、@对方或引用对方消息后再发 `/鱼 屏蔽鱼`', { isMaster: true, chatType: msg.chatType });
				return true;
			}
			const cleanReason = arg.replace(targetUid, '').replace(/@\S+/g, '').trim() || '主人手动屏蔽其他鱼';
			const res = this.fishShield.shieldManual(targetUid, { groupId: msg.groupId || '', reason: cleanReason });
			if (res.ok) {
				this.groupLearner?.purgeUser?.(targetUid);
			}
			if (msg.channelId && this.buffers.has(msg.channelId)) {
				const buf = this.buffers.get(msg.channelId);
				buf.messages = buf.messages.filter((m) => String(m.userId) !== targetUid);
			}
			const replyMsg = res.ok
				? `已屏蔽其他鱼 ${targetUid}（停止向它学习且不在群里接它的话）`
				: `操作未完成：${res.error}`;
			await this.sendDirectText(msg.channelId, msg.targetId, replyMsg, { isMaster: true, chatType: msg.chatType });
			return true;
		}
		if (this.fishShield && /^\/鱼\s+(?:解除屏蔽鱼|放行鱼|认人)(?:\s|$)/.test(cmd)) {
			const isWhitelist = cmd.includes('认人') || cmd.includes('放行鱼');
			const arg = cmd.replace(/^\/鱼\s+(?:解除屏蔽鱼|放行鱼|认人)\s*/, '').trim();
			const targetUid = this.resolveTargetUserId(msg, arg);
			if (!targetUid) {
				await this.sendDirectText(msg.channelId, msg.targetId, '请指定目标 QQ 号、@对方或引用对方消息后再操作', { isMaster: true, chatType: msg.chatType });
				return true;
			}
			const res = isWhitelist
				? this.fishShield.whitelistHuman(targetUid)
				: this.fishShield.unshield(targetUid, { whitelist: false });
			const replyMsg = res.ok
				? (isWhitelist ? `已把 ${targetUid} 标记为真人白名单并放行学习` : `已解除对 ${targetUid} 的屏蔽`)
				: `操作未完成：${res.error}`;
			await this.sendDirectText(msg.channelId, msg.targetId, replyMsg, { isMaster: true, chatType: msg.chatType });
			return true;
		}
		if (this.fishShield && (cmd === '/鱼 屏蔽鱼名单' || cmd === '/鱼 鱼名单')) {
			const entries = this.fishShield.listEntries();
			const shielded = entries.filter((e) => e.status === 'shielded');
			const whitelisted = entries.filter((e) => e.status === 'whitelisted');
			const sText = shielded.length
				? shielded.slice(0, 12).map((e) => `${e.user_id}[${e.source === 'manual' ? '手动' : '自动'}·${e.reason}]`).join('、')
				: '暂无';
			const wText = whitelisted.length ? whitelisted.slice(0, 8).map((e) => e.user_id).join('、') : '暂无';
			await this.sendDirectText(msg.channelId, msg.targetId, `已屏蔽其他鱼：${sText} | 真人白名单：${wText}`, { isMaster: true, chatType: msg.chatType });
			return true;
		}
		if (cmd === '/鱼 审批名单') {
			const rows = [...this.pendingRequests.values()];
			const summary = rows.length
				? rows.slice(0, 10).map((r) => `[${r.flag}] ${r.kind === 'request_friend' ? '好友' : `群(${r.groupId})`} QQ=${r.userId}${r.comment ? ` 备注:${r.comment}` : ''}`).join('；')
				: '当前无待审批的好友/入群请求';
			await this.sendDirectText(msg.channelId, msg.targetId, summary, { isMaster: true, chatType: msg.chatType });
			return true;
		}
		if (this.capabilities && /^\/鱼\s+(同意好友|拒绝好友|同意进群|拒绝进群)\s+\S+/.test(cmd)) {
			const m = /^\/鱼\s+(同意好友|拒绝好友|同意进群|拒绝进群)\s+(\S+)(?:\s+(.*))?$/.exec(cmd);
			const op = m[1];
			const flag = m[2];
			const extra = (m[3] || '').trim();
			const approve = op.startsWith('同意');
			const isGroupReq = op.endsWith('进群');
			const reqItem = this.pendingRequests.get(flag);
			try {
				if (isGroupReq) {
					await this.capabilities.requests.handleGroupRequest(flag, reqItem?.subType || 'add', approve, extra, { isMaster: true });
				} else {
					await this.capabilities.requests.handleFriendRequest(flag, approve, extra, { isMaster: true });
				}
				this.pendingRequests.delete(flag);
				await this.sendDirectText(msg.channelId, msg.targetId, `已${approve ? '同意' : '拒绝'}请求 [${flag}]`, { isMaster: true, chatType: msg.chatType });
			} catch (err) {
				await this.sendDirectText(msg.channelId, msg.targetId, `审批失败：${err?.message ?? err}`, { isMaster: true, chatType: msg.chatType });
			}
			return true;
		}
		if (this.capabilities && cmd === '/鱼 群打卡' && msg.chatType === 'group') {
			try {
				await this.capabilities.groupExtras.sign(msg.groupId, { isMaster: true });
				await this.sendDirectText(msg.channelId, msg.targetId, `群 ${msg.groupId} 今日打卡已提交`, { isMaster: true, chatType: 'group' });
			} catch (err) {
				await this.sendDirectText(msg.channelId, msg.targetId, `群打卡失败：${err?.message ?? err}`, { isMaster: true, chatType: 'group' });
			}
			return true;
		}
		if (cmd === '/鱼 查能力') {
			const cap = this.capabilities?.listCapabilities?.();
			const info = cap
				? `已完整适配 QQ ${cap.targetQqVersion}（${cap.domainCount} 大类 / ${cap.totalActions} 项协议动作，含闪传/QQ空间/群相册/群待办/AI声聊）`
				: '全量 QQ 能力适配目录未挂载';
			await this.sendDirectText(msg.channelId, msg.targetId, info, { isMaster: true, chatType: msg.chatType });
			return true;
		}
		return false;
	}

	/** 入站 OneBot 原始事件入口（私聊/群聊消息、屏蔽拦截、群禁言自动静默、正在输入延长防抖、撤回撤销、人工代发退避）。 */
	async handleRawEvent(rawEvent) {
		const msg = normalizeMessageEvent(rawEvent, { selfId: this.channel?.selfId ?? '' });
		if (!msg) return { accepted: false, reason: 'non_message' };

		// 1) 对方/群撤回消息：立即从待发合并队列剔除；队列清空则取消定时回复
		if (msg.kind === 'friend_recall' || msg.kind === 'group_recall') {
			const buf = this.buffers.get(msg.channelId);
			if (buf) {
				buf.messages = buf.messages.filter((m) => m.messageId !== msg.messageId);
				if (buf.messages.length === 0) {
					if (buf.timer) clearTimeout(buf.timer);
					this.buffers.delete(msg.channelId);
				}
			}
			this.db.prepare('DELETE FROM quote_map WHERE channel_id = ? AND msg_id = ?').run(msg.channelId, msg.messageId);
			return { accepted: true, handledRecall: true };
		}

		// 2) 群禁言通知（针对本账号）：仅自动静默该群并清掉待发队列
		if (msg.kind === 'group_ban') {
			if (msg.targetsSelf) {
				if (msg.subType === 'ban') {
					this.antiBan.markGroupMuted(msg.groupId, msg.duration);
					const buf = this.buffers.get(msg.channelId);
					if (buf?.timer) clearTimeout(buf.timer);
					this.buffers.delete(msg.channelId);
				} else if (msg.subType === 'lift_ban') {
					this.antiBan.clearGroupMute(msg.groupId);
				}
			}
			return { accepted: true, handledGroupBan: true };
		}

		if (msg.kind === 'bot_offline') {
			this.paused = true;
			this.log('error', `[fish-core] QQ 账号触发离线通知 (${msg.reason})，已自动暂停主动出站`);
			return { accepted: false, reason: 'bot_offline', detail: msg.reason };
		}

		if (msg.kind === 'request_friend' || msg.kind === 'request_group') {
			if (msg.kind === 'request_group' && this.antiBan.isGroupBlocked(msg.groupId)) {
				void this.capabilities?.requests?.handleGroupRequest?.(msg.flag, msg.subType || 'add', false, 'group_blocked', { isMaster: true }).catch(() => {});
				return { accepted: false, reason: 'group_blocked_auto_rejected' };
			}
			if (this.pendingRequests.size >= 50) {
				const oldest = this.pendingRequests.keys().next().value;
				if (oldest !== undefined) this.pendingRequests.delete(oldest);
			}
			this.pendingRequests.set(msg.flag, msg);
			return { accepted: true, pendingRequest: msg };
		}

		if ([
			'group_increase', 'group_decrease', 'group_admin', 'group_upload',
			'group_card', 'essence', 'group_msg_emoji_like', 'friend_add',
			'notify_profile_like', 'notify_title', 'notify_group_name'
		].includes(msg.kind)) {
			return { accepted: true, noticeKind: msg.kind };
		}

		// 3) 对方正在输入（friend_input_status）：存在私聊防抖缓冲时适度顺延定时器，等对方说完再回
		if (msg.kind === 'friend_input_status') {
			const buf = this.buffers.get(msg.channelId);
			if (buf && msg.status === 1 && buf.timer) {
				const qqCfg = this.getConfig?.()?.qq ?? {};
				const extendMs = Math.max(500, Number(qqCfg.typingExtendMs ?? 2200));
				const maxCap = Math.max(extendMs, Number(qqCfg.maxTypingDebounceMs ?? 8000));
				const elapsed = this.now() - buf.startedAt;
				if (elapsed < maxCap) {
					clearTimeout(buf.timer);
					const delay = Math.min(extendMs, maxCap - elapsed);
					buf.timer = setTimeout(() => {
						void this.flushBatch(msg.channelId).catch((err) => {
							this.log('error', `[fish-core] QQ 批处理异常: ${err?.message ?? err}`);
						});
					}, delay);
					buf.timer.unref?.();
					return { accepted: true, extendedDebounceMs: delay };
				}
			}
			return { accepted: false, reason: 'typing_ignored' };
		}

		// 2) 本人在手机/桌面端主动发出的私聊回显（非本插件所发）：取消待发草稿并记入流水，绝不抢答覆盖主人
		if (msg.kind === 'message_sent') {
			const knownSelf = this.db.prepare('SELECT 1 FROM quote_map WHERE channel_id = ? AND msg_id = ? AND is_self = 1')
				.get(msg.channelId, msg.messageId);
			if (knownSelf) return { accepted: false, reason: 'own_plugin_echo' };

			const pending = this.buffers.get(msg.channelId);
			if (pending) {
				if (pending.timer) clearTimeout(pending.timer);
				this.buffers.delete(msg.channelId);
			}
			const qqCfg = this.getConfig?.()?.qq ?? {};
			const isGroupEcho = msg.chatType === 'group' || String(msg.channelId || '').startsWith('group:');
			const echoOwnerId = isGroupEcho
				? msg.channelId
				: `user:${resolveOrCreateQqPerson(this.db, { qqUin: msg.targetId, masterQqUin: qqCfg.masterQqUin, now: this.now() }).canonical_id}`;
			this.recordQuote({ channelId: msg.channelId, msgId: msg.messageId, senderId: msg.userId, isSelf: 1, text: msg.text });
			recordEvent(this.db, {
				sessionId: msg.channelId,
				channelId: msg.channelId,
				ownerId: echoOwnerId,
				role: 'assistant',
				content: msg.text,
				msgId: msg.messageId,
				now: msg.timeMs
			});
			return { accepted: true, manualSelfEchoBackedOff: true };
		}

		if (msg.userId === String(this.channel?.selfId ?? '')) return { accepted: false, reason: 'self_echo' };

		// 5) 戳一戳节流冷却（私聊或群聊均可触发冷却限制）
		if (msg.kind === 'friend_poke' || msg.kind === 'group_poke') {
			const cooldownMs = Number(this.getConfig?.()?.qq?.pokeCooldownMs ?? 30_000);
			const key = `${msg.channelId}:${msg.userId}`;
			const lastAt = this.pokeCooldowns.get(key) ?? 0;
			if (this.now() - lastAt < cooldownMs) {
				return { accepted: false, reason: 'poke_cooldown' };
			}
			this.pokeCooldowns.set(key, this.now());
		}

		const check = this.antiBan.checkInboundAllowed(msg, {
			isFriendFn: (uid) => (typeof this.channel?.isFriend === 'function' ? this.channel.isFriend(uid) : true)
		});
		if (!check.allow) {
			this._noteDiag('inbound_dropped', `${msg.channelId}:${check.reason}`);
			if (check.reason === 'not_friend' || check.reason === 'not_in_private_allowlist') {
				this._warnOncePerMin(`drop:${check.reason}:${msg.userId}`, `[fish-core] QQ 入站被拦截 (${msg.channelId}): ${check.reason}`);
			}
			return { accepted: false, reason: check.reason };
		}
		this._noteDiag('inbound_accepted', `${msg.channelId}:${msg.userId}`);

		// 若消息含 QQ 语音段且本地 STT 就绪，先转录补充正文（失败保留占位，绝不中断事件流水）
		if (Array.isArray(msg.records) && msg.records.length > 0 && this.voiceManager?.readyFor?.('stt')) {
			const transcripts = [];
			for (const rec of msg.records.slice(0, 2)) {
				const audioBytes = await this.voiceManager.fetchQqRecord(this.channel, rec);
				if (audioBytes) {
					const sttText = await this.voiceManager.transcribe(audioBytes);
					if (sttText) transcripts.push(sttText);
				}
			}
			if (transcripts.length > 0) {
				msg.text = `${msg.text}（语音内容：${transcripts.join('；')}）`.trim();
			}
		}

		// 若消息含 QQ 合并转发段，主动拉取并展开嵌套节点正文（同时保留 forwardIds 供工具二次查看）
		if (Array.isArray(msg.forwards) && msg.forwards.length > 0) {
			msg.forwardIds = msg.forwards.map((f) => f?.id).filter(Boolean);
			const fwRes = await this.expandForwards(msg.forwards);
			if (fwRes.expandedText) {
				const header = `【合并转发记录（共${fwRes.totalNodes}条）】\n${fwRes.expandedText}`;
				msg.text = msg.text.includes('【合并转发】')
					? msg.text.replace('【合并转发】', header)
					: `${msg.text}\n${header}`.trim();
				if (Array.isArray(fwRes.images) && fwRes.images.length > 0) {
					const existing = Array.isArray(msg.images) ? msg.images : [];
					msg.images = [...existing, ...fwRes.images].slice(0, 3);
				}
			} else if (msg.forwardIds.length > 0) {
				msg.text = msg.text.replace('【合并转发】', `【合并转发(forwardId=${msg.forwardIds[0]})】`);
			}
		}

		const qqCfg = this.getConfig?.()?.qq ?? {};
		const person = resolveOrCreateQqPerson(this.db, {
			qqUin: msg.userId,
			nickname: msg.nickname,
			masterQqUin: qqCfg.masterQqUin,
			now: this.now()
		});
		const ownerId = `user:${person.canonical_id}`;

		this.recordQuote({
			channelId: msg.channelId,
			msgId: msg.messageId,
			senderId: msg.userId,
			isSelf: 0,
			text: msg.text
		});

		if (await this.handleCommand(msg, check)) {
			recordEvent(this.db, {
				sessionId: msg.channelId,
				channelId: msg.channelId,
				ownerId,
				role: 'user',
				content: msg.text,
				msgId: msg.messageId,
				now: this.now()
			});
			return { accepted: true, handledCommand: true };
		}

		const ingestTs = this.now();
		// 群聊防污染过滤与群主学习通道：
		// 优先拦截并解析群内按群自定义第三方 AI 判别助手鉴定结果（先于 fishShield / bot_shielded 与 groupLearner）
		if (msg.chatType === 'group' && (this.fishShield || this.groupLearner)) {
			if (this.fishShield?.isAfengAssistant?.({ userId: msg.userId, nickname: msg.nickname, groupId: msg.groupId })) {
				let replySenderId = '';
				let quotedCommand = null;
				const groupCmds = (this.recentDetectorCmds.get(msg.groupId) ?? [])
					.filter((c) => ingestTs - c.at <= 3 * 60_000);
				if (msg.replyId) {
					const replyIdStr = String(msg.replyId);
					quotedCommand = groupCmds.find((c) => c.msgId && c.msgId === replyIdStr) ?? null;
					const qRow = this.db.prepare('SELECT sender_id, text FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(msg.channelId, replyIdStr);
					if (qRow?.sender_id) replySenderId = String(qRow.sender_id);
					if (!quotedCommand && qRow?.text && /(?:人机分|人机检测|AI味检测|测人机)/i.test(qRow.text)) {
						const inlineTargets = [...String(qRow.text).matchAll(/@(\d{5,13})/g)]
							.map((x) => x[1])
							.filter((u) => !this.fishShield?.isAfengAssistant?.({ userId: u, groupId: msg.groupId }));
						const qTarget = inlineTargets.length > 0 ? inlineTargets[inlineTargets.length - 1] : replySenderId;
						const selfIdStr = String(this.channel?.selfId ?? '').trim();
						quotedCommand = {
							msgId: replyIdStr,
							senderId: replySenderId,
							targetUin: qTarget,
							isSelfTarget: Boolean(selfIdStr && qTarget === selfIdStr)
						};
					}
				}
				const reports = parseAfengVerdictReports(msg.text, {
					mentionedUsers: msg.mentionedUsers,
					replySenderId,
					selfId: this.channel?.selfId || '',
					senderId: msg.userId,
					atSelf: Boolean(msg.mentioned),
					quotedCommand,
					recentCommands: groupCmds
				});
				if (quotedCommand && reports.length === 1) quotedCommand.consumed = true;
				const results = [];
				for (const report of reports) {
					const vRes = this.fishShield.applyAfengVerdict({
						...report,
						groupId: msg.groupId,
						now: ingestTs
					});
					results.push(vRes);
					if (vRes?.shouldPurge) {
						this.groupLearner?.purgeUser?.(vRes.userId);
					}
					if (vRes?.shouldLearnDedicated && this.groupLearner) {
						void this.groupLearner.learnFromVerifiedSpeaker({
							groupId: msg.groupId,
							userId: vRes.userId,
							nickname: vRes.nickname
						}).catch((err) => {
							this.log('warn', `[fish-core] 外部判别助手认证人类 ${vRes.userId} 单独学习失败: ${err?.message ?? err}`);
						});
					}
				}
				if (reports.length > 0) {
					recordEvent(this.db, {
						sessionId: msg.channelId,
						channelId: msg.channelId,
						ownerId,
						role: 'user',
						content: msg.text,
						msgId: msg.messageId,
						now: ingestTs
					});
				}
				return {
					accepted: false,
					reason: reports.length > 0 ? 'afeng_verdict_processed' : 'afeng_assistant_silent',
					verdicts: results
				};
			}

			this._recordDetectorCommandIfMatched(msg, ingestTs);

			const shieldRes = this.fishShield?.inspectMessage({
				userId: msg.userId,
				nickname: msg.nickname,
				groupId: msg.groupId,
				text: msg.text,
				senderIsBot: msg.senderIsBot,
				now: ingestTs
			});
			// 合并转发记录包含他人言论，不把转发正文误采样进转发者本人单人语言习惯池
			if (!Array.isArray(msg.forwards) || msg.forwards.length === 0) {
				this.groupLearner?.observe({
					chatType: 'group',
					groupId: msg.groupId,
					userId: msg.userId,
					nickname: msg.nickname,
					text: msg.text,
					isSelf: false,
					senderIsBot: msg.senderIsBot,
					preCheckedShield: shieldRes,
					at: ingestTs
				});
			}
			if (shieldRes?.shielded && this.getConfig?.()?.learning?.ignoreBotReplies !== false) {
				this._noteDiag('inbound_dropped', `${msg.channelId}:bot_shielded:${msg.userId}`);
				return {
					accepted: false,
					reason: 'bot_shielded',
					shieldSource: shieldRes.source,
					newlyShielded: Boolean(shieldRes.newlyShielded)
				};
			}
		} else if (msg.chatType === 'private' && this.groupLearner) {
			this.groupLearner.observe({
				chatType: 'private',
				userId: msg.userId,
				nickname: msg.nickname,
				text: msg.text,
				isSelf: false,
				senderIsBot: msg.senderIsBot,
				at: ingestTs
			});
		}

		recordEvent(this.db, {
			sessionId: msg.channelId,
			channelId: msg.channelId,
			ownerId,
			role: 'user',
			content: msg.text,
			msgId: msg.messageId,
			now: ingestTs
		});
		if (this.dataDir) {
			try {
				appendRawTurn({
					dataDir: this.dataDir,
					ts: ingestTs,
					sessionId: msg.channelId,
					channelId: msg.channelId,
					ownerId,
					role: 'user',
					content: msg.text,
					msgId: msg.messageId
				});
			} catch { /* ignore */ }
		}
		this.antiBan.markTopicStale(msg.channelId);
		this.proactive?.markUserReplied?.(msg.channelId);
		if (msg.chatType === 'group' && this.getConfig?.()?.media?.stickers?.collectInbound !== false && Array.isArray(msg.images) && msg.images.length > 0 && this.stickerStore?.collectInboundSticker) {
			const netCfg = this.getConfig?.()?.network ?? {};
			for (const img of msg.images.slice(0, 2)) {
				try {
					let buf = Buffer.isBuffer(img?.buffer) ? img.buffer : null;
					const srcPath = img?.path || img?.file || '';
					if (!buf && srcPath && typeof srcPath === 'string' && existsSync(srcPath)) {
						buf = readFileSync(srcPath);
					}
					if (buf) {
						this.stickerStore.collectInboundSticker(this.db, {
							buffer: buf,
							ext: extname(String(srcPath || '.png')) || '.png',
							groupId: msg.groupId,
							senderId: msg.userId,
							textHint: msg.text
						});
					} else if ((img?.url || img?.file) && (img?.subType === 1 || img?.sub_type === 1 || img?.summary || msg.images.length === 1)) {
						void downloadInboundMedia(img, { channel: this.channel, kind: 'image', networkCfg: netCfg, maxBytes: 4 * 1024 * 1024, timeoutMs: 8000 })
							.then((res) => {
								if (res?.ok && Buffer.isBuffer(res.bytes)) {
									const ext = res.mediaType === 'image/jpeg' ? '.jpg' : (res.mediaType === 'image/webp' ? '.webp' : '.png');
									this.stickerStore.collectInboundSticker(this.db, {
										buffer: res.bytes,
										ext,
										groupId: msg.groupId,
										senderId: msg.userId,
										textHint: msg.summary || msg.text
									});
								}
							})
							.catch(() => {});
					}
				} catch { /* ignore */ }
			}
		}

		// 群聊触发过滤：先判 addressee（对谁说）抑制抢话/串台，再决定直接接话或插话控制器
		let interjectHint = '';
		let isInterjectReply = false;
		if (msg.chatType === 'group') {
			let quotedBot = false;
			let quotedOther = false;
			if (msg.replyId) {
				const qRow = this.db.prepare('SELECT is_self FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(msg.channelId, msg.replyId);
				if (qRow?.is_self === 1) quotedBot = true;
				else if (qRow?.is_self === 0) quotedOther = true;
			}
			const personaName = String(this.getConfig?.()?.persona?.name || '小鱼');
			const addressee = detectGroupAddressee({
				msg,
				selfId: this.channel?.selfId ?? '',
				personaName,
				quotedBot,
				quotedOther,
				lastBotReply: this.lastBotGroupReply.get(msg.groupId) || null,
				now: ingestTs
			});
			const mentionOnly = qqCfg.groupMentionOnly !== false;
			if (addressee.target === 'peer') {
				return { accepted: false, reason: 'group_addressed_other' };
			}
			const directlyAddressed = addressee.target === 'bot' && (addressee.reason !== 'followup_continuity' || !mentionOnly);
			if (!directlyAddressed) {
				if (mentionOnly) {
					return { accepted: false, reason: 'group_not_addressed' };
				}
				if (this.paused || this.antiBan.isTripped()) {
					return { accepted: false, reason: this.paused ? 'paused' : 'circuit_breaker_tripped' };
				}
				if (this.antiBan.isQuietHours({ isMaster: check.isMaster })) {
					return { accepted: false, reason: 'quiet_hours' };
				}
				if (this.interjectController) {
					const ijRes = await this.interjectController.evaluateIncoming({
						groupId: msg.groupId,
						channelId: msg.channelId,
						msg,
						person
					});
					if (!ijRes.allow) {
						return { accepted: false, reason: ijRes.reason || 'group_not_addressed' };
					}
					interjectHint = ijRes.valueAdd || '';
					isInterjectReply = true;
				} else {
					const canInterject = this.antiBan.checkGroupInterjectAllowed(msg.groupId) &&
						this.random() < Number(qqCfg.groupInterject?.probability ?? 0.15);
					if (!canInterject) {
						return { accepted: false, reason: 'group_not_addressed' };
					}
					this.antiBan.noteGroupInterject(msg.groupId);
					isInterjectReply = true;
				}
			}
		}

		if (this.paused || this.antiBan.isTripped()) {
			const reason = this.paused ? 'paused' : 'circuit_breaker_tripped';
			this._noteDiag('inbound_dropped', `${msg.channelId}:${reason}`);
			this._warnOncePerMin(`drop:${reason}`, `[fish-core] QQ 无法回复 (${msg.channelId})：${reason === 'paused' ? '当前已暂停回复 (/鱼 继续 可恢复)' : '防封熔断已触发 (请在设置页点“解除熔断”或发 /鱼 恢复风控)'}`);
			return { accepted: false, reason };
		}

		const minMs = Number(qqCfg.debounceMinMs ?? 1800);
		const maxMs = Number(qqCfg.debounceMaxMs ?? 2500);
		const unfinishedWaitRe = /(?:[，,、…\.]{1,3}|然后|但是|不过|而且|所以|就是|那个|还有|其实|等等|对了)$/;
		const isUnfinished = unfinishedWaitRe.test(String(msg.text || '').trim());
		const maxWaitMs = Math.max(maxMs * 2, Number(qqCfg.maxCoalesceWaitMs) || 5000, isUnfinished ? 6800 : 0);
		const baseWaitMs = minMs + Math.floor(this.random() * Math.max(0, maxMs - minMs));
		const waitMs = (isUnfinished && baseWaitMs > 0) ? baseWaitMs + 1800 : baseWaitMs;
		const nowTs = this.now();

		let entry = this.buffers.get(msg.channelId);
		if (!entry) {
			entry = {
				timer: null,
				startedAt: nowTs,
				firstAt: nowTs,
				messages: [],
				person,
				isMaster: check.isMaster,
				chatType: msg.chatType,
				groupId: msg.groupId ?? '',
				interjectHint,
				isInterjectReply
			};
			this.buffers.set(msg.channelId, entry);
		} else {
			entry.person = person;
			entry.isMaster = check.isMaster;
			if (isInterjectReply) entry.isInterjectReply = true;
			if (interjectHint && !entry.interjectHint) {
				entry.interjectHint = interjectHint;
			}
		}
		msg._person = person;
		entry.messages.push(msg);
		if (entry.timer) clearTimeout(entry.timer);

		const elapsedMs = Math.max(0, nowTs - (entry.firstAt ?? entry.startedAt ?? nowTs));
		const boundedDelayMs = waitMs <= 0 ? 0 : Math.min(waitMs, Math.max(0, maxWaitMs - elapsedMs));

		if (boundedDelayMs <= 0) {
			await this.flushBatch(msg.channelId);
		} else {
			entry.timer = setTimeout(() => {
				void this.flushBatch(msg.channelId).catch((err) => {
					const errMsg = String(err?.message ?? err);
					this.log('error', `[fish-core] QQ 批处理异常: ${errMsg}`);
					if (entry.isInterjectReply && entry.groupId) {
						this.interjectController?.recordFailure?.(entry.groupId, errMsg);
					}
				});
			}, boundedDelayMs);
			entry.timer.unref?.();
		}
		return { accepted: true, coalesced: true };
	}

	async flushBatch(channelId) {
		const entry = this.buffers.get(channelId);
		if (!entry) return null;
		this.buffers.delete(channelId);
		if (entry.timer) clearTimeout(entry.timer);

		const enqueueChain = (map, fn) => {
			const prev = map.get(channelId) ?? Promise.resolve();
			const runTask = prev.catch(() => {}).then(fn);
			const tracked = runTask.finally(() => {
				if (map.get(channelId) === tracked) {
					map.delete(channelId);
				}
			});
			map.set(channelId, tracked);
			return runTask;
		};

		const genPromise = enqueueChain(this.channelGenChains, () => this._runFlushGenerate(channelId, entry));
		const sendPromise = genPromise.then((genRes) => {
			if (!genRes) return null;
			return enqueueChain(this.channelSendChains, () => this._runFlushSend(channelId, entry, genRes));
		});
		return sendPromise;
	}

	async _runFlushGenerate(channelId, entry) {
		if (!entry) return null;

		const msgs = entry.messages;
		if (msgs.length === 0) return null;

		const isGroup = entry.chatType === 'group';
		const latest = msgs[msgs.length - 1];
		const combinedText = msgs.map((m) => (isGroup ? `${m.nickname || m.userId}: ${m.text}` : m.text)).filter(Boolean).join('\n');
		const hasImages = msgs.some((m) => m.images?.length > 0);
		const hasVoiceIn = msgs.some((m) => Array.isArray(m.records) && m.records.length > 0);
		const voiceCfg = this.getConfig?.()?.media?.voice ?? {};
		const preferVoiceFirst = Boolean(hasVoiceIn && voiceCfg.enabled === true && voiceCfg.speak === 'mirror');
		const quoteText = await this.resolveQuoteText(channelId, latest.replyId);
		const turnQuoteText = quoteText || (entry.interjectHint ? `[偶发插话切入参考] ${entry.interjectHint}` : '');
		const ownerId = `user:${entry.person.canonical_id}`;
		const prevTurn = this.lastTurnByChannel.get(channelId);
		if (prevTurn?.replyText && !prevTurn.praisedRecorded && /(?:哈哈+笑死|好自然|真像真人|太真实|神吐槽|绝了)/.test(combinedText)) {
			prevTurn.praisedRecorded = true;
			this.pipeline?.noteSentReply?.(isGroup ? `group:${entry.groupId}` : channelId, prevTurn.replyText, {
				userText: prevTurn.userText,
				scene: prevTurn.scene,
				consolidator: this.consolidator,
				isPraised: true
			});
		}

		// 表情包 Bandit 反馈闭环：用户对上一张表情的抱怨/笑纳实时记入 sticker_events
		const lastStk = this.lastSentStickerByChannel.get(channelId);
		if (lastStk && !lastStk.rated && this.now() - lastStk.at <= 180_000 && this.stickerStore?.recordOutcome) {
			const complained = /(?:别发(?:表情包|图)|好吵|什么鬼表情|太丑|别乱发)/.test(combinedText);
			const praised = /(?:可爱|哈哈|笑死|贴贴|偷走|收图)/.test(combinedText) || msgs.some((m) => /\[(表情|图片)/.test(String(m.text || '')));
			if (complained || praised) {
				lastStk.rated = true;
				try {
					this.stickerStore.recordOutcome(this.db, {
						stickerId: lastStk.stickerId,
						ownerId,
						channelId,
						outcome: complained ? 'complained' : 'replied',
						now: this.now()
					});
				} catch { /* ignore */ }
			}
		}

		// 主动分享草稿箱负面反馈抑制：10分钟内被嫌弃触发24h静默+7日上限减半
		const lastDraft = this.lastSharedDraftByChannel.get(channelId);
		if (lastDraft && !lastDraft.rated && this.now() - lastDraft.at <= 600_000) {
			if (/(?:别发(?:这个|分享|动态|草稿)|不感兴趣|别推了|少发点|好吵)/.test(combinedText)) {
				lastDraft.rated = true;
				try { recordShareFeedback(this.db, { negative: true, now: this.now() }); } catch { /* ignore */ }
			}
		}

		// 四向回应时机决策（置于生成/打字延时之前）
		if (this.lifeEngine && !entry.isFastCommand) {
			const lifeState = this.lifeEngine.loadState?.() || {};
			const affectState = this.pipeline?.affect?.loadState?.(ownerId) || {};
			const bodyState = this.lifeEngine.bodyEngine?.getState?.() || {};
			const timing = decideResponseTiming({
				db: this.db,
				lifeState,
				affectState,
				bodyState,
				isMaster: entry.isMaster,
				isUrgent: Boolean(latest.mentioned),
				now: this.now()
			});
			if (timing.mode === 'silent') {
				this._noteDiag('timing_silent', `${channelId}:${timing.reason}`);
				return null;
			}
			if (timing.delayMs > 0) {
				await this.delayFn(Math.min(3500, timing.delayMs));
			}
		}

		// 群聊严守 scope='group' + channel='qq_group'：绝对隔离私聊工作记忆与隐私原子
		const turn = await this.pipeline.prepareTurn({
			ownerId,
			speakerName: entry.person.display_name,
			scope: isGroup ? 'group' : 'private',
			groupId: entry.groupId || '',
			channel: isGroup ? 'qq_group' : 'qq_private',
			channelLabel: isGroup ? `QQ群(${entry.groupId})` : 'QQ私聊',
			text: combinedText,
			speakerText: latest.text,
			quoteText: turnQuoteText,
			hasImages,
			hasTools: false
		});

		let rawOutput = '';
		try {
			rawOutput = await this.generateReplyFn({
				turn,
				text: combinedText,
				channelId,
				person: entry.person,
				images: msgs.flatMap((m) => m.images ?? [])
			});
		} catch (err) {
			const errMsg = String(err?.message ?? err);
			this._noteDiag('flush_error', `${channelId}:${errMsg}`);
			if (entry.isInterjectReply && entry.groupId) {
				this.interjectController?.recordFailure?.(entry.groupId, errMsg);
			}
			throw err;
		}
		const personaName = this.getConfig?.()?.persona?.name || '小鱼';
		const recentCtx = msgs.slice(-4).map((m) => (isGroup ? `${m.nickname || m.userId}: ${m.text}` : m.text)).filter(Boolean).join('\n');
		const rawGated = await runSlopGate({
			text: rawOutput,
			scene: turn.sceneFrame.scene,
			userLength: [...combinedText].length,
			userText: latest.text || combinedText,
			recentContext: recentCtx,
			personaName,
			regenerateFn: this.regenerateFn,
			soften: this.getConfig?.()?.expression?.softenPunctuation === true,
			punctDensity: turn.affectParams?.punctDensity ?? 1.0,
			random: this.random
		});
		let gated = rawGated;
		try {
			const triples = collectDayFactTriples(this.db);
			const audited = auditAndRepairConsistency(rawGated.text, triples);
			if (audited.repaired) gated = { ...rawGated, text: audited.text };
		} catch { /* ignore */ }
		if (gated.rewritten || gated.looped || !gated.passed) {
			this.pipeline?.noteRewriteOrLoop?.(
				isGroup ? `group:${entry.groupId}` : 'qq_private',
				gated.loopToken || '',
				{ hits: gated.hits, originalText: rawOutput }
			);
		}
		return { isGroup, msgs, latest, combinedText, preferVoiceFirst, ownerId, turn, gated };
	}

	async _runFlushSend(channelId, entry, genRes) {
		const { isGroup, msgs, latest, combinedText, preferVoiceFirst, ownerId, turn, gated } = genRes;
		const parsedDirective = extractStickerTagDirective(gated.text);
		const replyBodyForBubbles = parsedDirective.cleanedText;
		const fullCfg = this.getConfig?.() ?? {};
		const baseMaxBubbles = isGroup
			? Number(fullCfg.qq?.maxBubblesGroup ?? 3)
			: Number(fullCfg.qq?.maxBubblesPrivate ?? 5);
		const bubbleScale = Number(turn.affectParams?.bubbleScale ?? 1.0);
		const maxBubbles = Math.max(1, Math.min(isGroup ? 4 : 6, Math.round(baseMaxBubbles * bubbleScale)));

		// 若回复中仅包含 [表情包:xxx] 而无正文，直接发送匹配表情包气泡，不按空消息丢弃
		const conservative = Boolean(fullCfg.life?.conservativeAutoDegrade !== false && typeof this.isConservativeMode === 'function' && this.isConservativeMode());
		const effectiveEmojiP = Number.isFinite(Number(turn.affectParams?.emojiP))
			? Number((Number(turn.affectParams.emojiP) * (conservative ? 0.5 : 1)).toFixed(4))
			: turn.affectParams?.emojiP;
		if (!replyBodyForBubbles && parsedDirective.hasDirective && this.stickerStore && (fullCfg.media?.stickers?.enabled !== false)) {
			const pickOnly = this.stickerStore.pickAutoSticker({
				db: this.db,
				channelId,
				userText: combinedText,
				replyText: `[表情包:${parsedDirective.directive}]`,
				emotion: String(turn.affectParams?.dominantEmotion ?? turn.affect?.state?.moodLabel ?? ''),
				tone: String(turn.affectParams?.toneHint ?? ''),
				scene: String(turn.sceneFrame?.scene ?? ''),
				crisis: Boolean(turn.affect?.state?.crisis),
				distress: Boolean(turn.affect?.state?.distress),
				emojiP: effectiveEmojiP,
				relationStage: turn.relation?.relationStage || '',
				isGroup,
				config: fullCfg.media?.stickers ?? {},
				now: this.now(),
				random: this.random
			});
			if (pickOnly?.sticker) {
				const stRes = await this.sendStickerBubble(channelId, latest.targetId, pickOnly.sticker, {
					chatType: isGroup ? 'group' : 'private',
					isMaster: entry.isMaster
				});
				if (stRes.sent) {
					this.lastSentStickerByChannel.set(channelId, { stickerId: pickOnly.sticker.id, at: this.now(), rated: false });
					const labelText = `[表情包:${pickOnly.sticker.title || pickOnly.sticker.id}]`;
					const outTs = this.now();
					this.pipeline.finishTurn({ turnId: turn.turnId, recalledIds: turn.recalled.items.map((m) => m.id), replyText: labelText, slopResult: gated });
					recordEvent(this.db, { sessionId: channelId, channelId, ownerId, role: 'assistant', content: labelText, now: outTs });
					if (this.dataDir) {
						try { appendRawTurn({ dataDir: this.dataDir, ts: outTs, sessionId: channelId, channelId, ownerId, role: 'assistant', content: labelText }); } catch { /* ignore */ }
					}
					return { sentCount: 1, sentTexts: [labelText], stickerId: pickOnly.sticker.id, gated, route: turn.route };
				}
			}
		}

		const rawBubbles = splitIntoBubbles(replyBodyForBubbles || gated.text, {
			maxBubbles,
			charLimit: isGroup ? 110 : 60
		});
		const { kept: filteredBubbles, dropped } = this.antiBan.filterCrossTurnRepeats(channelId, rawBubbles);
		if (dropped.length > 0) {
			this.log('info', `[fish-core] QQ 跨条复读守卫已拦截 ${dropped.length} 条重复气泡`);
		}
		if (filteredBubbles.length === 0) {
			this._noteDiag('outbound_skipped', `${channelId}:all_repeated_or_empty`);
			this.log('warn', `[fish-core] QQ 生成回复被过滤或跨轮复读拦截导致气泡为空 (${channelId})`);
			if (entry.isInterjectReply && entry.groupId) {
				this.interjectController?.recordFailure?.(entry.groupId, 'all_repeated_or_empty');
			}
			return { skipped: 'all_repeated_or_empty' };
		}

		// 受控拟人错字 + 偶尔补发自我纠正气泡（护栏：危机/痛苦/实用求助/数字/专名绝不改动）
		const typoCfg = fullCfg.expression?.typo ?? {};
		const bubbles = [...filteredBubbles];
		if (!entry.isFastCommand && typoCfg.enabled !== false && !turn.affect?.state?.crisis && !turn.affect?.state?.distress) {
			const tRes = injectControlledTypo(bubbles[0], {
				enabled: true,
				ratePer100: Number(turn.affectParams?.typoRate ?? typoCfg.ratePer100 ?? 0.8),
				retractProb: typoCfg.retractProb ?? 0.3,
				scene: turn.sceneFrame.scene,
				crisis: Boolean(turn.affect?.state?.crisis),
				distress: Boolean(turn.affect?.state?.distress),
				affectParams: turn.affectParams,
				protectedTerms: [fullCfg.persona?.name, fullCfg.persona?.masterName, entry.person?.display_name].filter(Boolean),
				random: this.random
			});
			if (tRes.mutated) {
				bubbles[0] = tRes.text;
				if (tRes.correctionBubble && bubbles.length < maxBubbles) {
					bubbles.splice(1, 0, tRes.correctionBubble);
				}
			}
		}

		const wantGroupQuote = isGroup && (
			msgs.length >= 3 ||
			(!entry.isInterjectReply && Boolean(latest.mentioned) && this.random() < 0.45)
		);
		const replyTo = (this.getConfig?.()?.qq?.replyQuoteOnOldMsg !== false && latest.replyId)
			? latest.replyId
			: ((wantGroupQuote || (!isGroup && msgs.length >= 3)) && latest.messageId ? latest.messageId : '');
		const atUserId = (isGroup && !replyTo && Boolean(latest.mentioned) && msgs.length >= 2) ? latest.userId : '';
		const sendRes = await this.sendBubbles(channelId, latest.targetId, bubbles, {
			chatType: isGroup ? 'group' : 'private',
			isMaster: entry.isMaster,
			replyTo,
			atUserId,
			preferVoiceFirst,
			affectParams: turn.affectParams,
			incomingLength: [...combinedText].length
		});
		if (sendRes.sentCount === 0 && entry.isInterjectReply && entry.groupId) {
			this.interjectController?.recordFailure?.(entry.groupId, sendRes.blockedReason || 'send_zero');
		}
		if (sendRes.sentCount > 0) {
			this.antiBan.noteSentParagraphs(channelId, sendRes.sentTexts);
			if (isGroup && entry.groupId) {
				this.lastBotGroupReply.set(entry.groupId, { at: this.now(), targetUserId: latest.userId || '' });
				this.interjectController?.noteGroupReplySent?.(entry.groupId, entry.person?.display_name || '');
			}
			const fullSent = sendRes.sentTexts.join('\n\n');
			if (this.stickerStore && !entry.isFastCommand && (fullCfg.media?.stickers?.enabled !== false)) {
				const stickerPick = this.stickerStore.pickAutoSticker({
					db: this.db,
					channelId,
					userText: combinedText,
					replyText: parsedDirective.hasDirective ? `[表情包:${parsedDirective.directive}] ${fullSent}` : fullSent,
					emotion: String(turn.affectParams?.dominantEmotion ?? turn.affect?.state?.moodLabel ?? ''),
					tone: String(turn.affectParams?.toneHint ?? ''),
					scene: String(turn.sceneFrame?.scene ?? ''),
					crisis: Boolean(turn.affect?.state?.crisis),
					distress: Boolean(turn.affect?.state?.distress),
					emojiP: effectiveEmojiP,
					relationStage: turn.relation?.relationStage || '',
					isGroup,
					config: fullCfg.media?.stickers ?? {},
					now: this.now(),
					random: this.random
				});
				if (stickerPick?.sticker) {
					this.lastSentStickerByChannel.set(channelId, { stickerId: stickerPick.sticker.id, at: this.now(), rated: false });
					await this.delayFn(550 + Math.floor(this.random() * 650));
					await this.sendStickerBubble(channelId, latest.targetId, stickerPick.sticker, {
						chatType: isGroup ? 'group' : 'private',
						isMaster: entry.isMaster
					}).catch((err) => {
						this.log('warn', `[fish-core] 自动附带鲸鱼娘表情包失败: ${err?.message ?? err}`);
					});
				}
			}
			this.pipeline.finishTurn({
				turnId: turn.turnId,
				recalledIds: turn.recalled.items.map((m) => m.id),
				replyText: fullSent,
				slopResult: gated
			});
			this.pipeline?.noteSentReply?.(isGroup ? `group:${entry.groupId}` : channelId, fullSent, {
				userText: combinedText,
				scene: turn.sceneFrame.scene,
				consolidator: this.consolidator
			});
			this.lastTurnByChannel.set(channelId, {
				userText: combinedText,
				replyText: fullSent,
				scene: turn.sceneFrame.scene
			});
			const outTs = this.now();
			recordEvent(this.db, {
				sessionId: channelId,
				channelId,
				ownerId,
				role: 'assistant',
				content: fullSent,
				now: outTs
			});
			if (this.dataDir) {
				try {
					appendRawTurn({
						dataDir: this.dataDir,
						ts: outTs,
						sessionId: channelId,
						channelId,
						ownerId,
						role: 'assistant',
						content: fullSent
					});
				} catch { /* ignore */ }
			}
			const learnMsgs = (isGroup && this.fishShield)
				? msgs.filter((m) => !this.fishShield.isShielded(m.userId))
				: msgs;
			if (learnMsgs.length > 0 && this.digester) {
				if (isGroup) {
					const bySpeaker = new Map();
					for (const m of learnMsgs) {
						const spOwner = m._person?.canonical_id ? `user:${m._person.canonical_id}` : ownerId;
						const label = m.nickname || m.userId || '群友';
						if (!bySpeaker.has(spOwner)) bySpeaker.set(spOwner, []);
						bySpeaker.get(spOwner).push(`${label}: ${m.text}`);
					}
					for (const [spOwner, lines] of bySpeaker.entries()) {
						const spText = lines.filter(Boolean).join('\n');
						if (!spText) continue;
						void this.digester.digestTurn({
							ownerId: spOwner,
							scope: 'group',
							groupId: entry.groupId || '',
							userText: spText,
							replyText: fullSent
						});
					}
				} else {
					const learnText = learnMsgs.map((m) => m.text).filter(Boolean).join('\n');
					if (learnText) {
						void this.digester.digestTurn({
							ownerId,
							scope: 'private',
							groupId: '',
							userText: learnText,
							replyText: fullSent
						});
					}
				}
			}
		}

		return { ...sendRes, gated, route: turn.route };
	}

	async sendDirectText(channelId, targetId, text, { isMaster = false, chatType = 'private' } = {}) {
		return this.sendBubbles(channelId, targetId, [text], { chatType, isMaster, fastCommand: true });
	}

	async sendBubbles(channelId, targetId, bubbles, { chatType = 'private', isMaster = false, fastCommand = false, replyTo = '', atUserId = '', preferVoiceFirst = false, affectParams = null, incomingLength = 0 } = {}) {
		let workBubbles = Array.isArray(bubbles) ? [...bubbles] : [];
		let rate = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: workBubbles.length, isMaster });
		if (!rate.allow && rate.reason === 'group_rate_limit' && workBubbles.length > 1) {
			const merged = [workBubbles.join('\n')];
			const retryRate = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: 1, isMaster });
			if (retryRate.allow) {
				workBubbles = merged;
				rate = retryRate;
				this.log('info', `[fish-core] 群聊接近每分钟发送上限，自动将多条气泡合并为 1 条发送 (${channelId})`);
			}
		}
		if (!rate.allow) {
			this._noteDiag('outbound_blocked', `${channelId}:${rate.reason}`);
			this.log('warn', `[fish-core] QQ 出站被防封/屏蔽拦截 (${rate.reason})`);
			return { sentCount: 0, sentTexts: [], blockedReason: rate.reason };
		}

		const qqCfg = this.getConfig?.()?.qq ?? {};
		if (qqCfg.markReadOnReply !== false && !fastCommand) {
			if (chatType === 'group') await this.channel?.markGroupRead?.(targetId);
			else await this.channel?.markPrivateRead?.(targetId);
		}
		const typingShown = chatType === 'private' && Boolean(qqCfg.typingIndicator !== false && !fastCommand && await this.channel?.setTyping?.(targetId, 1));

		const sentTexts = [];
		try {
			for (let i = 0; i < workBubbles.length; i++) {
				if (this.antiBan.isTripped()) break;
				if (chatType === 'group' && (this.antiBan.isGroupBlocked(targetId) || this.antiBan.isGroupMuted(targetId))) break;
				if (!fastCommand) {
					const d = computeFourStageDelayMs(workBubbles[i], {
						isFirst: i === 0,
						incomingLength,
						affectParams,
						isGroup: chatType === 'group',
						random: this.random
					});
					await this.delayFn(d);
				}
				let segs;
				let isVoiceSeg = false;
				const voiceMatch = /^\s*[\[［【(（]语音(?:消息|回复)?[\]］】)）]\s*[:：]?\s*(.+)$/s.exec(workBubbles[i]);
				const speechSource = voiceMatch
					? voiceMatch[1]
					: (i === 0 && preferVoiceFirst && !fastCommand ? workBubbles[i] : '');
				if (speechSource && this.voiceManager?.readyFor?.('tts')) {
					const audioBytes = await this.voiceManager.synthesize(speechSource, { truncate: true });
					if (audioBytes && audioBytes.length > 0) {
						segs = [buildRecordSegment(`base64://${audioBytes.toString('base64')}`)];
						isVoiceSeg = true;
					} else if (voiceMatch) {
						this._noteDiag('voice_tts_fallback', `${channelId}:${this.voiceManager?.lastError || 'tts_null'}`);
					}
				}
				const buildFallbackTextSegs = (allowReply) => {
					const plainBubble = voiceMatch ? voiceMatch[1].trim() : workBubbles[i];
					const rId = i === 0 && allowReply ? replyTo : '';
					return chatType === 'group'
						? buildGroupAtTextSegments(plainBubble, { replyId: rId, atUserId: i === 0 && !rId ? atUserId : '' })
						: buildTextSegments(plainBubble, { replyId: rId });
				};
				if (!segs) {
					segs = buildFallbackTextSegs(true);
				}
				const cleanStoredText = voiceMatch ? voiceMatch[1].trim() : workBubbles[i];
				try {
					const msgId = await this.channel.send(channelId, segs);
					this.antiBan.recordOutboundSent({ chatType, targetId, bubbleCount: 1 });
					this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: cleanStoredText });
					this._noteDiag('outbound_sent', `${channelId}:msg=${msgId}${isVoiceSeg ? ':voice' : ''}`);
					sentTexts.push(cleanStoredText);
				} catch (err) {
					if (isVoiceSeg) {
						const vErr = String(err instanceof Error ? err.message : err);
						if (this.voiceManager) this.voiceManager.lastError = `QQ 语音发送失败: ${vErr}`;
						this._noteDiag('voice_send_error', `${channelId}:${vErr}`);
						this.log('warn', `[fish-core] QQ 语音段发送失败 (${channelId}: ${vErr})，降级为纯文本发送`);
						try {
							const textOnlySegs = buildFallbackTextSegs(true);
							const msgId = await this.channel.send(channelId, textOnlySegs);
							this.antiBan.recordOutboundSent({ chatType, targetId, bubbleCount: 1 });
							this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: cleanStoredText });
							this._noteDiag('outbound_sent', `${channelId}:msg=${msgId}:voice_text_fallback`);
							sentTexts.push(cleanStoredText);
							continue;
						} catch (fallbackErr) {
							err = fallbackErr;
						}
					}
					const firstKind = classifySendError(err);
					if (i === 0 && replyTo && (firstKind === 'permanent' || firstKind === 'unknown')) {
						this.log('warn', `[fish-core] 带 reply(${replyTo}) 发送失败 (${err?.message ?? err})，去掉引用段重试发送`);
						try {
							const noReplySegs = buildFallbackTextSegs(false);
							const msgId = await this.channel.send(channelId, noReplySegs);
							this.antiBan.recordOutboundSent({ chatType, targetId, bubbleCount: 1 });
							this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: workBubbles[i] });
							this._noteDiag('outbound_sent', `${channelId}:msg=${msgId}:no_reply_fallback`);
							sentTexts.push(workBubbles[i]);
							continue;
						} catch (retryErr) {
							err = retryErr;
						}
					}
					const kind = this.antiBan.recordSendFailure(err, { chatType, targetId });
					const msg = String(err instanceof Error ? err.message : err);
					this._noteDiag('outbound_error', `${channelId}:${kind}:${msg}`);
					this.log('warn', `[fish-core] QQ 发送气泡失败 (${channelId}, kind=${kind}): ${msg}`);
					if (kind === 'retry' && !this.antiBan.isTripped()) {
						this.outbox?.enqueue({ channelId, targetId, segs, text: workBubbles[i], error: msg });
					}
					return { sentCount: sentTexts.length, sentTexts, error: msg, errorKind: kind };
				}
			}
		} finally {
			if (typingShown) {
				await this.channel?.setTyping?.(targetId, 0);
			}
		}

		return { sentCount: sentTexts.length, sentTexts };
	}
}
