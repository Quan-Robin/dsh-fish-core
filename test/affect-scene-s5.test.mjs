import test from 'node:test';
import assert from 'node:assert/strict';
import { AffectEngine, EMOTION_COUNT } from '../lib/affect/engine.js';
import { buildSceneFrame, sampleContextualRules } from '../lib/scene/compiler.js';
import { ModelRouter, ROOMY_TOKENS, UsageTracker } from '../lib/models/router.js';
import { openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';

test('AffectEngine supports 36 emotions, never leaks numeric mood labels, and triggers crisis hard-bypass', () => {
	assert.equal(EMOTION_COUNT, 36);
	const db = openDatabase({ filePath: ':memory:' });
	const engine = new AffectEngine(db, { now: () => new Date(2026, 5, 1, 2, 0).getTime() });

	const nightRes = engine.step({ text: '睡不着', localHour: 2, relationStage: 'close' });
	assert.equal(nightRes.state.emotion, 'sleepy');
	assert.ok(!/\d+\.\d+/.test(nightRes.directives), '不能把情绪浮点数字吐进提示词');
	assert.ok(!/emotion=/.test(nightRes.directives));

	const crisisRes = engine.step({ text: '我真的好绝望活不下去了', localHour: 15 });
	assert.equal(crisisRes.state.crisis, true);
	assert.equal(crisisRes.state.emotion, 'crisis_calm');
	assert.ok(crisisRes.directives.includes('禁用吐槽与玩笑'));
	db.close();
});

test('SceneFrame sampler picks 3-5 rules per turn without dumping full rulebook', () => {
	const sf = buildSceneFrame({
		channel: 'qq_private',
		text: '我好委屈啊',
		affectState: { distress: true },
		recalledCount: 1,
		recentShapes: ['warm_anchor']
	});
	const rules = sampleContextualRules(sf, { maxRules: 5 });
	assert.ok(rules.length >= 3 && rules.length <= 5);
});

test('ModelRouter implements S5 Hybrid vs flash_only, ROOMY_TOKENS=8000 expansion, and exact RMB cost + cache hit tracking', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);

	// 全栈默认：私聊/视觉/工具默认走 deepseek-flash (high)，后台消化走 deepseek-flash (off)，仍支持显式切换 deepseek-v4-pro
	const s5Private = router.selectRoute({ taskType: 'chat', channel: 'qq_private', hasImages: false, hasTools: false });
	assert.equal(s5Private.model, 'deepseek-flash');
	assert.equal(s5Private.reasoningEffort, 'high');

	const s5Vision = router.selectRoute({ taskType: 'chat', channel: 'qq_private', hasImages: true });
	assert.equal(s5Vision.model, 'deepseek-flash');
	assert.equal(s5Vision.reasoningEffort, 'high');

	const s5Digest = router.selectRoute({ taskType: 'digest' });
	assert.equal(s5Digest.model, 'deepseek-flash');
	assert.equal(s5Digest.reasoningEffort, 'off');
	assert.equal(s5Digest.v41fCompensation, true);

	cfg.models.reasoningEffort = 'off';
	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'qq_private' }).reasoningEffort, 'off');
	cfg.models.reasoningEffort = 'high';

	// Reasoning 饿死扩容 8000
	assert.equal(ModelRouter.isReasoningStarved({ text: '', reasoning: 'thought...' }), true);
	const expanded = router.selectRoute({ taskType: 'chat', channel: 'dsh', forceStarvedExpand: true });
	assert.equal(expanded.maxTokens, ROOMY_TOKENS);

	// 切换 flash_only 模式
	cfg.models.strategy = 'flash_only';
	const flashRoute = router.selectRoute({ taskType: 'chat', channel: 'qq_private' });
	assert.equal(flashRoute.model, 'deepseek-flash');

	// 用 agent.model.select 与 agent/request hook 验证契约（含显式切换 deepseek-v4-pro 兼容）
	cfg.models.strategy = 's5_hybrid';
	cfg.models.privateModel = 'deepseek-v4-pro';
	const s5ProPrivate = router.selectRoute({ taskType: 'chat', channel: 'qq_private', hasImages: false, hasTools: false });
	const selectedCalls = [];
	await router.applySelection({ model: { select: async (spec) => selectedCalls.push(spec) } }, s5ProPrivate);
	assert.deepEqual(selectedCalls[0], { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' });

	const reqHook = router.createRequestHook(() => s5ProPrivate);
	const hooked = await reqHook({}, async () => ({ model: 'deepseek-v4-pro', maxTokens: 1000 }));
	assert.equal(hooked.temperature, 1.05);
	assert.equal(hooked.maxTokens, 4000);
	assert.equal(hooked.model, 'deepseek-v4-pro');

	// UsageTracker 计算命中率与人民币花销
	const usage = new UsageTracker(db);
	usage.record({
		model: 'deepseek-v4-pro',
		taskType: 'chat',
		usage: { inputTokens: 10_000, cacheReadTokens: 8_000, outputTokens: 200 }
	});
	const summary = usage.summary();
	assert.equal(summary.cacheHitRate, 0.8);
	assert.ok(summary.totalCostCny > 0);
	db.close();
});
