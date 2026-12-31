import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { mountApiGate, resolveRouteAuthPolicy } from '../lib/host/gate.js';
import { mountCompanionAgent, selectSafePresetId } from '../lib/host/adapter.js';
import { candidateHostRoots } from '../lib/host/hostdeps.mjs';
import { ModelRouter } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { apply } from '../lib/index.js';
import { openDatabase } from '../lib/memory/db.js';
import { PERSONA_CREATOR_PRESET_ID } from '../lib/persona/presets.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function parseSemver(v) {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v).trim());
	if (!m) return null;
	return {
		major: Number(m[1]),
		minor: Number(m[2]),
		patch: Number(m[3]),
		pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
	};
}

function cmpSemver(a, b) {
	for (const k of ['major', 'minor', 'patch']) {
		if (a[k] !== b[k]) return a[k] - b[k];
	}
	if (a.pre.length === 0 && b.pre.length === 0) return 0;
	if (a.pre.length === 0) return 1;
	if (b.pre.length === 0) return -1;
	const len = Math.max(a.pre.length, b.pre.length);
	for (let i = 0; i < len; i++) {
		if (i >= a.pre.length) return -1;
		if (i >= b.pre.length) return 1;
		const x = a.pre[i];
		const y = b.pre[i];
		if (x === y) continue;
		const nx = typeof x === 'number';
		const ny = typeof y === 'number';
		if (nx && ny) return x - y;
		if (nx) return -1;
		if (ny) return 1;
		return x < y ? -1 : 1;
	}
	return 0;
}

function satisfiesSimpleRange(version, range) {
	const v = parseSemver(version);
	assert.ok(v, `invalid version ${version}`);
	return String(range).split('||').some((branch) => {
		const parts = branch.trim().split(/\s+/).filter(Boolean);
		if (parts.length === 0) return false;
		for (const part of parts) {
			const m = /^(>=|<=|>|<|=)?(.+)$/.exec(part);
			assert.ok(m, `invalid comparator ${part}`);
			const op = m[1] || '=';
			const target = parseSemver(m[2]);
			assert.ok(target, `invalid target ${m[2]}`);
			const c = cmpSemver(v, target);
			if (op === '>=' && !(c >= 0)) return false;
			if (op === '<=' && !(c <= 0)) return false;
			if (op === '>' && !(c > 0)) return false;
			if (op === '<' && !(c < 0)) return false;
			if (op === '=' && c !== 0) return false;
		}
		return true;
	});
}

test('DSH 0.3.0-rc.3 manifest, engines.dsh range, display locales, icon and cordis.patch.yml are valid', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
	const dshPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'dsh.plugin.json'), 'utf8'));
	const enLocale = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'locale', 'en.json'), 'utf8'));
	const zhLocale = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'locale', 'zh.json'), 'utf8'));
	const patchYml = fs.readFileSync(path.join(REPO_ROOT, 'cordis.patch.yml'), 'utf8');

	const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
	const release = /^## \[([^\]]+)\]/m.exec(changelog);
	assert.ok(release, '缺少最新版本的更新日志');
	assert.equal(pkg.version, release[1]);
	assert.equal(dshPlugin.version, pkg.version);
	assert.equal(pkg.engines?.dsh, '>=0.2.2-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0');
	assert.equal(pkg.dsh?.manifestVersion, 1);
	assert.equal(pkg.dsh?.category, 'identity');
	assert.equal(pkg.dsh?.compatibility?.dsh, '>=0.2.2-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0');
	assert.equal(dshPlugin.category, 'identity');
	assert.equal(dshPlugin.compatibility?.dsh, '>=0.2.2-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0');

	assert.equal(pkg.dsh?.client?.platform, 'web');
	assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-slots'));
	assert.equal(pkg.dsh.client.inject.includes('slots'), false);
	assert.equal(pkg.dsh.client.external.includes('@deepseek-ai/dsh-client-ui-primitives'), false);
	assert.equal(pkg.exports?.['./locale/*.json'], './locale/*.json');
	assert.equal(pkg.exports?.['./icon'], './assets/icon-180.png');
	assert.ok(pkg.files?.includes('locale'));

	assert.ok(pkg.icon);
	const iconStat = fs.statSync(path.join(REPO_ROOT, pkg.icon));
	assert.ok(iconStat.size > 0 && iconStat.size <= 256 * 1024);

	assert.ok(typeof enLocale.meta?.title === 'string' && enLocale.meta.title.length > 0);
	assert.ok(typeof enLocale.meta?.description === 'string' && enLocale.meta.description.length > 0);
	assert.ok(typeof zhLocale.meta?.title === 'string' && zhLocale.meta.title.length > 0);
	assert.ok(typeof zhLocale.meta?.description === 'string' && zhLocale.meta.description.length > 0);

	for (const okVer of ['0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.3', '0.3.0', '0.3.9', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.9']) {
		assert.equal(satisfiesSimpleRange(okVer, pkg.engines.dsh), true, `${okVer} should be accepted`);
	}
	for (const badVer of ['0.4.0-alpha.1', '0.5.0-alpha.1', '0.5.0']) {
		assert.equal(satisfiesSimpleRange(badVer, pkg.engines.dsh), false, `${badVer} should be rejected`);
	}

	assert.ok(patchYml.includes('preset-fish-core-persona-creator'));
	assert.ok(patchYml.includes('@deepseek-ai/dsh-working-directory-context'));
	assert.ok(patchYml.includes('required: false'));
});

test('WebServer auth policy opens only safe read-only diagnostic/asset GET routes and requires Peer elsewhere', () => {
	let registeredRoute = null;
	const fakeCtx = {
		webServer: {
			register(route) {
				registeredRoute = route;
				return () => {};
			}
		},
		effect: (fn) => fn()
	};
	mountApiGate(fakeCtx);
	assert.ok(registeredRoute);
	assert.equal(typeof registeredRoute.auth, 'function');

	for (const pathStr of ['/api/plugins/fish-core/health', '/api/plugins/fish-core/gate', '/api/plugins/fish-core/ui/panel.css', '/api/plugins/fish-core/stickers/image/whale-happy']) {
		assert.equal(resolveRouteAuthPolicy({ method: 'GET', url: new URL(`http://127.0.0.1:3000${pathStr}`) }), 'anonymous', pathStr);
		assert.equal(registeredRoute.auth({ method: 'GET', url: pathStr }), 'anonymous', pathStr);
	}
	for (const [method, pathStr] of [
		['GET', '/api/plugins/fish-core/status'],
		['GET', '/api/plugins/fish-core/config'],
		['POST', '/api/plugins/fish-core/config'],
		['POST', '/api/plugins/fish-core/health'],
		['GET', '/api/plugins/fish-core/inspector/memories'],
		['GET', '/api/plugins/fish-core/events/stream'],
		['GET', '/api/plugins/fish-core/overlay/pet'],
		['POST', '/api/plugins/fish-core/overlay/interact']
	]) {
		assert.equal(resolveRouteAuthPolicy({ method, url: new URL(`http://127.0.0.1:3000${pathStr}`) }), 'required', `${method} ${pathStr}`);
	}
});

test('DSH 0.3 adapter prevents dual-complete conflict, isolates CUA/document tools, and handles unknown inherited tools in restrict()', async () => {
	assert.equal(selectSafePresetId([{ id: 'tool-registry-ptc' }, { id: PERSONA_CREATOR_PRESET_ID }, { id: 'chat' }, { id: 'standard' }]), 'standard');
	assert.equal(selectSafePresetId([{ id: 'chat' }, { id: 'custom-companion' }]), 'custom-companion');

	const sections = [];
	const contexts = [];
	const guards = [];
	const listeners = new Map();
	const restrictAttempts = [];
	const disposedTokens = [];

	// 场景 A：tools.restrict 第一轮报 unknown inherited tool "fish_qq_action"，二次收敛成功
	const fakeAgentCtx = {
		tools: {
			restrict(spec) {
				restrictAttempts.push([...spec.allow]);
				if (spec.allow.includes('fish_qq_action')) {
					throw new Error('tools.restrict() names unknown inherited tool "fish_qq_action"; known inherited tools: fish_recall, fish_remember');
				}
				return () => disposedTokens.push('restrict');
			},
			guard(fn) {
				guards.push(fn);
				return () => disposedTokens.push('guard');
			}
		},
		systemPrompt: {
			getSectionOrder: (key) => (key === 'DEPLOYMENT_PERSONA_PREFIX' ? -20 : 0),
			section: (s) => { sections.push(s); return () => disposedTokens.push(`sec:${s.name}`); },
			context: (c) => { contexts.push(c); return () => disposedTokens.push(`ctx:${c.name}`); },
			suppressRuntimeContext: () => {}
		},
		on: (ev, handler) => {
			if (!listeners.has(ev)) listeners.set(ev, []);
			listeners.get(ev).push(handler);
			return () => disposedTokens.push(`on:${ev}`);
		}
	};

	const mounted = mountCompanionAgent(fakeAgentCtx, {
		staticPersonaText: '小鱼静态人格',
		getDynamicBlock: () => '动态上下文',
		allowedToolNames: ['fish_remember', 'fish_recall', 'fish_qq_action'],
		masterOnlyWriteTools: ['fish_remember'],
		isMasterTurn: () => false,
		shadowDeploymentPersona: true
	});

	assert.equal(sections.length, 4);
	assert.equal(sections[0].name, 'harness:identity');
	assert.equal(sections[0].complete, false);
	assert.equal(sections[0].order, 0);
	assert.equal(sections[1].name, 'deployment:persona-prefix');
	assert.equal(sections[1].complete, false);
	assert.equal(sections[1].order, -20);
	assert.equal(sections[2].name, 'deployment:persona-suffix');
	assert.equal(sections[2].complete, false);
	assert.equal(sections[2].order, 0);
	assert.equal(sections[3].name, 'fish-core:persona');
	assert.equal(sections[3].complete, true);

	assert.equal(restrictAttempts.length, 2);
	assert.deepEqual(restrictAttempts[1], ['fish_recall', 'fish_remember']);

	assert.equal(guards.length, 1);
	for (const blockedTool of ['cua', 'cua_run_code', 'bash', 'pwsh', 'apply_patch', 'document_convert']) {
		const denial = guards[0]({ name: blockedTool });
		assert.equal(typeof denial, 'string');
		assert.ok(denial.includes(blockedTool));
	}
	assert.ok(guards[0]({ name: 'fish_remember' })?.includes('非主人对话禁止修改长期记忆'));
	assert.equal(guards[0]({ name: 'fish_recall' }), undefined);

	const assemble = listeners.get('system-prompt/assemble')[0];
	const assembled = await assemble(null, null, async () => ({
		sections: [
			{ name: 'harness:identity', text: 'id' },
			{ name: 'computer-use:dsh-cua', text: 'cua' },
			{ name: 'working-directory:current', text: 'cwd' },
			{ name: 'tool:cua', text: 'cua tool' },
			{ name: 'tool:cua_run_code', text: 'cua ptc' },
			{ name: 'tool:apply_patch', text: 'patch' },
			{ name: 'tool:pwsh', text: 'pwsh' },
			{ name: 'tool:document_render', text: 'doc' },
			{ name: 'fish-core:persona', text: 'persona' }
		]
	}));
	assert.deepEqual(assembled.sections.map((s) => s.name), ['fish-core:persona']);

	mounted.dispose();
	assert.ok(disposedTokens.includes('restrict'));
	assert.ok(disposedTokens.includes('guard'));
	assert.ok(disposedTokens.includes('sec:harness:identity'));
	assert.ok(disposedTokens.includes('sec:deployment:persona-prefix'));
	assert.ok(disposedTokens.includes('sec:fish-core:persona'));
});

test('ModelRouter normalizes medium effort to low on DeepSeek and hostdeps prioritizes live DSH_INSTALL_DIR', async () => {
	const cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);

	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'casual_chat' }).reasoningEffort, 'low');

	cfg.models.groupReasoningEffort = 'medium';
	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'casual_chat' }).reasoningEffort, 'low');

	cfg.models.provider = 'custom-openai';
	cfg.models.flashModel = 'gpt-4o-mini';
	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'casual_chat' }).reasoningEffort, 'medium');

	const selections = [];
	const fakeAgent = {
		model: {
			current: () => null,
			async select(spec) {
				selections.push(spec);
				if (spec.reasoningEffort === 'medium') throw new Error('UNSUPPORTED_REASONING_EFFORT');
			}
		}
	};
	const ok = await router.applySelection(fakeAgent, { provider: 'custom', model: 'm', reasoningEffort: 'medium' });
	assert.equal(ok, true);
	assert.equal(selections.length, 2);
	assert.equal(selections[1].reasoningEffort, 'low');

	const base = path.join(os.tmpdir(), 'fish-synthetic-host');
	const env = {
		DSH_HOST_MODULES: path.join(base, 'live-host-mods'),
		DSH_INSTALL_DIR: path.join(base, 'apps', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'),
		DSH_PROFILE_DIR: path.join(base, 'profiles', 'desktop')
	};
	const roots = candidateHostRoots(env);
	assert.equal(roots[0], env.DSH_HOST_MODULES);
	const install = roots.indexOf(path.dirname(env.DSH_INSTALL_DIR));
	const profile = roots.indexOf(path.join(env.DSH_PROFILE_DIR, 'node_modules', '@deepseek-ai'));
	assert.ok(install > 0 && profile > install);
});

test('Real DSH 0.3 agent/created, session/event, async agentPresets.register and teardown lifecycles work without onSessionStart', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-core-030-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	const prevNoAutospawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';

	const listeners = new Map();
	const pluginCleanups = [];
	let presetUnregistered = false;
	const agentCleanups = [];
	const sections = [];
	const guards = [];
	const selectedModels = [];

	const fakeSession = {
		id: 'sess-030-desk',
		header: { meta: { agentPreset: 'standard' } },
		events: [
			{ seq: 0, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '测试一下' }] } }
		]
	};
	const fakeAgent = {
		id: 'sess-030-desk',
		session: fakeSession,
		model: {
			current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }),
			select: async (spec) => { selectedModels.push(spec); }
		},
		ctx: {
			tools: {
				getAll: () => [{ name: 'fish_recall' }, { name: 'fish_remember' }, { name: 'cua' }],
				restrict: () => () => agentCleanups.push('agent-restrict'),
				guard: (fn) => { guards.push(fn); return () => agentCleanups.push('agent-guard'); }
			},
			systemPrompt: {
				section: (s) => { sections.push(s); return () => agentCleanups.push(`agent-sec:${s.name}`); },
				context: () => () => agentCleanups.push('agent-ctx'),
				suppressRuntimeContext: () => {}
			},
			on: () => () => agentCleanups.push('agent-listener'),
			effect: (fn) => {
				const d = fn();
				if (typeof d === 'function') agentCleanups.push(d);
				return () => {};
			}
		}
	};

	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		get: (name) => {
			if (name === 'llm') return { listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-v4-pro', 'deepseek-flash'] }] };
			if (name === 'agentPresets') {
				return {
					list: async () => [],
					presetForSession: () => 'standard',
					register: async () => () => { presetUnregistered = true; }
				};
			}
			return null;
		},
		webServer: { register: () => () => {} },
		tools: { register: () => () => {} },
		on: (ev, fn) => {
			if (!listeners.has(ev)) listeners.set(ev, []);
			listeners.get(ev).push(fn);
			return () => {};
		},
		effect: (fn) => {
			const d = typeof fn === 'function' ? fn() : null;
			if (typeof d === 'function') pluginCleanups.push(d);
			return () => {};
		},
		agents: {
			// 注意：DSH 0.3 不再提供 onSessionStart，只提供 agent/created + list() + get()
			list: () => [fakeAgent],
			get: (sid) => (sid === fakeAgent.id ? fakeAgent : null)
		}
	};

	try {
		// 预先在 her_sessions 注册 sess-030-desk 为桌面伴侣会话，验证 startup 主动附着 + session/event 回合驱动 + teardown 释放 agent.ctx
		const seedDb = openDatabase({ filePath: path.join(dir, 'fish-core.db') });
		seedDb.prepare(
			"INSERT INTO her_sessions (session_id, channel_id, owner_id, preset_id, created_at, last_active_at) VALUES (?, 'dsh:main', 'user:master', 'standard', 1, 1)"
		).run('sess-030-desk');
		seedDb.close();

		await apply(fakeCtx, {
			qq: { enabled: false },
			qqData: { writeEnabled: false },
			tools: { allowHostToolsForMaster: false }
		});
		// 等异步 agentPresets.register 完成
		await new Promise((r) => setTimeout(r, 20));

		assert.ok((listeners.get('agent/created') || []).length >= 1, 'must subscribe to DSH 0.3 agent/created');
		assert.ok(sections.some((s) => s.name === 'deployment:persona-prefix' && s.complete === false), 'must shadow deployment:persona-prefix');
		assert.ok(sections.some((s) => s.name === 'fish-core:persona' && s.complete === true), 'must register static persona');
		assert.ok(guards.length >= 1 && typeof guards[0]({ name: 'cua' }) === 'string', 'must block CUA tool on companion session');

		// 驱动真实 DSH 0.3 session/event 桌面伴侣回合：turn/start -> user/message -> assistant/message -> turn/end
		for (const fn of listeners.get('session/event') || []) {
			fn(fakeSession, { type: 'turn/start', data: {} });
		}
		for (const fn of listeners.get('session/event') || []) {
			fn(fakeSession, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '我刚下班有点累' }] } });
		}
		await new Promise((r) => setTimeout(r, 30));
		for (const fn of listeners.get('session/event') || []) {
			fn(fakeSession, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '那先歇会儿，别急着盯屏幕。' }], source: { model: 'deepseek-v4-pro' } }, usage: { inputTokens: 120, cacheReadTokens: 800, outputTokens: 16 } } });
			fn(fakeSession, { type: 'turn/end', data: { reason: { kind: 'completed' }, usage: { inputTokens: 120, cacheReadTokens: 800, outputTokens: 16 } } });
		}
		await new Promise((r) => setTimeout(r, 30));

		const verifyDb = openDatabase({ filePath: path.join(dir, 'fish-core.db') });
		const ledgerRows = verifyDb.prepare("SELECT role, content FROM event_ledger WHERE channel_id = 'dsh:main' ORDER BY created_at ASC").all();
		verifyDb.close();
		assert.ok(ledgerRows.some((r) => r.role === 'user' && r.content.includes('我刚下班有点累')));
		assert.ok(ledgerRows.some((r) => r.role === 'assistant' && r.content.includes('那先歇会儿')));

		// 再通过 agent/created 挂载 creator 预设会话
		const creatorSections = [];
		const creatorTools = [];
		const creatorAgent = {
			id: 'sess-creator-030',
			session: { id: 'sess-creator-030', header: { meta: { agentPreset: PERSONA_CREATOR_PRESET_ID } } },
			ctx: {
				systemPrompt: { context: (c) => { creatorSections.push(c); return () => {}; } },
				tools: { register: (t) => { creatorTools.push(t.name); return () => {}; } },
				effect: (fn) => fn()
			}
		};
		for (const fn of listeners.get('agent/created')) {
			fn({ agent: creatorAgent, source: 'startup' });
		}
		assert.ok(creatorSections.some((s) => s.name === 'fish-core:persona-creator-live'));
		assert.ok(creatorTools.includes('fish_persona_studio'));

		// 模拟插件卸载：必须回调异步注册的 presetUnregister 与所有 agent.ctx 清理函数
		for (const fn of [...pluginCleanups].reverse()) {
			fn();
		}
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(presetUnregistered, true);
		assert.ok(agentCleanups.includes('agent-guard'));
		assert.ok(agentCleanups.includes('agent-restrict'));
		assert.ok(agentCleanups.includes('agent-sec:fish-core:persona'));
	} finally {
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		if (prevNoAutospawn === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prevNoAutospawn;
		await new Promise((r) => setTimeout(r, 40));
		try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* Windows temp handle */ }
	}
});

test('lib/client.js complies with DSH 0.3 React 19 + ES5 rules and drops dsh-client-ui-primitives import', () => {
	const src = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'client.js'), 'utf8');
	new vm.Script(src);
	assert.equal(src.includes('@deepseek-ai/dsh-client-ui-primitives'), false);
	assert.equal(/ReactDOM\.render|findDOMNode|unmountComponentAtNode|defaultProps|propTypes/.test(src), false);
	assert.ok(src.includes("'data-plugin': 'dsh-fish-core'"));
	assert.ok(src.includes("'data-path': 'lib/panel.css'"));
});
