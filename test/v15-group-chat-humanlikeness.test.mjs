import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { groupName } from '../lib/memory/group-turns.js';
import { DEFAULT_CONFIG, deepMerge } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { GroupSocial } from '../lib/dialogue/group-social.js';
import { GroupInterjectController, normalizeInterjectConfig } from '../lib/channels/interject-controller.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { runGroupBench } from '../eval/group-bench.mjs';

test('v15 E1-E5 offline group-chat benchmark passes 100% deterministically', async () => {
	const first = await runGroupBench({ mode: 'offline' });
	const second = await runGroupBench({ mode: 'offline' });
	assert.equal(first.ok, true, JSON.stringify(first.dimensions));
	assert.equal(first.passRate, 1);
	assert.deepEqual(first, second);
});

test('v15 GroupSocial cleans #msgMeta and #botTurns on remove, sweep, and forget', () => {
	const gs = new GroupSocial();
	const now = new Date('2026-06-15T14:00:00').getTime();
	gs.observe({ groupId: 'g1', userId: 'u1', messageId: 'm1', text: '今天天气不错' }, { now, ownerId: 'user:alice', senderName: '小红' });
	gs.observeBotReply('g1', { messageId: 'b1', threadId: 't1', now });
	assert.equal(gs.getThreadInfo('g1', 'm1')?.senderName, '小红');

	// remove clears #msgMeta entry
	gs.remove('g1', 'm1');
	assert.equal(gs.getThreadInfo('g1', 'm1'), null);

	// forget clears entire group metadata when owner matches
	gs.observe({ groupId: 'g1', userId: 'u2', messageId: 'm2', text: '晚上吃什么' }, { now: now + 1000, ownerId: 'user:bob', senderName: '老王' });
	gs.forget('user:bob');
	assert.equal(gs.getThreadInfo('g1', 'm2'), null);
	assert.deepEqual(gs.snapshot('g1', now + 2000), { nodes: [], topics: [] });

	// sweep expires stale metadata
	gs.observe({ groupId: 'g2', userId: 'u3', messageId: 'm3', text: '晚安' }, { now, ownerId: 'user:carol', senderName: '阿强' });
	gs.sweep(now + 20 * 60_000, { ttlMinutes: 15 });
	assert.equal(gs.getThreadInfo('g2', 'm3'), null);
});

test('v15 GroupInterjectController clamps adaptiveBonus and suggests reaction in gray zone', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = deepMerge(DEFAULT_CONFIG, {
		qq: {
			groupInterject: {
				enabled: true,
				minIntervalMin: 15,
				maxIntervalMin: 15,
				minBurstReplies: 5,
				maxBurstReplies: 10,
				sessionIdleMin: 10,
				minJoinProbability: 0.25,
				reactionGrayMinProb: 0.15,
				emojiLikeEnabled: true
			}
		}
	});
	const now = new Date('2026-06-15T14:00:00').getTime();
	const ic = new GroupInterjectController({
		db,
		getConfig: () => cfg,
		completeFn: async () => ({
			ok: true,
			text: JSON.stringify({ valueAdd: '可以点个赞', joinProbability: 0.2, suggestedTurns: 5, strategy: '单纯附和', reason: '灰区' })
		}),
		now: () => now,
		random: () => 0.9
	});
	try {
		const norm = normalizeInterjectConfig(cfg.qq.groupInterject);
		assert.equal(norm.maxShareOfVoice, 0.35);
		assert.equal(norm.zeroUptakeLimit, 3);
		assert.equal(norm.reactionGrayMinProb, 0.15);

		ic.forceCheckWindowNow('50001');
		const gray = await ic.evaluateIncoming({
			groupId: '50001',
			channelId: 'group:50001',
			msg: { text: '恭喜上岸！' },
			person: { display_name: '小红' }
		});
		assert.equal(gray.allow, false);
		assert.equal(gray.reason, 'decision_declined');
		assert.equal(gray.suggestReaction, true);
		assert.equal(gray.emojiId, '144');

		// Clamping bounds
		for (let i = 0; i < 20; i++) ic.noteSocialUptake('50001', { positive: true, weight: 2 });
		assert.equal(ic.states.get('50001').adaptiveBonus, 0.2);
		for (let i = 0; i < 20; i++) ic.noteSocialUptake('50001', { positive: false, weight: 2 });
		assert.equal(ic.states.get('50001').adaptiveBonus, -0.25);
	} finally {
		db.close();
	}
});

test('v15 qq-gateway handles group_card safely (never overwrites master) and notify_group_name callback', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const now = new Date('2026-06-15T14:00:00').getTime();
	const cfg = deepMerge(DEFAULT_CONFIG, { qq: { enabled: true, masterQqUin: '10000' } });
	const groupNames = [];
	const router = new ModelRouter(() => cfg, { now: () => now });
	const pipeline = new DialoguePipeline({
		db,
		router,
		usage: new UsageTracker(db, { now: () => now }),
		affect: new AffectEngine(db, { now: () => now }),
		embedder: { enabled: false },
		worker: null,
		getConfig: () => cfg,
		now: () => now
	});
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => now });
	const gw = new QqGateway({
		db,
		channel: { selfId: '99999' },
		antiBan,
		pipeline,
		getConfig: () => cfg,
		onGroupName: (gid, name) => groupNames.push({ gid, name }),
		generateReplyFn: async () => 'ok',
		now: () => now
	});
	try {
		resolveOrCreateQqPerson(db, { qqUin: '10000', nickname: '阿辰', masterQqUin: '10000', now });
		resolveOrCreateQqPerson(db, { qqUin: '20001', nickname: '旧名', masterQqUin: '10000', now });
		const masterBefore = db.prepare('SELECT display_name FROM person WHERE qq_uin = ?').get('10000').display_name;

		await gw.handleRawEvent({ post_type: 'notice', notice_type: 'group_card', group_id: '30001', user_id: '10000', card_new: '恶意群名片' });
		await gw.handleRawEvent({ post_type: 'notice', notice_type: 'group_card', group_id: '30001', user_id: '20001', card_new: '群里新名片' });
		await gw.handleRawEvent({ post_type: 'notice', notice_type: 'notify', sub_type: 'group_name', group_id: '30001', name_new: '深夜摸鱼群' });

		const mRow = db.prepare('SELECT display_name FROM person WHERE qq_uin = ?').get('10000');
		const uRow = db.prepare('SELECT display_name FROM person WHERE qq_uin = ?').get('20001');
		assert.equal(mRow.display_name, masterBefore);
		assert.notEqual(mRow.display_name, '恶意群名片');
		assert.equal(groupName(db, '30001', 'user:qq_20001'), '群里新名片');
		assert.equal(groupName(db, '30002', 'user:qq_20001'), '群友');
		assert.equal(uRow.display_name, '旧名');
		assert.deepEqual(groupNames, [{ gid: '30001', name: '深夜摸鱼群' }]);
	} finally {
		gw.stop();
		db.close();
	}
});

test('v15 qq-gateway suppresses setMsgEmojiLike on terminal_reaction_yield when paused or in quietHours', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const nowRef = { t: new Date('2026-06-15T14:00:00').getTime() };
	const emojiLikes = [];
	const cfg = deepMerge(DEFAULT_CONFIG, {
		qq: {
			enabled: true,
			masterQqUin: '10000',
			allGroups: true,
			groupsEnabled: true,
			groupMentionOnly: false,
			groupEmojiLike: true,
			quietHours: { enabled: true, startHour: 1, endHour: 7, allowMaster: true }
		}
	});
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
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => nowRef.t });
	const gw = new QqGateway({
		db,
		channel: {
			selfId: '99999',
			setMsgEmojiLike: async (messageId, emojiId) => {
				emojiLikes.push({ messageId: String(messageId), emojiId: String(emojiId) });
				return true;
			}
		},
		antiBan,
		pipeline,
		getConfig: () => cfg,
		generateReplyFn: async () => 'ok',
		now: () => nowRef.t
	});
	try {
		const raw = (msgId) => ({
			post_type: 'message',
			message_type: 'group',
			sub_type: 'normal',
			self_id: '99999',
			group_id: '30001',
			user_id: '20001',
			message_id: msgId,
			sender: { user_id: '20001', nickname: '小红' },
			message: [{ type: 'text', data: { text: '哈哈哈哈' } }]
		});

		// 1. Paused suppresses emoji reaction
		gw.lastBotGroupReply.set('30001', { at: nowRef.t - 5_000, targetUserId: '20001' });
		gw.paused = true;
		const pausedRes = await gw.handleRawEvent(raw('p-1'));
		assert.equal(pausedRes.reason, 'terminal_reaction_yield');
		assert.equal(pausedRes.emojiLiked, false);

		// 2. Quiet hours suppresses emoji reaction
		gw.paused = false;
		nowRef.t = new Date('2026-06-15T03:00:00').getTime();
		gw.lastBotGroupReply.set('30001', { at: nowRef.t - 5_000, targetUserId: '20001' });
		const quietRes = await gw.handleRawEvent(raw('q-1'));
		assert.equal(quietRes.reason, 'terminal_reaction_yield');
		assert.equal(quietRes.emojiLiked, false);

		await new Promise((r) => setImmediate(r));
		assert.equal(emojiLikes.length, 0);
	} finally {
		gw.stop();
		db.close();
	}
});
