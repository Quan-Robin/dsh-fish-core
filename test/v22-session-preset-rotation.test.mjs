import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	COMPANION_PRESET_ID,
	MASTER_BASIC_HOST_TOOL_NAMES,
	MASTER_COMPANION_PRESET_ID,
	SessionRegistry,
	isCompanionPresetId,
	isFishManagedQqSessionId,
	isInternalHostSessionId,
	mountCompanionAgent
} from '../lib/host/adapter.js';
import { apply } from '../lib/index.js';
import { openDatabase, setKv } from '../lib/memory/db.js';

test('session helper predicates classify companion presets, internal tasks, and QQ session IDs accurately', () => {
	assert.equal(isCompanionPresetId(COMPANION_PRESET_ID), true);
	assert.equal(isCompanionPresetId(MASTER_COMPANION_PRESET_ID), true);
	assert.equal(isCompanionPresetId('standard'), false);
	assert.equal(isCompanionPresetId(''), false);

	assert.equal(isInternalHostSessionId('mnemon-run-v1-abc'), true);
	assert.equal(isInternalHostSessionId('mnemon-task-v1-xyz'), true);
	assert.equal(isInternalHostSessionId('subagent-123'), true);
	assert.equal(isInternalHostSessionId('workflow-456'), true);
	assert.equal(isInternalHostSessionId('compaction-789'), true);
	assert.equal(isInternalHostSessionId('internal-001'), true);
	assert.equal(isInternalHostSessionId('session-cc38db67-e959'), false);
	assert.equal(isInternalHostSessionId('fish-core-group_12345-abc'), false);

	assert.equal(isFishManagedQqSessionId('fish-core-group_12345-abc'), true);
	assert.equal(isFishManagedQqSessionId('fish-core-private_100001-xyz'), true);
	assert.equal(isFishManagedQqSessionId('session-cc38db67-e959'), false);
	assert.equal(isFishManagedQqSessionId('mnemon-run-v1-abc'), false);
});

test('SessionRegistry retires legacy-preset QQ sessions and purges hijacked desktop rows safely', () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-core-reg-'));
	const db = openDatabase({ filePath: join(dir, 'fish-core.db') });
	try {
		const reg = new SessionRegistry(db);
		reg.register({ sessionId: 'qq-priv-old', channelId: 'private:100001', ownerId: 'user:master', presetId: 'standard' });
		reg.register({ sessionId: 'qq-grp-empty', channelId: 'group:510001', ownerId: 'group:510001', presetId: '' });
		reg.register({ sessionId: 'qq-priv-new', channelId: 'private:100002', ownerId: 'user:master', presetId: MASTER_COMPANION_PRESET_ID });
		reg.register({ sessionId: 'qq-grp-new', channelId: 'group:510002', ownerId: 'group:510002', presetId: COMPANION_PRESET_ID });
		reg.register({ sessionId: 'mnemon-run-v1-bad', channelId: 'dsh:mnemon-run-v1-bad', ownerId: 'user:master', presetId: '' });
		reg.register({ sessionId: 'fish-core-group_510001-old', channelId: 'dsh:fish-core-group_510001-old', ownerId: 'user:master', presetId: '' });
		reg.register({ sessionId: 'fish-core-private_100001-old', channelId: 'dsh:fish-core-private_100001-old', ownerId: 'user:master', presetId: '' });
		reg.register({ sessionId: 'session-desktop-ok', channelId: 'dsh:session-desktop-ok', ownerId: 'user:master', presetId: MASTER_COMPANION_PRESET_ID });

		const retired = reg.retireLegacyPresetSessions();
		assert.equal(retired, 2);
		assert.equal(reg.has('qq-priv-old'), false);
		assert.equal(reg.has('qq-grp-empty'), false);
		assert.equal(reg.has('qq-priv-new'), true);
		assert.equal(reg.has('qq-grp-new'), true);
		assert.equal(reg.has('session-desktop-ok'), true);

		const purged = reg.purgeInvalidDesktopSessions();
		assert.equal(purged, 3);
		assert.equal(reg.has('mnemon-run-v1-bad'), false);
		assert.equal(reg.has('fish-core-group_510001-old'), false);
		assert.equal(reg.has('fish-core-private_100001-old'), false);
		assert.equal(reg.has('session-desktop-ok'), true);

		const all = reg.retireAllSessions();
		assert.equal(all, 3);
		assert.equal(reg.has('session-desktop-ok'), false);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('apply(ctx) rotates legacy standard QQ sessions onto companion presets and blocks workspace hijacking', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-core-preset-rot-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	const prevNoAutospawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	const origWs = globalThis.WebSocket;
	const origNow = Date.now;
	const fixedDayMs = new Date(2026, 11, 20, 14, 0, 0).getTime();
	Date.now = () => fixedDayMs;
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';

	const cleanups = [];
	const subs = new Set();
	const listeners = new Map();
	const createCalls = [];
	const resumeCalls = [];
	const mountCalls = [];
	const sentFrames = [];
	let fakeWs = null;

	// Pre-seed legacy standard QQ sessions and set v4 migration flag true
	// so we specifically exercise the runtime preset-mismatch rotation path too.
	const seedDb = openDatabase({ filePath: join(dir, 'fish-core.db') });
	const seedReg = new SessionRegistry(seedDb);
	seedReg.register({ sessionId: 'old-priv-std', channelId: 'private:100001', ownerId: 'user:master', presetId: 'standard' });
	seedReg.register({ sessionId: 'old-grp-std', channelId: 'group:510001', ownerId: 'group:510001', presetId: 'standard' });
	seedReg.register({ sessionId: 'mnemon-run-v1-stale', channelId: 'dsh:mnemon-run-v1-stale', ownerId: 'user:master', presetId: '' });
	setKv(seedDb, 'sessions.followup_source_migrated_v2', true, fixedDayMs);
	setKv(seedDb, 'sessions.group_thinking_fix_v3', true, fixedDayMs);
	setKv(seedDb, 'sessions.companion_preset_migrated_v4', true, fixedDayMs);
	seedDb.close();

	globalThis.WebSocket = class FakeWs {
		constructor() {
			fakeWs = this;
			queueMicrotask(() => { this.onopen?.(); });
		}
		send(raw) {
			const frame = JSON.parse(raw);
			sentFrames.push(frame);
			if (frame.action === 'get_login_info') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { user_id: '2854196302', nickname: '小鱼' } }) }));
			} else if (frame.action === 'get_friend_list') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: [{ user_id: '100001', nickname: '主人' }] }) }));
			} else if (frame.action === 'get_group_info') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { group_name: '测试群' } }) }));
			} else if (frame.action === 'send_private_msg' || frame.action === 'send_group_msg') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { message_id: String(9000 + sentFrames.length) } }) }));
			} else {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: null }) }));
			}
		}
		close() {}
	};

	const makeAgent = (sid, presetId) => ({
		id: sid,
		session: { id: sid, header: { meta: { agentPreset: presetId }, cwd: join(dir, 'workspace') } },
		model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }), select: async () => {} },
		followup() {
			queueMicrotask(() => {
				for (const fn of subs) {
					fn({ id: sid }, { type: 'text-delta', data: { delta: '切到新模式啦' } });
					fn({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
				}
			});
		}
	});

	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		get: (k) => {
			if (k === 'llm') return { listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-flash'] }] };
			if (k === 'agentPresets') {
				return {
					list: async () => [
						{ id: 'standard' },
						{ id: MASTER_COMPANION_PRESET_ID },
						{ id: COMPANION_PRESET_ID }
					],
					mount: async (_agentCtx, pid) => { mountCalls.push(pid); }
				};
			}
			return null;
		},
		webServer: { register: () => () => {} },
		tools: { register: () => () => {} },
		on: (ev, fn) => {
			if (ev === 'session/event') { subs.add(fn); return () => subs.delete(fn); }
			if (!listeners.has(ev)) listeners.set(ev, new Set());
			listeners.get(ev).add(fn);
			return () => listeners.get(ev)?.delete(fn);
		},
		effect: (fn) => {
			const u = typeof fn === 'function' ? fn() : null;
			if (typeof u === 'function') cleanups.push(u);
			return () => {};
		},
		agents: {
			onSessionStart: () => () => {},
			get: () => null,
			resume: async (opts) => {
				resumeCalls.push(opts.resumeSessionId);
				return { agent: makeAgent(opts.resumeSessionId, 'standard'), dispose() {} };
			},
			create: async (opts) => {
				createCalls.push({ sessionId: opts.sessionId, agentPreset: opts.meta?.agentPreset });
				if (opts.setup) {
					await opts.setup({
						systemPrompt: { section: () => () => {}, context: () => () => {} },
						tools: { restrict: () => () => {}, register: () => () => {} },
						on: () => () => {},
						effect: () => () => {}
					}, makeAgent(opts.sessionId, opts.meta?.agentPreset));
				}
				return { agent: makeAgent(opts.sessionId, opts.meta?.agentPreset), dispose() {} };
			}
		}
	};

	try {
		await apply(fakeCtx, {
			qq: {
				enabled: true,
				wsUrl: 'ws://127.0.0.1:3001',
				masterQqUin: '100001',
				groupsEnabled: true,
				groupAllowList: ['510001'],
				groupMentionOnly: true,
				debounceMinMs: 0,
				debounceMaxMs: 0,
				offlineSyncOnConnect: false,
				markReadOnReply: false,
				typingIndicator: false
			}
		});
		await new Promise((r) => setTimeout(r, 30));

		// Simulate DSH emitting agent/created for internal mnemon task & retired QQ history session inside dedicated workspace
		const attachedSysPromptCalls = [];
		const emitAgentCreated = (sid) => {
			for (const fn of listeners.get('agent/created') ?? []) {
				fn({
					agent: {
						id: sid,
						session: { id: sid, header: { cwd: join(dir, 'workspace'), meta: { cwd: join(dir, 'workspace') } } },
						ctx: {
							systemPrompt: { section: () => { attachedSysPromptCalls.push(sid); return () => {}; }, context: () => () => {} },
							tools: { restrict: () => () => {}, register: () => () => {} },
							on: () => () => {},
							effect: () => () => {}
						}
					}
				});
			}
		};
		emitAgentCreated('mnemon-run-v1-newtask');
		emitAgentCreated('fish-core-group_510001-history');
		assert.deepEqual(attachedSysPromptCalls, [], 'internal host tasks and retired QQ sessions must not mount companion runtime');

		// Private master message -> must rotate old-priv-std to fish-core-master-companion
		fakeWs.onmessage({
			data: JSON.stringify({
				post_type: 'message',
				message_type: 'private',
				sub_type: 'friend',
				message_id: '1001',
				user_id: '100001',
				time: Math.floor(fixedDayMs / 1000),
				sender: { user_id: '100001', nickname: '主人' },
				message: [{ type: 'text', data: { text: '在吗' } }],
				raw_message: '在吗'
			})
		});
		// Group @bot message -> must rotate old-grp-std to fish-core-companion
		fakeWs.onmessage({
			data: JSON.stringify({
				post_type: 'message',
				message_type: 'group',
				message_id: '2001',
				group_id: '510001',
				user_id: '100002',
				time: Math.floor(fixedDayMs / 1000),
				sender: { user_id: '100002', nickname: '群友' },
				message: [{ type: 'at', data: { qq: '2854196302' } }, { type: 'text', data: { text: ' 嗨' } }],
				raw_message: '[CQ:at,qq=2854196302] 嗨'
			})
		});

		const deadline = Date.now() + 10000;
		while (Date.now() < deadline && (!sentFrames.some((f) => f.action === 'send_private_msg') || !sentFrames.some((f) => f.action === 'send_group_msg'))) {
			await new Promise((r) => setTimeout(r, 25));
		}

		assert.deepEqual(resumeCalls, [], 'must not resume legacy standard-preset QQ sessions');
		assert.equal(createCalls.some((c) => c.agentPreset === MASTER_COMPANION_PRESET_ID), true);
		assert.equal(createCalls.some((c) => c.agentPreset === COMPANION_PRESET_ID), true);
		assert.equal(mountCalls.includes(MASTER_COMPANION_PRESET_ID), true);
		assert.equal(mountCalls.includes(COMPANION_PRESET_ID), true);

		const checkDb = openDatabase({ filePath: join(dir, 'fish-core.db') });
		try {
			const privRow = checkDb.prepare('SELECT session_id, preset_id FROM her_sessions WHERE channel_id = ?').get('private:100001');
			const grpRow = checkDb.prepare('SELECT session_id, preset_id FROM her_sessions WHERE channel_id = ?').get('group:510001');
			assert.equal(privRow?.preset_id, MASTER_COMPANION_PRESET_ID);
			assert.notEqual(privRow?.session_id, 'old-priv-std');
			assert.equal(grpRow?.preset_id, COMPANION_PRESET_ID);
			assert.notEqual(grpRow?.session_id, 'old-grp-std');
			assert.equal(checkDb.prepare('SELECT 1 FROM her_sessions WHERE session_id LIKE ?').get('mnemon-%'), undefined);
			assert.equal(checkDb.prepare('SELECT 1 FROM her_sessions WHERE session_id = ?').get('fish-core-group_510001-history'), undefined);
		} finally {
			checkDb.close();
		}
	} finally {
		Date.now = origNow;
		globalThis.WebSocket = origWs;
		for (const c of [...cleanups].reverse()) {
			try { const u = c(); if (typeof u === 'function') u(); } catch { /* ignore */ }
		}
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		if (prevNoAutospawn === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prevNoAutospawn;
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test('mountCompanionAgent enforces strict third-party plugin isolation in both master and group modes', async () => {
	const makeMockCtx = (inheritedTools) => {
		const restrictions = [];
		const guards = [];
		const listeners = new Map();
		const agentCtx = {
			systemPrompt: {
				getSectionOrder: () => 0,
				section: () => () => {},
				context: () => () => {},
				suppressRuntimeContext: () => {}
			},
			tools: {
				getAll: () => inheritedTools.map((name) => ({ name })),
				restrict: (opts) => { restrictions.push(opts.allow); return () => {}; },
				guard: (fn) => { guards.push(fn); return () => {}; }
			},
			on: (ev, fn) => {
				if (!listeners.has(ev)) listeners.set(ev, []);
				listeners.get(ev).push(fn);
				return () => {};
			}
		};
		return { agentCtx, restrictions, guards, listeners };
	};

	const inherited = [
		'fish_recall', 'fish_remember',
		...MASTER_BASIC_HOST_TOOL_NAMES,
		'mnemon_recall', 'mnemon_remember', 'hindsight_query', 'mcp_browser_open', 'bash', 'cua_run_code'
	];

	// 1) Master mode with strict third-party plugin isolation
	const masterMock = makeMockCtx(inherited);
	mountCompanionAgent(masterMock.agentCtx, {
		staticPersonaText: '小鱼静态人格',
		getDynamicBlock: () => 'dyn',
		allowedToolNames: ['fish_recall', 'fish_remember'],
		isMasterTurn: () => true,
		allowHostTools: true,
		blockCodingTools: true,
		blockThirdPartyPlugins: true,
		shadowDeploymentPersona: true
	});

	assert.equal(masterMock.restrictions.length, 1, 'master mode must restrict schema when blockThirdPartyPlugins is enabled');
	assert.deepEqual(
		masterMock.restrictions[0],
		['fish_recall', 'fish_remember', ...MASTER_BASIC_HOST_TOOL_NAMES].sort()
	);
	for (const okTool of ['fish_recall', 'web_search', 'read_image', 'schedule_create', 'document_render', 'present', 'todo_write', 'ask_user_question']) {
		assert.equal(masterMock.guards[0]({ name: okTool }), undefined, `master should allow ${okTool}`);
	}
	for (const codingTool of ['bash', 'cua_run_code']) {
		assert.match(String(masterMock.guards[0]({ name: codingTool }) || ''), /禁止编程\/终端工具/);
	}
	for (const thirdPartyTool of ['mnemon_recall', 'mnemon_remember', 'hindsight_search', 'mcp_custom_tool']) {
		assert.match(String(masterMock.guards[0]({ name: thirdPartyTool }) || ''), /已屏蔽第三方插件工具/);
	}

	const mPreExec = masterMock.listeners.get('tools/pre-execute')[0];
	assert.equal((await mPreExec({ name: 'web_search', input: {} })).kind, 'allow');
	assert.equal((await mPreExec({ name: 'bash', input: {} })).kind, 'deny');
	assert.match((await mPreExec({ name: 'mnemon_recall', input: {} })).reason, /已屏蔽第三方插件工具/);
	assert.match((await mPreExec({ name: 'mcp_custom_tool', input: {} })).reason, /已屏蔽第三方插件工具/);

	const mAssemble = masterMock.listeners.get('system-prompt/assemble')[0];
	const mOut = await mAssemble(null, null, async () => ({
		sections: [
			{ name: 'fish-core:persona', text: 'p' },
			{ name: 'fish-core:dynamic', text: 'd' },
			{ name: 'tool:web_search', text: 'web' },
			{ name: 'tool:read_image', text: 'img' },
			{ name: 'tool:fish_recall', text: 'fish' },
			{ name: 'mnemon:snapshot-history', text: 'mnemon' },
			{ name: 'tool:mnemon_recall', text: 'mnemon tool' },
			{ name: 'mcp:browser', text: 'mcp' },
			{ name: 'hindsight:context', text: 'hindsight' },
			{ name: 'third-party:banner', text: '3p' },
			{ name: 'tool:bash', text: 'bash' }
		]
	}));
	assert.deepEqual(
		mOut.sections.map((s) => s.name),
		['fish-core:persona', 'fish-core:dynamic', 'tool:web_search', 'tool:read_image', 'tool:fish_recall']
	);

	const mPreStep = masterMock.listeners.get('agent/pre-step')[0];
	const mStepOut = await mPreStep({}, async () => ({
		messages: [
			{ source: { kind: 'user' }, content: [] },
			{ source: { kind: 'assistant' }, content: [] },
			{ source: { kind: 'mnemon-context' }, content: [] },
			{ source: { kind: 'memory-recall' }, content: [] },
			{ source: { kind: 'custom', pluginId: 'include:mnemon' }, content: [] }
		]
	}));
	assert.deepEqual(mStepOut.messages.map((m) => m.source.kind), ['user', 'assistant']);

	// 2) Group mode with strict third-party plugin isolation
	const groupMock = makeMockCtx(inherited);
	mountCompanionAgent(groupMock.agentCtx, {
		staticPersonaText: '小鱼静态人格',
		getDynamicBlock: () => 'dyn',
		allowedToolNames: ['fish_recall'],
		isMasterTurn: () => false,
		allowHostTools: false,
		blockCodingTools: true,
		blockThirdPartyPlugins: true,
		shadowDeploymentPersona: true
	});
	assert.deepEqual(groupMock.restrictions[0], ['fish_recall']);
	assert.equal(groupMock.guards[0]({ name: 'fish_recall' }), undefined);
	assert.equal(typeof groupMock.guards[0]({ name: 'read' }), 'string');
	assert.equal(typeof groupMock.guards[0]({ name: 'schedule_create' }), 'string');
	assert.equal(typeof groupMock.guards[0]({ name: 'mnemon_recall' }), 'string');

	const gAssemble = groupMock.listeners.get('system-prompt/assemble')[0];
	const gOut = await gAssemble(null, null, async () => ({
		sections: [
			{ name: 'fish-core:persona', text: 'p' },
			{ name: 'tool:fish_recall', text: 'fish' },
			{ name: 'tool:read', text: 'read' },
			{ name: 'tool:schedule_create', text: 'sched' },
			{ name: 'mnemon:snapshot-history', text: 'mnemon' },
			{ name: 'mcp:browser', text: 'mcp' }
		]
	}));
	assert.deepEqual(gOut.sections.map((s) => s.name), ['fish-core:persona', 'tool:fish_recall']);
});
