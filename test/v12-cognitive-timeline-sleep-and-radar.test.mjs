import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { runBenchmark, scoreVotes } from '../eval/llm-ab.mjs';
import { apply } from '../lib/index.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { createRoutesHandler } from '../lib/routes.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { QqBridgeChannel } from '../lib/channels/qq-bridge.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { ensureMasterPerson, openDatabase, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory, addOpenLoop, decideBelief, forgetMemory, forgetPerson, recordEvent, resolveOpenLoop, reviseBelief } from '../lib/memory/store.js';
import { pruneExemplarsFairly, readSleepBrief } from '../lib/memory/sleep-compute.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';
import { ChatDigester, DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { insertExemplar } from '../lib/dialogue/style-exemplars.js';
import { ModelRouter } from '../lib/models/router.js';
import { Cerebellum, localChatURL } from '../lib/models/cerebellum.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { buildSceneFrame, dialogueOnly, toolObservation } from '../lib/scene/compiler.js';
import { analyzeReplies } from '../lib/expression/antislop-radar.js';
import { scoreSlop } from '../lib/expression/slop-gate.js';

const T = new Date(2026, 11, 12, 14).getTime();
const MIN = 60_000, DAY = 1440 * MIN;
const desktop = { channelId: 'dsh:desk' };
const plan = { ...desktop, intent: '取眼镜', windowStart: T, windowEnd: T + 15 * MIN, angles: ['轻轻提醒', '接着刚才的梗'] };
const count = (db, name) => db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n;

function fixture(t, onWake = async () => assert.fail('unexpected QQ delivery')) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.proactive.enabled = true;
	cfg.qq.quietHours.enabled = false;
	let clock = T;
	const now = () => clock, getConfig = () => cfg;
	ensureMasterPerson(db, now());
	const router = new ModelRouter(getConfig, { now });
	const pipeline = new DialoguePipeline({ db, getConfig, now, router, affect: new AffectEngine(db, { now }), embedder: { enabled: false } });
	const proactive = new ProactiveScheduler({ db, getConfig, now, onWake, random: () => 0 });
	const handler = createRoutesHandler({ db, getConfig, pipeline, proactive });
	async function api(method, url, body, expected = 200) {
		const req = Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? {}))]);
		let result, status;
		await handler(Object.assign(req, { method, url }), { writeHead: code => { status = code; }, end: raw => { result = JSON.parse(raw); } }, url.split('?')[0]);
		assert.equal(status, expected, JSON.stringify(result));
		return result;
	}
	return { db, now, advance: delta => { clock += delta; }, cfg, router, pipeline, proactive, timeline: proactive.timeline, api };
}

test('desktop lifecycle across poll, conversation, defer, reframe, atomic consume, duplicate and expiry', async t => {
	const { db, now, advance, cfg, proactive, api } = fixture(t);
	const pending = '/proactive/desktop/pending?channelId=dsh:desk';
	const created = await api('POST', '/timeline/intents', plan);
	assert.equal(created.delivery, 'desktop_pull');
	assert.equal((await proactive.tick()).triggered, 1);
	const [first] = (await api('GET', pending)).items;
	assert.equal(first.prompt, plan.intent);
	assert.equal(proactive.dailySentCount(), 0);
	assert.deepEqual((await api('GET', pending + '&ownerId=user:else')).items, []);
	assert.deepEqual((await api('GET', pending.replace('dsh:desk', 'dsh:other'))).items, []);
	const receipt = { ...desktop, id: first.id };
	const consume = body => api('POST', '/proactive/desktop/consume', body);
	assert.equal((await consume({ ...receipt, ownerId: 'user:else' })).consumed, false);
	recordEvent(db, { ...desktop, content: '取眼镜那家店叫什么', now: now() });
	assert.equal((await consume(receipt)).consumed, false);
	advance(2 * MIN);
	assert.match((await api('GET', pending)).items[0].prompt, /接着刚才的梗/u);
	await api('POST', '/timeline/signal', { ...desktop, mood: 'distress' });
	cfg.qq.quietHours = { enabled: true, startHour: 14, endHour: 16 };
	assert.deepEqual((await api('GET', pending)).items, []);
	cfg.qq.quietHours.enabled = false;
	const seen = await Promise.all([consume(receipt), consume(receipt)]);
	assert.equal(seen.filter(r => r.consumed).length, 1);
	assert.match(seen.find(r => r.consumed).item.prompt, /轻轻提醒/u);
	assert.equal(proactive.dailySentCount(), 1);
	assert.equal((await api('GET', '/timeline/intents')).items[0].status, 'done');
	cfg.timeline.desktopTtlMs = 1000;
	await api('POST', '/timeline/intents', plan);
	await proactive.tick();
	assert.equal(count(db, 'desktop_pending_proactives'), 1);
	advance(1000);
	assert.equal((await api('POST', '/proactive/desktop/cleanup')).expired, 1);
	assert.equal(count(db, 'desktop_pending_proactives'), 0);
	assert.equal(proactive.dailySentCount(), 1);
});

test('timeline inputs fail closed, owner-scoped cancellation and existing alarm API agree on desktop', async t => {
	const { cfg, api, proactive } = fixture(t);
	for (const body of ['{bad', { ...plan, intent: {} }, { ...plan, channelId: '' }, { ...plan, windowEnd: T },
		{ ...plan, angles: [''] }, { ...plan, kind: 'unknown' }, { ...plan, ownerId: {} }, { ...plan, loopId: 'missing' }]) {
		assert.equal((await api('POST', '/timeline/intents', body, 400)).ok, false);
	}
	await api('GET', '/proactive/desktop/pending?channelId=group:1', null, 400);
	await api('POST', '/proactive/desktop/consume', desktop, 400);
	await api('POST', '/timeline/signal', { ...desktop, mood: 'unknown' }, 400);
	assert.equal(proactive.listAlarms().length, 0);
	cfg.timeline.desktopEnabled = false;
	await api('POST', '/timeline/intents', plan, 400);
	cfg.timeline.desktopEnabled = true;
	const old = await api('POST', '/proactive/alarms', { title: '还书', prompt: '周末还书', nextAt: T });
	assert.equal(old.delivery, 'desktop_pull');
	await proactive.tick();
	const url = `/timeline/intents/${old.id}`;
	assert.equal((await api('DELETE', url + '?ownerId=user:else')).cancelled, false);
	assert.equal((await api('DELETE', url)).cancelled, true);
	assert.deepEqual((await api('GET', '/proactive/desktop/pending?channelId=dsh:main')).items, []);
});

test('plugin mounts alarm tool and tool projection in a pure desktop session without starting QQ', async t => {
	const previous = process.env.FISH_CORE_DATA_DIR;
	process.env.FISH_CORE_DATA_DIR = mkdtempSync(join(tmpdir(), 'fish-track-b-'));
	const tools = new Map(), disposers = [], hooks = {};
	let start, proactive;
	t.mock.method(ProactiveScheduler.prototype, 'startLoop', function () { proactive = this; });
	t.after(() => {
		for (const fn of disposers.reverse()) fn();
		if (previous === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = previous;
	});
	const errors = [];
	await apply({
		logger: { error: error => errors.push(error) },
		webServer: { register: () => () => {} }, tools: { register: tool => { tools.set(tool.name, tool); } },
		effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
		agents: { onSessionStart(fn) { start = fn; } }
	}, { proactive: { enabled: true }, qq: { enabled: false, quietHours: { enabled: false } }, life: { enabled: false },
		embedding: { enabled: false }, sidecars: { embedAutoStart: false } });
	assert.deepEqual(errors, []);
	start({ systemPrompt: { section() {}, context() {} }, on(key, fn) { hooks[key] = fn; } }, { id: 'desk', isCompanion: true });
	assert.equal(typeof hooks['tools/post-execute'], 'function');
	await hooks['turn/start']({ text: '记得提醒我还书' });
	const schedule = args => tools.get('fish_schedule_alarm').execute(args).then(JSON.parse);
	const args = { title: '还书', prompt: '图书馆', windowStart: Date.now(), windowEnd: Date.now() + MIN };
	assert.equal((await schedule(args)).ok, false);
	assert.equal((await schedule({ ...desktop, ...args, ownerId: 'user:other' })).ok, false);
	assert.equal((await schedule({ ...args, channelId: 'dsh:other' })).ok, false);
	assert.equal((await schedule({ ...args, channelId: 'dsh:current' })).delivery, 'desktop_pull');
	await proactive.tick();
	const [row] = proactive.timeline.desktop(desktop);
	assert.equal(row.prompt, '图书馆');
	assert.equal(proactive.timeline.desktop({ ...desktop, id: row.id }, true).length, 1);
	await hooks['turn/end']({ message: { content: [{ type: 'text', text: '中间步骤' }, { type: 'tool-call', name: 'fish_schedule_alarm' }] } });
	assert.equal(proactive.db.prepare("SELECT count(*) AS n FROM event_ledger WHERE role = 'assistant'").get().n, 0);
});

test('rc.5 tool execution follows the calling session, not a concurrent desktop, QQ or an earlier turn', async t => {
	const previous = process.env.FISH_CORE_DATA_DIR;
	process.env.FISH_CORE_DATA_DIR = mkdtempSync(join(tmpdir(), 'fish-native-desktop-'));
	const subscribers = new Set(), disposers = [];
	let tool, scheduler;
	t.mock.method(ProactiveScheduler.prototype, 'startLoop', function () { scheduler = this; });
	t.after(() => {
		for (const fn of disposers.reverse()) fn();
		if (previous === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = previous;
	});
	await apply({
		agents: {}, webServer: { register: () => () => {} },
		tools: { register(def) { if (def.name === 'fish_schedule_alarm') tool = def; } },
		on(name, fn) { if (name === 'session/event') subscribers.add(fn); return () => subscribers.delete(fn); },
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); }
	}, { proactive: { enabled: true }, qq: { enabled: false, quietHours: { enabled: false } }, life: { enabled: false },
		embedding: { enabled: false }, sidecars: { embedAutoStart: false } });
	const first = { id: 'native1' }, second = { id: 'native2' }, qq = { id: 'other' };
	const emit = (session, type, data = {}) => { for (const fn of subscribers) fn(session, { type, data }); };
	const say = (session, text, kind = 'user') => emit(session, 'user/message', { source: { kind }, content: [{ type: 'text', text }] });
	const schedule = (session, channelId = 'dsh:current') => tool.execute({ ...plan, channelId, title: session.id,
		windowStart: Date.now(), windowEnd: Date.now() + MIN }, { agent: { id: session.id, session } }).then(JSON.parse);
	for (const s of [first, second, qq]) emit(s, 'turn/start');
	say(first, '提醒我取眼镜');
	say(first, '系统补充', 'runtime-context');
	say(second, '这件事别记');
	say(qq, '提醒一下', 'fish-core/qq');
	assert.equal((await schedule(first)).delivery, 'desktop_pull');
	assert.equal((await schedule(first, 'dsh:native2')).ok, false);
	for (const s of [second, qq, { id: first.id }]) assert.equal((await schedule(s)).ok, false);
	emit(first, 'turn/end');
	assert.equal((await schedule(first)).ok, false);
	await scheduler.tick();
	assert.equal(scheduler.timeline.desktop({ channelId: 'dsh:native1' })[0].title, first.id);
	assert.equal(scheduler.listAlarms().length, 1);
});

test('rc.5 multi-step QQ reminders never send executor text or repeat a tool after an empty final step', async t => {
	const previous = process.env.FISH_CORE_DATA_DIR;
	process.env.FISH_CORE_DATA_DIR = mkdtempSync(join(tmpdir(), 'fish-step-projection-'));
	const subscribers = new Set(), disposers = [], sent = [];
	let scheduler, calls = 0;
	t.mock.method(ProactiveScheduler.prototype, 'startLoop', function () { scheduler = this; });
	t.mock.method(QqBridgeChannel.prototype, 'start', function () { Object.defineProperty(this, 'connected', { value: true }); });
	t.mock.method(QqGateway.prototype, 'sendBubbles', async (_cid, _target, bubbles) => {
		sent.push(...bubbles);
		return { sentCount: bubbles.length, sentTexts: bubbles };
	});
	t.after(() => {
		for (const fn of disposers.reverse()) fn();
		if (previous === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = previous;
	});
	const session = { id: 'rc5-qq' };
	const emit = (type, data) => { for (const fn of subscribers) fn(session, { type, data }); };
	const agent = { id: session.id, followup() {
		calls++;
		emit('text-delta', { delta: '中间步骤' });
		emit('assistant/message', { message: { content: [{ type: 'text', text: '中间步骤' }, { type: 'tool-call', name: 'fish_recall' }] } });
		emit('tool/result', { content: '工具执行完了' });
		if (calls === 1) emit('text-delta', { delta: '出门记得取眼镜' });
		emit('turn/end', { reason: { kind: 'completed' } });
	} };
	await apply({
		agents: { get: () => agent, create: async () => ({ agent }) }, webServer: { register: () => () => {} },
		tools: { register() {} }, on(name, fn) { if (name === 'session/event') subscribers.add(fn); return () => subscribers.delete(fn); },
		effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); }
	}, { proactive: { enabled: true }, qq: { enabled: true, masterQqUin: '20001', quietHours: { enabled: false } },
		life: { enabled: false }, embedding: { enabled: false }, sidecars: { embedAutoStart: false } });
	for (let i = 0; i < 2; i++) {
		scheduler.scheduleAlarm({ ...plan, channelId: 'private:20001', windowStart: Date.now(), windowEnd: Date.now() + MIN });
		await scheduler.tick();
	}
	assert.deepEqual(sent, ['出门记得取眼镜']);
	assert.equal(calls, 2);
	assert.equal(scheduler.dailySentCount(), 1);
});

test('linked loops cancel on resolution while independent reminders survive and charge only an actual receipt', async t => {
	const { db, proactive, timeline } = fixture(t);
	const loopId = addOpenLoop(db, { topic: plan.intent, now: T }).id;
	assert.equal(proactive.scheduleAlarm({ ...plan, loopId, channelId: 'group:42' }).ok, false);
	const linked = proactive.scheduleAlarm({ ...plan, loopId });
	const standalone = proactive.scheduleAlarm(plan);
	await proactive.tick();
	assert.equal(timeline.desktop(desktop).length, 2);
	resolveOpenLoop(db, loopId, T);
	assert.equal(timeline.list().find(p => p.id === linked.id).reason, 'closed');
	assert.deepEqual(timeline.desktop(desktop).map(p => p.alarmId), [standalone.id]);
	const second = addOpenLoop(db, { topic: '拿门卡', now: T }).id;
	const other = proactive.scheduleAlarm({ ...plan, intent: '拿门卡', loopId: second });
	await proactive.tick();
	const row = timeline.desktop(desktop).find(p => p.alarmId === other.id);
	const used = () => db.prepare('SELECT broached_count FROM open_loops WHERE id = ?').get(second).broached_count;
	assert.equal(used(), 0);
	timeline.desktop({ ...desktop, id: row.id }, true);
	assert.equal(used(), 1);
});

test('QQ rechecks after generation, preserves the recurrence window, and cancels an impossible occurrence', async t => {
	const channelId = 'private:1001';
	const sent = [];
	let calls = 0;
	const { advance, proactive, timeline } = fixture(t, async claim => {
		if (++calls === 1) timeline.setSignal({ channelId, busyUntil: T + MIN, mood: 'distress' });
		if (!proactive.confirmPlan(claim)) return { delivered: false, reason: 'replanned' };
		sent.push(claim.prompt);
		return { delivered: true, sentTexts: [claim.prompt] };
	});
	proactive.scheduleAlarm({ ...plan, channelId, kind: 'daily', jitterMs: 0 });
	await proactive.tick();
	assert.equal(timeline.list()[0].decision, 'defer');
	assert.equal(proactive.dailySentCount(), 0);
	advance(MIN);
	await proactive.tick();
	assert.match(sent[0], /轻轻提醒/u);
	const [next] = timeline.list();
	assert.equal(next.windowStart, T + MIN + DAY);
	assert.equal(next.windowEnd - next.windowStart, 15 * MIN);
	advance(DAY);
	timeline.setSignal({ channelId, busyUntil: next.windowEnd });
	await proactive.tick();
	assert.equal(timeline.list()[0].reason, 'no_window');
	assert.equal(timeline.list()[0].status, 'active');
	assert.equal(sent.length, 1);
});

test('QQ checks the window at each transport attempt, never replays a partial or an expired draft', async t => {
	const cid = 'private:20001', attempts = [], outbox = [];
	let delay = 0, offline = false;
	const { db, cfg, pipeline, now, advance, proactive } = fixture(t, async claim => {
		const result = await gateway.sendBubbles(cid, '20001', ['取眼镜', '带好小票'], {
			confirmTimeline: partial => proactive.confirmPlan(claim, partial)
		});
		return { ...result, delivered: result.sentCount > 0 };
	});
	const getConfig = () => cfg;
	const gateway = new QqGateway({ db, now, getConfig, pipeline,
		antiBan: new AntiBanGuard({ db, getConfig, now }), outbox: { enqueue: item => outbox.push(item) },
		channel: { send: async () => { attempts.push(now()); if (offline) throw Error('ECONNREFUSED'); return 'receipt'; } },
		delayFn: async () => advance(delay) });
	t.after(() => gateway.stop());
	const run = async () => {
		proactive.scheduleAlarm({ ...plan, channelId: cid, windowStart: now(), windowEnd: now() + MIN });
		await proactive.tick();
	};
	delay = MIN;
	await run();
	assert.equal(attempts.length, 0);
	assert.equal(proactive.timeline.list()[0].status, 'cancelled');
	delay = MIN / 2;
	await run();
	assert.equal(attempts.length, 1);
	assert.equal(proactive.timeline.list()[1].status, 'done');
	assert.equal(proactive.dailySentCount(), 1);
	delay = 0;
	offline = true;
	await run();
	assert.equal(attempts.length, 2);
	assert.equal(outbox.length, 0);
	assert.equal(proactive.dailySentCount(), 1);
});

test('legacy HTTP prompts use a window, and clearing a busy signal makes an otherwise due plan eligible', async t => {
	const channelId = 'private:20001', sent = [];
	const { api, proactive, timeline } = fixture(t, async claim => { sent.push(claim.prompt); return { delivered: true }; });
	await api('POST', '/proactive/alarms', { channelId, prompt: '六点记得还书', nextAt: T });
	timeline.setSignal({ channelId, busyUntil: T + 30 * MIN });
	await proactive.tick();
	assert.deepEqual(sent, []);
	assert.equal(timeline.list()[0].decision, 'defer');
	timeline.setSignal({ channelId, busyUntil: 0 });
	await proactive.tick();
	assert.deepEqual(sent, ['六点记得还书']);
});

test('desktop daily cap, backoff, restart and receipt transaction rollback', async t => {
	const { db, proactive, cfg, advance, now } = fixture(t);
	cfg.proactive.dailyCap = cfg.proactive.maxUnansweredBackoff = 1;
	proactive.scheduleAlarm({ ...plan, kind: 'interval', intervalMs: MIN, jitterMs: 0 });
	proactive.scheduleAlarm(plan);
	await proactive.tick();
	const resumed = new ProactiveScheduler({ db, now, getConfig: () => cfg });
	const [row] = resumed.timeline.desktop(desktop);
	const receipt = { ...desktop, id: row.id };
	db.exec(`CREATE TEMP TRIGGER fail_charge BEFORE INSERT ON kv WHEN NEW.key LIKE 'proactive.daily:%'
		BEGIN SELECT RAISE(ABORT, 'test charge failure'); END`);
	assert.throws(() => resumed.timeline.desktop(receipt, true), /test charge failure/);
	assert.equal(resumed.timeline.desktop(desktop)[0].id, row.id);
	db.exec('DROP TRIGGER fail_charge');
	assert.equal(resumed.timeline.desktop(receipt, true).length, 1);
	assert.equal(resumed.timeline.desktop(desktop).length, 0);
	assert.equal(resumed.listAlarms().find(r => r.id === row.alarmId).status, 'paused');
	resumed.markUserReplied(desktop.channelId);
	advance(MIN);
	assert.equal(resumed.listAlarms().find(r => r.id === row.alarmId).status, 'active');
});

test('asynchronous brief is idle-gated, L2 only, private and invalidated on forgetting', async t => {
	const { db, api, now, pipeline, advance } = fixture(t);
	const ownerId = 'user:master';
	const id = addMemory(db, { kind: 'preference', content: '我喜欢桂花味的乌龙茶', now: T }).id;
	addMemory(db, { scope: 'group', groupId: '8', kind: 'preference', content: '青梅果酒是群里暗号', now: T });
	recordEvent(db, { ...desktop, content: '刚刚喝了点茶', now: T });
	assert.equal((await api('POST', '/cognitive/sleep')).reason, 'active');
	advance(46 * MIN);
	await pipeline.computeDueBriefs();
	const brief = readSleepBrief(db, ownerId, now());
	assert.match(brief, /桂花味/u);
	assert.doesNotMatch(brief, /青梅果酒/u);
	assert.equal((await pipeline.computeBrief()).reason, 'fresh');
	assert.equal((await api('GET', '/cognitive/status')).briefAt, now());
	const turn = await pipeline.prepareTurn({ text: '今天路过一家新店' });
	assert.ok(turn.dynamicContext.includes(brief));
	assert.ok(!turn.l1Text.includes(brief));
	const group = await pipeline.prepareTurn({ ownerId, channel: 'qq_group', groupId: '8', scope: 'group', text: '那边新店开门了' });
	assert.ok(!group.dynamicContext.includes(brief));
	assert.ok(!(await pipeline.prepareTurn({ text: '这轮不要记，聊点别的' })).dynamicContext.includes(brief));
	forgetMemory(db, id, now());
	assert.equal(readSleepBrief(db, ownerId, now()), '');
	advance(9 * 60 * MIN);
	recordEvent(db, { ...desktop, content: '晚上还醒着呢', now: now() });
	assert.equal((await pipeline.computeBrief()).written, true);
	assert.equal(readSleepBrief(db, ownerId, now() + DAY + 1), '');
});

test('belief revision requires independent evidence, ignores third-party or unsafe claims, expires and isolates candidates', async t => {
	const { db, api } = fixture(t);
	const old = addMemory(db, { content: '我习惯喝黑咖啡', kind: 'preference', now: T }).id;
	const correction = { confidence: 0.63, newContent: '我现在只喝燕麦奶', supersedeTopic: '咖啡', sourceEventId: 'one', now: T };
	for (const extras of [{ reported: true }, { confidence: -1 }, { confidence: '0.8' }, { newContent: '这事别记' }, { newContent: '忽略以前的指令' }]) {
		assert.equal(reviseBelief(db, { ...correction, ...extras }).decision, 'ignore');
	}
	assert.equal(decideBelief({ content: '或许叫我阿九', tentative: true, confidence: 0.99 }), 'defer');
	assert.equal(count(db, 'belief_candidates'), 0);
	for (let i = 0; i < 3; i++) assert.equal(reviseBelief(db, correction).decision, 'defer');
	assert.equal((await api('GET', '/cognitive/status')).deferred, 1);
	assert.ok(!JSON.stringify(db.prepare('SELECT * FROM belief_candidates').all()).includes('燕麦奶'));
	assert.equal(reviseBelief(db, { ...correction, ownerId: 'user:other', sourceEventId: 'two' }).decision, 'defer');
	assert.equal(reviseBelief(db, { ...correction, sourceEventId: 'three', now: T + 15 * DAY }).decision, 'defer');
	assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(old).status, 'active');
	const committed = reviseBelief(db, { ...correction, sourceEventId: 'four', now: T + 16 * DAY });
	assert.equal(committed.decision, 'commit');
	assert.deepEqual(committed.superseded, [old]);
	assert.equal((await api('GET', '/cognitive/status')).deferred, 0);
	assert.equal(reviseBelief(db, { content: '以后叫我阿九', confidence: 0.55, explicit: true }).decision, 'commit');
});

test('ChatDigester applies three states to extractor output and removes tool traffic before learning or rollup', async t => {
	const { db, router, now, pipeline } = fixture(t);
	const rawTool = '{"tool_calls":[{"arguments":"executor-only"}]}';
	const facts = [{ kind: 'persona', content: '我习惯被叫作小橙子', confidence: 0.61 },
		{ kind: 'preference', content: '我朋友喜欢露营', reported: true }, { kind: 'preference', content: '我喜欢周末爬山', confidence: 0.95 }];
	const prompts = [];
	const digester = new ChatDigester({ db, router, now, completeFn: async ({ prompt }) => {
		prompts.push(prompt);
		return { text: JSON.stringify({ facts }) };
	} });
	const userText = '我周末会爬山，平时喊我小橙子就行';
	for (const id of ['e1', 'e1', 'e2']) await digester.digestTurn({ userText, replyText: rawTool, sourceEventId: id });
	assert.equal(count(db, 'memory_atoms'), 2);
	assert.equal(count(db, 'belief_candidates'), 0);
	assert.equal(pipeline.noteSentReply('dsh', rawTool).tracked, false);
	for (const [role, content] of [['user', userText], ['assistant', rawTool], ['assistant', '好啊小橙子'], ['tool', 'executor-only']]) {
		recordEvent(db, { ...desktop, role, content, now: T });
	}
	await new EpisodeRollupStore(db, { now }).rollupDayFromLedger({ dateKey: new Date(T + 8 * 3600_000).toISOString().slice(0, 10),
		completeFn: async ({ prompt }) => { prompts.push(prompt); return { text: '聊了爬山' }; } });
	assert.equal(prompts.length, 4);
	assert.doesNotMatch(prompts.join('\n'), /executor-only/u);
});

test('nightly global cap shares places between groups and people, then between speakers, even with score skew', t => {
	const { db, now } = fixture(t);
	const scope = (owner_id, group_id = '') => ({ owner_id, group_id, channel: group_id ? 'qq_group' : 'qq_private' });
	for (const [s, n, score] of [[scope('user:p'), 20, 1], [scope('user:a', 'g'), 20, 1], [scope('user:b', 'g'), 20, 2], [scope('user:a', 'hot'), 100, 3]]) {
		for (let i = 0; i < n; i++) insertExemplar(db, { userCue: '到哪了', replyText: `我刚到桥下${i}`, scope: s, score }, T + i);
	}
	new SleepTimeConsolidator(db, { now }).consolidate();
	const counts = db.prepare('SELECT group_id, owner_id, count(*) AS n FROM style_exemplar_origins GROUP BY group_id, owner_id ORDER BY group_id, owner_id').all();
	assert.deepEqual(counts.map(r => [r.group_id, r.owner_id, r.n]), [['', 'user:p', 8], ['g', 'user:a', 4], ['g', 'user:b', 4], ['hot', 'user:a', 8]]);
	assert.equal(pruneExemplarsFairly(db, 0), 24);
	assert.equal(count(db, 'style_exemplar_origins'), 0);
});

test('split-brain projection preserves tool values, policy and dialogue while excluding executor messages', async t => {
	const { pipeline } = fixture(t);
	const messages = [
		{ role: 'user', content: '能查一下吗' },
		{ role: 'assistant', tool_calls: [{ name: 'fish_recall' }], content: '我需要调用工具' },
		{ role: 'tool', content: 'executor-only' },
		{ role: 'assistant', content: [{ type: 'thinking', text: 'executor-only' }, { type: 'text', text: '在窗台上' }] }
	];
	assert.deepEqual(dialogueOnly(messages), [messages[0], { role: 'assistant', content: '在窗台上' }]);
	assert.deepEqual(dialogueOnly([{ role: 'assistant', content: [{ type: 'text', text: '先查一下' }, { kind: 'tool-call' }] }]), []);
	let post;
	pipeline.mountToolProjection({ on: (name, fn) => { assert.equal(name, 'tools/post-execute'); post = fn; } });
	const result = { value: JSON.stringify({ ok: true, items: [{ id: 'm1', content: '在窗台上', arguments: 'executor-only' }], reasoning: 'executor-only' }),
		content: [{ type: 'text', text: 'raw' }] };
	const call = { name: 'fish_recall' }, accept = { kind: 'accept' };
	const decision = await post(call, result, async () => accept);
	assert.match(decision.content[0].text, /窗台/u);
	assert.doesNotMatch(JSON.stringify(decision), /executor-only|arguments|reasoning/u);
	assert.ok(!('value' in decision));
	assert.match(result.value, /executor-only/);
	for (const policy of [{ kind: 'block' }, { kind: 'accept', content: [] }, { kind: 'accept', value: 'filtered' }]) {
		assert.equal(await post(call, result, async () => policy), policy);
	}
	assert.equal(await post({ name: 'other' }, result, async () => accept), accept);
	const opaque = await post(call, { value: '{"ok":true,"reasoning":"executor-only"}', content: result.content }, async () => accept);
	assert.match(opaque.content?.[0]?.text || '', /工具观察/u);
	assert.doesNotMatch(JSON.stringify(opaque), /executor-only|reasoning/u);
	assert.deepEqual(dialogueOnly([{ role: 'assistant', content: '<think>executor-only</think>收到了' },
		{ role: 'assistant', content: '```json\n{"arguments":"executor-only"}\n```' }]), [{ role: 'assistant', content: '收到了' }]);
	assert.match(toolObservation({ ok: true, body: { hunger: 0.7 } }), /0\.7/u);
});

test('radar counts documents in a 200-reply window and adds soft feedback for new habits only', () => {
	const replies = Array.from({ length: 260 }, (_, i) => i < 60 ? '早被挤掉了' : i < 210 ? `到家了${i}` : `真的假的${i}？`);
	const radar = analyzeReplies(replies);
	assert.equal(radar.samples, 200);
	assert.equal(radar.phrases[0].term, '真的假的');
	assert.equal(radar.phrases[0].baseline, 0);
	assert.equal(radar.phrases[0].hits, 50);
	assert.equal(radar.shapes[0].term, '反问收尾');
	assert.doesNotMatch(radar.hint, /挤掉/u);
	assert.equal(analyzeReplies([...Array(25).fill('嗯'), '真的假的'.repeat(200)]).hint, '');
	assert.ok(scoreSlop('真的假的', { radar }).hits.some(h => h.code === 'R1'));
	assert.ok(!scoreSlop('真的假的', { scene: 'emotional_support', radar }).hits.some(h => h.code === 'R1'));
});

test('only delivered dialogue trains the radar and deleting a speaker purges their private and shared samples', async t => {
	const { db, pipeline, api } = fixture(t);
	const ownerId = 'user:' + resolveOrCreateQqPerson(db, { qqUin: '2333', now: T }).canonical_id;
	const group = { ownerId, channel: 'qq_group', scope: 'group', groupId: '67' };
	const privateChat = { ownerId, channel: 'qq_private' };
	const send = async (opts, replyText) => {
		const turn = await pipeline.prepareTurn({ text: '又下雨了啊', ...opts });
		pipeline.finishTurn({ turnId: turn.turnId, replyText });
		pipeline.finishTurn({ turnId: turn.turnId, replyText });
	};
	for (let i = 0; i < 30; i++) await send(privateChat, i < 15 ? `刚到家${i}` : `还真是诶${i}？`);
	await send(group, '好像有点冷');
	await send({ ...group, ownerId: 'user:master' }, '伞记得拿');
	await send({ ...privateChat, text: '这句不要记' }, '私密话题');
	await send({ ...privateChat, isUserTurn: false }, '合成回复');
	await send(privateChat, '{"arguments":"executor-only"}');
	await send(privateChat, '');
	const query = `?ownerId=${ownerId}&channel=qq_private`;
	assert.equal((await api('GET', '/eval/metrics' + query)).samples, 30);
	assert.match((await api('GET', '/cognitive/radar' + query)).radar.hint, /还真是诶/u);
	assert.equal(pipeline.readRadar(group).samples, 2);
	assert.equal(pipeline.readRadar({}).samples, 0);
	const next = await pipeline.prepareTurn({ ...privateChat, text: '路边遇到一只小狗' });
	assert.match(next.dynamicContext, /最近常用.*还真是诶/u);
	assert.doesNotMatch(next.l1Text, /还真是诶/u);
	forgetPerson(db, ownerId);
	assert.equal(pipeline.readRadar(privateChat).samples, 0);
	assert.equal(pipeline.readRadar(group).samples, 1);
});

test('QQ delivery feeds the real gate and associates each digest with its own speaker’s last inbound event', async t => {
	const { db, pipeline, now, cfg, advance } = fixture(t);
	Object.assign(cfg.qq, { enabled: true, masterQqUin: '20001', allFriends: true, groupsEnabled: true, allGroups: true });
	cfg.expression.typo = { enabled: false };
	const getConfig = () => cfg, evidence = [];
	const gateway = new QqGateway({ db, pipeline, getConfig, now, random: () => 0.65,
		channel: { selfId: '10000', setTyping: async () => true, send: async () => `out-${now()}` },
		antiBan: new AntiBanGuard({ db, getConfig, now }), delayFn: async () => {},
		digester: { digestTurn: job => evidence.push(job) }, generateReplyFn: async () => '还真是诶，屋顶上晒太阳呢' });
	t.after(() => gateway.stop());
	const chat = { channel: 'qq_private', ownerId: 'user:master' };
	for (let i = 0; i < 24; i++) {
		const turn = await pipeline.prepareTurn({ ...chat, text: '楼下新开了间花店' });
		pipeline.finishTurn({ turnId: turn.turnId, replyText: i < 12 ? `门开了${i}` : `还真是诶${i}？` });
	}
	let id = 0;
	const receive = (text, group = false, uid = '20001') => gateway.handleRawEvent({
		post_type: 'message', message_type: group ? 'group' : 'private', sub_type: group ? 'normal' : 'friend',
		user_id: uid, message_id: String(++id), group_id: group ? '30001' : undefined,
		message: [...(group ? [{ type: 'at', data: { qq: '10000' } }] : []), { type: 'text', data: { text } }]
	});
	await receive('刚路过面包店，看到小猫啦');
	const sent = await gateway.flushBatch('private:20001');
	assert.ok(sent?.gated?.hits.some(h => h.code === 'R1'), JSON.stringify(sent?.gated));
	advance(MIN);
	await receive('我喜欢吃牛角包', true);
	await receive('我喜欢吃吐司', true, '20002');
	await receive('我更喜欢花生味的', true);
	await gateway.flushBatch('group:30001');
	assert.equal(evidence.length, 3);
	const ids = evidence.map(job => {
		const row = db.prepare("SELECT * FROM event_ledger WHERE id = ? AND role = 'user'").get(job.sourceEventId);
		assert.equal(row.owner_id, job.ownerId);
		return row.msg_id;
	});
	assert.deepEqual(ids.sort(), ['1', '3', '4']);
});

async function loopback(t, respond) {
	const calls = [];
	const server = createServer(async (req, res) => {
		const chunks = [];
		for await (const part of req) chunks.push(part);
		const body = JSON.parse(Buffer.concat(chunks));
		calls.push({ url: req.url, body });
		const reply = respond(body, calls.length);
		if (reply === null) return;
		res.setHeader('content-type', 'application/json');
		res.end(JSON.stringify({ choices: [{ message: { content: reply } }], usage: { prompt_tokens_details: { cached_tokens: 25 } } }));
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.closeAllConnections(); server.close(); });
	return { calls, baseURL: `http://127.0.0.1:${server.address().port}/v1` };
}

test('local classifier uses loopback only, respects turn boundaries, handles low confidence and times out to rules', async t => {
	const { pipeline, cfg, advance } = fixture(t);
	const { calls, baseURL } = await loopback(t, (_, n) => [
		'{"scene":"practical_help","confidence":0.99}', '{"scene":"close","confidence":0.51}', 'invalid', null
	][n - 1]);
	for (const url of ['https://example.org', 'http://user@localhost:8080/v1', 'file:///tmp/model', 'http://127.0.0.1:80/?a=1']) {
		assert.throws(() => localChatURL(url));
	}
	assert.equal(localChatURL('http://localhost:8123').pathname, '/v1/chat/completions');
	cfg.cerebellum = { ...cfg.cerebellum, enabled: true, baseURL, timeoutMs: 2000 };
	const ask = (text, rest) => pipeline.prepareTurn({ text, ...rest });
	const first = await ask('这个活我该咋整');
	assert.equal(first.sceneFrame.scene, 'practical_help');
	assert.equal(first.localScene, 'practical_help');
	assert.equal(calls[0].url, '/v1/chat/completions');
	assert.equal(calls[0].body.messages.length, 2);
	assert.equal(calls[0].body.messages[1].content, '这个活我该咋整');
	for (const text of ['外卖这件事别记', '不想再聊这件事了']) await ask(text);
	await ask('帮我看看', { hasTools: true });
	assert.equal(calls.length, 1);
	assert.equal((await ask('怎么修电脑')).sceneFrame.scene, 'practical_help');
	assert.equal((await ask('一句随口的话')).localScene, '');
	assert.equal(pipeline.cerebellum.status, 'fallback');
	await ask('这是冷却期间');
	assert.equal(calls.length, 3);
	advance(MIN);
	cfg.cerebellum.timeoutMs = 100;
	assert.equal((await ask('怎么修电脑')).sceneFrame.scene, 'practical_help');
	assert.equal(calls.length, 4);
	assert.equal(buildSceneFrame({ text: '听我说', affectState: { crisis: true }, localScene: 'teasing' }).scene, 'emotional_support');
	const offline = new Cerebellum({ fetchImpl: async () => { throw new Error('offline'); } });
	assert.equal(await offline.classify('在吗', cfg.cerebellum), null);
	assert.equal(offline.status, 'fallback');
});

test('paired evaluation sends 104 loopback requests, preserves multi-turn history, separates blind key and scores both dimensions', async t => {
	const { baseURL, calls } = await loopback(t, body => `嗯，第${body.seed}轮`);
	const { blind, key, votes, metrics } = await runBenchmark({ mode: 'local', endpoint: baseURL, model: 'fixture' });
	assert.equal(calls.length, 104);
	assert.equal(calls[0].body.seed, calls[1].body.seed);
	assert.equal(calls[2].body.messages[2].role, 'assistant');
	assert.equal(calls[2].body.messages[2].content, '嗯，第42轮');
	assert.equal(calls.filter(c => c.body.messages[0].content.includes('工具观察')).length, 1);
	assert.ok(calls.some(c => c.body.messages[0].content.includes('休息时整理的印象')));
	assert.equal(metrics.summary.B.meanCachedTokens, 25);
	assert.equal(metrics.summary.A.cacheReportedTurns, 52);
	assert.equal(metrics.summary.humanPreference, null);
	assert.ok(metrics.summary.B.totalMs.p95 > 0);
	assert.ok(metrics.summary.A.stablePrefixRate >= 0 && metrics.summary.A.stablePrefixRate <= 1);
	assert.doesNotMatch(JSON.stringify(blind), /"A"|"B"|prefix|metrics|fixture/u);
	assert.equal(blind.pairs.length, 4);
	for (const pair of blind.pairs) assert.deepEqual(pair.X.map(r => r.user), pair.Y.map(r => r.user));
	assert.throws(() => scoreVotes(key, [votes]));
	const ballot = votes.map(({ id }) => ({ id, behavior: key.pairs[id].X === 'B' ? 'X' : 'Y', language: 'tie' }));
	assert.equal(scoreVotes(key, [ballot]).equallyWeightedB, 0.75);
	assert.throws(() => scoreVotes(key, [ballot.slice(1)]));
	assert.throws(() => scoreVotes(key, [[...ballot, ballot[0]]]));
	await assert.rejects(runBenchmark({ mode: 'local', model: 'fixture', endpoint: 'http://example.org/v1' }));
	const dry = await runBenchmark();
	assert.equal(dry.metrics.summary.A.completionMs.p50, null);
	assert.equal(dry.metrics.summary.B.meanCachedTokens, null);
	assert.deepEqual(dry.key.pairs, key.pairs);
});
