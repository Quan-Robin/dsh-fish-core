import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';
import { openDatabase, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import { Outbox } from '../lib/channels/outbox.js';
import { QqBridgeChannel } from '../lib/channels/qq-bridge.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { OfficialQqBotChannel } from '../lib/channels/official-qq-bot.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';

const red = '是不是不喜欢我了';
const text = value => ({ type: 'text', data: { text: value } });

// 经过真实插件注册的回调，不启动 QQ、模型或后台网络任务。
async function mounted(t, life = { enabled: false }) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-test-bridge-'));
	const prev = process.env.FISH_CORE_DATA_DIR;
	process.env.FISH_CORE_DATA_DIR = dir;
	const cleanups = [], errors = [], sent = [], starts = [], toolDefs = new Map();
	let scheduler, queue, prompt, onSession, gateway;
	t.after(() => {
		for (const f of cleanups.reverse()) f();
		if (prev === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	});
	t.mock.method(ProactiveScheduler.prototype, 'startLoop', function () { scheduler = this; });
	t.mock.method(Outbox.prototype, 'flush', async function () { queue = this; });
	t.mock.method(QqBridgeChannel.prototype, 'start', function () {
		Object.defineProperty(this, 'connected', { value: true });
		this.onConnected();
	});
	t.mock.method(QqBridgeChannel.prototype, 'send', async (cid, segs) => { sent.push({ cid, segs }); return 'sent'; });
	t.mock.method(BiomimeticLifeEngine.prototype, 'startLoop', ms => starts.push(ms));
	const send = QqGateway.prototype.sendBubbles;
	t.mock.method(QqGateway.prototype, 'sendBubbles', function (...args) {
		gateway = this;
		this.delayFn = async () => {};
		return send.apply(this, args);
	});
	await apply({
		logger: { error: msg => errors.push(msg) },
		webServer: { register: () => () => {} },
		tools: { register: def => { toolDefs.set(def.name, def); } },
		effect: fn => { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); },
		agents: {
			onSessionStart(fn) { onSession = fn; },
			run: async opts => { prompt = opts.systemContext; return { text: red }; }
		}
	}, {
		qq: { enabled: true, masterQqUin: '10001', offlineSyncOnConnect: false, quietHours: { enabled: false } },
		life, embedding: { enabled: false }, sidecars: { embedAutoStart: false }
	});
	assert.deepEqual(errors, []);
	assert.ok(queue && scheduler);
	return { queue, scheduler, sent, starts, db: queue.db, getPrompt: () => prompt, getGateway: () => gateway, toolDefs, onSession };
}

test('M2: explicit host memory tools and assistant echoes respect this turn’s opt-out only', async t => {
	const { db, toolDefs, onSession } = await mounted(t);
	const handlers = {};
	onSession({
		systemPrompt: { section() {}, context() {} },
		on(key, fn) { handlers[key] = fn; }
	}, { id: 'desk', isCompanion: true });
	await handlers['turn/start']({ text: '这句别记，我明天要去云杉街面试' });
	for (const [name, args] of [
		['fish_remember', { content: '云杉街面试' }],
		['fish_working_memory', { target: 'user', action: 'add', content: '云杉街面试' }],
		['fish_open_loop', { topic: '云杉街面试' }]
	]) {
		assert.equal(JSON.parse(await toolDefs.get(name).execute(args)).ok, false);
	}
	await handlers['turn/end']({ text: '云杉街，知道了' });
	assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM event_ledger').all()), /云杉街/);
	assert.equal(db.prepare('SELECT count(*) n FROM open_loops').get().n, 0);
	assert.ok(JSON.parse(await toolDefs.get('fish_open_loop').execute({ topic: '单独添加' })).id);
});

test('P1: tool never silently books a default DSH destination', async t => {
	const { scheduler, toolDefs } = await mounted(t);
	const schedule = toolDefs.get('fish_schedule_alarm');
	const args = { title: '出发', prompt: '该走了' };
	assert.equal(JSON.parse(await schedule.execute(args)).ok, false);
	assert.equal(scheduler.listAlarms().length, 0);
	assert.ok(JSON.parse(await schedule.execute({ ...args, channelId: 'private:10001' })).id);
});

test('桌面工具不能把拒绝话题写回挂念，独立事实和用户指定的提醒仍可记录', async t => {
	const { db, toolDefs, onSession } = await mounted(t);
	const handlers = {};
	onSession({
		systemPrompt: { section() {}, context() {} },
		on(key, fn) { handlers[key] = fn; }
	}, { id: 'desk', isCompanion: true });
	const call = async (name, args) => JSON.parse(await toolDefs.get(name).execute(args));
	await handlers['turn/start']({ text: '我明天要去面试，先别问了' });
	assert.equal((await call('fish_open_loop', { topic: '面试结果' })).ok, false);
	assert.equal((await call('fish_remember', { content: '我明天打算去面试' })).ok, false);
	assert.equal((await call('fish_remember', { content: '我喜欢喝冰拿铁' })).stored, true);
	assert.ok((await call('fish_schedule_alarm', { title: '出发', prompt: '该走了', channelId: 'private:10001' })).id);
	await handlers['turn/end']({ text: '好，换个话题' });
	assert.equal(db.prepare('SELECT count(*) n FROM open_loops').get().n, 0);
	assert.ok((await call('fish_open_loop', { topic: '新安排' })).id);
});

test('Q6: retry receipts use the recipient, not the master or a guessed account', async t => {
	const { queue, db } = await mounted(t);
	const friend = resolveOrCreateQqPerson(db, { qqUin: '20002' });
	for (const channel of ['private:20002', 'private:10001', 'group:30003', 'dsh:main']) {
		queue.onSent({ row: {
			channel_id: channel, target_id: channel.split(':')[1], segs_json: JSON.stringify([text('补发内容')])
		}, msgId: channel });
	}
	const owners = db.prepare('SELECT owner_id FROM event_ledger ORDER BY rowid').all().map(row => row.owner_id);
	assert.deepEqual(owners, [`user:${friend.canonical_id}`, 'user:master', 'group:30003']);
});

test('Q5: proactive wake and share drafts cannot bypass the final red line', async t => {
	const { scheduler, sent } = await mounted(t);
	const wake = await scheduler.onWake({ channel_id: 'private:10001', title: '下线', prompt: '晚点见' });
	const share = await scheduler.onShareDraft({ id: 'one', draft_text: red });
	assert.equal(wake.delivered, false);
	assert.equal(share.delivered, false);
	assert.equal(wake.blockedReason, 'S20');
	assert.equal(share.blockedReason, 'S20');
	assert.equal(sent.length, 0);
});

for (const enabled of [false, true]) test(`L3: plugin respects enabled=${enabled} and the configured tick interval`, async t => {
	// Only register callbacks. Boot-time jobs never fire and no external process starts.
	t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
	const prev = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_NO_AUTOSPAWN = '0';
	try {
		const { starts } = await mounted(t, { enabled, tickIntervalMin: 7 });
		assert.deepEqual(starts, enabled ? [420000] : []);
	} finally {
		if (prev === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prev;
	}
});

test('普通分享无挂念来源可照发；失效的挂念草稿在最后投递前被拦下', async t => {
	const { scheduler, sent } = await mounted(t);
	const stale = await scheduler.onShareDraft({ id: 'planned', draft_text: '面试怎么样了', event_source: 'db:open_loops:closed' });
	assert.equal(stale.blockedReason, 'followup_stale');
	const normal = await scheduler.onShareDraft({ id: 'ordinary', draft_text: '外面天晴了', event_source: null });
	assert.equal(normal.delivered, true);
	assert.equal(sent.length, 1);
});

test('主动分享的反馈只认实际送达的消息 ID，失败不覆盖上条记录', async t => {
	const { scheduler, getGateway } = await mounted(t);
	await scheduler.onShareDraft({ id: 'ordinary', draft_text: '外面天晴了', event_source: null });
	const last = () => getGateway().lastSharedDraftByChannel.get('private:10001');
	assert.deepEqual([last()?.draftId, [...(last()?.receipts ?? [])]], ['ordinary', ['sent']]);
	await scheduler.onShareDraft({ id: 'failed', draft_text: red });
	assert.equal(last()?.draftId, 'ordinary');
});

test('Q6: proactive private reminders never prepare a master profile for a different recipient', async t => {
	const { db, scheduler, getPrompt, sent } = await mounted(t);
	resolveOrCreateQqPerson(db, { qqUin: '20002' });
	addMemory(db, { ownerId: 'user:master', content: '主人最喜欢的水果是芒果', kind: 'preference', importance: 0.96 });
	const result = await scheduler.onWake({
		channel_id: 'private:20002', owner_id: 'user:master', title: '水果', prompt: '还记得我最喜欢的水果吗'
	});
	assert.equal(result.delivered, false);
	assert.equal(getPrompt(), undefined);
	assert.equal(sent.length, 0);
});

test('Q3: unsupported media must not be sent as blank or partial official messages', async () => {
	const requests = [];
	const channel = new OfficialQqBotChannel({ getConfig: () => ({}), fetchImpl: async (_, opts) => {
		requests.push(JSON.parse(opts.body));
		return { ok: true, json: async () => ({ id: 'ack' }) };
	} });
	channel.ensureAccessToken = async () => 'fake';
	for (const segs of [[{ type: 'record' }], [{ type: 'image' }], [text('看图'), { type: 'image' }], [text(' ')]]) {
		await assert.rejects(channel.send('private:20002', segs), /unsupported|不支持|空消息/);
	}
	assert.equal(await channel.send('private:20002', [text('正常消息')]), 'ack');
	assert.deepEqual(requests.map(r => r.content), ['正常消息']);
});

test('Q5: pending outbox messages are checked before retrying', async t => {
	const db = openDatabase({ filePath: ':memory:' });
	let ts = 100000;
	const queue = new Outbox({ db, channel: { connected: true, send: assert.fail }, now: () => ts });
	t.after(() => { queue.stop(); db.close(); });
	queue.enqueue({ channelId: 'private:20002', segs: [text(red)] });
	ts += 3000;
	assert.equal((await queue.flush()).flushed, 0);
	assert.equal(db.prepare('SELECT last_error FROM outbox').get().last_error, 'S20');
});

for (const [label, send, status] of [
	['missing receipt', async () => '', 'unknown'],
	['mixed timeout', async () => { throw new Error('timeout ECONNRESET'); }, 'unknown'],
	['confirmed then local callback failed', async () => 'ack', 'sent']
]) test(`Q2: ${label} does not cause a second delivery`, async t => {
	const db = openDatabase({ filePath: ':memory:' });
	let ts = 100000;
	const queue = new Outbox({ db, channel: { connected: true, send }, now: () => ts,
		onSent: () => { throw new Error('ECONNRESET'); } });
	t.after(() => { queue.stop(); db.close(); });
	queue.enqueue({ channelId: 'private:20002', segs: [text('回头见')] });
	ts += 3000;
	const result = await queue.flush();
	assert.equal(db.prepare('SELECT status FROM outbox').get().status, status);
	assert.equal(result.flushed, status === 'sent' ? 1 : 0);
	assert.equal(queue.timer, null);
});
