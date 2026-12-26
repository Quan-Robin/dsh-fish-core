import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson, setKv, withTransaction } from '../lib/memory/db.js';
import { addOpenLoop, forgetPerson, recordEvent } from '../lib/memory/store.js';
import { DeepLearner } from '../lib/dialogue/deep-learner.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';

const master = 'user:master', a = 'user:qq_101', b = 'user:qq_102';
const key = 'qq_private:user:qq_101';
const cue = '刚把碗摔了', reply = '哈哈哈哈真的假的，这么离谱？？';
const now = () => Date.parse('2026-12-12T12:00:00+08:00');
const disk = () => join(mkdtempSync(join(tmpdir(), 'fish-style-')), 'synthetic.db');
const group = (groupId) => ({ scope: 'group', channel: 'qq_group', groupId });
const rows = db => db.prepare('SELECT * FROM style_exemplars ORDER BY rowid').all();
const origins = db => db.prepare('SELECT * FROM style_exemplar_origins').all();
const snapshot = (db, ownerId = a) => exportBackupSnapshot(db, { ownerId, now: now() });
const exported = (db, ownerId) => snapshot(db, ownerId).styleExemplars.map(r => r.reply_text).sort();

function fixture(t, filePath = ':memory:', config = DEFAULT_CONFIG) {
	const db = openDatabase({ filePath });
	let closed = false;
	const close = () => { if (!closed) db.close(); closed = true; };
	t.after(close);
	ensureMasterPerson(db, now());
	const getConfig = () => config;
	const pipeline = new DialoguePipeline({ db, now, getConfig,
		affect: new AffectEngine(db, { now }), router: new ModelRouter(getConfig, { now }),
		usage: new UsageTracker(db, { now }), embedder: { enabled: false } });
	const consolidator = new SleepTimeConsolidator(db, { now });
	const note = (replyKey = key, ownerId = a, text = reply, options = {}) => pipeline.noteSentReply(replyKey, text, {
		ownerId, userText: cue, consolidator, isPraised: true, ...options
	});
	const ask = async (ownerId = a, options = {}) => {
		const turn = await pipeline.prepareTurn({ channel: 'qq_private', text: '聊点别的', ownerId, ...options });
		pipeline.finishTurn({ turnId: turn.turnId });
		return turn.dynamicContext;
	};
	return { db, note, ask, close, consolidator };
}

test('关库再开仍能参考原私聊好评，主人、好友与桌面频道互不串用', async t => {
	const file = disk();
	const first = fixture(t, file);
	assert.ok(first.note().exemplarSaved);
	assert.ok(first.note('qq_private', master, '南门的路灯还亮着').exemplarSaved);
	assert.ok(first.note('dsh:user:qq_101', a, '楼下的猫又来蹭饭了').exemplarSaved);
	first.close();
	const { ask } = fixture(t, file);
	const markers = async (owner, opts) => {
		const ctx = await ask(owner, opts);
		return [reply, '南门的路灯', '楼下的猫'].filter(s => ctx.includes(s));
	};
	assert.deepEqual(await markers(a), [reply]);
	assert.deepEqual(await markers(master), ['南门的路灯']);
	assert.deepEqual(await markers(a, { channel: 'dsh' }), ['楼下的猫']);
	for (const [owner, opts] of [[b], [a, group('7')], [a, { isUserTurn: false }], [a, { text: '这件事别记' }]]) {
		assert.deepEqual(await markers(owner, opts), []);
	}
});

test('重开后群内好评只给原群的原发言人，不用缺群号、错频道或空身份取样', async t => {
	const file = disk();
	const f = fixture(t, file);
	f.note('group:7');
	f.note('group:7', b, '刚才那班末班车还在');
	f.note('group:8', a, '门口那家店又开了');
	f.close();
	const { ask } = fixture(t, file);
	for (const [owner, opts, expected] of [[a, group('7'), [reply]], [b, group('7'), ['末班车']], [a, group('8'), ['门口那家店']],
		[a, {}, []], [a, group(''), []], [master, group('7'), []], ['', group('7'), []], [a, { ...group('7'), channel: 'dsh' }, []]]) {
		const ctx = await ask(owner, opts);
		assert.deepEqual([reply, '末班车', '门口那家店'].filter(s => ctx.includes(s)), expected);
	}
});

test('错配的显式对象不能把点赞写给另一个人；拒记不收录', async t => {
	const { note, ask, db } = fixture(t);
	for (const [k, owner] of [[key, b], ['qq_private', a], ['group:', a], ['group:7', 'group:7'], ['qq_group', master], ['mentor', master]]) {
		assert.equal(note(k, owner).exemplarSaved, false, k);
	}
	assert.equal(note(key, a, reply, { userText: '这个别记' }).tracked, false);
	assert.equal(rows(db).length, 0);
	assert.ok(!(await ask(a)).includes(reply));
});

test('重启后精确点赞在原 ID 上升级；第二个连接可见，重复反馈不再给分', async t => {
	const file = disk();
	const first = fixture(t, file);
	assert.ok(first.note(key, a, reply, { isPraised: false }).exemplarSaved);
	const [before] = rows(first.db);
	assert.equal(before.source, 'distill');
	first.close();
	const next = fixture(t, file), peer = fixture(t, file);
	assert.ok(!(await next.ask()).includes(reply));
	assert.ok(next.note().exemplarSaved);
	assert.deepEqual(rows(next.db).map(r => [r.id, r.source, r.score]), [[before.id, 'praise', 1.5]]);
	assert.equal(peer.note().exemplarSaved, false);
	assert.ok((await peer.ask()).includes(reply));
	assert.equal(rows(peer.db).length, 1);
});

test('完整问答的尾部不同不合并；重开后只升级真正被赞的一条', t => {
	const file = disk();
	const f = fixture(t, file);
	const start = '甲'.repeat(120);
	f.note(key, a, reply, { isPraised: false, userText: start + '周五' });
	const id = rows(f.db)[0].id;
	f.close();
	const g = fixture(t, file);
	assert.ok(g.note(key, a, reply, { userText: start + '周六' }).exemplarSaved);
	assert.deepEqual(rows(g.db).map(r => r.source), ['distill', 'praise']);
	assert.ok(g.note(key, a, reply, { userText: start + '周五' }).exemplarSaved);
	assert.equal(rows(g.db).length, 2);
	assert.equal(rows(g.db)[0].id, id);
	assert.equal(rows(g.db)[0].source, 'praise');
	assert.doesNotMatch(JSON.stringify(snapshot(g.db).styleExemplars), /周五|周六/);
});

test('新增 256 条其他人的样例不会挤掉原好评的归属或导致重复入库', async t => {
	const { db, note, ask } = fixture(t);
	note();
	withTransaction(db, () => {
		for (let i = 0; i < 256; i++) assert.ok(note(`group:${i + 1}`, b).exemplarSaved);
	});
	assert.equal(note().exemplarSaved, false);
	assert.ok((await ask()).includes(reply));
	assert.equal(rows(db).length, 257);
});

test('按人导出仅带本人各频道与公开种子，不带别人的原话、旧记录、无主群聊或陪练', t => {
	const { note, db, consolidator } = fixture(t);
	note();
	note('group:7', a, '原群的车站又下雨了');
	note('dsh:user:qq_101', a, '桌面猫咪睡着啦');
	note('group:7', b, '另一位的雨伞是蓝色');
	note('qq_private', master, '主人那杯咖啡凉了');
	note('group:9', '', reply, { isPraised: false, userText: '未具名的群聊' });
	consolidator.savePraisedExemplar({ userCue: '人工问题', replyText: '临时人工样例' });
	consolidator.savePraisedExemplar({ userCue: '陪练问题', replyText: '陪练自答样例', scope: 'mentor', source: 'distill' });
	consolidator.savePraisedExemplar({ userCue: cue, replyText: '公开种子', source: 'seed' });
	importBackupSnapshot(db, { version: 1, ownerId: a, styleExemplars: [{ id: 'old', source: 'praise', reply_text: '旧库高分', score: 99 }] });
	assert.deepEqual(exported(db, a), [reply, '原群的车站又下雨了', '桌面猫咪睡着啦', '公开种子'].sort());
	assert.deepEqual(exported(db, b), ['另一位的雨伞是蓝色', '公开种子'].sort());
	assert.deepEqual(exported(db, master), ['主人那杯咖啡凉了', '公开种子'].sort());
	assert.deepEqual(exported(db, 'group:7'), ['公开种子']);
	const before = snapshot(db).integrityHash;
	note('group:8', b, '又有人忘带钥匙了');
	assert.equal(snapshot(db).integrityHash, before);
});

test('新 v1 快照经 JSON 往返和重启后仍能按群取样、升级私聊，同一份重复恢复不多记', async t => {
	const source = fixture(t);
	source.note('group:7', a, '原群的车站又下雨了');
	source.note(key, a, reply, { isPraised: false });
	const snap = JSON.parse(JSON.stringify(snapshot(source.db)));
	assert.equal(snap.version, 1);
	const file = disk();
	const restored = fixture(t, file);
	assert.equal(importBackupSnapshot(restored.db, snap).restored.styleExemplars, 2);
	assert.equal(importBackupSnapshot(restored.db, snap).restored.styleExemplars, 0);
	assert.equal(snapshot(restored.db).integrityHash, snap.integrityHash);
	restored.close();
	const { db, ask, note } = fixture(t, file);
	assert.match(await ask(a, group('7')), /原群的车站/);
	assert.doesNotMatch(await ask(b, group('7')), /原群的车站/);
	assert.doesNotMatch(await ask(a, group('8')), /原群的车站/);
	assert.ok(!(await ask()).includes(reply));
	assert.ok(note().exemplarSaved);
	assert.equal(rows(db).length, 2);
	assert.ok((await ask()).includes(reply));
});

test('既有七列样例表可反复开库，新好评可用，旧记录不改写且旧读取方式仍有效', async t => {
	const file = disk();
	const old = new DatabaseSync(file);
	old.exec(`
		CREATE TABLE style_exemplars (
			id TEXT PRIMARY KEY, scene_tag TEXT NOT NULL, user_cue TEXT NOT NULL, reply_text TEXT NOT NULL,
			score REAL NOT NULL DEFAULT 1.0, source TEXT NOT NULL DEFAULT 'seed' CHECK(source IN ('praise','distill','seed')),
			created_at INTEGER NOT NULL
		);
		INSERT INTO style_exemplars VALUES ('prior','casual_chat','线索','旧用户的高分原话',99,'praise',1),
			('public','casual_chat','午饭呢','来个牛肉粉吧',1,'seed',2);
	`);
	const before = rows(old);
	old.close();
	const one = fixture(t, file);
	assert.deepEqual(rows(one.db), before);
	assert.equal(origins(one.db).length, 0);
	one.note();
	one.close();
	const two = fixture(t, file);
	assert.deepEqual(rows(two.db).slice(0, 2), before);
	assert.equal(origins(two.db).length, 1);
	const ctx = await two.ask();
	assert.ok(ctx.includes(reply));
	assert.match(ctx, /牛肉粉/);
	assert.doesNotMatch(ctx, /旧用户的高分/);
	assert.deepEqual(exported(two.db, a), [reply, '来个牛肉粉吧'].sort());
	two.close();
	const legacy = new DatabaseSync(file, { readOnly: true });
	try {
		assert.equal(legacy.prepare('PRAGMA table_info(style_exemplars)').all().length, 7);
		assert.deepEqual(rows(legacy).slice(0, 2), before);
		assert.equal(rows(legacy)[2].reply_text, reply);
	} finally { legacy.close(); }
});

test('人工录入和未注明对象的老式私聊仅限本连接，未具名的群候选和陪练不获得个人归属', async t => {
	const file = disk();
	const f = fixture(t, file);
	f.note('qq_private', '');
	f.note('group:7', '', reply, { isPraised: false });
	f.consolidator.savePraisedExemplar({ userCue: cue, replyText: '手工加的练习句' });
	f.consolidator.savePraisedExemplar({ userCue: cue, replyText: '陪练刚写的练习句', scope: 'mentor', source: 'distill' });
	assert.equal(rows(f.db).length, 4);
	assert.equal(origins(f.db).length, 0);
	assert.match(await f.ask(master), /手工加的练习句/);
	assert.deepEqual(exported(f.db, master), [reply]);
	assert.equal(snapshot(f.db, master).styleExemplars[0].origin, undefined);
	f.close();
	const g = fixture(t, file);
	assert.equal(rows(g.db).length, 4);
	assert.doesNotMatch(await g.ask(master), /参考口吻样例/);
	assert.deepEqual(exported(g.db, master), []);
});

test('自动收录后的跨连接近似去重不吞真实好评，超过 30 条仍按原文精确去重', t => {
	const file = disk();
	const f = fixture(t, file);
	f.note(key, a, reply, { isPraised: false });
	f.close();
	const { db, note } = fixture(t, file);
	const near = reply.replace('？？', '！！');
	assert.equal(note(key, a, near, { isPraised: false }).exemplarSaved, false);
	assert.ok(note(key, a, near).exemplarSaved);
	for (let i = 0; i < 31; i++) assert.ok(note(key, a, `还有第${i}班车呢`).exemplarSaved);
	assert.ok(note().exemplarSaved);
	assert.equal(note().exemplarSaved, false);
	assert.equal(rows(db).length, 33);
	assert.deepEqual(rows(db).slice(0, 2).map(row => row.source), ['praise', 'praise']);
});

test('重启后倾诉示范仍须贴合本人诉求；严肃边界、拒记和主动任务不引用', async t => {
	const file = disk();
	const first = fixture(t, file);
	first.note(key, a, '先靠会儿吧，窗边那把椅子空着呢', { userText: '加班好累', scene: 'emotional_support' });
	first.close();
	const { ask } = fixture(t, file);
	const seen = async (owner, text, options) => (await ask(owner, { text, ...options })).includes('窗边那把椅子');
	assert.equal(await seen(a, '今天加班好累'), true);
	assert.equal(await seen(b, '今天加班好累'), false);
	assert.equal(await seen(a, '今天加班好累', { isUserTurn: false }), false);
	for (const text of ['今天特别难受', '加班好累，别玩梗', '加班好累，我就想吐槽', '加班好累，这事别记', '加班好累，我现在很危险']) {
		assert.equal(await seen(a, text), false, text);
	}
});

test('来源写入异常回滚样例，外层事务可以继续并独立完成', t => {
	const { db, note } = fixture(t);
	db.exec(`CREATE TEMP TRIGGER fail_origin BEFORE INSERT ON style_exemplar_origins
		WHEN NEW.channel = 'qq_private' BEGIN SELECT RAISE(ABORT, '模拟来源写入异常'); END`);
	withTransaction(db, () => {
		assert.equal(note().exemplarSaved, false);
		assert.equal(rows(db).length, 0);
		assert.ok(note('group:7').exemplarSaved);
	});
	assert.equal(rows(db).length, 1);
	assert.equal(origins(db)[0].group_id, '7');
	assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('升级失败不会把候选变为可引用好评，原文和两个摘要都不变', async t => {
	const { db, note, ask } = fixture(t);
	note(key, a, reply, { isPraised: false });
	const before = snapshot(db);
	db.exec(`CREATE TEMP TRIGGER fail_upgrade BEFORE UPDATE ON style_exemplar_origins
		BEGIN SELECT RAISE(ABORT, '模拟升级异常'); END`);
	assert.equal(note().exemplarSaved, false);
	assert.deepEqual(snapshot(db), before);
	assert.equal(rows(db)[0].source, 'distill');
	assert.ok(!(await ask()).includes(reply));
});

test('夜间裁剪联动来源；已裁剪的 ID 被旧快照复用时不能借到私人归属', async t => {
	const { db, note, ask, consolidator } = fixture(t);
	note(key, a, reply, { isPraised: false });
	const [prior] = rows(db);
	note('group:7', b, '只留下另一位的好评');
	consolidator.consolidate({ maxExemplars: 1 });
	assert.equal(rows(db).length, 1);
	assert.deepEqual(origins(db).map(x => x.owner_id), [b]);
	assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
	importBackupSnapshot(db, { version: 1, ownerId: a, styleExemplars: [{ ...prior, source: 'praise' }] });
	assert.deepEqual(exported(db, a), []);
	assert.ok(!(await ask()).includes(reply));
});

test('本连接旧样例被裁剪后，恢复无归属同 ID 同原文也不能重新激活', async t => {
	const { db, note, ask, consolidator } = fixture(t);
	note('qq_private', '');
	const old = snapshot(db, master);
	assert.equal(old.styleExemplars.length, 1);
	consolidator.consolidate({ maxExemplars: 0 });
	assert.equal(rows(db).length, 0);
	assert.equal(importBackupSnapshot(db, old).restored.styleExemplars, 1);
	assert.deepEqual(exported(db, master), []);
	assert.ok(!(await ask(master)).includes(reply));
});

test('另一个连接裁剪再恢复旧快照，原连接也不沿用已失效的本地样例', async t => {
	const file = disk();
	const first = fixture(t, file), peer = fixture(t, file);
	first.note('qq_private', '');
	const prior = snapshot(first.db, master);
	peer.consolidator.consolidate({ maxExemplars: 0 });
	assert.equal(importBackupSnapshot(peer.db, prior).restored.styleExemplars, 1);
	assert.deepEqual(exported(first.db, master), []);
	assert.ok(!(await first.ask(master)).includes(reply));
});

test('来源写入被忽略时也不能把孤立样例算作学习成功', t => {
	const { db, note } = fixture(t);
	db.exec(`CREATE TEMP TRIGGER ignore_origin BEFORE INSERT ON style_exemplar_origins BEGIN SELECT RAISE(IGNORE); END`);
	assert.equal(note().exemplarSaved, false);
	assert.equal(rows(db).length, 0);
});

// 旧 v1 校验规则不认识 origin，但会对 styleExemplars 内的完整 JSON 做摘要。
function v1Snapshot(ownerId, styleExemplars) {
	const payload = { version: 1, ownerId, workingMemory: [], notes: [], memories: [], openLoops: [], styleExemplars };
	return { ...payload, integrityHash: createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
}

test('不含归属的旧 v1 快照可校验和恢复，未知好评不分配给快照对象', async t => {
	const { db, ask } = fixture(t);
	const old = v1Snapshot(a, [
		{ id: 'p', source: 'praise', reply_text: '当年的私人好评', score: 99 },
		{ id: 'u', reply_text: '没有标来源的问答' },
		{ id: 's', source: 'seed', reply_text: '原来的公开范例' }
	]);
	assert.equal(importBackupSnapshot(db, old).restored.styleExemplars, 3);
	assert.equal(origins(db).length, 0);
	assert.deepEqual(exported(db, a), ['原来的公开范例']);
	const ctx = await ask();
	assert.match(ctx, /原来的公开范例/);
	assert.doesNotMatch(ctx, /当年的私人好评|没有标来源/);
});

test('快照来源受 v1 哈希覆盖；已存在同 ID 的旧记录绝不补挂个人归属', async t => {
	const source = fixture(t);
	source.note();
	const snap = snapshot(source.db);
	const [{ origin, ...sameRow }] = snap.styleExemplars;
	assert.equal(origin.owner_id, a);
	const corrupt = structuredClone(snap);
	corrupt.styleExemplars[0].origin.channel = 'dsh';
	const { db, ask } = fixture(t);
	assert.equal(importBackupSnapshot(db, corrupt).error, 'backup_integrity_mismatch');
	assert.equal(rows(db).length, 0);
	assert.equal(importBackupSnapshot(db, v1Snapshot(b, [sameRow])).restored.styleExemplars, 1);
	assert.equal(importBackupSnapshot(db, snap).restored.styleExemplars, 0);
	assert.equal(origins(db).length, 0);
	assert.ok(!(await ask(a)).includes(reply));
	assert.ok(!(await ask(b)).includes(reply));
});

test('跳过校验、无哈希、错对象、错群、错原文或损坏凭据只保留无归属行，不进入提示或再次导出', async t => {
	const f = fixture(t);
	f.note('group:7');
	const snap = snapshot(f.db);
	const [ex] = snap.styleExemplars;
	assert.equal(ex.origin.group_id, '7');
	const modified = changes => v1Snapshot(a, [{ ...ex, ...changes }]);
	for (const [input, opts] of [
		[snap, { verifyIntegrity: false }], [{ ...snap, integrityHash: '' }], [v1Snapshot(b, [ex])],
		[modified({ origin: { ...ex.origin, group_id: '8' } })], [modified({ reply_text: '替换后的答句' })],
		[modified({ id: 'other' })], [modified({ source: 'seed' })], [modified({ origin: null })],
		[modified({ origin: { ...ex.origin, full_hash: '0'.repeat(64) } })],
		[modified({ origin: { ...ex.origin, row_hash: '0'.repeat(64) } })]
	]) {
		const { db, ask } = fixture(t);
		assert.equal(importBackupSnapshot(db, input, opts).restored.styleExemplars, 1);
		assert.equal(origins(db).length, 0);
		assert.deepEqual(exported(db, a), []);
		assert.deepEqual(exported(db, b), []);
		assert.doesNotMatch(await ask(a, group('7')), /参考口吻样例/);
	}
});

test('样例或归属字段被改写后，不在原对象、新对象或公开种子里继续使用', async t => {
	for (const update of [
		"UPDATE style_exemplars SET user_cue = '别人的新线索'",
		"UPDATE style_exemplars SET source = 'seed'",
		"UPDATE style_exemplar_origins SET owner_id = 'user:qq_102'",
		"UPDATE style_exemplar_origins SET full_hash = printf('%064d',0)"
	]) {
		const { db, note, ask } = fixture(t);
		note();
		db.exec(update);
		for (const owner of [a, b]) {
			assert.deepEqual(exported(db, owner), []);
			assert.doesNotMatch(await ask(owner), /参考口吻样例/);
		}
		assert.equal(note().exemplarSaved, true);
		assert.equal(rows(db).length, 2);
	}
});

test('快照恢复来源出错，原有 v1 事务回滚整批数据', t => {
	const f = fixture(t);
	f.note();
	f.note('group:7');
	const { db } = fixture(t);
	db.exec(`CREATE TEMP TRIGGER abort_restore BEFORE INSERT ON style_exemplar_origins
		WHEN (SELECT count(*) FROM style_exemplar_origins) > 0 BEGIN SELECT RAISE(ABORT, '模拟恢复异常'); END`);
	assert.throws(() => importBackupSnapshot(db, snapshot(f.db)), /模拟恢复异常/);
	assert.equal(rows(db).length, 0);
	assert.equal(origins(db).length, 0);
});

test('M4: 明确清空人物后同号重建，重启不会恢复原私聊、群聊或候选，其他人和旧数据不受影响', async t => {
	const file = disk();
	const f = fixture(t, file);
	const contact = () => resolveOrCreateQqPerson(f.db, { qqUin: '101', now: now() }).canonical_id;
	const id = contact();
	assert.equal(`user:${id}`, a);
	f.note();
	f.note('group:7', a, '原来那趟末班车还在');
	f.note('group:7', b, '这是另一位的答句');
	f.note('dsh:user:qq_101', a, reply, { isPraised: false });
	f.consolidator.savePraisedExemplar({ source: 'seed', userCue: '早饭', replyText: '公开的煎饼果子' });
	importBackupSnapshot(f.db, v1Snapshot(a, [{ id: 'legacy', source: 'praise', reply_text: '无归属的旧行' }]));
	assert.equal(origins(f.db).length, 4);
	forgetPerson(f.db, a);
	f.db.prepare('DELETE FROM relation_ledger WHERE owner_id = ?').run(a);
	f.db.prepare('DELETE FROM person WHERE canonical_id = ?').run(id);
	assert.equal(contact(), id);
	f.close();
	const { ask, db } = fixture(t, file);
	assert.deepEqual(exported(db, a), ['公开的煎饼果子']);
	assert.ok(!(await ask()).includes(reply));
	assert.doesNotMatch(await ask(a, group('7')), /原来那趟末班车/);
	assert.match(await ask(b, group('7')), /这是另一位的答句/);
	assert.deepEqual(rows(db).map(r => r.reply_text).sort(), ['这是另一位的答句', '公开的煎饼果子', '无归属的旧行'].sort());
	assert.deepEqual(origins(db).map(r => r.owner_id), [b]);
});

test('按人遗忘只处理内容与归属都相符的样例，不依据被改写的来源误删他人样例', t => {
	const { db, note } = fixture(t);
	note('group:7', b);
	db.prepare('UPDATE style_exemplar_origins SET owner_id = ?').run(a);
	assert.deepEqual(exported(db, a), []);
	forgetPerson(db, a);
	assert.equal(rows(db).length, 1);
});

test('遗忘与样例在同一事务中回滚；旧式的本连接私聊标记也不能在遗忘后继续示范', async t => {
	const { db, note, ask } = fixture(t);
	note();
	assert.throws(() => withTransaction(db, () => {
		forgetPerson(db, a);
		assert.deepEqual(exported(db, a), []);
		throw new Error('模拟人物遗忘回滚');
	}), /模拟人物遗忘回滚/);
	assert.deepEqual(exported(db, a), [reply]);
	note(key, '', '旧式本地的口吻');
	assert.match(await ask(), /旧式本地的口吻/);
	forgetPerson(db, a);
	assert.doesNotMatch(await ask(), /参考口吻样例/);
});

test('重启后旧好评的提问和回复都不能带回已关闭的挂念；本人其他样例与其他群不受影响', async t => {
	const file = disk();
	const f = fixture(t, file);
	f.note(key, a, '门口有条长椅，坐会儿吧', { userText: '周五面试快到了' });
	f.note(key, a, '面试那天我给你打气', { userText: '周五去一趟' });
	f.note(key, a, '楼下的豆花摊开门了', { userText: '早上吃什么' });
	f.note('group:7', a, '面试那天我给你打气', { userText: '周五去一趟' });
	addOpenLoop(f.db, { ownerId: a, topic: '周五面试', now: now() - 1 });
	await f.ask(a, { text: '别再提面试了' });
	assert.equal(f.db.prepare('SELECT status FROM open_loops').get().status, 'resolved');
	f.close();
	const g = fixture(t, file);
	const ctx = await g.ask(a);
	assert.doesNotMatch(ctx, /面试|门口有条长椅/);
	assert.match(ctx, /楼下的豆花摊/);
	assert.match(await g.ask(a, group('7')), /面试那天我给你打气/);
	assert.equal(exported(g.db, a).length, 4);
});

test('同句公开语料不绕过本人的话题边界，其他人的公开示范仍可用', async t => {
	const { db, note, ask, consolidator } = fixture(t);
	const text = '面试那天我给你打气';
	note(key, a, text);
	consolidator.savePraisedExemplar({ userCue: '周五去一趟', replyText: text, source: 'seed' });
	addOpenLoop(db, { ownerId: a, topic: '周五面试', now: now() - 1 });
	await ask(a, { text: '别再提面试了' });
	assert.doesNotMatch(await ask(a), /面试那天/);
	assert.match(await ask(b), /面试那天/);
});

test('拒绝追问这一轮不成为之后的口吻示范，即便事后收到夸奖', t => {
	const { db, note } = fixture(t);
	for (const isPraised of [false, true]) {
		const result = note(key, a, reply, { userText: '别再提面试了', isPraised });
		assert.equal(result.tracked, true);
		assert.equal(result.exemplarSaved, false);
	}
	assert.deepEqual(rows(db), []);
});

test('口吻筛选·重复种子和已关闭话题不挤掉后面的有效示范，保留原始排序', async t => {
	const { db, consolidator, ask } = fixture(t);
	const seed = (userCue, replyText, score) => consolidator.savePraisedExemplar({ userCue, replyText, score, source: 'seed' });
	for (let i = 0; i < 16; i++) seed('周五面试', `路上慢点呀${i}`, 3);
	for (let i = 0; i < 16; i++) seed(`随便聊聊${i}`, '门口那只小猫睡着了', 2);
	seed('晚上出去吗', '江边的风有点大', 1.3);
	seed('周末吃啥', '我想吃隔壁的豆花', 1.2);
	addOpenLoop(db, { ownerId: a, topic: '周五面试', now: now() - 1 });
	await ask(a, { text: '别再提面试了' });
	const ctx = await ask();
	assert.match(ctx, /门口那只小猫睡着了[\s\S]*江边的风有点大/);
	assert.doesNotMatch(ctx, /面试|隔壁的豆花/);
	assert.equal(rows(db).length, 34);
});

test('口吻筛选·末尾语气标点不能绕开两轮冷却，问句和陈述仍有区别', async t => {
	const { consolidator, note, ask } = fixture(t);
	for (const replyText of ['末班车赶上了！', '末班车赶上了。', '末班车赶上了？']) {
		consolidator.savePraisedExemplar({ userCue: '跑快点呀', replyText, source: 'seed' });
	}
	const speak = text => note(key, a, text, { isPraised: false });
	speak('末班车赶上了');
	const answers = async () => (await ask()).match(/答:末班车赶上了[！。？]/gu) ?? [];
	assert.deepEqual(await answers(), ['答:末班车赶上了？']);
	speak('我还在站台');
	assert.deepEqual(await answers(), ['答:末班车赶上了？']);
	speak('外头风真大');
	const after = await answers();
	assert.equal(after.length, 2);
	assert.ok(after.includes('答:末班车赶上了？'));
});

test('口吻筛选·同群只为当事人切题好评让一个位置，旁人的话不触发，示范总数不变', async t => {
	const { db, note, ask } = fixture(t);
	const samples = ['再等一站就到了', '拆开一看全是冰块', '楼下还亮着灯', '这谁还睡得着呀'];
	setKv(db, 'learning.samples.group:7', samples, now());
	const text = '杯底快能养鱼了吧';
	assert.ok(note('group:7', a, text, { userText: '奶茶珍珠好多' }).exemplarSaved);
	const askGroup = (owner, speakerText) => ask(owner, { ...group('7'), text: `路人：奶茶珍珠好多\n本人：${speakerText}`, speakerText });
	const direct = await askGroup(a, '奶茶珍珠又给多了');
	assert.ok(direct.includes(text));
	assert.equal(samples.filter(s => direct.includes(s)).length, 3);
	for (const [owner, input] of [[b, '奶茶珍珠又给多了'], [a, '终于赶上车了']]) {
		const ctx = await askGroup(owner, input);
		assert.ok(!ctx.includes(text));
		assert.equal(samples.filter(s => ctx.includes(s)).length, 4);
	}
	assert.ok(!(await askGroup(a, '别玩梗了，奶茶珍珠好多')).includes(text));
});

test('口吻筛选·当前话题的好评排在无关高分种子之前，倾诉仍不补通用样例', async t => {
	const { note, ask, consolidator } = fixture(t);
	note(key, a, '锅盖都快压不住了', { userText: '砂锅粥开了' });
	for (const text of ['太阳都快落山了', '雨伞忘在门口了']) {
		consolidator.savePraisedExemplar({ source: 'seed', score: 3, userCue: '几点了', replyText: text });
	}
	assert.match(await ask(a, { text: '那碗砂锅粥真香' }), /锅盖都快压不住了[\s\S]*(落山|雨伞)/);
	assert.doesNotMatch(await ask(a, { text: '刚刚分手了，现在很难过' }), /锅盖|落山|雨伞/);
});

test('口吻补查·群内转述他人的话不占个人位置，本人接话再提才优先', async t => {
	const { db, ask, note } = fixture(t);
	setKv(db, 'learning.samples.group:7', ['别坐过站啦', '楼下还亮着灯'], now());
	const praise = '杯底快能养鱼了吧';
	assert.ok(note('group:7', a, praise, { userText: '奶茶珍珠好多' }).exemplarSaved);
	const quoted = '朋友说“奶茶珍珠好多”';
	assert.ok(!(await ask(a, { ...group('7'), text: `${quoted}，我在赶车` })).includes(praise));
	assert.ok((await ask(a, { ...group('7'), text: `${quoted}，我的奶茶珍珠也多` })).includes(praise));
});

test('口吻筛选·群语料、陪练、复盘和视频不重新塞入刚说过的句子，同一示范跨来源只占一处', async t => {
	const config = structuredClone(DEFAULT_CONFIG);
	config.learning.learnInPrivate = true;
	const { db, ask, note } = fixture(t, ':memory:', config);
	const repeated = '好像赶上最后一班车了';
	const common = '把我的外套捎上';
	const keys = ['group:7', 'mentor', 'deep', 'social'];
	const alternatives = ['南门刚散场', '对面还有灯', '雨伞带了吗', '我先去买票'];
	for (const [i, source] of keys.entries()) {
		const samples = [repeated + '！', common, alternatives[i]];
		if (source === 'deep') {
			for (const content of ['门口停了一趟车', '刚刚下过雨了', '过会要出发了']) {
				recordEvent(db, { channelId: 'private:101', ownerId: a, content, now: now() - 3600_000 });
			}
			const deep = new DeepLearner({ db, now, getConfig: () => config,
				completeFn: async () => ({ ok: true, text: JSON.stringify({ humanSamples: samples }) }) });
			assert.ok((await deep.runDeepLearn({ force: true })).report);
			setKv(db, 'learning.samples.deep', [{ text: '旧混合池里的紫色雨靴' }], now());
		} else setKv(db, `learning.samples.${source}`, samples.map(text => ({ text, at: now() })), now());
	}
	note(key, a, repeated, { isPraised: false });
	note(key, a, common);
	const privateCtx = await ask();
	assert.ok(!privateCtx.includes(repeated));
	assert.equal(privateCtx.split(common).length - 1, 1);
	assert.ok(privateCtx.includes(`答:${common}`));
	for (const text of alternatives) assert.ok(privateCtx.includes(text), text);
	assert.doesNotMatch(privateCtx, /紫色雨靴/);
	const otherCtx = await ask(b);
	assert.ok(otherCtx.includes(repeated));
	assert.doesNotMatch(otherCtx, /雨伞带了吗|紫色雨靴/);
	assert.doesNotMatch(await ask(a, group('7')), /雨伞带了吗|紫色雨靴/);
	assert.doesNotMatch(await ask(a, { channel: 'dsh' }), /雨伞带了吗|紫色雨靴/);
	config.learning.learnInPrivate = false;
	assert.doesNotMatch(await ask(a), /雨伞带了吗|紫色雨靴/);
	note('group:7', a, repeated, { isPraised: false });
	assert.ok(!(await ask(b, group('7'))).includes(repeated));
});
