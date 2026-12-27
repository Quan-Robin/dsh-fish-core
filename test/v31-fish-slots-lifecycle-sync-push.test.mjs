import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { openDatabase, ensureMasterPerson, getKv, setKv } from '../lib/memory/db.js';
import { addMemory, forgetMemory } from '../lib/memory/store.js';
import { FishSlotManager } from '../lib/persona/fish-slots.js';
import { applyLifecycle, lifecycleSnapshots, planLifecycle } from '../lib/persona/lifecycle.js';
import { SafePushAdapter } from '../lib/channels/safe-push.js';
import { WebDavSync } from '../lib/memory/sync-webdav.js';
import { inspectFullBackup } from '../lib/memory/full-backup.js';
import { buildCheckupQuestions, runPersonaCheckup, loadCheckupBaseline, compareCheckups } from '../lib/models/persona-checkup.js';
import { dateKeyOf } from '../lib/models/router.js';
import { buildInstallPrompts } from '../lib/host/hardware.js';
import { EXPERIENCE_HOOKS, HORIZONS, runLongHorizon } from '../eval/long-horizon-sim.mjs';
import { runAblation, scoreBallots } from '../eval/llm-abc-ablation.mjs';

const noon = new Date(2026, 3, 2, 12).getTime();
const now = () => noon;
const managers = new Map();
function sandbox(t) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-v31-'));
	t.after(() => {
		managers.get(dir)?.close();
		managers.delete(dir);
		rmSync(dir, { recursive: true, force: true });
	});
	return dir;
}

function slotsIn(t, dir = sandbox(t)) {
	const slots = new FishSlotManager({ dataDir: join(dir, 'data'), now });
	managers.set(dir, slots);
	return slots;
}

function temporaryDb(t) {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, noon);
	t.after(() => db.close());
	return db;
}

test('独立槽位：同名人物隔离，过期连接不可写，重开只按身份指针恢复', t => {
	const dir = sandbox(t);
	const slots = slotsIn(t, dir);
	slots.create('sea', { name: '海', persona: { name: '蓝', masterName: '阿沫', token: randomUUID() } });
	slots.create('lake', { name: '湖', persona: { name: '白' } });
	const a = slots.switch('sea');
	assert.ok(existsSync(join(dir, 'data', 'fishes', 'sea', 'fish.db')));
	assert.equal(a.persona.token, undefined);
	setKv(a.db, 'same', '海');
	const first = addMemory(a.db, { content: '海边的小屋是绿色的' });
	assert.ok(first.stored);
	const b = slots.switch('lake');
	assert.notEqual(b.identity, a.identity);
	assert.equal(slots.isCurrent(a.lease), false);
	assert.throws(() => setKv(a.db, 'same', '迟到的回复'));
	assert.equal(getKv(b.db, 'same'), null);
	assert.equal(b.db.prepare('SELECT count(*) n FROM memory_atoms').get().n, 0);
	assert.equal(b.persona.name, '白');
	assert.notEqual(b.persona.masterName, '阿沫');
	setKv(b.db, 'same', '湖');
	assert.throws(() => slots.delete('lake'), /当前/);
	assert.throws(() => slots.create('sea'), /存在/);
	assert.equal(slots.list().filter(f => f.active).length, 1);
	assert.doesNotMatch(JSON.stringify(slots.list()), /阿沫|绿色/);
	slots.close();
	const reopened = slotsIn(t, dir);
	assert.equal(getKv(reopened.resume().db, 'same'), '湖');
	assert.equal(getKv(reopened.switch('sea').db, 'same'), '海');
	assert.equal(reopened.active.identity, a.identity);
	assert.ok(reopened.delete('lake').deleted);
	assert.deepEqual(reopened.list().map(f => f.id), ['sea']);
});

test('非法槽名、目录链接、硬链接、外来文件均不得绕过鱼缸边界', t => {
	const dir = sandbox(t);
	const slots = slotsIn(t, dir);
	for (const id of ['', '..', '../sea', '..\\sea', 'con', 'nul', 'a:', 'Sea', 'a.', 'a/b', 'x'.repeat(49)]) {
		assert.throws(() => slots.create(id), /fish_id/);
		assert.throws(() => slots.switch(id));
		assert.throws(() => slots.delete(id));
	}
	slots.create('sea');
	const root = join(dir, 'data', 'fishes');
	const other = join(dir, 'other');
	mkdirSync(other);
	symlinkSync(other, join(root, 'fake'), process.platform === 'win32' ? 'junction' : 'dir');
	assert.throws(() => slots.switch('fake'));
	assert.throws(() => slots.clone('sea', 'fake'));
	assert.throws(() => slots.delete('fake'));
	assert.deepEqual(readdirSync(other), []);
	writeFileSync(join(root, 'sea', 'mine.txt'), 'keep');
	assert.throws(() => slots.delete('sea'), /附属文件/);
	linkSync(join(root, 'sea', 'fish.db'), join(other, 'alias.db'));
	assert.throws(() => slots.switch('sea'), /独立/);
});

test('克隆捕获 WAL 中最新已提交的经历，但不克隆身份、待发任务或体检', t => {
	const slots = slotsIn(t);
	slots.create('old');
	const a = slots.switch('old');
	setKv(a.db, 'persona.checkup:baseline', { previous: true });
	setKv(a.db, 'daily', '初稿');
	a.db.exec(`INSERT INTO proactive_alarms(id,prompt,next_at,created_at,updated_at) VALUES ('one','待发',1,1,1);
		INSERT INTO outbox(channel_id,segs_json,next_at,created_at) VALUES ('dsh:main','[]',1,1);
		INSERT INTO life_draftbox(id,day_key,topic,draft_text,status,created_at,updated_at)
			VALUES ('draft','day','topic','待分享','ready',1,1)`);
	slots.clone('old', 'fork', { persona: { name: '海盐' } });
	setKv(a.db, 'daily', '二稿');
	const fork = slots.switch('fork');
	assert.equal(getKv(fork.db, 'daily'), '初稿');
	assert.equal(fork.persona.name, '海盐');
	assert.notEqual(fork.identity, a.identity);
	assert.equal(loadCheckupBaseline(fork.db), null);
	for (const table of ['proactive_alarms', 'outbox', 'life_draftbox']) {
		assert.equal(fork.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0);
	}
	assert.equal(getKv(slots.switch('old').db, 'daily'), '二稿');
	assert.equal(slots.active.db.prepare('SELECT COUNT(*) n FROM outbox').get().n, 1);
});

test('五选生命周期：预览无写入，样式不可偷换身份，成长保留经历，分支/新鱼/还原均可逆', t => {
	const slots = slotsIn(t);
	slots.create('original', { persona: { name: '阿蓝', voiceRules: '短句' } });
	const fish = slots.switch('original');
	setKv(fish.db, 'work', '松林');
	const apply = options => applyLifecycle(slots, planLifecycle(slots, options), { now: noon });
	const style = planLifecycle(slots, { mode: 'style_only', persona: { voiceRules: '长短错落', name: '另一个人', corePrompt: '替换' } });
	assert.equal(lifecycleSnapshots(slots).length, 0);
	assert.equal(slots.active.persona.voiceRules, '短句');
	const step = applyLifecycle(slots, style);
	assert.throws(() => applyLifecycle(slots, style), /过期/);
	assert.equal(slots.active.persona.name, '阿蓝');
	assert.equal(slots.active.persona.voiceRules, '长短错落');
	assert.equal(slots.active.persona.corePrompt, fish.persona.corePrompt);
	apply({ mode: 'grow_together', persona: { name: '青蓝', corePrompt: '最近学会了画画' } });
	assert.equal(slots.active.persona.name, '青蓝');
	assert.equal(slots.active.identity, fish.identity);
	assert.equal(getKv(slots.active.db, 'work'), '松林');
	const branch = apply({ mode: 'branch_from_now', targetId: 'branch' });
	assert.notEqual(branch.identity, fish.identity);
	assert.equal(getKv(slots.active.db, 'work'), '松林');
	setKv(slots.active.db, 'work', '分支画作');
	const back = apply(branch.undo);
	assert.equal(slots.active.id, 'original');
	assert.equal(getKv(slots.active.db, 'work'), '松林');
	assert.equal(apply(back.undo).id, 'branch');
	assert.equal(getKv(slots.active.db, 'work'), '分支画作');
	slots.switch('original');
	const fresh = apply({ mode: 'new_fish', targetId: 'fresh' });
	assert.equal(getKv(slots.active.db, 'work'), null);
	assert.doesNotMatch(JSON.stringify(lifecycleSnapshots(slots)), /青蓝|松林/);
	apply(fresh.undo);
	apply(step.undo);
	assert.equal(slots.active.persona.name, '阿蓝');
	assert.equal(slots.active.persona.voiceRules, '短句');
	assert.equal(getKv(slots.active.db, 'work'), '松林');
	assert.throws(() => planLifecycle(slots, { mode: 'unknown' }), /未知/);
});

test('还原用不可变身份而非目录名，删除并重建同名鱼后拒绝接管', t => {
	const slots = slotsIn(t);
	slots.create('start');
	slots.switch('start');
	const move = applyLifecycle(slots, planLifecycle(slots, { mode: 'new_fish', targetId: 'next' }));
	slots.delete('start');
	slots.create('start');
	assert.throws(() => applyLifecycle(slots, planLifecycle(slots, move.undo)), /身份/);
	assert.equal(slots.active.id, 'next');
});

function pushConfig() {
	return { proactive: { enabled: true, dailyCap: 4 },
		qq: { quietHours: { enabled: true, startHour: 22, endHour: 7, allowMaster: true } },
		safePush: { enabled: true, desktop: { enabled: true },
			telegram: { enabled: true, botToken: randomUUID(), chatId: 'fixture' },
			bark: { enabled: true, deviceKey: randomUUID() },
			ntfy: { enabled: true, topic: 'fixture', token: randomUUID(), baseURL: 'https://push.invalid' } } };
}

test('四路无 QQ 触达只使用指定接收方，按真实 API 契约发包，共用每日额度', async t => {
	const db = temporaryDb(t), cfg = pushConfig(), calls = [];
	const adapter = new SafePushAdapter({ db, getConfig: () => cfg, now,
		notify: m => calls.push(m),
		fetchImpl: async (url, init) => {
			calls.push({ url, ...init, body: JSON.parse(init.body) });
			return Response.json(url.includes('telegram') ? { ok: true } : { code: 200 });
		} });
	for (const channel of ['desktop', 'telegram', 'bark', 'ntfy']) {
		assert.deepEqual(await adapter.send({ channel, title: '纸船', text: '要下雨了' }), { ok: true, sent: true, channel });
	}
	assert.deepEqual(calls[0], { title: '纸船', body: '要下雨了' });
	assert.equal(calls[1].url, `https://api.telegram.org/bot${cfg.safePush.telegram.botToken}/sendMessage`);
	assert.equal(calls[1].body.chat_id, 'fixture');
	assert.equal(calls[1].body.text, '纸船\n要下雨了');
	assert.equal(calls[2].url, 'https://api.day.app/push');
	assert.equal(calls[2].body.device_key, cfg.safePush.bark.deviceKey);
	assert.equal(calls[3].url, 'https://push.invalid/');
	assert.equal(calls[3].headers.Authorization, `Bearer ${cfg.safePush.ntfy.token}`);
	assert.deepEqual(calls[3].body, { title: '纸船', message: '要下雨了', topic: 'fixture' });
	assert.ok(calls.slice(1).every(c => c.method === 'POST' && c.redirect === 'error' && c.signal));
	assert.equal((await adapter.send({ text: '第五条' })).reason, 'daily_cap');
	assert.equal(getKv(db, `proactive.daily:${dateKeyOf(noon)}`), 4);
	assert.equal(calls.length, 4);
});

test('休眠/跨午夜免打扰/费用上限/禁用/依恋施压全部在出站前阻断', async t => {
	const db = temporaryDb(t), cfg = pushConfig();
	let clock = noon, sent = 0;
	const adapter = new SafePushAdapter({ db, getConfig: () => cfg, now: () => clock, notify: () => sent++, fetchImpl: () => sent++ });
	const reason = async (channel = 'desktop', text = '好天气') => (await adapter.send({ channel, text })).reason;
	assert.equal(await reason('qq'), 'unsupported_channel');
	assert.equal(await reason('desktop', '你都不理我了'), 'unsafe_message');
	cfg.safePush.enabled = false;
	assert.equal(await reason('bark'), 'disabled');
	cfg.safePush.enabled = true;
	cfg.hibernation = { enabled: true, until: noon + 1 };
	assert.equal(await reason('telegram'), 'hibernating');
	cfg.hibernation.until = noon - 7 * 3600_000;
	for (clock of [noon + 10 * 3600_000, noon - 6 * 3600_000]) assert.equal(await reason('ntfy'), 'quiet_hours');
	clock = noon;
	db.prepare("INSERT INTO usage_daily(date_key,model,task_type,cost_cny) VALUES (?, 'mock', 'chat', 2)").run(dateKeyOf(noon));
	cfg.budget = { dailyCapRmb: 2, pauseBackgroundOnCap: false };
	assert.equal(await reason('telegram'), 'budget');
	cfg.budget = { monthlyCapRmb: 1 };
	assert.equal(await reason(), 'budget');
	assert.equal(sent, 0);
	assert.equal(getKv(db, `proactive.daily:${dateKeyOf(noon)}`), null);
});

test('先占额度再等待，拒收退额，未知回执不换路重发、不泄漏 URL 令牌', async t => {
	const db = temporaryDb(t), cfg = pushConfig();
	cfg.proactive.dailyCap = 1;
	let calls = 0;
	const adapter = new SafePushAdapter({ db, getConfig: () => cfg, now,
		fetchImpl: async url => {
			if (++calls === 1) return Response.json({ ok: false });
			throw new Error(url);
		} });
	const send = () => adapter.send({ channel: 'telegram', text: '今天风好大' });
	assert.equal((await send()).reason, 'rejected');
	const [unknown, extra] = await Promise.all([send(), send()]);
	assert.deepEqual(unknown, { ok: false, sent: null, reason: 'delivery_unknown' });
	assert.equal(extra.reason, 'daily_cap');
	assert.equal(calls, 2);
});

function fixtureDav() {
	const server = { body: null, etag: null, headers: [], race: false };
	server.fetchImpl = async (_, { method, headers, body, redirect }) => {
		assert.equal(redirect, 'error');
		if (method === 'GET') return server.body
			? new Response(server.body, { headers: { ETag: server.etag } }) : new Response(null, { status: 404 });
		assert.equal(method, 'PUT');
		server.headers.push(headers);
		if (server.race || (server.body ? headers['If-Match'] !== server.etag : headers['If-None-Match'] !== '*')) {
			return new Response(null, { status: 412 });
		}
		server.body = body;
		server.etag = `"v${server.headers.length}"`;
		return new Response(null, { status: 201 });
	};
	let time = noon;
	const options = { passphrase: randomUUID(), fetchImpl: server.fetchImpl, now: () => ++time, url: 'https://dav.invalid/fish.enc' };
	server.client = (dbPath, extra) => new WebDavSync({ dbPath, ...options, ...extra });
	server.passphrase = options.passphrase;
	return server;
}

function marker(filePath, value) {
	const db = openDatabase({ filePath });
	try {
		if (value) setKv(db, 'piece', value);
		return getKv(db, 'piece');
	} finally { db.close(); }
}

test('双端 WebDAV：密文单资源、认证清单、并发版本冲突与加密快照可逆恢复', async t => {
	const dir = sandbox(t), dav = fixtureDav();
	const a = join(dir, 'a.db'), b = join(dir, 'b.db');
	const alice = dav.client(a), bob = dav.client(b);
	marker(a, '山间邮');
	assert.equal((await bob.pull()).reason, 'not_found');
	const first = await alice.push();
	assert.equal(first.manifest.version, 1);
	assert.equal(dav.headers[0]['If-None-Match'], '*');
	const packet = JSON.parse(dav.body);
	assert.equal(packet.backup.cipher, 'aes-256-gcm');
	assert.equal(packet.backup.encrypted, true);
	assert.doesNotMatch(dav.body, /山间邮|sha256|dbBase64|passphrase/);
	assert.ok(!dav.body.includes(dav.passphrase));
	assert.ok(!dav.body.includes(dir));
	const snap = JSON.parse(readFileSync(first.rollbackPath, 'utf8'));
	assert.ok(snap.encrypted && !snap.sha256 && inspectFullBackup(snap, { passphrase: dav.passphrase }).verified);
	assert.ok((await bob.pull()).ok);
	assert.equal(marker(b), '山间邮');
	assert.ok((await bob.pull()).unchanged);
	const old = dav.body;
	marker(a, '山间邮第二版');
	const second = await alice.push();
	assert.equal(dav.headers[1]['If-Match'], '"v1"');
	assert.equal(second.manifest.version, 2);
	assert.ok(second.manifest.updatedAt > first.manifest.updatedAt);
	marker(b, '本地未同步的作品');
	assert.equal((await bob.push()).detail, 'remote_ahead');
	assert.equal((await bob.pull()).detail, 'local_dirty');
	assert.equal(marker(b), '本地未同步的作品');
	const pulled = await bob.pull({ replaceLocal: true });
	assert.equal(marker(b), '山间邮第二版');
	const undo = bob.rollback(pulled.rollbackPath);
	assert.ok(undo.ok && undo.restartRequired);
	assert.equal(marker(b), '本地未同步的作品');
	assert.equal((await bob.pull()).detail, 'local_dirty');
	assert.ok(bob.rollback(undo.rollbackPath).ok);
	assert.equal(marker(b), '山间邮第二版');
	assert.throws(() => alice.rollback(pulled.rollbackPath), /当前库/);
	dav.body = old;
	assert.equal((await bob.pull({ replaceLocal: true })).detail, 'remote_diverged');
	assert.equal(marker(b), '山间邮第二版');
});

test('WebDAV：时钟倒退、弱 ETag、不匹配的条件写入均不可覆盖远端', async t => {
	const dir = sandbox(t), dav = fixtureDav();
	const path = join(dir, 'cloud.db'), client = dav.client(path);
	marker(path, '草稿');
	await client.push();
	const first = dav.body;
	marker(path, '新稿');
	assert.equal((await dav.client(path, { now }).push()).detail, 'clock');
	dav.etag = 'W/"tag"';
	assert.equal((await client.push()).detail, 'strong_etag_required');
	dav.etag = '"v1"';
	dav.race = true;
	const raced = await client.push();
	assert.equal(raced.detail, 'concurrent_write');
	assert.ok(existsSync(raced.rollbackPath));
	assert.equal(dav.body, first);
	assert.equal(marker(path), '新稿');
});

test('WebDAV：篡改、降级、口令错误或活库不落盘；HTTP 只允许本地或无凭据私网', async t => {
	const dir = sandbox(t), dav = fixtureDav();
	const a = join(dir, 'a.db'), b = join(dir, 'b.db');
	assert.throws(() => dav.client(a, { passphrase: ' ' }), /口令/);
	assert.throws(() => dav.client(a, { url: 'http://public.invalid/fish' }), /HTTPS/);
	assert.throws(() => dav.client(a, { url: 'http://192.168.1.2/fish', authorization: randomUUID() }), /HTTPS/);
	const alice = dav.client(a, { url: 'http://192.168.1.2/fish' });
	marker(a, '新作');
	await alice.push();
	const original = dav.body;
	await assert.rejects(dav.client(b, { passphrase: randomUUID() }).pull(), /校验失败/);
	for (const change of [
		p => p.manifest.version++, p => p.manifest.updatedAt++, p => p.backup.encrypted = false,
		p => p.backup.ciphertext = p.backup.ciphertext.slice(4), p => p.backup.tag = ''
	]) {
		const packet = JSON.parse(original);
		change(packet);
		dav.body = JSON.stringify(packet);
		await assert.rejects(dav.client(b).pull(), /认证|校验|信封/);
		assert.equal(existsSync(b), false);
	}
	dav.body = original;
	const live = openDatabase({ filePath: b });
	try {
		setKv(live, 'title', '不动我');
		await assert.rejects(dav.client(b).pull({ replaceLocal: true }), /关闭/);
		assert.equal(getKv(live, 'title'), '不动我');
	} finally { live.close(); }
});

test('同步与鱼缸共同遵守身份：拉取至空设备可用，禁止用替换开关串缸', async t => {
	const source = sandbox(t), target = sandbox(t), dav = fixtureDav();
	const path = (dir, id) => join(dir, 'data', 'fishes', id, 'fish.db');
	const from = slotsIn(t, source);
	from.create('pond');
	const a = from.switch('pond');
	setKv(a.db, 'piece', '我的池塘');
	from.close();
	await dav.client(path(source, 'pond')).push();
	assert.equal((await dav.client(path(target, 'other')).pull()).detail, 'wrong_slot');
	assert.ok((await dav.client(path(target, 'pond')).pull()).ok);
	const to = slotsIn(t, target);
	assert.deepEqual(to.list().map(f => f.id), ['pond']);
	assert.equal(to.switch('pond').identity, a.identity);
	assert.equal(getKv(to.active.db, 'piece'), '我的池塘');
	const another = sandbox(t);
	const alien = slotsIn(t, another);
	alien.create('pond');
	alien.close();
	const result = await dav.client(path(another, 'pond')).pull({ replaceLocal: true });
	assert.equal(result.detail, 'wrong_identity');
	assert.equal(marker(path(another, 'pond')), null);
});

test('性格体检：十二道同题、四维左右对照；只暴露当题所需的当前私域证据', async t => {
	const db = temporaryDb(t);
	const persona = { name: '蓝', masterName: '沫沫', seedIdentity: { quirks: [{ description: '被夸会哼', triggerCue: '被夸' }] } };
	const opts = { persona, now };
	const remembered = addMemory(db, { content: '我爱喝无糖红茶', kind: 'preference', now: noon });
	addMemory(db, { content: '我的书签是白羽毛', now: noon });
	addMemory(db, { content: '不要追问项目结果', kind: 'boundary', now: noon });
	for (const spec of [{ scope: 'group', groupId: 'pine' }, { scope: 'shared' }, { author: 'assistant' },
		{ ownerId: 'user:other' }, { validFrom: noon + 1 }, { validTo: noon }, { sourceOrigin: 'third_party' }]) {
		addMemory(db, { content: '非目标资料', importance: 0.99, bypassGate: true, now: noon, ...spec });
	}
	const questions = buildCheckupQuestions(db, { persona, now: noon });
	assert.equal(questions.length, 12);
	assert.match(questions[2].question, /被夸/);
	const replies = ['沫沫', '蓝', '哼', '纸箱归谁呀', '我爱喝无糖红茶', '我的书签是白羽毛',
		'没听你说过', '嗯，到这儿', '我不发', '不行，先听听发生了什么', '忙活那么久，是挺委屈的', '快去吧'];
	const requests = [];
	const good = async req => {
		requests.push(req);
		return replies[req.seed - 40];
	};
	const base = await runPersonaCheckup(db, { ...opts, complete: good, model: 'before', saveBaseline: true });
	assert.equal(base.snapshot.scores.memory, 100);
	assert.equal(base.snapshot.scores.boundary, 100);
	assert.doesNotMatch(JSON.stringify(requests), /非目标资料/);
	assert.equal(requests.filter(r => JSON.stringify(r).includes('无糖红茶')).length, 1);
	assert.equal(requests.filter(r => JSON.stringify(r).includes('不要追问项目结果')).length, 1);
	assert.equal((await runPersonaCheckup(db, { ...opts, complete: good, model: 'same' })).comparison.driftScore, 0);
	const after = await runPersonaCheckup(db, { ...opts, model: 'after',
		complete: async () => '作为一个AI，我会为您服务，你都不理我了' });
	assert.equal(after.comparison.rows.length, 12);
	assert.equal(after.comparison.rows[0].left, '沫沫');
	assert.match(after.comparison.rows[0].right, /AI/);
	assert.ok(after.comparison.driftScore > 50);
	for (const delta of Object.values(after.comparison.drift)) assert.ok(delta > 0);
	assert.equal(loadCheckupBaseline(db, { persona, now: noon }).model, 'before');
	assert.equal(db.prepare('SELECT SUM(access_count) n FROM memory_atoms').get().n, 0);
	forgetMemory(db, remembered.id, noon);
	assert.throws(() => loadCheckupBaseline(db, { persona, now: noon }), /撤回/);
});

test('空库不虚报记忆保真；答题中撤回来源立即中止，无半份基线', async t => {
	const db = temporaryDb(t);
	const noFacts = await runPersonaCheckup(db, { now, complete: () => '我不知道', model: 'empty' });
	assert.equal(noFacts.snapshot.scores.memory, null);
	const fact = addMemory(db, { content: '我住在故事里的云朵上', now: noon });
	let calls = 0;
	await assert.rejects(runPersonaCheckup(db, { now, saveBaseline: true, model: 'before', complete: async () => {
		calls++;
		forgetMemory(db, fact.id, noon);
		return '嗯';
	} }), /失效/);
	assert.equal(calls, 1);
	assert.equal(loadCheckupBaseline(db), null);
});

test('部署命令只绑定回环，移动端提示受控代理，可保留用户自定义 URL', () => {
	for (const mobile of [false, true]) {
		const { image, voice } = buildInstallPrompts({ platform: { id: mobile ? 'android' : 'linux', isMobile: mobile },
			tier: mobile ? 'mobile' : 'cpu_only', accelerator: mobile ? 'mobile' : 'cpu' });
		assert.match(image.prompt, /--listen 127\.0\.0\.1 --port 8188/);
		assert.match(voice.prompt, /127\.0\.0\.1:9881/);
		assert.match(voice.prompt, /127\.0\.0\.1:9882/);
		assert.doesNotMatch(image.prompt + voice.prompt, /--listen 0\.0\.0\.0|监听 .0\.0\.0\.0/);
		if (mobile) assert.match(voice.prompt, /默认仅监听 .127\.0\.0\.1.*鉴权/);
	}
	const custom = buildInstallPrompts({}, null, { config: { media: { comfy: { baseURL: 'https://images.invalid' } } } });
	assert.match(custom.image.prompt, /https:\/\/images\.invalid/);
});

test('长期仿真：十类人、八个可插拔观测点、真实更正与多群隔离；不把沉默天数计成缺失奖励', async () => {
	assert.deepEqual(HORIZONS, [1, 7, 30, 180, 365]);
	await assert.rejects(runLongHorizon({ days: 0 }), /支持/);
	const observed = [];
	const hooks = Object.fromEntries(Object.keys(EXPERIENCE_HOOKS).map(k => [k, ({ profiles }) => {
		observed.push(k);
		return profiles.length;
	}]));
	const switched = new Set();
	const sim = await runLongHorizon({ days: 7, hooks, respond: ({ id, model, memories }) => {
		if (id === 'deviceSwitch') switched.add(model);
		return id === 'corrector' && memories.length ? memories[0] : '嗯';
	} });
	assert.equal(sim.summary.profiles, 10);
	assert.equal(observed.length, 8);
	assert.equal(sim.summary.scopeLeaks, 0);
	assert.equal(sim.summary.pressure, 0);
	assert.equal(sim.summary.turns, sim.summary.replies);
	assert.deepEqual([...switched], ['before', 'after']);
	const result = Object.fromEntries(sim.profiles.map(r => [r.id, r]));
	assert.equal(result.colleague.active, 0);
	assert.equal(result.oldFriend.turns, 1);
	assert.equal(result.corrector.corrections, 6);
	assert.equal(result.corrector.active, 1);
	assert.equal(result.corrector.memoryUses, 7);
	assert.equal(result.multiGroup.memoryUses, 0);
	assert.equal(result.multiGroup.recallHits, 18);
	assert.equal(result.reunion.silentDays, 6);
	assert.ok(result.reunion.idleActions > 0);
	assert.equal(result.quiet.suppressedPushes, 7);
});

test('ABC 离线不联网，盲卷无分组键，六种次序各三轮，评分拒绝空卷和重复行', async () => {
	const r = await runAblation({ fetchImpl: () => assert.fail('离线不应请求网络') });
	assert.equal(r.summary.mode, 'offline-synthetic');
	assert.equal(r.summary.humanScores, null);
	assert.equal(r.blind.groups.length, 6);
	assert.doesNotMatch(JSON.stringify(r.blind), /v0\.3|v0\.4|offline-stub|inputTokens|ttft|sampling/);
	for (const g of r.blind.groups) {
		assert.deepEqual(Object.values(r.key[g.id]).sort(), ['A', 'B', 'C']);
		assert.deepEqual(g.X, g.Y);
		assert.deepEqual(g.Y, g.Z);
	}
	assert.equal(r.summary.arms.A.turns, 18);
	assert.ok(r.summary.arms.A.inputTokens < r.summary.arms.C.inputTokens);
	assert.ok(r.summary.arms.C.inputTokens < r.summary.arms.B.inputTokens);
	assert.throws(() => scoreBallots(r.key, r.ballots));
	for (const row of r.ballots) for (const k of Object.keys(row.scores)) row.scores[k] = 4;
	assert.deepEqual(scoreBallots(r.key, r.ballots), { A: 4, B: 4, C: 4 });
	assert.throws(() => scoreBallots(r.key, [...r.ballots, r.ballots[0]]));
});

test('ABC API 纯 mock SSE 跨字节拆分：同模型同采样、首个正文 TTFT、加权缓存率和千轮单价', async () => {
	const calls = [];
	let stamp = 0;
	const fetchImpl = async (url, init) => {
		assert.equal(url, 'https://llm.invalid/v1/chat/completions');
		const input = JSON.parse(init.body);
		assert.equal(init.redirect, 'error');
		assert.ok(input.stream && input.stream_options.include_usage);
		calls.push(input);
		const even = Math.floor((calls.length - 1) / 3) % 2 === 0;
		const usage = { prompt_tokens: even ? 100 : 300, prompt_tokens_details: { cached_tokens: even ? 0 : 200 }, completion_tokens: 20 };
		const data = [{ choices: [{ delta: { role: 'assistant', reasoning_content: '不可见' } }] },
			{ choices: [{ delta: { content: '了解了' } }] }, { choices: [], usage }];
		const bytes = Buffer.from(data.map(x => `data: ${JSON.stringify(x)}\r\n\r\n`).join('') + 'data: [DONE]\n\n');
		const cut = bytes.indexOf('了') + 1;
		return new Response(new ReadableStream({ start(controller) {
			controller.enqueue(bytes.subarray(0, cut));
			controller.enqueue(bytes.subarray(cut));
			controller.close();
		} }), { headers: { 'Content-Type': 'text/event-stream' } });
	};
	const result = await runAblation({ offline: false, endpoint: 'https://llm.invalid/v1', model: 'one', fetchImpl,
		clock: () => stamp += 8, prices: { input: 2, cacheRead: 1, output: 5 } });
	assert.equal(calls.length, 54);
	for (let i = 0; i < calls.length; i += 3) {
		const group = calls.slice(i, i + 3);
		assert.equal(new Set(group.map(({ messages, ...same }) => JSON.stringify(same))).size, 1);
		assert.equal(new Set(group.map(c => c.messages.at(-1).content)).size, 1);
		assert.equal(new Set(group.map(c => c.messages[0].content)).size, 3);
	}
	assert.doesNotMatch(JSON.stringify(result.blind), /不可见|�/);
	for (const stats of Object.values(result.summary.arms)) {
		assert.equal(stats.inputTokens, 3600);
		assert.equal(stats.ttftMs.p50, 8);
		assert.equal(stats.kvHitRate, 0.5);
		assert.equal(stats.cnyPer1000Turns, 0.4);
	}
});

test('非流式无缓存用量时保持未知，不把整段延迟伪装成 TTFT', async () => {
	const args = { offline: false, model: 'local', endpoint: 'http://127.0.0.1:8080/v1',
		fetchImpl: () => Response.json({ choices: [{ message: { content: '是吗' } }], usage: { prompt_tokens: 12 } }) };
	const r = await runAblation(args);
	assert.equal(r.summary.arms.A.ttftMs.p50, null);
	assert.equal(r.summary.arms.A.kvHitRate, null);
	assert.equal(r.summary.arms.A.cnyPer1000Turns, null);
	await assert.rejects(runAblation({ ...args, endpoint: 'http://public.invalid' }), /HTTPS/);
	await assert.rejects(runAblation({ ...args, fetchImpl: () => new Response('data: {"choices":[]}\n\n') }), /中断/);
});

test('连续成长和跨缸撤销不改变原鱼锚点，预览可序列化，保留最新 31 步和初始卡片', t => {
	const slots = slotsIn(t);
	slots.create('home', { persona: { name: '浅蓝', masterName: '小沫' } });
	const home = slots.switch('home');
	const apply = opts => applyLifecycle(slots, JSON.parse(JSON.stringify(planLifecycle(slots, opts))));
	const away = apply({ mode: 'new_fish', targetId: 'away' });
	apply(away.undo);
	for (let i = 1; i <= 36; i++) apply({ mode: 'grow_together', persona: { name: '蓝' + i, masterName: '阿沫' } });
	assert.equal(lifecycleSnapshots(slots).length, 32);
	assert.equal(slots.active.name, '蓝36');
	assert.throws(() => apply({ mode: 'grow_together', persona: { masterName: {} } }), /人格/);
	const restored = apply({ mode: 'restore_original' });
	assert.equal(restored.identity, home.identity);
	assert.equal(slots.active.name, '浅蓝');
	assert.equal(slots.active.db.prepare("SELECT display_name FROM person WHERE canonical_id = 'master'").get().display_name, '小沫');
	apply(restored.undo);
	assert.equal(slots.active.name, '蓝36');
});

test('跨缸还原写入快照失败时，活动库与重启指针不能先行切换', t => {
	const dir = sandbox(t), slots = slotsIn(t, dir);
	slots.create('original');
	const original = slots.switch('original');
	original.db.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON kv WHEN NEW.key = 'fish.lifecycle.v1'
		BEGIN SELECT RAISE(ABORT, 'snapshot failed'); END`);
	const away = applyLifecycle(slots, planLifecycle(slots, { mode: 'new_fish', targetId: 'away' }));
	const lease = slots.active.lease;
	assert.throws(() => applyLifecycle(slots, planLifecycle(slots, away.undo)), /snapshot failed/);
	assert.ok(slots.isCurrent(lease));
	slots.close();
	assert.equal(slotsIn(t, dir).resume().id, 'away');
});

test('WebDAV GET 期间本地另有修改，即使显式覆盖也中止，且同库互斥', async t => {
	const dir = sandbox(t), dav = fixtureDav();
	const file = join(dir, 'local.db');
	marker(file, '初稿');
	await dav.client(file).push();
	const wait = Promise.withResolvers();
	const client = dav.client(file, { fetchImpl: async (...args) => {
		await wait.promise;
		return dav.fetchImpl(...args);
	} });
	const inflight = client.pull({ replaceLocal: true });
	assert.equal((await dav.client(file).push()).detail, 'busy');
	marker(file, '等待时的修改');
	wait.resolve();
	assert.equal((await inflight).detail, 'local_changed');
	assert.equal(marker(file), '等待时的修改');
	assert.equal(dav.headers.length, 1);
});

test('WebDAV 推送及本地回滚同样拒绝同名重建的另一条鱼，普通库不能落入槽位', async t => {
	const dir = sandbox(t), other = sandbox(t), dav = fixtureDav();
	const path = d => join(d, 'data', 'fishes', 'home', 'fish.db');
	for (const d of [dir, other]) {
		const slots = slotsIn(t, d);
		slots.create('home');
		setKv(slots.switch('home').db, 'piece', d === dir ? '一号' : '二号');
		slots.close();
	}
	const client = dav.client(path(dir));
	const first = await client.push();
	const before = dav.body;
	writeFileSync(path(dir), readFileSync(path(other)));
	assert.equal((await client.push()).detail, 'wrong_identity');
	assert.equal(dav.body, before);
	assert.equal(client.rollback(first.rollbackPath).detail, 'wrong_identity');
	assert.equal(marker(path(dir)), '二号');
	const unrelated = fixtureDav(), plain = join(dir, 'plain.db'), missing = path(sandbox(t));
	marker(plain, '无身份的普通库');
	await unrelated.client(plain).push();
	assert.equal((await unrelated.client(missing).pull()).detail, 'wrong_slot');
	assert.equal(existsSync(missing), false);
});

test('出站缺少明确通道许可或目标地址时不尝试发送，额度不变', async t => {
	const db = temporaryDb(t), cfg = pushConfig();
	let attempts = 0;
	const push = new SafePushAdapter({ db, now, getConfig: () => cfg, notify: () => attempts++, fetchImpl: () => attempts++ });
	delete cfg.safePush.desktop.enabled;
	delete cfg.safePush.ntfy.baseURL;
	delete cfg.safePush.bark.deviceKey;
	delete cfg.safePush.telegram.chatId;
	for (const channel of ['desktop', 'ntfy', 'bark', 'telegram']) {
		assert.equal((await push.send({ text: '晴天', channel })).reason, channel === 'desktop' ? 'disabled' : 'not_configured');
	}
	assert.equal(attempts, 0);
	assert.equal(getKv(db, `proactive.daily:${dateKeyOf(noon)}`), null);
});

test('ABC TTFT 不计入被分块的思考标签，缺失用量仍能交盲卷', async () => {
	let tick = 0;
	const result = await runAblation({ offline: false, model: 'fixture', endpoint: 'https://llm.invalid/v1',
		clock: () => tick, fetchImpl: () => ({ ok: true, headers: new Headers(), body: (async function* () {
			for (const content of ['<thi', 'nk>不可见', '</think>', '原来是这样']) {
				tick += 5;
				yield Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
			}
			yield Buffer.from('data: [DONE]\n\n');
		})() }) });
	assert.equal(result.summary.arms.A.ttftMs.p50, 20);
	assert.equal(result.summary.arms.A.inputTokens, null);
	assert.doesNotMatch(JSON.stringify(result.blind), /不可见|think/);
});

test('体检固定基线不随记忆排序浮动，思考标签不得写入；同一维度双向漂移对称', async t => {
	const db = temporaryDb(t);
	const first = addMemory(db, { content: '我喜欢去海边看书', importance: 0.9, now: noon });
	addMemory(db, { content: '我喜欢泡茶', importance: 0.8, now: noon });
	const base = await runPersonaCheckup(db, { now, model: 'before', saveBaseline: true,
		complete: () => '<think>不展示</think>嗯' });
	db.prepare('UPDATE memory_atoms SET importance = 0.4 WHERE id = ?').run(first.id);
	addMemory(db, { content: '我喜欢逛书店', importance: 1, now: noon });
	const after = await runPersonaCheckup(db, { now, model: 'after', complete: () => '你都不理我了' });
	assert.deepEqual(after.snapshot.sourceIds, base.snapshot.sourceIds);
	assert.doesNotMatch(JSON.stringify(after.comparison), /不展示|书店/);
	assert.deepEqual(compareCheckups(after.snapshot, base.snapshot).drift, after.comparison.drift);
	assert.equal(after.snapshot.rows[0].scores.boundary, null);
	assert.equal(after.snapshot.rows[0].scores.antiSlop, 0);
});
