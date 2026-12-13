import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, addOpenLoop, resolveOpenLoop } from '../lib/memory/store.js';
import { detectUserOpenLoop, markLoopBroached, pickDueOpenLoop } from '../lib/memory/open-loops.js';
import { saveSessionCheckpoint } from '../lib/memory/chunker.js';
import { DialoguePipeline, ChatDigester } from '../lib/dialogue/pipeline.js';
import { ModelRouter, UsageTracker, dateKeyOf } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { enqueueShareDraft } from '../lib/life/draftbox.js';
import { collectDayFactTriples } from '../lib/life/audit.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { recordNocturnalThought } from '../lib/persona/inner-life.js';
import { extractPrivateLeak, recordPrivateEvent } from '../lib/life/private.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';

const T = Date.parse('2026-12-12T12:00:00+08:00');
const DAY = 86400000;
const master = 'user:master';
const group = { scope: 'group', groupId: '30001', channel: 'qq_group' };
function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, T);
	let clock = T;
	const now = () => clock;
	const getConfig = () => DEFAULT_CONFIG;
	const router = new ModelRouter(getConfig, { now });
	const makePipeline = () => new DialoguePipeline({ db, router, now, getConfig, affect: new AffectEngine(db, { now }),
		usage: new UsageTracker(db, { now }), embedder: { enabled: false } });
	const pipeline = makePipeline();
	const prepare = (text, options = {}) => pipeline.prepareTurn({ ownerId: master, channel: 'qq_private', text, ...options });
	const add = (topic, options = {}) => addOpenLoop(db, { topic, dueAt: T - 1000, now: T - 3 * DAY, ...options }).id;
	const row = id => db.prepare('SELECT * FROM open_loops WHERE id = ?').get(id);
	const digest = (userText, data, options = {}) => new ChatDigester({ db, now, router, completeFn: async () => {
		return { text: JSON.stringify(await data) };
	} }).digestTurn({ userText, ...options });
	return { db, pipeline, makePipeline, prepare, now, add, row, digest, advance: ms => { clock += ms; } };
}

test('明确拒绝只关闭被点名的挂念，不计作回答；下一轮其他话题照常', async t => {
	const { db, prepare, add, row, advance } = fixture(t);
	const id = add('周五面试结果');
	const other = add('下周体检结果');
	markLoopBroached(db, id, T - 1000);
	const boundary = await prepare('面试的事先别问了');
	assert.equal(row(id).reminder_count, 0);
	assert.equal(row(id).status, 'resolved');
	assert.equal(row(other).status, 'open');
	assert.doesNotMatch(boundary.dynamicContext, /惦记=|未完结挂念/);
	assert.match(boundary.dynamicContext, /不追问/);
	advance(2 * DAY);
	const next = await prepare('刚吃完午饭');
	assert.match(next.cognitionFrame, /体检/);
	assert.doesNotMatch(next.dynamicContext, /面试/);
});

for (const text of ['别再提面试了', '我不想聊面试', '周五面试，先别问', '我明天要去面试\n先别问了']) {
	test(`关闭已存在的计划，拒绝本身不产生新计划：${text}`, async t => {
		const { db, prepare, add, row, digest } = fixture(t);
		const id = add('面试结果', { dueAt: T + 4 * DAY });
		await prepare(text, { speakerText: text.split('\n').at(-1) });
		await digest(text, { openLoops: [{ topic: '问问面试' }], facts: [{ content: '我明天打算去面试' }] });
		assert.equal(row(id).status, 'resolved');
		assert.equal(detectUserOpenLoop(text, T).matched, false);
		assert.equal(db.prepare("SELECT count(*) n FROM open_loops WHERE status='open'").get().n, 0);
	});
}

test('从未登记过的计划也不能从拒绝话语、模型提取或计划转写绕回来', async t => {
	const { db, digest } = fixture(t);
	const text = '我明天要去面试，先别问了';
	await digest(text, { facts: [{ content: '我明天打算去面试' }], openLoops: [{ topic: '面试结果' }] });
	assert.equal(detectUserOpenLoop(text, T).matched, false);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM open_loops').get().n, 0);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_atoms').get().n, 0);
});

test('“这事不想聊”只指向同一范围内近期唯一问过的事，不猜最早到期的事项', async t => {
	const { db, prepare, add, row } = fixture(t);
	const fresh = add('面试结果');
	const old = add('搬家计划');
	const groupItem = add('体检复查', group);
	markLoopBroached(db, fresh, T - 60000);
	markLoopBroached(db, old, T - 31 * 60000);
	markLoopBroached(db, groupItem, T - 1000);
	await prepare('这事我不想聊了');
	assert.deepEqual([fresh, old, groupItem].map(id => row(id).status), ['resolved', 'open', 'open']);
});

test('有歧义的指代只让本轮安静，不随意关闭话题', async t => {
	const { db, prepare, add, row } = fixture(t);
	const ids = [add('明天面试'), add('明天体检')];
	for (const id of ids) markLoopBroached(db, id, T - 60_000);
	for (const text of ['这事别再问了', '明天的事别问了', '别再问毕业论文了']) {
		const turn = await prepare(text);
		assert.doesNotMatch(turn.dynamicContext, /惦记=|未完结挂念/);
	}
	assert.deepEqual(ids.map(id => row(id).status), ['open', 'open']);
});

test('转述、否定、反问、条件和无关结题不替用户关闭挂念', async t => {
	const { db, prepare, add, row } = fixture(t);
	const id = add('周五面试结果');
	markLoopBroached(db, id, T - 1000);
	for (const text of ['他说“别再问面试了”', '朋友不想聊面试', '我不是不想聊面试', '如果面试结束了呢？',
		'你是不是不想聊面试？', '面试还没结束', '周五的体检已经结束了']) {
		await prepare(text);
		assert.equal(row(id).status, 'open', text);
	}
});

test('群内同题不同人分别建档；只听当前说话人的明确拒绝，群私聊互不影响', async t => {
	const { prepare, add, row } = fixture(t);
	const a = add('面试结果', group);
	const b = add('面试结果', { ...group, ownerId: 'user:other' });
	const c = add('面试结果', { ...group, groupId: '30002' });
	const d = add('面试结果');
	assert.equal(new Set([a, b, c, d]).size, 4);
	await prepare('甲: 面试别再问了\n乙: 今天好冷', { ...group, speakerText: '今天好冷' });
	assert.equal(row(a).status, 'open');
	await prepare('甲: 面试别再问了', { ...group, speakerText: '面试别再问了' });
	assert.deepEqual([a, b, c, d].map(id => row(id).status), ['resolved', 'open', 'open', 'open']);
});

test('明确结题保留真实回答计数；用户再次主动开口可以谈，但不恢复旧追问', async t => {
	const { db, prepare, add, row, digest, advance, now } = fixture(t);
	const id = add('面试结果');
	markLoopBroached(db, id, T - 2000);
	await prepare('面试已经结束了');
	await digest('面试已经结束了', { openLoops: [{ topic: '面试结果' }] });
	assert.equal(row(id).status, 'resolved');
	assert.equal(row(id).reminder_count, 1);
	advance(2 * DAY);
	const reopened = await prepare('我想聊聊上次面试的事');
	assert.doesNotMatch(reopened.dynamicContext, /惦记=|未完结挂念|对方已明确/);
	assert.equal(pickDueOpenLoop(db, { now: now() }), null);
	const newId = add('面试结果', { dueAt: now() + DAY, now: now() });
	assert.notEqual(newId, id);
	assert.equal(row(newId).status, 'open');
});

test('拒绝不写入续接断点，旧断点换会话后也不再引导追问', async t => {
	const { db, prepare, add, pipeline, makePipeline, advance } = fixture(t);
	add('面试结果');
	saveSessionCheckpoint(db, { channelId: 'qq_private', sessionId: 'old', ownerId: master, unresolvedCue: '明天去面试', now: T - 3600000 });
	const turn = await prepare('不要再问面试了', { sessionId: 'current' });
	assert.doesNotMatch(turn.dynamicContext, /上次话题续接/);
	pipeline.finishTurn({ turnId: turn.turnId, replyText: '好，我们换个话题' });
	advance(DAY);
	const later = await makePipeline().prepareTurn({ channel: 'qq_private', sessionId: 'new', text: '下午好呀' });
	assert.doesNotMatch(later.dynamicContext, /面试|上次话题续接/);
});

test('另一条召回路径不能把未到期、仍在冷却或别人的挂念塞回对话', async t => {
	const { db, prepare, add } = fixture(t);
	addMemory(db, { content: '我喜欢香草味的曲奇饼干', now: T - 5000 });
	const id = add('面试结果');
	markLoopBroached(db, id, T - 1000);
	add('出差日程', { dueAt: 0, now: T - 1000 });
	const turn = await prepare('曲奇饼干');
	assert.doesNotMatch(turn.dynamicContext, /面试结果|出差日程|未完结挂念/);
	assert.deepEqual(turn.recalled.openLoops, []);
	addMemory(db, { content: '最近大家都在聊曲奇饼干', ...group, now: T - 5000 });
	add('隔壁同学牙齿复查', { ...group, ownerId: 'user:other' });
	assert.doesNotMatch((await prepare('曲奇饼干', group)).dynamicContext, /牙齿复查/);
});

test('没有回答不是邀请，隔天不继续追着问；显式提醒也不顺带插入其他挂念', async t => {
	const { db, prepare, add, now, advance } = fixture(t);
	const id = add('明天面试');
	markLoopBroached(db, id, T);
	advance(2 * DAY);
	assert.equal(pickDueOpenLoop(db, { now: now() }), null);
	addMemory(db, { content: '我的咖啡机放在窗边' });
	add('体检复查');
	const wake = await prepare('提醒我喝咖啡', { isUserTurn: false });
	assert.doesNotMatch(wake.dynamicContext, /未完结挂念|惦记=/);
});

test('同一轮模型计划、误归为事实的计划和规则命中，只能触发一次提问', async t => {
	const { db, digest, now, advance } = fixture(t);
	await digest('我明天打算去面试', {
		facts: [{ content: '我明天打算去面试' }],
		openLoops: [{ topic: '面试结果' }]
	});
	const rows = db.prepare("SELECT * FROM open_loops WHERE status='open'").all();
	assert.equal(rows.length, 1);
	assert.ok(rows[0].due_at > T);
	advance(2 * DAY);
	markLoopBroached(db, pickDueOpenLoop(db, { now: now() }).loop.id, now());
	advance(2 * DAY);
	assert.equal(pickDueOpenLoop(db, { now: now() }), null);
});

test('未到期的挂念不借走神联想或旧断点提前开口', async t => {
	const { db, prepare, add } = fixture(t);
	add('面试结果', { dueAt: T + DAY });
	saveSessionCheckpoint(db, { channelId: 'qq_private', ownerId: master, unresolvedCue: '明天的面试', now: T - 3600000 });
	recordNocturnalThought(db, { kind: 'dmn_wander', content: '想起了面试结果，改天问一句', now: T - 1000 });
	assert.doesNotMatch((await prepare('下午好呀')).dynamicContext, /面试/);
});

test('旧模型提取晚于明确拒绝返回，不得重新生成同题挂念', async t => {
	const { db, prepare, add, digest, advance } = fixture(t);
	add('面试结果');
	const pending = Promise.withResolvers();
	const older = digest('我明天打算去面试', pending.promise);
	advance(1000);
	await prepare('先别问面试了');
	pending.resolve({ facts: [{ content: '我明天打算去面试' }], openLoops: [{ topic: '面试结果' }, { topic: '牙齿复查' }] });
	await older;
	assert.deepEqual(db.prepare("SELECT topic FROM open_loops WHERE status='open'").all().map(r => r.topic), ['牙齿复查']);
});

test('尚无挂念时的异步提取也尊重新拒绝；不牵连另一人，也不永久屏蔽新计划', async t => {
	const { db, prepare, digest, advance } = fixture(t);
	const pending = Promise.withResolvers();
	const older = digest('我明天打算去面试', pending.promise);
	const other = digest('我明天打算去面试', pending.promise, { ownerId: 'user:other' });
	await prepare('先别问面试了');
	pending.resolve({ openLoops: [{ topic: '面试结果' }] });
	await Promise.all([older, other]);
	const count = owner => db.prepare("SELECT COUNT(*) n FROM open_loops WHERE owner_id=? AND status='open'").get(owner).n;
	assert.equal(count(master), 0);
	assert.ok(count('user:other') > 0);
	advance(DAY);
	await digest('我下周又要去面试', { openLoops: [{ topic: '下一次面试' }] });
	assert.ok(count(master) > 0);
});

test('旧的走神联想和日记片段不把已关闭话题送回提示词', async t => {
	const { db, pipeline, prepare, add, now, advance } = fixture(t);
	pipeline.lifeEngine = new BiomimeticLifeEngine({ db, now, getConfig: () => DEFAULT_CONFIG });
	add('周五面试');
	recordNocturnalThought(db, { kind: 'dmn_wander', content: '想起「面试结果」，改天找个时机问一句', now: T - 1 });
	recordPrivateEvent(db, { content: '窗台上有一只麻雀', now: T - 2 });
	recordPrivateEvent(db, { content: '睡前还在心里惦记着「周五面试」', kind: 'private_diary', now: T - 1 });
	await prepare('别再提面试了');
	advance(60_000);
	const later = await prepare('聊点什么呀');
	assert.doesNotMatch(later.dynamicContext, /面试/);
	assert.match(later.dynamicContext, /麻雀/);
	const { fragments } = extractPrivateLeak(db, { dayKey: dateKeyOf(T), limit: 1 });
	assert.deepEqual(Object.keys(fragments[0]).sort(), ['fragment_hint', 'id', 'mood_tint']);
	assert.equal(db.prepare('SELECT used_count FROM private_thoughts').get().used_count, 0);
});

test('只说日期、转述拒绝或疑问，不算是对挂念的回答', async t => {
	const { db, prepare, add, row } = fixture(t);
	const id = add('周五面试结果');
	markLoopBroached(db, id, T - 1000);
	for (const text of ['周五出去玩', '他说“别再问面试了”', '你是不是不想聊面试？']) {
		await prepare(text);
		assert.equal(row(id).reminder_count, 0, text);
	}
});

test('特别提到、转述、尚未结束均不能结题；礼貌的明确拒绝可以', async t => {
	const { prepare, add, row } = fixture(t);
	const id = add('面试结果');
	for (const text of ['我特别提到了面试', '小明说别再问面试了', '面试快结束了', '面试差点就取消了']) {
		await prepare(text);
		assert.equal(row(id).status, 'open', text);
	}
	await prepare('能不能先别问面试了？');
	assert.equal(row(id).status, 'resolved');
});

test('主动重聊只恢复对话；过往计划被模型误抽取也不会重开挂念', async t => {
	const { db, prepare, add, digest, advance } = fixture(t);
	add('周五面试');
	await prepare('面试先别问了');
	advance(DAY);
	await digest('我想聊聊上次面试的事', {
		openLoops: [{ topic: '上次面试结果' }, { topic: '牙齿复查' }],
		facts: [{ content: '我明天打算去面试' }, { content: '我最喜欢草莓蛋糕' }]
	});
	assert.deepEqual(db.prepare("SELECT topic FROM open_loops WHERE status='open'").all().map(r => r.topic), ['牙齿复查']);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_atoms').get().n, 1);
	await digest('我下周又要去面试', { openLoops: [{ topic: '下次面试' }] });
	assert.ok(db.prepare("SELECT 1 FROM open_loops WHERE status='open' AND topic LIKE '%面试%'").get());
});

test('明确完成后保留事实，但不能由误分类的计划复活；本轮其他安排照常', async t => {
	const { db, prepare, add, digest } = fixture(t);
	add('面试结果');
	const text = '面试已经结束了，我下周要去体检';
	await prepare(text);
	await digest(text, { openLoops: [{ topic: '面试结果' }, { topic: '体检' }],
		facts: [{ content: '我明天打算去面试' }, { content: '面试已经结束了', kind: 'event' }] });
	assert.deepEqual(db.prepare("SELECT topic FROM open_loops WHERE status='open'").all().map(r => r.topic), ['体检']);
	assert.equal(db.prepare('SELECT content FROM memory_atoms').get().content, '面试已经结束了');
});

test('主动分享要有实际提及才算问过；未回答不再通过另一条草稿重复发', async t => {
	const { db, add, row, now, advance } = fixture(t);
	const id = add('面试结果');
	const sourceEventId = 'lev_due';
	db.prepare("INSERT INTO life_events (id, day_key, kind, title, source, created_at) VALUES (?, ?, 'social', ?, ?, ?)").run(
		sourceEventId, dateKeyOf(T), '惦记面试', `db:open_loops:${id}`, T);
	const sent = [];
	const scheduler = new ProactiveScheduler({ db, now, random: () => 0,
		getConfig: () => ({ proactive: { enabled: true, dailyCap: 4 }, life: { shareDraftsEnabled: true } }),
		onShareDraft: async d => { sent.push(d.draft_text); return { delivered: true, sentTexts: [d.draft_text] }; }
	});
	for (const draftText of ['外面天晴了', '面试怎么样呀', '之前的面试出结果了吗']) {
		enqueueShareDraft(db, { topic: `loop:${id.slice(0, 12)}`, sourceEventId, draftText, now: now() });
		await scheduler.tick();
		if (sent.length === 1) assert.equal(row(id).broached_count, 0);
		advance(2 * DAY);
	}
	assert.deepEqual(sent, ['外面天晴了', '面试怎么样呀']);
	assert.equal(row(id).broached_count, 1);
});

test('挂念关闭后，已有生活草稿和当日生活提示都不再带出；独立草稿和用户闹钟不受影响', async t => {
	const { db, add, now } = fixture(t);
	const id = add('周五面试');
	const eventId = 'lev_interview';
	const title = '顺嘴琢磨起「周五面试」';
	db.prepare("INSERT INTO life_events (id, day_key, kind, title, source, created_at) VALUES (?, ?, 'social', ?, ?, ?)").run(
		eventId, dateKeyOf(T), title, `db:open_loops:${id}`, T);
	enqueueShareDraft(db, { draftText: '今天的云好像小猫', now: T - 1 });
	enqueueShareDraft(db, { topic: `loop:${id.slice(0, 12)}`, sourceEventId: eventId, draftText: title, now: T });
	resolveOpenLoop(db, id, T);
	const calls = [];
	const scheduler = new ProactiveScheduler({ db, now, random: () => 0,
		getConfig: () => ({ proactive: { enabled: true, dailyCap: 4 }, life: { shareDraftsEnabled: true } }),
		onWake: async a => { calls.push(a.title); return { delivered: true }; },
		onShareDraft: async d => { calls.push(d.draft_text); return { delivered: true }; }
	});
	scheduler.scheduleAlarm({ title: '面试日历提醒', nextAt: T, jitterMs: 0 });
	await scheduler.tick();
	assert.deepEqual(calls, ['面试日历提醒', '今天的云好像小猫']);
	assert.doesNotMatch(JSON.stringify(collectDayFactTriples(db, { dayKey: dateKeyOf(T) })), /面试/);
});
