import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureMasterPerson, getKv, openDatabase, setKv } from '../lib/memory/db.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { extractPrivateLeak, recordPrivateEvent, writeDualDiary } from '../lib/life/private.js';
import { runSleepConsolidation } from '../lib/life/consolidate.js';
import { defaultLifeState, LIFE_STATE_KV, runLifeTick } from '../lib/life/tick.js';
import { loadWeightedEventPool } from '../lib/life/pool.js';
import { updateDrives } from '../lib/life/drives.js';
import { competeAction } from '../lib/life/compete.js';
import { auditAndRepairConsistency, buildPreGenerationConstraint, collectDayFactTriples } from '../lib/life/audit.js';

const T = Date.parse('2026-12-12T12:00:00+08:00');
const HOUR = 3600_000;
const dayKey = '2026-12-12';
function fixture(t, { hunger = 0.96, lastMeal = T - 8 * HOUR } = {}) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T);
	const engine = new BiomimeticLifeEngine({ db, now: () => T });
	engine.bodyEngine.getState();
	db.prepare('UPDATE body_state SET hunger=?, last_meal_at=?').run(hunger, lastMeal);
	return { db, engine };
}
const countMeals = db => db.prepare("SELECT COUNT(*) n FROM body_events WHERE kind='meal'").get().n;

const midnight = new Date(2026, 11, 13).getTime();
test('跨午夜的生活片段按传入的事件时间归日，明确补记的日期优先', t => {
	const { db } = fixture(t);
	t.mock.method(Date, 'now', () => midnight);
	recordPrivateEvent(db, { content: '昨晚的麻雀', now: midnight - 1 });
	recordPrivateEvent(db, { content: '今天的猫' });
	recordPrivateEvent(db, { content: '补记的雨伞', dayKey: '2026-12-11', now: midnight });
	const hints = dayKey => extractPrivateLeak(db, { dayKey, limit: 5 }).fragments.map(r => r.fragment_hint);
	assert.deepEqual(hints('2026-12-12'), ['昨晚的麻雀']);
	assert.deepEqual(hints('2026-12-13'), ['今天的猫']);
	assert.deepEqual(hints('2026-12-11'), ['补记的雨伞']);
});

test('双日记的标题、标签和私密片段使用同一个归档日', t => {
	const { db } = fixture(t);
	t.mock.method(Date, 'now', () => midnight);
	for (const [options, expected] of [[{}, '2026-12-12'], [{ dayKey: '2026-12-11' }, '2026-12-11']]) {
		const diary = writeDualDiary(db, { now: midnight - 1, ...options });
		const note = db.prepare('SELECT title, tags FROM memory_notes WHERE id=?').get(diary.publicNote.id);
		assert.equal(note.title, `日常日记 · ${expected}`);
		assert.equal(note.tags, `diary,public,${expected}`);
		assert.equal(diary.privateEntry.dayKey, expected);
	}
});

test('跨日补跑睡眠整理不占用新一天的执行名额，显式归档日仍去重', t => {
	const { db } = fixture(t);
	t.mock.method(Date, 'now', () => midnight);
	assert.equal(runSleepConsolidation({ db, now: midnight - 1 }).dayKey, '2026-12-12');
	assert.equal(runSleepConsolidation({ db, dayKey: '2026-12-12', now: midnight }).skipped, true);
	const today = runSleepConsolidation({ db, now: midnight });
	assert.equal(today.dayKey, '2026-12-13');
	assert.ok(today.privateEventId);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM private_events').get().n, 2);
});

test('L5: neutral routines have no first-position similarity or invented open-loop bonus', () => {
	const pool = loadWeightedEventPool({ dayKey, now: T });
	const routines = pool.filter(c => c.source.startsWith('life_pool:routine:'));
	assert.ok(routines.length >= 7);
	assert.equal(new Set(routines.map(c => c.sim)).size, 1);
	assert.equal(new Set(routines.map(c => c.openLoop)).size, 1);
	assert.equal(pool.some(c => c.slot === 'snack' || c.slot === 'meal'), false);
});

test('L5: a hungry character eats once; state, source, body and event agree after restart', t => {
	const { db, engine } = fixture(t);
	const result = engine.tick();
	assert.equal(result.recordedEvent?.source, 'life:meal');
	assert.equal(result.draftResult, null);
	assert.equal(result.state.flow.active, false);
	assert.equal(countMeals(db), 1);
	const meal = db.prepare("SELECT * FROM life_events WHERE source='life:meal'").get();
	const body = engine.bodyEngine.getState();
	assert.equal(body.last_meal_at, T);
	assert.ok(Math.abs(body.hunger - 0.41) < 1e-6);
	assert.equal(meal.created_at, T);
	assert.ok(Math.abs(meal.energy_delta - (body.energy - 0.78)) < 1e-6);
	assert.equal(result.state.body.hunger, body.hunger);
	assert.equal(getKv(db, LIFE_STATE_KV).body.hunger, body.hunger);
	const restarted = new BiomimeticLifeEngine({ db, now: () => T });
	assert.equal(restarted.tick().recordedEvent, null);
	restarted.tick({ now: T + 15 * 60_000 });
	assert.equal(countMeals(db), 1);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM life_draftbox').get().n, 0);
});

test('L5: hunger alone cannot bypass sleep, ongoing tasks, budget or energy gates', t => {
	for (const reason of ['asleep', 'busy', 'budget', 'exhausted']) {
		const { db } = fixture(t);
		const state = defaultLifeState(T);
		if (reason === 'asleep') Object.assign(state, { isAsleep: true, sleepPressure: 0.8 });
		if (reason === 'busy') state.flow = { active: true, elapsedMin: 15, title: '写日记' };
		if (reason === 'exhausted') db.exec('UPDATE body_state SET energy=0.1');
		setKv(db, LIFE_STATE_KV, state, T);
		const tick = runLifeTick({ db, now: T, spentTokens: reason === 'budget' ? 2_000_000 : 0 });
		assert.equal(countMeals(db), 0, reason);
		assert.equal(tick.state.body.hunger, 0.96, reason);
		assert.equal(tick.recordedEvent, null, reason);
	}
});

test('L5: no meal on a full stomach, shortly after manual feeding or from a future timestamp', t => {
	for (const opts of [{ hunger: 0.12 }, { lastMeal: T - HOUR }, { lastMeal: T + HOUR }]) {
		const { db, engine } = fixture(t, opts);
		engine.tick();
		assert.equal(countMeals(db), 0);
	}
	const { db, engine } = fixture(t);
	engine.bodyEngine.recordMeal({ now: T });
	engine.tick({ now: T + HOUR });
	assert.equal(countMeals(db), 1);
});

test('L5: a failed body event or clock commit cannot leave a phantom meal; retry is safe', t => {
	for (const target of ['body_events', 'kv']) {
		const { db, engine } = fixture(t);
		const check = target === 'kv' ? "NEW.key='life.state'" : "NEW.kind='meal'";
		db.exec(`CREATE TEMP TRIGGER fail_meal BEFORE INSERT ON ${target}
			WHEN ${check} BEGIN SELECT RAISE(ABORT, 'test meal rollback'); END`);
		assert.throws(() => engine.tick(), /test meal rollback/);
		assert.equal(engine.bodyEngine.getState().hunger, 0.96);
		assert.equal(countMeals(db), 0);
		assert.equal(db.prepare('SELECT COUNT(*) n FROM life_events').get().n, 0);
		assert.equal(getKv(db, LIFE_STATE_KV, null), null);
		db.exec('DROP TRIGGER fail_meal');
		assert.equal(engine.tick().recordedEvent?.source, 'life:meal');
		assert.equal(countMeals(db), 1);
	}
});

test('L5: fatigue after routine activities does not invent unfinished personal plans', t => {
	const { db, engine } = fixture(t, { hunger: 0.3 });
	const state = defaultLifeState(T);
	state.sleepPressure = 0.87;
	state.flow = { active: true, kind: 'routine', title: '起身倒了杯温水慢吞吞喝', elapsedMin: 30, source: 'life_pool:routine:routine_water' };
	setKv(db, LIFE_STATE_KV, state, T);
	engine.tick();
	assert.equal(db.prepare('SELECT COUNT(*) n FROM open_loops').get().n, 0);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM life_events WHERE kind='abandoned'").get().n, 0);
});

test('L6: low initial hunger is not proof of eating; use dated meal records rather than a guessed recent meal', t => {
	const { db, engine } = fixture(t, { hunger: 0.25 });
	const facts = () => collectDayFactTriples(db, { dayKey });
	const claim = '今天一口饭没吃';
	assert.equal(auditAndRepairConsistency(claim, facts()).repaired, false);
	engine.bodyEngine.recordMeal({ now: T });
	assert.equal(auditAndRepairConsistency(claim, facts()).repaired, true);
	assert.equal(auditAndRepairConsistency(claim, collectDayFactTriples(db, { dayKey: '2026-12-13' })).repaired, false);
	const hungry = fixture(t);
	hungry.engine.tick();
	const auto = collectDayFactTriples(hungry.db, { dayKey });
	assert.equal(auditAndRepairConsistency(claim, auto).repaired, true);
	assert.match(buildPreGenerationConstraint(auto), /角色.*模拟/);
	assert.doesNotMatch(buildPreGenerationConstraint(auto), /已见证真实事实/);
});

test('L6: a preference is a thought, not a browsing receipt, unsolicited share or unfinished task', t => {
	const { db } = fixture(t, { hunger: 0.35 });
	db.prepare("INSERT INTO preference_ledger (id,topic,updated_at) VALUES ('tea','热乌龙茶',?)").run(T);
	const initial = defaultLifeState(T);
	initial.lastActionTitle = '热乌龙茶';
	// 让偏好确实胜出，而非取决于日常候选随机扰动或满分并列。
	initial.drives.curiosity = 0.64;
	for (const c of loadWeightedEventPool({ dayKey, now: T })) {
		db.prepare(`INSERT INTO life_events (id,day_key,kind,title,slot,created_at)
			VALUES (?,?,?,?,?,?)`).run(c.id, dayKey, c.kind, c.title, c.slot, T - HOUR);
	}
	setKv(db, LIFE_STATE_KV, initial, T);
	const thought = runLifeTick({ db, now: T, seed: 7 });
	assert.equal(thought.recordedEvent?.source, 'db:preference_ledger:tea');
	assert.equal(thought.draftResult, null);
	assert.match(thought.recordedEvent.title, /热乌龙茶/);
	assert.doesNotMatch(thought.recordedEvent.title, /翻了|看了|读了/);
	const state = thought.state;
	state.sleepPressure = 0.87;
	setKv(db, LIFE_STATE_KV, state, state.lastTickAt);
	runLifeTick({ db, now: state.lastTickAt + 900_000, seed: 7 });
	assert.equal(db.prepare('SELECT COUNT(*) n FROM open_loops').get().n, 0);
});

test('L5: when a competing activity wins, a pending meal must not change the body', t => {
	const { db, engine } = fixture(t, { hunger: 0.55 });
	const state = defaultLifeState(T);
	state.drives.social_hunger = 1;
	state.drives.curiosity = 1;
	setKv(db, LIFE_STATE_KV, state, T);
	const result = engine.tick();
	assert.ok(result.competition.acted);
	assert.notEqual(result.recordedEvent.source, 'life:meal');
	assert.equal(result.state.body.hunger, 0.55);
	assert.equal(countMeals(db), 0);
});

test('L5: daily novelty survives short cooldown expiry, future events do not count, rest follows fatigue', t => {
	const { db } = fixture(t);
	const candidate = (slot, sleepPressure = 0.1) => loadWeightedEventPool({
		db, dayKey, now: T, drives: { sleepPressure }
	}).find(c => c.slot === slot);
	const first = candidate('hydrate');
	assert.ok(candidate('rest', 0.8).score > candidate('rest').score);
	const log = db.prepare(`INSERT INTO life_events (id,day_key,kind,title,slot,created_at)
		VALUES (?,?,'routine',?,?,?)`);
	log.run('later', dayKey, first.title, first.slot, T + HOUR);
	assert.equal(candidate('hydrate').score, first.score);
	log.run('old', dayKey, first.title, first.slot, T - 4 * HOUR);
	assert.equal(candidate('hydrate').cooldown, 0);
	assert.ok(candidate('hydrate').fresh < first.fresh);
	log.run('recent', dayKey, first.title, first.slot, T - HOUR);
	assert.equal(candidate('hydrate').cooldown, 1);
});

test('L5: capped meal energy is recorded as the actual change in both ledgers', t => {
	const { db, engine } = fixture(t);
	db.exec('UPDATE body_state SET energy=1');
	engine.tick();
	const bodyDelta = db.prepare("SELECT delta_json FROM body_events WHERE kind='meal'").get();
	assert.equal(JSON.parse(bodyDelta.delta_json).energy, 0);
	assert.equal(db.prepare("SELECT energy_delta FROM life_events WHERE source='life:meal'").get().energy_delta, 0);
});

test('L5: sleep gradually restores depleted curiosity; fatigue is time-based rather than call-based', () => {
	const recover = step => {
		let state = { curiosity: 0, social_hunger: 0.4 };
		for (let elapsed = 0; elapsed < 480; elapsed += step) {
			state = updateDrives(state, { isAsleep: true, sleepPressure: 0.1, dtMinutes: step });
		}
		return state.curiosity;
	};
	assert.ok(recover(15) >= 0.4);
	assert.ok(Math.abs(recover(5) - recover(30)) < 0.005);
	const tired = (state, dtMinutes) => updateDrives(state, { dtMinutes, sleepPressure: 0.84 });
	const initial = { curiosity: 0.5, social_hunger: 0.5 };
	const once = tired(initial, 30);
	const twice = tired(tired(initial, 15), 15);
	assert.ok(Math.abs(once.curiosity - twice.curiosity) < 0.001);
	assert.ok(Math.abs(once.social_hunger - twice.social_hunger) < 0.001);
});

test('L5: a tired character can rest without curiosity, but cannot push through the sleep cutoff', () => {
	const choose = sleepPressure => competeAction({
		candidates: [{ slot: 'rest', kind: 'routine', score: 0.42 }],
		drives: { curiosity: 0, social_hunger: 0, sleepPressure }, rand: () => 0.5
	});
	assert.equal(choose(0.05).acted, false);
	assert.equal(choose(0.8).acted, true);
	assert.equal(choose(0.95).reason, 'fatigue_rest');
});

test('L5: sustained fatigue cannot cancel a rest and restart it every five minutes', t => {
	const { db } = fixture(t, { hunger: 0.3 });
	const initial = defaultLifeState(T);
	initial.sleepPressure = 0.85;
	initial.drives.curiosity = 0;
	initial.flow = { active: true, slot: 'rest', kind: 'routine', elapsedMin: 5,
		title: '靠着椅背闭眼歇了一会儿', source: 'life_pool:routine:routine_nap_eyes' };
	setKv(db, LIFE_STATE_KV, initial, T);
	db.prepare(`INSERT INTO life_events (id,day_key,kind,title,slot,created_at)
		VALUES ('first',?,'routine',?,'rest',?)`).run(dayKey, initial.flow.title, T);
	for (let i = 1; i <= 15; i++) {
		const tick = runLifeTick({ db, now: T + i * 300_000, dtMinutes: 5 });
		if (i === 1) assert.equal(tick.abandoned.abandoned, false);
		assert.notEqual(tick.competition.winner?.slot, 'rest');
	}
	assert.equal(db.prepare("SELECT COUNT(*) n FROM life_events WHERE slot='rest'").get().n, 1);
});

test('L6: a character meal must not rewrite questions, other people or quoted text', t => {
	const { db, engine } = fixture(t);
	engine.tick();
	const facts = collectDayFactTriples(db, { dayKey });
	for (const text of ['你今天一口饭没吃？', '小林今天一口饭没吃。', '她说“我今天一口饭没吃”', '今天一口饭没吃吗？', '如果我今天一口饭没吃，那就不一样了']) {
		assert.equal(auditAndRepairConsistency(text, facts).text, text);
	}
	assert.equal(auditAndRepairConsistency('我今天一口饭没吃。', facts).text, '我今天吃过饭了。');
});
