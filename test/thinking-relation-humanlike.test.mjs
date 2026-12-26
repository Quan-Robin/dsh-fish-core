import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, getKv, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { stripModelTags } from '../lib/expression/slop-gate.js';
import { AffectEngine, evolvePersonRelation } from '../lib/affect/engine.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { compileDynamicContext } from '../lib/scene/compiler.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { FishShield } from '../lib/channels/fish-shield.js';

test('ModelRouter.applySelection forces reasoningEffort when cur omits it, caches per agent, and supports useProInGroup', async () => {
	const cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);

	let cur = { provider: 'deepseek-account', model: 'deepseek-flash' }; // reasoningEffort missing/off
	const selectCalls = [];
	const agent = {
		model: {
			current: () => cur,
			select: async (spec) => {
				selectCalls.push(spec);
				// Simulate hosts whose current() strips reasoningEffort even after select()
				cur = { provider: spec.provider, model: spec.model };
			}
		}
	};

	const highRoute = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' };
	await router.applySelection(agent, highRoute);
	assert.equal(selectCalls.length, 1, 'should invoke select() when cur.reasoningEffort is undefined');
	assert.equal(selectCalls[0].reasoningEffort, 'high');

	// Second call on same agent with same high spec uses WeakMap cache and skips redundant select
	await router.applySelection(agent, highRoute);
	assert.equal(selectCalls.length, 1);

	// Switching to low then back to high must re-invoke select()
	await router.applySelection(agent, { ...highRoute, reasoningEffort: 'low' });
	assert.equal(selectCalls.length, 2);
	assert.equal(selectCalls[1].reasoningEffort, 'low');

	await router.applySelection(agent, highRoute);
	assert.equal(selectCalls.length, 3);
	assert.equal(selectCalls[2].reasoningEffort, 'high');

	// useProInGroup toggle
	const defaultGroup = router.selectRoute({ taskType: 'chat', channel: 'qq_group' });
	assert.equal(defaultGroup.model, 'deepseek-flash');
	cfg.models.useProInGroup = true;
	cfg.models.privateModel = 'deepseek-v4-pro';
	const proGroup = router.selectRoute({ taskType: 'chat', channel: 'qq_group' });
	assert.equal(proGroup.model, 'deepseek-v4-pro');
	assert.equal(proGroup.reasoningEffort, 'high');
});

test('stripModelTags strips single-newline and comma-prefixed draft preamble leaks without harming normal multiline replies', () => {
	const singleNewlineLeak = stripModelTags('哦 要我回这条\n试试瞪回去');
	assert.equal(singleNewlineLeak.text, '试试瞪回去');
	assert.equal(singleNewlineLeak.changed, true);

	const doubleNewlineLeak = stripModelTags('哦，要我回这条\n\n试试瞪回去');
	assert.equal(doubleNewlineLeak.text, '试试瞪回去');
	assert.equal(doubleNewlineLeak.changed, true);

	const normalTwoLines = stripModelTags('刚才没看到消息\n这会刚忙完');
	assert.equal(normalTwoLines.text, '刚才没看到消息\n这会刚忙完');
	assert.equal(normalTwoLines.changed, false);
});

test('AffectEngine isolates per-person mood and evolves relation_ledger + person across private and group chat', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let nowTs = new Date('2026-06-05T15:00:00').getTime();
	const cfg = structuredClone(DEFAULT_CONFIG);
	const affect = new AffectEngine(db, { now: () => nowTs });

	try {
		ensureMasterPerson(db, nowTs, { masterName: '主人', masterQqUin: '100001' });
		const personA = resolveOrCreateQqPerson(db, { qqUin: '200001', nickname: '小北', masterQqUin: '100001', now: nowTs });
		const personB = resolveOrCreateQqPerson(db, { qqUin: '200002', nickname: '阿林', masterQqUin: '100001', now: nowTs });
		const ownerA = `user:${personA.canonical_id}`;
		const ownerB = `user:${personB.canonical_id}`;

		// Stranger A gets upset/hostile in group -> does NOT leak into B's private mood or affection
		const evoHostile = evolvePersonRelation(db, {
			ownerId: ownerA,
			channel: 'qq_group',
			scope: 'group',
			text: '滚啊别烦我',
			now: nowTs
		});
		assert.ok(evoHostile.tension > 0);
		assert.ok(evoHostile.affinity < 0.35);

		const stepA = affect.step({
			text: '滚啊别烦我',
			ownerId: ownerA,
			relationStage: evoHostile.relationStage,
			affinity: evoHostile.affinity,
			tension: evoHostile.tension,
			isGroup: true
		});
		const stepB = affect.step({
			text: '今天工作好多，有点累但还好',
			ownerId: ownerB,
			relationStage: 'stranger',
			affinity: 0.15,
			tension: 0,
			isGroup: false
		});
		assert.notEqual(stepA.state.emotion, stepB.state.emotion);
		assert.ok(stepB.directives.includes('不算熟'), `stranger should keep peer distance: ${stepB.directives}`);
		assert.ok(!stepB.directives.includes('轻摩擦'), 'stranger must not receive close-friend friction directive');

		// Repeated private + group positive chats raise B's intimacy & log relation_events (spans >= 2 days for friend anti-speedrun gate)
		let t = nowTs;
		for (let i = 0; i < 12; i++) {
			t += i === 6 ? 86_400_000 : 120_000;
			nowTs = t;
			evolvePersonRelation(db, {
				ownerId: ownerB,
				channel: i % 3 === 0 ? 'qq_group' : 'qq_private',
				scope: i % 3 === 0 ? 'group' : 'private',
				text: '谢谢你陪我聊天，今天真的开心哈哈',
				now: t
			});
		}
		const ledB = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(ownerB);
		const rowB = db.prepare('SELECT relation_stage, intimacy_score FROM person WHERE canonical_id = ?').get(personB.canonical_id);
		assert.ok(ledB.affinity > 0.5, `expected affinity growth across private+group, got ${ledB.affinity}`);
		assert.equal(ledB.stage, rowB.relation_stage);
		assert.equal(ledB.stage, 'friend');
		const eventsB = db.prepare('SELECT reason FROM relation_events WHERE owner_id = ?').all(ownerB);
		assert.ok(eventsB.some((e) => e.reason.startsWith('私聊·')));
		assert.ok(eventsB.some((e) => e.reason.startsWith('群聊·')));

		// Cooldown prevents rapid spam bursts within 10s from inflating intimacy
		const beforeSpam = ledB.affinity;
		evolvePersonRelation(db, {
			ownerId: ownerB,
			channel: 'qq_private',
			scope: 'private',
			text: '好喜欢你呀夸夸',
			now: t + 5_000
		});
		const afterSpam = db.prepare('SELECT affinity FROM relation_ledger WHERE owner_id = ?').get(ownerB).affinity;
		assert.equal(afterSpam, beforeSpam);

		// Ownership (isMaster) is decoupled from forced affinity floor:
		// repeated hostile messages lower affinity and raise tension honestly,
		// while an established 'close' stage does not collapse abruptly into 'stranger'.
		for (let i = 0; i < 4; i++) {
			t += 120_000;
			evolvePersonRelation(db, {
				ownerId: 'user:master',
				channel: 'dsh',
				scope: 'private',
				text: '烦死了闭嘴',
				now: t
			});
		}
		const masterLed = db.prepare("SELECT * FROM relation_ledger WHERE owner_id = 'user:master'").get();
		assert.equal(masterLed.stage, 'close');
		assert.ok(masterLed.affinity < 0.85);
		assert.ok(masterLed.tension > 0);

		// Pipeline uses evolved relationStage across both private & group turns
		const pipeline = new DialoguePipeline({
			db,
			affect,
			router: new ModelRouter(() => cfg),
			usage: new UsageTracker(db),
			embedder: { isEnabled: () => false },
			worker: { enqueueRealtime() {} },
			getConfig: () => cfg,
			now: () => t + 120_000
		});
		const turnGroupB = await pipeline.prepareTurn({
			ownerId: ownerB,
			speakerName: '阿林',
			scope: 'group',
			groupId: '88001',
			channel: 'qq_group',
			text: '中午吃啥'
		});
		assert.equal(turnGroupB.relation.relationStage, 'friend');
	} finally {
		db.close();
	}
});

test('De-AI defaults: softenPunctuation disabled by default, distill self-echo excluded, and GroupLearner harvests clean human samples', async () => {
	assert.equal(DEFAULT_CONFIG.expression.softenPunctuation, false);

	const db = openDatabase({ filePath: ':memory:' });
	const nowTs = new Date('2026-06-05T16:00:00').getTime();
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '100001';

	try {
		const consolidator = new SleepTimeConsolidator(db, { now: () => nowTs });
		consolidator.savePraisedExemplar({
			sceneTag: 'casual_chat',
			userCue: '吃了吗',
			replyText: '刚啃完煎饼果子呢【来自distill自回声】',
			score: 2.0,
			source: 'distill'
		});
		consolidator.savePraisedExemplar({
			sceneTag: 'casual_chat',
			userCue: '加班好累',
			replyText: '先歇一口气别盯屏幕啦【来自praise人工点赞】',
			score: 1.5,
			source: 'praise'
		});

		const shield = new FishShield({ db, getConfig: () => cfg, now: () => nowTs });
		const slang = new SlangStore(db, { now: () => nowTs });
		const learner = new GroupLearner({
			db,
			slangStore: slang,
			fishShield: shield,
			getConfig: () => cfg,
			now: () => nowTs,
			completeFn: async () => ({
				ok: true,
				text: JSON.stringify({
					fish_ratio: 0.1,
					style: '口语短句接梗，很少打标点',
					terms: [],
					expressions: [],
					memories: []
				})
			})
		});

		learner.observe({ chatType: 'group', groupId: '9911', userId: '30001', nickname: '小赵', text: '笑死这把直接起飞了吧', at: nowTs + 1 });
		learner.observe({ chatType: 'group', groupId: '9911', userId: '30002', nickname: '老周', text: '刚点外卖还没送到饿死我了', at: nowTs + 2 });
		learner.observe({ chatType: 'group', groupId: '9911', userId: '30003', nickname: '卡卡', text: '今天风好大出门差点吹傻', at: nowTs + 3 });
		// Lines mentioning speaker name, URLs, or fish-slop must be filtered out from human samples
		learner.observe({ chatType: 'group', groupId: '9911', userId: '30001', nickname: '小赵', text: '老周你快看 https://example.com', at: nowTs + 4 });
		learner.observe({ chatType: 'group', groupId: '9911', userId: '30004', nickname: '某机器人', text: '这锅我认了，咱们走着瞧', at: nowTs + 5 });

		await learner.distillScope('group:9911', { clearAfter: true });
		const savedSamples = getKv(db, 'learning.samples.group:9911', []);
		assert.ok(Array.isArray(savedSamples) && savedSamples.length >= 2);
		assert.ok(savedSamples.some((s) => s.text.includes('起飞了吧')));
		assert.ok(!savedSamples.some((s) => s.text.includes('https://')));
		assert.ok(!savedSamples.some((s) => s.text.includes('我认了')));

		const pipeline = new DialoguePipeline({
			db,
			affect: new AffectEngine(db, { now: () => nowTs }),
			router: new ModelRouter(() => cfg, { now: () => nowTs }),
			usage: new UsageTracker(db),
			embedder: { isEnabled: () => false },
			worker: { enqueueRealtime() {} },
			getConfig: () => cfg,
			now: () => nowTs
		});

		const groupTurn = await pipeline.prepareTurn({
			ownerId: 'user:qq_30001',
			speakerName: '小赵',
			scope: 'group',
			groupId: '9911',
			channel: 'qq_group',
			text: '晚上打游戏不'
		});
		assert.ok(groupTurn.dynamicContext.includes('[本群真人说话语感参考'));
		assert.ok(!groupTurn.dynamicContext.includes('[本轮篇幅形状]'), 'group casual chat should omit rigid shape template');
		assert.ok(!groupTurn.dynamicContext.includes('【来自distill自回声】'), 'must never inject un-praised distill self-echoes');

		const privateTurn = await pipeline.prepareTurn({
			ownerId: 'user:master',
			speakerName: '主人',
			scope: 'private',
			channel: 'qq_private',
			text: '今晚加班好累'
		});
		assert.ok(privateTurn.dynamicContext.includes('【来自praise人工点赞】'));
		assert.ok(!privateTurn.dynamicContext.includes('【来自distill自回声】'));

		// Direct unit check on compileDynamicContext group slimming
		const slimGroup = compileDynamicContext({
			speakerName: '群友',
			channelLabel: 'QQ群(9911)',
			relationStage: 'acquaintance',
			sceneFrame: { scene: 'casual_chat', shape: 'two_beat_casual', shapeInstruction: '拆成 2 个短句/气泡' },
			affectDirectives: '语气平稳松弛，句子中短，不用刻意找话题',
			groupSamples: ['这把稳了', '晚点吃点好的'],
			isGroup: true
		});
		assert.ok(!slimGroup.includes('[本轮篇幅形状]'));
		assert.ok(!slimGroup.includes('[说话手感与节奏]'));
		assert.ok(slimGroup.includes('这把稳了'));
	} finally {
		db.close();
	}
});
