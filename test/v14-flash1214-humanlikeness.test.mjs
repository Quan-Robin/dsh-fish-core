/**
 * v14-flash1214-humanlikeness.test.mjs —— 覆盖：
 * 1. 全栈 deepseek-flash (1214) 默认路由 + 显式 v4p 兼容 + 2-bucket windDown 路由；
 * 2. 对抗 DSH 底层 coding-agent 提示词（遮蔽 3 段 + 过滤正文 + companion 预设优先）；
 * 3. 对抗/改善对话压缩（保留 KV 前缀的中文关系压缩改写 + llm/stream 拦截 + 2 轮衔接锚点）；
 * 4. 专用工作区（命名/自动归属）+ QQ 群/私聊/桌面端会话命名与用户手动重命名保护；
 * 5. 日级固定 L1 游标、纯闲聊规则精简、可逆收尾、跨轮提醒能力边界、全类别表情池轮转与 S10 引号反驳放行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter } from '../lib/models/router.js';
import {
	COMPANION_PRESET_ID,
	MASTER_COMPANION_PRESET_ID,
	CODING_TOOL_NAME_RE,
	HOST_CODING_PROMPT_RE,
	formatCompanionSessionTitle,
	isAutoManagedCompanionTitle,
	isSameDirectory,
	mountCompanionAgent,
	selectSafePresetId
} from '../lib/host/adapter.js';
import {
	COMPACTION_POST_ANCHOR_HINT,
	buildCompanionCompactionInstruction,
	rewriteCompactionStreamOptions
} from '../lib/host/compactor.js';
import { buildStaticPersona, updateWindDownState } from '../lib/scene/compiler.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { openDatabase, setKv } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import {
	StickerPackStore,
	expandStickerCategoryTags,
	extractStickerTagDirective
} from '../lib/media/stickers.js';
import { scoreSlop } from '../lib/expression/slop-gate.js';
import { apply as applyPlugin } from '../lib/index.js';

function createFakeHostCtx({ dataDir }) {
	const listeners = new Map();
	const effects = [];
	const workspaces = new Map();
	const presetList = [];
	const streamCalls = [];
	let sessionSeq = 0;

	const on = (event, fn) => {
		const list = listeners.get(event) ?? [];
		list.push(fn);
		listeners.set(event, list);
		return () => {
			const idx = list.indexOf(fn);
			if (idx >= 0) list.splice(idx, 1);
		};
	};
	const emit = async (event, ...args) => {
		const list = listeners.get(event) ?? [];
		for (const fn of list) await fn(...args);
	};
	const runStreamWaterfall = (options, finalFn) => {
		const list = listeners.get('llm/stream') ?? [];
		let idx = 0;
		const next = () => {
			if (idx >= list.length) return finalFn(options);
			const fn = list[idx++];
			return fn(options, next);
		};
		return next();
	};

	const titleMap = new WeakMap();
	const sessionTitle = {
		get: (session) => titleMap.get(session) ?? null,
		rename: (session, title) => {
			const snap = { title, source: { kind: 'user' }, eventSeq: 1, updatedAt: Date.now() };
			titleMap.set(session, snap);
			return snap;
		}
	};
	const workspaceRegistry = {
		list: () => [...workspaces.values()],
		create: async (dir, title) => {
			if (workspaces.has(dir)) return workspaces.get(dir);
			const ws = {
				id: `ws_${workspaces.size + 1}`,
				path: dir,
				title: 'workspace', // 模拟宿主默认用目录末段名 workspace 创建
				attached: [],
				async setTitle(nextTitle) { this.title = nextTitle; },
				async attachSession(sid) { if (!this.attached.includes(sid)) this.attached.push(sid); }
			};
			workspaces.set(dir, ws);
			void title;
			return ws;
		}
	};
	const agentPresets = {
		list: async () => presetList,
		register: async (def) => { presetList.push(def); return () => {}; },
		mount: async () => {},
		presetForSession: (session) => session?.header?.meta?.agentPreset ?? null,
		composedPreset: () => null
	};
	const liveAgents = new Map();
	let registeredRouteHandler = null;
	const agentHooks = new Map();
	const agents = {
		get: (id) => liveAgents.get(id) ?? null,
		list: () => [...liveAgents.values()],
		create: async ({ sessionId, meta, agentOptions, setup }) => {
			const id = sessionId || `sess_${++sessionSeq}`;
			const session = { id, header: { id, cwd: meta?.cwd || dataDir, meta: meta || {} } };
			const hooks = { listeners: new Map(), contexts: [] };
			agentHooks.set(id, hooks);
			const agentCtx = {
				systemPrompt: {
					section: () => () => {},
					context: (def) => { hooks.contexts.push(def); return () => {}; },
					suppressRuntimeContext: () => {},
					getSectionOrder: () => 0
				},
				tools: { restrict: () => () => {}, guard: () => () => {}, getAll: () => [] },
				on: (ev, fn) => {
					const arr = hooks.listeners.get(ev) ?? [];
					arr.push(fn);
					hooks.listeners.set(ev, arr);
					return () => {};
				},
				effect: () => {}
			};
			const agent = {
				id,
				session,
				ctx: agentCtx,
				options: agentOptions,
				model: { current: () => agentOptions, select: async () => {} },
				followup: async () => {}
			};
			liveAgents.set(id, agent);
			await setup?.(agentCtx, agent);
			return { agent, dispose: () => liveAgents.delete(id) };
		}
	};
	const llm = {
		listProviders: () => [{ id: 'deepseek', models: ['deepseek-flash', 'deepseek-v4-pro'] }],
		stream: (options) => runStreamWaterfall(options, async function* (finalOpts) {
			streamCalls.push(finalOpts);
			yield { type: 'text-delta', text: 'ok' };
			yield { type: 'finish', reason: 'stop' };
		})
	};

	const services = {
		webServer: {
			register: ({ handler }) => {
				registeredRouteHandler = handler;
				return () => {};
			}
		},
		tools: { register: () => () => {} },
		systemPrompt: { section: () => () => {}, context: () => () => {} },
		llm,
		agents,
		workspaceRegistry,
		sessionTitle,
		agentPresets,
		sessions: { get: (id) => liveAgents.get(id)?.session ?? null }
	};

	const ctx = {
		...services,
		get: (k) => services[k] ?? null,
		on,
		emit,
		effect: (fn) => { const d = fn(); if (typeof d === 'function') effects.push(d); },
		logger: { info: () => {}, warn: () => {}, error: () => {} }
	};
	return {
		ctx,
		listeners,
		workspaces,
		presetList,
		streamCalls,
		titleMap,
		liveAgents,
		agentHooks,
		getRouteHandler: () => registeredRouteHandler,
		dispose: () => { for (const fn of effects.splice(0)) { try { fn(); } catch {} } }
	};
}

test('1. 全栈 deepseek-flash (1214) 默认路由、显式 v4p 兼容与 2-bucket windDown 路由', () => {
	assert.equal(DEFAULT_CONFIG.models.privateModel, 'deepseek-flash');
	assert.equal(DEFAULT_CONFIG.learning.deepLearning.usePro, false);
	assert.equal(DEFAULT_CONFIG.workspace.enabled, true);

	const cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);
	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'dsh' }).model, 'deepseek-flash');
	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'qq_private' }).model, 'deepseek-flash');
	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'qq_group' }).model, 'deepseek-flash');
	assert.equal(router.selectRoute({ taskType: 'deep_learn' }).model, 'deepseek-flash');

	const wdRoute = router.selectRoute({ taskType: 'chat', channel: 'qq_private', windDown: true });
	assert.equal(wdRoute.model, 'deepseek-flash');
	assert.equal(wdRoute.reasoningEffort, 'off');

	// 当 privateModel === flashModel 时，显式 usePro=true 仍应选中 deepseek-v4-pro，且冷却时回退 flash
	cfg.learning.deepLearning.usePro = true;
	assert.equal(router.selectRoute({ taskType: 'deep_learn' }).model, 'deepseek-v4-pro');
	router.markFailure('deepseek-v4-pro', 60_000);
	assert.equal(router.selectRoute({ taskType: 'deep_learn' }).model, 'deepseek-flash');
});

test('2. 对抗 DSH 底层 coding-agent 提示词、遮蔽三段与 fish-core-companion 预设', async () => {
	const allPresets = [{ id: 'chat' }, { id: 'standard' }, { id: COMPANION_PRESET_ID }, { id: MASTER_COMPANION_PRESET_ID }];
	assert.equal(selectSafePresetId(allPresets), COMPANION_PRESET_ID);
	assert.equal(selectSafePresetId(allPresets, { preferMaster: true }), MASTER_COMPANION_PRESET_ID);
	assert.equal(selectSafePresetId(allPresets, { preferHostTools: true }), MASTER_COMPANION_PRESET_ID);
	assert.ok(CODING_TOOL_NAME_RE.test('bash'));
	assert.ok(CODING_TOOL_NAME_RE.test('pwsh'));
	assert.ok(CODING_TOOL_NAME_RE.test('apply_patch'));
	assert.ok(CODING_TOOL_NAME_RE.test('subagent'));
	assert.ok(!CODING_TOOL_NAME_RE.test('web_search'));
	assert.ok(!CODING_TOOL_NAME_RE.test('read_image'));
	assert.ok(!CODING_TOOL_NAME_RE.test('schedule_create'));
	assert.ok(HOST_CODING_PROMPT_RE.test('You are a coding agent powered by the deepseek-flash model.'));
	assert.ok(HOST_CODING_PROMPT_RE.test('You are an AI agent powered by DeepSeek Harness.'));
	assert.ok(HOST_CODING_PROMPT_RE.test('该助手为DeepSeek，由深度求索公司创造。'));

	const patchText = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
	assert.ok(patchText.includes('id: preset-fish-core-master-companion'));
	assert.ok(patchText.includes('id: fish-core-master-companion'));
	assert.ok(patchText.includes('id: preset-fish-core-companion'));
	assert.ok(patchText.includes('id: fish-core-companion'));
	assert.ok(patchText.includes('@deepseek-ai/dsh-tool-web'));
	assert.ok(patchText.includes('@deepseek-ai/dsh-tool-fs'));
	assert.ok(patchText.includes('@deepseek-ai/dsh-tool-schedule'));
	assert.ok(patchText.includes('@deepseek-ai/dsh-tool-document'));
	assert.ok(patchText.includes('@deepseek-ai/dsh-tool-present'));
	assert.ok(patchText.includes('@deepseek-ai/dsh-tool-todo'));
	assert.ok(patchText.includes('@deepseek-ai/dsh-tool-ask-user'));
	assert.ok(patchText.includes('readImage: true'));
	for (const forbidden of ['dsh-tool-bash', 'dsh-tool-pwsh', 'dsh-tool-fs-search', 'dsh-plan-mode', 'dsh-tool-subagent', 'dsh-tool-cordis', 'write: true', 'edit: true']) {
		assert.ok(!patchText.includes(forbidden), `companion presets must not expose ${forbidden}`);
	}
	assert.ok(!patchText.includes('{{model}}'));

	const shadowed = [];
	const listeners = new Map();
	const fakeCtx = {
		systemPrompt: {
			getSectionOrder: (k) => ({ HARNESS_IDENTITY: -1000, DEPLOYMENT_PERSONA_PREFIX: 0, DEPLOYMENT_PERSONA_SUFFIX: 10200 })[k] ?? 0,
			section: (def) => { shadowed.push(def.name); return () => {}; },
			context: () => () => {},
			suppressRuntimeContext: () => {}
		},
		tools: { restrict: () => () => {}, guard: () => () => {}, getAll: () => [] },
		on: (ev, fn) => {
			const arr = listeners.get(ev) ?? [];
			arr.push(fn);
			listeners.set(ev, arr);
			return () => {};
		}
	};

	mountCompanionAgent(fakeCtx, {
		staticPersonaText: buildStaticPersona(DEFAULT_CONFIG.persona),
		getDynamicBlock: () => 'dyn',
		allowedToolNames: ['fish_recall'],
		shadowDeploymentPersona: true
	});
	assert.ok(shadowed.includes('harness:identity'));
	assert.ok(shadowed.includes('deployment:persona-prefix'));
	assert.ok(shadowed.includes('deployment:persona-suffix'));

	const assemble = listeners.get('system-prompt/assemble')[0];
	const out = await assemble(null, null, async () => ({
		sections: [
			{ name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
			{ name: 'custom:leaked', text: 'You are a coding agent powered by the deepseek-flash model.' },
			{ name: 'latest-reminder', text: 'Remember tool rules.' },
			{ name: 'fish-core:persona', text: '我是小鱼' }
		]
	}));
	assert.deepEqual(out.sections.map((s) => s.name), ['fish-core:persona']);

	const preStep = listeners.get('agent/pre-step')[0];
	const stepOut = await preStep({}, async () => ({
		messages: [
			{ source: { kind: 'latest-reminder' }, content: [] },
			{ source: { kind: 'working-directory-context' }, content: [] },
			{ source: { kind: 'user' }, content: [] }
		]
	}));
	assert.deepEqual(stepOut.messages.map((m) => m.source.kind), ['user']);

	// 主人会话开启 blockCodingTools 时：拦截编程/终端工具，但放行基础工具（web_search/read/read_image/schedule/document/present/todo）
	const mGuards = [];
	const mListeners = new Map();
	const masterCtx = {
		systemPrompt: {
			getSectionOrder: () => 0,
			section: () => () => {},
			context: () => () => {},
			suppressRuntimeContext: () => {}
		},
		tools: { restrict: () => () => {}, guard: (fn) => { mGuards.push(fn); return () => {}; }, getAll: () => [] },
		on: (ev, fn) => {
			const arr = mListeners.get(ev) ?? [];
			arr.push(fn);
			mListeners.set(ev, arr);
			return () => {};
		}
	};
	mountCompanionAgent(masterCtx, {
		staticPersonaText: '小鱼',
		getDynamicBlock: () => 'dyn',
		allowedToolNames: ['fish_recall'],
		allowHostTools: true,
		isMasterTurn: () => true,
		blockCodingTools: true
	});
	for (const blocked of ['bash', 'pwsh', 'ops_bash', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'subagent']) {
		assert.match(String(mGuards[0]({ name: blocked }) || ''), /禁止编程\/终端工具/);
	}
	for (const allowed of ['web_search', 'read', 'read_image', 'schedule_create', 'document_read', 'present', 'todo_write', 'fish_recall']) {
		assert.equal(mGuards[0]({ name: allowed }), undefined, `master session should allow basic tool ${allowed}`);
	}
	const mAssemble = mListeners.get('system-prompt/assemble')[0];
	const mOut = await mAssemble(null, null, async () => ({
		sections: [
			{ name: 'tool:bash', text: 'bash' },
			{ name: 'tool:edit', text: 'edit' },
			{ name: 'tool:web_search', text: 'web' },
			{ name: 'tool:read', text: 'read' },
			{ name: 'tool:schedule_create', text: 'schedule' },
			{ name: 'fish-core:persona', text: '小鱼' }
		]
	}));
	assert.deepEqual(mOut.sections.map((s) => s.name), ['tool:web_search', 'tool:read', 'tool:schedule_create', 'fish-core:persona']);
	const mPreExec = mListeners.get('tools/pre-execute')[0];
	assert.equal((await mPreExec({ name: 'bash' }, async () => ({ kind: 'allow' }))).kind, 'deny');
	assert.equal((await mPreExec({ name: 'web_search' }, async () => ({ kind: 'allow' }))).kind, 'allow');
});

test('3. 中文关系压缩改写严格保留 KV 前缀，插件生命周期接入 llm/stream 拦截与 2 轮衔接锚点', async () => {
	const prefixMsg0 = { role: 'system', content: [{ type: 'text', text: '我是小鱼' }] };
	const prefixMsg1 = { role: 'user', content: [{ type: 'text', text: '昨晚没睡好' }] };
	const origOpts = {
		provider: 'deepseek',
		model: 'deepseek-flash',
		purpose: 'compaction',
		sessionId: 'sess-comp-1',
		messages: [prefixMsg0, prefixMsg1, { role: 'user', content: [{ type: 'text', text: 'You are performing a CONTEXT CHECKPOINT COMPACTION.' }] }]
	};
	const rw = rewriteCompactionStreamOptions(origOpts, { personaName: '小鱼', speakerName: '主人', relationStage: 'close' });
	assert.equal(rw.rewritten, true);
	assert.equal(rw.options.messages[0], prefixMsg0);
	assert.equal(rw.options.messages[1], prefixMsg1);
	assert.ok(rw.options.messages[2].content[0].text.includes('【事实与已纠正信息】'));
	assert.ok(rw.options.messages[2].content[0].text.includes('【关系温度与高情感原话】'));
	assert.ok(!rw.options.messages[2].content[0].text.includes('CONTEXT CHECKPOINT COMPACTION'));
	assert.equal(rewriteCompactionStreamOptions({ ...origOpts, purpose: 'chat' }).rewritten, false);
	assert.ok(buildCompanionCompactionInstruction().includes('简体中文'));

	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-v14-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	const prevNoSpawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_DATA_DIR = tmpDir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';
	const host = createFakeHostCtx({ dataDir: tmpDir });
	try {
		const applyRet = await applyPlugin(host.ctx);
		assert.equal(applyRet, undefined);
		await new Promise((r) => setTimeout(r, 30));

		// 验证专用工作区自动创建且从默认 'workspace' 升级为中文标题
		const wsDir = join(tmpDir, 'workspace');
		assert.equal(host.workspaces.has(wsDir), true);
		assert.equal(host.workspaces.get(wsDir).title, '小鱼陪伴空间');

		// 验证两个 companion 预设均已兜底注册
		assert.ok(host.presetList.some((p) => p.id === COMPANION_PRESET_ID));
		assert.ok(host.presetList.some((p) => p.id === MASTER_COMPANION_PRESET_ID));

		// 验证桌面会话落入专用工作区时自动纳管 + 纯对象名命名 + 挂工作区
		const createdHandle = await host.ctx.agents.create({
			sessionId: 'dsh-ws-1',
			meta: { cwd: wsDir, agentPreset: 'standard' },
			agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
			setup: async () => {}
		});
		await host.ctx.emit('agent/created', { agent: createdHandle.agent });
		await new Promise((r) => setTimeout(r, 30));
		assert.ok(host.workspaces.get(wsDir).attached.includes('dsh-ws-1'));
		assert.equal(host.titleMap.get(createdHandle.agent.session)?.title, '小鱼');

		// 通过 /vault/sessions 确认已自动写入 her_sessions
		const handler = host.getRouteHandler();
		assert.ok(typeof handler === 'function');
		const vaultRes = await new Promise((resolve) => {
			let statusCode = 200;
			let body = '';
			const res = {
				headersSent: false,
				writeHead(code) { statusCode = code; this.headersSent = true; },
				setHeader() {},
				end(chunk) { body += chunk ? String(chunk) : ''; resolve({ statusCode, json: JSON.parse(body || '{}') }); }
			};
			handler({ method: 'GET', url: '/api/plugins/fish-core/vault/sessions', headers: { host: '127.0.0.1' } }, res);
		});
		assert.equal(vaultRes.statusCode, 200);
		assert.ok((vaultRes.json.activeSessions || []).some((s) => s.session_id === 'dsh-ws-1'));

		// 伴侣会话压缩被改写为中文；非伴侣会话压缩原样放行
		for await (const _c of host.ctx.llm.stream({ ...origOpts, sessionId: 'dsh-ws-1' })) { /* drain */ }
		for await (const _c of host.ctx.llm.stream({ ...origOpts, sessionId: 'ordinary-code-sess' })) { /* drain */ }
		assert.equal(host.streamCalls.length, 2);
		assert.ok(host.streamCalls[0].messages[2].content[0].text.includes('【事实与已纠正信息】'));
		assert.ok(host.streamCalls[1].messages[2].content[0].text.includes('CONTEXT CHECKPOINT COMPACTION'));

		// compaction/summary 共享计数严格生效 2 轮（不会因双 key 触发 4 轮）
		await host.ctx.emit('session/event', 'dsh-ws-1', { type: 'compaction/summary', data: {} });
		const hooks = host.agentHooks.get('dsh-ws-1');
		const dynCtx = hooks.contexts.find((c) => c.name === 'fish-core:dynamic');
		const fireTurn = async (text) => {
			for (const fn of hooks.listeners.get('turn/start') ?? []) await fn({ text });
			const out = String(dynCtx.text() ?? '');
			for (const fn of hooks.listeners.get('turn/end') ?? []) await fn({ projectedText: '好呀' });
			return out;
		};
		const t1 = await fireTurn('刚才说到哪了');
		assert.equal(host.titleMap.get(createdHandle.agent.session)?.title, '小鱼', 'same counterpart title stays immutable across turns');
		const t2 = await fireTurn('那明天吃啥');
		const t3 = await fireTurn('周末想出去走走');
		const t4 = await fireTurn('晚上早点休息');
		assert.ok(t1.includes(COMPACTION_POST_ANCHOR_HINT));
		assert.ok(t2.includes(COMPACTION_POST_ANCHOR_HINT));
		assert.ok(!t3.includes(COMPACTION_POST_ANCHOR_HINT));
		assert.ok(!t4.includes(COMPACTION_POST_ANCHOR_HINT));

		// 用户手动改名后也不应被覆盖
		host.ctx.sessionTitle.rename(createdHandle.agent.session, '周末旅行计划');
		await fireTurn('再确认下周日行程');
		assert.equal(host.titleMap.get(createdHandle.agent.session)?.title, '周末旅行计划');
	} finally {
		host.dispose();
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		if (prevNoSpawn === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prevNoSpawn;
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('4. 纯对象名标题规则、同对象不改名保护与路径归一化', () => {
	assert.equal(formatCompanionSessionTitle({ isGroup: true, groupId: '123456', groupName: '摸鱼小分队' }), '摸鱼小分队');
	assert.equal(formatCompanionSessionTitle({ isGroup: true, groupId: '123456', groupName: '' }), '123456');
	const longTitle = formatCompanionSessionTitle({ isGroup: true, groupId: '9876543210', groupName: '这是一个非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常长的群名' });
	assert.ok(Array.from(longTitle).length <= 48);
	assert.equal(formatCompanionSessionTitle({ channelId: 'private:10001', isMaster: true, person: { display_name: '阿明' } }), '阿明');
	assert.equal(formatCompanionSessionTitle({ channelId: 'private:20002', isMaster: false, person: { display_name: '小李' } }), '小李');
	assert.equal(formatCompanionSessionTitle({ channelId: 'private:30003', isMaster: false, person: null }), '30003');
	assert.equal(formatCompanionSessionTitle({ personaName: '小鱼' }), '小鱼');

	assert.equal(isAutoManagedCompanionTitle(''), true);
	assert.equal(isAutoManagedCompanionTitle('123456', { groupId: '123456' }), true);
	assert.equal(isAutoManagedCompanionTitle('30003', { uin: '30003' }), true);
	assert.equal(isAutoManagedCompanionTitle('QQ群 · 123456'), true);
	assert.equal(isAutoManagedCompanionTitle('摸鱼小分队', { groupId: '123456' }), false);
	assert.equal(isAutoManagedCompanionTitle('阿明', { uin: '10001' }), false);
	assert.equal(isAutoManagedCompanionTitle('小鱼'), false);
	assert.equal(isAutoManagedCompanionTitle('周末旅行计划'), false);

	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-path-'));
	try {
		assert.equal(isSameDirectory(tmpDir, `${tmpDir}/`), true);
		assert.equal(isSameDirectory(tmpDir, tmpdir()), false);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('5. L1 日级固定游标、纯闲聊规则精简、可逆收尾与跨轮提醒边界', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const nowTs = Date.parse('2026-12-19T15:00:00+08:00');
	const cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg, { now: () => nowTs });
	const affect = new AffectEngine(db, { now: () => nowTs });
	const pipeline = new DialoguePipeline({ db, affect, router, getConfig: () => cfg, now: () => nowTs });

	setKv(db, 'learning.samples.group:555', ['样本甲挺长的呀', '样本乙也不错呀', '样本丙挺有意思', '样本丁真好玩呀', '样本戊哈哈笑死'], nowTs);
	const g1 = await pipeline.prepareTurn({ ownerId: 'user:qq:1', scope: 'group', groupId: '555', channel: 'qq_group', text: '今天天气不错' });
	const g2 = await pipeline.prepareTurn({ ownerId: 'user:qq:2', scope: 'group', groupId: '555', channel: 'qq_group', text: '午饭吃什么好' });
	assert.equal(g1.l1Text, g2.l1Text, 'same-day group L1 samples must stay byte-identical');
	assert.equal(typeof g1.l2Text, 'string');
	assert.ok(!g1.l2Text.includes('[本轮注意]'), 'pure casual turn with 0 recalled memories prunes sampledRules');

	// 记忆命中时保留 targeted rules
	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '我养了一只叫布丁的柯基', keywords: '柯基 布丁', now: nowTs });
	const memTurn = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text: '我家柯基布丁今天又拆家了' });
	assert.ok(memTurn.l2Text.includes('[本轮注意]'));

	// 可逆收尾：连续 2 次低能量应答触发 off + brief_ack + 0 规则；短实质新消息/超时 30m 立刻复位；群聊不串台
	let st = updateWindDownState({ lowEnergyStreak: 0, active: false, updatedAt: nowTs }, '嗯', { now: nowTs });
	assert.equal(st.active, false);
	st = updateWindDownState(st, '好吧', { now: nowTs + 60_000 });
	assert.equal(st.active, true);
	assert.equal(updateWindDownState(st, '早安呀', { now: nowTs + 120_000 }).active, false);
	assert.equal(updateWindDownState(st, '在吗？', { now: nowTs + 120_000 }).active, false);
	assert.equal(updateWindDownState(st, '刚到家', { now: nowTs + 120_000 }).active, false);
	assert.equal(updateWindDownState(st, '嗯', { now: nowTs + 31 * 60_000 }).active, false);

	const gWd1 = await pipeline.prepareTurn({ ownerId: 'user:qq:1', scope: 'group', groupId: '555', channel: 'qq_group', text: '嗯' });
	const gWd2 = await pipeline.prepareTurn({ ownerId: 'user:qq:2', scope: 'group', groupId: '555', channel: 'qq_group', text: 'ok' });
	assert.equal(gWd1.windDownActive, false);
	assert.equal(gWd2.windDownActive, false);

	const wd1 = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text: '嗯' });
	assert.equal(wd1.windDownActive, false);
	const wd2 = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text: '哦' });
	assert.equal(wd2.windDownActive, true);
	assert.equal(wd2.route.reasoningEffort, 'off');
	assert.equal(wd2.sceneFrame.shape, 'brief_ack');
	assert.ok(!wd2.l2Text.includes('[本轮注意]'), 'windDown turn should inject 0 sampled rules');
	const wdRebound = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text: '不对等等刚才那家烧烤店其实今晚还开着呢要不要聊聊' });
	assert.equal(wdRebound.windDownActive, false);
	assert.equal(wdRebound.route.reasoningEffort, 'high');

	// 跨轮提醒诚实边界（主人具备定时工具时不误触发；无定时工具持续 3 轮后自动撤掉）
	const rMaster = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', hasTools: false, canScheduleAlarm: true, text: '明早八点记得喊我起床' });
	assert.ok(!rMaster.l2Text.includes('[能力边界]'));
	const r1 = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', hasTools: false, canScheduleAlarm: false, text: '明早八点记得喊我起床' });
	const r2 = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', hasTools: false, canScheduleAlarm: false, text: '你真的能叫醒我吗' });
	const r3 = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', hasTools: false, canScheduleAlarm: false, text: '那好吧' });
	const r4 = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', hasTools: false, canScheduleAlarm: false, text: '昨天买的苹果还挺甜的' });
	assert.ok(r1.l2Text.includes('[能力边界]'));
	assert.ok(r2.l2Text.includes('[能力边界]'));
	assert.ok(r3.l2Text.includes('[能力边界]'));
	assert.ok(!r4.l2Text.includes('[能力边界]'));
	db.close();
});

test('6. 全类别表情包池公平抽取/去重、buildStaticPersona 长度约束与 S10 引号反驳放行', () => {
	const persona = buildStaticPersona(DEFAULT_CONFIG.persona);
	assert.ok([...persona].length <= 1280);
	assert.ok(persona.includes('不限于少数几个词'));

	const expanded = expandStickerCategoryTags('偷笑');
	assert.ok(expanded.includes('偷笑'));
	assert.ok(expanded.includes('笑死'));
	assert.ok(expanded.includes('开心'));
	const oneCharExpanded = expandStickerCategoryTags('笑');
	assert.ok(!oneCharExpanded.includes('委屈'));
	assert.ok(!oneCharExpanded.includes('苦笑'));

	const dir = extractStickerTagDirective('哈哈笑死 [表情包:偷笑] 再来一张 [表情包:坏笑]');
	assert.equal(dir.directive, '偷笑');
	assert.equal(dir.directiveCount, 2);
	assert.equal(dir.cleanedText, '哈哈笑死  再来一张');

	const stDir = mkdtempSync(join(tmpdir(), 'fish-stk-'));
	try {
		const dummyPng = Buffer.from('iVBORw0KGgo=', 'base64');
		const items = [
			{ id: 's1', file: 's1.png', title: '偷笑', tags: ['偷笑', '笑死'], emotions: ['playful'], safeInDistress: true },
			{ id: 's2', file: 's2.png', title: '大笑喵', tags: ['笑死', '开心'], emotions: ['playful'], safeInDistress: true },
			{ id: 's3', file: 's3.png', title: '坏笑狗', tags: ['坏笑', '偷笑'], emotions: ['playful'], safeInDistress: true },
			{ id: 's4', file: 's4.png', title: '乐了兔', tags: ['开心', '笑死'], emotions: ['playful'], safeInDistress: true }
		];
		for (const it of items) writeFileSync(join(stDir, it.file), dummyPng);
		writeFileSync(join(stDir, 'manifest.json'), JSON.stringify({ items }), 'utf8');

		const store = new StickerPackStore({ userDir: stDir, now: () => 1_700_000_000_000 });
		store.markSent('ch:1', 's1', 1_700_000_000_000 - 600_000, null, { directiveTag: '偷笑' });
		const pick = store.pickAutoSticker({
			channelId: 'ch:1',
			replyText: '笑死 [表情包:偷笑]',
			config: { enabled: true, autoSend: true, cooldownMinutes: 0, maxPerHour: 20 },
			now: 1_700_000_000_000,
			random: () => 0.1
		});
		assert.ok(pick?.sticker);
		assert.equal(pick.directiveTag, '偷笑');
		assert.notEqual(pick.sticker.title, '偷笑', 'consecutive same directiveTag rotates away from exact-title duplicate');
	} finally {
		rmSync(stDir, { recursive: true, force: true });
	}

	// S10 引号反驳放行 vs 真 AI 泄漏拦截
	assert.equal(scoreSlop('咱俩聊天哪会突然冒出个“作为语言模型”来扫兴').pass, true);
	assert.equal(scoreSlop('别学“作为 AI”这种话，听着好尬').pass, true);
	assert.equal(scoreSlop('我只是一个语言模型，不能理解你的感受').pass, false);
	assert.equal(scoreSlop('作为 AI，我无法回答这个问题').pass, false);
	assert.equal(scoreSlop('“作为 AI，我无法回答”').pass, false);
});
