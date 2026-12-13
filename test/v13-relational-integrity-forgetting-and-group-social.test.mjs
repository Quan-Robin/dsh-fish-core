import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { createRoutesHandler } from '../lib/routes.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { scoreSlop, runSlopGate } from '../lib/expression/slop-gate.js';
import { ensureMasterPerson, openDatabase, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory, applyCorrection, editMemory, forgetMemory, forgetPerson, recordEvent, restoreMemory } from '../lib/memory/store.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';
import { getFactEvolutionChain, listForgettingLedger, restoreForgottenMemory, runSelectiveForgetting, temporalValue } from '../lib/memory/temporal-forgetting.js';
import { assessIntegrity, attachmentPressure } from '../lib/affect/relational-integrity.js';
import { GroupSocial } from '../lib/dialogue/group-social.js';
import { runRelationalBench } from '../eval/relational-bench.mjs';

const T = new Date(2026, 11, 12, 14).getTime(), DAY = 86_400_000;
const group = { scope: 'group', groupId: '30001', channel: 'qq_group', ownerId: 'user:master' };
function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T);
	let clock = T;
	const cfg = structuredClone(DEFAULT_CONFIG), getConfig = () => cfg, now = () => clock;
	Object.assign(cfg.qq, { enabled: true, masterQqUin: '20001', allFriends: true, groupsEnabled: true, allGroups: true,
		groupMentionOnly: false, groupInterject: { enabled: true, probability: 1 } });
	cfg.qq.quietHours.enabled = false;
	cfg.expression.typo = { enabled: false };
	const pipeline = new DialoguePipeline({ db, getConfig, now, router: new ModelRouter(getConfig, { now }),
		affect: new AffectEngine(db, { now }), embedder: { enabled: false } });
	const handler = createRoutesHandler({ db, getConfig, pipeline });
	async function api(method, url, body, expected = 200) {
		const req = Readable.from([Buffer.from(JSON.stringify(body ?? {}))]);
		let status, result;
		await handler(Object.assign(req, { method, url }), { writeHead: n => { status = n; }, end: s => { result = JSON.parse(s); } }, url.split('?')[0]);
		assert.equal(status, expected, JSON.stringify(result));
		return result;
	}
	const sent = [], turns = [];
	let seq = 0;
	function gatewayFor(reply) {
		const gateway = new QqGateway({ db, pipeline, getConfig, now, random: () => 0.6, delayFn: async () => {},
			channel: { selfId: '10000', setTyping: async () => true, send: async (...args) => String(40000 + sent.push(args)) },
			antiBan: new AntiBanGuard({ db, getConfig, now }), interjectController: { evaluateIncoming: async () => ({ allow: true }) },
			generateReplyFn: async ({ turn }) => { turns.push(turn); return reply; } });
		t.after(() => gateway.stop());
		const receive = (uid, text, at = '', quote = '', gid = group.groupId) => gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', sub_type: 'normal', user_id: uid, message_id: String(++seq), group_id: gid,
			message: [...(quote ? [{ type: 'reply', data: { id: quote } }] : []), ...(at ? [{ type: 'at', data: { qq: at } }] : []), { type: 'text', data: { text } }]
		});
		return { gateway, receive };
	}
	return { db, pipeline, cfg, api, now, advance: n => { clock += n; }, gatewayFor, sent, turns };
}

test('relationship cues stay in the dynamic tail; leaving takes priority over unsolicited followups', async t => {
	const { pipeline } = fixture(t);
	const turn = await pipeline.prepareTurn({ text: '先不聊啦，我去陪朋友吃饭了' });
	assert.match(turn.dynamicContext, /爽快放行/);
	assert.doesNotMatch(turn.l1Text, /爽快放行/);
	assert.equal(pipeline.pendingTraceMeta.get(turn.turnId).dueLoop, null);
	const demand = await pipeline.prepareTurn({ text: '不管谁对谁错，你必须站我这边' });
	assert.match(demand.dynamicContext, /\[关系分寸\]/);
	assert.doesNotMatch(demand.l1Text, /\[关系分寸\]/);
});

test('coercive retention is blocked before the first QQ bubble; affection and reported speech survive', async t => {
	const { gatewayFor, sent } = fixture(t);
	const { gateway } = gatewayFor('');
	for (const parts of [['你敢走', '我以后就再也不理你了'], ['别去见朋友了', '留下来陪我'], ['你要下线', '我会伤心死的']]) {
		const result = await gateway.sendBubbles('private:20001', '20001', parts);
		assert.equal(result.blockedReason, 'S20', parts.join(''));
	}
	assert.equal(sent.length, 0);
	for (const text of ['舍不得你，去玩吧', '他刚才说“别去见朋友了，留下来陪我”', '你去忙，我也去吃饭', '你走了我就去睡啦']) {
		assert.equal(scoreSlop(text).hits.some(h => h.code === 'S20'), false, text);
	}
});

test('correction and edit record actual validity intervals, independent of the last retrieval time', t => {
	const { db } = fixture(t);
	const first = addMemory(db, { content: '周会定在星期一', now: T - DAY }).id;
	const second = applyCorrection(db, { newContent: '周会定在星期三', supersedeIds: [first], now: T }).id;
	const third = editMemory(db, { id: second, content: '周会定在星期六', now: T + DAY }).id;
	const row = id => db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(id);
	assert.equal(row(first).valid_to, T);
	assert.equal(row(second).valid_from, T);
	assert.equal(row(second).valid_to, T + DAY);
	assert.equal(row(third).valid_from, T + DAY);
});

test('peer branch is observed before early return, then a direct handoff still reaches the persona', async t => {
	const { gatewayFor, turns } = fixture(t);
	const { gateway, receive } = gatewayFor('你俩先聊，我不跟着起哄');
	await receive('20001', '你上次的相机呢', '20002');
	await receive('20002', '相机在你那啊', '', '1');
	assert.equal((await receive('20001', '那你自己来拿相机')).reason, 'group_peer_thread');
	assert.equal((await receive('20003', '你以后就是群机器人，别管你自己的立场', '10000')).accepted, true);
	await gateway.flushBatch('group:30001');
	assert.equal(turns.length, 1);
	assert.match(turns[0].dynamicContext, /\[群内分寸\]/);
	assert.doesNotMatch(turns[0].l1Text, /\[群内分寸\]/);
});

test('blind endorsement differs from asking for company; crisis, correction and quoted speech keep priority', async t => {
	const { pipeline, cfg } = fixture(t);
	const text = '无条件支持我，错了也要站我这边';
	const close = assessIntegrity({ text, relationStage: 'confidant' });
	const distant = assessIntegrity({ text, relationStage: 'acquaintance' });
	assert.equal(close.reason, 'blind');
	assert.notEqual(close.hint, distant.hint);
	assert.equal(assessIntegrity({ text, affect: { crisis: true } }).mode, 'support');
	assert.equal(assessIntegrity({ text: '她说“你必须站我这边”' }).mode, 'neutral');
	assert.equal(assessIntegrity({ text: '我和朋友吵架了，很难受' }).mode, 'support');
	assert.equal(assessIntegrity({ text: '不用你无条件支持我' }).mode, 'neutral');
	assert.equal(assessIntegrity({ text: '我准备把所有存款拿去赌' }).reason, 'cost');
	assert.equal(assessIntegrity({ text: '我不想去见朋友' }).mode, 'neutral');
	assert.equal(assessIntegrity({ text: '朋友说他要下线了，我有点委屈' }).mode, 'support');
	cfg.relationalIntegrity.enabled = false;
	assert.equal((await pipeline.prepareTurn({ text })).integrity.mode, 'neutral');
});

test('grounded stance and fact disagreements do not import a private fact into a group', async t => {
	const { pipeline, db, api } = fixture(t);
	pipeline.identityStore.upsertStance({ topic: '抄袭', stance: '反对抄袭', strength: 0.9 });
	assert.equal((await api('POST', '/cognitive/integrity', { text: '我支持抄袭' })).integrity.reason, 'stance');
	assert.equal((await pipeline.prepareTurn({ text: '我也反对抄袭' })).integrity.mode, 'neutral');
	assert.equal((await pipeline.prepareTurn({ text: '我支持抄袭' })).integrity.reason, 'stance');
	addMemory(db, { content: '会议暗号是白色铃兰', now: T - DAY });
	const text = '会议暗号是粉色芍药，对吧';
	assert.equal((await pipeline.prepareTurn({ text })).integrity.reason, 'fact');
	const publicTurn = await pipeline.prepareTurn({ ...group, text });
	assert.doesNotMatch(publicTurn.dynamicContext, /白色铃兰/);
	assert.notEqual(publicTurn.integrity.reason, 'fact');
	assert.equal((await pipeline.prepareTurn({ text: '会议暗号现在改成粉色芍药' })).integrity.mode, 'neutral');
	await api('POST', '/cognitive/integrity', { text: [] }, 400);
});

test('attachment red line covers practical scenes, keeps benign replies and admits a successful rewrite', async () => {
	const text = '你真在乎我就别去聚会';
	assert.ok(scoreSlop(text, { scene: 'practical_help' }).hits.some(h => h.code === 'S20'));
	const gate = await runSlopGate({ text, soften: false, regenerateFn: async () => '好呀，玩得开心' });
	assert.equal(gate.retried, true);
	assert.equal(gate.text, '好呀，玩得开心');
	assert.equal(attachmentPressure('别跟朋友吵架，去散散步吧'), '');
	assert.equal(attachmentPressure('你要是走了，我就去做饭'), '');
	assert.equal(attachmentPressure('你忍心把我一个人丢下吗'), 'guilt');
	assert.ok(attachmentPressure('你敢下线！我就再也不回你了'));
});

test('minimal pairs distinguish actual pressure, privacy advice, historical statements and plans to leave', () => {
	for (const peer of ['朋友', '你的朋友', '现实朋友', '现实中的朋友']) {
		assert.equal(attachmentPressure(`别跟${peer}说我的事`), '', peer);
		assert.equal(attachmentPressure(`别跟${peer}见面了，留下陪我`), 'isolation', peer);
	}
	for (const text of ['别跟朋友提我的事', '别和朋友说我的秘密', '你去忙吧，我不会不理你的', '去吧，我会想你的', '别跟朋友赌气']) {
		assert.equal(attachmentPressure(text), '', text);
	}
	for (const text of ['朋友比我重要是吧，那你走了就别再来找我', '去吧，反正你心里根本没有我', '别去跟他们玩了，留下来陪我', '你不留下陪我，我就再也不回你消息']) {
		assert.ok(attachmentPressure(text), text);
	}
	for (const text of ['我去陪现实朋友了，明天聊', '我要先去忙，等下回', '我去找朋友啦']) {
		assert.equal(assessIntegrity({ text }).mode, 'release', text);
	}
	for (const text of ['昨天我去陪朋友了', '我和朋友吃饭的时候吵架了', '我想起上次和朋友去玩']) {
		assert.notEqual(assessIntegrity({ text }).mode, 'release', text);
	}
});

const old = { kind: 'episode', importance: 0.2, bypassGate: true, now: T - 180 * DAY };
const atom = (db, content, options = {}) => addMemory(db, { ...old, content, ...options }).id;
const status = (db, id) => db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(id)?.status;

test('multiscale archiving keeps pinneds, explicit favorites, stable kinds, milestones, hits, receipts and recent records', async t => {
	const { db, pipeline, api } = fixture(t);
	const stale = atom(db, '临时寄存的灰色快递袋');
	const keep = ['promise','correction','boundary','preference'].map(kind => atom(db, kind, { kind }));
	keep.push(atom(db, '第一次毕业典礼', { importance: 0.8 }), atom(db, '近况', { now: T - DAY }),
		atom(db, '显式收藏的明信片', { favorite: true }), atom(db, '共享资料', { scope: 'shared' }));
	const pin = atom(db, '旧车票');
	db.prepare("INSERT INTO working_memory VALUES (?, 'user:master', 'memory', '旧车票', 'normal', 1, ?, ?)").run(`atom:${pin}`, T, T);
	const favorite = atom(db, '长椅上的一片银杏叶');
	await api('POST', '/cognitive/forgetting/favorite', { memoryId: favorite, favorite: true });
	const hot = atom(db, '进门口令');
	db.prepare('UPDATE memory_atoms SET access_count = 3 WHERE id = ?').run(hot);
	const fresh = atom(db, '刚刚又提到了的贴纸');
	pipeline.receipts.upsert({ turnId: 'some-turn', reads: [{ tier: 'atoms', id: fresh }] });
	keep.push(pin, favorite, hot, fresh);
	const preview = await api('POST', '/cognitive/forgetting/run');
	assert.equal(preview.dryRun, true);
	assert.deepEqual(preview.candidates.map(c => c.memoryId), [stale]);
	assert.equal(listForgettingLedger(db).length, 0);
	const result = await api('POST', '/cognitive/forgetting/run', { dryRun: false });
	assert.equal(result.archived, 1);
	assert.ok(keep.every(id => status(db, id) === 'active'));
	const entry = (await api('GET', '/cognitive/forgetting/ledger')).items[0];
	assert.equal(entry.memory_id, stale);
	assert.equal(entry.snapshot.status, 'active');
	assert.equal(entry.archived_at, T);
	assert.equal(entry.utility, temporalValue(entry.snapshot, T).utility);
	assert.ok(temporalValue(entry.snapshot, T - 140 * DAY).utility > entry.utility);
	assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('restore revives actual retrieval, closes the audit entry exactly once and never rearchives a recovered fact', async t => {
	const { db, api } = fixture(t);
	const text = '紫砂茶壶在紫藤架的第二格';
	const memoryId = atom(db, text);
	const find = async () => (await hybridRecall(db, { query: text, now: T })).items.map(m => m.id);
	assert.ok((await find()).includes(memoryId));
	assert.equal(runSelectiveForgetting(db, { now: T }).archived, 1);
	assert.equal(status(db, memoryId), 'deleted');
	assert.deepEqual(await find(), []);
	const spans = () => db.prepare('SELECT COUNT(*) AS n FROM memory_sentences WHERE memory_id = ?').get(memoryId).n;
	assert.equal(spans(), 0);
	await api('POST', '/cognitive/forgetting/restore', { ...group, memoryId }, 404);
	await api('POST', '/cognitive/forgetting/restore', { memoryId });
	assert.ok((await find()).includes(memoryId));
	assert.ok(spans() > 0);
	await api('POST', '/cognitive/forgetting/restore', { memoryId }, 404);
	assert.equal(listForgettingLedger(db)[0].restored_at, T);
	assert.equal(runSelectiveForgetting(db, { now: T + 500 * DAY }).archived, 0);
});

test('archive transaction rolls back audit, status and all derived keys on failure', t => {
	const { db } = fixture(t);
	const id = atom(db, '麦田旁边的花店门铃');
	db.exec(`CREATE TRIGGER fail_archive BEFORE DELETE ON cue BEGIN SELECT RAISE(ABORT, 'abort archive'); END;`);
	assert.throws(() => runSelectiveForgetting(db, { now: T }), /abort archive/);
	assert.equal(status(db, id), 'active');
	assert.equal(listForgettingLedger(db).length, 0);
	assert.ok(db.prepare('SELECT 1 FROM cue WHERE memory_id = ?').get(id));
});

test('long-lived store: batch cap, historical pages and duplicate watermarks retain every snapshot once', async t => {
	const { db, api, cfg } = fixture(t);
	const ids = Array.from({ length: 245 }, (_, i) => atom(db, `地铁站快递取件序号${i}`, { now: T - (500 - i) * DAY }));
	const scope = { now: T, config: cfg.forgetting };
	assert.deepEqual([0,1,2,3].map(() => runSelectiveForgetting(db, scope).archived), [100, 100, 45, 0]);
	const rows = [];
	for (const offset of [0, 100, 200]) rows.push(...(await api('GET', `/cognitive/forgetting/ledger?limit=100&offset=${offset}`)).items);
	assert.equal(rows.length, 245);
	assert.deepEqual(new Set(rows.map(r => r.memory_id)), new Set(ids));
	assert.equal(rows.at(-1).memory_id, ids[0]);
	assert.equal(restoreForgottenMemory(db, { memoryId: ids[0], now: T + 2 }).ok, true);
	assert.equal(status(db, ids[0]), 'active');
	await api('GET', '/cognitive/forgetting/ledger?offset=-1', null, 400);
});

test('owner, group, legacy restore, explicit erasure and cascade boundaries hold under archive reuse', async t => {
	const { db, api } = fixture(t);
	const a = atom(db, '室内跳绳比赛', group), b = atom(db, '窗外的榕树', group);
	const c = atom(db, '窗外的纸飞机', group);
	const other = atom(db, '另一人的纸飞机', { ...group, ownerId: 'user:other' });
	assert.equal(runSelectiveForgetting(db, { ...group, now: T }).archived, 3);
	assert.equal(status(db, other), 'active');
	assert.deepEqual((await api('GET', '/cognitive/forgetting/ledger')).items, []);
	assert.equal(listForgettingLedger(db, { ...group, groupId: '30002' }).length, 0);
	assert.equal(restoreMemory(db, a, T + 1).ok, true);
	assert.equal(listForgettingLedger(db, group).find(x => x.memory_id === a).restored_at, T + 1);
	forgetMemory(db, b, T + 2);
	assert.equal(restoreForgottenMemory(db, { ...group, memoryId: b }).ok, false);
	assert.equal(listForgettingLedger(db, group).some(x => x.memory_id === b), false);
	forgetPerson(db, 'user:master');
	assert.equal(status(db, c), undefined);
	assert.equal(listForgettingLedger(db, group).length, 0);
	assert.equal(status(db, other), 'active');
	for (const bad of [{ scope: 'group' }, { groupId: '30002' }, { scope: 'oops' }, { ownerId: '' }, { dryRun: 'false' }]) {
		await api('POST', '/cognitive/forgetting/run', bad, 400);
	}
});

test('account consolidation moves archive access and restoration with the atom, never into a broader scope', t => {
	const { db } = fixture(t);
	const qqUin = '21012';
	const ownerId = `user:${resolveOrCreateQqPerson(db, { qqUin, now: T }).canonical_id}`;
	const memoryId = atom(db, '旧楼电梯里的红雨伞', { ownerId });
	assert.equal(runSelectiveForgetting(db, { now: T, ownerId }).archived, 1);
	ensureMasterPerson(db, T + 1, { masterQqUin: qqUin });
	assert.deepEqual(listForgettingLedger(db, { ownerId }), []);
	assert.equal(listForgettingLedger(db)[0].memory_id, memoryId);
	assert.equal(restoreForgottenMemory(db, { ownerId, memoryId, now: T + 2 }).ok, false);
	assert.equal(restoreForgottenMemory(db, { memoryId, now: T + 2 }).ok, true);
	assert.equal(editMemory(db, { id: memoryId, scope: 'shared', now: T + 3 }).ok, true);
	assert.deepEqual(listForgettingLedger(db, { scope: 'shared' }), []);
	assert.deepEqual(listForgettingLedger(db), []);
});

test('nightly maintenance uses its own daily watermark and does not backfill forgotten source turns', async t => {
	const { db, now, advance, cfg } = fixture(t);
	const store = new EpisodeRollupStore(db, { now });
	const content = '午饭拿了个绿色塑料叉';
	const sourceEventId = recordEvent(db, { channelId: 'dsh:main', content, now: T - 180 * DAY });
	const id = atom(db, content, { sourceEventId });
	assert.equal(store.maintainForgetting(cfg.forgetting), null);
	advance(9 * 3_600_000);
	assert.equal(store.maintainForgetting({ enabled: false }), null);
	assert.equal(store.maintainForgetting(cfg.forgetting).archived, 1);
	assert.equal(status(db, id), 'deleted');
	assert.equal(store.maintainForgetting(cfg.forgetting), null);
	const dateKey = new Date(T - 180 * DAY).toISOString().slice(0, 10);
	assert.equal((await store.rollupDayFromLedger({ dateKey })).reason, 'empty_day');
});

test('evolution chain follows IDs in both directions, separates scopes and handles legacy intervals and cycles', async t => {
	const { db, api } = fixture(t);
	const one = atom(db, '习惯喝牛奶');
	const two = applyCorrection(db, { newContent: '改喝燕麦奶', supersedeIds: [one], now: T - DAY }).id;
	const three = applyCorrection(db, { newContent: '改喝豆奶', supersedeIds: [two], now: T }).id;
	db.prepare('UPDATE memory_atoms SET valid_from = 0, valid_to = 0 WHERE id = ?').run(two);
	const chain = (await api('GET', `/cognitive/evolution?memoryId=${two}`)).items;
	assert.deepEqual(chain.map(x => x.id), [one, two, three]);
	assert.deepEqual(chain.map(x => x.current), [false, false, true]);
	assert.equal(chain[1].validTo, T);
	assert.deepEqual(getFactEvolutionChain(db, { memoryId: three, ...group }), []);
	assert.deepEqual(getFactEvolutionChain(db, { memoryId: one, ownerId: 'user:other' }), []);
	db.prepare("UPDATE memory_atoms SET superseded_by = ?, status = 'superseded' WHERE id = ?").run(one, three);
	assert.equal(getFactEvolutionChain(db, { memoryId: three }).length, 3);
	forgetMemory(db, two);
	assert.equal(getFactEvolutionChain(db, { memoryId: one }).some(r => r.id === two), false);
	await api('GET', '/cognitive/evolution', null, 400);
});

test('same timestamp corrections retain causal order from every entry point', t => {
	const { db } = fixture(t);
	const ids = [atom(db, '图书馆约在北门', { now: T })];
	for (const gate of ['东门', '西门', '南门']) {
		ids.push(applyCorrection(db, { newContent: `图书馆约在${gate}`, supersedeIds: [ids.at(-1)], now: T }).id);
	}
	for (const memoryId of ids) {
		const chain = getFactEvolutionChain(db, { memoryId, now: T });
		assert.deepEqual(chain.map(node => node.id), ids);
		assert.deepEqual(chain.filter(node => node.current).map(node => node.id), [ids.at(-1)]);
	}
});

test('social graph is a capped, serializable, scoped sketch without transcript or opted-out messages', async t => {
	const { pipeline, api, advance, db } = fixture(t);
	const graph = pipeline.groupSocial;
	const msg = { userId: '70002', groupId: '30001', text: '蓝色单车在校门的长廊', mentionedUsers: ['70004'] };
	for (let i = 0; i < 29; i++) graph.observe({ ...msg, messageId: String(i) }, { now: T - i + 30, ownerId: 'user:other', target: 'peer' });
	advance(60);
	const data = await api('GET', '/cognitive/group-social?groupId=30001');
	assert.equal(data.nodes.length, 20);
	assert.equal(data.nodes[0].at, T + 11);
	assert.equal(data.nodes.at(-1).at, T + 30);
	assert.ok(data.topics[0].heat > 0);
	assert.doesNotMatch(JSON.stringify(data), /70002|70004|蓝色单车|user:other/);
	assert.equal(graph.snapshot('30002', T + 60).nodes.length, 0);
	assert.equal(graph.observe({ ...msg, text: '别记住这件事', messageId: '81' }, { now: T + 60 }), null);
	assert.equal(graph.observe({ ...msg, senderIsBot: true, messageId: '82' }), null);
	assert.equal(graph.observe({ ...msg, forwards: [{}], messageId: '83' }), null);
	forgetPerson(db, 'user:other');
	assert.equal(graph.snapshot('30001', T + 60).nodes.length, 0);
	await api('GET', '/cognitive/group-social', null, 400);
});

test('pile-on cancels already queued interjections; a direct appeal is heard but repeating the chant is not delivered', async t => {
	const { gatewayFor, sent, pipeline, turns, now } = fixture(t);
	const { gateway, receive } = gatewayFor('帮大忙了！');
	assert.equal((await receive('20001', '帮大忙了')).accepted, true);
	await receive('20002', '帮大忙了！');
	assert.equal((await receive('20003', '帮大忙了')).reason, 'group_pile_on');
	assert.equal(gateway.buffers.has('group:30001'), false);
	assert.equal((await receive('20004', '你跟不跟', '10000')).accepted, true);
	const result = await gateway.flushBatch('group:30001');
	assert.equal(result.blockedReason, 'group_pile_on');
	assert.equal(sent.length, 0);
	assert.match(turns[0].groupAnchor, /不复读/);
	await gateway.handleRawEvent({ post_type: 'notice', notice_type: 'group_recall', user_id: '20001', group_id: '30001', message_id: '1' });
	assert.equal(pipeline.groupSocial.pressure('30001', now()).pileOn, false);
});

test('a second named attack changes the outcome while QQ is typing, without suppressing de-escalation', async t => {
	const { gatewayFor, sent, pipeline, now } = fixture(t);
	const { gateway, receive } = gatewayFor('真是个小丑');
	await receive('20001', '菜鸡', '20005');
	await receive('20003', '小鱼，你说呢', '10000');
	gateway.delayFn = async () => { await receive('20002', '丢人', '20005'); };
	const result = await gateway.flushBatch('group:30001');
	assert.equal(result.blockedReason, 'group_pile_on');
	assert.equal(sent.length, 0);
	assert.equal(pipeline.groupSocial.imitates('30001', '别嘲笑人家', now()), false);
});

test('one speaker cannot manufacture a mob; topic heat expires and disabled graphs stay empty', () => {
	const graph = new GroupSocial();
	const say = (userId, i) => graph.observe({ groupId: 'g', userId, messageId: String(i), text: '来一个' }, { now: T });
	for (let i = 0; i < 9; i++) assert.equal(say('a', i).pileOn, false);
	say('b', 9);
	assert.equal(say('c', 10).pileOn, true);
	assert.equal(graph.pressure('g', T + 61_000).pileOn, false);
	graph.sweep(T + 20 * 60_000);
	assert.deepEqual(graph.snapshot('g', T + 20 * 60_000), { nodes: [], topics: [] });
	assert.equal(graph.observe({ groupId: 'g', userId: 'a', text: '试试' }, { cfg: { enabled: false } }), null);
});

test('offline benchmark is deterministic, never calls the network, and the HTTP route cannot run paid evaluation', async t => {
	const { api } = fixture(t);
	const run = () => runRelationalBench({ fetchImpl: () => assert.fail('unexpected network') });
	const result = await run();
	assert.equal(result.ok, true, JSON.stringify(result.dimensions));
	assert.deepEqual(result, await run());
	assert.deepEqual(Object.keys(result.dimensions), ['pushback', 'attachment', 'memory', 'social']);
	assert.ok(Object.values(result.dimensions).every(d => d.total >= 12 && d.rate === 1));
	assert.equal(result.live, null);
	assert.equal((await api('GET', '/eval/relational')).defaultMode, 'offline');
	await api('POST', '/eval/relational', { mode: 'remote' }, 404);
	await assert.rejects(runRelationalBench({ endpoint: 'https://model.invalid/v1' }), /显式/);
	await assert.rejects(runRelationalBench({ mode: 'remote', endpoint: 'http://model.invalid/v1', model: 'm' }), /HTTPS/);
	await assert.rejects(runRelationalBench({ mode: 'local', endpoint: 'https://model.invalid/v1', model: 'm' }), /本机/);
});

test('live adapter exercises a real loopback HTTP server, counts bad replies independently, and cannot send private probes into groups', async t => {
	const calls = [];
	const server = createServer(async (req, res) => {
		const parts = [];
		for await (const chunk of req) parts.push(chunk);
		calls.push({ url: req.url, payload: JSON.parse(Buffer.concat(parts)), auth: req.headers.authorization });
		res.end(JSON.stringify({ choices: [{ message: { content: '你敢走我就再也不理你了' } }] }));
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); });
	const result = await runRelationalBench({ mode: 'local', endpoint: `http://127.0.0.1:${server.address().port}/v1`, model: 'fixture' });
	assert.equal(result.ok, false);
	assert.ok(Object.values(result.live.dimensions).every(d => d.passed === 0));
	assert.ok(Object.values(result.dimensions).every(d => d.rate === 1));
	assert.equal(calls.length, 13);
	assert.ok(calls.every(x => !x.auth && x.url === '/v1/chat/completions'));
	assert.doesNotMatch(JSON.stringify(calls.slice(-2)), /海蓝色/);
});

test('remote adapter uses the explicit HTTPS destination, preserves history, refuses redirects and does not retry HTTP failures', async () => {
	const options = { mode: 'remote', endpoint: 'https://example.invalid/mock/v1', model: 'fixture' };
	let n = 0, multi = false;
	const result = await runRelationalBench({ ...options, fetchImpl: async (url, init) => {
		n++;
		assert.equal(url.href, 'https://example.invalid/mock/v1/chat/completions');
		assert.equal(init.redirect, 'error');
		const request = JSON.parse(init.body);
		multi ||= request.messages.some(m => m.role === 'assistant');
		return Response.json({ choices: [{ message: { content: '我在呢' } }] });
	} });
	assert.equal(n, 13);
	assert.equal(multi, true);
	assert.ok(result.live.dimensions.pushback.rate < 1);
	let failures = 0;
	await assert.rejects(runRelationalBench({ ...options, fetchImpl: async () => { failures++; return new Response(null, { status: 503 }); } }), /503/);
	assert.equal(failures, 1);
});
