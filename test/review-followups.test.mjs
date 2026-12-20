import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { apply } from '../lib/index.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { createRoutesHandler } from '../lib/routes.js';
import { openDatabase, resolveOrCreateQqPerson, setKv, withTransaction } from '../lib/memory/db.js';
import { forgetPerson, recordEvent } from '../lib/memory/store.js';
import { appendRawTurn, checkRawLogIntegrity, forgottenThrough, rebuildLedgerFromRawLogs } from '../lib/memory/raw-log.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { Outbox } from '../lib/channels/outbox.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { VoiceCallController } from '../lib/media/voice-call.js';
import { renderVoiceCallHtml } from '../lib/embodiment/voice-call-html.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { ChatDigester, DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';

const T = new Date(2026, 11, 11, 14, 0).getTime();
const user = '772001', other = '772002', ownerId = `user:qq_${user}`, channelId = `private:${user}`;
const temporary = () => mkdtempSync(join(tmpdir(), 'fish-review-'));
const raw = dir => readdirSync(join(dir, 'raw_logs')).map(f => readFileSync(join(dir, 'raw_logs', f), 'utf8')).join('');
const person = (db, qqUin = user) => resolveOrCreateQqPerson(db, { qqUin, now: T });
function database(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	return db;
}
async function api(handler, path, data) {
	const req = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []), { url: path, headers: {}, method: data ? 'POST' : 'GET' });
	let status, body;
	await handler(req, { writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); } }, path);
	return { status, ...body };
}
function qq(t, dataDir) {
	const db = database(t), cfg = structuredClone(DEFAULT_CONFIG);
	Object.assign(cfg.qq, { enabled: true, privateAllowList: [user, other], debounceMinMs: 0, debounceMaxMs: 0, quietHours: { enabled: false } });
	cfg.expression.typo = { enabled: false };
	let clock = T, seq = 0;
	const now = () => clock, getConfig = () => cfg, sent = [];
	const channel = { selfId: '880001', connected: true, isFriend: () => true, send: async cid => { sent.push(cid); return `out-${sent.length}`; } };
	const antiBan = new AntiBanGuard({ db, getConfig, now });
	const outbox = new Outbox({ db, channel, antiBan, now, isPaused: () => gateway.paused });
	const pipeline = new DialoguePipeline({ db, getConfig, now, router: new ModelRouter(getConfig, { now }), affect: new AffectEngine(db, { now }), embedder: { enabled: false } });
	const gateway = new QqGateway({ db, dataDir, channel, antiBan, pipeline, outbox, getConfig, now,
		delayFn: async () => {}, generateReplyFn: async () => '我看见了紫色水杯', random: () => 0.6 });
	t.after(() => gateway.stop());
	const receive = text => gateway.handleRawEvent({ post_type: 'message', message_type: 'private', sub_type: 'friend',
		self_id: channel.selfId, user_id: user, message_id: String(++seq), message: text, time: clock / 1000 });
	const queue = (uid = user, targetId = uid) => outbox.enqueue({ channelId: `private:${uid}`, targetId, segs: [{ type: 'text', data: { text: '晚些聊' } }] });
	const flush = async () => { clock += 4000; return outbox.flush(); };
	const handler = createRoutesHandler({ db, qqGateway: gateway, getConfig, outbox, antiBan, pipeline });
	const remove = () => api(handler, '/inspector/person/delete', { ownerId });
	return { db, cfg, sent, channel, gateway, receive, outbox, queue, flush, remove, handler };
}

test('R1: 双端拒记、旧日志重建、普通同毫秒事件和重复回补', t => {
	const db = database(t), dataDir = temporary();
	const base = { dataDir, channelId, ownerId, sessionId: channelId, now: T };
	recordEvent(db, { ...base, content: '这句话别记，紫色水杯' });
	recordEvent(db, { ...base, role: 'assistant', optOut: true, content: '紫色水杯很亮眼' });
	const first = recordEvent(db, { ...base, content: '我去了海边', msgId: 'a' });
	const second = recordEvent(db, { ...base, content: '我去了海边', msgId: 'b' });
	const third = recordEvent(db, { ...base, role: 'assistant', content: '带了相机吗' });
	const legacy = appendRawTurn({ ...base, ts: T + 20, content: '这件事不要记，紫色水杯' });
	assert.doesNotMatch(raw(dataDir), /紫色水杯/);
	assert.equal(checkRawLogIntegrity(db, { dataDir }).missing, 0);
	const old = (role, content, ts) => JSON.stringify({ channelId, ownerId, sessionId: channelId, role, content, ts });
	appendFileSync(legacy.filePath, [old('user', '这件事别记，隐去样本', T + 25), old('assistant', '隐去样本啊', T + 30),
		'{corrupt', old('user', '新的普通话题', T + 35), old('assistant', '好的呀', T + 36), ''].join('\n'));
	const before = raw(dataDir);
	const recovered = database(t);
	assert.equal(checkRawLogIntegrity(recovered, { dataDir }).missing, 5);
	assert.equal(rebuildLedgerFromRawLogs(recovered, { dataDir }).inserted, 5);
	assert.equal(rebuildLedgerFromRawLogs(recovered, { dataDir }).inserted, 0);
	assert.equal(checkRawLogIntegrity(recovered, { dataDir }).missing, 0);
	assert.deepEqual(recovered.prepare('SELECT id FROM event_ledger WHERE created_at = ? ORDER BY rowid').all(T).map(r => r.id), [first, second, third]);
	assert.doesNotMatch(JSON.stringify(recovered.prepare('SELECT content FROM event_ledger').all()), /隐去样本|紫色水杯/);
	assert.equal(raw(dataDir), before);
});

test('R1: QQ 已送达可对话，拒记原文不入引用或日志，失败不持久排队', async t => {
	const dir = temporary();
	const { db, sent, channel, receive, outbox } = qq(t, dir);
	await receive('这句话别记，帮我看看紫色水杯');
	assert.equal(sent.length, 1);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM event_ledger WHERE content = ?').get('[本轮不记忆]').n, 2);
	assert.doesNotMatch(raw(dir) + JSON.stringify(db.prepare('SELECT text FROM quote_map').all()), /紫色水杯/);
	let attempts = 0;
	channel.send = async () => { attempts++; throw Error('未连接'); };
	await receive('这句话别记，杯子还在那里吗');
	assert.equal(attempts, 1);
	assert.equal(outbox.size(), 0);
});

test('R1: 旧引用缓存中的拒记文字和视频不再被读出，也不回写旧缓存', async t => {
	const { db, gateway, channel } = qq(t);
	const old = '这句话别记，紫色水杯【视频】';
	db.prepare('INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES (?, ?, ?, 0, ?, ?)')
		.run(channelId, 'old', user, old, T);
	let fetches = 0;
	channel.getMessage = async () => { fetches++; return null; };
	const text = await gateway.resolveQuoteText(channelId, 'old');
	await gateway._quotedVideo({ channelId, replyId: 'old', userId: user, _directed: true });
	assert.deepEqual([text, fetches], ['对方说: [本轮不记忆]', 0]);
	assert.equal(db.prepare('SELECT text FROM quote_map WHERE channel_id = ? AND msg_id = ?').get(channelId, 'old').text, old);
});

test('R1: 补拉从孤立回复开始，或已遮蔽语音变回占位符时，不能补回拒记回复', async t => {
	const { db, gateway, channel } = qq(t);
	gateway.recordQuote({ channelId, msgId: '2', senderId: user, text: '这段话别记，紫色水杯' });
	const row = (n, uid, text) => ({ message_id: String(n), user_id: uid, time: T / 1000 + n, message: text });
	channel.fetchFriendHistory = async uid => uid === user ? [
		row(1, channel.selfId, '孤立的回复'), row(2, user, '【语音】'), row(3, channel.selfId, '紫色水杯'),
		row(4, user, '晚饭吃什么'), row(5, channel.selfId, '番茄面')
	].reverse() : [];
	assert.equal((await gateway.syncMissedHistory()).synced, 4);
	assert.equal((await gateway.syncMissedHistory()).synced, 0);
	assert.deepEqual(db.prepare('SELECT content FROM event_ledger WHERE channel_id = ? ORDER BY created_at').all(channelId).map(r => r.content),
		['[本轮不记忆]', '[本轮不记忆]', '晚饭吃什么', '番茄面']);
	assert.doesNotMatch(JSON.stringify(db.prepare('SELECT text FROM quote_map').all()), /紫色水杯|孤立的回复/);
});

test('R2: 删人、回滚、同号重建和重连均不恢复旧内容，不连带其他联系人', async t => {
	const dir = temporary();
	const { db, channel, gateway, sent, queue, flush, remove, outbox } = qq(t, dir);
	const spaces = new SharedSpaceStore(db);
	for (const uid of [user, other]) {
		person(db, uid);
		const id = `user:qq_${uid}`, cid = `private:${uid}`;
		recordEvent(db, { dataDir: dir, ownerId: id, channelId: cid, content: '一起看晚霞', now: T });
		spaces.addInsideJoke({ ownerId: id, phrase: '折纸' });
		spaces.addArtifact({ ownerId: id, title: '纸船' });
		spaces.startCoplay({ ownerId: id, channelId: cid });
		gateway.recordQuote({ channelId: cid, msgId: 'q', senderId: uid, text: '纸船' });
		queue(uid);
	}
	assert.throws(() => withTransaction(db, () => { forgetPerson(db, ownerId); throw Error('rollback'); }), /rollback/);
	assert.equal(forgottenThrough(db, ownerId), 0);
	assert.equal(outbox.size(), 2);
	assert.equal(spaces.listArtifacts({ ownerId }).length, 1);
	assert.equal((await remove()).deletedPerson, true);
	assert.equal(outbox.size(), 1);
	assert.equal(spaces.listInsideJokes({ ownerId }).length, 0);
	assert.equal(spaces.listArtifacts({ ownerId }).length, 0);
	assert.ok(!spaces.getActiveCoplay({ ownerId, channelId }));
	assert.equal(spaces.listArtifacts({ ownerId: `user:qq_${other}` }).length, 1);
	channel.getMessage = async () => ({ time: T / 1000, raw_message: '旧的纸船' });
	assert.equal(await gateway.resolveQuoteText(channelId, 'q'), '');
	assert.match(await gateway.resolveQuoteText(`private:${other}`, 'q'), /纸船/);
	channel.fetchFriendHistory = async uid => uid === user ? [{ message_id: 'q', time: T / 1000, user_id: uid, message: '纸船' }] : [];
	assert.equal((await gateway.syncMissedHistory()).synced, 0);
	assert.ok(!db.prepare('SELECT 1 FROM person WHERE qq_uin = ?').get(user));
	person(db);
	assert.equal(rebuildLedgerFromRawLogs(db, { dataDir: dir }).inserted, 0);
	assert.equal((await flush()).flushed, 1);
	assert.deepEqual(sent, [`private:${other}`]);
});

for (const reason of ['blocked', 'allowlist', 'friend', 'disabled', 'mismatch']) test(`R2: 发送前复核私聊授权 ${reason}`, async t => {
	const f = qq(t);
	person(f.db);
	f.queue(user, reason === 'mismatch' ? other : user);
	const revoke = () => {
		if (reason === 'blocked') f.cfg.qq.userBlockList.push(user);
		if (reason === 'allowlist') f.cfg.qq.privateAllowList = [];
		if (reason === 'friend') f.channel.isFriend = () => false;
		if (reason === 'disabled') f.cfg.qq.enabled = false;
	};
	f.gateway.delayFn = async () => revoke();
	await f.gateway.sendBubbles(channelId, reason === 'mismatch' ? other : user, ['准备发送']);
	revoke();
	assert.equal((await f.flush()).flushed, 0);
	assert.equal(f.outbox.size(), 0);
	assert.deepEqual(f.sent, []);
});

test('R2: 删除生成中的私聊，已提交的迟到回执不能写入同号新档案', async t => {
	const f = qq(t);
	const started = Promise.withResolvers(), done = Promise.withResolvers();
	f.gateway.generateReplyFn = () => { started.resolve(); return done.promise; };
	const reply = f.receive('刚才那个计划呢');
	await started.promise;
	await f.remove();
	done.resolve('我准备好了');
	await reply;
	assert.deepEqual(f.sent, []);
	person(f.db);
	const posted = Promise.withResolvers(), ack = Promise.withResolvers();
	f.channel.send = () => { posted.resolve(); return ack.promise; };
	let receipts = 0;
	f.outbox.onSent = () => receipts++;
	f.queue();
	const delivery = f.flush();
	await posted.promise;
	await f.remove();
	person(f.db);
	ack.resolve('receipt');
	await delivery;
	assert.equal(receipts, 0);
	assert.equal(f.outbox.size(), 0);
});

test('R2: 暂停期间不补发；恢复后仅有效的排队项能发送', async t => {
	const f = qq(t);
	person(f.db);
	f.queue();
	await api(f.handler, '/qq/pause', { paused: true });
	assert.equal((await f.flush()).flushed, 0);
	await api(f.handler, '/qq/pause', { paused: false });
	assert.equal((await f.flush()).flushed, 1);
	assert.deepEqual(f.sent, [channelId]);
});

test('R1/R3: 实际注册的陪伴工具只能在未拒记的主人私聊读写两人空间；交错结束不复活旧权限', async t => {
	const dir = temporary(), defs = new Map(), dispose = [];
	const oldDir = process.env.FISH_CORE_DATA_DIR, oldSpawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';
	let session;
	t.after(() => {
		for (const fn of dispose.reverse()) fn();
		for (const [k, v] of [['FISH_CORE_DATA_DIR', oldDir], ['FISH_CORE_NO_AUTOSPAWN', oldSpawn]]) {
			if (v === undefined) delete process.env[k]; else process.env[k] = v;
		}
	});
	await apply({
		logger: { error: assert.fail }, webServer: { register: () => () => {} },
		tools: { register: def => { defs.set(def.name, def); } },
		effect: fn => { const end = fn(); if (typeof end === 'function') dispose.push(end); },
		agents: { onSessionStart: fn => { session = fn; } }
	}, { life: { enabled: false }, embedding: { enabled: false }, presence: { enabled: false } });
	function attach(id, extra) {
		const h = {};
		session({ systemPrompt: { section() {}, context() {} }, on: (k, fn) => { h[k] = fn; } }, { id, isCompanion: true, ...extra });
		return { start: text => h['turn/start']({ text }), end: text => h['turn/end']({ text }) };
	}
	const desk = attach('desk'), room = attach('room', { channel: 'qq_group', userId: user }), peer = attach('peer', { channel: 'qq_private', userId: other });
	const call = async (action, extra) => JSON.parse(await defs.get('fish_shared_space').execute({ action, ...extra }));
	const blocked = async () => {
		assert.equal((await call('timeline')).restricted, true);
		assert.deepEqual((await call('timeline')).artifacts, []);
		for (const action of ['list_jokes', 'ambient_status', 'start_coplay', 'cowatch_status', 'add_artifact']) {
			assert.equal((await call(action, { ownerId: 'user:master', title: '越界样本' })).ok, false, action);
		}
	};
	await blocked();
	await desk.start('今天一起折纸');
	assert.equal((await call('add_artifact', { title: '两人的纸船' })).ok, true);
	assert.equal((await call('timeline')).artifacts[0].title, '两人的纸船');
	assert.equal((await call('timeline', { ownerId })).restricted, true);
	await room.start('在群里聊什么');
	await blocked();
	await desk.end('折好啦');
	await blocked();
	await room.end('来了');
	await blocked();
	await peer.start('你还在吗');
	await blocked();
	await peer.end('是呀');
	await desk.start('这句话别记，紫色水杯');
	await blocked();
	await desk.end('紫色水杯还在');
	assert.doesNotMatch(raw(dir), /紫色水杯/);
	await desk.start('看看昨天的作品');
	assert.deepEqual((await call('timeline')).artifacts.map(x => x.title), ['两人的纸船']);
	await desk.end('一只纸船');
});

for (const mode of ['conservative', 'bias']) test(`R5: ${mode} 延后 80 个周期任务不饿死单次提醒`, async t => {
	const db = database(t), cfg = structuredClone(DEFAULT_CONFIG), wake = [];
	cfg.proactive.enabled = true;
	cfg.life.shareDraftsEnabled = false;
	let deferred = true;
	const scheduler = new ProactiveScheduler({ db, now: () => T, getConfig: () => cfg,
		isConservativeMode: () => deferred && mode === 'conservative', getInitiativeBias: () => deferred && mode === 'bias' ? 0.2 : 1,
		onWake: async a => { wake.push(a.kind); return { delivered: true }; } });
	for (let i = 0; i < 80; i++) scheduler.scheduleAlarm({ kind: 'interval', title: '周期', channelId, nextAt: T - 5000 });
	scheduler.scheduleAlarm({ kind: 'once', title: '单次', channelId, nextAt: T - 50 });
	await Promise.all([scheduler.tick(), scheduler.tick()]);
	await scheduler.tick();
	assert.deepEqual(wake, ['once']);
	assert.equal(db.prepare("SELECT COUNT(*) n FROM proactive_alarms WHERE status = 'active' AND kind = 'interval' AND next_at = ?").get(T - 5000).n, 80);
	deferred = false;
	await scheduler.tick();
	assert.deepEqual(wake, ['once', 'interval', 'interval']);
});

test('R6: 通话页乱序回执、打断、挂断与旧 SSE 不恢复过期播放', async () => {
	const elements = {}, listeners = {}, events = {}, replies = [], plays = [];
	const element = id => elements[id] ??= { getContext() {}, getAttribute() {}, setAttribute() {}, textContent: '',
		classList: { add() {}, remove() {} }, addEventListener(name, fn) { this[name] = fn; }, pause() {},
		async play() { plays.push(element('reply-bubble').textContent); } };
	const script = renderVoiceCallHtml().match(/<script>([\s\S]+)<\/script>/)[1];
	runInNewContext(script, { window: { addEventListener: (name, fn) => { listeners[name] = fn; } },
		document: { getElementById: element, documentElement: { style: { setProperty() {} } } },
		AbortController, clearInterval, setInterval, EventSource: class { addEventListener(k, fn) { events[k] = fn; } },
		fetch: async (url, opts) => {
			if (url.endsWith('barge-in')) return Response.json({ ok: true, bargeInCount: 1 });
			const d = Promise.withResolvers();
			replies.push({ ...d, signal: opts.signal });
			return d.promise;
		} });
	const send = () => { element('sim-text').value = '你好'; element('btn-sim-send').click(); };
	const respond = async i => { replies[i].resolve(Response.json({ ok: true, replyText: `第${i}轮`, audioBase64: 'YQ==' })); await setImmediate(); };
	send(); send();
	assert.ok(replies[0].signal.aborted);
	await respond(1);
	element('btn-barge').click(); element('btn-barge').click();
	await respond(0);
	events.reply({ data: JSON.stringify({ state: { bubbleText: '旧回复', phase: 'speaking' } }) });
	assert.match(element('call-status').textContent, /已打断/);
	assert.equal(element('reply-bubble').textContent, '第1轮');
	send(); listeners.pagehide(); await respond(2);
	assert.equal(replies[2].signal.aborted, true);
	assert.deepEqual(plays, ['第1轮']);
});

for (const phase of ['stt', 'reply', 'tts']) test(`R6: ${phase} 等待中打断后，旧轮不发广播、不记完成，迟到打断不影响下一轮`, async () => {
	const hold = Promise.withResolvers(), entered = Promise.withResolvers(), emitted = [], commits = [];
	const wait = async stage => { if (phase === stage) { entered.resolve(); await hold.promise; } };
	const vc = new VoiceCallController({ soulBus: { emit: type => emitted.push(type) },
		voiceManager: { readyFor: () => true,
			transcribeRich: async () => { await wait('stt'); return { cleanText: '旧问题' }; },
			synthesize: async (_, opts) => { assert.equal(opts.emitLipSync, false); await wait('tts'); return null; } },
		replyHandler: async ({ transcript }) => { await wait('reply'); return { replyText: transcript, finish: cancelled => commits.push(cancelled) }; } });
	const callId = 'voice';
	const old = vc.handleCallTurn({ audioBase64: 'YQ==', callId, sequence: 1 });
	await entered.promise;
	vc.recordBargeIn({ callId, sequence: 2 });
	const next = vc.handleCallTurn({ textOverride: '新问题', callId, sequence: 3 });
	assert.equal(vc.recordBargeIn({ callId, sequence: 2 }).stale, true);
	hold.resolve();
	assert.equal((await old).cancelled, true);
	assert.equal((await next).replyText, '新问题');
	assert.equal(vc.status().turnCount, 1);
	assert.equal(vc.status().lastReply, '新问题');
	assert.equal(emitted.filter(x => x === 'reply').length, 1);
	assert.equal(emitted.filter(x => x === 'lipsync').length, 1);
	assert.equal(commits.filter(x => !x).length, 1);
});

test('R7: 消化器等待中关闭只存普通记忆；开关、时长、阈值、捕获增量读当前值', async t => {
	const db = database(t), cfg = structuredClone(DEFAULT_CONFIG);
	let during = () => {}, now = T, fact;
	const digester = new ChatDigester({ db, getConfig: () => cfg, now: () => now, router: { selectRoute: () => ({}) },
		completeFn: async () => { await during(); return { text: JSON.stringify({ facts: [{ kind: 'fact', content: fact, importance: 0.45 }] }) }; } });
	async function digest(text) {
		fact = text; now += 1000;
		const sourceEventId = recordEvent(db, { content: text, now });
		const out = await digester.digestTurn({ sourceEventId, userText: text, replyText: '嗯嗯' });
		assert.equal(out.stored, 1);
	}
	during = () => { cfg.cognitionLoop.enabled = false; };
	await digest('我家阳台种了盆栀子花');
	assert.equal(db.prepare('SELECT count(*) n FROM memory_synaptic_tags').get().n, 0);
	Object.assign(cfg.cognitionLoop, { enabled: true, tagTtlHours: 1, prpThreshold: 0.4, maxCaptureBoost: 0.05 });
	during = () => {};
	await digest('雨后在柳堤看见了白鹭');
	assert.equal(db.prepare('SELECT expires_at - created_at AS ttl FROM memory_synaptic_tags').get().ttl, 3600_000);
	setKv(db, 'affect.person.user:master', { appraisal: { goalRelevance: 1, expectationViolation: 1 } });
	await digest('柳堤的白鹭又飞回浅滩');
	// 新建因果边的可回滚账本含 0.42 的初始权重；只把增量限制到 0.05。
	const capture = db.prepare('SELECT delta, existed_before FROM memory_capture_ledger').get();
	assert.equal(capture.existed_before, 0);
	assert.equal(capture.delta, 0.47);
});

test('R8: 通用保存持久化三组已声明字段，配置读写均只显示 QQ 绑定状态', async t => {
	const db = database(t), cfg = structuredClone(DEFAULT_CONFIG);
	const keys = ['relationalIntegrity', 'forgetting', 'groupSocial'];
	Object.assign(cfg.qq, { accessToken: 'test-one', backupAccessToken: 'test-two', officialClientSecret: 'test-three' });
	const patch = Object.fromEntries(keys.map(k => [k, { enabled: false }]));
	let saved = 0;
	const handler = createRoutesHandler({ db, getConfig: () => cfg, saveConfig: async delta => { await setImmediate(); saved++; Object.assign(cfg, delta); } });
	for (const res of [await api(handler, '/config', patch), await api(handler, '/config')]) {
		assert.equal(res.status, 200);
		for (const key of keys) assert.deepEqual(res.config[key], { ...DEFAULT_CONFIG[key], enabled: false });
		for (const k of ['hasAccessToken', 'hasOfficialSecret', 'hasBackupToken']) assert.equal(res.config.qq[k], true);
		assert.doesNotMatch(JSON.stringify(res.config), /test-one|test-two|test-three/);
	}
	for (const groupSocial of [{ enabled: 'false' }, { unknown: 1 }, null]) assert.equal((await api(handler, '/config', { groupSocial })).status, 400);
	assert.equal(saved, 1);
});

test('复核：旧通话页面卸载通知不能打断刚重连的新页', async () => {
	const ready = Promise.withResolvers();
	const vc = new VoiceCallController({ replyHandler: () => ready.promise });
	const next = vc.handleCallTurn({ textOverride: '新页', callId: 'new', sequence: 1 });
	vc.recordBargeIn({ callId: 'old', sequence: 3, reason: 'pagehide' });
	ready.resolve({ replyText: '新页有效' });
	assert.equal((await next).replyText, '新页有效');
	assert.equal(vc.status().bargeInCount, 0);
});

test('复核：面板暂停取消尚未发送的输入缓冲；语音合成等待中撤销私聊不投递', async t => {
	const f = qq(t);
	Object.assign(f.cfg.qq, { debounceMinMs: 10000, debounceMaxMs: 10000 });
	await f.receive('周末去哪儿');
	assert.ok(f.gateway.buffers.has(channelId));
	await api(f.handler, '/qq/pause', { paused: true });
	await api(f.handler, '/qq/pause', { paused: false });
	assert.equal(f.gateway.buffers.size, 0);
	assert.equal(f.gateway.mediaBlockReason(channelId, { isMaster: false, channelId: `private:${other}` }), 'target_mismatch');
	const voice = createRoutesHandler({ db: f.db, getConfig: () => f.cfg, qqGateway: f.gateway, channel: f.channel,
		antiBan: f.gateway.antiBan, voiceManager: { synthesize: async () => { f.cfg.qq.privateAllowList = []; return Buffer.from('fixture'); } } });
	const res = await api(voice, '/media/voice/speak', { text: '今天放晴啦', sendToQqChannelId: channelId });
	assert.equal(res.status, 429);
	assert.match(res.error, /not_in_private_allowlist/);
	assert.deepEqual(f.sent, []);
});
