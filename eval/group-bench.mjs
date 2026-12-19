/**
 * group-bench.mjs —— 群聊拟人化 E1–E5 离线可复现基准评估（支持可选 --mode local）。
 * 覆盖：
 *   E1 线程隔离与上下文结构化（回复箭头、旁观增量、旁线折叠、主人在场隐私护栏）
 *   E2 跨发言人记忆归属隔离与防抖窗口主人保护
 *   E3 话语权刹车（Share-of-Voice）、跑题退让与零接茬收声退场
 *   E4 在途滚动漂移引用、陈旧插话中止、大群快刷单泡上限与活跃节奏缩短
 *   E5 双桶思考路由、终结词让位、一阶表情轻响应、庆生/起哄区分与通知正反馈
 */
import { pathToFileURL } from 'node:url';
import { openDatabase, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { recordEvent } from '../lib/memory/store.js';
import { DEFAULT_CONFIG, deepMerge } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { GroupSocial } from '../lib/dialogue/group-social.js';
import { detectGroupAddressee } from '../lib/channels/addressee.js';
import { GroupInterjectController, pickGroupReactionEmojiId } from '../lib/channels/interject-controller.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { planTypingTiming } from '../lib/expression/typing.js';
import { normalizeMessageEvent } from '../lib/channels/onebot.js';

function makeCfg(overrides = {}) {
	const base = deepMerge(DEFAULT_CONFIG, {
		qq: {
			enabled: true,
			masterQqUin: '10000',
			allGroups: true,
			groupsEnabled: true,
			groupMentionOnly: false,
			debounceMinMs: 0,
			debounceMaxMs: 0,
			quietHours: { enabled: false, startHour: 1, endHour: 7, allowMaster: true },
			groupInterject: {
				enabled: true,
				minIntervalMin: 15,
				maxIntervalMin: 15,
				minBurstReplies: 5,
				maxBurstReplies: 10,
				sessionIdleMin: 10,
				minJoinProbability: 0.2,
				maxShareOfVoice: 0.35,
				zeroUptakeLimit: 3,
				emojiLikeEnabled: true,
				reactionGrayMinProb: 0.18
			}
		}
	});
	return deepMerge(base, overrides);
}

function makeFakeGateway(cfg, { nowRef, replyText = '嗯嗯挺离谱的', emojiLikes = [], digests = [], completeFn = null, random = () => 0.1 } = {}) {
	const db = openDatabase({ filePath: ':memory:' });
	const sent = [];
	const groupSocial = new GroupSocial();
	const router = new ModelRouter(() => cfg, { now: () => nowRef.t });
	const pipeline = new DialoguePipeline({
		db,
		router,
		usage: new UsageTracker(db, { now: () => nowRef.t }),
		affect: new AffectEngine(db, { now: () => nowRef.t }),
		embedder: { enabled: false },
		worker: null,
		getConfig: () => cfg,
		now: () => nowRef.t
	});
	// Attach explicitly (DialoguePipeline also creates one via groupSocialFor(db))
	const activeSocial = pipeline.groupSocial || groupSocial;
	const antiBan = new AntiBanGuard({
		db,
		getConfig: () => cfg,
		now: () => nowRef.t
	});
	const interjectController = new GroupInterjectController({
		db,
		router,
		getConfig: () => cfg,
		completeFn: completeFn ?? (async () => ({
			ok: true,
			text: JSON.stringify({ valueAdd: '自然接话', joinProbability: 0.75, suggestedTurns: 6, strategy: '接梗顺话', reason: '合适' })
		})),
		now: () => nowRef.t,
		random
	});
	let msgCounter = 0;
	const channel = {
		selfId: '99999',
		isFriend: () => true,
		markGroupRead: async () => true,
		markPrivateRead: async () => true,
		setTyping: async () => true,
		setMsgEmojiLike: async (messageId, emojiId) => {
			emojiLikes.push({ messageId: String(messageId), emojiId: String(emojiId) });
			return true;
		},
		send: async (targetId, segs) => {
			const id = `bot-${++msgCounter}`;
			sent.push({ targetId: String(targetId), segs, id });
			return id;
		},
		sendGroupMsg: async (gid, segs) => {
			const id = `bot-${++msgCounter}`;
			sent.push({ gid: String(gid), segs, id });
			return { message_id: id };
		},
		sendPrivateMsg: async (uid, segs) => {
			const id = `bot-${++msgCounter}`;
			sent.push({ uid: String(uid), segs, id });
			return { message_id: id };
		}
	};
	const digester = {
		digestTurn: async (payload) => { digests.push(payload); }
	};
	const gateway = new QqGateway({
		db,
		channel,
		antiBan,
		outbox: null,
		pipeline,
		digester,
		consolidator: null,
		interjectController,
		getConfig: () => cfg,
		generateReplyFn: async () => (typeof replyText === 'function' ? replyText() : replyText),
		delayFn: async () => {},
		random,
		now: () => nowRef.t
	});
	const sendGroup = async (uid, text, { msgId, groupId = '30001', nickname = '', mentioned = false, replyId = '' } = {}) => {
		const raw = {
			post_type: 'message',
			message_type: 'group',
			sub_type: 'normal',
			self_id: '99999',
			group_id: groupId,
			user_id: uid,
			message_id: msgId || `m-${++msgCounter}`,
			raw_message: mentioned ? `[CQ:at,qq=99999] ${text}` : text,
			sender: { user_id: uid, nickname: nickname || `群友${uid}` },
			message: [
				...(replyId ? [{ type: 'reply', data: { id: String(replyId) } }] : []),
				...(mentioned ? [{ type: 'at', data: { qq: '99999' } }] : []),
				{ type: 'text', data: { text } }
			]
		};
		return gateway.handleRawEvent(raw);
	};
	return { db, pipeline, groupSocial: activeSocial, router, interjectController, gateway, sent, sendGroup, antiBan };
}

function recordCheck(bucket, name, pass, detail = '') {
	bucket.total += 1;
	if (pass) bucket.passed += 1;
	else bucket.failures.push({ name, detail });
}

export async function runGroupBench({ mode = 'offline' } = {}) {
	const dimensions = {
		E1_thread_context: { passed: 0, total: 0, failures: [] },
		E2_attribution: { passed: 0, total: 0, failures: [] },
		E3_brake_retreat: { passed: 0, total: 0, failures: [] },
		E4_drift_ecology: { passed: 0, total: 0, failures: [] },
		E5_routing_reaction: { passed: 0, total: 0, failures: [] }
	};

	// --- E1: Thread isolation, reply arrows, bystander delta, side-thread folding, master privacy cue ---
	{
		const nowRef = { t: new Date('2026-06-15T14:00:00').getTime() };
		const cfg = makeCfg();
		const { db, pipeline, groupSocial, gateway } = makeFakeGateway(cfg, { nowRef });
		try {
			const master = resolveOrCreateQqPerson(db, { qqUin: '10000', nickname: '阿辰', masterQqUin: '10000', now: nowRef.t });
			const alice = resolveOrCreateQqPerson(db, { qqUin: '20001', nickname: '小红', now: nowRef.t });
			const bob = resolveOrCreateQqPerson(db, { qqUin: '20002', nickname: '老王', now: nowRef.t });
			const carol = resolveOrCreateQqPerson(db, { qqUin: '20003', nickname: '阿强', now: nowRef.t });
			const t0 = nowRef.t;

			recordEvent(db, { sessionId: 'group:30001', channelId: 'group:30001', ownerId: `user:${master.canonical_id}`, role: 'assistant', content: '上一轮我说过了', msgId: 'b1', now: t0 - 6 * 60_000 });
			const mainObs = groupSocial.observe({ groupId: '30001', userId: '20001', messageId: 'a1', text: '猫咪打翻水杯了' }, { now: t0 - 5 * 60_000, ownerId: `user:${alice.canonical_id}`, senderName: '小红', target: 'broadcast' });
			recordEvent(db, { sessionId: 'group:30001', channelId: 'group:30001', ownerId: `user:${alice.canonical_id}`, role: 'user', content: '猫咪打翻水杯了', msgId: 'a1', now: t0 - 5 * 60_000 });

			// Reply arrow to a1
			groupSocial.observe({ groupId: '30001', userId: '20002', messageId: 'b2', replyId: 'a1', text: '我家猫也这样' }, { now: t0 - 4 * 60_000, ownerId: `user:${bob.canonical_id}`, senderName: '老王', replyToName: '小红', target: 'peer' });
			recordEvent(db, { sessionId: 'group:30001', channelId: 'group:30001', ownerId: `user:${bob.canonical_id}`, role: 'user', content: '我家猫也这样', msgId: 'b2', now: t0 - 4 * 60_000 });

			// 5 off-thread lines so at least 3 sit before the latest 3 tail lines and fold
			for (let i = 0; i < 5; i++) {
				const mid = `side-${i}`;
				const txt = `晚饭点什么外卖第${i}轮`;
				groupSocial.observe({ groupId: '30001', userId: '20003', messageId: mid, text: txt }, { now: t0 - (3.5 - i * 0.1) * 60_000, ownerId: `user:${carol.canonical_id}`, senderName: '阿强', target: 'broadcast' });
				recordEvent(db, { sessionId: 'group:30001', channelId: 'group:30001', ownerId: `user:${carol.canonical_id}`, role: 'user', content: txt, msgId: mid, now: t0 - (3.5 - i * 0.1) * 60_000 });
			}
			// Master appears in recent lines
			groupSocial.observe({ groupId: '30001', userId: '10000', messageId: 'm-hi', text: '刚开完会' }, { now: t0 - 30_000, ownerId: `user:${master.canonical_id}`, senderName: '阿辰', target: 'broadcast' });
			recordEvent(db, { sessionId: 'group:30001', channelId: 'group:30001', ownerId: `user:${master.canonical_id}`, role: 'user', content: '刚开完会', msgId: 'm-hi', now: t0 - 30_000 });

			const turn = await pipeline.prepareTurn({
				ownerId: `user:${alice.canonical_id}`,
				speakerName: '小红',
				scope: 'group',
				groupId: '30001',
				channel: 'qq_group',
				text: '真的头疼',
				activeThreadId: mainObs.thread,
				coSpeakers: ['老王']
			});
			const ctx = turn.dynamicContext;
			recordCheck(dimensions.E1_thread_context, 'reply_arrow_format', /^- 老王\(回→小红\): 我家猫也这样$/m.test(ctx), 'missing reply arrow or bad colon');
			recordCheck(dimensions.E1_thread_context, 'no_colon_in_speaker_label', (ctx.match(/\[近期群聊对话流\]\n([\s\S]*?)(?:\n\n|\n\[)/)?.[1] || '').split('\n').every(l => /^- [^:\n]+: /.test(l)), 'speaker label contains colon');
			recordCheck(dimensions.E1_thread_context, 'bystander_delta', /距我上次发言\d+分钟，期间群里过了\d+条/.test(ctx), 'missing bystander delta');
			recordCheck(dimensions.E1_thread_context, 'side_thread_folded', /另有\d+条旁线聊天已折叠/.test(ctx), 'missing side thread folding');
			recordCheck(dimensions.E1_thread_context, 'master_privacy_cue', /主人在场，私聊隐私绝不在群里提起/.test(ctx), 'missing master privacy cue');
			recordCheck(dimensions.E1_thread_context, 'group_context_block', /\[群聊在场与节奏\]/.test(ctx), 'missing [群聊在场与节奏] block');
			// Snapshot stays 100% hashed
			const snapStr = JSON.stringify(groupSocial.snapshot('30001', t0));
			recordCheck(dimensions.E1_thread_context, 'snapshot_privacy_hashed', !/20001|20002|小红|老王|猫咪打翻水杯/.test(snapStr), 'raw metadata leaked into snapshot');
		} finally {
			gateway.stop();
			db.close();
		}
	}

	// --- E2: Zero cross-speaker memory attribution & master preservation ---
	{
		const nowRef = { t: new Date('2026-06-15T14:00:00').getTime() };
		const digests = [];
		const cfg = makeCfg({ qq: { debounceMinMs: 5000, debounceMaxMs: 5000 } });
		const { db, gateway, sendGroup } = makeFakeGateway(cfg, { nowRef, digests, replyText: '收到啦' });
		try {
			const r1 = await sendGroup('20001', '我明天去爬山', { msgId: 'e2-1', nickname: '小红', mentioned: true });
			const r2 = await sendGroup('20002', '你今晚吃啥', { msgId: 'e2-2', nickname: '老王', mentioned: true });
			await gateway.flushBatch('group:30001');
			await new Promise(r => setImmediate(r));
			const aliceDigest = digests.find(d => d.userText.includes('爬山'));
			const bobDigest = digests.find(d => d.userText.includes('吃啥'));
			recordCheck(dimensions.E2_attribution, 'earlier_speaker_no_false_reply', Boolean(aliceDigest && aliceDigest.replyText === ''), JSON.stringify({ r1, r2, aliceDigest }));
			recordCheck(dimensions.E2_attribution, 'latest_speaker_gets_reply', Boolean(bobDigest && bobDigest.replyText === '收到啦'), JSON.stringify({ r1, r2, bobDigest }));

			// Master arrives first, stranger arrives second inside same debounce window
			digests.length = 0;
			const rm = await sendGroup('10000', '小鱼今晚吃什么', { msgId: 'e2-m1', nickname: '阿辰', mentioned: true });
			const rs = await sendGroup('20003', '哈哈我也饿了', { msgId: 'e2-s1', nickname: '阿强', mentioned: true });
			const buf = gateway.buffers.get('group:30001');
			recordCheck(dimensions.E2_attribution, 'master_preserved_in_buffer', Boolean(buf?.isMaster === true && buf?.person?.is_master === 1), JSON.stringify({ rm, rs, isMaster: buf?.isMaster, masterFlag: buf?.person?.is_master }));
			await gateway.flushBatch('group:30001');
		} finally {
			gateway.stop();
			db.close();
		}
	}

	// --- E3: Share-of-Voice brake, off-thread yield, zero-uptake retreat ---
	{
		const nowRef = { t: new Date('2026-06-15T14:00:00').getTime() };
		const cfg = makeCfg();
		const { db, interjectController, gateway } = makeFakeGateway(cfg, { nowRef });
		try {
			// Open an active session bound to thread-A
			interjectController.forceCheckWindowNow('30001');
			const joinRes = await interjectController.evaluateIncoming({
				groupId: '30001',
				channelId: 'group:30001',
				msg: { text: '这个番真好看', _threadId: 'thread-A' },
				person: { display_name: '小红' },
				threadId: 'thread-A'
			});
			recordCheck(dimensions.E3_brake_retreat, 'session_opened_with_thread', joinRes.allow && joinRes.active.threadId === 'thread-A', JSON.stringify(joinRes));

			// Off-thread yield (explicit reply into a different thread)
			const offRes = await interjectController.evaluateIncoming({
				groupId: '30001',
				channelId: 'group:30001',
				msg: { text: '哈哈好离谱', replyId: 'other-thread-msg', _threadId: 'thread-B' },
				person: { display_name: '老王' },
				threadId: 'thread-B'
			});
			recordCheck(dimensions.E3_brake_retreat, 'off_thread_yield_suggests_reaction', !offRes.allow && offRes.reason === 'off_thread_yield' && offRes.suggestReaction === true, JSON.stringify(offRes));

			// Share-of-Voice brake (only fires when rows >= 8)
			for (let i = 0; i < 6; i++) {
				recordEvent(db, { sessionId: 'group:30001', channelId: 'group:30001', ownerId: 'user:u1', role: 'user', content: `闲聊 ${i}`, now: nowRef.t + i * 1000 });
			}
			for (let i = 0; i < 4; i++) {
				recordEvent(db, { sessionId: 'group:30001', channelId: 'group:30001', ownerId: 'user:u1', role: 'assistant', content: `我接 ${i}`, now: nowRef.t + (6 + i) * 1000 });
			}
			const brakeRes = await interjectController.evaluateIncoming({
				groupId: '30001',
				channelId: 'group:30001',
				msg: { text: '继续聊', _threadId: 'thread-A' },
				person: { display_name: '小红' },
				threadId: 'thread-A'
			});
			recordCheck(dimensions.E3_brake_retreat, 'share_of_voice_brake_fires', !brakeRes.allow && brakeRes.reason === 'share_of_voice_brake', JSON.stringify(brakeRes));

			// Zero-uptake retreat with 1.35x cooloff
			interjectController.noteGroupReplySent('30001', '小红');
			const baseWindowMs = 15 * 60_000;
			let retreatRes = null;
			for (let i = 0; i < 3; i++) {
				retreatRes = interjectController.noteGroupMessageObserved('30001', { isBot: false, repliesToBot: false, mentionsBot: false, threadId: 'thread-B' });
			}
			const expectedCooloff = Math.round(baseWindowMs * 1.35);
			recordCheck(dimensions.E3_brake_retreat, 'zero_uptake_retreat_cooloff', Boolean(retreatRes?.retreated && retreatRes.nextWindowAt - nowRef.t >= expectedCooloff), JSON.stringify(retreatRes));
		} finally {
			gateway.stop();
			db.close();
		}
	}

	// --- E4: Drift quote, stale interject abort, fast_large single bubble cap, active typing ---
	{
		const nowRef = { t: new Date('2026-06-15T14:00:00').getTime() };
		const cfg = makeCfg({ qq: { groupMentionOnly: true, debounceMinMs: 0, debounceMaxMs: 0 } });
		const { db, gateway, groupSocial, sent } = makeFakeGateway(cfg, { nowRef, replyText: '第一句。\n\n第二句。\n\n第三句。' });
		try {
			// Test drift >= 4 aborts stale interject
			const entryStale = {
				isInterjectReply: true,
				groupId: '30001',
				hasMaster: false,
				person: resolveOrCreateQqPerson(db, { qqUin: '20001', nickname: '小红', now: nowRef.t }),
				isMaster: false,
				chatType: 'group',
				messages: [{ userId: '20001', targetId: '30001', messageId: 'd-1', text: '聊点啥', _groupSeq: 1 }],
				receipts: new Set()
			};
			gateway.groupMsgSeq.set('30001', 5);
			const abortRes = await gateway._runFlushSend('group:30001', entryStale, {
				isGroup: true,
				msgs: entryStale.messages,
				latest: entryStale.messages[0],
				combinedText: '聊点啥',
				speakerText: '聊点啥',
				preferVoiceFirst: false,
				ownerId: `user:${entryStale.person.canonical_id}`,
				turn: { turnId: 't-stale', sceneFrame: { scene: 'casual_chat' }, affect: { state: {} }, affectParams: {}, groupEcology: { mode: 'normal' }, recalled: { items: [] }, route: {} },
				gated: { text: '好的', passed: true, hits: [] },
				driftBaselineSeq: 1
			});
			recordCheck(dimensions.E4_drift_ecology, 'stale_interject_aborted_on_drift4', abortRes.blockedReason === 'interject_drifted_stale' && sent.length === 0, JSON.stringify(abortRes));

			// Test drift >= 2 quotes + fast_large caps maxBubbles = 1
			gateway.groupMsgSeq.set('30001', 3);
			const fastRes = await gateway._runFlushSend('group:30001', {
				isInterjectReply: false,
				groupId: '30001',
				hasMaster: false,
				person: entryStale.person,
				isMaster: false,
				chatType: 'group',
				messages: [{ userId: '20001', targetId: '30001', messageId: 'd-2', text: '在吗', _groupSeq: 1 }],
				receipts: new Set()
			}, {
				isGroup: true,
				msgs: [{ userId: '20001', targetId: '30001', messageId: 'd-2', text: '在吗', _groupSeq: 1 }],
				latest: { userId: '20001', targetId: '30001', messageId: 'd-2', text: '在吗', _groupSeq: 1 },
				combinedText: '在吗',
				speakerText: '在吗',
				preferVoiceFirst: false,
				ownerId: `user:${entryStale.person.canonical_id}`,
				turn: { turnId: 't-fast', sceneFrame: { scene: 'casual_chat' }, affect: { state: {} }, affectParams: {}, groupEcology: { mode: 'fast_large' }, recalled: { items: [] }, route: {} },
				gated: { text: '第一句。\n\n第二句。\n\n第三句。', passed: true, hits: [] },
				driftBaselineSeq: 1
			});
			const firstReplySegs = sent[0]?.segs || [];
			const hasQuote = firstReplySegs.some(s => s.type === 'reply' && s.data?.id === 'd-2');
			recordCheck(dimensions.E4_drift_ecology, 'drift2_triggers_quote', hasQuote, JSON.stringify(firstReplySegs));
			recordCheck(dimensions.E4_drift_ecology, 'fast_large_caps_single_bubble', fastRes.sentCount === 1, JSON.stringify(fastRes));

			// Active group typing pace shrinks readMs & thinkMs
			const coldTiming = planTypingTiming('今天挺开心', { isFirst: true, incomingLength: 20, isGroup: true, recentlyActiveInGroup: false, random: () => 0.5 });
			const warmTiming = planTypingTiming('今天挺开心', { isFirst: true, incomingLength: 20, isGroup: true, recentlyActiveInGroup: true, random: () => 0.5 });
			recordCheck(dimensions.E4_drift_ecology, 'active_group_faster_read_think', warmTiming.readMs < coldTiming.readMs && warmTiming.thinkMs < coldTiming.thinkMs, JSON.stringify({ coldTiming, warmTiming }));

			// Group ecology detects fast_large when >= 8 active speakers
			for (let i = 0; i < 8; i++) {
				groupSocial.observe({ groupId: '99001', userId: `s${i}`, messageId: `ec-${i}`, text: `消息${i}` }, { now: nowRef.t });
			}
			const eco = groupSocial.getEcologicalProfile('99001', nowRef.t);
			recordCheck(dimensions.E4_drift_ecology, 'ecology_detects_fast_large', eco.mode === 'fast_large', JSON.stringify(eco));
		} finally {
			gateway.stop();
			db.close();
		}
	}

	// --- E5: Flash 2-bucket routing, terminal reaction yield, emoji-like, celebration vs mob, notice uptake ---
	{
		const nowRef = { t: new Date('2026-06-15T14:00:00').getTime() };
		const emojiLikes = [];
		const cfg = makeCfg();
		const { db, gateway, groupSocial, interjectController, router, sendGroup } = makeFakeGateway(cfg, { nowRef, emojiLikes });
		try {
			const fastRoute = router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'casual_chat', complexity: 'fast' });
			const highRoute = router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'casual_chat', complexity: 'high' });
			recordCheck(dimensions.E5_routing_reaction, 'router_fast_vs_high_buckets', fastRoute.reasoningEffort === 'low' && highRoute.reasoningEffort === 'high', JSON.stringify({ fast: fastRoute.reasoningEffort, high: highRoute.reasoningEffort }));

			// Terminal reaction yield vs real follow-up continuity
			const lastBot = { at: nowRef.t - 10_000, targetUserId: '20001' };
			const yieldRes = detectGroupAddressee({ msg: { userId: '20001', text: '哈哈哈哈' }, lastBotReply: lastBot, now: nowRef.t });
			const followRes = detectGroupAddressee({ msg: { userId: '20001', text: '那你平时喜欢喝啥' }, lastBotReply: lastBot, now: nowRef.t });
			recordCheck(dimensions.E5_routing_reaction, 'terminal_reaction_yields', yieldRes.reason === 'terminal_reaction_yield' && yieldRes.target === 'broadcast', JSON.stringify(yieldRes));
			recordCheck(dimensions.E5_routing_reaction, 'question_keeps_followup', followRes.reason === 'followup_continuity' && followRes.target === 'bot', JSON.stringify(followRes));

			// Gateway reacts with setMsgEmojiLike on terminal reaction yield
			gateway.lastBotGroupReply.set('30001', lastBot);
			const gwYield = await sendGroup('20001', '笑死', { msgId: 'e5-laugh' });
			await new Promise(r => setImmediate(r));
			recordCheck(dimensions.E5_routing_reaction, 'gateway_emoji_like_on_yield', gwYield.reason === 'terminal_reaction_yield' && emojiLikes.some(e => e.messageId === 'e5-laugh' && e.emojiId === '182'), JSON.stringify({ gwYield, emojiLikes }));

			// Harmless celebration vs toxic mob
			const g2 = new GroupSocial();
			g2.observe({ groupId: 'g-cel', userId: 'u1', messageId: 'c1', text: '生日快乐' }, { now: nowRef.t });
			g2.observe({ groupId: 'g-cel', userId: 'u2', messageId: 'c2', text: '生日快乐！' }, { now: nowRef.t + 1000 });
			const cel = g2.observe({ groupId: 'g-cel', userId: 'u3', messageId: 'c3', text: '生日快乐~' }, { now: nowRef.t + 2000 });
			recordCheck(dimensions.E5_routing_reaction, 'celebration_not_pile_on', cel.pileOn === false && cel.harmlessCelebration === true, JSON.stringify(cel));

			const g3 = new GroupSocial();
			g3.observe({ groupId: 'g-mob', userId: 'u1', messageId: 'm1', text: '来一个' }, { now: nowRef.t });
			g3.observe({ groupId: 'g-mob', userId: 'u2', messageId: 'm2', text: '来一个' }, { now: nowRef.t + 1000 });
			const mob = g3.observe({ groupId: 'g-mob', userId: 'u3', messageId: 'm3', text: '来一个' }, { now: nowRef.t + 2000 });
			recordCheck(dimensions.E5_routing_reaction, 'non_celebration_chant_still_pile_on', mob.pileOn === true, JSON.stringify(mob));

			// Notice uptake: group_msg_emoji_like + essence on bot's own message raise adaptiveBonus
			db.prepare(`INSERT OR REPLACE INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run('group:30001', 'bot-own-1', '99999', 1, '你好', nowRef.t);
			await gateway.handleRawEvent({ post_type: 'notice', notice_type: 'group_msg_emoji_like', group_id: '30001', user_id: '20001', message_id: 'bot-own-1', likes: [{ emoji_id: '76', count: 1 }] });
			await gateway.handleRawEvent({ post_type: 'notice', notice_type: 'essence', group_id: '30001', sender_id: '99999', operator_id: '10000', message_id: 'bot-own-1' });
			const bonus = interjectController.states.get('30001')?.adaptiveBonus || 0;
			recordCheck(dimensions.E5_routing_reaction, 'notice_uptake_boosts_adaptive_bonus', bonus > 0, String(bonus));

			// Pick emoji helper mapping
			recordCheck(dimensions.E5_routing_reaction, 'emoji_picker_mapping', pickGroupReactionEmojiId('哈哈') === '182' && pickGroupReactionEmojiId('生日快乐') === '144' && pickGroupReactionEmojiId('晚安') === '66' && pickGroupReactionEmojiId('收到') === '76', 'unexpected emoji mapping');
		} finally {
			gateway.stop();
			db.close();
		}
	}

	const summary = {};
	let totalPassed = 0;
	let totalCases = 0;
	for (const [k, d] of Object.entries(dimensions)) {
		const rate = d.total > 0 ? Number((d.passed / d.total).toFixed(4)) : 0;
		summary[k] = { ...d, rate };
		totalPassed += d.passed;
		totalCases += d.total;
	}
	const ok = totalCases > 0 && totalPassed === totalCases;
	return {
		ok,
		mode,
		totalPassed,
		totalCases,
		passRate: totalCases > 0 ? Number((totalPassed / totalCases).toFixed(4)) : 0,
		dimensions: summary
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const modeIdx = process.argv.indexOf('--mode');
	const mode = modeIdx >= 0 && process.argv[modeIdx + 1] ? process.argv[modeIdx + 1] : 'offline';
	const res = await runGroupBench({ mode });
	console.log(JSON.stringify(res, null, 2));
	if (!res.ok) process.exit(1);
}
