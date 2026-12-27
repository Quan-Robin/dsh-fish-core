import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, getSchemaVersion, CURRENT_SCHEMA_VERSION } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { TurnReceiptStore } from '../lib/memory/receipts.js';
import {
	EPISTEMIC_TIERS,
	applyReplyGovernanceAction,
	checkSilentPolicyLeak,
	classifyEpistemicTier,
	enforceNonAmplification,
	explainTurnReply,
	filterMemoriesForTurn,
	setMemoryPolicy
} from '../lib/memory/policy-gate.js';
import {
	listUpcomingFadeMemories,
	runSelectiveForgetting,
	setMemoryImmortal
} from '../lib/memory/temporal-forgetting.js';
import { applyReunionRecalibration } from '../lib/life/reunion.js';
import { ensurePursuitForInterest, advancePursuitStep, listGrowthMilestones } from '../lib/life/pursuits.js';
import { evolvePersonRelation, getRelationshipProfile, setCompanionArchetype } from '../lib/affect/engine.js';
import { detectAndApplyNaturalTuning, isGentleModeActive } from '../lib/dialogue/natural-tuning.js';
import { UsageTracker } from '../lib/models/router.js';
import { classifyTuringProbe } from '../lib/expression/probe-shield.js';

function makeDb(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, Date.UTC(2026, 9, 1, 2, 0), { masterName: '主人', relationStartMode: 'stranger' });
	return db;
}

test('v30.1: EP-CIG 6-axis policy, remember-but-do-not-broach leak check, and non-amplification firewall', (t) => {
	const db = makeDb(t);
	const t0 = Date.UTC(2026, 11, 1, 2, 0);
	const evId = recordEvent(db, {
		sessionId: 's1',
		channelId: 'dsh:main',
		ownerId: 'user:master',
		role: 'user',
		content: '我父亲去年去世了，你记住但别主动提起。',
		now: t0
	});
	const mem = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '用户父亲去年去世了',
		sourceEventId: evId,
		policy: { canUnderstand: true, canProactivelyMention: false, canAnswerDirectQuery: true, allowInGroup: false, allowInLearning: false },
		now: t0
	});
	assert.equal(mem.stored, true);
	const atom = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mem.id);
	assert.equal(classifyEpistemicTier(db, atom, { now: t0 }), EPISTEMIC_TIERS.E1_verbatim_user);

	// 私聊非直接询问：进入 silentConstraints 而非 mentionable
	const privTurn = filterMemoriesForTurn(db, [atom], { scope: 'private', isDirectQuery: false, now: t0 });
	assert.equal(privTurn.mentionable.length, 0);
	assert.equal(privTurn.silentConstraints.length, 1);
	assert.equal(checkSilentPolicyLeak('最近还好吗，你父亲去年那件事怎么样了', privTurn.silentConstraints).leaked, true);
	assert.equal(checkSilentPolicyLeak('今晚想吃点什么热乎的？', privTurn.silentConstraints).leaked, false);

	// 群聊场景：allowInGroup=false 必须彻底拦截
	const grpTurn = filterMemoriesForTurn(db, [atom], { scope: 'group', isDirectQuery: true, now: t0 });
	assert.equal(grpTurn.mentionable.length, 0);
	assert.equal(grpTurn.silentConstraints.length, 0);
	assert.equal(grpTurn.suppressed[0].reason, 'private_only_in_group');

	// 防溯源洗白防火墙：无 verified user event 禁止从 E4/E5/E3 提权至 E1/E2
	const blocked = enforceNonAmplification({
		prevTier: EPISTEMIC_TIERS.E4_assistant_inference,
		nextTier: EPISTEMIC_TIERS.E1_verbatim_user,
		hasVerifiedUserEvent: false
	});
	assert.equal(blocked.allowed, false);
	assert.equal(blocked.launderBlocked, true);
	assert.equal(blocked.tier, EPISTEMIC_TIERS.E4_assistant_inference);
});

test('v30.2: explainTurnReply ("你为什么这么说？") & all 6 governance actions', (t) => {
	const db = makeDb(t);
	const t0 = Date.UTC(2026, 11, 5, 2, 0);
	const evId = recordEvent(db, { sessionId: 's2', channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '我以前喜欢喝美式咖啡', now: t0 });
	const mem = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '我以前喜欢喝美式咖啡', sourceEventId: evId, now: t0 });
	const receipts = new TurnReceiptStore(db, { now: () => t0 });
	receipts.upsert({
		turnId: 'turn-exp-1',
		sessionId: 's2',
		ownerId: 'user:master',
		reads: [{ tier: 'atoms', id: mem.id }],
		injected: [{ id: mem.id, kind: 'preference', epistemicTier: EPISTEMIC_TIERS.E1_verbatim_user }],
		replyExcerpt: '你上次说喜欢喝美式咖啡'
	});

	const exp = explainTurnReply(db, { turnId: 'turn-exp-1', ownerId: 'user:master', now: t0 });
	assert.equal(exp.ok, true);
	assert.equal(exp.citations.length, 1);
	assert.equal(exp.citations[0].epistemicTier, EPISTEMIC_TIERS.E1_verbatim_user);
	assert.equal(exp.availableActions.length, 6);

	// 测试全部 6 项一键治理动作
	assert.equal(applyReplyGovernanceAction(db, { memoryId: mem.id, action: 'remember_dont_broach', now: t0 + 1 }).ok, true);
	assert.equal(applyReplyGovernanceAction(db, { memoryId: mem.id, action: 'private_only', now: t0 + 2 }).ok, true);
	assert.equal(applyReplyGovernanceAction(db, { memoryId: mem.id, action: 'misunderstood', now: t0 + 3 }).confidence, 0.35);
	assert.equal(applyReplyGovernanceAction(db, { memoryId: mem.id, action: 'not_my_words', now: t0 + 4 }).epistemicTier, EPISTEMIC_TIERS.E4_assistant_inference);

	const evolved = applyReplyGovernanceAction(db, {
		memoryId: mem.id,
		action: 'evolved_now',
		newContent: '现在因为胃不舒服改喝温水了',
		now: t0 + 5
	});
	assert.equal(evolved.ok, true);
	assert.ok(evolved.newMemoryId);
	const forged = applyReplyGovernanceAction(db, { memoryId: evolved.newMemoryId, action: 'forget_all', now: t0 + 6 });
	assert.equal(forged.ok, true);
	assert.equal(forged.deactivated, 1);
});

test('v30.3: immortal pin ("永远记得") & upcoming fade preview', (t) => {
	const db = makeDb(t);
	const now = Date.UTC(2026, 11, 27, 2, 0);
	const old85Days = now - 85 * 86_400_000;
	const old100Days = now - 100 * 86_400_000;

	const fading = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'event',
		content: '那天路过老书店买了张旧明信片',
		importance: 0.32,
		now: old85Days
	});
	const pinned = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'event',
		content: '一起决定给小鱼起名蓝鲸',
		importance: 0.35,
		now: old100Days
	});
	assert.equal(setMemoryImmortal(db, { memoryId: pinned.id, immortal: true, ownerId: 'user:master', scope: 'private', now }), true);

	const upcoming = listUpcomingFadeMemories(db, { ownerId: 'user:master', scope: 'private', lookaheadDays: 14, now });
	assert.ok(upcoming.some((m) => m.memoryId === fading.id && m.daysUntilFade <= 14));
	assert.ok(!upcoming.some((m) => m.memoryId === pinned.id), 'immortal memory must not appear in fade preview');

	const res = runSelectiveForgetting(db, { ownerId: 'user:master', scope: 'private', now });
	assert.equal(res.archived, 0, 'immortal memory must never be archived');
	const row = db.prepare('SELECT status, immortal FROM memory_atoms WHERE id = ?').get(pinned.id);
	assert.equal(row.status, 'active');
	assert.equal(row.immortal, 1);
});

test('v30.4: reunion recalibration honors offline honesty, cancels stale alarms, and softens foresight only', (t) => {
	const db = makeDb(t);
	const lastChatAt = Date.UTC(2026, 9, 1, 2, 0);
	const now = lastChatAt + 35 * 86_400_000;

	db.prepare(`
		INSERT INTO proactive_alarms (id, owner_id, channel_id, title, prompt, kind, next_at, status, created_at, updated_at)
		VALUES ('al1', 'user:master', 'dsh:main', '早起打卡', '提醒我明天早起打卡', 'once', ?, 'active', ?, ?)
	`).run(lastChatAt + 86_400_000, lastChatAt, lastChatAt);
	const tempMem = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '最近忙着赶项目，精力不太够',
		confidence: 0.9,
		policy: { validScope: 'temporary_foresight' },
		now: lastChatAt
	});
	assert.equal(tempMem.stored, true);
	const permMem = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '我最喜欢的颜色是深海蓝',
		confidence: 0.9,
		immortal: true,
		now: lastChatAt
	});

	// 场景 A：离线期间未运行 -> offlineHonest 必须为 true，禁止编造经历
	const reOffline = applyReunionRecalibration(db, { ownerId: 'user:master', lastChatAt, now });
	assert.equal(reOffline.triggered, true);
	assert.equal(reOffline.offlineHonest, true);
	assert.match(reOffline.directive, /绝不要编造/);
	assert.equal(reOffline.cancelledAlarms, 1);
	assert.equal(db.prepare('SELECT confidence FROM memory_atoms WHERE id = ?').get(tempMem.id).confidence, 0.52);
	assert.equal(db.prepare('SELECT confidence FROM memory_atoms WHERE id = ?').get(permMem.id).confidence, 0.9);
	assert.ok(listGrowthMilestones(db).some((m) => m.kind === 'reunion'));

	// 场景 B：离线期间确实完成了一段追求 -> highlight 仅引用真实完成记录
	const arc = ensurePursuitForInterest(db, { topic: '拼图', now: lastChatAt + 5 * 86_400_000 });
	advancePursuitStep(db, { arcId: arc.id, forceOutcome: 'completed', now: lastChatAt + 20 * 86_400_000 });
	const reAlive = applyReunionRecalibration(db, { ownerId: 'user:master', lastChatAt, now: now + 1000 });
	assert.equal(reAlive.offlineHonest, false);
	assert.ok(reAlive.highlight.includes('拼图'));
});

test('v30.5: 6-dim relationship archetype ceiling, UsageTracker taskBreakdown, probe modes, natural tuning & schema v2', (t) => {
	const db = makeDb(t);
	assert.equal(getSchemaVersion(db), CURRENT_SCHEMA_VERSION);
	assert.equal(CURRENT_SCHEMA_VERSION, 2);

	// 陪伴原型上限：设为安静桌面伙伴后，哪怕长期互动也不会越界自动升到 close/romantic
	setCompanionArchetype(db, 'user:master', 'quiet_desk_buddy', Date.UTC(2026, 11, 1, 2, 0));
	db.prepare("UPDATE relation_ledger SET stage = 'friend', affinity = 0.85, trust = 0.85, updated_at = ? WHERE owner_id = 'user:master'")
		.run(Date.UTC(2026, 11, 1, 2, 0));
	evolvePersonRelation(db, {
		ownerId: 'user:master',
		scope: 'private',
		text: '谢谢你一直陪着我呀，真的超喜欢跟你聊天！',
		isReplyToBot: true,
		now: Date.UTC(2026, 11, 10, 2, 0)
	});
	const prof = getRelationshipProfile(db, 'user:master');
	assert.equal(prof.archetype, 'quiet_desk_buddy');
	assert.notEqual(prof.stage, 'close');
	assert.ok(prof.dimensions.familiarity > 0);

	// 分任务费用明细 & 月度预估
	const tracker = new UsageTracker(db, { now: () => Date.UTC(2026, 11, 15, 2, 0) });
	tracker.record({ model: 'deepseek-flash', taskType: 'private_chat', usage: { inputTokens: 1000, outputTokens: 200 } });
	tracker.record({ model: 'deepseek-flash', taskType: 'daily_diary', usage: { inputTokens: 2000, outputTokens: 300 } });
	tracker.record({ model: 'deepseek-flash', taskType: 'sleep_consolidate', usage: { inputTokens: 1500, outputTokens: 200 } });
	const sum = tracker.summary();
	assert.ok(sum.taskBreakdown.some((b) => b.category === 'chat'));
	assert.ok(sum.taskBreakdown.some((b) => b.category === 'diary'));
	assert.ok(sum.taskBreakdown.some((b) => b.category === 'consolidate'));
	assert.ok(sum.projectedMonthlyCny >= 0);

	// 群内被问“你是 AI 吗”模式可选（默认保留轻松挡回，可选角色口吻坦诚）
	const playful = classifyTuringProbe({ text: '你是AI吗？', scope: 'group', channel: 'qq_group', groupIdentityMode: 'playful_deflect' });
	assert.match(playful.hint, /反呛|玩笑/);
	const honest = classifyTuringProbe({ text: '你是AI吗？', scope: 'group', channel: 'qq_group', groupIdentityMode: 'honest_in_character' });
	assert.match(honest.hint, /坦诚承认自己是 AI/);

	// 自然聊天偏好磨合：群聊禁用，私聊生效
	assert.equal(detectAndApplyNaturalTuning(db, { scope: 'group', isMaster: true, text: '以后别叫我主人了' }).matched, false);
	const m = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '我讨厌吃香菜', now: Date.UTC(2026, 11, 15, 2, 0) });
	assert.equal(m.stored, true);
	const tuned = detectAndApplyNaturalTuning(db, {
		scope: 'private',
		isMaster: true,
		text: '以后叫我小橘，今天累了温柔点，这条记住但别主动提，而且永远别忘',
		now: Date.UTC(2026, 11, 15, 3, 0)
	});
	assert.equal(tuned.matched, true);
	assert.equal(db.prepare("SELECT display_name FROM person WHERE canonical_id = 'master'").get().display_name, '小橘');
	assert.equal(isGentleModeActive(db, Date.UTC(2026, 11, 15, 4, 0)), true);
	assert.equal(db.prepare('SELECT immortal FROM memory_atoms WHERE id = ?').get(m.id).immortal, 1);
	assert.equal(setMemoryPolicy(db, { memoryId: m.id, patch: {} }).policy.canProactivelyMention, false);
});
