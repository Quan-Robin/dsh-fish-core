import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { runSlopGate, scoreSlop, stripDominantPrefix } from '../lib/expression/slop-gate.js';
import { buildSceneFrame, sampleContextualRules } from '../lib/scene/compiler.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { FishShield, isCleanLearningLine, scoreHumanlikeness } from '../lib/channels/fish-shield.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { addMemory } from '../lib/memory/store.js';

test('S11/S12/S13 structural fish-slop blocks synonym evasion without false positives on casual speech', () => {
	const slopSamples = [
		'这个我认',
		'行，这锅我认了',
		'这句我领了',
		'好，这账我记下了',
		'算你赢，这刀我吃下了',
		'这句比刚才狠多了',
		'咱们走着瞧'
	];
	for (const s of slopSamples) {
		const res = scoreSlop(s, { scene: 'casual_chat', userLength: 10 });
		assert.equal(res.pass, false, `expected slop blocked: ${s}`);
	}

	const cleanSamples = [
		'行 那你先把热水烧上 我等会儿再敲你',
		'笑死 你这借口我上周就听过一遍了',
		'疼得厉害就别硬扛着 挂个号去看看呀',
		'刚到家换完鞋 今天外面风贼大',
		'好，明天早上八点准时出发',
		'收到 晚上一起吃顿好的'
	];
	for (const s of cleanSamples) {
		const res = scoreSlop(s, { scene: 'casual_chat', userLength: 12 });
		assert.equal(res.pass, true, `expected casual clean pass: ${s} (hits=${JSON.stringify(res.hits)})`);
	}
});

test('runSlopGate passes antiEvasionHint and stripDominantPrefix cleans stubborn cliché lead-ins', async () => {
	let seenHint = '';
	let calls = 0;
	const gated = await runSlopGate({
		text: '这锅我认了，确实是我记差了',
		scene: 'casual_chat',
		userLength: 10,
		soften: false,
		regenerateFn: async ({ antiEvasionHint }) => {
			calls += 1;
			seenHint = antiEvasionHint;
			// Simulate stubborn LLM swapping "认了" to synonym "领了"
			return '行，这句我领了，晚上吃麻辣烫吧';
		}
	});
	assert.equal(calls, 1);
	assert.match(seenHint, /我领了/);
	assert.equal(gated.text, '晚上吃麻辣烫吧');
	assert.equal(gated.passed, true);

	assert.deepEqual(stripDominantPrefix('算你赢，这刀我吃下了，明天请你喝奶茶'), {
		text: '明天请你喝奶茶',
		changed: true
	});
});

test('DialoguePipeline tracks self-cliches, gates irrelevant expressions/rules, harvests clean exemplars, and SleepTimeConsolidator prunes/decays', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	let fakeNow = new Date('2026-06-04T12:00:00').getTime();

	const pipeline = new DialoguePipeline({
		db,
		affect: new AffectEngine(db, { now: () => fakeNow }),
		router: new ModelRouter(() => cfg, { now: () => fakeNow }),
		usage: new UsageTracker(db, () => fakeNow),
		embedder: { isEnabled: () => false },
		worker: { enqueueRealtime() {} },
		getConfig: () => cfg,
		now: () => fakeNow
	});
	const consolidator = new SleepTimeConsolidator(db, { now: () => fakeNow });

	try {
		// 1. sampleContextualRules omits conflict_repair on normal casual chat
		const casualFrame = buildSceneFrame({ channel: 'qq_private', text: '中午吃啥呢' });
		const casualRules = sampleContextualRules(casualFrame, { maxRules: 5 });
		assert.equal(casualRules.some((r) => r.scene === 'conflict_repair'), false);

		// 2. Irrelevant count=1 expression is skipped; matching/high-count expression is kept
		db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES ('learning.expr.group:700', ?, ?)").run(
			JSON.stringify([
				{ id: 'e1', situation: '收到带壳JSON报错原文时', style: '少拆一层壳', count: 1 },
				{ id: 'e2', situation: '下午点奶茶不知道喝啥', style: '直接盲点杨枝甘露呗', count: 1 }
			]),
			fakeNow
		);
		const prepTurn = await pipeline.prepareTurn({
			ownerId: 'user:qq_1',
			scope: 'group',
			groupId: '700',
			channel: 'qq_group',
			text: '下午点奶茶不知道喝啥好纠结'
		});
		assert.ok(prepTurn.dynamicContext.includes('直接盲点杨枝甘露呗'));
		assert.ok(!prepTurn.dynamicContext.includes('少拆一层壳'));

		// 3. Repeated cliché + rewrite persistence into kv triggers antiLoopNudge across turns & reloads
		pipeline.noteRewriteOrLoop('group:700', '', { hits: [{ code: 'S11' }], originalText: '这锅我认了' });
		pipeline.noteRewriteOrLoop('group:700', '', { hits: [{ code: 'S11' }], originalText: '这账我记下了' });
		const prepAfterCliche = await pipeline.prepareTurn({
			ownerId: 'user:qq_1', scope: 'group', groupId: '700', channel: 'qq_group', text: '晚上吃面吗'
		});
		assert.match(prepAfterCliche.dynamicContext, /我认了|我记下了|我领了/);

		// 4. Clean high-humanlike reply auto-harvests into style_exemplars + repeated opening stem triggers nudge
		const cleanPraise = pipeline.noteSentReply('group:700', '哈哈哈哈真的假的，这么离谱？？', {
			userText: '刚把碗摔了', scene: 'casual_chat', consolidator
		});
		assert.equal(cleanPraise.exemplarSaved, true);
		pipeline.noteSentReply('group:700', '笑死我今天也一样，刚出门就下雨', { consolidator });
		pipeline.noteSentReply('group:700', '笑死我刚才差点看错群号了', { consolidator });
		const thirdStem = pipeline.noteSentReply('group:700', '笑死我刚买完伞太阳就出来了呗', { consolidator });
		assert.equal(thirdStem.sameStemCount, 2);

		// 5. SleepTimeConsolidator prunes slop-contaminated exemplars and decays stale group events
		consolidator.savePraisedExemplar({ sceneTag: 'casual_chat', userCue: 'test', replyText: '这句我领了，咱们走着瞧' });
		const oldGroupId = addMemory(db, {
			ownerId: 'group:700', scope: 'group', groupId: '700', kind: 'event',
			content: '半个月前大家在群里聊夜宵吃炒粉', now: fakeNow - 20 * 86_400_000
		}).id;
		const cons = consolidator.consolidate({ ownerId: 'user:master', includeGroups: true });
		assert.ok(cons.prunedSlopExemplars >= 1);
		assert.ok(cons.groupDecayedCount >= 1);
		const oldRow = db.prepare('SELECT confidence FROM memory_atoms WHERE id = ?').get(oldGroupId);
		assert.ok(oldRow.confidence < 0.85 && oldRow.confidence >= 0.15);
	} finally {
		db.close();
	}
});

test('FishShield _getGroupSlangTerms uses use_count column and GroupLearner rejects slop/meta/person-name entries', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	const nowTs = Date.now();

	const shield = new FishShield({ db, getConfig: () => cfg, now: () => nowTs });
	const slang = new SlangStore(db, { now: () => nowTs });

	try {
		assert.equal(isCleanLearningLine('这锅我认了').clean, false);
		assert.equal(isCleanLearningLine('这鱼是装了触发词吧').clean, false);
		assert.equal(isCleanLearningLine('笑死这波属实水灵灵过关').clean, true);

		slang.learn({ scope: 'group:701', term: '水灵灵', meaning: '自然发生' });
		slang.learn({ scope: 'group:701', term: '水灵灵', meaning: '自然发生' });
		const hlWithSlang = scoreHumanlikeness('今天也水灵灵过了呀', {
			adaptiveRules: shield.adaptiveRules,
			groupId: '701',
			slangTerms: shield._getGroupSlangTerms('701')
		});
		assert.ok(hlWithSlang.positiveReasons.some((r) => r.includes('接住群梗')));

		const learner = new GroupLearner({
			db,
			slangStore: slang,
			fishShield: shield,
			getConfig: () => cfg,
			now: () => nowTs,
			completeFn: async () => ({
				ok: true,
				text: JSON.stringify({
					style: '围绕JSON花括号报错互损',
					terms: [
						{ term: '看看我的鲸仔', meaning: '含人名不应收入' },
						{ term: '真离谱', meaning: '日常吐槽用语' }
					],
					expressions: [
						{ situation: '被夸了', style: '嘴硬+打赌：这句我领了，稳得很', source: 1 },
						{ situation: '听说加薪', style: '那今天晚饭必须加鸡腿', source: 1 }
					],
					memories: []
				})
			})
		});
		db.prepare("INSERT OR REPLACE INTO kv (key, value, updated_at) VALUES ('learning.style.group:701', '群聊节奏轻快爱接梗', ?)").run(nowTs);
		learner.observe({ chatType: 'group', groupId: '701', userId: '30001', nickname: '鲸仔', text: '听说这月奖金发了真离谱啊' });
		await learner.distillScope('group:701', { clearAfter: true });

		const savedTerms = slang.listScoped({ scope: 'group:701', limit: 20 }).map((s) => s.term);
		assert.ok(savedTerms.includes('真离谱'));
		assert.equal(savedTerms.some((t) => t.includes('鲸仔')), false);
		assert.equal(learner.getScopeStyleData('701').style, '');
		assert.equal(String(db.prepare("SELECT value FROM kv WHERE key = 'learning.style.group:701'").get().value), '群聊节奏轻快爱接梗');
		const savedExprs = learner.getScopeStyleData('group:701').expressions;
		assert.equal(savedExprs.some((e) => e.style.includes('我领了')), false);
		assert.ok(savedExprs.some((e) => e.style.includes('加鸡腿')));
	} finally {
		db.close();
	}
});

test('Group event Write-Gate blocks 6-hour same-topic near-duplicates while allowing distinct topics and private facts', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const t0 = new Date('2026-06-04T20:00:00').getTime();

	try {
		const a1 = addMemory(db, {
			ownerId: 'group:735',
			scope: 'group',
			groupId: '735',
			kind: 'event',
			content: '群友围绕洗碗次数与夸人次数展开汇率式讨价还价，延伸出空碗和赖账玩笑',
			now: t0
		});
		assert.equal(a1.stored, true);

		const a2 = addMemory(db, {
			ownerId: 'group:735',
			scope: 'group',
			groupId: '735',
			kind: 'event',
			content: '群友在群里围绕夸人次数折算洗碗次数的汇率讨价还价并调侃赖账',
			now: t0 + 30 * 60_000
		});
		assert.equal(a2.stored, false);
		assert.equal(a2.reason, 'duplicate_recent_group_event');

		const a3 = addMemory(db, {
			ownerId: 'group:735',
			scope: 'group',
			groupId: '735',
			kind: 'event',
			content: '群友周末打算一起去市中心新开的烤肉店聚餐吃牛肋条',
			now: t0 + 40 * 60_000
		});
		assert.equal(a3.stored, true);
	} finally {
		db.close();
	}
});
