import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, addOpenLoop } from '../lib/memory/store.js';
import { upsertEdge, expandDistantPprCandidates } from '../lib/memory/graph.js';
import {
	computeOccSalience,
	recordSynapticTag,
	runReverseCapture,
	revokeCognitionForAtomIds,
	getSynapticStats
} from '../lib/cognition/synaptic-tag.js';
import {
	evaluateCompanionEvc,
	recordTurnDecision,
	applyTurnOutcomeCredit
} from '../lib/cognition/evc-governor.js';
import { stepDmn } from '../lib/life/dmn.js';
import { runSleepConsolidation } from '../lib/life/consolidate.js';
import { sleepCompute } from '../lib/memory/sleep-compute.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { SoulEventBus } from '../lib/runtime/event-bus.js';
import { pickGentlePrivateThought, recordNocturnalThought } from '../lib/persona/inner-life.js';
import { createRoutesHandler } from '../lib/routes.js';
import { runLifeTick } from '../lib/life/tick.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);

function makeDb() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, T0);
	return db;
}

test('v20.1 C1: OCC salience, reverse capture (related only), strict partition isolation & exact revocation', () => {
	const db = makeDb();
	try {
		const aWeak = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '最近胃不太舒服，饭后总胀', now: T0 });
		const aNoise = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '买了两支蓝色中性笔', now: T0 + 1000 });
		const aGroup = addMemory(db, { ownerId: 'user:master', scope: 'group', groupId: 'g1', content: '群里有人说胃疼', now: T0 + 2000 });
		const aTrig = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '去医院复查折腾了一下午', now: T0 + 3 * HOUR });

		// 既有边缘权重测试
		upsertEdge(db, { srcId: aWeak.id, dstId: aTrig.id, edgeType: 'causal', weight: 0.55, reason: 'init', now: T0 + 3 * HOUR });

		recordSynapticTag(db, { atomId: aWeak.id, ownerId: 'user:master', scope: 'private', salience: 0.25, now: T0 });
		recordSynapticTag(db, { atomId: aNoise.id, ownerId: 'user:master', scope: 'private', salience: 0.20, now: T0 + 1000 });
		recordSynapticTag(db, { atomId: aGroup.id, ownerId: 'user:master', scope: 'group', groupId: 'g1', salience: 0.30, now: T0 + 2000 });

		const occ = computeOccSalience({ goalRelevance: 0.9, expectationViolation: 0.8, normViolation: 0.2, goalCongruence: -0.7 });
		assert.equal(occ.prpTriggered, true);
		assert.ok(occ.salience >= 0.62);

		const cap = runReverseCapture(db, {
			triggerAtomId: aTrig.id,
			ownerId: 'user:master',
			scope: 'private',
			salience: occ.salience,
			now: T0 + 3 * HOUR
		});
		assert.equal(cap.triggered, true);
		assert.equal(cap.captured.length, 1);
		assert.equal(cap.captured[0].tagAtomId, aWeak.id);

		const boostedEdge = db.prepare("SELECT weight FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = 'causal'").get(aWeak.id, aTrig.id);
		assert.ok(boostedEdge.weight > 0.55);

		// 绑定溯源私密念头，然后精确撤回
		const tht = recordNocturnalThought(db, {
			kind: 'dmn_dual',
			content: '想起胃不舒服和医院复查',
			ownerId: 'user:master',
			scope: 'private',
			sourceAtomIds: [aWeak.id, aTrig.id],
			now: T0 + 3 * HOUR + 1000
		});
		const rev = revokeCognitionForAtomIds(db, [aWeak.id], { now: T0 + 3 * HOUR + 2000 });
		assert.equal(rev.revokedCaptures, 1);
		assert.equal(rev.revokedThoughts, 1);

		const restored = db.prepare("SELECT weight FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = 'causal'").get(aWeak.id, aTrig.id);
		assert.ok(Math.abs(restored.weight - 0.55) < 0.0001);
		assert.equal(db.prepare('SELECT status FROM private_thoughts WHERE id = ?').get(tht.id).status, 'revoked');
		assert.equal(pickGentlePrivateThought(db, { ownerId: 'user:master', affectState: { distress: false }, scene: 'casual_chat', now: T0 + 4 * HOUR }), '');

		const stats = getSynapticStats(db, { ownerId: 'user:master', scope: 'private', now: T0 + 4 * HOUR });
		assert.equal(stats.revokedCaptures, 1);
		assert.equal(stats.activeCaptures, 0);
	} finally {
		db.close();
	}
});

test('v20.2 C2: importance-weighted DMN charging, 2-hop PPR dual anchor, read-time revocation & no invented loops', () => {
	const db = makeDb();
	try {
		const aOld = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '上周去拔智齿挺疼的', keywords: '牙医 智齿', now: T0 - 5 * DAY });
		const aMid = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '牙医嘱咐三天别吃辣', keywords: '牙医 忌口', now: T0 - 2 * DAY });
		const aNew = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '今天终于能正常吃火锅了', keywords: '火锅 忌口', now: T0 - HOUR });
		upsertEdge(db, { srcId: aOld.id, dstId: aMid.id, edgeType: 'entity', weight: 0.9, reason: '牙医', bidirectional: true, now: T0 - 2 * DAY });
		upsertEdge(db, { srcId: aMid.id, dstId: aNew.id, edgeType: 'causal', weight: 0.88, reason: '恢复', bidirectional: true, now: T0 - HOUR });

		// 重要度加权蓄能快于低显著态
		const chargeLow = stepDmn({ db, prevCharge: 0, idleMs: 200_000, dtMinutes: 15, recentSalience: 0, now: T0 }).charge;
		const chargeHigh = stepDmn({ db, prevCharge: 0, idleMs: 200_000, dtMinutes: 15, recentSalience: 0.95, now: T0 }).charge;
		assert.ok(chargeHigh > chargeLow);

		// 2-hop PPR 扩散命中 >=3 天旧记忆
		const ppr = expandDistantPprCandidates(db, { seedAtomId: aNew.id, ownerId: 'user:master', scope: 'private', minAgeMs: 3 * DAY, now: T0 });
		assert.equal(ppr.length, 1);
		assert.equal(ppr[0].id, aOld.id);
		assert.equal(ppr[0].hop, 2);

		// 触发双锚点 DMN（默认零 LLM）且不伪造 open_loops
		const loopsBefore = db.prepare('SELECT COUNT(*) AS n FROM open_loops').get().n;
		const res = stepDmn({ db, prevCharge: 0.99, idleMs: 200_000, now: T0, config: { dmnFlashPolishDailyCap: 0 } });
		assert.equal(res.dualAnchor, true);
		assert.equal(res.sourceAtomIds.includes(aOld.id), true);
		assert.equal(db.prepare('SELECT COUNT(*) AS n FROM open_loops').get().n, loopsBefore);

		// 模拟外部直接把旧原子标 deleted（未走撤回函数），读时防御性校验仍必须拦截并吊销
		db.prepare("UPDATE memory_atoms SET status = 'deleted' WHERE id = ?").run(aOld.id);
		assert.equal(pickGentlePrivateThought(db, { ownerId: 'user:master', affectState: { distress: false }, scene: 'casual_chat', now: T0 + 1000 }), '');
		assert.equal(db.prepare('SELECT status FROM private_thoughts WHERE id = ?').get(res.thoughtId).status, 'revoked');

		// 若存在 open_loop，绝不修改其 due_at
		const lp = addOpenLoop(db, { ownerId: 'user:master', topic: '牙医拆线复查', dueAt: T0 + 99999, now: T0 + 2000 });
		const resLoop = stepDmn({ db, prevCharge: 0.99, idleMs: 200_000, now: T0 + 3000 });
		assert.match(resLoop.thought, /牙医拆线复查/);
		assert.equal(db.prepare('SELECT due_at FROM open_loops WHERE id = ?').get(lp.id).due_at, T0 + 99999);
	} finally {
		db.close();
	}
});

test('v20.3 Sleep consolidation persists residualMoodPct & replays active C1 captures safely', async () => {
	const db = makeDb();
	try {
		const affect = new AffectEngine(db, { now: () => T0 });
		affect.saveState({ ...affect.loadState('user:master'), moodPct: 90, valence: 0.72 }, 'user:master');

		const a1 = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '最近胃不太舒服', now: T0 - 2 * HOUR });
		const a2 = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '去医院复查拿到报告', now: T0 });
		recordSynapticTag(db, { atomId: a1.id, ownerId: 'user:master', scope: 'private', salience: 0.25, now: T0 - 2 * HOUR });
		runReverseCapture(db, { triggerAtomId: a2.id, ownerId: 'user:master', scope: 'private', salience: 0.85, now: T0 });

		const res = runSleepConsolidation({ db, dayKey: '2026-12-19', affectEngine: affect, now: T0 });
		assert.equal(res.residualMoodApplied, true);
		assert.equal(res.residualMoodPct, 84);
		assert.equal(affect.loadState('user:master').moodPct, 84);
		assert.equal(res.replayedCaptures, 1);

		const sc = await sleepCompute(db, { ownerId: 'user:master', force: true, now: T0 + 1000 });
		assert.equal(sc.written, true);
		const brief = db.prepare("SELECT brief FROM cognitive_briefs WHERE owner_id = 'user:master'").get()?.brief || '';
		assert.match(brief, /近期在意脉络/);

		// tick.js 入睡分支也正确透传 affectEngine
		const tickRes = runLifeTick({ db, affectEngine: affect, now: T0 + 2 * HOUR, dtMinutes: 15, cognitionLoopConfig: { dmnImportanceBoost: 0.45 } });
		assert.ok(tickRes.state);
	} finally {
		db.close();
	}
});

test('v20.4 C3 EVC governor bounds, cross-turn credit & SoulEventBus / routes sanitization', async () => {
	const db = makeDb();
	try {
		const dec = evaluateCompanionEvc(db, {
			ownerId: 'user:master', scope: 'private', scene: 'casual_chat', shape: 'brief_ack',
			hasDmnThought: true, userText: '嗯', now: T0
		});
		assert.ok(['brief_ack', 'quiet_space', 'warm_engage'].includes(dec.chosenAction));
		recordTurnDecision(db, { turnId: 'trn_1', ownerId: 'user:master', scope: 'private', decision: dec, now: T0 });

		const cred = applyTurnOutcomeCredit(db, {
			ownerId: 'user:master', scope: 'private', userText: '别提了，烦死了', now: T0 + 5000
		});
		assert.equal(cred.credited, true);
		assert.ok(cred.reward < 0);
		assert.ok(cred.weights.w_int >= 0.50 && cred.weights.w_int <= 1.80);

		// C4 SoulEventBus 自动剔除隐私正文键
		const bus = new SoulEventBus({ now: () => T0 });
		bus.emit('cognition', {
			cognition: {
				hippocampus: { activeTags: 2, activeCaptures: 1, content: 'SECRET_LEAK' },
				amygdala: { salience: 0.72, thought: 'SECRET_THOUGHT' },
				dmn: { charge: 0.55 },
				pfc: { action: 'warm_engage', evcScore: 0.41 },
				model: { tier: 'high' },
				text: 'SECRET_TEXT'
			}
		});
		const snapStr = JSON.stringify(bus.snapshot().cognition);
		assert.doesNotMatch(snapStr, /SECRET_LEAK|SECRET_THOUGHT|SECRET_TEXT/);

		// /cognition/telemetry 与 DELETE /memories/:id 级联撤回
		const a1 = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '最近头疼', now: T0 });
		const a2 = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '医院开药', now: T0 + HOUR });
		recordSynapticTag(db, { atomId: a1.id, ownerId: 'user:master', scope: 'private', salience: 0.25, now: T0 });
		runReverseCapture(db, { triggerAtomId: a2.id, ownerId: 'user:master', scope: 'private', salience: 0.85, now: T0 + HOUR });

		const handler = createRoutesHandler({ db, soulBus: bus, getConfig: () => ({ cognitionLoop: { enabled: true } }) });
		const invoke = (method, path) => new Promise((resolve) => {
			let status = 200;
			let raw = '';
			const req = { method, url: path, headers: { host: '127.0.0.1' }, on: () => {} };
			const res = {
				writeHead: (c) => { status = c; },
				end: (b) => { raw += String(b || ''); resolve({ status, body: JSON.parse(raw || '{}') }); }
			};
			handler(req, res, path);
		});

		const tel = await invoke('GET', '/cognition/telemetry');
		assert.equal(tel.status, 200);
		assert.equal(tel.body.ok, true);
		assert.equal(tel.body.regions.hippocampus.activeCaptures, 1);

		const del = await invoke('DELETE', `/memories/${encodeURIComponent(a1.id)}`);
		assert.equal(del.status, 200);
		assert.equal(del.body.cognitionRevoked.revokedCaptures, 1);
	} finally {
		db.close();
	}
});

test('v20.5 C2: sparse-graph DMN falls back to listDistantRollupAnchors without polluting sourceAtomIds', () => {
	const db = makeDb();
	try {
		const rollups = new EpisodeRollupStore(db, { now: () => T0 - 5 * DAY });
		const dayKey = new Date(T0 - 5 * DAY).toISOString().slice(0, 10);
		rollups.upsert({ ownerId: 'user:master', scope: 'private', level: 'day', periodKey: dayKey, text: '那天下雨路滑差点把耳机摔进水坑', fromTs: T0 - 5 * DAY, toTs: T0 - 5 * DAY });
		rollups.upsert({ ownerId: 'user:other', scope: 'private', level: 'day', periodKey: dayKey, text: '紫玉街秘密耳机评测', fromTs: T0 - 5 * DAY, toTs: T0 - 5 * DAY });
		addMemory(db, { ownerId: 'user:master', scope: 'private', content: '今天终于换了个新的降噪耳机', keywords: '耳机 降噪', now: T0 - HOUR });

		const res = stepDmn({ db, prevCharge: 0.99, idleMs: 240_000, now: T0 });
		assert.equal(res.dualAnchor, true);
		assert.equal(res.anchorB?.kind, 'episode_rollup');
		assert.match(res.bridgeReason, /^rollup_cue:/);
		assert.doesNotMatch(res.thought, /紫玉街/);
		assert.equal(res.sourceAtomIds.includes(res.anchorB.id), false);
	} finally {
		db.close();
	}
});
