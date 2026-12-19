import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, setKv, getKv } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import { DEFAULT_CONFIG, deepMerge } from '../lib/host/config.js';
import { ModelRouter, ROOMY_TOKENS } from '../lib/models/router.js';
import { createHostLlmCaller } from '../lib/models/llm-caller.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { SlangStore } from '../lib/dialogue/life-loop.js';
import {
	DEEP_EXPR_KV_KEY,
	DEEP_SAMPLES_KV_KEY,
	DEEP_STYLE_KV_KEY,
	DeepLearner,
	isoWeekKeyOf
} from '../lib/dialogue/deep-learner.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { createRoutesHandler } from '../lib/routes.js';

function createMockReq(method, url, bodyObj = null) {
	const chunks = bodyObj ? [Buffer.from(JSON.stringify(bodyObj), 'utf8')] : [];
	return {
		method,
		url,
		on(ev, cb) {
			if (ev === 'data') {
				for (const c of chunks) cb(c);
			} else if (ev === 'end') {
				cb();
			}
			return this;
		}
	};
}

function createMockRes() {
	return {
		statusCode: 200,
		headers: {},
		body: '',
		writeHead(code, headers) {
			this.statusCode = code;
			this.headers = headers || {};
		},
		end(chunk) {
			this.body = String(chunk || '');
		},
		json() {
			return JSON.parse(this.body || '{}');
		}
	};
}

test('分层模型路由：默认全栈 flash 1214，仍兼容显式切 v4p 与熔断回退', () => {
	let cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);

	// 1. 默认全栈走 deepseek-flash（高思考深度）
	const privDsh = router.selectRoute({ taskType: 'chat', channel: 'dsh' });
	const privQq = router.selectRoute({ taskType: 'chat', channel: 'qq_private' });
	assert.equal(privDsh.model, 'deepseek-flash');
	assert.equal(privQq.model, 'deepseek-flash');
	assert.equal(privQq.reasoningEffort, 'high');

	// 2. 群聊默认用 deepseek-flash
	const grpChat = router.selectRoute({ taskType: 'chat', channel: 'qq_group' });
	assert.equal(grpChat.model, 'deepseek-flash');

	// 3. L1 日常总结 / 记忆消化 / 改写走 deepseek-flash (off)
	for (const taskType of ['digest', 'compact', 'sleep_compute', 'interject_decide', 'slop_rewrite']) {
		const r = router.selectRoute({ taskType });
		assert.equal(r.model, 'deepseek-flash');
		assert.equal(r.reasoningEffort, 'off');
	}

	// 4. L2 深度学习默认也走 deepseek-flash (high, roomyMaxTokens)
	const defaultDeepRoute = router.selectRoute({ taskType: 'deep_learn', channel: 'dsh' });
	assert.equal(defaultDeepRoute.model, 'deepseek-flash');
	assert.equal(defaultDeepRoute.reasoningEffort, 'high');
	assert.equal(defaultDeepRoute.temperature, 0.35);
	assert.equal(defaultDeepRoute.maxTokens, ROOMY_TOKENS);

	// 5. 显式开启 usePro 时深度学习切 V4 Pro；熔断冷却时回退 flash
	cfg.learning.deepLearning.usePro = true;
	const deepRoute = router.selectRoute({ taskType: 'deep_learn', channel: 'dsh' });
	assert.equal(deepRoute.model, 'deepseek-v4-pro');
	router.markFailure('deepseek-v4-pro', 60_000);
	const cooled = router.selectRoute({ taskType: 'deep_learn' });
	assert.equal(cooled.model, 'deepseek-flash');

	// 6. 显式关闭 usePro 时深度学习使用 flash
	const router2 = new ModelRouter(() => deepMerge(DEFAULT_CONFIG, { learning: { deepLearning: { usePro: false } } }));
	assert.equal(router2.selectRoute({ taskType: 'deep_learn' }).model, 'deepseek-flash');
});

test('createHostLlmCaller 保留 digest=off 且为 deep_learn 透传 flash 与 high 思考深度（兼容显式 v4p）', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);
	const capturedReqs = [];

	const fakeCtx = {
		get(name) {
			if (name !== 'llm') return null;
			return {
				listProviders: () => [{ id: 'deepseek' }],
				async *stream(req) {
					capturedReqs.push({
						provider: req.provider,
						model: req.model,
						reasoningEffort: req.reasoningEffort,
						maxTokens: req.maxTokens
					});
					yield { type: 'text-delta', text: '{"styleGuide":"短中长混着聊"}' };
					yield { type: 'finish', reason: 'stop' };
				}
			};
		}
	};

	const completeFn = createHostLlmCaller({ ctx: fakeCtx, router, db });
	await completeFn({ route: router.selectRoute({ taskType: 'digest' }), prompt: 'digest', taskType: 'digest' });
	await completeFn({ route: router.selectRoute({ taskType: 'deep_learn' }), prompt: 'deep', taskType: 'deep_learn', maxTokens: 8000 });

	assert.equal(capturedReqs.length, 2);
	assert.equal(capturedReqs[0].model, 'deepseek-flash');
	assert.equal(capturedReqs[0].reasoningEffort, 'off');
	assert.equal(capturedReqs[1].model, 'deepseek-flash');
	assert.equal(capturedReqs[1].reasoningEffort, 'high');
	assert.equal(capturedReqs[1].maxTokens, 8000);
	db.close();
});

test('DeepLearner 日/周深度复盘：过滤屏蔽鱼与脏句、提取多长度语感与神人吐槽、自检纠偏与幂等周记', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const nowTs = new Date('2026-12-06T22:30:00+08:00').getTime(); // 周日晚上 22:30 谷价
	let cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg, { now: () => nowTs });
	const affect = new AffectEngine(db, { now: () => nowTs });
	const pipeline = new DialoguePipeline({ db, affect, router, getConfig: () => cfg, now: () => nowTs });
	const fishShield = new FishShield({ db, getConfig: () => cfg, now: () => nowTs });
	const slangStore = new SlangStore(db, { now: () => nowTs });

	// 屏蔽一位机器人号
	fishShield.shieldManual('880001', { groupId: '910001', nickname: '复读鱼', reason: '测试屏蔽' });

	// 白天 v41f 先沉淀了一条带坏关键词的旧表达，验证 pruneExpressions 能清除它
	setKv(db, 'learning.expr.group:910001', [
		{ id: 'old1', situation: '被夸奖', style: '回复我认了算你赢记账本里记上', count: 2 },
		{ id: 'old2', situation: '闲聊吃饭', style: '直接聊点啥好吃的', count: 3 }
	], nowTs - 3600_000);

	// 插入干净的多长度群友消息 + 屏蔽用户消息 + 脏八股消息 + 自己回复
	const insertEv = db.prepare(`
		INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const humanLines = [
		'笑死我了',
		'刚点了个炸鸡外卖等半小时结果骑手走错楼栋了',
		'不是我说，这游戏策划昨天半夜发的那个补偿公告简直像拿脚写的，先画个大饼然后再悄悄把掉率改低一点，群里老哥都直接看麻了',
		'等等刚才窗外一只麻雀差点撞我玻璃上把我吓一跳哈哈哈',
		'我先把锅烧干再说，待会再跟你扯那个离谱设定',
		'其实周末我宁可躺沙发上啃瓜子看老番，比大热天出门排队挤景点舒服一万倍'
	];
	humanLines.forEach((line, idx) => {
		insertEv.run(`ev_u_${idx}`, 'sess_g', 'group:910001', `user:qq:77000${idx}`, 'user', line, `m${idx}`, nowTs - (idx + 1) * 60_000);
	});
	// 应被防污染过滤的条目
	insertEv.run('ev_bot', 'sess_g', 'group:910001', 'user:qq:880001', 'user', '我是被屏蔽账号发的话绝对不该进来', 'mb', nowTs - 120_000);
	insertEv.run('ev_slop', 'sess_g', 'group:910001', 'user:qq:770099', 'user', '作为AI语言模型我建议您可以尝试休息一下', 'ms', nowTs - 130_000);
	// 己方近期回复（用于红蓝自检）
	insertEv.run('ev_a_1', 'sess_g', 'group:910001', 'assistant', 'assistant', '真的假的哈哈', 'ma1', nowTs - 90_000);
	insertEv.run('ev_a_2', 'sess_g', 'group:910001', 'assistant', 'assistant', '我也觉得是这样', 'ma2', nowTs - 50_000);

	let capturedPrompt = '';
	let capturedRoute = null;
	const mockComplete = async ({ route, systemPrompt, prompt }) => {
		capturedRoute = route;
		capturedPrompt = `${systemPrompt}\n${prompt}`;
		return {
			ok: true,
			model: route.model,
			text: JSON.stringify({
				styleGuide: '说话把短句起手和中长展开揉着用，别连续三轮只蹦四五个字，聊到具体糟心事或趣事直接顺嘴多唠两句，偶尔丢个反差神人脑洞活跃气氛。',
				groupStyle: '偏向边吐槽日常边突然发散脑洞的随性松弛感',
				cadenceNotes: ['短句接梗后跟中长吐槽最像真人'],
				humanSamples: [
					'这波属实给整不会了',
					'外卖骑手绕了三栋楼终于送到的时候汤都凉透了，但闻着还是挺香',
					'讲道理这种公告看着像半夜两点赶工糊弄上去的，字我都认识但连起来完全不知道他想表达啥',
					'我认了这波算你赢小本本记上', // 包含鱼八股应被后端清洗过滤掉！
					'https://example.com/leak' // 包含 URL 应被过滤！
				],
				refinedExpressions: [
					{ situation: '遇到离谱公告或敷衍规则', style: '直接顺着荒谬点吐槽两句具体细节，别只回哈哈两个字' }
				],
				pruneExpressions: ['认了', '记账本'],
				terms: [
					{ term: '给整不会了', meaning: '一时无语到不知道怎么接茬', confidence: 0.85 }
				],
				selfCritique: {
					roboticHabits: ['连续短+短干瘪敷衍', '我也觉得式空洞复读'],
					correctionAdvice: '不要连续几轮只回五六个字短句，挑一个细节顺嘴展开'
				},
				weeklyNote: '本周群友对话呈现出明显的短句开场配合中长日常吐槽节奏，且偶发跳脱神人脑洞极易拉满活人感。已针对我方近期偶发的短+短复读做了纠偏。'
			})
		};
	};

	const deepLearner = new DeepLearner({
		db,
		slangStore,
		fishShield,
		pipeline,
		completeFn: mockComplete,
		router,
		getConfig: () => cfg,
		now: () => nowTs
	});

	// 日常深度复盘运行
	const dailyRes = await deepLearner.runDeepLearn({ period: 'daily', force: true });
	assert.equal(dailyRes.ok, true);
	assert.equal(capturedRoute.model, 'deepseek-flash');
	assert.equal(capturedRoute.reasoningEffort, 'high');
	assert.ok(!capturedPrompt.includes('我是被屏蔽账号发的话绝对不该进来'));
	assert.ok(!capturedPrompt.includes('作为AI语言模型我建议您可以'));
	assert.ok(capturedPrompt.includes('真的假的哈哈'));

	// 验证过滤：脏样本与 URL 未落库，干净多长度样本已落库
	const savedSamples = getKv(db, DEEP_SAMPLES_KV_KEY, []);
	assert.equal(savedSamples.length, 3);
	assert.ok(savedSamples.every((s) => !s.text.includes('我认了') && !s.text.includes('https://')));

	// 验证过时低质表达被清理，精炼表达入库
	const grpExpr = getKv(db, 'learning.expr.group:910001', []);
	assert.equal(grpExpr.some((e) => e.style.includes('我认了')), false);
	assert.equal(grpExpr.some((e) => e.id === 'old2'), true);
	const deepExpr = getKv(db, DEEP_EXPR_KV_KEY, []);
	assert.equal(deepExpr.length, 1);

	// 验证红蓝自检立即进入 pipeline.selfCliches (count >= 2)
	assert.ok(pipeline.selfCliches.some((c) => c.tag.startsWith('deep:') && c.count >= 2));

	// 验证本周周记幂等更新
	const weekKey = isoWeekKeyOf(nowTs);
	await deepLearner.runDeepLearn({ period: 'weekly', force: true });
	await deepLearner.runDeepLearn({ period: 'weekly', force: true });
	const weeklyNotes = db.prepare('SELECT id, revision, title FROM memory_notes WHERE title = ?').all(`深度复盘周记 · ${weekKey}`);
	assert.equal(weeklyNotes.length, 1);
	assert.equal(weeklyNotes[0].revision, 2);

	// 验证跨频道注入（群聊 v41f + 私聊 v4p）且私聊绝不泄漏群隐私记忆
	addMemory(db, {
		ownerId: 'user:master',
		scope: 'group',
		groupId: '910001',
		kind: 'event',
		content: '群友昨天在讨论群内专属秘密派对计划',
		importance: 0.9,
		now: nowTs
	});
	const groupTurn = await pipeline.prepareTurn({
		ownerId: 'user:qq:770001',
		scope: 'group',
		groupId: '910001',
		channel: 'qq_group',
		text: '今天又看到一个离谱公告',
		now: () => nowTs
	});
	const privateTurn = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'qq_private',
		text: '今天聊点日常吧',
		now: () => nowTs
	});
	assert.equal(groupTurn.route.model, 'deepseek-flash');
	assert.equal(privateTurn.route.model, 'deepseek-flash');
	assert.ok(groupTurn.dynamicContext.includes('[深度复盘语感总纲(跨频道共享，不带群内隐私)]'));
	assert.ok(privateTurn.dynamicContext.includes('[深度复盘语感总纲(跨频道共享，不带群内隐私)]'));
	assert.ok(privateTurn.dynamicContext.includes('[深度复盘精选多长度语感参考'));
	assert.ok(!privateTurn.dynamicContext.includes('群内专属秘密派对计划'));
	assert.ok(String(getKv(db, DEEP_STYLE_KV_KEY, '')).length > 10);

	db.close();
});

test('DeepLearner 自动调度：高峰时段推迟、谷价夜间按日/周幂等执行，路由读写正常', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	let fakeNow = new Date('2026-12-07T10:30:00+08:00').getTime(); // 周一上午 10:30 峰价

	const router = new ModelRouter(() => cfg, { now: () => fakeNow });
	const fishShield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });
	const insertEv = db.prepare(`
		INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`);
	const distinctSamples = [
		'早上地铁挤得根本喘不过气，差点鞋都被踩飞',
		'刚才便利店新出的那个饭团意外挺香的',
		'有没有打牌缺人的老哥，在线等一个搭子',
		'昨晚睡前刷到那个猫猫后空翻视频笑了我十分钟',
		'今天这风吹得脑袋嗡嗡响，早知道多穿件外套再出门了',
		'哈哈哈哈哈这也太草了'
	];
	for (let i = 0; i < distinctSamples.length; i += 1) {
		insertEv.run(`ev_${i}`, 'sg', 'group:920001', `user:qq:66000${i}`, 'user', distinctSamples[i], `m_${i}`, fakeNow - 10_000 * (i + 1));
	}

	let calls = 0;
	const deepLearner = new DeepLearner({
		db,
		fishShield,
		completeFn: async ({ route }) => {
			calls += 1;
			return {
				ok: true,
				model: route.model,
				text: JSON.stringify({
					styleGuide: '保持短中长自然穿插与随口吐槽感',
					humanSamples: ['这个确实挺离谱的但想想又有点好笑'],
					refinedExpressions: [],
					pruneExpressions: [],
					terms: [],
					selfCritique: { roboticHabits: [], correctionAdvice: '' }
				})
			};
		},
		router,
		getConfig: () => cfg,
		now: () => fakeNow
	});
	cfg.learning.deepLearning.minMessagesDaily = 4;

	// 1. 峰价期间自动 tick 推迟
	const peakRes = await deepLearner.tickIfDue({ now: fakeNow });
	assert.equal(peakRes.skipped, true);
	assert.equal(peakRes.reason, 'peak_hours_deferred');
	assert.equal(calls, 0);

	// 2. 切到当晚 22:15 谷价，首次 tick 自动执行，同日第二次 tick 幂等跳过
	fakeNow = new Date('2026-12-07T22:15:00+08:00').getTime();
	const nightRes1 = await deepLearner.tickIfDue({ now: fakeNow });
	assert.equal(nightRes1.ok, true);
	assert.equal(calls, 1);

	const nightRes2 = await deepLearner.tickIfDue({ now: fakeNow + 60_000 });
	assert.equal(nightRes2.skipped, true);
	assert.equal(nightRes2.reason, 'not_due');
	assert.equal(calls, 1);

	// 3. 测试路由 GET / POST 配置与手动运行
	const routes = createRoutesHandler({
		db,
		gate: {},
		getConfig: () => cfg,
		saveConfig: (patch) => { cfg = deepMerge(cfg, patch); return cfg; },
		pipeline: null,
		usage: { getSummary: () => ({}) },
		embedder: {},
		worker: {},
		channel: {},
		antiBan: {},
		outbox: {},
		qqGateway: null,
		deepLearner
	});

	const rStatus = createMockRes();
	await routes(createMockReq('GET', '/learning/deep/status'), rStatus, '/learning/deep/status');
	assert.equal(rStatus.statusCode, 200);
	assert.equal(rStatus.json().modelSplit.privateChat, 'deepseek-flash');
	assert.equal(rStatus.json().modelSplit.deepLearning, 'deepseek-flash');
	assert.equal(rStatus.json().modelSplit.routineSummary, 'deepseek-flash');

	const rCfg = createMockRes();
	await routes(createMockReq('POST', '/learning/deep/config', { dailyHour: 23, effort: 'max' }), rCfg, '/learning/deep/config');
	assert.equal(rCfg.statusCode, 200);
	assert.equal(rCfg.json().config.dailyHour, 23);
	assert.equal(rCfg.json().config.effort, 'max');

	const rRun = createMockRes();
	await routes(createMockReq('POST', '/learning/deep/run', { period: 'daily', force: true }), rRun, '/learning/deep/run');
	assert.equal(rRun.statusCode, 200);
	assert.equal(calls, 2);

	db.close();
});
