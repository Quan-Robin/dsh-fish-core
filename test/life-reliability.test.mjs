import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { UsageTracker, dateKeyOf } from '../lib/models/router.js';
import { BodyEngine } from '../lib/persona/body.js';
import { computeBodyState } from '../lib/persona/inner-life.js';
import { evaluateTokenMetabolism } from '../lib/life/metabolism.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { auditAndRepairConsistency, collectDayFactTriples } from '../lib/life/audit.js';
import { replayDay } from '../lib/life/replay.js';

const T = Date.parse('2026-12-12T12:00:00+08:00');
const now = () => T;
const dayKey = dateKeyOf(T);
function database(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T);
	return db;
}

test('L1: real ledger discounts cache reads once and excludes writes at tier boundaries', (t) => {
	const db = database(t);
	const tracker = new UsageTracker(db, { now });
	const opts = { db, dayKey, dailyBudgetTokens: 10000 };
	tracker.record({ inputExcludesCache: false, usage: { inputTokens: 1300, cacheReadTokens: 1000, cacheWriteTokens: 100 } });
	let previous = 350;
	for (const [used, tier] of [[350, 'abundant'], [3000, 'tight'], [7000, 'tight'], [7001, 'low'], [10000, 'overdraft']]) {
		tracker.record({ taskType: 'other', usage: { outputTokens: used - previous } });
		previous = used;
		const result = evaluateTokenMetabolism(opts);
		assert.equal(result.usedTokens, used);
		assert.equal(result.tier, tier);
		assert.equal(result.forceSleep, used >= 10000);
	}
});

test('L1: failed reads are not empty days; explicit zero bypasses DB', () => {
	const db = { prepare() { throw new Error('ledger unavailable'); } };
	assert.equal(evaluateTokenMetabolism({ db, spentTokens: 0 }).usedTokens, 0);
	assert.throws(() => evaluateTokenMetabolism({ db }), /ledger unavailable/);
});

test('L2: same time reads and clock rollback do not write; null pressure differs from zero', (t) => {
	const db = database(t);
	const body = new BodyEngine(db, { now });
	body.getState();
	db.prepare('UPDATE body_state SET sleep_debt = 0.8').run();
	const initial = body.getState();
	const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
	for (let i = 0; i < 10; i++) computeBodyState({ db, now: T });
	// buildCue counts chat turns separately from the physiological clock.
	const before = changes();
	body.step({ now: T, sleepPressure: 0 });
	body.step({ now: T - 1 });
	assert.deepEqual(body.getState(), initial);
	assert.equal(changes(), before);
	assert.ok(Math.abs(body.step({ now: T + 3600000 }).sleep_debt - 0.825) < 1e-8);
	assert.ok(body.step({ now: T + 7200000, sleepPressure: 0 }).sleep_debt < 0.6);
});

test('L3: persisted clock deduplicates across restarts and integrates elapsed minutes', (t) => {
	const db = database(t);
	const engine = new BiomimeticLifeEngine({ db, now });
	engine.noteUserInteraction();
	engine.tick();
	const first = engine.loadState();
	assert.equal(first.tickCount, 1);
	const restarted = new BiomimeticLifeEngine({ db, now });
	const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
	const before = changes();
	for (const ts of [T, T - 1]) {
		const out = restarted.tick({ now: ts });
		assert.deepEqual(out.state, first);
		assert.equal(out.recordedEvent, null);
	}
	assert.equal(changes(), before);
	const next = restarted.tick({ now: T + 300000, dtMinutes: 15 }).state;
	assert.equal(next.tickCount, 2);
	assert.equal(next.sleepPressure, Number((first.sleepPressure + 0.0625 / 12).toFixed(4)));
});

test('L2: chatting between life ticks cannot advance the physiological clock', t => {
	const db = database(t);
	const engine = new BodyEngine(db, { now });
	const before = engine.getState();
	for (let i = 1; i < 15; i++) computeBodyState({ db, now: T + i * 60000 });
	assert.deepEqual(engine.getState(), before);
});

function event(db, kind, title, ts) {
	db.prepare(`INSERT INTO life_events (id,day_key,kind,title,detail,witnessed,source,slot,created_at)
		VALUES (?,?,?,?,'',1,'life:test','',?)`).run(String(ts), dayKey, kind, title, ts);
}

test('L4: distinguish midday sleep from overnight evidence; repair both denials and recheck', (t) => {
	const db = database(t);
	const claim = '一整晚没睡，通宵没合眼';
	const audit = () => auditAndRepairConsistency(claim, collectDayFactTriples(db, { dayKey }));
	event(db, 'sleep', '犯困去睡了', T);
	assert.equal(audit().text, claim);
	assert.equal(audit().contradictions, null);
	event(db, 'sleep', '犯困去睡了', T - 10 * 3600000);
	for (const result of [audit(), auditAndRepairConsistency(claim, [{ predicate: '刚才', object: '睡着' }])]) {
		assert.equal(result.detectedBeforeRepair, 2);
		assert.doesNotMatch(result.text, /一整晚没睡|通宵没合眼/);
		assert.equal(result.contradictions, 0);
	}
});

test('L4: replay counts unrevised event contradictions against earlier facts only', (t) => {
	const db = database(t);
	event(db, 'routine', '一整晚没睡', T - 11 * 3600000);
	event(db, 'sleep', '犯困去睡了', T - 10 * 3600000);
	event(db, 'routine', '一整晚没睡，通宵没合眼', T);
	assert.equal(replayDay({ db, dayKey, isolated: false }).contradictions, 2);
	for (const seed of [1, 7, 42]) {
		const rep = replayDay({ db, dayKey, seed, moodPct: 62 });
		assert.equal(rep.sleepTicks + rep.awakeTicks, 96);
		assert.equal(rep.contradictions, 0);
		assert.ok(rep.idleRatio >= 0.4 && rep.idleRatio <= 0.7);
	}
});
