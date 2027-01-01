import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import {
	computeTurnMetaState,
	classifyFeedbackAttribution,
	readLocalFokBoost,
	readErrorPatterns,
	resolveHighestEpistemicTier
} from '../lib/cognition/metacognition.js';
import {
	applyTurnOutcomeCredit,
	detectImplicitOutcomeReward,
	detectOutcomeAttribution,
	evaluateCompanionEvc,
	recordTurnDecision
} from '../lib/cognition/evc-governor.js';
import { resolveEvidenceBackread } from '../lib/retrieval/evidence-backread.js';

const T0 = Date.UTC(2026, 6, 1, 10, 0, 0);
const DAY = 86_400_000;

function makeDb(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T0);
	return db;
}

test('UMCL M1: computeTurnMetaState determinism, FOK noise skip, protected kinds, and zero meta-monologue cue', () => {
	// High-margin E1 memory
	const high = computeTurnMetaState({
		userText: '今天去吃面吗',
		scene: 'casual_chat',
		memories: [
			{ id: 'm1', kind: 'preference', epistemicTier: 'E1_verbatim_user', score: 0.92, created_at: T0 - 2 * DAY },
			{ id: 'm2', kind: 'fact', epistemicTier: 'E3_summary_only', score: 0.35, created_at: T0 - 40 * DAY }
		],
		now: T0
	});
	assert.ok(high.fokScore >= 0.70);
	assert.equal(high.highestTier, 'E1_verbatim_user');
	assert.equal(high.controls.skipNoiseMemories, false);
	assert.equal(high.controls.triggerSilentBackread, false);

	// Low-score flat E4/E5 memories on casual banter -> skipNoiseMemories=true
	const noisy = computeTurnMetaState({
		userText: '哈哈好耶',
		scene: 'casual_chat',
		memories: [
			{ id: 'n1', kind: 'fact', epistemicTier: 'E4_assistant_inference', score: 0.16, created_at: T0 - 120 * DAY },
			{ id: 'n2', kind: 'fact', epistemicTier: 'E5_group_hearsay', score: 0.15, created_at: T0 - 130 * DAY }
		],
		now: T0
	});
	assert.ok(noisy.fokScore < 0.28);
	assert.equal(noisy.controls.skipNoiseMemories, true);
	assert.equal(noisy.controls.effortAdjustment, 'save');

	// Protected kinds (correction/boundary/promise) and directId must NEVER be skipped
	for (const kind of ['correction', 'boundary', 'promise']) {
		const res = computeTurnMetaState({
			userText: '哈哈好耶',
			scene: 'casual_chat',
			memories: [{ id: 'p1', kind, epistemicTier: 'E4_assistant_inference', score: 0.05, created_at: T0 - 150 * DAY }],
			now: T0
		});
		assert.equal(res.controls.skipNoiseMemories, false, `protected kind ${kind} skipped`);
	}
	const direct = computeTurnMetaState({
		userText: '哈哈好耶',
		scene: 'casual_chat',
		directId: 'd1',
		memories: [{ id: 'd1', kind: 'fact', epistemicTier: 'E4_assistant_inference', score: 0.05, created_at: T0 - 150 * DAY }],
		now: T0
	});
	assert.equal(direct.controls.skipNoiseMemories, false);

	// High epistemic risk + weak low-FOK evidence -> trigger silent backread, boost effort, natural cue without numbers
	const risky = computeTurnMetaState({
		userText: '我上次答应的集合时间是什么？',
		scene: 'practical_help',
		queryLike: true,
		memories: [
			{ id: 'w1', kind: 'fact', epistemicTier: 'E4_assistant_inference', score: 0.18, created_at: T0 - 100 * DAY },
			{ id: 'w2', kind: 'fact', epistemicTier: 'E4_assistant_inference', score: 0.17, created_at: T0 - 100 * DAY }
		],
		now: T0
	});
	assert.ok(risky.epistemicRisk >= 0.60);
	assert.ok(risky.fokScore < 0.35);
	assert.equal(risky.controls.triggerSilentBackread, true);
	assert.equal(risky.controls.effortAdjustment, 'boost');
	assert.ok(risky.controls.softUncertaintyCue.length > 0);
	assert.doesNotMatch(risky.controls.softUncertaintyCue, /0\.\d+|置信度|概率|我意识到/);

	// Empty list
	assert.equal(resolveHighestEpistemicTier([]), 'none');
});

test('UMCL M1: ModelRouter effort coupling respects boost/save and locks explicit overrides', () => {
	const baseCfg = () => structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(baseCfg, { now: () => T0 });

	// Group fast banter (low) boosted by metacognitive effortAdjustment='boost'
	const boosted = router.selectRoute({
		taskType: 'chat',
		channel: 'qq_group',
		complexity: 'fast',
		scene: 'casual_chat',
		metaState: { controls: { effortAdjustment: 'boost' } }
	});
	assert.equal(boosted.reasoningEffort, 'high');
	assert.equal(boosted.metaEffortAdjusted, 'boosted');

	// Private high effort saved to low on auto_save or noisy low-FOK brief_ack
	const saved = router.selectRoute({
		taskType: 'chat',
		channel: 'dsh',
		scene: 'casual_chat',
		evcAction: 'brief_ack',
		metaState: { controls: { effortAdjustment: 'save', skipNoiseMemories: true } }
	});
	assert.equal(saved.reasoningEffort, 'low');
	assert.equal(saved.metaEffortAdjusted, 'saved');

	// Without auto_save or noise skip, explicit private high effort is preserved
	const keptPrivate = router.selectRoute({
		taskType: 'chat',
		channel: 'dsh',
		scene: 'casual_chat',
		evcAction: 'brief_ack',
		metaState: { controls: { effortAdjustment: 'save', skipNoiseMemories: false } }
	});
	assert.equal(keptPrivate.reasoningEffort, 'high');
	assert.equal(keptPrivate.metaEffortAdjusted, 'unchanged');

	// Never downgrades highStakesScene, hasTools, or hasImages
	for (const extra of [{ scene: 'emotional_support' }, { hasTools: true }, { hasImages: true }]) {
		const kept = router.selectRoute({
			taskType: 'chat',
			channel: 'dsh',
			scene: 'casual_chat',
			evcAction: 'brief_ack',
			metaState: { controls: { effortAdjustment: 'save' } },
			...extra
		});
		assert.notEqual(kept.metaEffortAdjusted, 'saved');
	}

	// Respects explicit groupReasoningEffort lock
	const lockedRouter = new ModelRouter(() => {
		const c = baseCfg();
		c.models.groupReasoningEffort = 'low';
		return c;
	}, { now: () => T0 });
	const locked = lockedRouter.selectRoute({
		taskType: 'chat',
		channel: 'qq_group',
		complexity: 'fast',
		scene: 'casual_chat',
		evcAction: 'deep_reflect',
		metaState: { controls: { effortAdjustment: 'boost' } }
	});
	assert.equal(locked.reasoningEffort, 'low');
	assert.equal(locked.metaEffortAdjusted, 'unchanged');
});

test('UMCL M1: DialoguePipeline FOK silent backread triggers without dispute keywords and keeps static prefixHash stable', async (t) => {
	const db = makeDb(t);
	const evId = recordEvent(db, { sessionId: 's1', channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '周三下午两点在西门碰头', now: T0 - 10 * DAY });
	const m = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '周三下午两点在西门碰头',
		keywords: '西门 碰头',
		sourceEventId: evId,
		now: T0 - 10 * DAY
	});
	// Direct unit check on resolveEvidenceBackread with fokTriggered=true (no dispute words)
	const atomRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(m.id);
	const offRes = resolveEvidenceBackread(db, {
		ownerId: 'user:master', scope: 'private', userText: '周三几点集合来着', memories: [atomRow], fokTriggered: false, now: T0
	});
	assert.equal(offRes.triggered, false);
	const onRes = resolveEvidenceBackread(db, {
		ownerId: 'user:master', scope: 'private', userText: '周三几点集合来着', memories: [atomRow], fokTriggered: true, now: T0
	});
	assert.equal(onRes.triggered, true);
	assert.equal(onRes.reason, 'low_fok_high_risk');
	assert.match(onRes.hint, /西门/);

	// Pipeline end-to-end check: prefixHash unchanged across casual vs high-risk turns
	const nowFn = () => T0;
	const pipe = new DialoguePipeline({
		db,
		getConfig: () => DEFAULT_CONFIG,
		now: nowFn,
		router: new ModelRouter(() => DEFAULT_CONFIG, { now: nowFn }),
		usage: new UsageTracker(db, { now: nowFn }),
		affect: new AffectEngine(db, { now: nowFn }),
		embedder: { enabled: false }
	});

	const casual = await pipe.prepareTurn({
		sessionId: 'umcl-1', channel: 'dsh', channelId: 'dsh:main', ownerId: 'user:master', scope: 'private', isMaster: true, text: '嗯'
	});
	const risky = await pipe.prepareTurn({
		sessionId: 'umcl-2', channel: 'dsh', channelId: 'dsh:main', ownerId: 'user:master', scope: 'private', isMaster: true, text: '我上次答应你周三几点在西门集合？'
	});
	assert.ok(casual.metaState);
	assert.ok(risky.metaState);
	assert.equal(casual.prefixHash, risky.prefixHash);
	assert.equal(risky.cognition.meta.fokScore, risky.metaState.fokScore);
	assert.equal(casual.route.reasoningEffort, 'high');
	assert.equal(casual.route.metaEffortAdjusted, 'unchanged');
});

test('UMCL M2: causal attribution split preserves EVC weights on epistemic_error and comprehension_mismatch, calibrates weak memories only', (t) => {
	const db = makeDb(t);

	// Pure classification assertions
	assert.equal(classifyFeedbackAttribution({ userText: '你记错了，别瞎编' }).kind, 'epistemic_error');
	assert.equal(classifyFeedbackAttribution({ userText: '理解错了，不是这个意思' }).kind, 'comprehension_mismatch');
	assert.equal(classifyFeedbackAttribution({ userText: '别再问了，烦死了' }).kind, 'pacing_intrusion');
	assert.equal(classifyFeedbackAttribution({ userText: '你记错了，别再问了' }).kind, 'mixed_epistemic_pacing');
	// Legacy detectImplicitOutcomeReward stays 100% compatible with v28.3
	assert.ok(detectImplicitOutcomeReward({ userText: '你记错了', prevAction: 'warm_engage' }) < 0);
	assert.equal(detectOutcomeAttribution({ userText: '你记错了', prevAction: 'warm_engage' }).penalizeEvc, false);

	const evId = recordEvent(db, { sessionId: 's1', channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '我爱喝热可可', now: T0 - DAY });
	const e1 = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '我爱喝热可可', sourceEventId: evId, now: T0 - DAY });
	const e4 = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '猜她周末想爬山', now: T0 - DAY });
	db.prepare("UPDATE memory_atoms SET confidence = 0.80, source_origin = 'assistant_inference' WHERE id = ?").run(e4.id);
	db.prepare("UPDATE memory_atoms SET confidence = 0.90 WHERE id = ?").run(e1.id);

	const dec = evaluateCompanionEvc(db, { ownerId: 'user:master', scope: 'private', scene: 'casual_chat', userText: '周末安排好啦', now: T0 });
	recordTurnDecision(db, {
		turnId: 't_ep_1',
		sessionId: 's_ep',
		ownerId: 'user:master',
		scope: 'private',
		decision: { ...dec, features: { ...dec.features, _recalledIds: [e1.id, e4.id], _scene: 'casual_chat', _highestTier: 'E1_verbatim_user' } },
		now: T0
	});

	const epRes = applyTurnOutcomeCredit(db, {
		ownerId: 'user:master', scope: 'private', sessionId: 's_ep', userText: '你记错了，别瞎编秘密原话', now: T0 + 10_000
	});
	assert.equal(epRes.credited, true);
	assert.equal(epRes.attribution, 'epistemic_error');
	assert.equal(epRes.evcUpdated, false);
	assert.equal(epRes.reward, -0.72);
	// EVC bandit table MUST stay untouched (zero warmth penalty)
	assert.equal(db.prepare('SELECT COUNT(*) AS c FROM cognition_evc_bandit').get().c, 0);
	// Weak E4 memory downgraded, E1 verbatim untouched
	const e4After = db.prepare('SELECT confidence FROM memory_atoms WHERE id = ?').get(e4.id).confidence;
	const e1After = db.prepare('SELECT confidence FROM memory_atoms WHERE id = ?').get(e1.id).confidence;
	assert.ok(Math.abs(e4After - 0.62) < 1e-6);
	assert.ok(Math.abs(e1After - 0.90) < 1e-6);
	// Local FOK boost increased & desensitized error pattern stored without raw text
	assert.ok(Math.abs(readLocalFokBoost(db, { ownerId: 'user:master', scope: 'private', now: T0 + 10_000 }) - 0.06) < 1e-6);
	const patterns = readErrorPatterns(db, { ownerId: 'user:master', scope: 'private' });
	assert.equal(patterns.length, 1);
	assert.equal(JSON.stringify(patterns).includes('秘密原话'), false);

	// Comprehension mismatch does NOT update EVC weights or downgrade memories
	recordTurnDecision(db, {
		turnId: 't_comp_1', sessionId: 's_ep', ownerId: 'user:master', scope: 'private',
		decision: { ...dec, features: { ...dec.features, _recalledIds: [e4.id] } }, now: T0 + 20_000
	});
	const compRes = applyTurnOutcomeCredit(db, {
		ownerId: 'user:master', scope: 'private', sessionId: 's_ep', userText: '理解错了，不是这个意思', now: T0 + 30_000
	});
	assert.equal(compRes.attribution, 'comprehension_mismatch');
	assert.equal(compRes.evcUpdated, false);
	assert.equal(db.prepare('SELECT COUNT(*) AS c FROM cognition_evc_bandit').get().c, 0);
	assert.ok(Math.abs(db.prepare('SELECT confidence FROM memory_atoms WHERE id = ?').get(e4.id).confidence - 0.62) < 1e-6);

	// Pacing intrusion updates EVC weights normally
	recordTurnDecision(db, { turnId: 't_pace_1', sessionId: 's_ep', ownerId: 'user:master', scope: 'private', decision: dec, now: T0 + 40_000 });
	const paceRes = applyTurnOutcomeCredit(db, {
		ownerId: 'user:master', scope: 'private', sessionId: 's_ep', userText: '别再问了，烦死了', now: T0 + 50_000
	});
	assert.equal(paceRes.attribution, 'pacing_intrusion');
	assert.equal(paceRes.evcUpdated, true);
	assert.ok(paceRes.weights.trials >= 1);

	// Positive turn gently decays local FOK boost
	recordTurnDecision(db, { turnId: 't_pos_1', sessionId: 's_ep', ownerId: 'user:master', scope: 'private', decision: dec, now: T0 + 60_000 });
	const posRes = applyTurnOutcomeCredit(db, {
		ownerId: 'user:master', scope: 'private', sessionId: 's_ep', userText: '谢谢你，太开心啦', now: T0 + 70_000
	});
	assert.equal(posRes.attribution, 'positive');
	assert.equal(posRes.evcUpdated, true);
	const decayed = readLocalFokBoost(db, { ownerId: 'user:master', scope: 'private', now: T0 + 70_000 });
	assert.ok(decayed > 0 && decayed < 0.06);
});

test('UMCL optional M3 hook: pipeline.evaluateOutboundReply blocks silent policy leaks and allows clean replies', async (t) => {
	const db = makeDb(t);
	addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '父亲去年住院手术的事别主动提',
		keywords: '父亲 手术',
		policy: { canUnderstand: true, canProactivelyMention: false, canAnswerDirectQuery: true, allowInGroup: false },
		now: T0 - DAY
	});
	const nowFn = () => T0;
	const pipe = new DialoguePipeline({
		db,
		getConfig: () => DEFAULT_CONFIG,
		now: nowFn,
		router: new ModelRouter(() => DEFAULT_CONFIG, { now: nowFn }),
		usage: new UsageTracker(db, { now: nowFn }),
		affect: new AffectEngine(db, { now: nowFn }),
		embedder: { enabled: false }
	});
	const turn = await pipe.prepareTurn({
		sessionId: 'm3-hook', channel: 'dsh', channelId: 'dsh:main', ownerId: 'user:master', scope: 'private', isMaster: true, text: '最近有点累，想聊聊父亲的事'
	});
	const blocked = pipe.evaluateOutboundReply({ turnId: turn.turnId, replyText: '你父亲去年住院那件事现在好点没？' });
	assert.equal(blocked.ok, false);
	assert.equal(blocked.action, 'block');
	assert.equal(blocked.silentLeak.leaked, true);

	const allowed = pipe.evaluateOutboundReply({ turnId: turn.turnId, replyText: '累了就先歇会儿，今晚早点睡。' });
	assert.equal(allowed.ok, true);
	assert.equal(allowed.action, 'allow');
});
