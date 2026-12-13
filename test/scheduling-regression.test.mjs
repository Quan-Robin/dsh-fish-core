import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { openDatabase } from '../lib/memory/db.js';
import { Outbox } from '../lib/channels/outbox.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { enqueueShareDraft } from '../lib/life/draftbox.js';

const start = Date.parse('2026-12-12T12:00:00+08:00');
const message = { channelId: 'private:20002', targetId: '20002', segs: [] };
function fixture(t) {
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	return {
		db,
		async advance(ms) {
			t.mock.timers.tick(ms);
			await setImmediate();
		},
		queue(send, antiBan) {
			const q = new Outbox({ db, channel: { connected: true, send }, antiBan });
			t.after(() => q.stop());
			return q;
		},
		scheduler(onWake) {
			return new ProactiveScheduler({ db, onWake, getConfig: () => ({ proactive: { enabled: true, dailyCap: 1 } }) });
		}
	};
}

test('Q2 earliest deadline survives enqueue and retries automatically', async t => {
	const { queue, advance } = fixture(t);
	let calls = 0;
	const q = queue(async () => { if (++calls === 1) throw Error('ECONNRESET'); return `ack-${calls}`; });
	q.enqueue(message);
	await advance(2000);
	q.enqueue(message);
	await advance(1000);
	assert.equal(calls, 1);
	await advance(2000);
	assert.equal(calls, 2);
	await advance(10000);
	assert.equal(calls, 3);
	assert.equal(q.size(), 0);
	assert.equal(q.timer, null);
});

test('Q2 restart restores queued deadline and rate deferral', async t => {
	const { queue, advance } = fixture(t);
	const old = queue(assert.fail);
	old.enqueue(message);
	old.stop();
	let allow = false, calls = 0;
	const q = queue(async () => calls++, { checkOutboundAllowed: () => ({ allow }) });
	await advance(3000);
	assert.notEqual(q.timer, null);
	allow = true;
	await advance(29999);
	assert.equal(calls, 0);
	await advance(1);
	assert.equal(calls, 1);
});

test('Q2 drains beyond 20 without another enqueue', async t => {
	const { queue, advance } = fixture(t);
	const q = queue(async () => 'ok');
	for (let i = 0; i < 21; i++) q.enqueue(message);
	await advance(3000);
	await advance(1);
	assert.equal(q.size(), 0);
});

test('Q2 overlapping flush and stop do not start a second send or rearm', async t => {
	const { queue, advance } = fixture(t);
	const gate = Promise.withResolvers();
	let calls = 0;
	const q = queue(async () => { calls++; await gate.promise; return 'ack'; });
	q.enqueue(message);
	q.enqueue(message);
	await advance(3000);
	const overlap = q.flush();
	q.stop();
	gate.resolve();
	await overlap;
	await advance(60000);
	assert.equal(calls, 1);
	assert.equal(q.size(), 1);
	assert.equal(q.timer, null);
});

test('P1 unsupported targets pause without rerouting or consuming quota', async t => {
	const { scheduler, advance } = fixture(t);
	const targets = [];
	const s = scheduler(async alarm => {
		targets.push(alarm.channel_id);
		return { delivered: false, reason: 'non_qq_channel' };
	});
	for (const kind of ['once', 'interval']) s.scheduleAlarm({ kind, nextAt: start });
	await s.tick();
	s.markUserReplied('dsh:main');
	await advance(86400000);
	await s.tick();
	assert.deepEqual(targets, ['dsh:main', 'dsh:main']);
	assert.ok(s.listAlarms().every(a => a.status === 'paused' && !a.unanswered_count));
	assert.equal(s.dailySentCount(), 0);
});

test('P2: automatic drafts never share another owner’s text or repeat an unconfirmed send', async t => {
	const { db } = fixture(t);
	const attempts = [];
	const s = new ProactiveScheduler({
		db, getConfig: () => ({ proactive: { enabled: true } }), random: () => 0,
		onShareDraft: async draft => { attempts.push(draft.draft_text); return { delivered: false, errorKind: 'unknown' }; }
	});
	enqueueShareDraft(db, { draftText: '晚点打算出去跑步', now: start });
	enqueueShareDraft(db, { draftText: '好友未公开的计划', ownerId: 'user:other', now: start + 1 });
	await s.tick();
	await s.tick();
	assert.deepEqual(attempts, ['晚点打算出去跑步']);
	assert.equal(s.dailySentCount(), 0);
});

test('P1 uncertain once delivery is neither completed nor replayed', async t => {
	const { scheduler } = fixture(t);
	const s = scheduler(async () => { throw Error('unknown'); });
	s.scheduleAlarm({ nextAt: start });
	await s.tick();
	assert.equal(s.listAlarms()[0].status, 'paused');
	assert.equal((await scheduler(assert.fail).tick()).triggered, 0);
	assert.equal(s.dailySentCount(), 0);
});

test('P2 overlapping ticks respect daily cap and claim once before awaiting', async t => {
	const { scheduler } = fixture(t);
	const gate = Promise.withResolvers();
	let calls = 0;
	const s = scheduler(async () => { calls++; await gate.promise; return { delivered: true }; });
	s.scheduleAlarm({ nextAt: start });
	const first = s.tick(), second = s.tick();
	const interrupted = await scheduler(async () => ({ delivered: true })).tick();
	gate.resolve();
	await Promise.all([first, second]);
	assert.equal(calls, 1);
	assert.equal(interrupted.triggered, 0);
	assert.equal(s.dailySentCount(), 1);
	assert.equal(s.listAlarms()[0].status, 'done');
});

test('Q2 offline and breaker wait without spinning, then resume', async t => {
	const { queue, advance } = fixture(t);
	let frozen = false, calls = 0;
	const q = queue(async () => calls++, { isTripped: () => frozen });
	q.channel.connected = false;
	q.enqueue(message);
	await advance(3000);
	assert.notEqual(q.timer, null);
	q.channel.connected = true;
	frozen = true;
	await advance(30000);
	assert.equal(calls, 0);
	frozen = false;
	await advance(30000);
	assert.equal(calls, 1);
});

test('P1 gateway not ready defers once until a confirmed delivery', async t => {
	const { scheduler, advance } = fixture(t);
	let calls = 0;
	const s = scheduler(async () => ++calls === 1 ? { delivered: false, reason: 'gateway_not_ready' } : { delivered: true });
	s.scheduleAlarm({ channelId: message.channelId, nextAt: start });
	await s.tick();
	assert.equal(s.listAlarms()[0].status, 'active');
	assert.equal(s.dailySentCount(), 0);
	await s.tick();
	assert.equal(calls, 1);
	await advance(60000);
	await s.tick();
	assert.equal(s.listAlarms()[0].status, 'done');
	assert.equal(s.dailySentCount(), 1);
});
