import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { Outbox } from '../lib/channels/outbox.js';
import { GroupInterjectController, INTERJECT_DECISION_STATIC_HEADER, normalizeInterjectConfig } from '../lib/channels/interject-controller.js';

function makeGroupRaw({ groupId, userId, nickname, messageId, text, atSelf = false, selfId = '99999' }) {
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
		sender: { nickname: nickname || `群友${userId}`, card: nickname || `群友${userId}` },
		message: segs
	};
}

test('normalizeInterjectConfig migrates legacy config and enforces bounds', () => {
	const legacy = normalizeInterjectConfig({ enabled: true, probability: 0.15, cooldownMs: 300000 });
	assert.deepEqual(legacy, {
		enabled: true,
		minIntervalMin: 15,
		maxIntervalMin: 60,
		minBurstReplies: 5,
		maxBurstReplies: 20,
		sessionIdleMin: 10,
		minJoinProbability: 0.2,
		maxShareOfVoice: 0.35,
		zeroUptakeLimit: 3,
		emojiLikeEnabled: true,
		reactionGrayMinProb: 0.18
	});

	const clamped = normalizeInterjectConfig({
		enabled: true,
		minIntervalMin: 40,
		maxIntervalMin: 10,
		minBurstReplies: 8,
		maxBurstReplies: 3,
		sessionIdleMin: 0,
		minJoinProbability: 2.5
	});
	assert.equal(clamped.minIntervalMin, 40);
	assert.equal(clamped.maxIntervalMin, 40);
	assert.equal(clamped.minBurstReplies, 8);
	assert.equal(clamped.maxBurstReplies, 8);
	assert.equal(clamped.sessionIdleMin, 1);
	assert.equal(clamped.minJoinProbability, 1);
});

test('GroupInterjectController waits 15-60m random window, evaluates once via non-thinking LLM, shares 5-20 reply cap across all group members, and persists state', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.persona.name = '小鱼';
	cfg.qq.groupInterject = {
		enabled: true,
		minIntervalMin: 15,
		maxIntervalMin: 60,
		minBurstReplies: 5,
		maxBurstReplies: 20,
		sessionIdleMin: 10,
		minJoinProbability: 0.2
	};

	let fakeNow = new Date('2026-06-01T14:00:00').getTime();
	let llmCalls = [];
	let llmBehavior = 'decline';

	// Deterministic random=0.5 picks middle of 15..60m => 37.5 min
	const controller = new GroupInterjectController({
		db,
		getConfig: () => cfg,
		now: () => fakeNow,
		random: () => 0.5,
		completeFn: async (req) => {
			llmCalls.push(req);
			if (llmBehavior === 'decline') {
				return {
					ok: true,
					model: 'qwen-nonthink',
					text: JSON.stringify({
						valueAdd: '大家在聊严肃作业，强行插话略显突兀',
						joinProbability: 0.1,
						suggestedTurns: 5,
						reason: '先旁观不打扰'
					})
				};
			}
			return {
				ok: true,
				model: 'qwen-nonthink',
				text: JSON.stringify({
					valueAdd: '刚好能自然接住奶茶口味梗，活跃群里气氛',
					joinProbability: 0.85,
					suggestedTurns: 6,
					reason: '话题轻松有趣，适合插两句'
				})
			};
		}
	});

	try {
		// 1. First unaddressed message starts randomized 15-60m countdown without calling LLM
		const r1 = await controller.evaluateIncoming({
			groupId: '7001',
			channelId: 'group:7001',
			msg: { text: '今天好热' },
			person: { display_name: '阿明' }
		});
		assert.equal(r1.allow, false);
		assert.equal(r1.reason, 'window_waiting');
		assert.equal(llmCalls.length, 0);
		assert.ok(r1.nextWindowAt >= fakeNow + 15 * 60_000 && r1.nextWindowAt <= fakeNow + 60 * 60_000);

		// 2. Advance 20 min (still < 37.5 min) => still waiting
		fakeNow += 20 * 60_000;
		const r2 = await controller.evaluateIncoming({
			groupId: '7001',
			channelId: 'group:7001',
			msg: { text: '准备写作业' },
			person: { display_name: '小红' }
		});
		assert.equal(r2.allow, false);
		assert.equal(r2.reason, 'window_waiting');
		assert.equal(llmCalls.length, 0);

		// 3. Advance past 37.5 min => calls LLM once; declined -> reschedules next 15-60m window
		fakeNow += 20 * 60_000;
		const r3 = await controller.evaluateIncoming({
			groupId: '7001',
			channelId: 'group:7001',
			msg: { text: '这题好难' },
			person: { display_name: '小红' }
		});
		assert.equal(r3.allow, false);
		assert.equal(r3.reason, 'decision_declined');
		assert.equal(llmCalls.length, 1);
		assert.equal(llmCalls[0].taskType, 'interject_decide');
		assert.ok(r3.nextWindowAt >= fakeNow + 15 * 60_000);

		// 4. Advance past next window & switch LLM to accept with suggestedTurns=6
		llmBehavior = 'accept';
		fakeNow = r3.nextWindowAt + 1000;
		const r4 = await controller.evaluateIncoming({
			groupId: '7001',
			channelId: 'group:7001',
			msg: { text: '你们喝什么奶茶呀' },
			person: { display_name: '阿明' }
		});
		assert.equal(r4.allow, true);
		assert.equal(r4.reason, 'decision_joined');
		assert.equal(r4.active.maxReplies, 6);
		assert.equal(llmCalls.length, 2);

		// 5. Simulate reloading from kv while session active: state must survive restart
		const reloaded = new GroupInterjectController({
			db,
			getConfig: () => cfg,
			now: () => fakeNow,
			random: () => 0.5,
			completeFn: async () => {
				throw new Error('should not call LLM during active session');
			}
		});

		const speakers = ['阿明', '小红', '老王', '阿明', '阿强', '小红'];
		for (let i = 0; i < 6; i++) {
			fakeNow += 30_000;
			const ev = await reloaded.evaluateIncoming({
				groupId: '7001',
				channelId: 'group:7001',
				msg: { text: `继续聊 ${i}` },
				person: { display_name: speakers[i] }
			});
			assert.equal(ev.allow, true);
			assert.equal(ev.reason, 'active_session');
			const sent = reloaded.noteGroupReplySent('7001', speakers[i]);
			assert.equal(sent.closed, i === 5);
		}

		// 6. 7th message from another user must be rejected because group-wide budget (6) exhausted
		const r7 = await reloaded.evaluateIncoming({
			groupId: '7001',
			channelId: 'group:7001',
			msg: { text: '还有一句' },
			person: { display_name: '路人甲' }
		});
		assert.equal(r7.allow, false);
		assert.equal(r7.reason, 'window_waiting');

		// 7. Direct @bot outside active session never triggers or opens an interject session
		assert.equal(reloaded.noteGroupReplySent('7001', '路人甲'), null);
	} finally {
		db.close();
	}
});

test('GroupInterjectController expires active session on idle timeout and locks concurrent decisions', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.groupInterject = {
		enabled: true,
		minIntervalMin: 15,
		maxIntervalMin: 60,
		minBurstReplies: 5,
		maxBurstReplies: 20,
		sessionIdleMin: 5,
		minJoinProbability: 0.2
	};

	let fakeNow = new Date('2026-06-01T15:00:00').getTime();
	let releaseDecision;
	let decisionCount = 0;

	const controller = new GroupInterjectController({
		db,
		getConfig: () => cfg,
		now: () => fakeNow,
		random: () => 0.1,
		completeFn: async () => {
			decisionCount += 1;
			await new Promise((resolve) => {
				releaseDecision = resolve;
			});
			return {
				ok: true,
				text: JSON.stringify({
					valueAdd: '可以接个梗',
					joinProbability: 0.9,
					suggestedTurns: 10,
					reason: '合适'
				})
			};
		}
	});

	try {
		controller.forceCheckWindowNow('8002');
		const p1 = controller.evaluateIncoming({
			groupId: '8002',
			channelId: 'group:8002',
			msg: { text: '第一条' },
			person: { display_name: 'A' }
		});
		const p2 = controller.evaluateIncoming({
			groupId: '8002',
			channelId: 'group:8002',
			msg: { text: '并发第二条' },
			person: { display_name: 'B' }
		});
		const secondRes = await p2;
		assert.equal(secondRes.allow, false);
		assert.equal(secondRes.reason, 'decision_in_flight');

		releaseDecision();
		const firstRes = await p1;
		assert.equal(firstRes.allow, true);
		assert.equal(decisionCount, 1);

		// Idle > sessionIdleMin (5m) closes session without extra LLM call
		fakeNow += 6 * 60_000;
		const afterIdle = await controller.evaluateIncoming({
			groupId: '8002',
			channelId: 'group:8002',
			msg: { text: '冷场后又来了' },
			person: { display_name: 'C' }
		});
		assert.equal(afterIdle.allow, false);
		assert.equal(afterIdle.reason, 'session_idle_expired');
	} finally {
		db.close();
	}
});

test('QqGateway enforces quietHours, fishShield bot exclusion, and multi-member group interject cap end-to-end', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.groupMentionOnly = false;
	cfg.qq.masterQqUin = '10001';
	cfg.qq.debounceMinMs = 5;
	cfg.qq.debounceMaxMs = 8;
	cfg.qq.quietHours = { enabled: true, startHour: 1, endHour: 7, allowMaster: true };
	cfg.qq.groupInterject = {
		enabled: true,
		minIntervalMin: 15,
		maxIntervalMin: 60,
		minBurstReplies: 5,
		maxBurstReplies: 5,
		sessionIdleMin: 10,
		minJoinProbability: 0.2
	};

	let fakeNow = new Date('2026-06-01T02:00:00').getTime(); // quiet hours first
	ensureMasterPerson(db, fakeNow, { masterQqUin: '10001' });

	const sentCalls = [];
	const capturedTurns = [];
	let llmCalls = 0;

	const mockChannel = {
		connected: true,
		selfId: '99999',
		async send(channelId, segs) {
			sentCalls.push({ channelId, segs });
			return String(500 + sentCalls.length);
		},
		async markGroupRead() {},
		async markPrivateRead() {},
		async setTyping() { return false; }
	};

	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => fakeNow });
	const outbox = new Outbox({ db, channel: mockChannel, antiBan });
	const fishShield = new FishShield({ db, now: () => fakeNow });
	fishShield.shieldManual('66666', { groupId: '900100', nickname: '其他AI鱼', reason: 'test bot' });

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

	const interjectController = new GroupInterjectController({
		db,
		getConfig: () => cfg,
		now: () => fakeNow,
		random: () => 0.1,
		completeFn: async () => {
			llmCalls += 1;
			return {
				ok: true,
				text: JSON.stringify({
					valueAdd: '接住群友聊晚饭的话题，能自然逗笑大家',
					joinProbability: 0.9,
					suggestedTurns: 5,
					reason: '适合参与'
				})
			};
		}
	});

	const gateway = new QqGateway({
		db,
		channel: mockChannel,
		antiBan,
		outbox,
		pipeline,
		fishShield,
		interjectController,
		getConfig: () => cfg,
		saveConfig: () => cfg,
		delayFn: async () => {},
		now: () => fakeNow,
		generateReplyFn: async ({ turn }) => {
			capturedTurns.push(turn);
			return `顺嘴回一句(${capturedTurns.length})`;
		}
	});

	try {
		interjectController.forceCheckWindowNow('900100');

		// 1. Quiet hours prevents calling decision model for unaddressed message
		const quietRes = await gateway.handleRawEvent(makeGroupRaw({
			groupId: '900100', userId: '20001', messageId: 'm1', text: '凌晨睡不着'
		}));
		assert.equal(quietRes.reason, 'quiet_hours');
		assert.equal(llmCalls, 0);

		// 2. Daytime: shielded bot never wakes interjection controller
		fakeNow = new Date('2026-06-01T14:00:00').getTime();
		interjectController.forceCheckWindowNow('900100');
		const botRes = await gateway.handleRawEvent(makeGroupRaw({
			groupId: '900100', userId: '66666', nickname: '其他AI鱼', messageId: 'm2', text: '本鱼来水群了'
		}));
		assert.equal(botRes.reason, 'bot_shielded');
		assert.equal(llmCalls, 0);

		// 3. First human message triggers decision LLM once -> opens 5-reply group-wide budget
		const speakers = ['20001', '20002', '20003', '20001', '20002'];
		for (let i = 0; i < 5; i++) {
			fakeNow += 3000;
			const res = await gateway.handleRawEvent(makeGroupRaw({
				groupId: '900100',
				userId: speakers[i],
				nickname: `群友${speakers[i]}`,
				messageId: `h${i + 1}`,
				text: `晚上吃啥好 ${i}`
			}));
			assert.equal(res.accepted, true);
			await new Promise((r) => setTimeout(r, 40));
		}

		assert.equal(llmCalls, 1);
		assert.equal(sentCalls.length, 5);
		assert.match(capturedTurns[0].dynamicContext, /偶发插话切入参考/);

		// 4. 6th message after 5 group-wide replies is stopped in window_waiting
		fakeNow += 3000;
		const sixth = await gateway.handleRawEvent(makeGroupRaw({
			groupId: '900100', userId: '20003', messageId: 'h6', text: '再问一句吃啥'
		}));
		assert.equal(sixth.accepted, false);
		assert.equal(sixth.reason, 'window_waiting');
		assert.equal(llmCalls, 1);

		// 5. Continuous consecutive failures auto-close an active session instead of stalling forever
		interjectController.forceCheckWindowNow('900200');
		const joined = await interjectController.evaluateIncoming({
			groupId: '900200',
			channelId: 'group:900200',
			msg: { text: '聊点啥' },
			person: { display_name: '阿明' }
		});
		assert.equal(joined.allow, true);
		assert.equal(interjectController.recordFailure('900200', 'err1').closed, false);
		assert.equal(interjectController.recordFailure('900200', 'err2').closed, false);
		const thirdFail = interjectController.recordFailure('900200', 'err3');
		assert.equal(thirdFail.closed, true);
		assert.ok(thirdFail.nextWindowAt > fakeNow);
		assert.ok(INTERJECT_DECISION_STATIC_HEADER.includes('valueAdd'));
	} finally {
		gateway.stop();
		db.close();
	}
});

test('GroupInterjectController passes object route from router and resolves person display_name across user: prefix', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const now = Date.now();
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.groupInterject = { enabled: true, minIntervalMin: 1, maxIntervalMin: 1, minBurstReplies: 5, maxBurstReplies: 10, sessionIdleMin: 10, minJoinProbability: 0.2 };
	db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_771122', '奶茶同学', '771122', 0, 'acquaintance', ?, ?)").run(now, now);
	db.prepare("INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at) VALUES ('ev-1', 'group:660011', 'group:660011', 'user:qq_771122', 'user', '今晚喝奶茶吗', 'm1', ?)").run(now);

	let seenArgs = null;
	const router = new ModelRouter(() => cfg);
	const ctrl = new GroupInterjectController({
		db,
		router,
		getConfig: () => cfg,
		now: () => now + 5000,
		random: () => 0.1,
		completeFn: async (args) => {
			seenArgs = args;
			return { ok: true, text: JSON.stringify({ valueAdd: '接奶茶话题', joinProbability: 0.85, suggestedTurns: 6, reason: 'ok' }) };
		}
	});
	ctrl.forceCheckWindowNow('660011');
	const res = await ctrl.evaluateIncoming({ groupId: '660011', channelId: 'group:660011', msg: { text: '去哪家' }, person: { display_name: '奶茶同学' } });
	assert.equal(res.allow, true);
	assert.equal(typeof seenArgs.route, 'object');
	assert.equal(seenArgs.route.reasoningEffort, 'off');
	assert.match(seenArgs.prompt, /奶茶同学: 今晚喝奶茶吗/);
	db.close();
});
