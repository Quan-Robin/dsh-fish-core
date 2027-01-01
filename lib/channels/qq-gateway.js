/**
 * qq-gateway.js —— QQ 私聊网关：防抖合并 + 白名单 + 限流/熔断 + S5 回复 + 反AI味门控 + 气泡慢速发送。
 */
import { existsSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { buildGroupAtTextSegments, buildRecordSegment, buildTextSegments, formatForwardNodes, normalizeMessageEvent, parseCqString, segmentsToText } from './onebot.js';
import { classifySendError, INVALID_REPLY, isOutboundErrorLeak, sanitizeGroupOutboundCommand, syncGroupBlocklistFile } from './anti-ban.js';
import { parseAfengVerdictReports } from './fish-shield.js';
import { runSlopGate, scoreSlop } from '../expression/slop-gate.js';
import { replyScope } from '../expression/repetition.js';
import { stripForSpeech } from '../media/voice.js';
import { splitIntoBubbles } from '../expression/splitter.js';
import { computeFourStageDelayMs } from '../expression/typing.js';
import { injectControlledTypo } from '../expression/typo.js';
import { extractStickerTagDirective } from '../media/stickers.js';
import { detectSignal, evolvePersonRelation } from '../affect/engine.js';
import { consumePendingWakeExcuse, decideResponseTiming } from '../respond/timing.js';
import { auditAndRepairConsistency, collectDayFactTriples } from '../life/audit.js';
import { recordShareFeedback } from '../life/draftbox.js';
import { forgottenThrough, retainedContent } from '../memory/raw-log.js';
import { downloadInboundMedia } from './media-fetch.js';
import { readQqVideo } from './qq-video.js';
import { detectGroupAddressee } from './addressee.js';
import { pickGroupReactionEmojiId } from './interject-controller.js';
import { resolveOrCreateQqPerson } from '../memory/db.js';
import { recordEvent } from '../memory/store.js';
import { beginGroupTurns, confirmGroupTurn, groupName, setGroupName, unavailableQuote, suppressGroupQuote, withdrawGroupMessage, groupRevision, rotateGroupHistory } from '../memory/group-turns.js';
import { declinesMemory } from '../memory/write-gate.js';
import { withoutReportedSpeech } from '../retrieval/segment.js';
import { declinesPlayfulReply, declinesSticker, isFocusedReply, requestsListening } from '../scene/compiler.js';
import { closeFollowup, followupBoundary, mentionsLoop, pickDueOpenLoop } from '../memory/open-loops.js';

const VOICE_PREFIX = /^\s*[\[［【(（]语音(?:消息|回复)?[\]］】)）]\s*[:：]?\s*(.+)$/s;
const hasS20 = text => scoreSlop(text).hits.some(hit => hit.code === 'S20');
const UNFINISHED = /(?:[，,、…\.]{1,3}|然后|但是|不过|而且|所以|就是|那个|还有|其实|等等|对了|我.{0,8}要去|我想说)$/;
const STOP_REPLY = /^(?:算了(?:吧)?|(?:先)?(?:别|不用|不要)(?:回(?:复)?|答|发)(?:我)?了|先不说了)[。！!~～]*$/;
const CORRECTION = /^(?!.*(?:[？?]|[吗呢]$))(?:不对[，,：:]\s*|(?:我)?(?:说错了|打错了|更正一下)[，,：:\s]*|不是[^，,。！？?\n]{1,18}[，,]\s*是)\S/;
const SUPPLEMENT = /^(?:补充(?:一下|一句)?[，,：:\s]|还有一点[，,：:\s]|忘了说[，,：:\s])\s*\S/;

function plainMessage(msg) {
	return msg.kind === 'message' && !msg.images?.length && !msg.records?.length && !msg.videos?.length &&
		!msg.forwards?.length && !msg.mentionedUsers?.length;
}

// 仅补接紧邻、同一人、同一话题的未答文字；问句、不同引用、混合群聊宁可独立处理。
function canContinue(entry, msg, now) {
	if (!entry || entry.isInterjectReply || entry.urgent || entry.messages.length >= 8 ||
		now - entry.firstAt > 15_000 || !entry.messages.every(m =>
			m.userId === msg.userId && m.replyId === msg.replyId && plainMessage(m))) return false;
	if (CORRECTION.test(msg.text) || SUPPLEMENT.test(msg.text)) return true;
	const last = entry.messages.at(-1);
	const fragment = CORRECTION.test(last.text) ? entry.messages.at(-2) : last;
	return !entry.dispatched && now - entry.lastAt <= 5000 && UNFINISHED.test(fragment?.text ?? '') &&
		/^[\p{Script=Han}\dA-Za-z]{1,12}$/u.test(msg.text) &&
		!/(?:吗|呢|嘛|怎么|什么|为何|为什么|能否|可以不|算了|不对)/.test(msg.text);
}

// 更正前的片段供本轮理解，不作为新的事实或正向样例。保留其他群友的原话。
function currentMessages(msgs) {
	const corrected = new Map();
	msgs.forEach((m, i) => {
		if (plainMessage(m) && CORRECTION.test(m.text)) corrected.set(m.userId, i);
	});
	return msgs.filter((m, i) => i >= (corrected.get(m.userId) ?? 0));
}

function joinMessages(msgs, isGroup) {
	return msgs.map(m => isGroup ? `${m.nickname || m.userId}: ${m.text}` : m.text).filter(Boolean).join('\n');
}

// 判断依据是消息到达时刻，不是排队或等模型结束的时刻。
function recentFeedback(msg, target, windowMs) {
	return target && msg._receivedAt >= target.at && msg._receivedAt - target.at <= windowMs;
}

const TEXT_PRAISE = /^(?:哈哈+笑死|好自然|真像真人|太真实|神吐槽|绝了)(?:我了|了|啊|呀|哈哈+)*[。！!~～]*$/u;
const PRAISE_TARGET = /^(?:你(?:刚才)?这句|你说得|你回得|这句)[，,\s]*/u;
const REJECT_SHARE = /^(?:别(?:再)?发(?:这个|分享|动态|草稿)|别(?:再)?推了|少发点|不感兴趣|(?:我)?对(?:这个|这条|你发的这个)不感兴趣)[啦啊了吧。！!~～]*$/u;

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
		onGroupName = null,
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
		this.onGroupName = typeof onGroupName === 'function' ? onGroupName : null;
		this.blocklistFilePath = blocklistFilePath;
		this.generateReplyFn = generateReplyFn;
		this.readVideo = readQqVideo;
		this.regenerateFn = regenerateFn;
		this.delayFn = delayFn;
		this.random = random;
		this.log = log;
		this.now = now;

		this.paused = false;
		this.stopped = false;
		this.inboundSeq = 0; // 同毫秒也能区分人工代回前后的入队消息
		this.buffers = new Map(); // channelId -> { timer, startedAt, messages: [], person, chatType, groupId }
		this.pendingInterjections = new Map(); // 尚在等待插话判断、未进入防抖队列的消息
		this.activeBatches = new Map(); // 同频道内上一轮可能仍在发送，下一轮已在生成
		this.channelGenChains = new Map(); // channelId -> Promise (生成阶段同频道串行)
		this.channelSendChains = new Map(); // channelId -> Promise (发送与落库阶段同频道串行，不阻塞后续生成排队)
		this.lastTurnByChannel = new Map(); // 正文回执和口吻反馈，不包含附图
		this.lastSentStickerByChannel = new Map(); // channelId -> { stickerId, msgId, userId, at, rated }
		this.lastSharedDraftByChannel = new Map(); // channelId -> { draftId, receipts, at, rated }
		this.lastBotGroupReply = new Map(); // groupId -> { at, targetUserId }
		this.groupMsgSeq = new Map(); // groupId -> monotonic inbound msg counter for drift tracking
		this.latestGroupThread = new Map(); // groupId -> latest thread hash
		this.groupForwardEvidence = new Map(); // 只保存同群入站转发在 quote_map 中的定位，不缓存正文。
		this.pokeCooldowns = new Map(); // userId -> lastHandledAtMs
		this.pendingRequests = new Map(); // flag -> normalized request event
		this.recentDetectorCmds = new Map(); // groupId -> Array<{ msgId, senderId, targetUin, isSelfTarget, at, consumed }>
		this.groupDelivery = { lastInboundAt: 0, lastIssue: null };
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

	// 只暴露运行时门槛与实际回执；不把在线、入站、已生成或已入队当作已发出。
	groupReplyState() {
		const qq = this.getConfig?.()?.qq ?? {};
		const allowed = [...new Set(Array.isArray(qq.groupAllowList) ? qq.groupAllowList.map(String) : [])]
			.filter(id => id && !this.antiBan.isGroupBlocked(id));
		const quiet = this.antiBan.isQuietHours();
		let reason = 'ready';
		if (!qq.enabled) reason = 'qq_disabled';
		else if (!qq.groupsEnabled) reason = 'group_disabled';
		else if (this.antiBan.isTripped()) reason = 'circuit_breaker_tripped';
		else if (this.paused) reason = 'paused';
		else if (this.stopped || !this.channel?.connected) reason = 'offline';
		else if (!qq.allGroups && !allowed.length) reason = 'no_allowed_group';
		else if (!qq.allGroups && allowed.every(id => this.antiBan.isGroupMuted(id))) reason = 'group_muted';
		else if (quiet) reason = 'quiet_hours';
		else if (this.antiBan.status().globalLastHourCount >= Math.max(5, Number(qq.rateLimitGlobalPerHour ?? 300))) reason = 'global_rate_limit';
		else if (!qq.allGroups && allowed.every(id => !this.antiBan.checkOutboundAllowed({ chatType: 'group', targetId: id }).allow)) reason = 'group_rate_limit';
		return {
			reason, quiet, quietEnd: qq.quietHours?.endHour ?? 7,
			masterExempt: Boolean(qq.masterQqUin && qq.quietHours?.allowMaster !== false),
			allowedCount: qq.allGroups ? null : allowed.length,
			lastSentAt: this.antiBan.lastGroupSentAt || 0,
			...this.groupDelivery
		};
	}

	_noteGroupIssue(reason) {
		this.groupDelivery.lastIssue = { at: this.now(), reason: String(reason).split(':')[0] };
	}

	diagnostics() {
		return {
			lastInboundAt: this._diag.lastInboundAt,
			lastOutboundAt: this._diag.lastOutboundAt,
			lastError: this._diag.lastError,
			recent: [...this._diag.recent],
			bufferedChannels: [...this.buffers.keys()],
			recentMutes: this.antiBan?.status?.()?.recentMutes ?? []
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
			if (!this.antiBan.checkPrivateTarget(uid, this.channel).allow) continue;
			const rows = await this.channel.fetchFriendHistory(uid, count);
			if (this.stopped) break;
			const current = this.getConfig()?.qq ?? {};
			if (current.offlineSyncOnConnect === false || !this.antiBan.checkPrivateTarget(uid, this.channel).allow) continue;
			const channelId = `private:${uid}`;
			const cutoff = this._historyCutoff(uid);
			// 截断的历史可能从助手回复开始。与旧日志恢复一致，看到入站依据后才允许保留回复。
			let ownerId, optedOut = true;
			const history = (Array.isArray(rows) ? rows : []).filter(r => !cutoff || Number(r?.time) * 1000 > cutoff)
				.map(r => normalizeMessageEvent({ post_type: 'message', message_type: 'private', sub_type: 'friend', ...r }, { selfId: this.channel?.selfId ?? '' }))
				.filter(ev => ev?.messageId && ev.text).sort((a, b) => a.timeMs - b.timeMs);
			for (const ev of history) {
				const isSelf = ev.userId === String(this.channel?.selfId ?? '');
				if (!isSelf && ev.userId !== uid) continue;
				const dup = this._readQuote(channelId, ev.messageId);
				// 重连收到的语音占位符没有本地转写，不能覆盖已判定的拒记。
				if (!isSelf) optedOut = dup?.text === '[本轮不记忆]' || retainedContent('user', ev.text) === '[本轮不记忆]';
				if (dup) continue;
				if (!ownerId) {
					const person = resolveOrCreateQqPerson(this.db, { qqUin: uid, masterQqUin: current.masterQqUin, now: this.now() });
					ownerId = `user:${person.canonical_id}`;
				}
				const role = isSelf ? 'assistant' : 'user';
				const content = retainedContent(role, ev.text, optedOut);
				this.recordQuote({ channelId, msgId: ev.messageId, senderId: ev.userId, isSelf: isSelf ? 1 : 0, text: content });
				recordEvent(this.db, { sessionId: channelId, channelId, ownerId, role, content, msgId: ev.messageId, now: ev.timeMs });
				synced += 1;
			}
		}
		return { synced };
	}

	/** 发送收藏动画表情（独立消息，不与文字混发）。 */
	async sendCustomFaceBubble(channelId, targetId, emojiId, { isMaster = false, replyTo = '' } = {}) {
		const rate = this.antiBan.checkOutboundAllowed({ targetId, bubbleCount: 1, isMaster });
		if (!rate.allow) return { sent: false, blockedReason: rate.reason };
		const blockedReason = this._privateBlockReason(null, channelId, targetId);
		if (blockedReason) return { sent: false, blockedReason };
		const msgId = await this.channel.sendCustomFace(targetId, emojiId, replyTo || undefined);
		this.antiBan.recordOutboundSent({ targetId, bubbleCount: 1 });
		this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: '[动画表情]' });
		return { sent: true, msgId };
	}

	/** 发送本地鲸鱼娘表情包（image sub_type=1，独立气泡发送）。 */
	async sendStickerBubble(channelId, targetId, sticker, { chatType = 'private', isMaster = false, replyTo = '', directiveTag = '' } = {}, entry = null) {
		const blockedReason = chatType === 'group' ? this._groupBatchBlockReason(entry, targetId)
			: this._privateBlockReason(entry, channelId, targetId);
		if (blockedReason) return { sent: false, blockedReason };
		if (this.stopped) return { sent: false, blockedReason: 'stopped' };
		if (!this.stickerStore || !sticker?.id) return { sent: false, blockedReason: 'no_sticker_store' };
		const img = this.stickerStore.readImage(sticker.id);
		if (!img.ok || !img.base64) return { sent: false, blockedReason: img.error || 'sticker_read_failed' };
		const rate = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: 1, isMaster });
		if (!rate.allow) return { sent: false, blockedReason: rate.reason };
		const data = { file: `base64://${img.base64}`, sub_type: 1, summary: `[${sticker.title || sticker.id}]` };
		const segs = replyTo ? [{ type: 'reply', data: { id: String(replyTo) } }, { type: 'image', data }] : [{ type: 'image', data }];
		const msgId = await this.channel.send(channelId, segs);
		if (!String(msgId ?? '').trim()) return { sent: false, blockedReason: 'delivery_unconfirmed' };
		if (this.stopped || entry?.forgotten) return { sent: Boolean(msgId), msgId, stickerId: sticker.id };
		this.stickerStore._recordSent?.(channelId, sticker.id, this.now(), this.db, { directiveTag });
		this.lastSentStickerByChannel.delete(channelId);
		this.antiBan.recordOutboundSent({ chatType, targetId, bubbleCount: 1, msgId });
		this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: retainedContent('assistant', `[表情包:${sticker.title || sticker.id}]`, entry?.optOut) });
		return { sent: true, msgId, stickerId: sticker.id };
	}

	stop() {
		this.stopped = true;
		this._cancelAllReplies();
		this.outbox?.stop?.();
	}

	_historyCutoff(uid) {
		const stored = this.db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ?').get(String(uid));
		const owner = `user:${stored?.canonical_id || 'qq_' + uid}`;
		return forgottenThrough(this.db, owner);
	}

	forgetPrivateContact(uid) {
		const channelId = `private:${uid}`;
		for (const batch of this.activeBatches.get(channelId) ?? []) batch.forgotten = true;
		this._cancelReplies(channelId);
		this.lastTurnByChannel.delete(channelId);
		this.lastSentStickerByChannel.delete(channelId);
		this.lastSharedDraftByChannel.delete(channelId);
		this.antiBan?.recentSent?.delete(channelId);
	}

	setPaused(value) {
		this.paused = Boolean(value);
		if (this.paused) this._cancelAllReplies();
	}

	_cancelAllReplies() {
		for (const id of new Set([...this.pendingInterjections.keys(), ...this.buffers.keys(), ...this.activeBatches.keys()])) this._cancelReplies(id);
	}

	_cancelReplies(channelId, matches = () => true, wholeBatchOnly = false) {
		let cancelled = false;
		const pending = this.pendingInterjections.get(channelId);
		if (pending && matches(pending, { isInterjectReply: true })) {
			pending._interjectCancelled = true;
			this.pendingInterjections.delete(channelId);
			cancelled = true;
		}
		const buf = this.buffers.get(channelId);
		if (buf) {
			const kept = buf.messages.filter(m => !matches(m, buf));
			if (kept.length < buf.messages.length) {
				cancelled = true;
				if (!kept.length) {
					if (buf.timer) clearTimeout(buf.timer);
					this.buffers.delete(channelId);
				} else {
					buf.messages = kept;
					buf.person = kept.at(-1)._person;
					buf.isMaster = kept.at(-1)._isMaster;
				}
			}
		}
		for (const entry of this.activeBatches.get(channelId) ?? []) {
			if (entry.cancelled) continue;
			const match = m => matches(m, entry);
			// 已生成的混合回复不能拆开。明确撤回时宁可不发；普通“算了”不能替其他人取消。
			if (wholeBatchOnly ? entry.messages.every(match) : entry.messages.some(match)) {
				entry.cancel();
				cancelled = true;
			}
		}
		return cancelled;
	}

	_waitForReply(ms, entry) {
		const delay = this.delayFn(ms);
		return entry?.interrupted ? Promise.race([delay, entry.interrupted]) : delay;
	}

	// OneBot 的 message_sent 可能先于发送 API 的回执到达。只按消息 ID 核对，不猜测同文一定是回显。
	async _submitReply(entry, submit) {
		if (!entry) return submit();
		entry.dispatched = true;
		const echoes = entry.earlyEchoes = new Map();
		try {
			const result = await submit();
			const id = String((typeof result === 'object' ? result?.msgId : result) ?? '').trim();
			if (id) (entry.receipts ??= new Set()).add(id);
			return result;
		} finally {
			entry.earlyEchoes = null;
			if (!this.stopped && !entry.forgotten && !entry.optOut) {
				for (const [id, { msg, through }] of echoes) {
					if (entry.receipts?.has(id)) continue;
					// 回显记账错误不能覆盖已取得的回执，更不能触发发送重试。
					try { this._manualEcho(msg, through); }
					catch (err) { this.log('warn', `[fish-core] QQ 人工回显记账失败: ${err?.message ?? err}`); }
				}
			}
		}
	}

	_manualEcho(msg, through = this.inboundSeq) {
		if (unavailableQuote(this.db, msg.channelId, msg.messageId, this.now())) return { accepted: false, reason: 'withdrawn' };
		this._cancelReplies(msg.channelId, m => m._seq <= through, true);
		const qqCfg = this.getConfig?.()?.qq ?? {};
		const isGroupEcho = msg.chatType === 'group' || String(msg.channelId || '').startsWith('group:');
		if (!isGroupEcho && msg.timeMs <= this._historyCutoff(msg.targetId)) return { accepted: false, reason: 'forgotten' };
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

	recordQuote({ channelId, msgId, senderId = '', isSelf = 0, text = '' }) {
		if (!channelId || !msgId) return;
		text = retainedContent(isSelf ? 'assistant' : 'user', text);
		if (text === '[本轮不记忆]') suppressGroupQuote(this.db, channelId, msgId, this.now());
		this.db.prepare(`
			INSERT OR REPLACE INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(String(channelId), String(msgId), String(senderId), isSelf ? 1 : 0, String(text).slice(0, 1200), this.now());
	}

	_rememberForwardEvidence({ channelId, messageId }, parts) {
		const local = this._readQuote(channelId, messageId);
		if (!local || local.is_self) return;
		for (const [id, block] of parts) {
			const start = local.text.indexOf(block);
			if (start < 0) continue;
			const key = JSON.stringify([channelId, id]);
			this.groupForwardEvidence.delete(key);
			this.groupForwardEvidence.set(key, { messageId, at: local.created_at, start, end: start + block.length });
		}
		while (this.groupForwardEvidence.size > 512) this.groupForwardEvidence.delete(this.groupForwardEvidence.keys().next().value);
	}

	_localForward(channelId, id) {
		const ref = this.groupForwardEvidence.get(JSON.stringify([channelId, id]));
		const now = this.now();
		if (!ref || ref.at > now || now - ref.at > 86_400_000 || unavailableQuote(this.db, channelId, ref.messageId, now)) return '';
		const row = this._readQuote(channelId, ref.messageId);
		if (!row || row.is_self || row.created_at !== ref.at || row.text.length < ref.end) return '';
		return `引用消息: 【合并转发记录】\n${row.text.slice(ref.start, ref.end).slice(0, 880)}`;
	}

	async expandForwards(forwards, { maxForwards = 2, maxDepth = 2, depth = 0, parts = null } = {}) {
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
					{ maxForwards: 1, maxDepth, depth: depth + 1, parts }
				);
				if (nested.expandedText) {
					blockText = `${blockText}\n${'  '.repeat(depth + 1)}[嵌套转发]\n${nested.expandedText}`;
					totalNodes += nested.totalNodes;
				}
			}
			if (fw.id) parts?.set(fw.id, blockText);
			blocks.push(blockText);
		}
		return {
			expandedText: blocks.join('\n---\n'),
			images,
			totalNodes
		};
	}

	_readQuote(channelId, msgId) {
		const row = this.db.prepare('SELECT sender_id, is_self, text, created_at FROM quote_map WHERE channel_id = ? AND msg_id = ?')
			.get(String(channelId), String(msgId));
		// 旧版可能已缓存拒记原文，只处理读出的副本，不改写历史库。
		if (row && !row.is_self) row.text = retainedContent('user', row.text);
		return row;
	}

	async resolveQuoteText(channelId, replyId) {
		if (!replyId) return '';
		const local = this._readQuote(channelId, replyId);
		// 本地遮蔽占位只表示发生了引用，不允许因此穿透拒记标记回源。
		if (local?.text === '[本轮不记忆]') return `${local.is_self ? '我刚才说' : '对方说'}: [本轮不记忆]`;
		if (unavailableQuote(this.db, channelId, replyId, this.now())) return '';
		if (local) {
			return `${local.is_self ? '我刚才说' : '对方说'}: ${local.text}`;
		}
		let remote;
		try { remote = await this.channel?.getMessage?.(replyId); } catch { return ''; }
		// get_msg 只按消息号查；先验分区，未证实前也不能展开转发或取媒体。
		if (!remote || unavailableQuote(this.db, channelId, replyId, this.now())) return '';
		const segments = Array.isArray(remote.message) && remote.message.length
			? remote.message
			: parseCqString(typeof remote.message === 'string' && remote.message.trim() ? remote.message : remote.raw_message ?? '');
		const parsed = segmentsToText(segments, { selfId: String(this.channel?.selfId ?? '') });
		// 旧桥接返回裸段时只给固定占位或本群本地原件。不能用远端正文、内联内容或再次拉取。
		if (channelId.startsWith('group:') && segments.length === 1 &&
			['message_id', 'message_type', 'group_id', 'target_id', 'user_id'].every(k => remote[k] == null)) {
			if (segments[0]?.type === 'video') return '引用消息: 【视频】';
			const fw = parsed.forwards[0];
			return fw?.id && !fw.content ? this._localForward(channelId, fw.id) : '';
		}
		if (String(remote.message_id ?? '') !== String(replyId)) return '';
		if (channelId.startsWith('group:')) {
			if (remote.message_type !== 'group' || !remote.group_id || `group:${remote.group_id}` !== channelId) return '';
		} else if (!channelId.startsWith('private:') || remote.message_type !== 'private' || remote.group_id ||
			`private:${String(remote.user_id) === String(this.channel?.selfId) ? remote.target_id : remote.user_id}` !== channelId) return '';
		if (remote?.raw_message || remote?.message) {
			if (channelId.startsWith('private:')) {
				const cutoff = this._historyCutoff(channelId.slice(8));
				if (cutoff && !(Number(remote.time) * 1000 > cutoff)) return '';
			}
			let quoteBody = parsed.text;
			if (parsed.forwards.length > 0) {
				const fwRes = await this.expandForwards(parsed.forwards, { maxForwards: 1 });
				if (fwRes.expandedText) {
					quoteBody = quoteBody.replace(/【合并转发】/, `【合并转发记录】\n${fwRes.expandedText}`);
				}
			}
			if (quoteBody && !unavailableQuote(this.db, channelId, replyId, this.now())) return `引用消息: ${retainedContent('user', quoteBody).slice(0, 900)}`;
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
			const saved = last && this._canLearnMessage(msg) && (!msg.replyId || last.receipts?.has(msg.replyId)) &&
				this._praiseReply(last);
			await this.sendDirectText(msg.channelId, msg.targetId,
				saved ? '记下啦 刚才那种口吻我留作样本' : '这次没有新记下的口吻样本', { isMaster: true });
			return true;
		}

		if (!check.isMaster) return false;

		if (cmd === '/鱼 暂停') {
			this.setPaused(true);
			const pauseHint = msg.chatType === 'group'
				? '好，QQ 自动回复先暂停了，随时在群里 @我 发 /鱼 继续（或私聊发 /鱼 继续）叫我'
				: '好，QQ 自动回复先暂停了，随时发 `/鱼 继续` 叫我';
			await this.sendDirectText(msg.channelId, msg.targetId, pauseHint, { isMaster: true });
			return true;
		}
		if (cmd === '/鱼 继续') {
			this.setPaused(false);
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
				this._cancelReplies(`group:${gid}`);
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
				const missHint = msg.chatType === 'group'
					? '请先 @对方 或引用对方消息后再发 /鱼 屏蔽鱼（也可私聊发给我）'
					: '请指定目标 QQ 号、@对方或引用对方消息后再发 `/鱼 屏蔽鱼`';
				await this.sendDirectText(msg.channelId, msg.targetId, missHint, { isMaster: true, chatType: msg.chatType });
				return true;
			}
			const cleanReason = arg.replace(targetUid, '').replace(/@\S+/g, '').trim() || '主人手动屏蔽其他鱼';
			const res = this.fishShield.shieldManual(targetUid, { groupId: msg.groupId || '', reason: cleanReason });
			if (res.ok) {
				this.groupLearner?.purgeUser?.(targetUid);
				this._cancelReplies(msg.channelId, m => m.userId === targetUid);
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
		if (this.stopped) return { accepted: false, reason: 'stopped' };
		const msg = normalizeMessageEvent(rawEvent, { selfId: this.channel?.selfId ?? '' });
		if (!msg) return { accepted: false, reason: 'non_message' };
		if (this.onGroupName && msg.groupId) {
			const rawGname = String(rawEvent?.group_name ?? rawEvent?.name_new ?? '').trim();
			if (rawGname && rawGname !== String(msg.groupId)) {
				try { this.onGroupName(String(msg.groupId), rawGname); } catch { /* ignore */ }
			}
		}

		// 1) 对方/群撤回消息：缓冲内剔除原文，生成后则作废依赖它的待发回复
		if (msg.kind === 'friend_recall' || msg.kind === 'group_recall') {
			if (!msg.messageId) return { accepted: false, reason: 'missing_message_id' };
			const affected = msg.kind === 'group_recall'
				? withdrawGroupMessage(this.db, msg.channelId, msg.messageId, this.now()) : new Set([msg.messageId]);
			this._cancelReplies(msg.channelId, (m, batch) => {
				const matched = affected.has(m.messageId) || affected.has(m.replyId) || batch.parents?.some(id => affected.has(id)) ||
					batch.contextIds?.some(id => affected.has(id));
				if (matched && batch.cancel && msg.kind === 'group_recall') batch.withdrawn = true;
				return matched;
			});
			if (msg.kind === 'group_recall') {
				const prev = this.lastTurnByChannel.get(msg.channelId);
				if (prev && [...affected].some(id => prev.receipts?.has(id))) this.lastTurnByChannel.delete(msg.channelId);
				this.groupLearner?.withdrawMessages?.(msg.channelId, affected);
				for (const mid of affected) this.pipeline?.groupSocial?.remove(msg.channelId.slice(6), mid);
				this.pipeline?.clearXrays?.({ groupId: msg.channelId.slice(6) });
			} else this.db.prepare('DELETE FROM quote_map WHERE channel_id = ? AND msg_id = ?').run(msg.channelId, msg.messageId);
			return { accepted: true, handledRecall: true };
		}

		// 2) 群禁言通知（针对本账号）：仅自动静默该群、保存现场快照并清掉待发队列
		if (msg.kind === 'group_ban') {
			if (msg.targetsSelf) {
				if (msg.subType === 'ban') {
					const botChain = this.antiBan.getGroupBotChainStatus?.(msg.groupId) ?? null;
					const sentLast10s = this.antiBan.getGroupSentCountInWindow?.(msg.groupId, 10_000) ?? 0;
					const recentTexts = (this.antiBan.recentSent?.get(msg.channelId) ?? []).slice(-3).map((x) => String(x?.norm || '').slice(0, 40));
					this.antiBan.recordGroupMuteSnapshot?.({
						at: this.now(),
						groupId: msg.groupId,
						durationSec: Number(msg.duration) || 0,
						operatorId: String(msg.operatorId || ''),
						sentLast10s,
						botChain,
						recentTexts
					});
					this.antiBan.markGroupMuted(msg.groupId, msg.duration, {
						operatorId: String(msg.operatorId || ''),
						reason: 'group_ban_notice',
						manual: false
					});
					this.antiBan.markGroupAwaitingHumanAfterMute?.(msg.groupId);
					this.log('warn', `[fish-core] 群 ${msg.groupId} 被禁言 ${msg.duration}s (操作人=${msg.operatorId || '未知'} | 近10s发包=${sentLast10s} | 非真人链=${botChain?.consecutiveNonHuman ?? 0})，解禁后需等待真人发言再恢复主动插话`);
					this._cancelReplies(msg.channelId);
				} else if (msg.subType === 'lift_ban') {
					this.antiBan.clearGroupMute(msg.groupId);
					this.log('info', `[fish-core] 群 ${msg.groupId} 收到解除禁言通知，已恢复接收`);
				}
			}
			return { accepted: true, handledGroupBan: true };
		}

		if (msg.kind === 'bot_offline') {
			this.setPaused(true);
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
			try {
				if ((msg.kind === 'group_msg_emoji_like' || msg.kind === 'essence') && msg.groupId && msg.messageId) {
					const qRow = this.db.prepare('SELECT is_self FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(`group:${msg.groupId}`, String(msg.messageId));
					if (qRow?.is_self === 1) {
						this.interjectController?.noteSocialUptake?.(msg.groupId, {
							positive: true,
							weight: msg.kind === 'essence' ? 1.5 : 0.75
						});
					}
				} else if (msg.kind === 'group_card' && msg.groupId && msg.userId) {
					const p = this.db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ?').get(String(msg.userId));
					if (p) setGroupName(this.db, msg.groupId, `user:${p.canonical_id}`, msg.cardNew, this.now());
				}
			} catch { /* ignore notice side-effect errors */ }
			return { accepted: true, noticeKind: msg.kind };
		}

		// 3) 对方正在输入（friend_input_status）：存在私聊防抖缓冲时适度顺延定时器，等对方说完再回
		if (msg.kind === 'friend_input_status') {
			const buf = this.buffers.get(msg.channelId);
			if (buf && msg.status === 1 && buf.timer) {
				const qqCfg = this.getConfig?.()?.qq ?? {};
				const extendMs = Math.max(500, Number(qqCfg.typingExtendMs ?? 2200));
				const maxCap = Math.min(Number(qqCfg.maxTypingDebounceMs ?? 8000), Number(qqCfg.maxCoalesceWaitMs ?? Infinity));
				const now = this.now();
				const dueAt = Math.min(now + extendMs, buf.firstAt + maxCap);
				if (dueAt > now && dueAt > buf.dueAt) {
					clearTimeout(buf.timer);
					buf.dueAt = dueAt;
					const delay = dueAt - now;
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
			for (const batch of this.activeBatches.get(msg.channelId) ?? []) {
				if (batch.receipts?.has(msg.messageId)) return { accepted: false, reason: 'own_plugin_echo' };
				if (msg.messageId && batch.earlyEchoes) {
					if (!batch.earlyEchoes.has(msg.messageId)) {
						batch.earlyEchoes.set(msg.messageId, { msg, through: this.inboundSeq });
					}
					return { accepted: true, pendingReceipt: true };
				}
			}
			return this._manualEcho(msg);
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

		let check = this.antiBan.checkInboundAllowed(msg, {
			isFriendFn: (uid) => (typeof this.channel?.isFriend === 'function' ? this.channel.isFriend(uid) : true)
		});
		if (!check.allow && check.reason === 'group_muted') {
			const unmuted = await this._tryProbeAutoUnmuteOnHumanAt(msg);
			if (unmuted) {
				check = this.antiBan.checkInboundAllowed(msg, {
					isFriendFn: (uid) => (typeof this.channel?.isFriend === 'function' ? this.channel.isFriend(uid) : true)
				});
			}
		}
		if (!check.allow) {
			this._noteDiag('inbound_dropped', `${msg.channelId}:${check.reason}`);
			if (check.reason === 'not_friend' || check.reason === 'not_in_private_allowlist') {
				this._warnOncePerMin(`drop:${check.reason}:${msg.userId}`, `[fish-core] QQ 入站被拦截 (${msg.channelId}): ${check.reason}`);
			}
			return { accepted: false, reason: check.reason };
		}
		if (msg.chatType === 'group') this.groupDelivery.lastInboundAt = this.now();
		this._noteDiag('inbound_accepted', `${msg.channelId}:${msg.userId}`);
		msg._receivedAt = this.now();
		const ingestCutoff = msg.chatType === 'private' ? this._historyCutoff(msg.userId) : 0;

		// 若消息含 QQ 语音段且本地 STT 就绪，先转录补充正文（失败保留占位，绝不中断事件流水）
		if (Array.isArray(msg.records) && msg.records.length > 0 && this.voiceManager?.readyFor?.('stt')) {
			const transcripts = [];
			let voiceSecEst = 0;
			for (const rec of msg.records.slice(0, 2)) {
				const audioBytes = await this.voiceManager.fetchQqRecord(this.channel, rec);
				if (audioBytes) {
					const sttText = await this.voiceManager.transcribe(audioBytes);
					const byBytes = audioBytes.length > 0 ? audioBytes.length / 2000 : 0;
					const byText = sttText ? [...String(sttText)].length / 4.5 : 0;
					voiceSecEst += Math.max(1, Math.min(30, Math.max(byBytes, byText)));
					if (sttText) transcripts.push(sttText);
				}
			}
			if (voiceSecEst > 0) msg._voiceSeconds = Math.min(30, voiceSecEst);
			if (transcripts.length > 0) {
				msg.text = `${msg.text}（语音内容：${transcripts.join('；')}）`.trim();
			}
		}

		// 若消息含 QQ 合并转发段，主动拉取并展开嵌套节点正文（同时保留 forwardIds 供工具二次查看）
		let forwardParts;
		if (Array.isArray(msg.forwards) && msg.forwards.length > 0) {
			msg.forwardIds = msg.forwards.map((f) => f?.id).filter(Boolean);
			if (msg.chatType === 'group' && msg.messageId) forwardParts = new Map();
			const fwRes = await this.expandForwards(msg.forwards, { parts: forwardParts });
			msg._forwardNodes = Number(fwRes.totalNodes) || msg.forwards.length;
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
		if (msg.chatType === 'private') {
			if (this.stopped || ingestCutoff !== this._historyCutoff(msg.userId)) return { accepted: false, reason: 'forgotten' };
			check = this.antiBan.checkPrivateTarget(msg.userId, this.channel);
			if (!check.allow) return { accepted: false, reason: check.reason };
		}
		const groupMessage = msg.chatType === 'group';
		if (groupMessage && unavailableQuote(this.db, msg.channelId, msg.messageId, this.now())) {
			return { accepted: false, reason: 'withdrawn' };
		}
		const person = resolveOrCreateQqPerson(this.db, {
			qqUin: msg.userId,
			nickname: groupMessage ? String(rawEvent.sender?.nickname || '') : msg.nickname,
			masterQqUin: qqCfg.masterQqUin,
			now: this.now()
		});
		const ownerId = `user:${person.canonical_id}`;
		if (groupMessage) {
			if (msg.nickname || rawEvent.sender?.card === '') setGroupName(this.db, msg.groupId, ownerId, msg.nickname, this.now());
			// SQLite 返回的是本次查询的副本；账户名和其他群的名片均不随之变化。
			person.display_name = msg.nickname = groupName(this.db, msg.groupId, ownerId);
		}

		this.recordQuote({
			channelId: msg.channelId,
			msgId: msg.messageId,
			senderId: msg.userId,
			isSelf: 0,
			text: msg.text
		});

		if (forwardParts?.size) this._rememberForwardEvidence(msg, forwardParts);
		// 普通文字同步入队，避免同一批次的撤回通知先于无意义的 await 返回。
		if (/\/(?:鱼|夸)/.test(msg.text) && await this.handleCommand(msg, check)) {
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
		const originalMessage = !declinesMemory(msg.text) && !msg.forwards?.length && !msg.senderIsBot;
		let shielded = false;
		if (msg.chatType === 'group' && (this.fishShield || this.groupLearner)) {
			if (this.fishShield?.isAfengAssistant?.({ userId: msg.userId, nickname: msg.nickname, groupId: msg.groupId })) {
				let replySenderId = '';
				let quotedCommand = null;
				const groupCmds = (this.recentDetectorCmds.get(msg.groupId) ?? [])
					.filter((c) => ingestTs - c.at <= 3 * 60_000);
				if (msg.replyId) {
					const replyIdStr = String(msg.replyId);
					quotedCommand = groupCmds.find((c) => c.msgId && c.msgId === replyIdStr) ?? null;
					const qRow = this._readQuote(msg.channelId, replyIdStr);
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
				msgId: msg.messageId,
				now: ingestTs
			});
			// 合并转发记录包含他人言论，不把转发正文误采样进转发者本人单人语言习惯池
			shielded = Boolean(shieldRes?.shielded);
			msg._shielded = shielded;
			const chainKind = this.fishShield?.classifyChainIdentity?.(msg.userId, {
				senderIsBot: msg.senderIsBot,
				isMaster: check.isMaster
			}) ?? (msg.senderIsBot ? 'bot' : 'human');
			msg._chainKind = chainKind;
			msg._isConfirmedHuman = chainKind === 'human';
			this.antiBan.recordGroupChainEvent?.(msg.groupId, {
				isHuman: chainKind === 'human',
				userId: msg.userId,
				kind: chainKind,
				at: ingestTs
			});
			if (originalMessage) {
				this.groupLearner?.observe({
					chatType: 'group',
					msgId: msg.messageId,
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
				let quotedSelfForShield = false;
				if (msg.replyId) {
					try {
						const qSelf = this.db.prepare('SELECT is_self FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(msg.channelId, msg.replyId);
						quotedSelfForShield = qSelf?.is_self === 1;
					} catch { /* ignore */ }
				}
				const directAtOrQuoteSelf = Boolean(msg.mentioned || quotedSelfForShield);
				const hardBlock = this.fishShield?.shouldBlockDirectReply?.(msg.userId, {
					senderIsBot: msg.senderIsBot,
					shieldRes
				}) ?? true;
				if (hardBlock || !directAtOrQuoteSelf) {
					this._noteDiag('inbound_dropped', `${msg.channelId}:bot_shielded:${msg.userId}`);
					if (msg.mentioned || msg.replyId) {
						this._warnOncePerMin(`shield-drop:${msg.userId}`, `[fish-core] 已忽略被屏蔽账号 ${msg.userId} (${msg.nickname || '无名'}) 的 @/引用消息（原因：${shieldRes.reason || 'bot_shielded'}；如属误封可在防污染面板解除屏蔽）`);
					}
					return {
						accepted: false,
						reason: 'bot_shielded',
						shieldSource: shieldRes.source,
						newlyShielded: Boolean(shieldRes.newlyShielded)
					};
				}
				this._warnOncePerMin(`shield-soft-pass:${msg.userId}`, `[fish-core] 软屏蔽账号 ${msg.userId} (${msg.nickname || '无名'}) 直接 @/引用小鱼：仅隔离学习、正常回复（原因：${shieldRes.reason || 'auto'}）`);
			}
		} else if (msg.chatType === 'private' && this.groupLearner && originalMessage) {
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

		msg._eventId = recordEvent(this.db, {
			dataDir: this.dataDir,
			sessionId: msg.channelId,
			channelId: msg.channelId,
			ownerId,
			role: 'user',
			content: msg.text,
			msgId: msg.messageId,
			now: ingestTs
		});
		this.antiBan.markTopicStale(msg.channelId);
		this.proactive?.markUserReplied?.(msg.channelId);
		if (msg.chatType === 'group' && originalMessage && !shielded && this.getConfig?.()?.media?.stickers?.collectInbound !== false && msg.images?.length && this.stickerStore?.collectInboundSticker) {
			const netCfg = this.getConfig?.()?.network ?? {};
			for (const img of msg.images.filter(img => img.sticker === true).slice(0, 2)) {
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
					} else if (img?.url || img?.file) {
						void downloadInboundMedia(img, { channel: this.channel, kind: 'image', networkCfg: netCfg, maxBytes: 4 * 1024 * 1024, timeoutMs: 8000 })
							.then((res) => {
								if (res?.ok && Buffer.isBuffer(res.bytes) && !this.stopped && !this.fishShield?.isShielded?.(msg.userId)) {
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
		let calledByName = false;
		let quotedBot = false;
		if (msg.chatType === 'group') {
			const nextGroupSeq = (this.groupMsgSeq.get(msg.groupId) || 0) + 1;
			this.groupMsgSeq.set(msg.groupId, nextGroupSeq);
			msg._groupSeq = nextGroupSeq;
			const tryEmojiLike = (emojiId) => {
				if (this.paused || this.antiBan.isTripped() || this.antiBan.isQuietHours({ isMaster: check.isMaster }) || qqCfg.groupEmojiLike === false || !msg.messageId || typeof this.channel?.setMsgEmojiLike !== 'function') return false;
				void Promise.resolve(this.channel.setMsgEmojiLike(msg.messageId, emojiId)).catch(() => {});
				return true;
			};
			let quotedOther = false, quotedSender = '', replyToName = '';
			if (msg.replyId) {
				const qRow = this.db.prepare('SELECT is_self, sender_id FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(msg.channelId, msg.replyId);
				quotedSender = qRow?.sender_id || '';
				if (qRow?.is_self === 1) quotedBot = true;
				else if (qRow?.is_self === 0) quotedOther = true;
				if (quotedSender) {
					try {
						const qp = this.db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ? LIMIT 1').get(String(quotedSender));
						replyToName = qp ? groupName(this.db, msg.groupId, `user:${qp.canonical_id}`) : '';
					} catch { /* ignore */ }
				}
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
			// Observe even explicit peer turns before returning. Continuity alone must not override a side thread.
			const social = originalMessage && !shielded && this.pipeline?.groupSocial?.observe(msg, {
				now: ingestTs,
				ownerId,
				quotedSender,
				senderName: person?.display_name || msg.nickname || '',
				replyToName,
				cfg: this.getConfig?.()?.groupSocial,
				target: addressee.reason === 'followup_continuity' ? 'broadcast' : addressee.target
			});
			msg._threadId = social?.thread || '';
			if (msg._threadId) this.latestGroupThread.set(msg.groupId, msg._threadId);
			if (originalMessage && !shielded) {
				this.interjectController?.noteGroupMessageObserved?.(msg.groupId, {
					isBot: false,
					repliesToBot: Boolean(quotedBot || addressee.reason === 'followup_continuity'),
					mentionsBot: Boolean(msg.mentioned || addressee.reason === 'name_called'),
					threadId: msg._threadId,
					speakerName: person?.display_name || msg.nickname || ''
				});
			}
			if (social?.pileOn) this._cancelReplies(msg.channelId, (_, b) => b.isInterjectReply && !b.dispatched);
			if (addressee.target === 'peer') {
				return { accepted: false, reason: 'group_addressed_other' };
			}
			if (social?.peer) return { accepted: false, reason: 'group_peer_thread' };
			if (social?.pileOn && !social.direct) return { accepted: false, reason: 'group_pile_on' };
			if (addressee.reason === 'terminal_reaction_yield') {
				const emojiLiked = tryEmojiLike(pickGroupReactionEmojiId(msg.text));
				return { accepted: false, reason: 'terminal_reaction_yield', emojiLiked };
			}
			const directlyAddressed = addressee.target === 'bot' && (addressee.reason !== 'followup_continuity' || !mentionOnly);
			calledByName = addressee.reason === 'name_called';
			const chainStatus = this.antiBan.getGroupBotChainStatus?.(msg.groupId, ingestTs);
			if (chainStatus?.brake && !(msg._isConfirmedHuman && (msg.mentioned || quotedBot))) {
				this._warnOncePerMin(`bot-chain-brake:${msg.groupId}`, `[fish-core] 群 ${msg.groupId} 连续非真人消息已达 ${chainStatus.consecutiveNonHuman} 条，触发防指数禁言刹车（仅放行确认真人的直接 @/引用）`);
				return { accepted: false, reason: 'bot_chain_brake' };
			}
			if (!directlyAddressed) {
				if (chainStatus?.awaitingHumanAfterMute) {
					return { accepted: false, reason: 'awaiting_human_after_mute' };
				}
				if (chainStatus?.warn && !msg._isConfirmedHuman) {
					return { accepted: false, reason: 'bot_chain_warn_ai_speaker' };
				}
				if (mentionOnly || !originalMessage) {
					return { accepted: false, reason: 'group_not_addressed' };
				}
				if (social?.harmlessCelebration && !social.direct && !social.pileOn) {
					const emojiLiked = tryEmojiLike(pickGroupReactionEmojiId(msg.text));
					return { accepted: false, reason: 'harmless_celebration_liked', emojiLiked };
				}
				const queued = this.buffers.get(msg.channelId);
				const busy = [...(this.activeBatches.get(msg.channelId) ?? [])].find(b => !b.cancelled);
				if (queued && !queued.isInterjectReply) return { accepted: false, reason: 'direct_reply_pending' };
				// 额度在回执后才扣。上一轮还没结束时旁听，不在最后一个名额上排两次插话。
				if (busy) return { accepted: false, reason: busy.isInterjectReply ? 'interject_reply_pending' : 'direct_reply_pending' };
				if (this.paused || this.antiBan.isTripped()) {
					return { accepted: false, reason: this.paused ? 'paused' : 'circuit_breaker_tripped' };
				}
				if (this.antiBan.isQuietHours({ isMaster: check.isMaster })) {
					return { accepted: false, reason: 'quiet_hours' };
				}
				if (this.interjectController) {
					if (this.pendingInterjections.has(msg.channelId)) return { accepted: false, reason: 'decision_in_flight' };
					msg._seq = ++this.inboundSeq;
					this.pendingInterjections.set(msg.channelId, msg);
					let ijRes;
					try {
						ijRes = await this.interjectController.evaluateIncoming({
							groupId: msg.groupId, channelId: msg.channelId, msg, person, threadId: msg._threadId
						});
					} finally {
						if (this.pendingInterjections.get(msg.channelId) === msg) this.pendingInterjections.delete(msg.channelId);
					}
					if (msg._interjectCancelled) return { accepted: false, reason: 'interject_superseded' };
					if (!ijRes.allow) {
						if (['decision_model_failed', 'decision_model_unavailable', 'conservative_mode_throttle'].includes(ijRes.reason)) this._noteGroupIssue(ijRes.reason);
						const emojiLiked = ijRes.suggestReaction ? tryEmojiLike(ijRes.emojiId || pickGroupReactionEmojiId(msg.text)) : false;
						return { accepted: false, reason: ijRes.reason || 'group_not_addressed', ...(emojiLiked ? { emojiLiked: true } : {}) };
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

		if (this.stopped) return { accepted: false, reason: 'stopped' };
		const nowTs = this.now();
		const directed = !isInterjectReply && (msg.chatType === 'private' || msg.mentioned || quotedBot || calledByName);
		msg._directed = directed;
		const stopOnly = directed && plainMessage(msg) && STOP_REPLY.test(msg.text);
		if (stopOnly) {
			const stopped = this._cancelReplies(msg.channelId, (m, batch) =>
				m.userId === msg.userId && (!msg.replyId || msg.replyId === m.replyId ||
					msg.replyId === m.messageId || batch.receipts?.has(msg.replyId)), true);
			if (stopped) return { accepted: true, interrupted: true };
			if (msg.chatType === 'group') return { accepted: false, reason: 'no_matching_reply' };
		}
		// 收到的群消息仍进入上下文，停问/打断照常生效，但静默期不白跑生成，也不混入主人的豁免批次。
		if (msg.chatType === 'group' && this.antiBan.isQuietHours({ isMaster: check.isMaster })) {
			return { accepted: false, reason: 'quiet_hours' };
		}
		// 直接寻址优先。已提交的网络请求照常等回执，不合并未发的公屏闲聊。
		if (msg.chatType === 'group' && !isInterjectReply) {
			this._cancelReplies(msg.channelId, (_, b) => b.isInterjectReply && !b.dispatched);
		}
		let entry = this.buffers.get(msg.channelId);
		let carry = null;
		const signal = detectSignal(msg.text);
		if (directed && (signal.distress || requestsListening(msg.text) || declinesPlayfulReply(msg.text))) {
			for (const batch of this.activeBatches.get(msg.channelId) ?? []) {
				if (batch.messages.at(-1)?.userId === msg.userId) batch.skipSticker = true;
			}
		}
		if (directed && plainMessage(msg)) {
			const boundary = followupBoundary(msg.text);
			if (boundary?.declined && boundary.topic) {
				for (const batch of this.activeBatches.get(msg.channelId) ?? []) {
					if (batch.cancelled || batch.messages.at(-1)?.userId !== msg.userId) continue;
					const due = this.pipeline?.pendingTraceMeta?.get(batch.turnId)?.dueLoop;
					if (!due || !mentionsLoop(due.topic, boundary.topic)) continue;
					// 生成中先记下边界，看到真实回复后才决定取消，不吞掉无关回答。
					batch.declinedTopic = due.topic;
					if (mentionsLoop(due.topic, batch.replyText)) batch.cancel();
				}
			}
			if (!stopOnly && !entry) {
				const previous = [...(this.activeBatches.get(msg.channelId) ?? [])].findLast(e => !e.cancelled);
				if (canContinue(previous, msg, nowTs)) {
					previous.cancel();
					// 已交给通道的请求可能送达，不把它当成从未回答过的输入重放。
					if (!previous.dispatched) carry = previous;
				}
			}
		}

		const urgent = signal.crisis || /^(?:急[！!，, ]|紧急求助|急需帮助|请?快帮帮?我|求助[！!：:，,])/.test(msg.text);
		const minMs = Number(qqCfg.debounceMinMs ?? 1800);
		const maxMs = Number(qqCfg.debounceMaxMs ?? 2500);
		const isUnfinished = UNFINISHED.test(msg.text);
		const maxWaitMs = Number(qqCfg.maxCoalesceWaitMs ?? Math.max(maxMs * 2, isUnfinished ? 6800 : 5000));
		const baseWaitMs = minMs + Math.floor(this.random() * Math.max(0, maxMs - minMs));
		const waitMs = (isUnfinished && baseWaitMs > 0) ? baseWaitMs + 1800 : baseWaitMs;

		if (!entry) {
			entry = {
				timer: null,
				startedAt: nowTs,
				firstAt: carry?.firstAt ?? nowTs,
				messages: carry ? [...carry.messages] : [],
				person,
				isMaster: check.isMaster,
				hasMaster: Boolean(check.isMaster),
				startGroupSeq: msg._groupSeq || 0,
				threadId: msg._threadId || '',
				chatType: msg.chatType,
				groupId: msg.groupId ?? '',
				interjectHint,
				isInterjectReply
			};
			this.buffers.set(msg.channelId, entry);
		} else {
			if (entry.chatType !== 'group' || !entry.isMaster || check.isMaster) {
				entry.person = person;
				entry.isMaster = check.isMaster;
				if (msg._threadId) entry.threadId = msg._threadId;
			}
			entry.hasMaster = Boolean(entry.hasMaster || check.isMaster);
			// 新消息进入同一批时，旧话题的切入建议不能冒充当前人的想法。
			entry.interjectHint = interjectHint;
		}
		msg._person = person;
		msg._isMaster = check.isMaster;
		msg._seq ??= ++this.inboundSeq;
		entry.lastAt = nowTs;
		entry.urgent = urgent;
		entry.messages.push(msg);
		if (entry.timer) clearTimeout(entry.timer);

		const elapsedMs = Math.max(0, nowTs - (entry.firstAt ?? entry.startedAt ?? nowTs));
		const boundedDelayMs = urgent || waitMs <= 0 ? 0 : Math.min(waitMs, Math.max(0, maxWaitMs - elapsedMs));
		entry.dueAt = nowTs + boundedDelayMs;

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
		const active = this.activeBatches.get(channelId) ?? new Set();
		this.activeBatches.set(channelId, active);
		active.add(entry);
		// 只唤醒本地等待。宿主生成和已提交的网络请求必须等真实结果，不能假装撤销。
		entry.interrupted = new Promise(resolve => {
			entry.cancel = () => {
				entry.cancelled = true;
				entry.videoAbort?.abort();
				const meta = this.pipeline?.pendingTraceMeta?.get(entry.turnId);
				if (meta) meta.allowLearning = false;
				resolve();
			};
		});

		const enqueueChain = (map, fn) => {
			const prev = map.get(channelId) ?? Promise.resolve();
			const runTask = prev.catch(() => {}).then(() => this.stopped || entry.cancelled ? null : fn());
			const tracked = runTask.finally(() => {
				if (map.get(channelId) === tracked) {
					map.delete(channelId);
				}
			});
			map.set(channelId, tracked);
			// finally 产生的是另一个 Promise；调用者必须收到和队列相同的那一个。
			return tracked;
		};

		try {
			const genRes = await enqueueChain(this.channelGenChains, () => this._runFlushGenerate(channelId, entry));
			if (!genRes || this.stopped || entry.cancelled) return null;
			const result = await enqueueChain(this.channelSendChains, () => this._runFlushSend(channelId, entry, genRes));
			const issue = result?.errorKind || result?.blockedReason || result?.skipped;
			if (entry.chatType === 'group' && !entry.cancelled && issue) this._noteGroupIssue(issue);
			return result;
		} catch (err) {
			if (entry.chatType === 'group' && !entry.cancelled) this._noteGroupIssue(entry.dispatched ? 'delivery_error' : 'generation_error');
			throw err;
		} finally {
			active.delete(entry);
			if (!active.size) this.activeBatches.delete(channelId);
			// 请求已提交后才撤回：不能假装撤销 QQ 发送，但迟到的回执也不能重新开放引用。
			if (entry.withdrawn && !this.stopped) {
				for (const mid of entry.receipts ?? []) withdrawGroupMessage(this.db, channelId, mid, this.now());
			}
			// 没有送达不调用 finishTurn，也不保留待结算的元数据。
			if (entry.turnId) this.pipeline?.pendingTraceMeta?.delete(entry.turnId);
			// 宿主历史可能含尚未送达的草稿或拒记正文，不把它当作下一轮已确认的答复。
			if (entry.turnId && entry.chatType === 'group' && !this.stopped && !entry.forgotten &&
				(entry.optOut || !entry.receipts?.size || entry.cancelled)) rotateGroupHistory(this.db, channelId, this.now());
		}
	}

	_canLearnMessage(msg) {
		return !msg.senderIsBot && !msg._shielded && !msg.forwards?.length && !this.fishShield?.isShielded?.(msg.userId);
	}

	_praiseReply(prev) {
		// 主人可以在群里夸给别人的回复，样例仍归原对象，不归发命令的人。
		if (!prev.replyKey || !prev.ownerId || prev.praisedRecorded || this.fishShield?.isShielded?.(prev.userId)) return false;
		const result = this.pipeline?.noteSentReply?.(prev.replyKey, prev.replyText, {
			ownerId: prev.ownerId, userText: prev.userText, scene: prev.scene, consolidator: this.consolidator, isPraised: true
		});
		if (result?.exemplarSaved) prev.praisedRecorded = true;
		return Boolean(result?.exemplarSaved);
	}

	_recordFeedback(channelId, msgs) {
		const prev = this.lastTurnByChannel.get(channelId);
		const sticker = this.lastSentStickerByChannel.get(channelId);
		const draft = this.lastSharedDraftByChannel.get(channelId);
		if (!prev && !sticker && !draft) return;
		let stickerFeedback = null;
		// 后一句可以只是补充。按实际发言人和引用逐条找反馈，不把整批拼成一次评价。
		for (const m of currentMessages(msgs)) {
			if (!this._canLearnMessage(m) || !m._person?.canonical_id) continue;
			const reaction = withoutReportedSpeech(m.text).trim();
			if (!reaction) continue;
			const ownerId = `user:${m._person.canonical_id}`;
			if (recentFeedback(m, sticker, 180_000) && !sticker.rated && sticker.userId === m.userId &&
				this.stickerStore?.recordOutcome && (m.replyId ? m.replyId === sticker.msgId :
					/(?:表情|这图|这张图|贴图|偷图|收图)/.test(reaction) || declinesSticker(reaction))) {
				const complained = declinesSticker(reaction) || /(?:好吵|什么鬼表情|太丑|别乱发|不喜欢|不好笑|不可爱|不怎么可爱)/.test(reaction);
				if (complained || (!stickerFeedback && /(?:可爱|哈哈|笑死|贴贴|偷走|偷图|收图)/.test(reaction))) {
					stickerFeedback = { stickerId: sticker.stickerId, ownerId, channelId, outcome: complained ? 'complained' : 'replied' };
				}
				continue;
			}
			if (recentFeedback(m, prev, 180_000) && prev.userId === m.userId && prev.ownerId === ownerId && !prev.praisedRecorded &&
				(m.replyId ? prev.receipts?.has(m.replyId) : PRAISE_TARGET.test(reaction)) &&
				TEXT_PRAISE.test(reaction.replace(PRAISE_TARGET, ''))) {
				this._praiseReply(prev);
				continue;
			}
			if (m.chatType === 'private' && recentFeedback(m, draft, 600_000) && !draft.rated &&
				(!m.replyId || draft.receipts?.has(m.replyId)) && (REJECT_SHARE.test(reaction) || (m.replyId && /^好吵[啊。！!]*$/u.test(reaction)))) {
				draft.rated = true;
				try { recordShareFeedback(this.db, { negative: true, now: this.now() }); } catch { /* ignore */ }
			}
		}
		// 一张图只计一次，先笑后明确拒绝时按拒绝处理。
		if (stickerFeedback) {
			sticker.rated = true;
			try { this.stickerStore.recordOutcome(this.db, { ...stickerFeedback, now: this.now() }); } catch { /* ignore */ }
		}
	}

	// 群里 QQ 客户端常把视频与 @ 分两条发。仅允许本人显式引用同一会话的原视频；
	// 旁听、他人转述、合并转发以及已经撤回的原件都不能借引用触发下载。
	async _quotedVideo(msg) {
		if (!msg.replyId || !msg._directed || !this.channel?.getMessage) return null;
		const row = this._readQuote(msg.channelId, msg.replyId);
		if (!row || row.is_self || row.sender_id !== msg.userId || !row.text.includes('【视频】')) return null;
		msg._videoQuoteId = msg.replyId;
		let raw;
		try { raw = await this.channel.getMessage(msg.replyId); } catch { return null; }
		if (!raw || unavailableQuote(this.db, msg.channelId, msg.replyId, this.now())) return null;
		const original = normalizeMessageEvent({ ...raw, post_type: 'message' }, { selfId: this.channel.selfId });
		if (original?.channelId !== msg.channelId || original.userId !== msg.userId || original.messageId !== msg.replyId) return null;
		if (declinesMemory(original.text)) return null;
		return original.videos?.at(-1) ?? null;
	}

	async _runFlushGenerate(channelId, entry) {
		if (!entry) return null;

		const msgs = entry.messages;
		if (msgs.length === 0) return null;

		const isGroup = entry.chatType === 'group';
		const latest = (isGroup && entry.person?.canonical_id
			? msgs.findLast((m) => m._person?.canonical_id === entry.person.canonical_id)
			: null) || msgs[msgs.length - 1];
		const driftBaselineSeq = isGroup ? Math.max(0, ...msgs.map((m) => Number(m._groupSeq) || 0)) : 0;
		const coSpeakers = isGroup
			? [...new Set(msgs.filter((m) => m.userId !== latest.userId).map((m) => String(m._person?.display_name || m.nickname || '').trim()).filter(Boolean))]
			: [];
		const combinedText = joinMessages(msgs, isGroup);
		const hasVoiceIn = msgs.some((m) => Array.isArray(m.records) && m.records.length > 0);
		const voiceCfg = this.getConfig?.()?.media?.voice ?? {};
		const preferVoiceFirst = Boolean(hasVoiceIn && voiceCfg.enabled === true && voiceCfg.speak === 'mirror');
		const revision = isGroup ? groupRevision(this.db, channelId) : '';
		const quoteText = await this.resolveQuoteText(channelId, latest.replyId);
		if (this.stopped || entry.cancelled) return null;
		const ownerId = `user:${entry.person.canonical_id}`;
		const speakerMsgs = msgs.filter(m => m.userId === latest.userId);
		const speakerText = joinMessages(speakerMsgs, false);
		if (!declinesMemory(combinedText)) this._recordFeedback(channelId, msgs);

		const voiceSeconds = msgs.reduce((sum, m) => sum + (Number(m._voiceSeconds) || 0), 0);
		const forwardNodes = msgs.reduce((sum, m) => sum + (Number(m._forwardNodes) || 0), 0);
		const allImages = msgs.flatMap((m) => Array.isArray(m.images) ? m.images : []);
		// 四向回应时机决策（置于生成/打字延时之前）
		// 私聊和群内 @ 直达。其余只读当事人本批的信号，情绪推进留给 prepareTurn。
		let timingExcuseHint = '';
		if (this.lifeEngine && !entry.isFastCommand && !latest.mentioned) {
			const lifeState = this.lifeEngine.loadState?.() || {};
			const { crisis, distress } = detectSignal(speakerText);
			const energy = this.pipeline?.affect?.loadState?.(ownerId)?.energy;
			const bodyState = this.lifeEngine.bodyEngine?.getState?.() || {};
			// 群聊静默不是欠某个私聊的回复，不写全局晚回解释。
			const timing = decideResponseTiming({
				db: (!isGroup && entry.isMaster) ? this.db : null,
				lifeState,
				affectState: { crisis, distress, energy },
				bodyState,
				isMaster: entry.isMaster,
				isUrgent: Boolean(entry.urgent),
				now: this.now()
			});
			if (timing.mode === 'silent') {
				if (isGroup) this._noteGroupIssue('timing_silent');
				this._noteDiag('timing_silent', `${channelId}:${timing.reason}`);
				return null;
			}
			if (timing.excuseHint && (timing.delayMs >= 1200 || timing.afterMinutes >= 1)) {
				timingExcuseHint = timing.excuseHint;
			}
			if (timing.delayMs > 0) {
				await this._waitForReply(Math.min(3500, timing.delayMs), entry);
			}
		}
		if (!timingExcuseHint && !isGroup && entry.isMaster) {
			timingExcuseHint = consumePendingWakeExcuse(this.db, this.now());
		}

		if (this.stopped || entry.cancelled) return null;
		// 限本轮主说话人、已通过准入且明确递给小鱼的一段视频；不扫描群历史。
		const mayUseVideo = () => {
			if (entry.cancelled || this.stopped || this.paused || this.antiBan.isTripped()) return false;
			if (isGroup) return !this._groupBatchBlockReason(entry, entry.groupId);
			const access = this.antiBan.checkInboundAllowed(latest, { isFriendFn: uid => this.channel?.isFriend?.(uid) ?? true });
			return access.allow && !this.antiBan.isQuietHours({ isMaster: access.isMaster });
		};
		let video = null;
		const directClip = speakerMsgs.findLast(m => m._directed && m.videos?.length)?.videos.at(-1);
		if (!entry.isInterjectReply && (directClip || (latest._directed && quoteText.includes('【视频】')))) {
			if (!mayUseVideo()) return null;
			// DSH 接收图片即持久化。拒记轮不能先写入宿主再试图撤销附件。
			const optedOut = declinesMemory(combinedText);
			const source = optedOut ? null : directClip || await this._quotedVideo(latest);
			if (!mayUseVideo()) return null;
			entry.videoAbort = new AbortController();
			video = source ? await this.readVideo(source, {
				channel: this.channel, networkCfg: this.getConfig?.()?.network, signal: entry.videoAbort.signal
			}) : { frames: [], reason: optedOut ? 'memory_opt_out' : 'quote_unavailable' };
			if (!mayUseVideo()) return null;
			video.quoted = !directClip;
			this._noteDiag('video', video.frames.length ? `frames:${video.frames.length}` : video.reason);
		}
		const imageKinds = [...new Set(allImages.map(img => img?.sticker ? 'sticker' : 'image'))];
		if (video) imageKinds.push('video');
		const hasImages = Boolean(allImages.length || video?.frames.length);
		const mediaMeta = (voiceSeconds > 0 || forwardNodes > 0 || imageKinds.length || preferVoiceFirst)
			? { voiceSeconds, forwardNodes, imageCount: allImages.length, imageKinds, preferVoiceOut: preferVoiceFirst }
			: null;

		// 群里只有最后一位进入 prepareTurn。先处理其他发言人自己的边界，并演化同批直接寻址小鱼的群友关系，不从昵称推断身份。
		if (isGroup && !declinesMemory(combinedText)) {
			const earlier = new Map();
			const earlierDirected = new Map();
			for (const m of msgs) {
				if (m.userId === latest.userId || !m._person?.canonical_id || !this._canLearnMessage(m)) continue;
				const id = `user:${m._person.canonical_id}`;
				if (!earlier.has(id)) earlier.set(id, []);
				earlier.get(id).push(m.text);
				if (m._directed) {
					if (!earlierDirected.has(id)) earlierDirected.set(id, []);
					earlierDirected.get(id).push(m.text);
				}
			}
			for (const [id, lines] of earlier) {
				const boundary = followupBoundary(lines.join('\n'));
				if (boundary) closeFollowup(this.db, { ownerId: id, scope: 'group', groupId: entry.groupId, now: this.now() }, boundary);
			}
			for (const [id, lines] of earlierDirected) {
				try {
					const directedText = withoutReportedSpeech(lines.join('\n')).trim();
					if (directedText) {
						evolvePersonRelation(this.db, {
							ownerId: id,
							channel: 'qq_group',
							scope: 'group',
							text: directedText,
							isReplyToBot: true,
							now: this.now()
						});
					}
				} catch { /* ignore */ }
			}
		}
		// 群聊严守 scope='group' + channel='qq_group'：绝对隔离私聊工作记忆与隐私原子
		const turn = await this.pipeline.prepareTurn({
			ownerId,
			speakerName: entry.person.display_name,
			scope: isGroup ? 'group' : 'private',
			groupId: entry.groupId || '',
			channel: isGroup ? 'qq_group' : 'qq_private',
			channelId,
			channelLabel: isGroup ? `QQ群(${entry.groupId})` : 'QQ私聊',
			text: combinedText,
			speakerText,
			isUserTurn: speakerMsgs.every(m => this._canLearnMessage(m)),
			currentEventIds: isGroup ? msgs.map(m => m._eventId).filter(Boolean) : [],
			quoteMessageId: latest.replyId || '',
			quoteText,
			interjectHint: entry.isInterjectReply && !quoteText ? entry.interjectHint : '',
			activeThreadId: entry.threadId || latest._threadId || '',
			coSpeakers,
			hasImages,
			isMaster: Boolean(entry.isMaster),
			mediaMeta,
			timingExcuseHint,
			hasTools: false,
			canScheduleAlarm: Boolean(!isGroup && entry.isMaster)
		});

		entry.turnId = turn.turnId;
		if (isGroup && !entry.cancelled && !this.stopped) {
			if (revision !== groupRevision(this.db, channelId)) return null;
			// 最近现场只影响在途取消；仅明确关联的问答参与跨轮撤回传播。
			entry.contextIds = turn.groupContext?.lines?.map(l => l.msgId).filter(Boolean);
			entry.parents = [...(turn.groupContext?.parents || []), ...msgs.map(m => m.messageId).filter(Boolean)];
			if (msgs.some(m => declinesMemory(m.text))) {
				entry.optOut = true;
			} else {
				const retained = currentMessages(msgs).filter(m => m._person && this._canLearnMessage(m));
				for (const m of retained) {
					if (m.userId === latest.userId && turn.groupContext?.thread) m._threadId = turn.groupContext.thread;
				}
				entry.groupTurnId = beginGroupTurns(this.db, entry.groupId, retained, this.now()).get(ownerId);
			}
		}
		if (this.stopped || entry.cancelled || (video && !mayUseVideo())) return null;
		let rawOutput = '';
		try {
			rawOutput = await this.generateReplyFn({
				turn,
				text: combinedText,
				channelId,
				person: entry.person,
				images: allImages,
				video,
				canUseMedia: video ? mayUseVideo : undefined
			});
		} catch (err) {
			if (this.stopped || entry.cancelled) return null;
			const errMsg = String(err?.message ?? err);
			this._noteDiag('flush_error', `${channelId}:${errMsg}`);
			if (entry.isInterjectReply && entry.groupId) {
				this.interjectController?.recordFailure?.(entry.groupId, errMsg);
			}
			throw err;
		}
		if (this.stopped || entry.cancelled) return null;
		const personaName = this.getConfig?.()?.persona?.name || '小鱼';
		const recentCtx = joinMessages(msgs.slice(-4), isGroup);
		const rawGated = await runSlopGate({
			text: rawOutput,
			radar: this.pipeline.pendingTraceMeta?.get(turn.turnId)?.radar,
			scene: turn.sceneFrame.scene,
			userLength: [...combinedText].length,
			userText: speakerText,
			recentContext: recentCtx,
			personaName,
			regenerateFn: this.regenerateFn,
			soften: this.getConfig?.()?.expression?.softenPunctuation === true,
			punctDensity: turn.affectParams?.punctDensity ?? 1.0,
			random: this.random
		});
		if (this.stopped || entry.cancelled) return null;
		let gated = rawGated;
		try {
			const triples = collectDayFactTriples(this.db);
			const audited = auditAndRepairConsistency(rawGated.text, triples);
			if (audited.repaired) gated = { ...rawGated, text: audited.text };
		} catch { /* ignore */ }
		if (typeof this.pipeline?.evaluateOutboundReply === 'function') {
			try {
				const epistemicGate = this.pipeline.evaluateOutboundReply({ turnId: turn.turnId, replyText: gated.text });
				if (epistemicGate && !epistemicGate.ok) {
					if (epistemicGate.action === 'block') {
						this.log?.('warn', `[fish-core][umcl-m3] 拦截静默约束泄漏: turn=${turn.turnId} tokens=${(epistemicGate.silentLeak?.matchedTokens || []).join(',')}`);
						gated = { ...gated, text: epistemicGate.sanitizedText || '嗯', epistemicAction: 'block' };
					} else if (epistemicGate.action === 'downgrade' && epistemicGate.sanitizedText) {
						this.log?.('info', `[fish-core][umcl-m3] 弱证据断言自然降级: turn=${turn.turnId} tier=${epistemicGate.overclaim?.highestTier || ''}`);
						gated = { ...gated, text: epistemicGate.sanitizedText, epistemicAction: 'downgrade' };
					}
				}
			} catch { /* ignore */ }
		}
		entry.replyText = gated.text;
		if (entry.declinedTopic && mentionsLoop(entry.declinedTopic, entry.replyText)) entry.cancel();
		return { isGroup, msgs, latest, combinedText, speakerText, preferVoiceFirst, ownerId, turn, gated, driftBaselineSeq, mediaMeta };
	}

	async _runFlushSend(channelId, entry, genRes) {
		const { isGroup, msgs, latest, combinedText, speakerText, preferVoiceFirst, ownerId, turn, gated, driftBaselineSeq, mediaMeta } = genRes;
		const optOut = declinesMemory(combinedText) || msgs.some(m => declinesMemory(m.text));
		entry.optOut = optOut;
		if (optOut) this.lastTurnByChannel.delete(channelId);
		const parsedDirective = extractStickerTagDirective(gated.text);
		const replyBodyForBubbles = parsedDirective.cleanedText;
		const fullCfg = this.getConfig?.() ?? {};
		const drift = isGroup && entry.groupId && driftBaselineSeq > 0
			? Math.max(0, (this.groupMsgSeq.get(entry.groupId) || 0) - driftBaselineSeq)
			: 0;
		if (isGroup && entry.isInterjectReply && drift >= 4 && !entry.hasMaster) {
			return { sentCount: 0, sentTexts: [], blockedReason: 'interject_drifted_stale', gated, route: turn.route };
		}
		if (isGroup && this.pipeline?.groupSocial?.imitates(entry.groupId, replyBodyForBubbles, this.now(), fullCfg.groupSocial)) {
			return { sentCount: 0, sentTexts: [], blockedReason: 'group_pile_on', gated, route: turn.route };
		}
		const baseMaxBubbles = isGroup
			? Number(fullCfg.qq?.maxBubblesGroup ?? 3)
			: Number(fullCfg.qq?.maxBubblesPrivate ?? 5);
		const bubbleScale = Number(turn.affectParams?.bubbleScale ?? 1.0);
		const ecoMaxCap = (isGroup && turn.groupEcology?.mode === 'fast_large') ? 1 : (isGroup ? 4 : 6);
		const maxBubbles = Math.max(1, Math.min(ecoMaxCap, Math.round(baseMaxBubbles * bubbleScale)));

		// 若回复中仅包含 [表情包:xxx] 而无正文，直接发送匹配表情包气泡，不按空消息丢弃
		const conservative = Boolean(fullCfg.life?.conservativeAutoDegrade !== false && typeof this.isConservativeMode === 'function' && this.isConservativeMode());
		const effectiveEmojiP = Number.isFinite(Number(turn.affectParams?.emojiP))
			? Number((Number(turn.affectParams.emojiP) * (conservative ? 0.5 : 1)).toFixed(4))
			: turn.affectParams?.emojiP;
		const pickSticker = replyText => {
			if (entry.skipSticker || entry.isFastCommand || turn.groupAnchor || turn.integrity?.mode === 'pushback' || !this.stickerStore || msgs.some(m => declinesPlayfulReply(m.text))) return null;
			if (turn.sceneFrame?.scene === 'emotional_support' && turn.sceneFrame?.shape === 'brief_ack') return null;
			return this.stickerStore.pickAutoSticker({
				db: this.db,
				channelId,
				ownerId,
				userText: speakerText,
				replyText,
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
		};
		const trackSticker = sent => {
			if (!sent?.sent || !sent.msgId || optOut || this.stopped || entry.cancelled) return;
			this.lastSentStickerByChannel.set(channelId, {
				stickerId: sent.stickerId, msgId: String(sent.msgId), userId: latest.userId, at: this.now(), rated: false
			});
		};
		const noteGroupReply = () => {
			if (!isGroup || !entry.groupId) return;
			const nowRep = this.now();
			this.lastBotGroupReply.set(entry.groupId, { at: nowRep, targetUserId: latest.userId || '' });
			this.interjectController?.noteGroupReplySent?.(entry.groupId, entry.person?.display_name || '');
			const lastMsgId = entry.receipts?.size ? [...entry.receipts].at(-1) : '';
			this.pipeline?.groupSocial?.observeBotReply?.(entry.groupId, {
				messageId: String(lastMsgId || ''),
				threadId: latest._threadId || entry.threadId || '',
				now: nowRep
			});
		};
		if (!replyBodyForBubbles && parsedDirective.hasDirective) {
			const pickOnly = pickSticker(`[表情包:${parsedDirective.directive}]`);
			if (pickOnly?.sticker) {
				const stRes = await this._submitReply(entry, () => this.sendStickerBubble(channelId, latest.targetId, pickOnly.sticker, {
					chatType: isGroup ? 'group' : 'private',
					isMaster: entry.isMaster,
					directiveTag: pickOnly.directiveTag || ''
				}, entry));
				if (this.stopped || entry.forgotten || entry.withdrawn) return null;
				if (stRes.blockedReason === 'delivery_unconfirmed') {
					return { sentCount: 0, sentTexts: [], blockedReason: stRes.blockedReason };
				}
				if (stRes.sent) {
					trackSticker(stRes);
					this.lastTurnByChannel.delete(channelId);
					noteGroupReply();
					const labelText = `[表情包:${pickOnly.sticker.title || pickOnly.sticker.id}]`;
					const outTs = this.now();
					// 贴图已发，但标题不是说出口的句子，不强化用词、事实或回复形状。
					this.pipeline.finishTurn({
						turnId: turn.turnId,
						slopResult: gated,
						cancelled: Boolean(optOut),
						allowSharedMutation: !entry.cancelled && !optOut
					});
					const sentEvent = recordEvent(this.db, { dataDir: this.dataDir, sessionId: channelId, channelId, ownerId,
						role: 'assistant', content: labelText, msgId: isGroup ? stRes.msgId : '', optOut, now: outTs });
					if (isGroup && !entry.cancelled) confirmGroupTurn(this.db, entry.groupId, ownerId, entry.groupTurnId, sentEvent, entry.receipts, outTs, entry.parents);
					return { sentCount: 1, sentTexts: [labelText], stickerId: pickOnly.sticker.id, gated, route: turn.route };
				}
				if (entry.cancelled) return null;
			}
		}

		const rawBubbles = splitIntoBubbles(replyBodyForBubbles, {
			maxBubbles,
			charLimit: isGroup ? 110 : 60,
			peelLeadReaction: Boolean(
				fullCfg.expression?.peelLeadReaction !== false &&
				!isFocusedReply(turn.sceneFrame) &&
				maxBubbles >= 2 &&
				turn.groupEcology?.mode !== 'fast_large'
			),
			random: this.random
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
		if (!entry.isFastCommand && typoCfg.enabled !== false && !isFocusedReply(turn.sceneFrame) && !turn.affect?.state?.crisis && !turn.affect?.state?.distress) {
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

		// 额外检查切泡和错字改写前的整句，避免红线被拆开。
		if (hasS20(replyBodyForBubbles || gated.text)) {
			this._noteDiag('outbound_blocked', `${channelId}:S20`);
			if (entry.isInterjectReply && entry.groupId) this.interjectController?.recordFailure?.(entry.groupId, 'S20');
			return { sentCount: 0, sentTexts: [], blockedReason: 'S20', gated, route: turn.route };
		}

		const wantGroupQuote = isGroup && (
			msgs.length >= 3 ||
			drift >= 2 ||
			(!entry.isInterjectReply && Boolean(latest.mentioned) && this.random() < 0.45)
		);
		const replyTo = (this.getConfig?.()?.qq?.replyQuoteOnOldMsg !== false && latest.replyId)
			? latest.replyId
			: ((wantGroupQuote || (!isGroup && msgs.length >= 3)) && latest.messageId ? latest.messageId : '');
		const atUserId = (isGroup && !replyTo && Boolean(latest.mentioned) && msgs.length >= 2) ? latest.userId : '';
		const lastBotAt = isGroup && entry.groupId ? (this.lastBotGroupReply.get(entry.groupId)?.at || 0) : 0;
		const recentlyActiveInGroup = Boolean(isGroup && lastBotAt > 0 && (this.now() - lastBotAt) <= 90_000);
		const sendRes = await this._sendBubbles(channelId, latest.targetId, bubbles, {
			chatType: isGroup ? 'group' : 'private',
			isMaster: entry.isMaster,
			replyTo,
			atUserId,
			preferVoiceFirst,
			affectParams: turn.affectParams,
			incomingLength: [...combinedText].length,
			recentlyActiveInGroup,
			mediaMeta
		}, entry);
		if (this.stopped || entry.forgotten || entry.withdrawn) return { ...sendRes, gated, route: turn.route };
		if (!entry.cancelled && sendRes.sentCount === 0 && entry.isInterjectReply && entry.groupId) {
			this.interjectController?.recordFailure?.(entry.groupId, sendRes.blockedReason || sendRes.errorKind || 'send_zero');
		}
		if (sendRes.sentCount > 0) {
			this.antiBan.noteSentParagraphs(channelId, sendRes.sentTexts);
			noteGroupReply();
			const fullSent = sendRes.sentTexts.join('\n\n');
			let followupSticker = null;
			let followupDirectiveTag = '';
			if (!entry.cancelled) {
				const stickerPick = pickSticker(parsedDirective.hasDirective ? `[表情包:${parsedDirective.directive}] ${fullSent}` : fullSent);
				followupSticker = stickerPick?.sticker;
				followupDirectiveTag = stickerPick?.directiveTag || '';
			}
			// 等待模型或回执期间可能收到新的屏蔽结论。先复核，再结算输出和口吻。
			const eligible = optOut || entry.cancelled ? [] : msgs.filter(m => this._canLearnMessage(m));
			const allEligible = eligible.length === msgs.length;
			const meta = this.pipeline.pendingTraceMeta?.get(turn.turnId);
			if (!allEligible && meta) meta.allowLearning = false;
			this.pipeline.finishTurn({
				turnId: turn.turnId,
				recalledIds: allEligible ? turn.recalled.items.map((m) => m.id) : [],
				replyText: fullSent,
				slopResult: gated,
				cancelled: Boolean(optOut),
				allowSharedMutation: !entry.cancelled && !optOut && allEligible
			});
			const current = currentMessages(eligible);
			if (allEligible) {
				const userText = joinMessages(current.filter(m => m.userId === latest.userId), false);
				const key = replyScope('qq_private', ownerId, entry.groupId);
				if (gated.rewritten || gated.looped || !gated.passed) {
					this.pipeline?.noteRewriteOrLoop?.(key, gated.loopToken || '', { hits: gated.hits, originalText: fullSent });
				}
				this.pipeline?.noteSentReply?.(key, fullSent, {
					userText, ownerId,
					scene: turn.sceneFrame.scene,
					consolidator: this.consolidator
				});
				this.lastTurnByChannel.set(channelId, {
					userId: latest.userId, ownerId, replyKey: key, userText, replyText: fullSent, scene: turn.sceneFrame.scene,
					at: this.now(), receipts: new Set(entry.receipts)
				});
			} else {
				this.lastTurnByChannel.delete(channelId);
			}
			const outTs = this.now();
			const assistantEventId = recordEvent(this.db, {
				dataDir: this.dataDir, sessionId: channelId, channelId, ownerId,
				role: 'assistant', content: fullSent, optOut, now: outTs,
				msgId: isGroup ? entry.receipts?.values().next().value : ''
			});
			if (isGroup && !entry.cancelled) confirmGroupTurn(this.db, entry.groupId, ownerId, entry.groupTurnId, assistantEventId, entry.receipts, outTs, entry.parents);
			if (current.length > 0 && this.digester) {
				if (isGroup) {
					const bySpeaker = new Map();
					for (const m of current) {
						const spOwner = m._person?.canonical_id ? `user:${m._person.canonical_id}` : ownerId;
						if (!bySpeaker.has(spOwner)) bySpeaker.set(spOwner, []);
						bySpeaker.get(spOwner).push(m);
					}
					for (const [spOwner, lines] of bySpeaker.entries()) {
						const spText = lines.map(m => m.text).filter(Boolean).join('\n');
						if (!spText) continue;
						void this.digester.digestTurn({
							ownerId: spOwner,
							sourceEventId: lines.at(-1)._eventId,
							assistantEventId: spOwner === ownerId ? assistantEventId : '',
							scope: 'group',
							groupId: entry.groupId || '',
							userText: spText,
							replyText: spOwner === ownerId ? fullSent : ''
						});
					}
				} else {
					const learnText = current.map((m) => m.text).filter(Boolean).join('\n');
					if (learnText) {
						void this.digester.digestTurn({
							ownerId,
							sourceEventId: current.at(-1)._eventId,
							assistantEventId,
							scope: 'private',
							groupId: '',
							userText: learnText,
							replyText: fullSent
						});
					}
				}
			}
			// 正文先完成记账，再等可选的表情。卸载时数据库可能已关闭，不再追加发送。
			if (followupSticker) {
				await this._waitForReply(550 + Math.floor(this.random() * 650), entry);
				if (this.stopped || entry.cancelled || entry.skipSticker) return { ...sendRes, gated, route: turn.route };
				if (isGroup) {
					const stickerRate = this.antiBan.checkOutboundAllowed({ chatType: 'group', targetId: latest.targetId, bubbleCount: 1, isMaster: entry.isMaster });
					if (!stickerRate.allow) {
						this.log('info', `[fish-core] 群聊接近短窗/分钟上限 (${stickerRate.reason})，跳过可选附带表情包防刷屏禁言`);
						followupSticker = null;
					}
				}
			}
			if (followupSticker) {
				const sent = await this._submitReply(entry, () => this.sendStickerBubble(channelId, latest.targetId, followupSticker, {
					chatType: isGroup ? 'group' : 'private',
					isMaster: entry.isMaster,
					directiveTag: followupDirectiveTag
				}, entry)).catch((err) => {
					this.log('warn', `[fish-core] 自动附带鲸鱼娘表情包失败: ${err?.message ?? err}`);
				});
				trackSticker(sent);
			}
		}

		return { ...sendRes, gated, route: turn.route };
	}

	async _tryProbeAutoUnmuteOnHumanAt(msg) {
		if (!msg || msg.chatType !== 'group' || !msg.mentioned || msg.senderIsBot) return false;
		const gid = String(msg.groupId || '').trim();
		const muteInfo = this.antiBan.getGroupMuteInfo?.(gid);
		if (!muteInfo || muteInfo.manual || muteInfo.reason === 'error_leak_self_silence') return false;
		const nowTs = this.now();
		if (muteInfo.startedAt > 0 && nowTs - muteInfo.startedAt < 3000) return false;
		if (muteInfo.lastProbeAt > 0 && nowTs - muteInfo.lastProbeAt < 8000) return false;
		if ((muteInfo.probeFailedCount || 0) >= 2) return false;

		const qqCfg = this.getConfig?.()?.qq ?? {};
		const isMaster = Boolean(qqCfg.masterQqUin && String(msg.userId) === String(qqCfg.masterQqUin));
		const identity = this.fishShield?.classifyChainIdentity?.(msg.userId, { senderIsBot: msg.senderIsBot, isMaster }) ?? 'human';
		if (identity !== 'human') return false;

		const hasDirectFn = typeof this.channel?.getGroupMemberInfo === 'function';
		const hasCallFn = typeof this.channel?.call === 'function';
		if (!hasDirectFn && !hasCallFn) return false;

		const delayMs = Math.max(0, Math.min(2000, Number(qqCfg.muteProbeDelayMs ?? 1500)));
		if (delayMs > 0) await this.delayFn(delayMs);
		if (this.stopped) return false;

		const selfId = String(this.channel?.selfId ?? '').trim();
		if (!selfId) return false;
		try {
			const groupParam = /^\d+$/.test(gid) ? Number(gid) : gid;
			const userParam = /^\d+$/.test(selfId) ? Number(selfId) : selfId;
			const res = hasDirectFn
				? await this.channel.getGroupMemberInfo(gid, selfId, { noCache: true })
				: await this.channel.call('get_group_member_info', { group_id: groupParam, user_id: userParam, no_cache: true });
			const info = res?.data ?? res ?? {};
			const shutUpTs = Number(info.shut_up_timestamp ?? info.shutUpTimestamp ?? 0);
			const nowSec = Math.floor(this.now() / 1000);
			if (!Number.isFinite(shutUpTs) || shutUpTs <= nowSec) {
				this.antiBan.markGroupMuteProbeResult?.(gid, { unmuted: true, now: this.now() });
				this.log('info', `[fish-core] 群 ${gid} 真人 @ 触发探活确认已解除禁言，立即恢复回复`);
				return true;
			}
			this.antiBan.markGroupMuteProbeResult?.(gid, { unmuted: false, shutUpTimestamp: shutUpTs, now: this.now() });
			return false;
		} catch {
			this.antiBan.markGroupMuteProbeResult?.(gid, { unmuted: false, now: this.now() });
			return false;
		}
	}

	_privateBlockReason(entry, channelId, targetId, masterCommand = false) {
		if (this.paused && !masterCommand) return 'paused';
		if (!targetId || channelId !== `private:${targetId}`) return 'target_mismatch';
		// 已接收入站的私聊复核原绑定；独立的无连接状态渲染器仅走通用限流。
		const original = entry?.person;
		if (original?.qq_uin) {
			const bound = this.db.prepare('SELECT canonical_id, created_at FROM person WHERE qq_uin = ?').get(String(targetId));
			if (bound?.canonical_id !== original.canonical_id || bound.created_at !== original.created_at) return 'owner_mismatch';
		} else if (this.channel?.connected == null && !this.channel?.isFriend && !this.getConfig?.()?.qq?.enabled) return '';
		const check = this.antiBan.checkPrivateTarget(targetId, this.channel);
		if (!check.allow) return check.reason;
		if (this.paused && !check.isMaster) return 'paused';
		if (original?.qq_uin && check.isMaster !== Boolean(original.is_master)) return 'owner_mismatch';
		return this.antiBan.isQuietHours(check) ? 'quiet_hours' : '';
	}

	_groupBatchBlockReason(entry, groupId, masterCommand = false) {
		if (this.paused && !masterCommand) return 'paused';
		if (!entry) return this.antiBan.groupAccessBlockReason?.(groupId) || '';
		// 批次中途被撤销的群权限、个人权限也适用于贴图和失效引用的纯文本降级。
		for (const { userId } of entry.messages) {
			const check = this.antiBan.checkInboundAllowed({ chatType: 'group', groupId, userId });
			if (!check.allow) return check.reason;
			if (this.antiBan.isQuietHours({ isMaster: check.isMaster })) return 'quiet_hours';
		}
		return '';
	}

	// 语音/图片工具完成异步合成后，不能沿用合成前的权限或把当前会话换成另一个目标。
	mediaBlockReason(channelId, turn = null) {
		if (this.stopped || this.paused) return 'paused';
		if (!this.channel?.connected) return 'offline';
		const match = /^(private|group):([^:]+)$/.exec(channelId);
		if (!match || (turn && !turn.isMaster && channelId !== turn.channelId)) return 'target_mismatch';
		const [, chatType, targetId] = match;
		const blocked = chatType === 'group' ? this._groupBatchBlockReason(null, targetId)
			: this._privateBlockReason(null, channelId, targetId);
		if (blocked) return blocked;
		const isMaster = chatType === 'private' && String(this.getConfig()?.qq?.masterQqUin) === targetId;
		const rate = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: 1, isMaster });
		return rate.allow ? '' : rate.reason;
	}

	async sendDirectText(channelId, targetId, text, { isMaster = false, chatType = String(channelId).startsWith('group:') ? 'group' : 'private' } = {}) {
		return this.sendBubbles(channelId, targetId, [text], { chatType, isMaster, fastCommand: true });
	}

	async sendBubbles(channelId, targetId, bubbles, options = {}) {
		return this._sendBubbles(channelId, targetId, bubbles, options, null);
	}

	async _sendBubbles(channelId, targetId, bubbles, { chatType = 'private', isMaster = false, fastCommand = false, replyTo = '', atUserId = '', preferVoiceFirst = false, affectParams = null, incomingLength = 0, recentlyActiveInGroup = false, mediaMeta = null, draftSource = '', sharedDraft = null, confirmTimeline = null }, entry) {
		if (this.stopped) return { sentCount: 0, sentTexts: [], blockedReason: 'stopped' };
		if (channelId !== `${chatType}:${targetId}`) return { sentCount: 0, sentTexts: [], blockedReason: 'target_mismatch' };
		let workBubbles = Array.isArray(bubbles) ? [...bubbles] : [];
		const meta = entry?.turnId ? this.pipeline?.pendingTraceMeta?.get(entry.turnId) : null;
		const due = meta?.dueLoop;
		const followupId = draftSource?.startsWith('db:open_loops:') ? draftSource.slice('db:open_loops:'.length)
			: due && mentionsLoop(due.topic, workBubbles.join('')) ? due.id : '';
		// 主动、被动和草稿共用最后一道闸，发出第一条前检查整批（含 TTS 清洗后正文）。
		if (hasS20(workBubbles.join('')) || workBubbles.some((bubble, i) => {
			const speech = VOICE_PREFIX.exec(bubble)?.[1] || (i === 0 && preferVoiceFirst ? bubble : '');
			return speech && this.voiceManager?.readyFor?.('tts') && hasS20(stripForSpeech(speech).text);
		})) {
			this._noteDiag('outbound_blocked', `${channelId}:S20`);
			return { sentCount: 0, sentTexts: [], blockedReason: 'S20' };
		}
		if (chatType === 'group' && !fastCommand && isOutboundErrorLeak(workBubbles.join('\n'))) {
			this.antiBan.recordGroupErrorLeak?.(targetId, workBubbles[0] || '');
			this._noteDiag('outbound_blocked', `${channelId}:outbound_error_leak`);
			return { sentCount: 0, sentTexts: [], blockedReason: 'outbound_error_leak' };
		}
		let rate = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: workBubbles.length, isMaster });
		if (!rate.allow && (rate.reason === 'group_rate_limit' || rate.reason === 'group_burst_10s_limit') && workBubbles.length > 1) {
			const merged = [workBubbles.join('\n')];
			const retryRate = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: 1, isMaster });
			if (retryRate.allow) {
				workBubbles = merged;
				rate = retryRate;
				this.log('info', `[fish-core] 群聊接近短窗/每分钟发送上限 (${rate.reason})，自动将多条气泡合并为 1 条发送 (${channelId})`);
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
		if (this.stopped || entry?.cancelled) return { sentCount: 0, sentTexts: [] };
		const typingShown = chatType === 'private' && Boolean(qqCfg.typingIndicator !== false && !fastCommand && await this.channel?.setTyping?.(targetId, 1));

		const sentTexts = [];
		try {
			for (let i = 0; i < workBubbles.length; i++) {
				if (this.stopped || entry?.cancelled || this.antiBan.isTripped()) break;
				if (chatType === 'group' && (this.antiBan.isGroupBlocked(targetId) || this.antiBan.isGroupMuted(targetId))) break;
				if (!fastCommand && !(i === 0 && entry?.urgent)) {
					const d = computeFourStageDelayMs(workBubbles[i], {
						isFirst: i === 0,
						incomingLength,
						affectParams,
						isGroup: chatType === 'group',
						recentlyActiveInGroup,
						mediaMeta,
						random: this.random
					});
					await this._waitForReply(d, entry);
					if (this.stopped || entry?.cancelled) break;
				}
				let segs;
				let isVoiceSeg = false;
				const voiceMatch = VOICE_PREFIX.exec(workBubbles[i]);
				const speechSource = voiceMatch
					? voiceMatch[1]
					: (i === 0 && preferVoiceFirst && !fastCommand ? workBubbles[i] : '');
				if (speechSource && this.voiceManager?.readyFor?.('tts')) {
					const audioBytes = await this.voiceManager.synthesize(speechSource, { truncate: true });
					if (this.stopped || entry?.cancelled) break;
					if (audioBytes && audioBytes.length > 0) {
						segs = [buildRecordSegment(`base64://${audioBytes.toString('base64')}`)];
						isVoiceSeg = true;
					} else if (voiceMatch) {
						this._noteDiag('voice_tts_fallback', `${channelId}:${this.voiceManager?.lastError || 'tts_null'}`);
					}
				}
				const plainText = voiceMatch ? voiceMatch[1].trim() : workBubbles[i];
				const buildText = (rId) => {
					const hasReplyOrAt = Boolean(rId || (i === 0 && atUserId));
					if (chatType === 'group') {
						const safeText = sanitizeGroupOutboundCommand(plainText, { hasReplyOrAt });
						return buildGroupAtTextSegments(safeText, { replyId: rId, atUserId: i === 0 && !rId ? atUserId : '' });
					}
					return buildTextSegments(plainText, { replyId: rId });
				};
				const quote = i === 0 ? replyTo : '';
				if (!segs) segs = buildText(quote);
				let msgId;
				let suffix = isVoiceSeg ? ':voice' : '';
				// 只允许明确未发出的段单向降级：语音 -> 带引用文本 -> 纯文本。
				while (true) {
					if (this.stopped || entry?.cancelled) return { sentCount: sentTexts.length, sentTexts };
					// 等待打字或降级重投时，暂停、熔断、禁言和群许可都可能已经改变。
					const blockedReason = chatType === 'group' ? this._groupBatchBlockReason(entry, targetId, fastCommand && isMaster)
						: this._privateBlockReason(entry, channelId, targetId, fastCommand && isMaster);
					if (blockedReason) return { sentCount: sentTexts.length, sentTexts, blockedReason };
					const currentAccess = this.antiBan.checkOutboundAllowed({ chatType, targetId, bubbleCount: 1, isMaster });
					if (!currentAccess.allow) return { sentCount: sentTexts.length, sentTexts, blockedReason: currentAccess.reason };
					if (chatType === 'group' && !fastCommand && this.pipeline?.groupSocial?.imitates(String(targetId), plainText, this.now(), this.getConfig?.()?.groupSocial)) {
						return { sentCount: sentTexts.length, sentTexts, blockedReason: 'group_pile_on' };
					}
					if (confirmTimeline && !confirmTimeline(sentTexts.length > 0)) {
						return { sentCount: sentTexts.length, sentTexts, reason: 'replanned' };
					}
					// 模拟打字、语音合成期间可能已经结题、改期或由另一条消息送达。
					if (followupId) {
						const current = pickDueOpenLoop(this.db, { ...meta?.followupScope, now: this.now() })?.loop;
						if (current?.id !== followupId || (due && current.due_at !== due.dueAt)) {
							return { sentCount: sentTexts.length, sentTexts, blockedReason: 'followup_stale' };
						}
					}
					try {
						msgId = await this._submitReply(entry, () => this.channel.send(channelId, segs));
						if (!String(msgId ?? '').trim()) throw new Error('[delivery_unconfirmed] no message receipt');
						break;
					} catch (err) {
						if (this.stopped) return { sentCount: sentTexts.length, sentTexts, blockedReason: 'stopped' };
						const msg = String(err instanceof Error ? err.message : err);
						const failure = classifySendError(err);
						const uncertain = /delivery_unconfirmed|not confirmed|no message receipt|超时|中断|timed?\s*out/i.test(msg);
						if (isVoiceSeg) {
							this.voiceManager.lastError = `QQ 语音发送失败: ${msg}`;
							this._noteDiag('voice_send_error', `${channelId}:${msg}`);
							// 本地编码失败没有进入投递；不能把普通通道异常当作编码失败。
							if (!uncertain && (failure === 'unknown' || failure === 'permanent') && /encodeSilk failed|语音编码失败|unsupported record segment/i.test(msg)) {
								segs = buildText(quote);
								isVoiceSeg = false;
								suffix = ':voice_text_fallback';
								continue;
							}
						} else if (!uncertain && failure === 'permanent' && segs.some(s => s.type === 'reply') && INVALID_REPLY.test(msg) && !/\[group_blocked\]/.test(msg)) {
							segs = buildText('');
							suffix = ':no_reply_fallback';
							continue;
						}
						const kind = this.antiBan.recordSendFailure(err, { chatType, targetId });
						this._noteDiag('outbound_error', `${channelId}:${kind}:${msg}`);
						this.log('warn', `[fish-core] QQ 发送气泡失败 (${channelId}, kind=${kind}): ${msg}`);
						// 普通补发箱没有挂念来源，不能在失去时机判断的情况下重放追问。
						if (!confirmTimeline && !followupId && !entry?.optOut && !entry?.cancelled && !this.paused && kind === 'retry' && !this.antiBan.isTripped()) {
							this.outbox?.enqueue({ channelId, targetId, segs, text: plainText, error: msg });
						}
						return { sentCount: sentTexts.length, sentTexts, error: msg, errorKind: kind };
					}
				}
				const sentText = isVoiceSeg ? stripForSpeech(speechSource).text : plainText;
				sentTexts.push(sentText);
				if (this.stopped || entry?.forgotten) break;
				if (sharedDraft) {
					sharedDraft.receipts.add(String(msgId).trim());
					sharedDraft.at ??= this.now();
					this.lastSharedDraftByChannel.set(channelId, sharedDraft);
				}
				this.antiBan.recordOutboundSent({ chatType, targetId, bubbleCount: 1, msgId });
				this.recordQuote({ channelId, msgId, senderId: this.channel.selfId ?? 'self', isSelf: 1, text: retainedContent('assistant', sentText, entry?.optOut) });
				this._noteDiag('outbound_sent', `${channelId}:msg=${msgId}${suffix}`);
			}
		} finally {
			if (typingShown && !this.stopped) {
				await this.channel?.setTyping?.(targetId, 0);
			}
		}

		return { sentCount: sentTexts.length, sentTexts };
	}
}
