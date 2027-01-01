import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, addOpenLoop, markMemoriesUsed, recordEvent } from '../lib/memory/store.js';
import { PersonaIdentityStore, activePreferences } from '../lib/persona/identity.js';
import { advancePursuitStep, ensurePursuitForInterest, listPursuits } from '../lib/life/pursuits.js';
import { stepFlowState } from '../lib/life/flow.js';
import { evaluateProcrastinationOrAbandon } from '../lib/life/drives.js';
import { runLifeTick, defaultLifeState } from '../lib/life/tick.js';
import { loadWeightedEventPool } from '../lib/life/pool.js';
import { evaluateReunionState } from '../lib/life/reunion.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';

const T0 = Date.UTC(2026, 0, 1, 2, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;

function makeDb(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T0);
	return db;
}

test('XI-1: private pursuit completion never writes preference_ledger or leaks into group/guest identity summaries', (t) => {
	const db = makeDb(t);
	const identity = new PersonaIdentityStore(db, { now: () => T0 + 10 * MIN });
	const arc = ensurePursuitForInterest(db, { ownerId: 'user:master', topic: '苔灯渡', category: 'reading', now: T0 });
	let cur = arc;
	let res = null;
	for (let i = 1; i <= 5; i += 1) {
		res = advancePursuitStep(db, { arcId: cur.id, dayKey: '2026-01-01', now: T0 + i * MIN });
		cur = res.arc;
	}
	assert.equal(cur.stage, 'completed');
	assert.ok(cur.room_object_id);
	assert.ok(cur.crystallized_taste);
	assert.ok(res.milestone);

	// Does NOT pollute preference_ledger
	const pref = db.prepare('SELECT * FROM preference_ledger WHERE topic = ?').get('苔灯渡');
	assert.equal(pref, undefined);
	assert.equal(identity.renderIdentitySummary({ includeReflected: false }).includes('苔灯渡'), false);
	assert.equal(identity.renderIdentitySummary({ includeReflected: true }).includes('苔灯渡'), false);

	// Pre-existing public preference (including dislike) retains its original origin/polarity/reason
	identity.upsertPreference({
		topic: '夜宵配方',
		polarity: 'dislike',
		strength: 0.75,
		reason: '太晚吃容易睡不着',
		origin: 'user_seed'
	});
	const sameArc = ensurePursuitForInterest(db, { ownerId: 'user:master', topic: '夜宵配方', now: T0 + 20 * MIN });
	for (let i = 1; i <= 5; i += 1) {
		advancePursuitStep(db, { arcId: sameArc.id, dayKey: '2026-01-01', now: T0 + (20 + i) * MIN });
	}
	const preserved = db.prepare('SELECT * FROM preference_ledger WHERE topic = ?').get('夜宵配方');
	assert.equal(preserved.origin, 'user_seed');
	assert.equal(preserved.polarity, 'dislike');
	assert.equal(preserved.reason, '太晚吃容易睡不着');

	// Legacy pursuit_complete row is hidden from group/guest projections while readable in master private
	db.prepare(`
		INSERT INTO preference_ledger (id, topic, polarity, strength, reason, origin, updated_at)
		VALUES ('legacy_p1', '旧私房稿', 'like', 0.9, '旧版完稿', 'pursuit_complete', ?)
	`).run(T0);
	assert.equal(activePreferences(db, T0 + DAY, false).some((p) => p.topic === '旧私房稿'), false);
	assert.equal(identity.renderIdentitySummary({ includeReflected: false }).includes('旧私房稿'), false);
	assert.equal(activePreferences(db, T0 + DAY, true).some((p) => p.topic === '旧私房稿'), true);
	assert.equal(identity.renderIdentitySummary({ includeReflected: true }).includes('旧私房稿'), true);
});

test('XI-2: body clock gap does not age a new action, produces zero phantom open-loops/drafts, and reunion avoids +5 overcount', (t) => {
	const db = makeDb(t);

	// New action always starts with elapsedMin === 0 regardless of dtMinutes
	const freshFlow = stepFlowState(null, {
		dtMinutes: 120,
		sleepPressure: 0.2,
		newAction: { id: 'a1', kind: 'pursuit', title: '抄配方', source: 'life:pursuit:1' }
	});
	assert.equal(freshFlow.elapsedMin, 0);

	// Self-paced pursuit interrupted by fatigue records life_events('abandoned') but zero user open_loops
	const abandonRes = evaluateProcrastinationOrAbandon({
		db,
		activeTask: { id: 'p1', kind: 'pursuit', title: '把终于满意的顺口版抄到配方卡上', source: 'life:pursuit:arc_1', elapsedMin: 90, fatigueCapMin: 75 },
		energy: 0.2,
		sleepPressure: 0.88,
		now: T0 + 2 * 3_600_000
	});
	assert.equal(abandonRes.abandoned, true);
	assert.equal(db.prepare('SELECT COUNT(*) AS c FROM open_loops').get().c, 0);
	assert.equal(db.prepare("SELECT COUNT(*) AS c FROM life_events WHERE kind = 'abandoned'").get().c, 1);

	// 120-minute cadence completing a full 5-step pursuit produces 0 phantom open-loops and 0 share drafts
	const db2 = makeDb(t);
	const identity2 = new PersonaIdentityStore(db2, { now: () => T0 });
	identity2.upsertPreference({ topic: '夜宵配方', polarity: 'like', strength: 0.9, reason: '暖胃', origin: 'seed' });
	ensurePursuitForInterest(db2, { ownerId: 'user:master', topic: '夜宵配方', now: T0 });
	let now = T0;
	for (let i = 0; i < 60; i += 1) {
		now += 120 * MIN;
		runLifeTick({ db: db2, now, dtMinutes: 120, seed: 42 + i, moodPct: 70 });
	}
	assert.equal(db2.prepare('SELECT COUNT(*) AS c FROM open_loops').get().c, 0);
	assert.equal(db2.prepare('SELECT COUNT(*) AS c FROM life_draftbox').get().c, 0);
	const completed = listPursuits(db2, { ownerId: 'user:master', includeFinished: true }).filter((a) => a.stage === 'completed');
	assert.equal(completed.length, 1);

	// Single 120-minute sleep gap on a 15-minute cadence still creates 0 phantom open-loops
	const db3 = makeDb(t);
	ensurePursuitForInterest(db3, { ownerId: 'user:master', topic: '夜宵配方', now: T0 });
	runLifeTick({ db: db3, now: T0 + 15 * MIN, dtMinutes: 15, seed: 7, moodPct: 70 });
	runLifeTick({ db: db3, now: T0 + 135 * MIN, dtMinutes: 120, seed: 8, moodPct: 70 });
	runLifeTick({ db: db3, now: T0 + 150 * MIN, dtMinutes: 15, seed: 9, moodPct: 70 });
	assert.equal(db3.prepare('SELECT COUNT(*) AS c FROM open_loops').get().c, 0);

	// Explicit real user open_loop still enters the weighted event pool
	addOpenLoop(db2, { ownerId: 'user:master', scope: 'private', topic: '周末去修相机', detail: '约好了周六问一下', dueAt: now + DAY, now });
	const pool = loadWeightedEventPool({ db: db2, dayKey: '2026-01-06', drives: defaultLifeState(now).drives, moodPct: 70, now });
	assert.equal(pool.some((item) => item.kind === 'social' && item.title.includes('周末去修相机')), true);

	// Reunion count must NOT double-count life_events(kind='pursuit') alongside pursuit_steps
	const db4 = makeDb(t);
	const arc4 = ensurePursuitForInterest(db4, { ownerId: 'user:master', topic: '折纸小船', now: T0 });
	for (let i = 1; i <= 5; i += 1) {
		const ts = T0 + i * 3_600_000;
		const adv = advancePursuitStep(db4, { arcId: arc4.id, dayKey: '2026-01-01', now: ts });
		db4.prepare(`
			INSERT INTO life_events (id, day_key, kind, title, detail, witnessed, source, slot, duration_min, energy_delta, mood_delta, shared, seed, created_at)
			VALUES (?, '2026-01-01', 'pursuit', ?, ?, 1, ?, ?, 15, -0.03, 0.02, 0, 1, ?)
		`).run(`lev_p_${i}`, adv.step.summary, adv.step.summary, `life:pursuit:${arc4.id}`, `pursuit:${arc4.id}`, ts);
	}
	db4.prepare(`
		INSERT INTO life_events (id, day_key, kind, title, detail, witnessed, source, slot, duration_min, energy_delta, mood_delta, shared, seed, created_at)
		VALUES ('lev_non_p', '2026-01-01', 'routine', '听雨', '听雨', 1, 'life_pool:routine:rain', 'rain', 15, 0, 0.02, 0, 1, ?)
	`).run(T0 + 6 * 3_600_000);
	const re = evaluateReunionState(db4, { ownerId: 'user:master', lastChatAt: T0, now: T0 + 20 * DAY });
	assert.equal(re.triggered, true);
	assert.equal(re.realLifeCount, 6);
});

test('XI-3: markMemoriesUsed reinforces exact/natural/bare value answers and rejects wrong/denial/echo/vague/quoted/cancel/user-echoed replies', async (t) => {
	const value = '北湖';
	const subject = '本群徒步集合地点';
	const fact = `${subject}是${value}`;
	const cases = [
		['exact', fact, false, 1],
		['natural', `咱们到${value}碰头就行。`, false, 1],
		['bare', value, false, 1],
		['wrong', `${subject}是西岗。`, false, 0],
		['denial', `${subject}我不记得了。`, false, 0],
		['echo', `${subject}是什么来着？`, false, 0],
		['vague', '嗯，我记得。', false, 0],
		['quoted', `你刚刚问「${subject}是什么」，我得想想`, false, 0],
		['cancel', fact, true, 0]
	];

	for (const [arm, replyText, cancelled, expected] of cases) {
		const db = makeDb(t);
		const sourceEventId = recordEvent(db, { ownerId: 'user:master', channelId: 'group:maple', content: fact, now: T0 });
		const mem = addMemory(db, { ownerId: 'user:master', scope: 'group', groupId: 'maple', kind: 'fact', content: fact, sourceEventId, now: T0 });
		assert.ok(mem.stored);
		const nowFn = () => T0 + 3 * DAY + 3_600_000;
		const pipe = new DialoguePipeline({
			db,
			getConfig: () => DEFAULT_CONFIG,
			now: nowFn,
			router: new ModelRouter(() => DEFAULT_CONFIG, { now: nowFn }),
			usage: new UsageTracker(db, { now: nowFn }),
			affect: new AffectEngine(db, { now: nowFn }),
			embedder: { enabled: false }
		});
		const turn = await pipe.prepareTurn({
			sessionId: `xi3-${arm}`,
			scope: 'group',
			ownerId: 'user:master',
			groupId: 'maple',
			channelId: 'group:maple',
			channel: 'qq_group',
			isMaster: true,
			text: `${subject}是什么？`
		});
		assert.equal(turn.recalled.items.some((m) => m.id === mem.id), true, `arm=${arm} recalled`);
		pipe.finishTurn({
			turnId: turn.turnId,
			recalledIds: turn.recalled.items.map((m) => m.id),
			replyText,
			cancelled
		});
		const count = db.prepare('SELECT access_count FROM memory_atoms WHERE id = ?').get(mem.id).access_count;
		assert.equal(count, expected, `arm=${arm} reply=${replyText}`);
	}

	// Swapped value, negation/correction, and user-supplied-answer checks
	const db = makeDb(t);
	const mEast = addMemory(db, { ownerId: 'user:master', scope: 'group', groupId: 'east', kind: 'fact', content: `${subject}是东岸`, now: T0 });
	assert.deepEqual(markMemoriesUsed(db, [mEast.id], `${subject}是北湖`, T0 + 1000), []);
	assert.deepEqual(markMemoriesUsed(db, [mEast.id], '不是东岸，是西岗', T0 + 1000), []);
	assert.deepEqual(markMemoriesUsed(db, [mEast.id], '不是西岗，是东岸', T0 + 1000), [mEast.id]);
	assert.deepEqual(markMemoriesUsed(db, [mEast.id], '对，是东岸', T0 + 1000, { userText: `${subject}是东岸吗？` }), []);
});
