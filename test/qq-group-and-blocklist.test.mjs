import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AntiBanGuard, classifySendError, syncGroupBlocklistFile } from '../lib/channels/anti-ban.js';
import { OneBotError } from '../lib/channels/onebot-forward-ws.js';
import { buildGroupAtTextSegments, normalizeMessageEvent } from '../lib/channels/onebot.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { Outbox } from '../lib/channels/outbox.js';

function makeGroupMessage({ groupId, userId, messageId = '9001', text = '你好', atSelf = false, selfId = '99999' }) {
	const segs = [];
	if (atSelf) segs.push({ type: 'at', data: { qq: selfId } });
	segs.push({ type: 'text', data: { text } });
	return {
		post_type: 'message',
		message_type: 'group',
		group_id: groupId,
		user_id: userId,
		self_id: selfId,
		message_id: messageId,
		sender: { nickname: `群友${userId}`, card: `名片${userId}` },
		message: segs
	};
}

test('Group blocklist & user blocklist override allGroups/allowList/@bot at both plugin and file layers', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-core-blk-'));
	const blkPath = join(tmpDir, 'snowluma-group-blocklist.json');
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.groupAllowList = ['555666'];
	cfg.qq.groupBlockList = ['555666'];
	cfg.qq.userBlockList = ['777888'];
	cfg.qq.masterQqUin = '10001';

	try {
		const ab = new AntiBanGuard({ db, getConfig: () => cfg });
		// 即使在 groupAllowList 且 allGroups=true 且 @bot，groupBlockList 仍绝对拒绝
		const blockedGroupMsg = normalizeMessageEvent(makeGroupMessage({ groupId: '555666', userId: '20002', atSelf: true, text: '小鱼出来' }), { selfId: '99999' });
		assert.equal(blockedGroupMsg.mentioned, true);
		assert.deepEqual(ab.checkInboundAllowed(blockedGroupMsg).reason, 'group_blocked');
		assert.equal(ab.checkOutboundAllowed({ chatType: 'group', targetId: '555666', bubbleCount: 1 }).reason, 'group_blocked');

		// 主人在屏蔽群里同样被屏蔽拦截（或未屏蔽群中被屏蔽人拦截）
		const blockedUserMsg = normalizeMessageEvent(makeGroupMessage({ groupId: '123456', userId: '777888', atSelf: true, text: '喂' }), { selfId: '99999' });
		assert.equal(ab.checkInboundAllowed(blockedUserMsg).reason, 'user_blocked');

		// 正常未屏蔽群放行
		const okMsg = normalizeMessageEvent(makeGroupMessage({ groupId: '123456', userId: '20002', atSelf: true, text: 'hi' }), { selfId: '99999' });
		assert.equal(ab.checkInboundAllowed(okMsg).allow, true);

		// 协议级同步文件写入校验
		syncGroupBlocklistFile(blkPath, ['555666', '666777']);
		const parsed = JSON.parse(readFileSync(blkPath, 'utf8'));
		assert.deepEqual(parsed.blockedGroups, ['555666', '666777']);
	} finally {
		db.close();
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('AntiBan isolates [group_muted] to that group without tripping global private breaker and marks [delivery_unconfirmed] as unknown', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	const dayNow = new Date('2026-06-01T14:00:00').getTime();

	try {
		const ab = new AntiBanGuard({ db, getConfig: () => cfg, now: () => dayNow });
		assert.equal(classifySendError(new OneBotError('[group_muted] 被禁言', { retcode: 120 })), 'group_muted');
		assert.equal(classifySendError(new OneBotError('[group_risk] 触发群风控', { retcode: 241 })), 'risk_block');
		assert.equal(classifySendError(new OneBotError('[delivery_unconfirmed] seq<=0', { retcode: 0 })), 'unknown');

		// 单群禁言不影响私聊也不熔断全局
		const k1 = ab.recordSendFailure(new OneBotError('[group_muted] 120', { retcode: 120 }), { chatType: 'group', targetId: '333444' });
		assert.equal(k1, 'group_muted');
		assert.equal(ab.isTripped(), false);
		assert.equal(ab.isGroupMuted('333444'), true);
		assert.equal(ab.checkOutboundAllowed({ chatType: 'private', targetId: '10001', bubbleCount: 1 }).allow, true);
		assert.equal(ab.checkOutboundAllowed({ chatType: 'group', targetId: '333444', bubbleCount: 1 }).reason, 'group_muted');

		ab.clearGroupMute('333444');
		assert.equal(ab.isGroupMuted('333444'), false);

		// [group_risk] 触发全局熔断
		ab.recordSendFailure(new OneBotError('[group_risk] 241', { retcode: 241 }), { chatType: 'group', targetId: '333444' });
		assert.equal(ab.isTripped(), true);
	} finally {
		db.close();
	}
});

test('QqGateway handles groupMentionOnly, group_ban mute, master blocklist commands, friend_input_status typing extension, and strict group Flash + privacy firewall', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-core-gw-'));
	const blkPath = join(tmpDir, 'blocklist.json');
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.groupAllowList = ['888001', '888002'];
	cfg.qq.groupMentionOnly = true;
	cfg.qq.masterQqUin = '10001';
	cfg.qq.debounceMinMs = 20;
	cfg.qq.debounceMaxMs = 25;
	cfg.qq.typingExtendMs = 500;
	cfg.qq.maxTypingDebounceMs = 1500;

	let fakeNow = new Date('2026-06-01T14:00:00').getTime();
	ensureMasterPerson(db, fakeNow, { masterQqUin: '10001' });

	const sentCalls = [];
	const mockChannel = {
		connected: true,
		selfId: '99999',
		async send(channelId, segs) {
			sentCalls.push({ channelId, segs });
			return String(1000 + sentCalls.length);
		},
		async markGroupRead() {},
		async markPrivateRead() {},
		async setTyping() { return false; }
	};

	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => fakeNow });
	const outbox = new Outbox({ db, channel: mockChannel, antiBan });
	const router = new ModelRouter(() => cfg, { now: () => fakeNow });
	const pipeline = new DialoguePipeline({
		db,
		affect: new AffectEngine(db, () => fakeNow),
		router,
		usage: new UsageTracker(db, () => fakeNow),
		embedder: { isEnabled: () => false },
		worker: { enqueueRealtime() {} },
		getConfig: () => cfg,
		now: () => fakeNow
	});
	// 写入只有私聊可见的工作记忆
	pipeline.workingMemory.mutate('user:master', { action: 'add', target: 'user', content: '私密身份证尾号9527' });

	let observedTurn = null;
	const gateway = new QqGateway({
		db,
		channel: mockChannel,
		antiBan,
		outbox,
		pipeline,
		proactive: null,
		getConfig: () => cfg,
		saveConfig: (patch) => {
			cfg = { ...cfg, qq: { ...cfg.qq, ...(patch.qq ?? {}) } };
			return cfg;
		},
		blocklistFilePath: blkPath,
		delayFn: async () => {},
		now: () => fakeNow,
		generateReplyFn: async ({ turn }) => {
			observedTurn = turn;
			return '群里收到啦';
		}
	});

	try {
		// 1. 未 @bot 且无称呼在 groupMentionOnly=true 下静默忽略
		const ignored = await gateway.handleRawEvent(makeGroupMessage({ groupId: '888001', userId: '20002', atSelf: false, text: '大家中午好' }));
		assert.equal(ignored.reason, 'group_not_addressed');

		// 2. @bot 消息触发 S5 群聊走 deepseek-flash + 严禁泄漏私聊 working_memory
		const accepted = await gateway.handleRawEvent(makeGroupMessage({ groupId: '888001', userId: '20002', atSelf: true, text: '帮我看看群问题' }));
		assert.equal(accepted.accepted, true);
		await new Promise((r) => setTimeout(r, 80));
		assert.ok(observedTurn);
		assert.equal(observedTurn.route.model, 'deepseek-flash');
		assert.ok(!observedTurn.dynamicContext.includes('9527'));
		assert.ok(sentCalls.some((c) => c.channelId === 'group:888001'));

		// 3. group_ban 禁言本号 -> 自动静默该群，lift_ban 解封
		await gateway.handleRawEvent({ post_type: 'notice', notice_type: 'group_ban', sub_type: 'ban', group_id: 888001, user_id: 99999, self_id: 99999, duration: 120 });
		assert.equal(antiBan.isGroupMuted('888001'), true);
		await gateway.handleRawEvent({ post_type: 'notice', notice_type: 'group_ban', sub_type: 'lift_ban', group_id: 888001, user_id: 99999, self_id: 99999, duration: 0 });
		assert.equal(antiBan.isGroupMuted('888001'), false);

		// 4. 主人发送 `/鱼 屏蔽群 888002` -> 动态更新配置 + 同步 SnowLuma 协议文件 + 拦截后续事件
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'private', sub_type: 'friend', user_id: 10001,
			message_id: '5001', message: [{ type: 'text', data: { text: '/鱼 屏蔽群 888002' } }]
		});
		assert.ok(cfg.qq.groupBlockList.includes('888002'));
		assert.ok(JSON.parse(readFileSync(blkPath, 'utf8')).blockedGroups.includes('888002'));
		const blockedAfterCmd = await gateway.handleRawEvent(makeGroupMessage({ groupId: '888002', userId: '20002', atSelf: true, text: '还能说话吗' }));
		assert.equal(blockedAfterCmd.reason, 'group_blocked');

		// 5. friend_input_status 延长私聊防抖窗口，不立即抢答
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'private', sub_type: 'friend', user_id: 10001,
			message_id: '5002', message: [{ type: 'text', data: { text: '先说第一句' } }]
		});
		const typingExtend = await gateway.handleRawEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'input_status', user_id: 10001, event_type: 1 });
		assert.equal(typingExtend.accepted, true);
		assert.ok(typingExtend.extendedDebounceMs >= 500);

		// 清理 pending timers
		gateway.stop();
	} finally {
		db.close();
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('buildGroupAtTextSegments prepends reply or @at before plain text', () => {
	const s1 = buildGroupAtTextSegments('好呀', { atUserId: '20002' });
	assert.deepEqual(s1, [{ type: 'at', data: { qq: '20002' } }, { type: 'text', data: { text: ' ' } }, { type: 'text', data: { text: '好呀' } }]);
	const s2 = buildGroupAtTextSegments('收到', { replyId: '991' });
	assert.deepEqual(s2, [{ type: 'reply', data: { id: '991' } }, { type: 'text', data: { text: '收到' } }]);
	const s3 = buildGroupAtTextSegments('收到', { replyId: '991', atUserId: '20002' });
	assert.deepEqual(s3, [{ type: 'reply', data: { id: '991' } }, { type: 'at', data: { qq: '20002' } }, { type: 'text', data: { text: ' ' } }, { type: 'text', data: { text: '收到' } }]);
});

test('AntiBan merges group bubbles near group_rate_limit, avoids breaker trip on [delivery_unconfirmed], and spares stale short replies', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.rateLimitPerGroupPerMin = 4;
	const dayNow = new Date('2026-06-01T14:00:00').getTime();

	try {
		const ab = new AntiBanGuard({ db, getConfig: () => cfg, now: () => dayNow });

		// 1. 连续多次 [delivery_unconfirmed] 不应把全局私聊/群聊熔断锁死
		for (let i = 0; i < 6; i++) {
			const k = ab.recordSendFailure(new Error('[delivery_unconfirmed] group message delivery was not confirmed: no message receipt'), { chatType: 'group', targetId: '777001' });
			assert.equal(k, 'unknown');
		}
		assert.equal(ab.isTripped(), false);

		// 2. 群聊还剩 1 条每分钟配额时，多条气泡自动合并成 1 条送出
		ab.recordOutboundSent({ chatType: 'group', targetId: '777001', bubbleCount: 3 });
		const sent = [];
		const gw = new QqGateway({
			db,
			channel: {
				connected: true,
				selfId: '99999',
				async send(_cid, segs) { sent.push(segs); return String(sent.length); }
			},
			antiBan: ab,
			outbox: new Outbox({ db, channel: { connected: true }, antiBan: ab }),
			getConfig: () => cfg,
			delayFn: async () => {},
			now: () => dayNow
		});
		const res = await gw.sendBubbles('group:777001', '777001', ['第一句', '第二句', '第三句'], { chatType: 'group', fastCommand: true });
		assert.equal(res.sentCount, 1);
		assert.equal(sent.length, 1);
		assert.ok(sent[0].some((s) => s.type === 'text' && s.data.text.includes('第一句\n第二句\n第三句')));

		// 3. stale=true 时，<10 字的日常短句不误判跨轮复读
		ab.noteSentParagraphs('group:777001', ['哈哈哈哈哈']);
		ab.markTopicStale('group:777001');
		const rShort = ab.filterCrossTurnRepeats('group:777001', ['哈哈哈哈哈']);
		assert.deepEqual(rShort.kept, ['哈哈哈哈哈']);
		gw.stop();
	} finally {
		db.close();
	}
});
