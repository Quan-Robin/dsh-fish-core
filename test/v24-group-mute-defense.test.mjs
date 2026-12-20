import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AntiBanGuard, isOutboundErrorLeak, sanitizeGroupOutboundCommand } from '../lib/channels/anti-ban.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { GroupInterjectController } from '../lib/channels/interject-controller.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { Outbox } from '../lib/channels/outbox.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';

function makeGroupRaw({ groupId = '880001', userId = '30001', nickname = '群友', messageId = 'm1', selfId = '99999', mentioned = false, text = '', replyId = '', senderIsBot = false }) {
	const message = [];
	if (replyId) message.push({ type: 'reply', data: { id: replyId } });
	if (mentioned) message.push({ type: 'at', data: { qq: selfId } });
	if (text) message.push({ type: 'text', data: { text } });
	return {
		post_type: 'message',
		message_type: 'group',
		group_id: groupId,
		user_id: userId,
		self_id: selfId,
		message_id: messageId,
		sender: { user_id: userId, nickname, is_bot: senderIsBot },
		message
	};
}

function makeHarness({ cfgOverrides = {}, mockChannelExtra = {}, generateReplyFn = async () => '收到' } = {}) {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.groupMentionOnly = false;
	cfg.qq.masterQqUin = '10001';
	cfg.qq.debounceMinMs = 0;
	cfg.qq.debounceMaxMs = 0;
	cfg.qq.markReadOnReply = false;
	cfg.qq.typingIndicator = false;
	if (cfgOverrides.qq) Object.assign(cfg.qq, cfgOverrides.qq);
	if (cfgOverrides.learning) Object.assign(cfg.learning, cfgOverrides.learning);
	if (cfgOverrides.qq?.groupInterject) Object.assign(cfg.qq.groupInterject, cfgOverrides.qq.groupInterject);

	const clock = { ts: new Date('2026-12-20T14:00:00').getTime() };
	const now = () => clock.ts;
	ensureMasterPerson(db, now(), { masterQqUin: '10001' });

	const sent = [];
	const mockChannel = {
		connected: true,
		selfId: '99999',
		async send(channelId, segs) {
			sent.push({ channelId, segs });
			return `msg-${sent.length}`;
		},
		async markGroupRead() {},
		async markPrivateRead() {},
		async setTyping() { return false; },
		...mockChannelExtra
	};
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now });
	const outbox = new Outbox({ db, channel: mockChannel, antiBan, now });
	const fishShield = new FishShield({ db, getConfig: () => cfg, now });
	const slang = new SlangStore(db, { now });
	const groupLearner = new GroupLearner({ db, slangStore: slang, fishShield, getConfig: () => cfg, now });
	const pipeline = new DialoguePipeline({
		db,
		affect: new AffectEngine(db, { now }),
		router: new ModelRouter(() => cfg, { now }),
		usage: new UsageTracker(db, { now }),
		embedder: { isEnabled: () => false },
		worker: { enqueueRealtime() {} },
		getConfig: () => cfg,
		now
	});
	const interjectController = new GroupInterjectController({
		db,
		antiBan,
		getConfig: () => cfg,
		now,
		completeFn: async () => ({ ok: true, text: JSON.stringify({ valueAdd: '接梗', joinProbability: 0.9, suggestedTurns: 5, strategy: '接梗顺话', reason: '合适' }) })
	});
	const gateway = new QqGateway({
		db,
		channel: mockChannel,
		antiBan,
		outbox,
		pipeline,
		fishShield,
		groupLearner,
		interjectController,
		getConfig: () => cfg,
		delayFn: async () => {},
		now,
		generateReplyFn
	});

	return { db, cfg, clock, now, sent, mockChannel, antiBan, fishShield, groupLearner, interjectController, gateway };
}

test('v24.1: bare group command prefixes (/ and #sl) are sanitized while replied/@ commands stay intact', async () => {
	assert.equal(sanitizeGroupOutboundCommand('/help'), '／help');
	assert.equal(sanitizeGroupOutboundCommand('  /鱼 继续'), '  ／鱼 继续');
	assert.equal(sanitizeGroupOutboundCommand('#sl'), '＃sl');
	assert.equal(sanitizeGroupOutboundCommand('  #SL  '), '  ＃SL  ');
	assert.equal(sanitizeGroupOutboundCommand('#sl 测试不是完整匹配'), '#sl 测试不是完整匹配');
	assert.equal(sanitizeGroupOutboundCommand('/help', { hasReplyOrAt: true }), '/help');
	assert.equal(sanitizeGroupOutboundCommand('#sl', { hasReplyOrAt: true }), '#sl');

	const h = makeHarness();
	try {
		// Bare outbound /help is sanitized
		const r1 = await h.gateway.sendBubbles('group:880001', '880001', ['/help'], { chatType: 'group' });
		assert.equal(r1.sentCount, 1);
		assert.equal(h.sent[0].segs[0].data.text, '／help');

		// INVALID_REPLY fallback stripping reply segment MUST still sanitize leading /
		let attempt = 0;
		h.mockChannel.send = async (channelId, segs) => {
			attempt += 1;
			if (attempt === 1 && segs.some((s) => s.type === 'reply')) {
				throw Object.assign(new Error('reply target invalid'), { retcode: 1200, action: 'send_group_msg' });
			}
			h.sent.push({ channelId, segs });
			return 'ok-fallback';
		};
		await h.gateway.sendBubbles('group:880001', '880001', ['/test'], { chatType: 'group', replyTo: 'gone-1' });
		assert.equal(attempt, 2);
		const lastSeg = h.sent.at(-1).segs;
		assert.equal(lastSeg.some((s) => s.type === 'reply'), false);
		assert.equal(lastSeg[0].data.text, '／test');
	} finally {
		h.gateway.stop();
		h.db.close();
	}
});

test('v24.2: 10-second burst cap (4/10s default) merges bubbles and blocks the 5th send before mute threshold', async () => {
	const h = makeHarness();
	try {
		for (let i = 0; i < 4; i++) {
			assert.equal(h.antiBan.checkOutboundAllowed({ chatType: 'group', targetId: '880001', bubbleCount: 1 }).allow, true);
			h.antiBan.recordOutboundSent({ chatType: 'group', targetId: '880001', bubbleCount: 1, msgId: `m${i}` });
		}
		const fifth = h.antiBan.checkOutboundAllowed({ chatType: 'group', targetId: '880001', bubbleCount: 1 });
		assert.equal(fifth.allow, false);
		assert.equal(fifth.reason, 'group_burst_10s_limit');

		// After 10s elapses, window reopens
		h.clock.ts += 10_001;
		assert.equal(h.antiBan.checkOutboundAllowed({ chatType: 'group', targetId: '880001', bubbleCount: 2 }).allow, true);

		// When at 3/4 in 10s, sending 2 bubbles auto-merges into 1
		h.antiBan.recordOutboundSent({ chatType: 'group', targetId: '880001', bubbleCount: 3, msgId: 'mb' });
		const mergedRes = await h.gateway.sendBubbles('group:880001', '880001', ['第一句', '第二句'], { chatType: 'group' });
		assert.equal(mergedRes.sentCount, 1);
		assert.equal(h.sent[0].segs[0].data.text, '第一句\n第二句');
	} finally {
		h.gateway.stop();
		h.db.close();
	}
});

test('v24.3: 20-message bot/susp chain tracker excludes ai_whitelisted from resetting, brakes interjection, allows confirmed human @, and resets on human msg', async () => {
	const h = makeHarness({
		cfgOverrides: { qq: { groupInterject: { enabled: true, minIntervalMin: 1, maxIntervalMin: 1, minJoinProbability: 0.2 } } }
	});
	try {
		// Whitelist a high-humanlike AI account — must NOT count as human for chain reset
		h.fishShield._promoteHighHumanlike({ uid: '400001', nickname: 'GLM小鱼', groupId: '880001', humanlikeScore: 88, evidenceTag: 'afeng_human_verified', now: h.now() });
		assert.equal(h.fishShield.classifyChainIdentity('400001'), 'ai_whitelisted');

		// 12 consecutive non-human messages reach warn level
		for (let i = 0; i < 12; i++) {
			h.antiBan.recordGroupChainEvent('880001', { isHuman: false, userId: '400001', kind: 'ai_whitelisted', at: h.now() });
		}
		assert.equal(h.antiBan.getGroupBotChainStatus('880001').warn, true);
		assert.equal(h.antiBan.getGroupBotChainStatus('880001').brake, false);

		// At warn level, ai_whitelisted speaker must NOT trigger interjection
		h.interjectController.forceCheckWindowNow('880001');
		const warnRes = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '400001', nickname: 'GLM小鱼', messageId: 'ai-1', text: '大家好呀今天真开心' }));
		assert.equal(warnRes.accepted, false);
		assert.equal(warnRes.reason, 'bot_chain_warn_ai_speaker');

		// Reach brake level (15)
		for (let i = 0; i < 3; i++) {
			h.antiBan.recordGroupChainEvent('880001', { isHuman: false, userId: '400002', kind: 'bot', at: h.now() });
		}
		assert.equal(h.antiBan.getGroupBotChainStatus('880001').brake, true);

		// Non-human message (ai_whitelisted / susp) at brake level is strictly blocked
		const brakedAi = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '400001', nickname: 'GLM小鱼', messageId: 'ai-b', text: '继续唠嗑' }));
		assert.equal(brakedAi.accepted, false);
		assert.equal(brakedAi.reason, 'bot_chain_brake');

		// Even if an ai_whitelisted account directly @s the bot while braked, it stays blocked to prevent 2^n mute escalation
		const brakedAiAt = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '400001', nickname: 'GLM小鱼', messageId: 'ai-at', mentioned: true, text: '你接一句嘛' }));
		assert.equal(brakedAiAt.accepted, false);
		assert.equal(brakedAiAt.reason, 'bot_chain_brake');

		// Confirmed human direct @ IS still allowed (rule exempts replying to human @), resets the chain from 17 -> 0, and bot's own 1 reply brings it to 1
		const humanAt = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '30001', nickname: '真人小王', messageId: 'h-at', mentioned: true, text: '你在吗' }));
		assert.equal(humanAt.accepted, true);
		assert.equal(h.sent.length, 1);
		assert.equal(h.antiBan.getGroupBotChainStatus('880001').consecutiveNonHuman, 1);

		// After group_ban, interjection stays locked until a human speaks
		h.antiBan.markGroupAwaitingHumanAfterMute('880001');
		assert.equal(h.antiBan.getGroupBotChainStatus('880001').awaitingHumanAfterMute, true);
		h.antiBan.recordGroupChainEvent('880001', { isHuman: false, userId: '400001', kind: 'ai_whitelisted', at: h.now() });
		assert.equal(h.antiBan.getGroupBotChainStatus('880001').awaitingHumanAfterMute, true);
		h.antiBan.recordGroupChainEvent('880001', { isHuman: true, userId: '30001', kind: 'human', at: h.now() });
		assert.equal(h.antiBan.getGroupBotChainStatus('880001').awaitingHumanAfterMute, false);
	} finally {
		h.gateway.stop();
		h.db.close();
	}
});

test('v24.4: outbound error leak guard blocks error texts and self-silences group after 3 hits in 1 hour', async () => {
	assert.equal(isOutboundErrorLeak('运行出错'), true);
	assert.equal(isOutboundErrorLeak('余额不足'), true);
	assert.equal(isOutboundErrorLeak('{"error":{"code":"insufficient_quota"}}'), true);
	assert.equal(isOutboundErrorLeak('429 Too Many Requests'), true);
	assert.equal(isOutboundErrorLeak('我钱包余额不足以买房哈哈'), false);
	assert.equal(isOutboundErrorLeak('今天中午吃了黄焖鸡'), false);

	const h = makeHarness();
	try {
		const b1 = await h.gateway.sendBubbles('group:880001', '880001', ['运行出错'], { chatType: 'group' });
		const b2 = await h.gateway.sendBubbles('group:880001', '880001', ['余额不足'], { chatType: 'group' });
		const b3 = await h.gateway.sendBubbles('group:880001', '880001', ['{"error":"rate_limit_exceeded"}'], { chatType: 'group' });
		assert.equal(b1.blockedReason, 'outbound_error_leak');
		assert.equal(b2.blockedReason, 'outbound_error_leak');
		assert.equal(b3.blockedReason, 'outbound_error_leak');
		assert.equal(h.sent.length, 0);
		assert.equal(h.antiBan.isGroupMuted('880001'), true);
		assert.equal(h.antiBan.getGroupMuteInfo('880001')?.reason, 'error_leak_self_silence');
	} finally {
		h.gateway.stop();
		h.db.close();
	}
});

test('v24.5: FishShield decouples soft auto-shield (learning isolated, direct @ still answered) from hard shield (manual/official bot)', async () => {
	const h = makeHarness();
	try {
		// Seed a soft auto-shielded user (e.g. style/repeat false positive)
		h.db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('500001', 'auto', 'shielded', 80, '误伤真人', '880001', '多轮重复套话', '[]', 1, ?, ?)
		`).run(h.now(), h.now());
		assert.equal(h.fishShield.shouldBlockDirectReply('500001'), false);

		// Unaddressed message from soft auto-shielded user is still blocked
		const unaddr = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '500001', nickname: '误伤真人', messageId: 's-1', text: '普通一句话' }));
		assert.equal(unaddr.accepted, false);
		assert.equal(unaddr.reason, 'bot_shielded');

		// Direct @ from soft auto-shielded user IS answered, while staying excluded from GroupLearner
		const atRes = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '500001', nickname: '误伤真人', messageId: 's-2', mentioned: true, text: '你在不在呀' }));
		assert.equal(atRes.accepted, true);
		assert.equal(h.groupLearner.getBufferedLines('group:880001').length, 0);

		// Hard shield (manual or official bot UIN) STILL blocks direct @
		h.fishShield.shieldManual('500002', { groupId: '880001', reason: '手动屏蔽' });
		assert.equal(h.fishShield.shouldBlockDirectReply('500002'), true);
		const manualRes = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '500002', messageId: 's-3', mentioned: true, text: '嗨' }));
		assert.equal(manualRes.reason, 'bot_shielded');

		assert.equal(h.fishShield.shouldBlockDirectReply('2854196310'), true);
	} finally {
		h.gateway.stop();
		h.db.close();
	}
});

test('v24.6: group_ban saves diagnostic snapshot and confirmed human @ auto-probes unmute status', async () => {
	let shutUpTs = 0;
	let probeCalls = 0;
	const h = makeHarness({
		mockChannelExtra: {
			async call(action) {
				if (action === 'get_group_member_info') {
					probeCalls += 1;
					return { data: { shut_up_timestamp: shutUpTs } };
				}
				return {};
			}
		}
	});
	try {
		h.antiBan.recordOutboundSent({ chatType: 'group', targetId: '880001', bubbleCount: 2, msgId: 'pre-1' });
		await h.gateway.handleRawEvent({
			post_type: 'notice',
			notice_type: 'group_ban',
			sub_type: 'ban',
			group_id: '880001',
			user_id: '99999',
			operator_id: '77777',
			self_id: '99999',
			duration: 600
		});
		assert.equal(h.antiBan.isGroupMuted('880001'), true);
		const snap = h.gateway.diagnostics().recentMutes[0];
		assert.ok(snap);
		assert.equal(snap.operatorId, '77777');
		assert.equal(snap.sentLast10s, 2);

		// Move forward 5s; simulate group manager still keeping mute (manual ban)
		h.clock.ts += 5000;
		shutUpTs = Math.floor(h.clock.ts / 1000) + 600;
		const stillMuted = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '30001', mentioned: true, messageId: 'p-1', text: '小鱼' }));
		assert.equal(stillMuted.reason, 'group_muted');
		assert.equal(probeCalls, 1);

		// Second failed probe marks mute as manual and stops further probing
		h.clock.ts += 9000;
		const stillMuted2 = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '30001', mentioned: true, messageId: 'p-2', text: '小鱼' }));
		assert.equal(stillMuted2.reason, 'group_muted');
		assert.equal(probeCalls, 2);
		assert.equal(h.antiBan.getGroupMuteInfo('880001')?.manual, true);

		// Third @ after manual flag does NOT probe again
		h.clock.ts += 9000;
		await h.gateway.handleRawEvent(makeGroupRaw({ userId: '30001', mentioned: true, messageId: 'p-3', text: '小鱼' }));
		assert.equal(probeCalls, 2);

		// Fresh auto-mute where human @ lifted the ban (shut_up_timestamp = 0) clears mute and accepts!
		h.antiBan.markGroupMuted('880001', 600, { reason: 'group_ban_notice', manual: false });
		h.clock.ts += 5000;
		shutUpTs = 0;
		const unmutedRes = await h.gateway.handleRawEvent(makeGroupRaw({ userId: '30001', mentioned: true, messageId: 'p-4', text: '醒醒' }));
		assert.equal(unmutedRes.accepted, true);
		assert.equal(probeCalls, 3);
		assert.equal(h.antiBan.isGroupMuted('880001'), false);
	} finally {
		h.gateway.stop();
		h.db.close();
	}
});
