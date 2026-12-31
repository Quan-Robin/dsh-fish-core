import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
	isSessionInDedicatedWorkspace,
	mountCompanionAgent,
	resolveWorkspaceMainDir
} from '../lib/host/adapter.js';
import { rewriteCompactionStreamOptions } from '../lib/host/compactor.js';
import { candidateHostRoots } from '../lib/host/hostdeps.mjs';
import { apply } from '../lib/index.js';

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

function satisfiesDshRange(version, range) {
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

function listJsFiles(dir, out = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) listJsFiles(full, out);
		else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) out.push(full);
	}
	return out;
}

test('DSH 0.4.0-rc.2 manifest ranges match plugin-compatibility rules across 0.2.x/0.3.x/0.4.x', () => {
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
	const dshPlugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'dsh.plugin.json'), 'utf8'));
	const expected = '>=0.2.2-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0';

	assert.equal(pkg.engines?.dsh, expected);
	assert.equal(pkg.dsh?.compatibility?.dsh, expected);
	assert.equal(dshPlugin.compatibility?.dsh, expected);

	for (const v of ['0.2.2-rc.1', '0.3.0-rc.3', '0.3.9', '0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.3']) {
		assert.equal(satisfiesDshRange(v, expected), true, `${v} must be compatible`);
	}
	for (const v of ['0.4.0-alpha.1', '0.4.0-alpha.3', '0.5.0-alpha.1', '0.5.0']) {
		assert.equal(satisfiesDshRange(v, expected), false, `${v} must be rejected`);
	}
});

test('Workspace v3 helpers read environments.mainDirectory and resolve membership by session id', () => {
	const fishDir = path.join(os.tmpdir(), 'fish-ws-v3-companion');
	const otherDir = path.join(os.tmpdir(), 'fish-ws-v3-coding');
	const envDirs = new Map([
		['env-fish', fishDir],
		['env-other', otherDir]
	]);
	const wsFish = { id: 'ws-fish', defaultEnvironmentId: 'env-fish', title: '小鱼陪伴空间' };
	const wsOther = { id: 'ws-other', defaultEnvironmentId: 'env-other', title: 'Coding' };
	const owners = new Map([
		['sess-fish-1', wsFish],
		['sess-other-1', wsOther]
	]);
	const wsReg = {
		environments: { mainDirectory: (envId) => envDirs.get(envId) },
		resolveBySession: (sid) => owners.get(sid)
	};

	assert.equal(resolveWorkspaceMainDir(wsReg, wsFish), fishDir);
	assert.equal(resolveWorkspaceMainDir(null, { path: fishDir }), fishDir);

	assert.equal(
		isSessionInDedicatedWorkspace({
			wsReg,
			sessionId: 'sess-fish-1',
			sessionCwd: otherDir,
			dedicatedWorkspaceId: 'ws-fish',
			dedicatedDir: fishDir
		}),
		true,
		'Workspace v3 membership follows resolveBySession even when cwd differs'
	);
	assert.equal(
		isSessionInDedicatedWorkspace({
			wsReg,
			sessionId: 'sess-other-1',
			sessionCwd: fishDir,
			dedicatedWorkspaceId: 'ws-fish',
			dedicatedDir: fishDir
		}),
		false,
		'Session owned by another workspace must not be claimed via cwd'
	);
	assert.equal(
		isSessionInDedicatedWorkspace({
			wsReg,
			sessionId: 'sess-unowned',
			sessionCwd: fishDir,
			dedicatedWorkspaceId: 'ws-fish',
			dedicatedDir: fishDir
		}),
		true,
		'Unowned session falls back to directory comparison'
	);
});

test('mountCompanionAgent isolates DSH 0.4.0-rc.2 contexts, progress-updates section, and new coding tools', async () => {
	const guards = [];
	const listeners = new Map();
	const fakeAgentCtx = {
		tools: {
			restrict: () => () => {},
			guard: (fn) => { guards.push(fn); return () => {}; }
		},
		systemPrompt: {
			section: () => () => {},
			context: () => () => {},
			suppressRuntimeContext: () => {}
		},
		on: (ev, handler) => {
			if (!listeners.has(ev)) listeners.set(ev, []);
			listeners.get(ev).push(handler);
			return () => {};
		}
	};

	const mounted = mountCompanionAgent(fakeAgentCtx, {
		staticPersonaText: '小鱼静态人格',
		getDynamicBlock: () => '动态上下文',
		allowedToolNames: ['fish_recall'],
		blockCodingTools: true,
		blockThirdPartyPlugins: true
	});

	for (const blocked of ['str_replace_editor', 'session_query', 'session_control', 'subagent_control', 'workspace_dependencies', 'exec_host_policy', 'lsp_hover']) {
		const guardReason = guards[0]({ name: blocked });
		assert.equal(typeof guardReason, 'string', `guard should block ${blocked}`);
	}
	assert.equal(guards[0]({ name: 'fish_recall' }), undefined);

	const preExec = listeners.get('tools/pre-execute')[0];
	const denied = await preExec({ name: 'str_replace_editor', input: {} }, async () => ({ kind: 'allow' }));
	assert.equal(denied.kind, 'deny');

	const assemble = listeners.get('system-prompt/assemble')[0];
	const assembled = await assemble(null, null, async () => ({
		sections: [
			{ name: 'fish-core:persona', text: 'persona' },
			{ name: 'behavior:progress-updates', text: 'progress' },
			{ name: 'session-environment:other-directories', text: 'dirs' },
			{ name: 'web-surface:entry', text: 'web' },
			{ name: 'tool:str_replace_editor', text: 'edit' },
			{ name: 'tool:session_query', text: 'sq' },
			{ name: 'tool:fish_recall', text: 'recall' }
		],
		contexts: [
			{ name: 'fish-core:dynamic', text: 'dyn' },
			{ name: 'session-environment:other-directories', text: 'other dirs' },
			{ name: 'working-directory:current', text: 'cwd' },
			{ name: 'plugin-clis:catalog', text: 'clis' },
			{ name: 'third-party:note', text: '3p' }
		]
	}));
	assert.deepEqual(assembled.sections.map((s) => s.name), ['fish-core:persona', 'tool:fish_recall']);
	assert.deepEqual(assembled.contexts.map((c) => c.name), ['fish-core:dynamic']);
	mounted.dispose();
});

test('DSH 0.4.0-rc.2 compaction rewrite, compact-checkpoint anchor, Workspace v3 attach guard, and hostdeps asar paths', async () => {
	const rewritten = rewriteCompactionStreamOptions({
		purpose: 'compaction',
		messages: [
			{ role: 'user', content: [{ type: 'text', text: 'hi' }] },
			{ role: 'user', content: [{ type: 'text', text: 'summarize' }] }
		]
	}, { personaName: '小鱼', speakerName: '小橘' });
	assert.equal(rewritten.rewritten, true);
	assert.ok(rewritten.options.messages[1].content[0].text.includes('<recent-messages>'));

	const fakeInstall = path.join(os.tmpdir(), 'dsh-next-040');
	const roots = candidateHostRoots({ DSH_INSTALL_DIR: fakeInstall });
	assert.ok(roots.includes(path.join(fakeInstall, 'resources', 'app.asar', 'node_modules', '@deepseek-ai')));
	assert.ok(roots.includes(path.join(fakeInstall, 'app.asar.unpacked', 'node_modules', '@deepseek-ai')));

	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-core-040-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	const prevNoAutospawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';

	const listeners = new Map();
	const pluginCleanups = [];
	let createCalls = 0;
	let attachCalls = 0;
	const fishWs = {
		id: 'ws-fish',
		defaultEnvironmentId: 'env-fish',
		title: '小鱼陪伴空间',
		attachSession: async () => { attachCalls += 1; }
	};
	const otherWs = { id: 'ws-coding', defaultEnvironmentId: 'env-coding', title: 'Coding' };
	const wsReg = {
		environments: {
			mainDirectory: (id) => (id === 'env-fish' ? path.join(dir, 'workspace') : path.join(dir, 'coding'))
		},
		resolveByPath: async () => fishWs,
		create: async () => { createCalls += 1; return fishWs; },
		resolveBySession: (sid) => (sid === 'sess-owned-by-other' ? otherWs : sid === 'sess-owned-by-fish' ? fishWs : undefined)
	};

	const dynamicProviders = [];
	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		get: (name) => (name === 'workspaceRegistry' ? wsReg : null),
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
		agents: { list: () => [], get: () => null }
	};

	try {
		await apply(fakeCtx, { qq: { enabled: false }, qqData: { writeEnabled: false } });
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(createCalls, 0, 'ensureDedicatedWorkspace must reuse resolveByPath instead of calling create()');

		const makeAgent = (sid, cwd) => ({
			id: sid,
			session: { id: sid, header: { cwd, meta: { agentPreset: 'standard' } }, events: [] },
			ctx: {
				tools: { getAll: () => [], restrict: () => () => {}, guard: () => () => {} },
				systemPrompt: {
					section: () => () => {},
					context: (c) => { dynamicProviders.push({ sid, c }); return () => {}; },
					suppressRuntimeContext: () => {}
				},
				on: () => () => {},
				effect: (fn) => fn()
			}
		});

		const ownedByOther = makeAgent('sess-owned-by-other', path.join(dir, 'workspace'));
		for (const fn of listeners.get('agent/created') || []) fn({ agent: ownedByOther });
		const ownedByFish = makeAgent('sess-owned-by-fish', path.join(dir, 'coding'));
		for (const fn of listeners.get('agent/created') || []) fn({ agent: ownedByFish });
		await new Promise((r) => setTimeout(r, 20));

		assert.equal(dynamicProviders.some((p) => p.sid === 'sess-owned-by-other'), false, 'must not attach session owned by another workspace');
		assert.equal(dynamicProviders.some((p) => p.sid === 'sess-owned-by-fish'), true, 'must attach session owned by dedicated workspace via resolveBySession');
		assert.equal(attachCalls >= 1, true);

		for (const fn of listeners.get('session/event') || []) {
			fn(ownedByFish.session, {
				type: 'user/message',
				data: {
					source: { kind: 'compact-checkpoint' },
					content: [{ type: 'text', text: '<compacted-summary>...</compacted-summary><recent-messages>...</recent-messages>' }]
				}
			});
		}

		for (const fn of [...pluginCleanups].reverse()) fn();
	} finally {
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		if (prevNoAutospawn === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prevNoAutospawn;
		await new Promise((r) => setTimeout(r, 40));
		try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* ignore */ }
	}
});

test('lib/client.js supports DSH 0.4 ClientModuleSystem 1-arg factory(require) and registers core slots', () => {
	const src = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'client.js'), 'utf8');
	let loadedSpec = null;
	const sandbox = {
		window: {
			__ModuleLoader__: {
				load: (spec) => { loadedSpec = spec; }
			}
		},
		console,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval
	};
	sandbox.globalThis = sandbox;
	vm.runInNewContext(src, sandbox, { filename: 'lib/client.js' });
	assert.ok(loadedSpec && typeof loadedSpec.factory === 'function');
	assert.equal(loadedSpec.id, 'dsh-fish-core');

	// DSH 0.4 ClientModuleSystem calls factory(require) with ONLY 1 argument
	const fakeReact = {
		Component: class Component {},
		createElement: () => null,
		createContext: (v) => ({ _val: v, Provider: () => null }),
		useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
		useRef: (v) => ({ current: v }),
		useEffect: () => {},
		useContext: () => null
	};
	const modExports = loadedSpec.factory((specifier) => (specifier === 'react' ? fakeReact : {}));
	assert.equal(modExports.name, 'dsh-fish-core');
	assert.deepEqual([...modExports.inject], ['slots']);
	assert.equal(typeof modExports.apply, 'function');

	const registeredSlots = [];
	const fakeClientCtx = {
		effect: (fn) => {
			const clean = fn();
			if (clean && typeof clean.next === 'function') {
				let step = clean.next();
				while (!step.done) step = clean.next();
			}
		},
		slots: {
			inject: (_name, cb) => cb(),
			register: (meta) => { registeredSlots.push(meta.name); return () => {}; }
		}
	};
	modExports.apply(fakeClientCtx);
	assert.ok(registeredSlots.includes('settings.section'));
	assert.ok(registeredSlots.includes('main'));
	assert.ok(registeredSlots.includes('sidebar.panellist'));
});

test('Cordis v4.3 hygiene: zero boolean 3rd arg on ctx.on/once and zero legacy timer service injection', () => {
	const files = listJsFiles(path.join(REPO_ROOT, 'lib'));
	const badBoolOn = [];
	const badTimerInject = [];
	for (const file of files) {
		const content = fs.readFileSync(file, 'utf8');
		if (/\.\s*(?:on|once)\s*\([^)]*,\s*(?:true|false)\s*\)/.test(content)) {
			badBoolOn.push(path.relative(REPO_ROOT, file));
		}
		if (/inject\s*=\s*\[[^\]]*['"]timer['"]/.test(content)) {
			badTimerInject.push(path.relative(REPO_ROOT, file));
		}
	}
	assert.deepEqual(badBoolOn, []);
	assert.deepEqual(badTimerInject, []);
});
