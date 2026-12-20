import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';
import { openDatabase, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { AffectEngine, evolvePersonRelation } from '../lib/affect/engine.js';
import { buildRelationBehavioralDirective } from '../lib/affect/relations.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { mountCompanionAgent, SessionRegistry } from '../lib/host/adapter.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';

function createTempDb(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	const db = openDatabase({ filePath: join(dir, 'fish.db') });
	return { dir, db };
}

test('v23.1: private relationships (aliases, bio, customRelationNote, stage) carry into group chat without leaking private memories', async () => {
	const { dir, db } = createTempDb('fish-v23-carry-');
	try {
		const nowRef = { t: Date.UTC(2026, 11, 20, 4, 0, 0) };
		const now = () => nowRef.t;

		const master = resolveOrCreateQqPerson(db, { qqUin: '100001', nickname: '阿然', masterQqUin: '100001', now: now() });
		const friend = resolveOrCreateQqPerson(db, { qqUin: '200002', nickname: '阿皓', masterQqUin: '100001', now: now() });
		const other = resolveOrCreateQqPerson(db, { qqUin: '300003', nickname: '路人甲', masterQqUin: '100001', now: now() });

		db.prepare('UPDATE person SET aliases = ?, bio = ? WHERE canonical_id = ?').run('宝宝', '爱喝冰美式', master.canonical_id);
		db.prepare(`
			INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
			VALUES (?, 'close', 0.9, 0.92, 0.7, 0.88, 0.0, ?, ?)
			ON CONFLICT(owner_id) DO UPDATE SET
				stage = excluded.stage, affinity = excluded.affinity, trust = excluded.trust,
				behavior_params_json = excluded.behavior_params_json, updated_at = excluded.updated_at
		`).run(`user:${master.canonical_id}`, JSON.stringify({
			relationRole: 'master',
			attachmentStyle: 'warm_cling',
			customRelationNote: '在群里也要偏心护着'
		}), now());

		db.prepare('UPDATE person SET bio = ?, relation_stage = ? WHERE canonical_id = ?').run('打游戏固定队友', 'friend', friend.canonical_id);
		db.prepare(`
			INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
			VALUES (?, 'friend', 0.68, 0.72, 0.35, 0.68, 0.0, '{}', ?)
			ON CONFLICT(owner_id) DO UPDATE SET
				stage = excluded.stage, affinity = excluded.affinity, trust = excluded.trust, updated_at = excluded.updated_at
		`).run(`user:${friend.canonical_id}`, now());

		assert.ok(buildRelationBehavioralDirective({ relationStage: 'friend' }).includes('真心朋友'));
		assert.ok(buildRelationBehavioralDirective({ relationStage: 'close' }).includes('亲密羁绊'));

		addMemory(db, {
			ownerId: `user:${master.canonical_id}`,
			scope: 'private',
			content: '主人私密银行卡密码尾号9912',
			keywords: '银行卡 密码',
			kind: 'boundary',
			now: now()
		});

		const router = new ModelRouter(() => ({ models: {} }));
		const affect = new AffectEngine(db, { now });
		const pipeline = new DialoguePipeline({ db, router, affect, getConfig: () => ({}), now });

		// Master speaks in group chat (casual turn)
		const turnMaster = await pipeline.prepareTurn({
			ownerId: `user:${master.canonical_id}`,
			speakerName: master.display_name,
			scope: 'group',
			groupId: '9001',
			channel: 'qq_group',
			channelLabel: 'QQ群(9001)',
			text: '今天群里好安静啊，顺便问下银行卡密码',
			isMaster: true
		});
		assert.ok(turnMaster.dynamicContext.includes('[群内私交识别]'));
		assert.ok(turnMaster.dynamicContext.includes('宝宝'));
		assert.ok(turnMaster.dynamicContext.includes('爱喝冰美式'));
		assert.ok(turnMaster.dynamicContext.includes('在群里也要偏心护着'));
		assert.ok(turnMaster.dynamicContext.includes('私聊'));
		assert.ok(!turnMaster.dynamicContext.includes('银行卡密码尾号9912'));

		// Friend speaks in group chat on a focused practical_help turn — carryover must still survive
		const turnFriendFocused = await pipeline.prepareTurn({
			ownerId: `user:${friend.canonical_id}`,
			speakerName: friend.display_name,
			scope: 'group',
			groupId: '9001',
			channel: 'qq_group',
			channelLabel: 'QQ群(9001)',
			text: '这个启动报错怎么解决',
			isMaster: false
		});
		assert.ok(turnFriendFocused.dynamicContext.includes('[群内私交识别]'));
		assert.ok(turnFriendFocused.dynamicContext.includes('真心朋友'));
		assert.ok(turnFriendFocused.dynamicContext.includes('打游戏固定队友'));

		// Record friend message in group transcript, then another member speaks
		recordEvent(db, {
			sessionId: 'group:9001',
			channelId: 'group:9001',
			ownerId: `user:${friend.canonical_id}`,
			role: 'user',
			content: '今晚开黑不',
			now: now() + 1000
		});
		recordEvent(db, {
			sessionId: 'group:9001',
			channelId: 'group:9001',
			ownerId: `user:${master.canonical_id}`,
			role: 'user',
			content: '我也看看',
			now: now() + 2000
		});
		nowRef.t += 3000;
		const turnOther = await pipeline.prepareTurn({
			ownerId: `user:${other.canonical_id}`,
			speakerName: other.display_name,
			scope: 'group',
			groupId: '9001',
			channel: 'qq_group',
			channelLabel: 'QQ群(9001)',
			text: '你们在聊啥',
			isMaster: false
		});
		assert.ok(turnOther.dynamicContext.includes('同场私交'));
		assert.ok(turnOther.dynamicContext.includes('阿皓'));
		assert.ok(turnOther.dynamicContext.includes('私下称宝宝'));
		assert.ok(!turnOther.dynamicContext.includes('银行卡密码尾号9912'));
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('v23.2: group chat evolves private relations, logs relation_events, handles short replies & expanded hostility, and ignores quoted insults', async () => {
	const { dir, db } = createTempDb('fish-v23-evolve-');
	try {
		let t = Date.UTC(2026, 11, 20, 4, 0, 0);
		const peer = resolveOrCreateQqPerson(db, { qqUin: '210001', nickname: '小赵', masterQqUin: '100001', now: t });
		const peerOwner = `user:${peer.canonical_id}`;

		// 1) Normal group chat logs relation_events (previously dead-zoned at 0.0036 < 0.004)
		const r1 = evolvePersonRelation(db, {
			ownerId: peerOwner,
			channel: 'qq_group',
			scope: 'group',
			text: '今天天气不错呀',
			isReplyToBot: true,
			now: t
		});
		assert.equal(r1.updated, true);
		assert.ok(r1.deltaAffinity > 0);
		const evs1 = db.prepare('SELECT reason, delta_affinity FROM relation_events WHERE owner_id = ?').all(peerOwner);
		assert.equal(evs1.length, 1);
		assert.ok(evs1[0].reason.startsWith('群聊·'));

		// 2) Short meaningful reply (5 chars, previously dropped by >= 6)
		t += 60_000;
		const rShort = evolvePersonRelation(db, {
			ownerId: peerOwner,
			channel: 'qq_group',
			scope: 'group',
			text: '连我也骂？',
			isReplyToBot: true,
			now: t
		});
		assert.equal(rShort.updated, true);
		assert.ok(rShort.deltaAffinity > 0);

		// 3) Hostile insult arriving just 15s later hits urgent cooldown (10s) and triggers tension + negative affinity
		t += 15_000;
		const rInsult1 = evolvePersonRelation(db, {
			ownerId: peerOwner,
			channel: 'qq_group',
			scope: 'group',
			text: '你也就只会用这句话掩盖你是废物的事实了',
			isReplyToBot: true,
			now: t
		});
		assert.equal(rInsult1.updated, true);
		assert.ok(rInsult1.deltaTension > 0);
		assert.ok(rInsult1.deltaAffinity < 0);

		t += 15_000;
		const rInsult2 = evolvePersonRelation(db, {
			ownerId: peerOwner,
			channel: 'qq_group',
			scope: 'group',
			text: '你就被骂哭了',
			isReplyToBot: true,
			now: t
		});
		assert.equal(rInsult2.updated, true);
		assert.ok(rInsult2.deltaTension > 0);

		const hostileEvs = db.prepare("SELECT reason FROM relation_events WHERE owner_id = ? AND reason LIKE '群聊·语气冲撞摩擦%'").all(peerOwner);
		assert.equal(hostileEvs.length, 2);

		// 4) Quoted/reported insult must NOT trigger hostile tension spike
		const peer2 = resolveOrCreateQqPerson(db, { qqUin: '210002', nickname: '小周', masterQqUin: '100001', now: t });
		const peer2Owner = `user:${peer2.canonical_id}`;
		const rQuoted = evolvePersonRelation(db, {
			ownerId: peer2Owner,
			channel: 'qq_group',
			scope: 'group',
			text: '别人说「你是废物」',
			isReplyToBot: true,
			now: t
		});
		assert.equal(rQuoted.deltaTension, 0);

		// 5) Batch co-speaker who directly @ed the bot in the same group flush still evolves relation
		const batchPeer = resolveOrCreateQqPerson(db, { qqUin: '210003', nickname: '小李', masterQqUin: '100001', now: t });
		const latestPeer = resolveOrCreateQqPerson(db, { qqUin: '210004', nickname: '小王', masterQqUin: '100001', now: t });
		const router = new ModelRouter(() => ({ models: {} }));
		const affect = new AffectEngine(db, { now: () => t });
		const pipeline = new DialoguePipeline({ db, router, affect, getConfig: () => ({}), now: () => t });
		const gw = new QqGateway({
			db,
			pipeline,
			antiBan: {
				isTripped: () => false,
				isQuietHours: () => false,
				checkInboundAllowed: () => ({ allow: true, isMaster: false }),
				checkOutboundAllowed: () => ({ allow: true })
			},
			outbox: { enqueue: () => ({ ok: true }) },
			channel: { selfId: '999999', sendMessage: async () => ({ message_id: 'm1' }) },
			generateReplyFn: async () => '收到啦',
			getConfig: () => ({ qq: { groupMentionOnly: true, debounceMinMs: 0, debounceMaxMs: 0 } }),
			now: () => t
		});
		const fakeEntry = {
			chatType: 'group',
			groupId: '9002',
			person: latestPeer,
			isMaster: false,
			messages: [
				{ userId: '210003', nickname: '小李', text: '小鱼你真是废物', _person: batchPeer, _directed: true, mentioned: true, replyId: '', images: [], records: [], videos: [], forwards: [] },
				{ userId: '210004', nickname: '小王', text: '今天吃啥呀', _person: latestPeer, _directed: true, mentioned: true, replyId: '', images: [], records: [], videos: [], forwards: [] }
			]
		};
		await gw._runFlushGenerate('group:9002', fakeEntry);
		const batchEv = db.prepare("SELECT reason, delta_tension FROM relation_events WHERE owner_id = ?").get(`user:${batchPeer.canonical_id}`);
		assert.ok(batchEv);
		assert.ok(batchEv.reason.includes('语气冲撞摩擦'));
		assert.ok(batchEv.delta_tension > 0);
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('v23.3: fish-core tools, persona/dynamic context, and memewiki never leak into PTC mode or standard coding sessions', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-v23-ptc-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	process.env.FISH_CORE_DATA_DIR = dir;

	let registerCalls = 0;
	let includeCalls = 0;
	let includedRegistry = null;
	let memewikiCtx = null;
	let agentCreatedHandler = null;
	const cleanups = [];
	const wsDir = join(dir, 'workspace');

	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		webServer: { register: () => () => {} },
		tools: {
			register: () => { registerCalls += 1; return () => {}; },
			include: (reg) => { includeCalls += 1; includedRegistry = reg; return () => {}; }
		},
		systemPrompt: {
			context: (cfg) => {
				if (cfg?.name === 'fish-core:memewiki') memewikiCtx = cfg;
				return () => {};
			}
		},
		effect: (fn) => {
			const disp = typeof fn === 'function' ? fn() : null;
			if (typeof disp === 'function') cleanups.push(disp);
			return () => {};
		},
		on: (eventName, handler) => {
			if (eventName === 'agent/created') agentCreatedHandler = handler;
			return () => {};
		},
		agents: { onSessionStart: () => () => {} },
		get: (svc) => {
			if (svc === 'workspaceRegistry') return { ensure: async () => ({ path: wsDir, attachSession: async () => {} }) };
			return undefined;
		}
	};

	try {
		const applyRet = await apply(fakeCtx, { workspace: { dir: wsDir, enabled: true, autoAttachDesktopSessions: true } });
		assert.equal(applyRet, undefined);
		assert.equal(registerCalls, 0);
		assert.equal(includeCalls, 1);
		assert.ok(includedRegistry);

		// Unscoped view exposes all 22 tool definitions for DSH conflict checks & restrict()
		assert.equal(includedRegistry.getAll(undefined).length, 22);

		// PTC and standard coding sessions see ZERO fish_* tools
		const ptcAgent = { id: 'session-ptc-1', session: { id: 'session-ptc-1', header: { meta: { agentPreset: 'ptc' }, cwd: 'D:\\AI\\DSH' } }, ctx: {} };
		const opsPtcAgent = { id: 'session-ops-ptc', session: { id: 'session-ops-ptc', header: { meta: { agentPreset: 'ops-ptc' }, cwd: wsDir } }, ctx: {} };
		const stdAgent = { id: 'session-std-1', session: { id: 'session-std-1', header: { meta: { agentPreset: 'standard' }, cwd: 'D:\\AI\\DSH' } }, ctx: {} };
		assert.deepEqual(includedRegistry.getAll(ptcAgent), []);
		assert.equal(includedRegistry.get('fish_remember', ptcAgent), undefined);
		assert.deepEqual(includedRegistry.getAll(opsPtcAgent), []);
		assert.deepEqual(includedRegistry.getAll(stdAgent), []);

		// PTC session opened inside dedicated companion workspace must NOT be hijacked
		let opsPtcPersonaRegistered = false;
		opsPtcAgent.ctx = {
			systemPrompt: {
				section: () => { opsPtcPersonaRegistered = true; return () => {}; },
				context: () => () => {}
			},
			tools: { restrict: () => () => {}, guard: () => () => {}, getAll: () => [] },
			on: () => () => {}
		};
		agentCreatedHandler({ agent: opsPtcAgent });
		assert.equal(opsPtcPersonaRegistered, false);
		const dbCheck = openDatabase({ filePath: join(dir, 'fish-core.db') });
		try {
			const regCheck = new SessionRegistry(dbCheck);
			assert.equal(regCheck.has('session-ops-ptc'), false);
		} finally {
			dbCheck.close();
		}

		// Companion agent gets all 22 tools
		const compCtx = {
			systemPrompt: { section: () => () => {}, context: () => () => {} },
			tools: { restrict: () => () => {}, guard: () => () => {}, getAll: () => includedRegistry.getAll(undefined) },
			on: () => () => {}
		};
		const compAgent = { id: 'session-comp-1', session: { id: 'session-comp-1', header: { meta: { agentPreset: 'fish-core-companion' }, cwd: wsDir } }, ctx: compCtx };
		agentCreatedHandler({ agent: compAgent });
		assert.equal(includedRegistry.getAll(compAgent).length, 22);
		assert.ok(includedRegistry.get('fish_remember', compAgent));

		// Persona creator agent gets only fish_persona_studio
		const creatorCtx = {
			systemPrompt: { context: () => () => {} },
			tools: { register: () => { throw new Error('should not register directly when scoped_include is active'); } }
		};
		const creatorAgent = { id: 'session-creator-1', session: { id: 'session-creator-1', header: { meta: { agentPreset: 'fish-core-persona-creator' }, cwd: wsDir } }, ctx: creatorCtx };
		agentCreatedHandler({ agent: creatorAgent });
		assert.deepEqual(includedRegistry.getAll(creatorAgent).map((d) => d.name), ['fish_persona_studio']);

		// memewiki root context returns empty for PTC sessions
		assert.ok(memewikiCtx);
		assert.equal(memewikiCtx.text({ agent: ptcAgent }), '');
		assert.equal(memewikiCtx.text({ agent: opsPtcAgent }), '');

		// Companion agent strips tools:ptc-only section and ptc-mode step messages
		const handlers = new Map();
		const fakeCompCtx = {
			systemPrompt: { section: () => () => {}, context: () => () => {} },
			tools: { restrict: () => () => {}, guard: () => () => {}, getAll: () => [] },
			on: (ev, fn) => { handlers.set(ev, fn); return () => {}; }
		};
		mountCompanionAgent(fakeCompCtx, {
			staticPersonaText: '我是小鱼',
			getDynamicBlock: () => '[当前情境]',
			allowedToolNames: ['fish_remember'],
			blockThirdPartyPlugins: true
		});
		const asm = await handlers.get('system-prompt/assemble')(
			{ sections: [{ name: 'fish-core:persona', text: '我是小鱼' }, { name: 'tools:ptc-only', text: 'run_code only' }, { name: 'tools:sdk', text: 'sdk' }] },
			() => ({ sections: [{ name: 'fish-core:persona', text: '我是小鱼' }, { name: 'tools:ptc-only', text: 'run_code only' }, { name: 'tools:sdk', text: 'sdk' }] })
		);
		assert.deepEqual(asm.sections.map((s) => s.name), ['fish-core:persona']);
		const step = await handlers.get('agent/pre-step')(
			{},
			() => ({ kind: 'allow', messages: [{ source: { kind: 'ptc-mode' }, content: 'ptc' }, { source: { kind: 'user' }, content: 'hi' }] })
		);
		assert.equal(step.messages.length, 1);
		assert.equal(step.messages[0].source.kind, 'user');

		// purgeInvalidDesktopSessions removes legacy PTC rows
		const dbCheck2 = openDatabase({ filePath: join(dir, 'fish-core.db') });
		try {
			const reg = new SessionRegistry(dbCheck2);
			reg.register({ sessionId: 'session-legacy-ptc', channelId: 'dsh:session-legacy-ptc', ownerId: 'user:master', presetId: 'ops-ptc' });
			reg.purgeInvalidDesktopSessions();
			assert.equal(reg.has('session-legacy-ptc'), false);
		} finally {
			dbCheck2.close();
		}
	} finally {
		for (const fn of cleanups.reverse()) {
			try { fn(); } catch { /* ignore */ }
		}
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		rmSync(dir, { recursive: true, force: true });
	}
});
