import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, addOpenLoop, applyCorrection, recordEvent } from '../lib/memory/store.js';
import { addNote, readNote, searchNoteCovers } from '../lib/memory/notes.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { appendRawTurn, readRawTurns } from '../lib/memory/raw-log.js';
import { EpisodeRollupStore, SKELETON_CAP } from '../lib/memory/rollups.js';
import { upsertEdge } from '../lib/memory/graph.js';
import { scoreSlop, runSlopGate } from '../lib/expression/slop-gate.js';
import { computeFourStageDelayMs, planTypingTiming } from '../lib/expression/typing.js';
import { AffectEngine, computeAffectParams, evolvePersonRelation } from '../lib/affect/engine.js';
import { buildSceneFrame, compileDynamicContextParts, sampleContextualRules } from '../lib/scene/compiler.js';
import { parseWhen, cn2int } from '../lib/retrieval/when.js';
import { hybridRecall, isPhaticLowSignalQuery } from '../lib/retrieval/recall.js';
import { EmbeddingClient } from '../lib/retrieval/embedder.js';
import { DEFAULT_CONFIG, ConfigConflictError, saveConfigFile } from '../lib/host/config.js';
import { nextSessionTurnKey, sha256Hex } from '../lib/host/adapter.js';
import { createStage1Planner, DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { DeepLearner } from '../lib/dialogue/deep-learner.js';
import { SlangStore } from '../lib/dialogue/life-loop.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';

test('scoreSlop catches S1 inline lists, S10 whitespace bypass, S16-S19, and respects explainMode', async () => {
	const inlineList = scoreSlop('这个好办：1. 先把水烧开 2. 再下挂面 3. 最后淋点香油', { scene: 'casual_chat' });
	assert.equal(inlineList.pass, false);
	assert.equal(inlineList.hits.some((h) => h.code === 'S1'), true);

	const spaceAi = scoreSlop('作为 AI 助手我还是得提醒你一句', { scene: 'casual_chat' });
	assert.equal(spaceAi.pass, false);
	assert.equal(spaceAi.hits.some((h) => h.code === 'S10'), true);

	const explained = scoreSlop('作为 AI 我底层逻辑确实是这么跑的', { scene: 'casual_chat', explainMode: true });
	assert.equal(explained.hits.some((h) => h.code === 'S10'), false);

	const encyc = scoreSlop('从定义上来看，拖延通常被定义为对任务的非理性推迟。', { scene: 'casual_chat' });
	assert.equal(encyc.pass, false);
	assert.equal(encyc.hits.some((h) => h.code === 'S16'), true);

	const toolLeak = scoreSlop('我刚刚查了一下数据库，调用了 fish_recall 给你看', { scene: 'practical_help' });
	assert.equal(toolLeak.pass, false);
	assert.equal(toolLeak.hits.some((h) => h.code === 'S17'), true);

	const preach = scoreSlop('首先你要早点睡，其次少喝冰美式，最后多出去走走。', { scene: 'casual_chat' });
	assert.equal(preach.pass, false);
	assert.equal(preach.hits.some((h) => h.code === 'S18'), true);

	const emojiFlood = scoreSlop('哈哈哈太好笑了😀😁😂🤣😄', { scene: 'casual_chat' });
	assert.equal(emojiFlood.hits.some((h) => h.code === 'S19'), true);

	const clean = scoreSlop('笑死 我昨天也差点把盐当糖倒锅里', { scene: 'casual_chat' });
	assert.equal(clean.pass, true);
	assert.equal(clean.score, 0);

	const gated = await runSlopGate({ text: '作为 AI 我懂你的', explainMode: true, soften: false });
	assert.equal(gated.passed, true);
});

test('sampleContextualRules produces stochastic diversity with cooldown and zero conflict_repair leakage', () => {
	const frame = buildSceneFrame({ channel: 'qq_private', text: '今天晚饭吃啥呀', recalledCount: 1 });
	let seed = 1337;
	const seededRandom = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 4294967296;
	};
	const combos = new Set();
	for (let i = 0; i < 60; i++) {
		const picked = sampleContextualRules(frame, { maxRules: 5, random: seededRandom });
		assert.equal(picked.length, 5);
		assert.equal(picked.some((r) => r.scene === 'conflict_repair'), false);
		combos.add(picked.map((r) => r.id).join(','));
	}
	assert.ok(combos.size >= 5, `expected multiple rule combinations, got ${combos.size}`);

	// Cooldown suppresses repeated recent rules statistically
	const cooledHits = [];
	for (let i = 0; i < 40; i++) {
		const res = sampleContextualRules(frame, { maxRules: 5, recentRuleIds: ['r01', 'r02', 'r03'], random: seededRandom });
		cooledHits.push(res.filter((r) => ['r01', 'r02', 'r03'].includes(r.id)).length);
	}
	const avgCooled = cooledHits.reduce((a, b) => a + b, 0) / cooledHits.length;
	assert.ok(avgCooled < 2.2, `expected cooled rules average < 2.2, got ${avgCooled}`);
});

test('compileDynamicContextParts keeps L1 prefix byte-identical while mutating workingMemory and openLoops', () => {
	const common = {
		speakerName: '主人',
		channelLabel: 'DSH对话',
		relationStage: 'close',
		sceneFrame: { scene: 'casual_chat', shapeInstruction: '' },
		episodeSkeleton: '- [2026-12-08日] 聊到换显卡和周末看电影',
		dayStamp: '2026-12-09',
		groupStyle: '松弛口语',
		slangEntries: [{ term: '典中典', meaning: '经典桥段', example_reply: '这波真是典中典' }],
		worldbookEntries: [{ id: 'w1', name: '生活习惯', content: '半夜常写代码', constant: true }],
		speechPlan: { strategy: '接梗顺话', stance: '熟人调侃', intent: '接住话题', avoid: '客服套话' }
	};

	const turn1 = compileDynamicContextParts({
		...common,
		workingMemoryText: '当前住处：杭州',
		openLoops: [{ topic: '周六看展' }],
		memories: [{ kind: 'fact', content: '养了一只三花猫' }]
	});
	const turn2 = compileDynamicContextParts({
		...common,
		workingMemoryText: '当前住处：上海，刚喝完冰美式',
		openLoops: [{ topic: '周六看展' }, { topic: '买新键盘' }],
		memories: [{ kind: 'fact', content: '昨天加班到十一点' }]
	});

	assert.equal(sha256Hex(turn1.l1Text), sha256Hex(turn2.l1Text));
	assert.ok(turn1.l2Text.includes('[常驻工作记忆]'));
	assert.ok(turn1.l2Text.includes('[未完结挂念]'));
	assert.ok(turn1.l2Text.includes('策略=接梗顺话'));
	assert.ok(!turn1.l1Text.includes('杭州'));
});

test('AffectEngine.toParams(), hysteresis, four-stage typing latency, and relation_events delta_tension', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	let fakeNow = 1_765_200_000_000;
	const affect = new AffectEngine(db, { now: () => fakeNow });

	const bright = affect.step({ text: '哈哈好可爱谢谢你', localHour: 14, ownerId: 'user:master', relationStage: 'close', affinity: 0.9, tension: 0 });
	affect.step({ text: '烦死了别烦我', localHour: 3, ownerId: 'user:master', relationStage: 'close', affinity: 0.9, tension: 0.4 });
	const low = affect.step({ text: '好难过今天胃疼死了', localHour: 3, ownerId: 'user:master', relationStage: 'close', affinity: 0.9, tension: 0.4 });
	assert.ok(bright.params.lenScale > low.params.lenScale);
	assert.ok(bright.params.emojiP > low.params.emojiP);
	assert.ok(low.params.delayScale > bright.params.delayScale);
	assert.equal(typeof computeAffectParams(bright.state).patienceTurns, 'number');

	const fastTiming = planTypingTiming('好呀马上来', { isFirst: true, incomingLength: 4, affectParams: bright.params, random: () => 0.5 });
	const slowTiming = planTypingTiming('稍微等一下，我现在胃疼慢点打字给你说清楚', { isFirst: true, incomingLength: 30, affectParams: low.params, random: () => 0.5 });
	assert.ok(fastTiming.readMs > 0 && fastTiming.thinkMs > 0 && fastTiming.typeMs > 0);
	assert.ok(slowTiming.totalMs > fastTiming.totalMs);
	const clamped = computeFourStageDelayMs('超长文本'.repeat(200), { isFirst: true, incomingLength: 500, affectParams: { delayScale: 3 }, random: () => 0.99 });
	assert.ok(clamped >= 350 && clamped <= 6500);

	// delta_tension recorded on hostile event
	const evo = evolvePersonRelation(db, { ownerId: 'user:master', channel: 'dsh', scope: 'private', text: '烦死了滚啊', now: fakeNow + 120_000 });
	assert.ok(evo.deltaTension > 0);
	const row = db.prepare('SELECT delta_tension FROM relation_events WHERE owner_id = ? ORDER BY created_at DESC LIMIT 1').get('user:master');
	assert.ok(row && Number(row.delta_tension) > 0);
	db.close();
});

test('parseWhen, hybridRecall soft filtering, hideFromBeforeTs, FP-Gate, and EmbeddingClient circuit breaker', async () => {
	assert.equal(cn2int('十五'), 15);
	assert.equal(cn2int('两'), 2);
	const anchor = new Date('2026-12-09T14:00:00+08:00').getTime(); // Wednesday 2026-12-09
	const yest = parseWhen('昨天我们聊的那个', anchor);
	assert.equal(yest.matched, true);
	const dec = parseWhen('2026-10-03去了哪', anchor);
	assert.equal(dec.matched, true);
	const mid = parseWhen('上个月中旬说的事', anchor);
	assert.equal(mid.matched, true);
	const wk = parseWhen('上周三聊到什么', anchor);
	assert.equal(wk.matched, true);
	assert.equal(parseWhen('随便聊聊', anchor).matched, false);

	const db = openDatabase({ filePath: ':memory:' });
	const dayMs = 86_400_000;
	const oldTs = anchor - 10 * dayMs;
	const yestTs = anchor - 1 * dayMs;
	const curSessionTs = anchor - 5 * 60_000;

	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '十天前去海边吃了生蚝火锅', keywords: '海边 火锅', now: oldTs });
	const yestMem = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '昨晚去巷子口吃了麻辣香锅火锅', keywords: '麻辣香锅 火锅', now: yestTs });
	const sameSessFact = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '本轮刚聊到的键盘轴体参数', keywords: '键盘 轴体', now: curSessionTs + 60_000 });
	const sameSessCorr = applyCorrection(db, { ownerId: 'user:master', newContent: '键盘轴体其实改成红轴了', supersedeTopic: '茶轴', now: curSessionTs + 120_000 });

	// 1. parseWhen soft filter prefers yesterday's hotpot memory
	const recWhen = await hybridRecall(db, { ownerId: 'user:master', scope: 'private', query: '昨天吃的火锅是什么', now: anchor });
	assert.equal(recWhen.when.matched, true);
	assert.equal(recWhen.items[0].id, yestMem.id);

	// 2. hideFromBeforeTs hides current-session normal facts but keeps corrections
	const recHide = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '键盘轴体什么型号',
		hideFromBeforeTs: curSessionTs,
		now: anchor
	});
	assert.equal(recHide.items.some((m) => m.id === sameSessFact.id), false);
	assert.equal(recHide.items.some((m) => m.id === sameSessCorr.id), true);

	// 3. FP-Gate blocks irrelevant memories on pure phatic greetings
	assert.equal(isPhaticLowSignalQuery('晚安'), true);
	const fpRes = await hybridRecall(db, { ownerId: 'user:master', scope: 'private', query: '晚安', now: anchor });
	assert.equal(fpRes.fpGated, true);
	assert.equal(fpRes.items.length, 0);

	// 4. EmbeddingClient circuit breaker trips after 3 consecutive failures
	let calls = 0;
	let fakeTime = 1_000_000;
	const emb = new EmbeddingClient(
		() => ({ enabled: true, baseURL: 'http://127.0.0.1:18082/v1', model: 'm', timeoutMs: 200 }),
		{
			now: () => fakeTime,
			fetchImpl: async () => {
				calls += 1;
				return { ok: false, status: 503 };
			}
		}
	);
	for (let i = 0; i < 3; i++) await emb.embedDetailed(['hi']);
	assert.equal(calls, 3);
	const openRes = await emb.embedDetailed(['hi2']);
	assert.equal(openRes.error, 'CIRCUIT_OPEN');
	assert.equal(calls, 3); // no extra fetch while open
	await emb.probe(); // bypasses circuit
	assert.equal(calls, 4);
	db.close();
});

test('backup exports/restores graph edges/cues/entities/rollups and notes privacy stays isolated', () => {
	const db1 = openDatabase({ filePath: ':memory:' });
	const now = 1_765_200_000_000;
	const m1 = addMemory(db1, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '养了一只叫汤圆的橘猫', keywords: '汤圆 猫', now });
	const m2 = addMemory(db1, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '汤圆最爱吃冻干鸡肉', keywords: '汤圆 冻干', now: now + 1000 });
	upsertEdge(db1, { srcId: m1.id, dstId: m2.id, edgeType: 'entity', weight: 0.9, reason: '实体共现', now });
	addOpenLoop(db1, { ownerId: 'user:master', scope: 'private', topic: '周末买猫粮', now });
	const rollups = new EpisodeRollupStore(db1, { now: () => now });
	rollups.upsert({ ownerId: 'user:master', scope: 'private', level: 'day', periodKey: '2026-12-08', text: '聊了汤圆买猫粮' });

	// Privacy test for notes
	const privNote = addNote(db1, { ownerId: 'user:master', scope: 'private', title: '私密日记', body: '只给主人看的内容', now });
	assert.equal(searchNoteCovers(db1, { ownerId: 'user:qq_123', scope: 'group', groupId: '888', query: '私密' }).length, 0);
	assert.equal(readNote(db1, { id: privNote.id, ownerId: 'user:qq_123', scope: 'group', groupId: '888' }), null);
	assert.ok(readNote(db1, { id: privNote.id, ownerId: 'user:master', scope: 'private' }));

	const snap = exportBackupSnapshot(db1, { ownerId: 'user:master', now });
	assert.ok(snap.edges.length >= 1);
	assert.ok(snap.cues.length >= 1);
	assert.ok(snap.entities.length >= 1);
	assert.equal(snap.episodeRollups.length, 1);

	const db2 = openDatabase({ filePath: ':memory:' });
	const imp = importBackupSnapshot(db2, snap, { now });
	assert.equal(imp.ok, true);
	assert.ok(imp.restored.edges >= 1);
	assert.ok(imp.restored.cues >= 1);
	assert.equal(imp.restored.episodeRollups, 1);
	assert.equal(imp.restored.openLoops, 1);

	db1.close();
	db2.close();
});

test('CAS saveConfigFile, atomic turnKey, raw-log, EpisodeRollupStore cap, Stage1 wiring, and DeepLearner DM fallback', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-core-v3-'));
	const env = { ...process.env, FISH_CORE_DATA_DIR: dir };
	const db = openDatabase({ filePath: ':memory:' });
	let now = 1_765_200_000_000;

	try {
		// 1. Config CAS revision
		const c1 = saveConfigFile({ persona: { name: '小鱼' } }, env, { expectedRevision: 0 });
		assert.equal(c1._revision, 1);
		assert.throws(
			() => saveConfigFile({ persona: { name: '冲突' } }, env, { expectedRevision: 0 }),
			(err) => err instanceof ConfigConflictError && err.actualRevision === 1
		);
		const c2 = saveConfigFile({ persona: { name: '阿鱼' } }, env, { expectedRevision: 1 });
		assert.equal(c2._revision, 2);

		// 2. Atomic monotonic turnKey
		assert.equal(nextSessionTurnKey(db, 's1'), 's1#1');
		assert.equal(nextSessionTurnKey(db, 's1'), 's1#2');

		// 3. Raw append-only JSONL log
		const wr = appendRawTurn({ dataDir: dir, ts: now, sessionId: 's1', channelId: 'dsh:s1', ownerId: 'user:master', role: 'user', content: '第一句原始存档' });
		assert.equal(wr.ok, true);
		const rawRows = readRawTurns({ dataDir: dir, dateKey: wr.dateKey });
		assert.equal(rawRows.length, 1);
		assert.equal(rawRows[0].content, '第一句原始存档');

		// 4. EpisodeRollupStore compaction respects SKELETON_CAP
		const rollups = new EpisodeRollupStore(db, { now: () => now });
		for (let i = 0; i < 30; i++) {
			const dayTs = now - (30 - i) * 86_400_000;
			const dk = new Date(dayTs + 8 * 3600_000).toISOString().slice(0, 10);
			rollups.upsert({
				ownerId: 'user:master',
				scope: 'private',
				level: 'day',
				periodKey: dk,
				text: `第${i}天发生了好多有意思的日常故事和闲聊吐槽记录`.repeat(2),
				fromTs: dayTs,
				toTs: dayTs + 3600_000
			});
		}
		const comp = rollups.compactHierarchy({ ownerId: 'user:master' });
		assert.ok(comp.mergedWeeks >= 1);
		const skel = rollups.renderSkeleton({ ownerId: 'user:master' });
		assert.ok(skel.length > 0 && skel.length <= SKELETON_CAP);

		// 5. Stage1Planner wired in DialoguePipeline + turn_traces persistence
		const cfg = structuredClone(DEFAULT_CONFIG);
		const router = new ModelRouter(() => cfg, { now: () => now });
		const stage1Planner = createStage1Planner({
			router,
			completeFn: async () => ({
				ok: true,
				text: JSON.stringify({ stance: '先稳稳陪着听', strategy: '共鸣自曝', intent: '先安慰对方别自责', avoid: '不要列清单' })
			})
		});
		const pipeline = new DialoguePipeline({
			db,
			affect: new AffectEngine(db, { now: () => now }),
			router,
			usage: new UsageTracker(db, { getConfig: () => cfg }),
			embedder: null,
			worker: { enqueueRealtime() {} },
			stage1Planner,
			rollupStore: rollups,
			getConfig: () => cfg,
			now: () => now
		});
		const turn = await pipeline.prepareTurn({
			ownerId: 'user:master',
			scope: 'private',
			channel: 'dsh',
			text: '今天在公司被老板骂得好委屈想哭了'
		});
		assert.equal(turn.pathMode, 'slow_two_stage');
		assert.equal(turn.speechPlan?.strategy, '共鸣自曝');
		assert.ok(turn.prefixHash.length === 16);
		pipeline.finishTurn({ turnId: turn.turnId, recalledIds: [], replyText: '抱抱 先倒杯热水歇会儿 慢慢跟我说说咋回事' });
		const trace = db.prepare('SELECT * FROM turn_traces WHERE turn_id = ?').get(turn.turnId);
		assert.ok(trace);
		assert.equal(trace.strategy, '共鸣自曝');
		assert.equal(trace.path_mode, 'slow_two_stage');

		// 6. SlangStore stores scope_kind + example_reply; DeepLearner collects DM/desktop corpus when QQ disabled
		const slangStore = new SlangStore(db, { now: () => now });
		const sl = slangStore.learn({ scope: 'private:user:master', term: '草率了', meaning: '一时冲动搞砸了', exampleReply: '这波确实草率了哥们' });
		assert.equal(sl.scopeKind, 'dm');
		for (let i = 0; i < 6; i++) {
			recordEvent(db, {
				sessionId: 'dsh:main',
				channelId: 'dsh:main',
				ownerId: 'user:master',
				role: i % 2 === 0 ? 'user' : 'assistant',
				content: i % 2 === 0 ? `桌面日常对话测试第${i}句，聊今天晚饭吃麻辣烫还是炒粉` : `我感觉炒粉配冰红茶更香一点呀`,
				now: now - (6 - i) * 60_000
			});
		}
		const dl = new DeepLearner({
			db,
			slangStore,
			fishShield: new FishShield({ db, getConfig: () => cfg, saveConfig: () => {} }),
			pipeline,
			router,
			getConfig: () => cfg,
			now: () => now
		});
		const corpus = dl.collectCorpus({ period: 'daily', nowTs: now });
		assert.ok(corpus.corpusLines.some((l) => l.groupId === 'dm:private' || l.sourceKind === 'dm' || String(l.text || '').includes('桌面日常对话测试')));
		assert.ok(corpus.ownReplies.length >= 1);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
