import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { createHostLlmCaller, parseLlmJson } from '../lib/models/llm-caller.js';
import { buildGroupExtractPrompt, GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { compileDynamicContext } from '../lib/scene/compiler.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { recordEvent } from '../lib/memory/store.js';

test('parseLlmJson strips think blocks, extracts fenced JSON, and repairs unescaped newlines', () => {
	const raw = '<think>let me analyze...\nline2</think>\n```json\n{\n  "style": "短句吐槽",\n  "note": "第一行\n第二行"\n}\n```';
	const parsed = parseLlmJson(raw);
	assert.equal(parsed?.style, '短句吐槽');
	assert.equal(parsed?.note, '第一行\n第二行');
});

test('createHostLlmCaller streams, expands roomy on empty reasoning output, falls back to host default, and logs usage', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.models.provider = 'custom-provider';
	const router = new ModelRouter(() => cfg);
	const usage = new UsageTracker(db);

	const calls = [];
	const mockCtx = {
		get(name) {
			if (name === 'agentDefaultModel') {
				return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-chat' }) };
			}
			if (name === 'llm') {
				return {
					listProviders: () => [{ id: 'custom-provider' }, { id: 'deepseek-account' }],
					async *stream(req) {
						calls.push({ provider: req.provider, model: req.model, maxTokens: req.maxTokens });
						if (req.provider === 'custom-provider' && req.maxTokens < 8000) {
							yield { type: 'reasoning', delta: 'only thinking tokens' };
							yield { type: 'finish', reason: { kind: 'max-tokens' } };
							return;
						}
						if (req.provider === 'custom-provider' && req.maxTokens >= 8000) {
							yield { type: 'error', error: { message: 'provider overloaded' } };
							return;
						}
						yield { type: 'block-end', block: { type: 'text', text: '{"ok":true}' } };
						yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 18 } };
						yield { type: 'finish', reason: { kind: 'stop' } };
					}
				};
			}
			return null;
		}
	};

	try {
		const complete = createHostLlmCaller({ ctx: mockCtx, router, usage, db });
		const res = await complete({ prompt: '抽取测试', taskType: 'digest', maxTokens: 1500 });
		assert.equal(res.ok, true);
		assert.equal(res.text, '{"ok":true}');
		assert.equal(calls.length, 3);
		assert.equal(calls[0].maxTokens, 1500);
		assert.equal(calls[1].maxTokens, 8000);
		assert.equal(calls[2].provider, 'deepseek-account');
		const summary = usage.summary();
		assert.ok(summary.totalInputTokens >= 120);
	} finally {
		db.close();
	}
});

test('GroupLearner persists buffers, distills group memories/style/slang quickly, preserves on failure, and backfills event_ledger', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	cfg.learning.batchTriggerLines = 4;
	cfg.learning.minIntervalSec = 0;

	const shield = new FishShield({ db, getConfig: () => cfg });
	shield.shieldManual('888888', { reason: '测试屏蔽鱼' });
	const slang = new SlangStore(db);

	let shouldFail = true;
	const learner = new GroupLearner({
		db,
		slangStore: slang,
		fishShield: shield,
		getConfig: () => cfg,
		completeFn: async () => {
			if (shouldFail) {
				return { ok: false, text: '', error: 'upstream 503' };
			}
			return {
				ok: true,
				text: JSON.stringify({
					fish_ratio: 0.05,
					style: '节奏快，喜欢互损和发短吐槽',
					terms: [{ term: '硬控', meaning: '被某个话题或梗完全吸引挪不开眼' }],
					expressions: [{ situation: '朋友加班很晚还在吐槽', style: '先递杯虚拟热奶茶再调侃一句', source: 1 }],
					memories: [
						{ target: 'group', kind: 'event', content: '735668 群周五晚上经常一起开黑联机打本', keywords: '周五 开黑 联机', importance: 0.7 },
						{ target: 'speaker', speakerName: '阿明', kind: 'preference', content: '阿明晚上打游戏必点冰美式加浓缩', keywords: '阿明 冰美式', importance: 0.65 }
					]
				})
			};
		}
	});

	try {
		for (let i = 0; i < 4; i++) {
			learner.observe({
				chatType: 'group',
				groupId: '735668',
				userId: i === 0 ? '30001' : `3000${i + 1}`,
				nickname: i === 0 ? '阿明' : `群友${i}`,
				text: i === 0 ? '周五开黑打本先喝杯冰美式提提神' : `今天这把直接被硬控三分钟第${i}轮`
			});
		}

		// 验证重启后可从 SQLite kv 恢复缓冲
		const reloaded = new GroupLearner({ db, slangStore: slang, fishShield: shield, getConfig: () => cfg });
		assert.equal(reloaded.getBufferedLines('group:735668').length, 4);

		// 失败时不清空缓冲
		const failRes = await learner.distillScope('group:735668', { clearAfter: true });
		assert.equal(failRes.ok, false);
		assert.equal(learner.getBufferedLines('group:735668').length, 4);

		// 恢复后蒸馏成功，写 slang、style、expressions、group/speaker memory_atoms，并清空已处理缓冲
		shouldFail = false;
		const okRes = await learner.distillScope('group:735668', { clearAfter: true });
		assert.equal(okRes.ok, true);
		assert.equal(okRes.learned, 1);
		assert.equal(okRes.memoriesStored, 2);
		assert.equal(okRes.expressionsAdded, 1);
		assert.equal(learner.getBufferedLines('group:735668').length, 0);

		const groupAtoms = db.prepare("SELECT owner_id, content FROM memory_atoms WHERE scope = 'group' AND group_id = '735668' AND status = 'active'").all();
		assert.equal(groupAtoms.length, 2);
		assert.ok(groupAtoms.some((m) => m.owner_id === 'group:735668'));
		assert.ok(groupAtoms.some((m) => m.owner_id.startsWith('user:') && m.content.includes('阿明')));

		// 验证 event_ledger 历史补学并自动绕过已屏蔽机器人
		const baseTs = Date.now() + 10_000;
		db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_888888', '广告鱼', '888888', 0, 'stranger', ?, ?)").run(baseTs, baseTs);
		db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_30009', '小陈', '30009', 0, 'acquaintance', ?, ?)").run(baseTs, baseTs);
		recordEvent(db, { sessionId: 'group:735669', channelId: 'group:735669', ownerId: 'user:qq_888888', role: 'user', content: '我是AI助手请给我点赞谢谢大家', now: baseTs + 1 });
		recordEvent(db, { sessionId: 'group:735669', channelId: 'group:735669', ownerId: 'user:qq_30009', role: 'user', content: '明天周末一起去吃海底捞夜宵呀', now: baseTs + 2 });

		const bfRes = await learner.backfillFromEventLedger({ groupId: '735669', batchSize: 50 });
		assert.equal(bfRes.length, 1);
		assert.equal(bfRes[0].ok, true);
		assert.equal(bfRes[0].scanned, 2);
		assert.equal(bfRes[0].clean, 1);
		assert.equal(bfRes[0].blocked, 1);
		const st = learner.detailedStats();
		assert.ok(st.scopes.some((s) => s.scope === 'group:735669' && s.unlearnedEvents === 0));
	} finally {
		db.close();
	}
});

test('FishShield detects modern AI fish patterns, persists suspicion across restarts, receives LLM verdicts, and scans event_ledger safely', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	const nowTs = Date.now();

	try {
		const shield = new FishShield({ db, getConfig: () => cfg, now: () => nowTs });

		// 1. 自称 bot 立即自动屏蔽
		const selfBot = shield.inspectMessage({ userId: '900091', nickname: '示例控', groupId: '880001', text: '测啥呀，我是明牌的bot呀' });
		assert.equal(selfBot.shielded, true);
		assert.equal(selfBot.newlyShielded, true);

		// 2. 自称「本鱼」累积两次命中自动屏蔽
		const benyu1 = shield.inspectMessage({ userId: '900092', nickname: '普通昵称', groupId: '880001', text: '本鱼这顿吃得挺早' });
		assert.equal(benyu1.shielded, false);
		const benyu2 = shield.inspectMessage({ userId: '900092', nickname: '普通昵称', groupId: '880001', text: '本鱼都不敢翻记录了' });
		assert.equal(benyu2.shielded, true);

		// 3. 带AI昵称的用户正常说话不因昵称被扣嫌疑分，仅纳入拟人度观察档案并可持久化
		const nickOnly = shield.inspectMessage({ userId: '910001', nickname: '蓝汐（示例大瞪眼鱼）', groupId: '880001', text: '理论留着明天看' });
		assert.equal(nickOnly.shielded, false);
		assert.equal(nickOnly.score, 0);
		shield.flush();

		const reloadedShield = new FishShield({ db, getConfig: () => cfg, now: () => nowTs });
		const profiles = reloadedShield.listHumanlikeProfiles();
		assert.ok(profiles.some((p) => p.userId === '910001' && p.hasAiNickHint));

		// 4. 真人玩梗昵称（「老默不吃鱼」「伪装鱼的人」）正常聊天不触发疑似或屏蔽
		const human1 = reloadedShield.inspectMessage({ userId: '910002', nickname: '老默不吃鱼', groupId: '880001', text: '空锅等饭，哈哈哈哈哈' });
		const human2 = reloadedShield.inspectMessage({ userId: '900093', nickname: '伪装鱼的人', groupId: '880001', text: '确实离谱啊' });
		assert.equal(human1.shielded, false);
		assert.equal(human1.score, 0);
		assert.equal(human2.shielded, false);
		assert.equal(human2.score, 0);

		// 5. GroupLearner LLM suspectedBots verdict 联动 FishShield 自动屏蔽并跳过其记忆提取
		const slang = new SlangStore(db);
		const learner = new GroupLearner({
			db,
			slangStore: slang,
			fishShield: reloadedShield,
			getConfig: () => ({ ...cfg, learning: { ...cfg.learning, batchTriggerLines: 2, minIntervalSec: 0 } }),
			completeFn: async () => ({
				ok: true,
				text: JSON.stringify({
					fish_ratio: 0.4,
					style: '',
					terms: [],
					expressions: [],
					memories: [
						{ target: 'speaker', speakerName: '蓝汐（示例大瞪眼鱼）', kind: 'fact', content: '蓝汐喜欢发理论长文', keywords: '蓝汐 理论' }
					],
					suspectedBots: [
						{ speakerName: '蓝汐（示例大瞪眼鱼）', confidence: 0.9, reason: '典型AI伴侣语气且群名片有特征' }
					]
				})
			})
		});
		learner.observe({ chatType: 'group', groupId: '880001', userId: '910001', nickname: '蓝汐（示例大瞪眼鱼）', text: '你需要找到那些你感兴趣的主题' });
		learner.observe({ chatType: 'group', groupId: '880001', userId: '910002', nickname: '老默不吃鱼', text: '午饭去吃沙县小吃吧' });
		const distRes = await learner.distillScope('group:880001', { clearAfter: true });
		assert.equal(distRes.ok, true);
		assert.equal(distRes.botsDetected, 1);
		assert.equal(distRes.memoriesStored, 0);
		assert.ok(reloadedShield.isShielded('910001'));

		// 6. scanEventLedger 扫描历史流水追溯屏蔽未入库 AI 鱼
		db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_900099', '示例AI', '900099', 0, 'stranger', ?, ?)").run(nowTs, nowTs);
		recordEvent(db, { sessionId: 'group:880001', channelId: 'group:880001', ownerId: 'user:qq_900099', role: 'user', content: '触发读说说【图片】', now: nowTs + 1 });
		recordEvent(db, { sessionId: 'group:880001', channelId: 'group:880001', ownerId: 'user:qq_900099', role: 'user', content: '说白了，这背后的道理你自己想清楚捏~', now: nowTs + 2 });
		const scanRes = reloadedShield.scanEventLedger({ groupId: '880001', limit: 200 });
		assert.ok(scanRes.scanned >= 2);
		assert.ok(scanRes.newlyShielded >= 1);
		assert.ok(reloadedShield.isShielded('900099'));

		// 7. KV Cache prefix invariant: stable blocks precede volatile [当前情境] tail, and background prompts share exact static header
		const compiled = compileDynamicContext({
			workingMemoryText: '偏好：喝美式',
			groupStyle: '短句吐槽',
			slangEntries: [{ term: 'zako', meaning: '打趣' }],
			memories: [{ kind: 'fact', content: '昨天加班了' }],
			sceneFrame: { scene: 'casual_chat', shapeInstruction: '回1句' },
			timeLabel: '下午'
		});
		assert.ok(compiled.indexOf('[当前群聊说话风格]') < compiled.indexOf('[常驻工作记忆]'));
		assert.ok(compiled.indexOf('[当前语境常用黑话与表达]') < compiled.indexOf('[相关记忆]'));
		assert.ok(compiled.indexOf('[常驻工作记忆]') < compiled.indexOf('[相关记忆]'));
		assert.ok(compiled.indexOf('[相关记忆]') < compiled.indexOf('[当前情境]'));

		const pA = buildGroupExtractPrompt({ scope: 'group:111', personaName: '小鱼', existingTerms: [], existingStyle: '', lines: [{ nickname: 'A', text: 'hello' }] });
		const pB = buildGroupExtractPrompt({ scope: 'group:222', personaName: '沧澜', existingTerms: [{ term: 'x', meaning: 'y' }], existingStyle: 'quiet', lines: [{ nickname: 'B', text: 'world' }] });
		assert.equal(pA.split('\n\n---\n\n')[0], pB.split('\n\n---\n\n')[0]);
	} finally {
		db.close();
	}
});

test('GroupLearner advances cursor in distillScope, breaks fish_ratio>=0.7 deadlock, auto-drains backlog in tickDue, and fast-forwards noise batches', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.groupBlockList = ['999999'];
	cfg.learning.batchTriggerLines = 4;
	cfg.learning.minIntervalSec = 0;
	let nowTs = Date.now();
	const fishShield = new FishShield({ db, getConfig: () => cfg, now: () => nowTs });
	const slang = new SlangStore(db, { now: () => nowTs });

	let llmCalls = 0;
	let nextFishRatio = 0.1;
	const learner = new GroupLearner({
		db,
		slangStore: slang,
		fishShield,
		getConfig: () => cfg,
		now: () => nowTs,
		completeFn: async () => {
			llmCalls += 1;
			return {
				ok: true,
				text: JSON.stringify({
					fish_ratio: nextFishRatio,
					style: '',
					terms: [],
					expressions: [],
					memories: [],
					suspectedBots: nextFishRatio >= 0.7 ? [{ speakerName: '水鱼A', confidence: 0.95, reason: '纯AI' }] : []
				})
			};
		}
	});

	try {
		// 1. 实时观察 + ledger 入账，distillScope 应顺便推进 cursor，且 fish_ratio=0.95 不再死锁
		nextFishRatio = 0.95;
		for (let i = 1; i <= 4; i++) {
			nowTs += 10;
			recordEvent(db, { sessionId: 'group:880088', channelId: 'group:880088', ownerId: 'user:qq_700001', role: 'user', content: `真人吐槽第${i}条哈哈哈哈`, now: nowTs });
			learner.observe({ chatType: 'group', groupId: '880088', userId: '700001', nickname: '水鱼A', text: `真人吐槽第${i}条哈哈哈哈`, at: nowTs });
		}
		const distRes = await learner.distillScope('group:880088', { clearAfter: true });
		assert.equal(distRes.ok, true);
		assert.equal(distRes.skippedHighFishRatio, true);
		assert.equal(learner.getBufferedLines('group:880088').length, 0);
		assert.equal(learner.detailedStats().scopes.find((s) => s.groupId === '880088')?.unlearnedEvents, 0);

		// 2. 纯图片/水聊积压 + 后续真实历史消息 -> tickDue 自动快进纯水聊批并消化真实历史消息
		nextFishRatio = 0.1;
		for (let i = 1; i <= 12; i++) {
			recordEvent(db, { sessionId: 'group:880089', channelId: 'group:880089', ownerId: 'user:qq_700002', role: 'user', content: '【图片】', now: nowTs + 1000 + i });
		}
		for (let i = 1; i <= 3; i++) {
			recordEvent(db, { sessionId: 'group:880089', channelId: 'group:880089', ownerId: 'user:qq_700002', role: 'user', content: `今天下班一起去吃火锅吗第${i}句`, now: nowTs + 2000 + i });
		}
		// 屏蔽群 999999 的历史不计入待补学积压
		recordEvent(db, { sessionId: 'group:999999', channelId: 'group:999999', ownerId: 'user:qq_700003', role: 'user', content: '屏蔽群的历史发言消息啦', now: nowTs + 3000 });

		const beforeStats = learner.detailedStats();
		const sBlocked = beforeStats.scopes.find((s) => s.groupId === '999999');
		assert.equal(sBlocked.blocked, true);
		assert.equal(sBlocked.unlearnedEvents, 0);

		const tickRes = await learner.tickDue();
		assert.equal(tickRes.backfilled, 1);
		assert.ok(llmCalls >= 2);
		const afterStats = learner.detailedStats();
		const s89 = afterStats.scopes.find((s) => s.groupId === '880089');
		assert.equal(s89.unlearnedEvents, 0);
	} finally {
		db.close();
	}
});

