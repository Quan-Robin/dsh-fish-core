import test from 'node:test';
import { Readable } from 'node:stream';
import { createRoutesHandler } from '../lib/routes.js';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, withTransaction } from '../lib/memory/db.js';
import {
	addMemory, applyCorrection, reviseBelief, editMemory, deactivateMemory, forgetMemory, forgetPerson,
	addOpenLoop, resolveOpenLoop, recordEvent
} from '../lib/memory/store.js';
import { upsertEdge } from '../lib/memory/graph.js';
import { recordSynapticTag, runReverseCapture } from '../lib/cognition/synaptic-tag.js';
import { pickGentlePrivateThought, recordNocturnalThought } from '../lib/persona/inner-life.js';
import { stepDmn } from '../lib/life/dmn.js';
import { closeFollowup, expireDueOpenLoops, followupBoundary, staleFollowupCue } from '../lib/memory/open-loops.js';
import { runSelectiveForgetting, nightlyForgetting, temporalValue } from '../lib/memory/temporal-forgetting.js';
import { debugHybridRecall, hybridRecall } from '../lib/retrieval/recall.js';
import * as rollups from '../lib/memory/rollups.js';
import { dateKeyOf } from '../lib/models/router.js';

const DAY = 86_400_000;
const T = Date.parse('2026-12-18T12:00:00+08:00');
const master = 'user:master';
const other = 'user:second';
const group = { ownerId: master, scope: 'group', groupId: 'g1' };
function fresh(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T);
	return db;
}
const atom = (db, content, options = {}) => addMemory(db, {
	content, bypassGate: true, now: T - 160 * DAY, importance: 0.2, ...options
}).id;
const status = (db, table, id) => db.prepare(`SELECT status FROM ${table} WHERE id = ?`).get(id)?.status;
const thought = (db, content, options = {}) => recordNocturnalThought(db, {
	kind: 'dmn_dual', content, now: T - 100, ...options
}).id;

// 真实 C1 逆向捕获：既有因果边必须先扣回增量，再由原子失效路径清理关联边。
function capture(db, partition = {}, at = T - DAY, { existing = true, sourceEventId = '' } = {}) {
	const a = atom(db, '雨后在柳堤看见了白鹭', partition);
	const b = atom(db, '柳堤的白鹭又飞回浅滩', { ...partition, sourceEventId });
	if (existing) upsertEdge(db, { srcId: a, dstId: b, edgeType: 'causal', weight: 0.55, now: at - 2 });
	recordSynapticTag(db, { ...partition, atomId: a, salience: 0.24, now: at - 1 });
	const { captured } = runReverseCapture(db, { ...partition, triggerAtomId: b, salience: 0.92, now: at });
	assert.equal(captured.length, 1);
	assert.equal(captured[0].prevWeight, existing ? 0.55 : 0);
	const id = thought(db, '堤岸和浅滩忽然连在一起', { ...partition, sourceAtomIds: [a, b], now: at });
	return { a, b, id, ledger: captured[0].ledgerId };
}

function snapshot(db) {
	return ['memory_atoms', 'memory_edges', 'memory_synaptic_tags', 'memory_capture_ledger', 'private_thoughts',
		'cognition_turn_decisions', 'memory_forgetting_ledger', 'open_loops', 'cue'].map(table =>
		db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
function rollbackThenCommit(db, run, check) {
	const before = snapshot(db);
	assert.throws(() => withTransaction(db, () => { run(); check(); throw new Error('outer rollback'); }), /outer rollback/);
	assert.deepEqual(snapshot(db), before);
	run();
	check();
}

for (const op of ['deactivateMemory', 'forgetMemory', 'applyCorrection', 'reviseBelief']) {
	test(`v21 ${op}: 失效、扣权、撤销、衍生念头共享事务，外层回滚可重试`, t => {
		const db = fresh(t);
		const { a, b, ledger, id } = capture(db);
		const keep = thought(db, '别人的念头', { ownerId: other });
		const correction = { supersedeIds: [a], newContent: '柳堤那天看见的是苍鹭', explicit: true, now: T };
		const run = {
			deactivateMemory: () => withTransaction(db, () => deactivateMemory(db, a, T)),
			forgetMemory: () => forgetMemory(db, a, T),
			applyCorrection: () => applyCorrection(db, correction),
			reviseBelief: () => reviseBelief(db, correction)
		}[op];
		db.exec(`CREATE TEMP TRIGGER check_weight BEFORE DELETE ON memory_edges
			WHEN OLD.edge_type = 'causal' AND ABS(OLD.weight - 0.55) > 0.0001
			BEGIN SELECT RAISE(ABORT, 'capture delta still present'); END`);
		rollbackThenCommit(db, run, () => {
			assert.equal(status(db, 'memory_atoms', a), op.endsWith('Memory') ? 'deleted' : 'superseded');
			assert.equal(status(db, 'memory_atoms', b), 'active');
			assert.equal(db.prepare('SELECT status FROM memory_synaptic_tags WHERE atom_id = ?').get(a).status, 'revoked');
			assert.equal(status(db, 'memory_capture_ledger', ledger), 'revoked');
			assert.equal(db.prepare('SELECT revoked_at FROM memory_capture_ledger WHERE id = ?').get(ledger).revoked_at, T);
			assert.equal(status(db, 'private_thoughts', id), 'revoked');
			assert.equal(status(db, 'private_thoughts', keep), 'active');
			assert.equal(db.prepare('SELECT 1 FROM memory_edges WHERE src_id = ? AND dst_id = ?').get(a, b), undefined);
		});
	});
}

test('v21 新建捕获边、代替触发端与未提交信念：只有实际换版才撤销', t => {
	const db = fresh(t);
	const { a, b, ledger, id } = capture(db, {}, T - DAY, { existing: false });
	assert.equal(reviseBelief(db, { supersedeIds: [b], newContent: '其实是苍鹭', tentative: true, now: T }).decision, 'defer');
	assert.ok(editMemory(db, { id: b, importance: 0.7, now: T }).ok);
	assert.equal(status(db, 'memory_capture_ledger', ledger), 'active');
	assert.ok(editMemory(db, { id: b, content: '那只白鹭已经飞远', now: T }).ok);
	assert.equal(status(db, 'memory_capture_ledger', ledger), 'revoked');
	assert.equal(status(db, 'private_thoughts', id), 'revoked');
	assert.equal(db.prepare('SELECT 1 FROM memory_edges WHERE src_id = ? AND dst_id = ?').get(a, b), undefined);
});

test('v21 撤销写入中断不能半删；删联系人清除标签、账本、决策和念头，保留旁人', t => {
	const db = fresh(t);
	const target = capture(db, { ownerId: other });
	const control = capture(db);
	for (const owner of [other, master]) db.prepare(`INSERT INTO cognition_turn_decisions
		(turn_id,owner_id,bucket_key,action,created_at) VALUES (?,?,'casual','reply',?)`).run(owner, owner, T);
	db.exec(`CREATE TEMP TRIGGER fail_revoke BEFORE UPDATE OF status ON memory_capture_ledger
		BEGIN SELECT RAISE(ABORT,'ledger unavailable'); END`);
	const before = snapshot(db);
	assert.throws(() => forgetMemory(db, target.a, T), /ledger unavailable/);
	assert.throws(() => forgetPerson(db, other), /ledger unavailable/);
	assert.deepEqual(snapshot(db), before);
	db.exec('DROP TRIGGER fail_revoke');
	rollbackThenCommit(db, () => forgetPerson(db, other), () => {
		for (const table of ['memory_atoms','memory_synaptic_tags','memory_capture_ledger','private_thoughts','cognition_turn_decisions']) {
			assert.equal(db.prepare(`SELECT 1 FROM ${table} WHERE owner_id = ?`).get(other), undefined, table);
			assert.ok(db.prepare(`SELECT 1 FROM ${table} WHERE owner_id = ?`).get(master), table);
		}
		assert.equal(status(db, 'memory_capture_ledger', control.ledger), 'active');
	});
});

test('v21 事务回执与旧路由二次幂等清理兼容，不重复报数', async t => {
	const db = fresh(t);
	const { a } = capture(db);
	const result = forgetMemory(db, a, T);
	assert.deepEqual(result.cognitionRevoked, { revokedTags: 1, revokedCaptures: 1, deletedEdges: 0, restoredEdges: 1, revokedThoughts: 1, revokedInsights: 0 });
	assert.deepEqual(JSON.parse(JSON.stringify(result)), { deleted: true, cognitionRevoked: result.cognitionRevoked });
	capture(db, { ownerId: other });
	const route = createRoutesHandler({ db, getConfig: () => ({}) });
	async function remove() {
		const req = Readable.from([Buffer.from(JSON.stringify({ ownerId: other }))]);
		req.method = 'POST';
		let result;
		await route(req, { writeHead() {}, end(body) { result = JSON.parse(body); } }, '/inspector/person/delete');
		assert.equal(result.ok, true);
		return result;
	}
	const first = await remove();
	assert.equal(first.memoriesDeleted, 2);
	assert.deepEqual(first.cognitionPurged, { purgedTags: 1, purgedLedger: 1, purgedDecisions: 0, purgedThoughts: 1, purgedInsights: 0 });
	assert.deepEqual((await remove()).cognitionPurged, { purgedTags: 0, purgedLedger: 0, purgedDecisions: 0, purgedThoughts: 0, purgedInsights: 0 });
});

test('v21 已有表写失败不能冒充缺表降级：依赖念头或决策未清理时整笔回滚', t => {
	const db = fresh(t);
	const { a } = capture(db);
	db.prepare(`INSERT INTO cognition_turn_decisions (turn_id,owner_id,bucket_key,action,created_at)
		VALUES ('turn',?,'a','b',?)`).run(master, T);
	db.exec(`CREATE TEMP TRIGGER thought_error BEFORE UPDATE OF status ON private_thoughts
		BEGIN SELECT RAISE(ABORT,'thought failed'); END;
		CREATE TEMP TRIGGER decision_error BEFORE DELETE ON cognition_turn_decisions
		BEGIN SELECT RAISE(ABORT,'decision failed'); END`);
	const before = snapshot(db);
	assert.throws(() => forgetMemory(db, a, T), /念头|thought/);
	assert.deepEqual(snapshot(db), before);
	assert.throws(() => forgetPerson(db, master), /决策|decision/);
	assert.deepEqual(snapshot(db), before);
});

test('v21 30 天保护两端；预演不写，超窗后批量归档与撤回同生共死', t => {
	const db = fresh(t);
	const { a, b, id, ledger } = capture(db, {}, T - 30 * DAY);
	const old = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(a);
	assert.equal(temporalValue({ ...old, last_capture_at: T - 30 * DAY }, T).protectedAnchor, true);
	assert.equal(temporalValue({ ...old, last_capture_at: T + 1 }, T).eligible, true);
	assert.deepEqual(runSelectiveForgetting(db, { now: T, dryRun: true }).candidates, []);
	assert.equal(nightlyForgetting(db, {}, T).archived, 0);
	assert.equal(runSelectiveForgetting(db, { now: T + 1, dryRun: true }).candidates.length, 2);
	assert.equal(status(db, 'memory_capture_ledger', ledger), 'active');
	rollbackThenCommit(db, () => runSelectiveForgetting(db, { now: T + 1 }), () => {
		assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_forgetting_ledger').get().n, 2);
		for (const key of [a,b]) assert.equal(status(db, 'memory_atoms', key), 'deleted');
		assert.equal(status(db, 'memory_capture_ledger', ledger), 'revoked');
		assert.equal(status(db, 'private_thoughts', id), 'revoked');
	});
});

test('v21 归档不借用错人、错域、错群、未来或已撤销的捕获；无表降级', async t => {
	const db = fresh(t);
	capture(db, group);
	assert.equal(runSelectiveForgetting(db, { ...group, now: T, dryRun: true }).candidates.length, 0);
	for (const change of ["owner_id = 'user:else'", "scope = 'private'", "group_id = 'g2'", `created_at = ${T + 1}`, "status = 'revoked'"]) {
		db.exec(`UPDATE memory_capture_ledger SET owner_id = 'user:master', scope = 'group', group_id = 'g1', created_at = ${T}, status = 'active'`);
		db.exec(`UPDATE memory_capture_ledger SET ${change}`);
		assert.equal(runSelectiveForgetting(db, { ...group, now: T, dryRun: true }).candidates.length, 2, change);
	}
	db.exec('DROP TABLE memory_capture_ledger');
	const { items } = await hybridRecall(db, { ...group, query: '柳堤白鹭', now: T });
	assert.ok(items.length && items.every(m => m.debug.synapticCaptureBoost === 0));
	assert.equal(nightlyForgetting(db, {}, T).archived, 2);
});

const query = { query: '柳堤的白鹭', now: T, qualityPolicy: 'exhaustive' };
async function readBoosts(db, options = {}) {
	const params = { ...query, ...options };
	const { items } = await hybridRecall(db, params);
	const diag = await debugHybridRecall(db, params);
	assert.equal(items.length, 2);
	for (const row of items) {
		const d = [...diag.recalled, ...diag.others].find(x => x.id === row.id);
		assert.equal(typeof row.debug?.synapticCaptureBoost, 'number');
		assert.equal(row.debug.synapticCaptureBoost, d.debug.synapticCaptureBoost);
	}
	return new Map(items.map(row => [row.id, row.debug.synapticCaptureBoost]));
}

test('v21 两条召回路径按最近捕获衰减，重复不叠穿上限，撤销后分数精确归零', async t => {
	const db = fresh(t);
	const { a, b } = capture(db, {}, T);
	const newest = await readBoosts(db);
	for (const key of [a,b]) assert.ok(newest.get(key) > 0 && newest.get(key) <= 0.03);
	db.exec(`INSERT INTO memory_capture_ledger(id,src_id,dst_id,edge_type,tag_atom_id,captured_by_atom_id,owner_id,scope,group_id,created_at)
		SELECT 'copy-' || j.key,c.src_id,c.dst_id,c.edge_type,c.tag_atom_id,c.captured_by_atom_id,c.owner_id,c.scope,c.group_id,c.created_at
		FROM memory_capture_ledger c, json_each('[1,2,3,4,5,6,7,8]') j`);
	assert.deepEqual(await readBoosts(db), newest);
	const boosted = (await hybridRecall(db, query)).items;
	db.prepare('UPDATE memory_capture_ledger SET created_at = ?').run(T - 7 * DAY);
	const older = await readBoosts(db);
	assert.ok(older.get(a) > 0 && older.get(a) < newest.get(a));
	db.prepare('UPDATE memory_capture_ledger SET created_at = ?').run(T - 14 * DAY);
	const boundary = await readBoosts(db);
	assert.ok(boundary.get(a) > 0 && boundary.get(a) < older.get(a));
	db.prepare('UPDATE memory_capture_ledger SET created_at = ?').run(T - 14 * DAY - 1);
	assert.deepEqual([...(await readBoosts(db)).values()], [0, 0]);
	db.prepare('UPDATE memory_capture_ledger SET created_at = ?').run(T + 1);
	assert.deepEqual([...(await readBoosts(db)).values()], [0, 0]);
	db.prepare("UPDATE memory_capture_ledger SET status = 'revoked', created_at = ?").run(T);
	assert.deepEqual([...(await readBoosts(db)).values()], [0, 0]);
	for (const row of (await hybridRecall(db, query)).items) {
		assert.ok(Math.abs(boosted.find(r => r.id === row.id).score - row.score - newest.get(row.id)) < 0.000002);
	}
});

test('v21 可见并不等于可加权：同群他人、错群、错域与挪用另一群的来源', async t => {
	const db = fresh(t);
	const { a, b } = capture(db, group);
	atom(db, '私域原文不该出现在群诊断');
	const diag = await debugHybridRecall(db, { ...query, ...group });
	assert.doesNotMatch(JSON.stringify(diag), /私域原文不该出现在群诊断/);
	assert.ok((await readBoosts(db, group)).get(a) > 0);
	assert.deepEqual([...(await readBoosts(db, { ...group, ownerId: other })).values()], [0, 0]);
	for (const change of ["group_id = 'other'", "owner_id = 'user:second'", "scope = 'private'"]) {
		db.exec(`UPDATE memory_capture_ledger SET ${change}`);
		assert.deepEqual([...(await readBoosts(db, group)).values()], [0, 0]);
		db.exec("UPDATE memory_capture_ledger SET group_id = 'g1', owner_id = 'user:master', scope = 'group'");
	}
	db.prepare("UPDATE memory_atoms SET group_id = 'g2' WHERE id = ?").run(b);
	const { items } = await hybridRecall(db, { ...query, ...group });
	assert.deepEqual(items.map(row => row.id), [a]);
	assert.equal(items[0].debug.synapticCaptureBoost, 0);
});

test('v21 失效、未生效、拒记来源及重排等待时撤回均不加分', async t => {
	const db = fresh(t);
	const sourceEventId = recordEvent(db, { content: '白鹭飞回浅滩', now: T - 160 * DAY });
	const { a, b } = capture(db, {}, T, { sourceEventId });
	const get = async options => (await hybridRecall(db, { ...query, ...options })).items.find(row => row.id === a);
	assert.ok((await get()).debug.synapticCaptureBoost > 0);
	for (const change of ["status = 'deleted'", `valid_to = ${T}`, `valid_from = ${T + 1}`]) {
		db.prepare(`UPDATE memory_atoms SET ${change} WHERE id = ?`).run(b);
		assert.equal((await get()).debug.synapticCaptureBoost, 0, change);
		db.prepare("UPDATE memory_atoms SET status = 'active', valid_to = 0, valid_from = 0 WHERE id = ?").run(b);
	}
	const item = await get({ reranker: { async rerank(q, items) {
		db.prepare("UPDATE event_ledger SET content = '[本轮不记忆]' WHERE id = ?").run(sourceEventId);
		return { items };
	} } });
	assert.equal(item.debug.synapticCaptureBoost, 0);
	assert.equal((await get()).debug.synapticCaptureBoost, 0);
});

for (const action of ['resolve', '取消了', '别再问了', 'expire']) {
	test(`v21 挂念 ${action}：停用旧双锚与改写念头，不误伤另一个作品、群或人`, t => {
		const db = fresh(t);
		const loop = addOpenLoop(db, { topic: '柳堤', now: T - 200 * DAY, dueAt: T - 181 * DAY });
		const source = atom(db, '在柳堤找白鹭');
		const direct = thought(db, '改天顺嘴问问柳堤');
		const derived = thought(db, '好像可以问问那只白鸟', { sourceAtomIds: [source] });
		const keep = [thought(db, '等雁字书的白鹭'), thought(db, '柳堤', { ownerId: other }), thought(db, '柳堤', group)];
		const close = () => {
			if (action === 'resolve') resolveOpenLoop(db, loop.id, T);
			else if (action === 'expire') expireDueOpenLoops(db, { now: T });
			else closeFollowup(db, { now: T }, followupBoundary(`柳堤${action}`));
		};
		rollbackThenCommit(db, close, () => {
			assert.equal(status(db, 'open_loops', loop.id), action === 'expire' ? 'expired' : 'resolved');
			assert.ok(staleFollowupCue(db, '再问柳堤', T - 1, { now: T }));
			assert.ok(staleFollowupCue(db, '好像可以问问那只白鸟', T - 100, { now: T }));
			for (const id of [direct, derived]) assert.equal(status(db, 'private_thoughts', id), 'revoked');
			for (const id of keep) assert.equal(status(db, 'private_thoughts', id), 'active');
		});
	});
}

test('v21 实际夜间 DMN、临时延后、无挂念拒问与结题后从旧来源再生', t => {
	const db = fresh(t);
	const loop = addOpenLoop(db, { topic: '山间邮', now: T - DAY });
	const night = stepDmn({ db, prevCharge: 1, idleMs: 300000, hour: 23, now: T - 10 });
	assert.ok(night.thoughtId);
	closeFollowup(db, { now: T - 1 }, followupBoundary('山间邮，今天先别问'));
	assert.equal(status(db, 'private_thoughts', night.thoughtId), 'active');
	resolveOpenLoop(db, loop.id, T);
	assert.equal(status(db, 'private_thoughts', night.thoughtId), 'revoked');
	const source = atom(db, '山间邮还差一枚邮票');
	thought(db, '改天问问邮票找到了吗', { sourceAtomIds: [source], now: T + 2 * DAY });
	assert.equal(pickGentlePrivateThought(db, { now: T + 3 * DAY }), '');
	assert.equal(staleFollowupCue(db, '山间邮有新的一章', T + 2 * DAY, { now: T + 3 * DAY }), false);
	const mute = thought(db, '柳堤的事还想问问');
	closeFollowup(db, { now: T }, followupBoundary('柳堤，别再问了'));
	assert.equal(status(db, 'private_thoughts', mute), 'revoked');
});

test('v21 同一群友跨群同名挂念依赖原子分区，不靠相同正文误伤', t => {
	const db = fresh(t);
	const ids = ['g1', 'g2'].map(groupId => {
		const part = { ...group, groupId };
		addOpenLoop(db, { ...part, topic: '雁字书', now: T - DAY });
		const source = atom(db, '雁字书的排版', part);
		return thought(db, '这页还没排完', { ...part, sourceAtomIds: [source] });
	});
	closeFollowup(db, { ...group, now: T }, followupBoundary('雁字书，别再问了'));
	assert.deepEqual(ids.map(id => status(db, 'private_thoughts', id)), ['revoked', 'active']);
});

test('v21 夜间 SQL 过期后即使念头未直写题名，读取也不能带回旧锚', t => {
	const db = fresh(t);
	const source = atom(db, '夜跑圈初试成绩');
	addOpenLoop(db, { topic: '夜跑圈初试', now: T - 20 * DAY });
	thought(db, '还有一次机会吧', { sourceAtomIds: [source] });
	db.prepare("UPDATE open_loops SET status = 'expired', updated_at = ?").run(T);
	assert.equal(pickGentlePrivateThought(db, { now: T + DAY }), '');
});

test('v21 只读远锚：按天、精确私域、边界、限量与顺序；排除失效、拒记与混合引用', async t => {
	const db = fresh(t);
	const day = age => dateKeyOf(T - age * DAY);
	const save = (age, text, options = {}) => new rollups.EpisodeRollupStore(db, { now: () => T - age * DAY })
		.upsert({ periodKey: day(age), text, ...options });
	for (let d = 1; d <= 9; d++) save(d, `第${d}天的白鹭`);
	save(3, '另一个人', { ownerId: other });
	save(3, '群里', group);
	save(3, '共享', { scope: 'shared' });
	save(3, '脏私域', { groupId: 'g1' });
	save(3, '周摘要', { level: 'week' });
	save(3, '[本轮不记忆]', { periodKey: day(11) });
	for (const [index, scope] of ['private','private','shared'].entries()) {
		const age = 12 + index, now = T - age * DAY;
		const sourceEventId = scope === 'private' ? recordEvent(db, { content: '旧日蓝灯', now }) : '';
		const id = atom(db, '旧日蓝灯', { scope, sourceEventId, now });
		const book = new rollups.EpisodeRollupStore(db, { now: () => now + DAY });
		assert.ok((await book.rollupDayFromLedger({ dateKey: day(age) })).written);
		if (!index) db.prepare("UPDATE memory_atoms SET status = 'deleted' WHERE id = ?").run(id);
		if (index === 1) db.prepare("UPDATE event_ledger SET content = '[本轮不记忆]' WHERE id = ?").run(sourceEventId);
	}
	const valid = atom(db, '第一次沿河看白鹭', { now: T - 17 * DAY });
	const book = new rollups.EpisodeRollupStore(db, { now: () => T - 16 * DAY });
	assert.ok((await book.rollupDayFromLedger({ dateKey: day(17) })).written);
	db.exec('PRAGMA query_only = ON');
	const list = options => rollups.listDistantRollupAnchors(db, { now: T, ...options });
	const rows = list();
	assert.deepEqual(rows.map(row => row.dayKey), [3,4,5,6].map(day));
	assert.deepEqual(rows[0], { id: db.prepare(`SELECT id FROM episode_rollups WHERE text = '第3天的白鹭'`).get().id,
		dayKey: day(3), summary: '第3天的白鹭', createdAt: T - 3 * DAY });
	assert.deepEqual(list({ minAgeDays: 7, limit: 10 }).map(row => row.dayKey), [7,8,9,17].map(day));
	assert.deepEqual(list({ ownerId: other }).map(r => r.summary), ['另一个人']);
	assert.deepEqual(list({ limit: 0 }), []);
	db.exec('PRAGMA query_only = OFF');
	forgetMemory(db, valid, T);
	assert.equal(list({ minAgeDays: 15 }).length, 0);
});
