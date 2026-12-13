import test from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory, applyCorrection, forgetMemory } from '../lib/memory/store.js';
import { detectUserOpenLoop, markOpenLoopReminded, pickDueOpenLoop } from '../lib/memory/open-loops.js';
import { dotSQ8, indexMemorySentences, quantizeSQ8, scoreSentenceMaxSim, splitSentences3B } from '../lib/retrieval/sentences.js';
import { BertWordPieceTokenizer } from '../lib/retrieval/wordpiece.js';
import { KurolaceReranker, shouldMarginSkip, sigmoid } from '../lib/retrieval/kurolace-reranker.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { buildSceneFrame, buildStaticPersona, compileDynamicContextParts, sampleContextualRules } from '../lib/scene/compiler.js';
import { injectControlledTypo } from '../lib/expression/typo.js';
import { buildCognitionFrame, findIntrusiveMemoryCue } from '../lib/cognition/frame.js';
import { AffectEngine, detectUserGoodNews, evolvePersonRelation, listPersonEdges, upsertPersonEdge } from '../lib/affect/engine.js';
import { detectGroupAddressee } from '../lib/channels/addressee.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { computeAttentionScore, ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { sha256Hex } from '../lib/host/adapter.js';

test('Kurolace 3B-Sent sentence split, SQ8 quantization, BertWordPiece, reranker fusion/FP-Gate/MarginSkip, and speaker weighting', async () => {
	// 1. 3B-Sent splitting + tiny shard merge + SQ8 dot accuracy
	const longText = '今天上午去西湖边散步了。中午在巷口吃了一碗热腾腾的牛肉面，老板还送了卤蛋！晚上下起小雨所以提前回家撸猫。';
	const spans = splitSentences3B(longText, { minChars: 6, maxSpans: 8 });
	assert.equal(spans.length, 3);
	assert.ok(spans[1].text.includes('牛肉面'));

	const v = new Float32Array([0.6, -0.8, 0.0, 0.25, -0.15]);
	const q = quantizeSQ8(v);
	const origSelf = v.reduce((s, x) => s + x * x, 0);
	const sq8Self = dotSQ8(v, q.blob, q.scale);
	assert.ok(Math.abs(origSelf - sq8Self) < 0.03, `expected SQ8 MAE < 0.03, got ${Math.abs(origSelf - sq8Self)}`);

	// 2. WordPiece pair encoding
	const tok = BertWordPieceTokenizer.fromTokens(['[PAD]', '[UNK]', '[CLS]', '[SEP]', '牛', '肉', '面', 'hello', 'wor', '##ld']);
	const enc = tok.encodePair('牛肉面', 'Hello world!', { maxLen: 16 });
	assert.equal(enc.inputIds[0], 2n); // [CLS]
	assert.ok(enc.inputIds.includes(4n) && enc.inputIds.includes(7n));
	assert.equal(enc.attentionMask.length, enc.length);

	// 3. Margin-Gated Skip & Reranker + FP-Gate
	assert.equal(shouldMarginSkip([{ normalizedScore: 0.85 }, { normalizedScore: 0.62 }]), true);
	assert.equal(shouldMarginSkip([{ normalizedScore: 0.70 }, { normalizedScore: 0.62 }]), false);
	assert.ok(Math.abs(sigmoid(0) - 0.5) < 1e-6);

	const db = openDatabase({ filePath: ':memory:' });
	const now = 1_765_200_000_000;
	const longMem = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: longText, keywords: '散步 猫', now });
	assert.equal(longMem.stored, true);
	const sentScores = scoreSentenceMaxSim(db, { memoryIds: [longMem.id], query: '中午吃的牛肉面怎么样' });
	assert.ok(sentScores.get(longMem.id)?.matchedSpan.includes('牛肉面'));

	// User (0.75) vs AI (0.25) weighting on equally matching content
	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '周六约好去图书馆借科幻小说', speakerRole: 'assistant', keywords: '图书馆 科幻', now: now + 10 });
	const userMem = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '周六约好去图书馆买咖啡看书', speakerRole: 'user', keywords: '图书馆 咖啡', now: now + 20 });

	const fakeRerankerPass = new KurolaceReranker({
		getConfig: () => ({ enabled: true, marginTop1: 0.99, fpGateThreshold: -2.0 }),
		scorePairsFn: async (_q, docs) => docs.map((d) => (d.includes('牛肉面') || d.includes('咖啡') ? 2.4 : -0.8))
	});
	const recPass = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '中午牛肉面和图书馆咖啡',
		reranker: fakeRerankerPass,
		now
	});
	assert.equal(recPass.gate, 'pass');
	assert.ok(recPass.rerankStatus.startsWith('ok:'));
	assert.ok(recPass.items.some((m) => m.id === longMem.id && m.matchedSpan.includes('牛肉面')));
	assert.ok(recPass.items.some((m) => m.id === userMem.id));

	// FP-Gate rejects when maxLogit < -2.0 on non-protected query
	const fakeRerankerReject = new KurolaceReranker({
		getConfig: () => ({ enabled: true, marginTop1: 0.99, fpGateThreshold: -2.0 }),
		scorePairsFn: async (_q, docs) => docs.map(() => -3.2)
	});
	const recReject = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '随口问问散步',
		reranker: fakeRerankerReject,
		now
	});
	assert.equal(recReject.fpGated, true);
	assert.equal(recReject.gate, 'reject');
	assert.equal(recReject.items.length, 0);

	// Fail-open when runtime/model unavailable
	const unavailReranker = new KurolaceReranker({
		getConfig: () => ({ enabled: true, marginTop1: 0.99, modelDir: '/nonexistent-kurolace-dir' }),
		ortLoader: async () => { throw new Error('missing'); }
	});
	const failOpenRes = await unavailReranker.rerank('咖啡', [{ finalScore: 0.5, normalizedScore: 0.4, mem: { content: '图书馆咖啡' } }]);
	assert.equal(failOpenRes.skipped, true);
	assert.equal(failOpenRes.gate, 'pass');
	assert.equal(failOpenRes.items.length, 1);

	forgetMemory(db, longMem.id, now + 50);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_sentences WHERE memory_id = ?').get(longMem.id).n, 0);
	applyCorrection(db, { ownerId: 'user:master', newContent: '其实改去茶馆喝乌龙茶了。晚上再回家。', supersedeTopic: '图书馆', now: now + 60 });
	db.close();
});

test('buildStaticPersona defaults to first-person stably; softmax sampler hits high diversity & capped dominance', () => {
	const p1 = buildStaticPersona(DEFAULT_CONFIG.persona);
	const p2 = buildStaticPersona(DEFAULT_CONFIG.persona);
	assert.equal(sha256Hex(p1), sha256Hex(p2));
	assert.ok(p1.startsWith('我是「小鱼」'));
	assert.ok(p1.includes('我的底线'));
	assert.ok(p1.length <= 1200);

	const frame = buildSceneFrame({ channel: 'qq_private', text: '刚才说到猫的事情', recalledCount: 2 });
	let seed = 4242;
	const rng = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 4294967296;
	};
	const recent = [];
	const combos = new Set();
	const counts = new Map();
	for (let i = 0; i < 200; i++) {
		const picked = sampleContextualRules(frame, { maxRules: 5, recentRuleIds: recent, random: rng });
		assert.equal(picked.some((r) => r.scene === 'conflict_repair'), false);
		combos.add(picked.map((r) => r.id).join(','));
		for (const r of picked) {
			counts.set(r.id, (counts.get(r.id) || 0) + 1);
			recent.push(r.id);
		}
		if (recent.length > 10) recent.splice(0, recent.length - 10);
	}
	assert.ok(combos.size >= 150, `expected >= 150 distinct combinations across 200 turns, got ${combos.size}`);
	const maxShare = Math.max(...counts.values()) / 200;
	assert.ok(maxShare <= 0.36, `expected max single rule share <= 0.36, got ${maxShare}`);
});

test('injectControlledTypo mutates casually with repair bubble while strictly protecting digits/URLs/names/crisis', () => {
	const rSeq = [0.02, 0.4, 0.1, 0.2];
	let idx = 0;
	const detRand = () => rSeq[idx++ % rSeq.length];

	const mutated = injectControlledTypo('我就在楼下等你买好奶茶吧', {
		enabled: true,
		ratePer100: 1.5,
		retractProb: 1.0,
		scene: 'casual_chat',
		protectedTerms: ['小鱼'],
		random: detRand
	});
	assert.equal(mutated.mutated, true);
	assert.ok(mutated.correctionBubble.startsWith('*') || mutated.correctionBubble.startsWith('打错了'));

	// Crisis / practical_help / digits & URL protection
	assert.equal(injectControlledTypo('我现在好想哭撑不住了你快回我', { crisis: true, random: () => 0.02 }).mutated, false);
	assert.equal(injectControlledTypo('第一步在代码里把这个报错修掉', { scene: 'practical_help', random: () => 0.02 }).mutated, false);
	const onlyProtected = injectControlledTypo('看下 https://example.com 和 12345 在哪里，小鱼记得对', {
		protectedTerms: ['小鱼', '在哪里', '记得对'],
		random: () => 0.02
	});
	assert.equal(onlyProtected.text.includes('https://example.com'), true);
	assert.equal(onlyProtected.text.includes('12345'), true);
});

test('Cognition frame (<=180 chars), intrusive cue resonance, coregulation, and 5-dim relation anti-speedrun', () => {
	const db = openDatabase({ filePath: ':memory:' });
	let now = 1_765_200_000_000;
	ensureMasterPerson(db, now);
	const friendP = resolveOrCreateQqPerson(db, { qqUin: '300001', nickname: '阿橙', now });
	const friendOwner = `user:${friendP.canonical_id}`;

	// Intrusive cue triggers on older un-recalled memory
	addMemory(db, { ownerId: friendOwner, scope: 'private', kind: 'fact', content: '阿橙上周说最讨厌下雨天坐地铁挤着', keywords: '下雨 地铁', now: now - 3 * 86_400_000 });
	const cue = findIntrusiveMemoryCue(db, {
		ownerId: friendOwner,
		scope: 'private',
		text: '今天又下雨了还得坐地铁上班',
		now,
		random: () => 0.02,
		triggerProb: 0.08
	});
	assert.ok(cue && cue.snippet.includes('地铁'));

	const frame = buildCognitionFrame({
		speakerName: '阿橙',
		relationStage: 'friend',
		channelLabel: 'QQ私聊',
		affectState: { crisis: false, distress: false },
		userGoodNews: true,
		intrusiveCue: cue.snippet,
		dueOpenLoopHint: '顺口一问：下周面试'
	});
	assert.ok(frame.startsWith('[认知视角]'));
	assert.ok([...frame].length <= 180, `cognition frame length=${[...frame].length}`);

	// Coregulation + capitalization on user good news
	assert.equal(detectUserGoodNews('我今天拿到心仪公司的录用offer啦！'), true);
	const affect = new AffectEngine(db, { now: () => now });
	const baseStep = affect.step({ text: '普通聊天一句', ownerId: friendOwner, relationStage: 'friend', affinity: 0.65 });
	const goodStep = affect.step({ text: '我拿到录用啦上岸了！', ownerId: friendOwner, relationStage: 'friend', affinity: 0.65 });
	assert.ok(goodStep.state.valence > baseStep.state.valence);
	assert.ok(goodStep.directives.includes('分享好消息'));

	// 5-dim relation: anti-speedrun blocks friend -> close in 1 single day even after 20 praise turns
	db.prepare("UPDATE relation_ledger SET stage = 'friend', affinity = 0.72, trust = 0.75 WHERE owner_id = ?").run(friendOwner);
	for (let i = 0; i < 20; i++) {
		now += 60_000;
		evolvePersonRelation(db, { ownerId: friendOwner, channel: 'qq_private', scope: 'private', text: '你好可爱谢谢你夸夸', isReplyToBot: true, now });
	}
	const afterOneDay = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(friendOwner);
	assert.equal(afterOneDay.stage, 'friend');
	assert.ok(afterOneDay.dependence > 0.2 && afterOneDay.respect > 0.5);

	// Across >= 7 calendar days with high trust/respect -> promotes to close
	for (let d = 1; d <= 7; d++) {
		const dayTs = now + d * 86_400_000;
		evolvePersonRelation(db, { ownerId: friendOwner, channel: 'qq_private', scope: 'private', text: '好开心谢谢你一直陪着', isReplyToBot: true, now: dayTs });
	}
	const afterSevenDays = db.prepare('SELECT stage, affinity FROM relation_ledger WHERE owner_id = ?').get(friendOwner);
	assert.equal(afterSevenDays.stage, 'close');

	upsertPersonEdge(db, { a: 'user:master', b: friendOwner, kind: 'likes', weight: 0.85, evidence: '经常一起打游戏', now });
	const edges = listPersonEdges(db, 'user:master');
	assert.equal(edges.length, 1);
	assert.equal(edges[0].kind, 'likes');
	db.close();
});

test('Group addressee anti-hijack, user_open_loops heuristic + timing pickup, PersonaIdentityStore, and attention score', async () => {
	// 1. Addressee checks
	assert.equal(detectGroupAddressee({ msg: { mentioned: true, text: '@小鱼 吃啥' }, selfId: '999', personaName: '小鱼' }).target, 'bot');
	assert.equal(detectGroupAddressee({ msg: { mentioned: false, mentionedUsers: ['888'], text: '@路人甲 出来玩' }, selfId: '999', personaName: '小鱼' }).target, 'peer');
	assert.equal(detectGroupAddressee({ msg: { mentioned: false, text: '真的吗我也不信' }, quotedOther: true, selfId: '999', personaName: '小鱼' }).target, 'peer');
	const cont = detectGroupAddressee({
		msg: { userId: '123', mentioned: false, text: '那你平时喜欢喝啥' },
		selfId: '999',
		personaName: '小鱼',
		lastBotReply: { at: 1000, targetUserId: '123' },
		now: 25_000
	});
	assert.equal(cont.target, 'bot');
	assert.equal(cont.reason, 'followup_continuity');

	// 2. user_open_loops realistic capture >= 9/10 + due pickup after 3 days
	const planSamples = [
		'我下周要去体检一下身体',
		'我最近打算学吉他试试',
		'我等下准备出门拿快递',
		'我周末准备去把牙看了',
		'我明天打算去面试那家公司',
		'我打算这周开始早睡不熬夜',
		'过几天有空去买台新显示器',
		'月底准备出差去一趟成都',
		'后天计划搬家收拾屋子',
		'改天有空我想学做提拉米苏'
	];
	let detected = 0;
	for (const s of planSamples) {
		if (detectUserOpenLoop(s, 1_765_200_000_000).matched) detected += 1;
	}
	assert.ok(detected >= 9, `expected >= 9/10 open loops matched, got ${detected}`);

	const db = openDatabase({ filePath: ':memory:' });
	const t0 = 1_765_200_000_000;
	const cfg = structuredClone(DEFAULT_CONFIG);
	const identityStore = new PersonaIdentityStore(db, { now: () => t0 });
	identityStore.upsertPreference({ topic: '冰美式', polarity: 'like', reason: '早上提神离不开', origin: '自己试出来的' });
	identityStore.upsertStance({ topic: '熬夜赶工', stance: '觉得不值得拿身体换', strength: 0.85 });
	identityStore.upsertQuirk({ id: 'q1', description: '下雨天总喜欢听老歌发呆' });
	const idSummary = identityStore.renderIdentitySummary();
	assert.ok(idSummary.includes('冰美式') && idSummary.includes('下雨天'));

	const pipeline = new DialoguePipeline({
		db,
		affect: new AffectEngine(db, { now: () => t0 }),
		router: new ModelRouter(() => cfg, { now: () => t0 }),
		usage: new UsageTracker(db, { getConfig: () => cfg }),
		embedder: null,
		worker: { enqueueRealtime() {} },
		identityStore,
		getConfig: () => cfg,
		now: () => t0 + 3 * 86_400_000
	});

	// Store an open loop 3 days old -> prepareTurn picks it into cognitionFrame
	const lp = detectUserOpenLoop('我明天打算去面试那家公司', t0);
	db.prepare(`
		INSERT INTO open_loops (id, owner_id, scope, group_id, topic, detail, due_at, timing_window, pickup_strategy, status, created_at, updated_at)
		VALUES ('lp1', 'user:master', 'private', '', ?, ?, ?, '2-14d', 'casual_ask', 'open', ?, ?)
	`).run(lp.topic, lp.detail, t0 + 86_400_000, t0, t0);

	const dueCheck = pickDueOpenLoop(db, { ownerId: 'user:master', now: t0 + 3 * 86_400_000 });
	assert.ok(dueCheck && dueCheck.hint.includes('面试'));

	const turn = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '今天好无聊啊在发呆' });
	assert.ok(turn.dynamicContext.includes('[认知视角]'));
	assert.ok(turn.dynamicContext.includes('冰美式'));
	assert.equal(db.prepare("SELECT last_broached_at FROM open_loops WHERE id = 'lp1'").get().last_broached_at, 0);
	pipeline.finishTurn({ turnId: turn.turnId, replyText: '对了，面试那家公司怎么样啦？' });
	const broachedRow = db.prepare("SELECT last_broached_at, reminder_count FROM open_loops WHERE id = 'lp1'").get();
	assert.ok(Number(broachedRow?.last_broached_at) > 0);
	assert.equal(Number(broachedRow?.reminder_count), 0);

	await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '面试昨天挺顺利的等下周消息' });
	assert.equal(db.prepare("SELECT reminder_count FROM open_loops WHERE id = 'lp1'").get().reminder_count, 1);

	const parts = compileDynamicContextParts({
		identityContext: idSummary,
		cognitionFrame: turn.cognitionFrame,
		memories: [{ kind: 'fact', content: 'A'.repeat(65), matchedSpan: '其中关键的那一句' }],
		sceneFrame: { scene: 'casual_chat', shapeInstruction: '' }
	});
	assert.ok(parts.l1Text.includes('冰美式'));
	assert.ok(parts.l2Text.includes('关键句：其中关键的那一句'));

	// SleepTimeConsolidator reflects assistant preference into preference_ledger
	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', speakerRole: 'assistant', content: '不喜欢太甜腻的奶茶配料', importance: 0.8, now: t0 });
	new SleepTimeConsolidator(db, { now: () => t0 }).consolidate({ ownerId: 'user:master', includeGroups: false });
	assert.ok(identityStore.listPreferences().some((p) => p.polarity === 'dislike'));

	// Attention score + ProactiveScheduler mood bias deferral
	const highAtt = computeAttentionScore({ hoursIdle: 12, hasDueOpenLoop: true, initiativeBias: 1.2, relationStage: 'close' });
	const lowAtt = computeAttentionScore({ hoursIdle: 1, hasDueOpenLoop: false, initiativeBias: 0.3, relationStage: 'stranger' });
	assert.ok(highAtt > lowAtt);

	const schedCfg = structuredClone(DEFAULT_CONFIG);
	schedCfg.proactive.enabled = true;
	schedCfg.qq.quietHours.enabled = false;
	let deliveredCount = 0;
	const sched = new ProactiveScheduler({
		db,
		getConfig: () => schedCfg,
		getInitiativeBias: () => 0.2, // low mood defers interval alarms
		onWake: async () => { deliveredCount += 1; return { delivered: true }; },
		now: () => t0 + 10_000
	});
	sched.scheduleAlarm({ title: '闲聊', prompt: '在干嘛', kind: 'interval', nextAt: t0 });
	await sched.tick();
	assert.equal(deliveredCount, 0);

	// Also markOpenLoopReminded works directly
	assert.equal(markOpenLoopReminded(db, 'lp1', t0 + 4 * 86_400_000), true);
	db.close();
});
