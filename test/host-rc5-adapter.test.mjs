import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
	mountCompanionAgent, resolveSessionSpeaker, selectSafePresetId, SessionRegistry, sha256Hex
} from '../lib/host/adapter.js';
import { COMPACT_TOMBSTONE_MARKER, planRelationshipCompaction } from '../lib/host/compactor.js';
import { openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { buildStaticPersona } from '../lib/scene/compiler.js';
import { PERSONA_CREATOR_PRESET_ID } from '../lib/persona/presets.js';

function createFakeRc5AgentCtx() {
	const sections = [];
	const contexts = [];
	const listeners = new Map();
	const restrictions = [];
	let suppressed = false;

	return {
		sections,
		contexts,
		restrictions,
		listeners,
		isSuppressed: () => suppressed,
		agentCtx: {
			tools: {
				restrict: (spec) => restrictions.push(spec)
			},
			systemPrompt: {
				section: (s) => { sections.push(s); return () => {}; },
				context: (c) => { contexts.push(c); return () => {}; },
				suppressRuntimeContext: () => { suppressed = true; }
			},
			on: (ev, handler, opts) => {
				if (!listeners.has(ev)) listeners.set(ev, []);
				listeners.get(ev).push({ handler, prepend: Boolean(opts?.prepend) });
				return () => {};
			}
		}
	};
}

test('DSH 0.2.2-rc.5 Prefix Cache Invariant: static section stays byte-identical and per-turn dynamic context freezes cleanly', async () => {
	const fake = createFakeRc5AgentCtx();
	let dynamicTick = 0;
	const mounted = mountCompanionAgent(fake.agentCtx, {
		staticPersonaText: buildStaticPersona(DEFAULT_CONFIG.persona),
		getDynamicBlock: (turnKey) => `turn=${turnKey} counter=${++dynamicTick}`,
		allowedToolNames: ['fish_remember', 'fish_recall'],
		isMasterTurn: () => true
	});

	assert.equal(fake.sections.length, 1);
	assert.equal(fake.sections[0].complete, true);
	assert.equal(fake.sections[0].interpolate, false);
	assert.equal(fake.isSuppressed(), true);
	assert.equal(fake.contexts[0].required, true);
	assert.equal(fake.contexts[0].interpolate, false);
	assert.ok(Number.isFinite(fake.contexts[0].order), 'dynamic context MUST specify finite order to prevent DSH prompt context crash');
	assert.deepEqual(fake.restrictions[0].allow, ['fish_recall', 'fish_remember']);

	// 连续 20 轮校验静态文本哈希 100% 不变
	const hashes = new Set();
	for (let i = 0; i < 20; i++) {
		hashes.add(sha256Hex(fake.sections[0].text));
	}
	assert.equal(hashes.size, 1);

	// 同一回合多步工具调用时，动态上下文绝不改变（杜绝 RC5 <system-reminder> 通胀）
	mounted.setTurnFreezeKey('sess1#5');
	const step1 = fake.contexts[0].text();
	const step2 = fake.contexts[0].text();
	const step3 = fake.contexts[0].text();
	assert.equal(step1, step2);
	assert.equal(step2, step3);
	assert.equal(dynamicTick, 1);

	// 切到下一回合后才更新
	mounted.setTurnFreezeKey('sess1#6');
	const nextTurnText = fake.contexts[0].text();
	assert.notEqual(nextTurnText, step1);
	assert.equal(dynamicTick, 2);

	// system-prompt/assemble 与 agent/pre-step 剥离编码宿主注入段
	const assemble = fake.listeners.get('system-prompt/assemble')[0].handler;
	const assembled = await assemble(null, null, async () => ({
		sections: [
			{ name: 'harness:identity', text: 'x' },
			{ name: 'harness:source', text: 'coding bloat' },
			{ name: 'mcp:filesystem', text: 'mcp' },
			{ name: 'tool:bash', text: 'bash' },
			{ name: 'fish-core:persona', text: 'persona' }
		]
	}));
	assert.deepEqual(assembled.sections.map((s) => s.name), ['harness:identity', 'fish-core:persona']);

	const preStep = fake.listeners.get('agent/pre-step')[0].handler;
	const stepOut = await preStep({}, async () => ({
		messages: [
			{ source: { kind: 'agent-instructions' }, content: [] },
			{ source: { kind: 'time-context' }, content: [] },
			{ source: { kind: 'skill-catalog' }, content: [] },
			{ source: { kind: 'user/chat' }, content: [] }
		]
	}));
	assert.deepEqual(stepOut.messages.map((m) => m.source.kind), ['user/chat']);

	// tools/pre-execute: 非法工具拦截 + 非主人写保护 + 同参 3 次熔断
	const preExec = fake.listeners.get('tools/pre-execute')[0].handler;
	const denyBash = await preExec({ name: 'bash', input: {} });
	assert.equal(denyBash.kind, 'deny');

	assert.equal((await preExec({ name: 'fish_recall', input: { query: '猫' } })).kind, 'allow');
	assert.equal((await preExec({ name: 'fish_recall', input: { query: '猫' } })).kind, 'allow');
	const thirdLoop = await preExec({ name: 'fish_recall', input: { query: '猫' } });
	assert.equal(thirdLoop.kind, 'deny');
});

test('PTC and persona-creator preset avoidance & desktop companion session resolves user:master (never unknown)', () => {
	assert.equal(selectSafePresetId([{ id: PERSONA_CREATOR_PRESET_ID }, { id: 'tool-executor-ptc' }, { id: 'alpha-custom' }, { id: 'standard' }]), 'standard');
	assert.equal(selectSafePresetId([{ id: PERSONA_CREATOR_PRESET_ID }, { id: 'tool-executor-ptc' }, { id: 'default-chat' }]), 'default-chat');

	const patchYml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
	assert.ok(patchYml.includes('preset-fish-core-persona-creator'));
	assert.ok(patchYml.includes("@deepseek-ai/dsh-agent-preset"));
	assert.ok(patchYml.includes("@deepseek-ai/dsh-persona"));
	assert.ok(patchYml.includes('complete: true'));

	const db = openDatabase({ filePath: ':memory:' });
	const reg = new SessionRegistry(db);
	reg.register({ sessionId: 'desk-1', channelId: 'dsh:main', ownerId: 'user:master' });
	reg.register({ sessionId: 'qq-1', channelId: 'private:100001', ownerId: 'user:master' });
	assert.equal(reg.has('desk-1'), true);
	assert.equal(reg.has('qq-1'), true);

	const sp = resolveSessionSpeaker(db, { sessionId: 'desk-1', channel: 'dsh', sourceUserId: '', isRegisteredSession: true });
	assert.equal(sp.ownerId, 'user:master');
	assert.equal(sp.isMaster, true);

	assert.equal(reg.retireQqSessions(), 1);
	assert.equal(reg.has('qq-1'), false);
	assert.equal(reg.has('desk-1'), true);
	assert.equal(reg.remove('desk-1'), 1);
	assert.equal(reg.has('desk-1'), false);
	db.close();
});

test('Chinese relationship compactor preserves protected boundaries and matches DSH 0.2.x surfaceOp contract', () => {
	const events = [
		{ seq: 0, type: 'system/message', surfaceOp: { op: 'append' }, data: { content: 'sys' } },
		{ seq: 1, type: 'user/message', surfaceOp: { op: 'append' }, data: { content: '记得周五帮我提醒买花，我好喜欢白玫瑰啊哈哈哈哈哈哈' } },
		{ seq: 2, type: 'assistant/message', surfaceOp: { op: 'append' }, data: { content: '记着呢，周五提醒你买白玫瑰。'.repeat(15) } },
		{ seq: 3, type: 'user/message', surfaceOp: { op: 'append' }, data: { source: { kind: 'runtime-context' }, content: 'snapshot' } },
		{ seq: 4, type: 'user/message', surfaceOp: { op: 'append' }, data: { content: '昨天其实挺委屈的，不过跟你说完开心多了，谢谢小鱼陪我那么晚。'.repeat(12) } },
		{ seq: 5, type: 'assistant/message', surfaceOp: { op: 'append' }, data: { content: '那当然，我一直都在这边看着你呢。'.repeat(12) } },
		// tail (kept untouched)
		{ seq: 6, type: 'user/message', surfaceOp: { op: 'append' }, data: { content: '最近天冷' } },
		{ seq: 7, type: 'assistant/message', surfaceOp: { op: 'append' }, data: { content: '多穿点' } }
	];

	const plan = planRelationshipCompaction(events, { keepTailCount: 2, minChars: 200, relationStage: 'close' });
	assert.ok(plan);
	assert.equal(plan.runs.length, 2);
	// 验证绝没有遮蔽 seq 0 或 seq 3 (runtime-context)
	for (const run of plan.runs) {
		assert.equal(run.sourceEventSeqs.includes(0), false);
		assert.equal(run.sourceEventSeqs.includes(3), false);
		assert.equal(run.tombstoneEvent.type, 'user/message');
		assert.equal(run.tombstoneEvent.surfaceOp.op, 'replace');
		assert.deepEqual(run.tombstoneEvent.sourceEventSeqs, run.sourceEventSeqs);
		assert.ok(run.tombstoneEvent.data.content[0].text.includes(COMPACT_TOMBSTONE_MARKER));
	}
});

test('Dynamic context fallback injects per-turn updates via system-prompt/assemble when context() throws, and falls back to section() without on()', async () => {
	const fake = createFakeRc5AgentCtx();
	const warns = [];
	let dynamicTick = 0;
	fake.agentCtx.systemPrompt.context = () => {
		throw new Error('prompt context "fish-core:dynamic" order must be a finite number');
	};

	const mounted = mountCompanionAgent(fake.agentCtx, {
		staticPersonaText: '静态人格正文',
		getDynamicBlock: (turnKey) => `turn=${turnKey} counter=${++dynamicTick}`,
		log: (level, msg) => { if (level === 'warn') warns.push(msg); }
	});

	// 1. 挂载阶段不抛错且不提前凝固开场占位文本
	assert.equal(warns.length, 1);
	assert.equal(fake.sections.length, 1);
	assert.equal(dynamicTick, 0);

	// 2. 切到 sess#1 后，同一回合多次 assemble 保持同一文本且只求值一次
	const assemble = fake.listeners.get('system-prompt/assemble')[0].handler;
	mounted.setTurnFreezeKey('sess#1');
	const out1a = await assemble(null, null, async () => ({
		sections: [{ name: 'fish-core:persona', text: '静态人格正文' }]
	}));
	const out1b = await assemble(null, null, async () => ({
		sections: [{ name: 'fish-core:persona', text: '静态人格正文' }]
	}));
	const dyn1a = out1a.sections.find((s) => s.name === 'fish-core:dynamic:fallback');
	const dyn1b = out1b.sections.find((s) => s.name === 'fish-core:dynamic:fallback');
	assert.ok(dyn1a && dyn1b);
	assert.equal(dyn1a.text, 'turn=sess#1 counter=1');
	assert.equal(dyn1b.text, dyn1a.text);
	assert.equal(dynamicTick, 1);

	// 3. 切到 sess#2 后，动态段随之刷新，不会永久卡在占位文本
	mounted.setTurnFreezeKey('sess#2');
	const out2 = await assemble(null, null, async () => ({
		sections: [{ name: 'fish-core:persona', text: '静态人格正文' }]
	}));
	const dyn2 = out2.sections.find((s) => s.name === 'fish-core:dynamic:fallback');
	assert.ok(dyn2);
	assert.equal(dyn2.text, 'turn=sess#2 counter=2');
	assert.equal(dynamicTick, 2);

	// 4. 若缺失 agentCtx.on 且 context() 抛错，则安全降级为 section()
	const staticOnly = createFakeRc5AgentCtx();
	staticOnly.agentCtx.systemPrompt.context = () => {
		throw new Error('prompt context "fish-core:dynamic" order must be a finite number');
	};
	delete staticOnly.agentCtx.on;
	mountCompanionAgent(staticOnly.agentCtx, {
		staticPersonaText: '静态人格正文',
		getDynamicBlock: () => 'fallback-once'
	});
	assert.equal(staticOnly.sections.length, 2);
	assert.equal(staticOnly.sections[1].name, 'fish-core:dynamic:fallback');
	assert.equal(staticOnly.sections[1].text, 'fallback-once');
});
