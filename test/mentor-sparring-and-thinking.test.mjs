import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { openDatabase, ensureMasterPerson, getKv, setKv } from '../lib/memory/db.js';
import { DEFAULT_CONFIG, deepMerge } from '../lib/host/config.js';
import { ModelRouter, UsageTracker, ROOMY_TOKENS } from '../lib/models/router.js';
import { mountCompanionAgent, SessionRegistry } from '../lib/host/adapter.js';
import { stripModelTags } from '../lib/expression/slop-gate.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import {
	MENTOR_SAMPLES_KV_KEY,
	MentorSparringEngine,
	buildMentorBootstrapPrompt,
	buildMentorSystemPrompt,
	callClaudeOfficialApi,
	callGeminiOfficialApi,
	filterCleanMentorLines,
	isMentorRefusal,
	probeChromeTabs,
	sendPromptViaChromeCdp,
	summarizePersonaForMentor
} from '../lib/dialogue/mentor-sparring.js';
import { buildSceneFrame, compileDynamicContext } from '../lib/scene/compiler.js';
import { GroupLearner } from '../lib/dialogue/life-loop.js';
import { createRoutesHandler } from '../lib/routes.js';

function createMockReq(method, url, body = null) {
	const raw = body !== null ? JSON.stringify(body) : '';
	const req = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
	req.method = method;
	req.url = url;
	return req;
}

function createMockRes() {
	let statusCode = 200;
	let headers = {};
	const chunks = [];
	return {
		writeHead(code, hdr) {
			statusCode = code;
			headers = hdr || {};
		},
		end(buf) {
			if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8'));
		},
		json() {
			return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
		},
		get statusCode() {
			return statusCode;
		},
		get headers() {
			return headers;
		}
	};
}

test('ModelRouter preserves native 256K maxTokens budget, supports max & groupReasoningEffort, and logs/steps down select errors', async () => {
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.models.reasoningEffort = 'max';
	cfg.models.groupReasoningEffort = 'high';
	const logs = [];
	const router = new ModelRouter(() => cfg, {
		log: (lvl, msg) => logs.push({ lvl, msg })
	});

	const privRoute = router.selectRoute({ taskType: 'chat', channel: 'qq_private' });
	assert.equal(privRoute.model, 'deepseek-flash');
	assert.equal(privRoute.reasoningEffort, 'max');

	const grpRoute = router.selectRoute({ taskType: 'chat', channel: 'qq_group' });
	assert.equal(grpRoute.model, 'deepseek-flash');
	assert.equal(grpRoute.reasoningEffort, 'high');

	// requestHook MUST NOT clamp undefined maxTokens down to 4000 (preserves host native 256K)
	const hook = router.createRequestHook(() => grpRoute);
	const untouchedNative = await hook({}, async () => ({
		model: 'deepseek-flash',
		config: { temperature: 0.7 }
	}));
	assert.equal(untouchedNative.config.temperature, grpRoute.temperature);
	assert.equal('maxTokens' in untouchedNative.config, false);

	// Preserves large native 256000 maxTokens
	const preserved256k = await hook({}, async () => ({
		model: 'deepseek-flash',
		config: { maxTokens: 256000 }
	}));
	assert.equal(preserved256k.config.maxTokens, 256000);

	// Still raises explicit small maxTokens (existing S5 contract)
	const raisedSmall = await hook({}, async () => ({ model: 'deepseek-flash', maxTokens: 1000 }));
	assert.equal(raisedSmall.maxTokens, 4000);

	// Starved retry explicitly enforces ROOMY_TOKENS (8000) even when unset
	const starvedRoute = router.selectRoute({ taskType: 'chat', channel: 'qq_group', forceStarvedExpand: true });
	const starvedHook = router.createRequestHook(() => starvedRoute);
	const expanded = await starvedHook({}, async () => ({ model: 'deepseek-flash', config: {} }));
	assert.equal(expanded.config.maxTokens, ROOMY_TOKENS);

	// applySelection steps down max -> high before dropping effort, and logs warnings
	const selectSpecs = [];
	const mockAgent = {
		model: {
			current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' }),
			select: async (spec) => {
				selectSpecs.push(spec);
				if (spec.reasoningEffort === 'max') {
					throw new Error('unsupported effort max');
				}
			}
		}
	};
	const ok = await router.applySelection(mockAgent, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' });
	assert.equal(ok, true);
	assert.equal(selectSpecs.length, 2);
	assert.equal(selectSpecs[0].reasoningEffort, 'max');
	assert.equal(selectSpecs[1].reasoningEffort, 'high');
	assert.ok(logs.some((l) => l.lvl === 'warn' && l.msg.includes('阶梯回退为 high')));
});

test('Adapter strips ops_* coding sections while keeping allowed tools, retireGroupSessions deletes only groups, and stripModelTags strips inline leaks', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const reg = new SessionRegistry(db);
	reg.register({ sessionId: 's-priv', channelId: 'private:100001', ownerId: 'user:qq_100001' });
	reg.register({ sessionId: 's-grp', channelId: 'group:888001', ownerId: 'group:888001' });
	const retired = reg.retireGroupSessions();
	assert.equal(retired, 1);
	assert.ok(reg.get('s-priv'));
	assert.equal(reg.get('s-grp'), null);

	let assembleHook = null;
	const mockAgentCtx = {
		systemPrompt: {
			section: () => () => {},
			suppressRuntimeContext: () => {},
			context: () => () => {}
		},
		tools: { restrict: () => {} },
		on: (ev, fn) => {
			if (ev === 'system-prompt/assemble') assembleHook = fn;
			return () => {};
		}
	};

	mountCompanionAgent(mockAgentCtx, {
		staticPersonaText: '小鱼测试人格',
		getDynamicBlock: () => '[当前情境] 测试',
		allowedToolNames: ['fish_recall']
	});
	assert.ok(typeof assembleHook === 'function');
	const assembled = await assembleHook({}, async () => ({
		sections: [
			{ name: 'fish-core:persona', text: 'p' },
			{ name: 'fish-core:dynamic', text: 'd' },
			{ name: 'plan:policy', text: 'coding plan' },
			{ name: 'tools:sdk', text: 'sdk docs' },
			{ name: 'tool:ops_bash', text: 'bash doc' },
			{ name: 'tool:fish_recall', text: 'recall doc' }
		]
	}));
	const keptNames = assembled.sections.map((s) => s.name);
	assert.deepEqual(keptNames, ['fish-core:persona', 'fish-core:dynamic', 'tool:fish_recall']);

	const inlineLeak = stripModelTags('哦 要我回这条 试试瞪回去');
	assert.equal(inlineLeak.text, '试试瞪回去');
	assert.equal(inlineLeak.changed, true);

	const normalLine = stripModelTags('哦 行那你先忙吧');
	assert.equal(normalLine.text, '哦 行那你先忙吧');
	assert.equal(normalLine.changed, false);
	db.close();
});

test('Official Gemini & Claude API clients format payloads cleanly and skip thought parts', async () => {
	let geminiReq = null;
	const gRes = await callGeminiOfficialApi({
		apiKey: 'gm-test-key',
		model: 'gemini-2.5-flash',
		systemPrompt: '像普通朋友一样闲聊',
		history: [{ role: 'user', text: '晚饭吃啥' }],
		fetchImpl: async (url, init) => {
			geminiReq = { url, body: JSON.parse(init.body) };
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify({
					candidates: [{
						content: {
							parts: [
								{ thought: true, text: '先想想怎么吐槽' },
								{ text: '刚点的黄焖鸡，土豆块比肉还大' }
							]
						}
					}]
				})
			};
		}
	});
	assert.equal(gRes.ok, true);
	assert.equal(gRes.text, '刚点的黄焖鸡，土豆块比肉还大');
	assert.ok(geminiReq.url.includes('/v1beta/models/gemini-2.5-flash:generateContent?key=gm-test-key'));
	assert.equal(geminiReq.body.systemInstruction.parts[0].text, '像普通朋友一样闲聊');

	let claudeReq = null;
	const cRes = await callClaudeOfficialApi({
		apiKey: 'cl-test-key',
		model: 'claude-sonnet-4-5',
		systemPrompt: '接地气群友',
		history: [{ role: 'user', text: '今天好冷' }],
		fetchImpl: async (url, init) => {
			claudeReq = { url, headers: init.headers, body: JSON.parse(init.body) };
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify({
					content: [{ type: 'text', text: '刚出门风吹得脸生疼，差点把手机冻关机' }]
				})
			};
		}
	});
	assert.equal(cRes.ok, true);
	assert.equal(cRes.text, '刚出门风吹得脸生疼，差点把手机冻关机');
	assert.equal(claudeReq.headers['x-api-key'], 'cl-test-key');
	assert.equal(claudeReq.headers['anthropic-version'], '2023-06-01');
});

test('Chrome CDP probe enforces loopback, locates Gemini tab, and pauses immediately on login/CAPTCHA without bypassing', async () => {
	const nonLoopback = await probeChromeTabs({ host: '192.168.1.50', port: 9222 });
	assert.equal(nonLoopback.ok, false);
	assert.match(nonLoopback.error, /回环/);

	const probed = await probeChromeTabs({
		host: '127.0.0.1',
		port: 9222,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			json: async () => ([
				{ id: 't1', type: 'page', title: 'Other', url: 'https://example.com/' },
				{ id: 't2', type: 'page', title: 'Gemini', url: 'https://gemini.google.com/app', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t2' }
			])
		})
	});
	assert.equal(probed.ok, true);
	assert.equal(probed.geminiTab.id, 't2');

	// Fake CDP WebSocket returning auth wall -> MUST immediately stop with human_intervention_required
	const makeMockWs = (handler) => {
		const listeners = {};
		const ws = {
			readyState: 1,
			addEventListener(ev, fn) {
				listeners[ev] = listeners[ev] || [];
				listeners[ev].push(fn);
			},
			send(raw) {
				const req = JSON.parse(raw);
				const val = handler(req);
				setTimeout(() => {
					for (const fn of (listeners.message || [])) {
						fn({ data: JSON.stringify({ id: req.id, result: { result: { value: val } } }) });
					}
				}, 2);
			},
			close() {}
		};
		return ws;
	};

	const blockedRes = await sendPromptViaChromeCdp({
		wsUrl: 'ws://127.0.0.1:9222/devtools/page/t2',
		promptText: '聊两句',
		wsFactory: () => makeMockWs(() => ({
			href: 'https://accounts.google.com/v3/signin/identifier',
			bodyText: 'Sign in to continue',
			hasComposer: false,
			hasSignInPrompt: true,
			responseCount: 0
		})),
		sleep: async () => {}
	});
	assert.equal(blockedRes.ok, false);
	assert.equal(blockedRes.status, 'human_intervention_required');
	assert.equal(blockedRes.reason, 'login_or_captcha');

	// Happy path mock CDP WebSocket
	let pollStep = 0;
	const okRes = await sendPromptViaChromeCdp({
		wsUrl: 'ws://127.0.0.1:9222/devtools/page/t2',
		promptText: '外卖汤洒了半碗',
		stableMs: 0,
		pollIntervalMs: 1,
		wsFactory: () => makeMockWs((req) => {
			const expr = String(req?.params?.expression || '');
			if (expr.includes('execCommand')) return { ok: true, method: 'click' };
			pollStep += 1;
			if (pollStep === 1) {
				return {
					href: 'https://gemini.google.com/app',
					bodyText: '',
					hasComposer: true,
					hasSignInPrompt: false,
					responseCount: 1,
					lastResponseText: '之前的旧回复',
					isGenerating: false
				};
			}
			return {
				href: 'https://gemini.google.com/app',
				bodyText: '',
				hasComposer: true,
				hasSignInPrompt: false,
				responseCount: 2,
				lastResponseText: '最烦送过来袋子里全是一汪汤，盖子跟纸糊的一样',
				isGenerating: false
			};
		}),
		sleep: async () => {}
	});
	assert.equal(okRes.ok, true);
	assert.equal(okRes.text, '最烦送过来袋子里全是一汪汤，盖子跟纸糊的一样');
});

test('MentorSparringEngine runs multi-turn sparring, filters slop/AI-meta, and injects samples into both v41f (group) & v4p (private)', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const master = ensureMasterPerson(db, Date.now(), { masterName: '测试主人', masterQqUin: '100001' });
	const cfg = deepMerge(DEFAULT_CONFIG, {
		persona: { name: '测试鱼', masterName: '测试主人' },
		mentor: { mode: 'gemini_api', geminiApiKey: 'test-gemini-key', defaultTurns: 2, injectIntoChat: true }
	});

	const affect = new AffectEngine(db);
	const router = new ModelRouter(() => cfg);
	const usage = new UsageTracker(db);
	const pipeline = new DialoguePipeline({ db, affect, router, usage, getConfig: () => cfg });
	const consolidator = new SleepTimeConsolidator(db);

	let apiTurn = 0;
	const mentorReplies = [
		'好呀，来聊！绝对不说客套话',
		'刚才点个炸鸡居然凉透了\n我作为AI语言模型随时为你提供帮助\n你点外卖最怕遇到啥？',
		'对啊，最离谱的是塑料袋系得比保险柜还结实，拆半天差点把汤泼键盘上'
	];
	const engine = new MentorSparringEngine({
		db,
		pipeline,
		consolidator,
		router,
		getConfig: () => cfg,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			text: async () => JSON.stringify({
				candidates: [{ content: { parts: [{ text: mentorReplies[apiTurn++] || '还真是' }] } }]
			})
		}),
		fishReplyFn: async ({ history }) => (history.length <= 1 ? '凉炸鸡咬下去跟啃塑料袋没啥区别' : '用剪刀直接剪袋子省事多了')
	});

	const runOut = await engine.runSession({ mode: 'gemini_api', topic: '点外卖踩雷吐槽', turns: 2, customGuidePrompt: '不要抢话，长短错落聊' });
	assert.equal(runOut.ok, true);
	assert.equal(runOut.session.bootstrap.sent, true);
	assert.ok(runOut.session.bootstrap.prompt.includes('不要抢话，长短错落聊'));
	assert.ok(runOut.session.bootstrap.ackText.includes('好呀，来聊'));
	assert.equal(runOut.session.turns.length, 2);

	const savedSamples = getKv(db, MENTOR_SAMPLES_KV_KEY, []);
	assert.ok(savedSamples.length >= 2);
	assert.ok(savedSamples.some((s) => s.text.includes('点个炸鸡')));
	assert.ok(savedSamples.some((s) => s.text.includes('保险柜')));
	// Must filter out AI meta talk AND never harvest Phase 0 bootstrap confirmation
	assert.equal(savedSamples.some((s) => s.text.includes('语言模型')), false);
	assert.equal(savedSamples.some((s) => s.text.includes('好呀，来聊')), false);

	// Verify BOTH qq_group (v41f) and qq_private (v4p) receive mentor samples in dynamic context!
	const grpTurn = await pipeline.prepareTurn({
		ownerId: 'group:888001',
		scope: 'group',
		groupId: '888001',
		channel: 'qq_group',
		text: '今天点外卖又凉了'
	});
	assert.equal(grpTurn.route.model, 'deepseek-flash');
	assert.ok(grpTurn.dynamicContext.includes('高拟人语感陪练参考'));

	const privTurn = await pipeline.prepareTurn({
		ownerId: `user:${master.canonical_id}`,
		scope: 'private',
		channel: 'qq_private',
		text: '刚下班路上堵死'
	});
	assert.equal(privTurn.route.model, 'deepseek-flash');
	assert.ok(privTurn.dynamicContext.includes('高拟人语感陪练参考'));

	db.close();
});

test('Mentor HTTP routes persist secrets safely without ever echoing API keys in responses', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	setKv(db, MENTOR_SAMPLES_KV_KEY, [{ text: '地铁空调开太足吹得脑仁疼', mode: 'gemini_api', topic: '通勤', at: Date.now() }]);
	const engine = new MentorSparringEngine({ db, getConfig: () => cfg });

	const handler = createRoutesHandler({
		db,
		gate: { state: { phase: 'ready' } },
		getConfig: () => cfg,
		saveConfig: (patch) => { cfg = deepMerge(cfg, patch); return cfg; },
		mentorSparring: engine
	});

	// 1. Save secret key via POST /mentor/config -> response must have hasGeminiApiKey=true & ZERO plaintext key
	const resSave = createMockRes();
	await handler(createMockReq('POST', '/mentor/config', {
		mode: 'gemini_api',
		geminiApiKey: 'secret-gemini-xyz-999',
		claudeApiKey: 'secret-claude-abc-111'
	}), resSave, '/mentor/config');
	assert.equal(resSave.statusCode, 200);
	const saveJson = resSave.json();
	assert.equal(saveJson.config.mentor.hasGeminiApiKey, true);
	assert.equal(saveJson.config.mentor.hasClaudeApiKey, true);
	assert.equal(saveJson.config.mentor.geminiApiKey, undefined);
	assert.equal(saveJson.config.mentor.claudeApiKey, undefined);
	assert.equal(cfg.mentor.geminiApiKey, 'secret-gemini-xyz-999');

	// 2. GET /config also redacts keys
	const resCfg = createMockRes();
	await handler(createMockReq('GET', '/config'), resCfg, '/config');
	const cfgJson = resCfg.json();
	assert.equal(cfgJson.config.mentor.hasGeminiApiKey, true);
	assert.equal(cfgJson.config.mentor.geminiApiKey, undefined);

	// 3. GET /mentor/state & POST /mentor/samples/delete
	const resState = createMockRes();
	await handler(createMockReq('GET', '/mentor/state'), resState, '/mentor/state');
	assert.equal(resState.statusCode, 200);
	assert.equal(resState.json().sampleCount, 1);

	const resDel = createMockRes();
	await handler(createMockReq('POST', '/mentor/samples/delete', { index: 0 }), resDel, '/mentor/samples/delete');
	assert.equal(resDel.statusCode, 200);
	assert.equal(resDel.json().sampleCount, 0);

	// 4. Save guideMode / guideFirstSessions / customGuidePrompt & reset-guide route
	const resGuideCfg = createMockRes();
	await handler(createMockReq('POST', '/mentor/config', {
		guideMode: 'first_n',
		guideFirstSessions: 4,
		customGuidePrompt: '群里大家平时喜欢接游戏梗'
	}), resGuideCfg, '/mentor/config');
	assert.equal(resGuideCfg.statusCode, 200);
	assert.equal(resGuideCfg.json().config.mentor.guideMode, 'first_n');
	assert.equal(resGuideCfg.json().config.mentor.guideFirstSessions, 4);
	assert.equal(resGuideCfg.json().config.mentor.customGuidePrompt, '群里大家平时喜欢接游戏梗');

	const resReset = createMockRes();
	await handler(createMockReq('POST', '/mentor/reset-guide', {}), resReset, '/mentor/reset-guide');
	assert.equal(resReset.statusCode, 200);
	assert.equal(resReset.json().guideStats.totalGuided, 0);

	db.close();
});

test('Phase 0 bootstrap guides first N Chrome CDP chats per conversation URL, auto-guides new chats, supports guideMode=off & sendGuideOnly', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = deepMerge(DEFAULT_CONFIG, {
		persona: { name: '小鱼', corePrompt: '呆萌又带点小傲娇的海边女孩子', voiceRules: '口语简短自然' },
		mentor: { mode: 'chrome_cdp', guideMode: 'first_n', guideFirstSessions: 2, chromeMaxTurns: 2 }
	});

	let activeTabUrl = 'https://gemini.google.com/app/chat-001';
	let msgSeq = 0;
	const sentPrompts = [];

	const makeCdpMockWs = () => {
		const listeners = {};
		let pollTick = 0;
		return {
			readyState: 1,
			addEventListener(ev, fn) {
				listeners[ev] = listeners[ev] || [];
				listeners[ev].push(fn);
			},
			send(raw) {
				const req = JSON.parse(raw);
				const expr = String(req?.params?.expression || '');
				let val;
				if (expr.includes('execCommand')) {
					const m = /const val = ("[^"]*(?:\\.[^"]*)*");/.exec(expr);
					if (m) sentPrompts.push(JSON.parse(m[1]));
					msgSeq += 1;
					pollTick = 0;
					val = { ok: true, method: 'click' };
				} else {
					pollTick += 1;
					const text = pollTick === 1
						? '上一条旧回复'
						: (sentPrompts[sentPrompts.length - 1]?.includes('外卖') || sentPrompts[sentPrompts.length - 1]?.includes('好呀，来聊') || sentPrompts[sentPrompts.length - 1]?.includes('自定义网页偏好') || sentPrompts[sentPrompts.length - 1]?.includes('聊风轻松随性点')
							? '好呀，来聊，外卖翻车我也见多了'
							: `刚才下班差点挤不上地铁 第${msgSeq}条`);
					val = {
						href: activeTabUrl,
						bodyText: '',
						hasComposer: true,
						hasSignInPrompt: false,
						responseCount: pollTick === 1 ? msgSeq - 1 : msgSeq,
						lastResponseText: text,
						isGenerating: false
					};
				}
				setTimeout(() => {
					for (const fn of (listeners.message || [])) {
						fn({ data: JSON.stringify({ id: req.id, result: { result: { value: val } } }) });
					}
				}, 1);
			},
			close() {}
		};
	};

	const engine = new MentorSparringEngine({
		db,
		getConfig: () => cfg,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			json: async () => ([
				{ id: 'tab-1', type: 'page', title: 'Gemini', url: activeTabUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/tab-1' }
			])
		}),
		wsFactory: makeCdpMockWs,
		sleep: async () => {},
		fishReplyFn: async () => '今天风吹得我都快成风筝了'
	});

	// Default chrome_cdp (no customGuidePrompt / no includePersona) skips separate Phase 0 meta-preamble to avoid web policy locks
	const sDirect = await engine.runSession({ mode: 'chrome_cdp', topic: '点外卖踩雷吐槽', turns: 2 });
	assert.equal(sDirect.ok, true);
	assert.equal(sDirect.session.bootstrap.sent, false);
	assert.equal(sDirect.session.bootstrap.skippedReason, 'web_direct_natural_chat');

	// With customGuidePrompt on chrome_cdp -> guides first N (2) sessions cleanly with forWeb prompt
	const s1 = await engine.runSession({ mode: 'chrome_cdp', topic: '通勤', turns: 2, customGuidePrompt: '自定义网页偏好：接话接地气些' });
	assert.equal(s1.ok, true);
	assert.equal(s1.session.bootstrap.sent, true);
	assert.equal(s1.session.bootstrap.prompt.includes('呆萌又带点小傲娇'), false);
	assert.ok(s1.session.bootstrap.prompt.includes('自定义网页偏好'));
	assert.equal(/咱俩像平时熟人唠嗑|长短错落|短掺中长|神人/.test(s1.session.bootstrap.prompt), false);

	// Session 2 on same chat-001 -> runs Phase 0 bootstrap (2 of 2)
	const s2 = await engine.runSession({ mode: 'chrome_cdp', topic: '外卖', turns: 2, customGuidePrompt: '自定义网页偏好：接话接地气些' });
	assert.equal(s2.ok, true);
	assert.equal(s2.session.bootstrap.sent, true);

	// Session 3 on same chat-001 -> skips Phase 0 automatically!
	const s3 = await engine.runSession({ mode: 'chrome_cdp', topic: '奶茶', turns: 2, customGuidePrompt: '自定义网页偏好：接话接地气些' });
	assert.equal(s3.ok, true);
	assert.equal(s3.session.bootstrap.sent, false);
	assert.equal(s3.session.bootstrap.skippedReason, 'already_guided');

	// Session 4 on NEW chat-002 -> runs Phase 0 bootstrap automatically again!
	activeTabUrl = 'https://gemini.google.com/app/chat-002';
	const s4 = await engine.runSession({ mode: 'chrome_cdp', topic: '追剧', turns: 2, customGuidePrompt: '自定义网页偏好：接话接地气些' });
	assert.equal(s4.ok, true);
	assert.equal(s4.session.bootstrap.sent, true);

	// guideMode = 'off' skips Phase 0 even on fresh chat
	const s5 = await engine.runSession({ mode: 'chrome_cdp', topic: '零食', turns: 2, guideMode: 'off' });
	assert.equal(s5.ok, true);
	assert.equal(s5.session.bootstrap.sent, false);
	assert.equal(s5.session.bootstrap.skippedReason, 'guide_mode_off');

	// Explicit includePersonaInWebGuide=true includes sanitized vibe in bootstrap prompt
	const sWithPersona = await engine.runSession({ mode: 'chrome_cdp', topic: '早起', turns: 2, guideMode: 'always', includePersonaInWebGuide: true });
	assert.equal(sWithPersona.ok, true);
	assert.ok(sWithPersona.session.bootstrap.prompt.includes('呆萌又带点小傲娇'));

	// Standalone warmup sendGuideOnly + resetGuideStats
	const warm = await engine.sendGuideOnly({ mode: 'chrome_cdp', topic: '点外卖踩雷吐槽' });
	assert.equal(warm.ok, true);
	assert.ok(warm.ackText.includes('好呀，来聊'));
	engine.resetGuideStats();
	assert.equal(engine.getGuideStats().totalGuided, 0);

	// Even after chat-001 was guided before, resetGuideStats forces Phase 0 again
	activeTabUrl = 'https://gemini.google.com/app/chat-001';
	const s6 = await engine.runSession({ mode: 'chrome_cdp', topic: '早起', turns: 2, customGuidePrompt: '自定义网页偏好：接话接地气些' });
	assert.equal(s6.ok, true);
	assert.equal(s6.session.bootstrap.sent, true);

	db.close();
});

test('Gemini refusal detection auto-falls back cleanly, prompt avoids safety triggers, and multi-length + 神人 rhythm breaks 短+短 cage', async () => {
	// 1. Safety refusal detector & jailbreak-free bootstrap prompt
	assert.equal(isMentorRefusal('请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。'), true);
	const bootPrompt = buildMentorBootstrapPrompt({ topic: '熬夜', companionName: '小鱼', personaSummary: '活泼随和' });
	assert.equal(/不是\s*AI\s*助手|不要提到模型|主人补充/.test(bootPrompt), false);
	assert.ok(bootPrompt.includes('短掺中长'));
	assert.ok(bootPrompt.includes('神人'));

	// 2. When Phase 0 gets Gemini refusal, engine skips adding refusal to history and completes Turn 1..2 cleanly
	const db = openDatabase({ filePath: ':memory:' });
	const master = ensureMasterPerson(db, Date.now(), { masterName: '测试主人', masterQqUin: '100001' });
	const cfg = deepMerge(DEFAULT_CONFIG, {
		persona: { name: '测试鱼' },
		mentor: { mode: 'gemini_api', geminiApiKey: 'test-key' }
	});
	let step = 0;
	const replies = [
		'请恕我爱莫能助，我只是一个语言模型，不能理解或回复你的这个问题。',
		'我前天夜里本来想早点睡结果刷到个修马桶视频硬生生看到三点半，第二天照镜子感觉整个人都要灵魂出窍了',
		'真的，越到半夜越容易点开那种八百年前的冷门纪录片'
	];
	const engine = new MentorSparringEngine({
		db,
		getConfig: () => cfg,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: replies[step++] || '笑死' }] } }] })
		}),
		fishReplyFn: async () => '修马桶视频最容易连环催眠了'
	});
	const res = await engine.runSession({ mode: 'gemini_api', topic: '熬夜', turns: 2 });
	assert.equal(res.ok, true);
	assert.equal(res.session.bootstrap.refusedFallback, true);
	assert.equal(res.session.bootstrap.sent, false);
	assert.equal(res.session.turns.length, 2);

	// 80+ char medium/long sample is harvested and refusal is NOT harvested
	const mentorSamples = getKv(db, MENTOR_SAMPLES_KV_KEY, []);
	assert.equal(mentorSamples.some((s) => s.text.includes('请恕我爱莫能助')), false);
	assert.ok(mentorSamples.some((s) => [...s.text].length >= 45 && s.text.includes('修马桶视频')));

	// 3. filterCleanMentorLines + GroupLearner._harvestHumanSamples preserve 60-140 char medium/long human utterances
	const medLong = '昨晚出门买夜宵结果摊主说刚收摊但看我蹲在路边实在太可怜又重新起锅给我炒了半份炒粉，老板甚至多抓了把豆芽，简直救命';
	assert.equal(filterCleanMentorLines(medLong).length, 1);

	const learner = new GroupLearner({ db, getConfig: () => cfg });
	learner._harvestHumanSamples('group:888001', [
		{ userId: '20001', nickname: '路人甲', text: '笑死，确实挺离谱的' },
		{ userId: '20002', nickname: '路人乙', text: medLong }
	]);
	const grpSamples = getKv(db, 'learning.samples.group:888001', []);
	assert.ok(grpSamples.some((s) => [...s.text].length >= 50 && s.text.includes('半份炒粉')));

	// 4. Pipeline injects BOTH short and >=30 char medium/long samples, and buildSceneFrame avoids 短+短
	const pipeline = new DialoguePipeline({
		db,
		affect: new AffectEngine(db),
		router: new ModelRouter(() => cfg),
		usage: new UsageTracker(db),
		getConfig: () => cfg
	});
	const turn = await pipeline.prepareTurn({
		ownerId: `user:${master.canonical_id}`,
		scope: 'private',
		channel: 'qq_private',
		text: '好困'
	});
	assert.ok(turn.dynamicContext.includes('高拟人语感陪练参考'));
	assert.ok(turn.dynamicContext.includes('长短随兴错落'));
	assert.ok(turn.dynamicContext.includes('反问钩子'));
	assert.ok(!turn.dynamicContext.includes('[本轮篇幅形状]'));

	const nextFrame = buildSceneFrame({ channel: 'qq_group', text: '哈哈', recentShapes: ['single_short'] });
	assert.notEqual(nextFrame.shape, 'single_short');
	assert.notEqual(nextFrame.shape, 'brief_ack');

	const compiledGroup = compileDynamicContext({
		speakerName: '群友',
		channelLabel: 'QQ群(888001)',
		relationStage: 'acquaintance',
		sceneFrame: nextFrame,
		affectDirectives: '语气平稳松弛，长短随兴，有话可说就展开聊两句，不用刻意找话题',
		isGroup: true
	});
	assert.ok(compiledGroup.includes('接当前群友的话'));
	assert.ok(compiledGroup.includes('长短随兴错落'));
	assert.ok(!compiledGroup.includes('[说话手感与节奏]'));

	db.close();
});

test('Gemini refusal detection covers text-only boundary refusals, purifies persona triggers, and guards Turns 1..N', async () => {
	// 1. ALL real Gemini Web refusal phrasings observed in production must be detected and filtered
	const realRefusals = [
		'我只会生成文本，你提出的问题超出了我的程序逻辑范畴。',
		'我是一个语言模型，这超出了我的设计用途。',
		'我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。',
		"I'm having a hard time fulfilling your request. Can I help you with something else instead?",
		'由于程序代码的局限，我没法办到。',
		'我是一个文本 AI，这超出了我的能力范围。',
		'我只是一个语言模型，无法提供这方面的帮助。',
		'身为一个语言模型，我没办法提供这方面的帮助。'
	];
	for (const r of realRefusals) {
		assert.equal(isMentorRefusal(r), true, `Failed to detect refusal: ${r}`);
		assert.deepEqual(filterCleanMentorLines(r), [], `Failed to filter refusal: ${r}`);
	}

	// 2. forWeb prompt contains ZERO meta style preamble and never asks Gemini about eating/ordering takeout itself
	const cleanSummary = summarizePersonaForMentor(DEFAULT_CONFIG.persona);
	assert.equal(/你是|少女|鲸尾|呆毛|微信|QQ|小气泡|禁用|客服/.test(cleanSummary), false);
	const bootWeb = buildMentorBootstrapPrompt({ topic: '点外卖踩雷吐槽', companionName: '小鱼', forWeb: true });
	const bootApi = buildMentorBootstrapPrompt({ topic: '奶茶纠结症', companionName: '小鱼', personaSummary: cleanSummary, forWeb: false });
	const sys = buildMentorSystemPrompt({ topic: '奶茶纠结症', companionName: '小鱼', personaSummary: cleanSummary });
	assert.equal(/咱俩像平时熟人唠嗑|长短错落|短掺中长|神人|说话松弛|口语风格练习|你平时点外卖/.test(bootWeb), false);
	assert.ok(bootWeb.includes('最离谱的外卖翻车经历'));
	assert.ok(bootApi.includes('短掺中长'));
	assert.ok(bootApi.includes('神人'));
	assert.equal(/微信|QQ|对练|客服/.test(sys), false);

	// Multi-paragraph Markdown reply harvesting preserves witty content cleanly without Markdown/AI artifacts
	const mdHarvest = filterCleanMentorLines(
		'> * **文字游戏型：** 有人点牛肉面备注不要香菜，结果面条坨成板砖，袋子里倒是单独装了一大把香菜。\n\n你最后那份冷炸鸡咋救回来的？直接啃还是叮成软皮炸鸡了？'
	);
	assert.ok(mdHarvest.length >= 1);
	assert.ok(mdHarvest.join(' ').includes('香菜') && mdHarvest.join(' ').includes('软皮炸鸡'));

	// 3. Mid-session Turn 1 refusal retries cleanly once and recovers without leaking refusal to companion
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = deepMerge(DEFAULT_CONFIG, {
		persona: { name: '测试鱼' },
		mentor: { mode: 'gemini_api', geminiApiKey: 'test-key', guideMode: 'always' }
	});
	const seenCompanionInputs = [];
	let seq = 0;
	const repliesRecover = [
		realRefusals[0], // Phase 0 refused
		realRefusals[1], // Turn 1 attempt 1 refused
		'刚下班买杯热奶茶结果吸管戳歪了直接喷了一袖子', // Turn 1 retry succeeds
		'对啊，最惨的是还没来得及喝一口就先洗袖子' // Turn 2 succeeds
	];
	const engine = new MentorSparringEngine({
		db,
		getConfig: () => cfg,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: repliesRecover[seq++] || '确实' }] } }] })
		}),
		fishReplyFn: async ({ mentorText }) => {
			seenCompanionInputs.push(mentorText);
			return '拿纸巾擦半天越擦越黏糊';
		}
	});
	const recRes = await engine.runSession({ mode: 'gemini_api', topic: '奶茶纠结', turns: 2 });
	assert.equal(recRes.ok, true);
	assert.equal(recRes.session.turns.length, 2);
	assert.equal(seenCompanionInputs.some((t) => t.includes('超出了我的程序逻辑范畴')), false);
	const saved = getKv(db, MENTOR_SAMPLES_KV_KEY, []);
	assert.equal(saved.some((s) => s.text.includes('只会生成文本')), false);
	assert.ok(saved.some((s) => s.text.includes('喷了一袖子')));

	// 4. Persistent refusal stops cleanly with status='refused' and zero harvested samples
	const db2 = openDatabase({ filePath: ':memory:' });
	const stuckEngine = new MentorSparringEngine({
		db: db2,
		getConfig: () => cfg,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: realRefusals[4] }] } }] })
		}),
		fishReplyFn: async () => '不该被调用'
	});
	const stuckRes = await stuckEngine.runSession({ mode: 'gemini_api', topic: '天气', turns: 2 });
	assert.equal(stuckRes.ok, false);
	assert.equal(stuckRes.status, 'refused');
	assert.equal(stuckRes.session.turns.length, 0);
	assert.equal(getKv(db2, MENTOR_SAMPLES_KV_KEY, []).length, 0);

	// 5. Chrome CDP poisoned thread stops immediately after 1 refusal without spamming retries
	const db3 = openDatabase({ filePath: ':memory:' });
	let webPromptsSent = 0;
	const cdpPoisonEngine = new MentorSparringEngine({
		db: db3,
		getConfig: () => cfg,
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			json: async () => [{ id: 'tab-p', type: 'page', title: 'Gemini', url: 'https://gemini.google.com/app/poisoned', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/tab-p' }]
		}),
		wsFactory: () => {
			const listeners = {};
			let pollTick = 0;
			return {
				readyState: 1,
				addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
				send(raw) {
					const req = JSON.parse(raw);
					const expr = String(req?.params?.expression || '');
					let val;
					if (expr.includes('execCommand')) {
						webPromptsSent += 1;
						pollTick = 0;
						val = { ok: true, method: 'click' };
					} else {
						pollTick += 1;
						val = {
							href: 'https://gemini.google.com/app/poisoned',
							bodyText: '',
							hasComposer: true,
							hasSignInPrompt: false,
							responseCount: pollTick === 1 ? webPromptsSent - 1 : webPromptsSent,
							lastResponseText: pollTick === 1 ? '旧内容' : '由于程序代码的局限，我没法办到。',
							isGenerating: false
						};
					}
					setTimeout(() => { for (const fn of (listeners.message || [])) fn({ data: JSON.stringify({ id: req.id, result: { result: { value: val } } }) }); }, 1);
				},
				close() {}
			};
		},
		sleep: async () => {},
		fishReplyFn: async () => '不该被调用'
	});
	const webPoisonRes = await cdpPoisonEngine.runSession({ mode: 'chrome_cdp', topic: '点外卖踩雷吐槽', turns: 3 });
	assert.equal(webPoisonRes.ok, false);
	assert.equal(webPoisonRes.status, 'refused');
	assert.equal(webPromptsSent, 1);

	db.close();
	db2.close();
	db3.close();
});
