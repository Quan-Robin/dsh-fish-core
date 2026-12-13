import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory, addOpenLoop, applyCorrection, forgetMemory, forgetPerson, recordEvent } from '../lib/memory/store.js';
import { confirmLoopResponse, detectUserOpenLoop, pickDueOpenLoop } from '../lib/memory/open-loops.js';
import { WorkingMemoryStore } from '../lib/memory/runtime.js';
import { ChatDigester, DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { stepDmn } from '../lib/life/dmn.js';
import { loadWeightedEventPool } from '../lib/life/pool.js';
import { runSleepConsolidation } from '../lib/life/consolidate.js';
import { recordNocturnalThought } from '../lib/persona/inner-life.js';

const T = Date.parse('2026-12-12T12:00:00+08:00');
const now = () => T;
const master = 'user:master';
const mango = '我最喜欢的水果是芒果';
const apple = '我最喜欢的水果是苹果';
const fact = { kind: 'preference', content: mango, importance: 0.92 };
const secret = '这事别记，我明天要去面试，地点是云杉街';

function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T);
	const getConfig = () => DEFAULT_CONFIG;
	const router = new ModelRouter(getConfig, { now });
	const pipeline = new DialoguePipeline({
		db, router, now, getConfig, affect: new AffectEngine(db, { now }),
		usage: new UsageTracker(db, { now }), embedder: { enabled: false }
	});
	const digest = (ownerId = master, userText = mango, data = { facts: [fact] }) =>
		new ChatDigester({ db, router, now, completeFn: async () => ({ text: JSON.stringify(data) }) })
			.digestTurn({ ownerId, userText, replyText: '嗯' });
	const prepare = (text = '聊聊周末吧', ownerId = master) =>
		pipeline.prepareTurn({ ownerId, channel: 'qq_private', text });
	return { db, router, pipeline, prepare, digest, wm: pipeline.workingMemory };
}

test('M1: ambiguous, generic and empty normalized topics never supersede unrelated rows', (t) => {
	const { db } = fixture(t);
	const ids = ['我很喜欢猫咪', '我喜欢吃红豆糕', '我周末去爬山'].map(content => addMemory(db, { content }).id);
	for (const supersedeTopic of ['？', '  ', '…', '我', '喜欢', '这个']) {
		const result = applyCorrection(db, { supersedeTopic, newContent: '我说的是星期二' });
		assert.deepEqual(result.superseded, []);
	}
	for (const id of ids) {
		assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id=?').get(id).status, 'active');
		assert.ok(db.prepare('SELECT 1 FROM cue WHERE memory_id=?').get(id));
	}
});

test('M1: explicit ids do not expand by topic, resurrect deleted rows or cross scopes', (t) => {
	const { db } = fixture(t);
	const chosen = addMemory(db, { content: mango }).id;
	const untouched = addMemory(db, { content: '周末坐火车去外地看爷爷' }).id;
	const group = addMemory(db, { content: '下周聚餐在烧烤店', scope: 'group', groupId: '23' }).id;
	const other = addMemory(db, { content: '我爱弹钢琴', ownerId: 'user:other' }).id;
	const deleted = addMemory(db, { content: '这周在外面出差' }).id;
	forgetMemory(db, deleted);
	const result = applyCorrection(db, {
		supersedeTopic: '火车', supersedeIds: [chosen, group, deleted, other], newContent: apple
	});
	assert.deepEqual(result.superseded, [chosen]);
	for (const id of [untouched, other, group]) {
		assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id=?').get(id).status, 'active');
	}
	assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id=?').get(deleted).status, 'deleted');
});

test('M2: opt-out precedes model extraction, heuristic plans and all digester writes', async (t) => {
	const { db, router } = fixture(t);
	let calls = 0;
	const digester = new ChatDigester({ db, router, now, completeFn: async () => {
		calls++;
		return { text: JSON.stringify({ facts: [fact], corrections: [{ topic: '水果', content: apple }], openLoops: [{ topic: '面试' }] }) };
	} });
	for (const userText of [secret, '这一句不要记住，我明天要去面试', '后半句别记：我下周要去复查', '这段话不要存进记忆']) {
		await digester.digestTurn({ userText });
		assert.equal(detectUserOpenLoop(userText, T).matched, false);
	}
	assert.equal(calls, 0);
	for (const table of ['memory_atoms', 'working_memory', 'open_loops']) {
		assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
	}
	for (const userText of ['以后可以再记了', '他刚才说“别记”是什么意思？', '别记错了，我喜欢苹果', '不要忘记我明天面试', '要特别记住这个偏好']) {
		await digester.digestTurn({ userText });
	}
	assert.equal(calls, 5);
});

test('M2: opted-out cues do not get saved into checkpoints, style exemplars or nightly ledger input', async (t) => {
	const { db, pipeline, prepare } = fixture(t);
	const turn = await prepare(secret);
	const replyText = '那就祝你明天顺利啦';
	pipeline.finishTurn({ turnId: turn.turnId, replyText });
	pipeline.noteSentReply('qq_private', replyText, {
		userText: secret, isPraised: true, consolidator: new SleepTimeConsolidator(db, { now })
	});
	recordEvent(db, { role: 'user', content: secret });
	for (const table of ['session_checkpoints', 'style_exemplars', 'event_ledger']) {
		assert.doesNotMatch(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()), /云杉街/, table);
	}
});

test('M3: soft deletion survives reopening the working store and nightly promotion, manual pins survive', async (t) => {
	const { db, wm, digest, prepare } = fixture(t);
	await digest();
	const { id } = db.prepare('SELECT id FROM memory_atoms').get();
	assert.match(wm.snapshot().projectionText, /芒果/);
	wm.mutate(master, { target: 'user', content: '我最喜欢的水果是黄桃（人工备注）', pinned: true });
	const rev = wm.revisionOf();
	forgetMemory(db, id, T);
	new SleepTimeConsolidator(db, { now }).consolidate();
	const snap = new WorkingMemoryStore(db, { now }).snapshot();
	assert.doesNotMatch(snap.projectionText, /芒果/);
	assert.match(snap.projectionText, /人工备注/);
	assert.ok(snap.revision > rev);
	assert.doesNotMatch((await prepare()).dynamicContext, /芒果/);
});

test('M4: recreating a QQ contact cannot recover their automatic profile', async (t) => {
	const { db, digest, prepare } = fixture(t);
	const person = () => resolveOrCreateQqPerson(db, { qqUin: '20002', now: T }).canonical_id;
	const id = person();
	await digest(`user:${id}`);
	forgetPerson(db, `user:${id}`);
	db.prepare('DELETE FROM relation_ledger WHERE owner_id=?').run(`user:${id}`);
	db.prepare('DELETE FROM person WHERE canonical_id=?').run(id);
	assert.equal(person(), id);
	assert.doesNotMatch((await prepare('又见面啦', `user:${id}`)).dynamicContext, /芒果/);
});

test('M5: correction removes even a pinned or truncated automatic copy, not a manual edit', async (t) => {
	const { db, wm, digest, prepare } = fixture(t);
	await digest(master, mango, { facts: [{ ...fact, kind: 'boundary', content: mango + '还有一些细节'.repeat(12) }] });
	assert.equal(wm.snapshot().userEntries[0].pinned, 1);
	await digest(master, '改一下，我现在喜欢苹果', { corrections: [{ topic: '水果', content: apple }] });
	const turn = await prepare('猜我最喜欢什么水果');
	assert.doesNotMatch(turn.dynamicContext, /芒果/);
	assert.match(turn.dynamicContext, /苹果/);
	wm.mutate(master, { action: 'replace', target: 'user', oldText: '苹果', content: '独立的人工备注' });
	forgetMemory(db, db.prepare("SELECT id FROM memory_atoms WHERE kind='correction'").get().id);
	assert.match(wm.snapshot().projectionText, /独立的人工备注/);
});

test('M6: charge a due loop once only after the actual reply raises it, confirm only a relevant answer', async (t) => {
	const { db, pipeline, prepare } = fixture(t);
	const { id } = addOpenLoop(db, { topic: '面试结果', dueAt: T - 1000, now: T - 3 * 86400000 });
	const row = () => db.prepare('SELECT * FROM open_loops WHERE id=?').get(id);
	await prepare();
	assert.equal(row().broached_count, 0);
	const unrelated = await prepare();
	pipeline.finishTurn({ turnId: unrelated.turnId, replyText: '昨天刚看完电影' });
	assert.equal(row().last_reminded_at, 0);
	const { turnId } = await prepare();
	pipeline.finishTurn({ turnId, replyText: '面试怎么样啦？' });
	pipeline.finishTurn({ turnId, replyText: '面试怎么样啦？' });
	assert.equal(row().broached_count, 1);
	await prepare('窗外有只猫咪');
	assert.equal(row().reminder_count, 0);
	await pipeline.prepareTurn({ text: '面试结果出来了', scope: 'group', groupId: '321', channel: 'qq_group' });
	assert.equal(row().reminder_count, 0);
	assert.equal(confirmLoopResponse(db, master, '面试通过了', T + 5000), 1);
	assert.equal(confirmLoopResponse(db, master, '面试通过了', T + 6000), 0);
});

test('M6: the fallback window cannot override explicit future due dates', (t) => {
	const { db } = fixture(t);
	addOpenLoop(db, { topic: '牙齿复查', dueAt: T + 3600000, now: T - 3 * 86400000 });
	assert.equal(pickDueOpenLoop(db, { now: T }), null);
	assert.equal(pickDueOpenLoop(db, { now: T + 3600000 }).loop.topic, '牙齿复查');
});

test('M7: only net promotions count and eviction cannot re-archive a derived copy', async (t) => {
	const { db, wm, digest } = fixture(t);
	await digest();
	const snap = wm.snapshot();
	assert.equal(snap.userEntries[0].importance, 'critical');
	const cons = new SleepTimeConsolidator(db, { now });
	assert.equal(cons.consolidate().promotedWorkingMemory, 0);
	const small = new WorkingMemoryStore(db, { maxBytes: snap.usedBytes, now });
	const res = small.mutate(master, { target: 'memory', content: '手动置顶', pinned: true });
	assert.deepEqual(res.archivedToAtoms, []);
	assert.equal(db.prepare('SELECT count(*) n FROM memory_atoms').get().n, 1);
	assert.equal(cons.consolidate().promotedWorkingMemory, 1);
	forgetMemory(db, db.prepare('SELECT id FROM memory_atoms').get().id);
	assert.doesNotMatch(wm.snapshot().projectionText, /芒果/);
});

test('M1: ambiguous concrete nouns require disambiguation, no mutation or new correction', (t) => {
	const { db } = fixture(t);
	addMemory(db, { content: '我家橘猫叫小南瓜' });
	addMemory(db, { content: '妹妹养的橘猫喜欢晒太阳' });
	const result = applyCorrection(db, { supersedeTopic: '橘猫', newContent: '其实叫小番茄' });
	assert.equal(result.ok, false);
	assert.deepEqual(result.superseded, []);
	assert.equal(db.prepare('SELECT count(*) n FROM memory_atoms').get().n, 2);
});

test('M6: a rescheduled loop is rechecked at completion', async (t) => {
	const { db, pipeline, prepare } = fixture(t);
	const { id } = addOpenLoop(db, { topic: '周末面试结果', dueAt: T - 10, now: T - 86400000 });
	const { turnId } = await prepare();
	db.prepare('UPDATE open_loops SET due_at = ? WHERE id = ?').run(T + 86400000, id);
	pipeline.finishTurn({ turnId, replyText: '周末面试怎么样啦' });
	assert.equal(db.prepare('SELECT broached_count FROM open_loops WHERE id = ?').get(id).broached_count, 0);
});

test('M3: a changed session cannot reintroduce a withdrawn fact through an old checkpoint', async t => {
	const { db, digest, pipeline } = fixture(t);
	const turn = await pipeline.prepareTurn({ sessionId: 'old', channel: 'qq_private', text: mango });
	pipeline.finishTurn({ turnId: turn.turnId, replyText: '好呀' });
	await digest();
	forgetMemory(db, db.prepare('SELECT id FROM memory_atoms').get().id, T);
	const next = await pipeline.prepareTurn({ sessionId: 'new', channel: 'qq_private', text: '回来啦' });
	assert.doesNotMatch(next.dynamicContext, /芒果/);
});

test('M1: invalid explicit targets cannot silently turn into a new high-priority fact', t => {
	const { db } = fixture(t);
	const other = addMemory(db, { ownerId: 'user:other', content: mango });
	const result = applyCorrection(db, { supersedeIds: [other.id], newContent: apple });
	assert.equal(result.ok, false);
	assert.equal(db.prepare('SELECT count(*) n FROM memory_atoms').get().n, 1);
});

test('background life: other private contacts and groups cannot seed master thoughts, activities or diary', async (t) => {
	const { db, prepare } = fixture(t);
	const friend = 'user:qq_20002';
	addMemory(db, { ownerId: friend, content: '紫玉街心理咨询', now: T });
	const wander = () => stepDmn({ db, idleMs: 180000, prevCharge: 0.99, now: T });
	assert.doesNotMatch(wander().thought, /紫玉街/);
	addOpenLoop(db, { ownerId: friend, topic: '紫玉街面试', now: T });
	addOpenLoop(db, { scope: 'group', groupId: '23', topic: '水晶街聚会', now: T + 1 });
	assert.doesNotMatch(wander().thought, /紫玉街|水晶街/);
	assert.doesNotMatch(JSON.stringify(loadWeightedEventPool({ db, now: T })), /紫玉街|水晶街/);
	runSleepConsolidation({ db, now: T, dayKey: '2026-12-12' });
	assert.doesNotMatch(JSON.stringify(db.prepare('SELECT content FROM private_events').all()), /紫玉街|水晶街/);
	recordNocturnalThought(db, { kind: 'sleep_review', content: '主人的雪松街计划', now: T });
	assert.doesNotMatch((await prepare('随便聊聊吧', friend)).dynamicContext, /雪松街/);
});

test('background life: daydreaming must not repeatedly move a real deadline or invent plans from facts', async (t) => {
	const { db, digest } = fixture(t);
	await digest();
	const wander = () => stepDmn({ db, idleMs: 180000, prevCharge: 0.99, now: T });
	wander();
	assert.equal(db.prepare('SELECT count(*) n FROM open_loops').get().n, 0);
	const { id } = addOpenLoop(db, { topic: '复查预约', dueAt: T + 100, now: T });
	assert.match(wander().thought, /复查预约/);
	assert.equal(db.prepare('SELECT due_at FROM open_loops WHERE id = ?').get(id).due_at, T + 100);
});
