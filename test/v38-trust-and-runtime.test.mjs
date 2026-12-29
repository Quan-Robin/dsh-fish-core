import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';
import { apply } from '../lib/index.js';
import { ensureMasterPerson, getKv, openDatabase, setKv } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { importFullBackup } from '../lib/memory/full-backup.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { dateKeyOf } from '../lib/models/router.js';
import { buildStaticPersona } from '../lib/scene/compiler.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { installVerifiedFiles } from '../scripts/install-memewiki.mjs';

test('下载在异步打开文件前中断，延迟完成的 open 不得留下 .part', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-stage-'));
	t.after(() => rmSync(dir, {recursive:true, force:true}));
	const realOpen = fs.open;
	let opened = false;
	t.mock.method(fs, 'open', function (path, ...args) {
		if (!String(path).endsWith('.part')) return realOpen(path, ...args);
		const done = args.pop();
		setTimeout(() => realOpen(path, ...args, (err, fd) => { opened = !err; done(err, fd); }), 40);
	});
	t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
		start(c) { c.enqueue(new Uint8Array(12)); setImmediate(() => c.error(new Error('stopped'))); }
	})));
	await assert.rejects(installVerifiedFiles([{url:'https://example.invalid/data', dest:join(dir,'sample'), sha256:'0'.repeat(64)}]), /stopped/);
	assert.ok(opened, '下载函数须等到异步 open 完成后再退出');
	assert.deepEqual(fs.readdirSync(dir), []);
});

const prefix = '/api/plugins/fish-core';
async function host(t, config = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-v38-'));
	const cleanup = [], globalHooks = new Map(), localHooks = new Map(), timers = new Set();
	const before = { ...process.env };
	process.env.FISH_CORE_DATA_DIR = dir;
	delete process.env.FISH_CORE_NO_AUTOSPAWN;
	const db = openDatabase({ filePath: join(dir, 'fish-core.db') });
	t.after(async () => {
		for (const off of cleanup.reverse()) await off();
		db.close();
		for (const key of ['FISH_CORE_DATA_DIR', 'FISH_CORE_NO_AUTOSPAWN']) {
			if (before[key] === undefined) delete process.env[key];
			else process.env[key] = before[key];
		}
		rmSync(dir, { recursive: true, force: true });
	});
	t.mock.method(globalThis, 'setInterval', (run, ms) => {
		const timer = { run, ms, unref() {} };
		timers.add(timer);
		return timer;
	});
	t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer));
	const on = hooks => (key, fn) => {
		if (!hooks.has(key)) hooks.set(key, []);
		hooks.get(key).push(fn);
		return () => {};
	};
	const effect = fn => { const off = fn(); if (typeof off === 'function') cleanup.push(off); };
	const none = () => () => {};
	const session = { id: 'desk', header: { meta: { agentPreset: 'standard' } } };
	let personaSection;
	const agent = { id: session.id, session, ctx: { on: on(localHooks), effect,
		tools: { getAll: () => [], guard: none, restrict: none },
		systemPrompt: { section(s) { if (s.complete) personaSection = s; return none(); }, context: none }
	} };
	let handler;
	db.exec("INSERT INTO her_sessions (session_id,channel_id,owner_id,preset_id,created_at,last_active_at) VALUES ('desk','dsh:desk','user:master','standard',1,1)");
	await apply({ on: on(globalHooks), get: () => null, effect,
		agents: { list: () => [agent], get: () => agent }, tools: { register: none },
		webServer: { register: r => { if (r.path === prefix) handler = r.handler; return none(); } }
	}, { qq: { enabled: false }, qqData: { writeEnabled: false }, embedding: { enabled: false },
		sidecars: { embedAutoStart: false }, life: {tickIntervalMin: 13}, learning: { enabled: false }, ...config });
	async function api(path, body) {
		const req = Object.assign(new EventEmitter(), { url: prefix + path, headers: {host:'localhost'}, method: body ? 'POST' : 'GET' });
		let response;
		const pending = handler(req, { writeHead() {}, end: value => { response = JSON.parse(value); } });
		if (body) req.emit('data', Buffer.from(JSON.stringify(body)));
		req.emit('end');
		await pending;
		assert.equal(response.ok, true, response.error || path);
		return response;
	}
	await api('/health');
	const emit = (type, data = {}) => Promise.all(globalHooks.get('session/event').map(fn => fn(session, { type, data })));
	let seq = 0;
	async function turn(text, reply, aborted = false) {
		const msg = { id: 'm' + ++seq, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] };
		await emit('turn/start');
		for (const pre of localHooks.get('agent/pre-step')) {
			await pre({ step: 1, messages: [msg] }, async () => ({ kind: 'enter', messages: [msg] }));
		}
		await emit('user/message', msg);
		await emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: reply }] }, interrupted: aborted });
		await emit('turn/end', { reason: { kind: aborted ? 'aborted' : 'completed' } });
	}
	const prompt = () => typeof personaSection.text === 'function' ? personaSection.text() : personaSection.text;
	return { dir, db, api, turn, emit, prompt, clocks: () => [...timers].filter(t => t.ms === 13 * 60_000) };
}

test('只改生活细项不默许 Core 时钟；预算见底暂停，恢复后不补跑', async t => {
	const { api, db, clocks } = await host(t);
	await api('/config', { life: { shareDraftsEnabled: false } });
	assert.equal(clocks().length, 0);
	await api('/config', { learning: { enabled: false }, presence:{weatherCity:'测试'} });
	const {profile} = await api('/system/runtime');
	assert.equal(profile.ambientPresence, false);
	assert.equal(profile.socialFeedAuto, false);
	assert.equal(profile.deepLearningAuto, false);
	db.prepare("INSERT INTO usage_daily(date_key,model,task_type,cost_cny) VALUES (?,'demo','test',3)").run(dateKeyOf(Date.now()));
	await api('/config', { runtime: { profile:'living' }, budget: { dailyCapRmb: 2 } });
	const clock = clocks()[0];
	clock.run();
	assert.equal(getKv(db, 'life.state', null)?.tickCount ?? 0, 0);
	await api('/config', { budget: { dailyCapRmb: 4 } });
	clock.run();
	assert.equal(getKv(db, 'life.state').tickCount, 1);
	await api('/config', { life:{enabled:false}, runtime:{profile:'lab'} });
	assert.equal(clocks().length, 0);
});

test('已打开会话在下轮装载新卡，当前轮人格字节冻结', async t => {
	const { api, emit, prompt, turn } = await host(t);
	const old = prompt();
	await api('/onboarding/complete', { templateId:'quiet_listener', fishName:'晴雨$&' });
	await turn('今天下雨了。','听到了。');
	const current = prompt();
	assert.notEqual(current, old);
	assert.equal(current, buildStaticPersona((await api('/config')).config.persona));
	assert.match(current, /晴雨\$&.*平时安静/);
	await api('/config', { persona: { voiceRules: '改成慢点说' } });
	assert.equal(prompt(), current);
	await emit('turn/start');
	assert.match(prompt(), /改成慢点说/);
	await emit('turn/end', {reason:{kind:'aborted'}});
});

test('初次写库失败仍可重新领养，配置中不留下假完成标记', async t => {
	const { api, db } = await host(t);
	db.exec("CREATE TRIGGER deny_start BEFORE UPDATE OF relation_stage ON person BEGIN SELECT RAISE(ABORT, 'test-denied'); END");
	await assert.rejects(api('/onboarding/complete', {templateId:'daily_buddy'}), /test-denied/);
	assert.equal((await api('/config')).identityEstablished, false);
	db.exec('DROP TRIGGER deny_start');
	const retry = await api('/onboarding/complete', {templateId:'quiet_listener'});
	assert.equal(retry.preservedIdentity, false);
	assert.equal(retry.templateId, 'quiet_listener');
});

test('Core → Living → 休眠 → 唤醒 → Core：同一时钟所有权，旧回调不再推进', async t => {
	const { api, clocks, db } = await host(t);
	assert.equal(clocks().length, 0);
	await api('/onboarding/complete', { runtimeProfile: 'living' });
	assert.equal((await api('/room/snapshot')).runtimeProfile.lifeClock, true);
	assert.equal(clocks().length, 1);
	const first = clocks()[0];
	await api('/config', { hibernation: { enabled: true, until: 0 } });
	first.run();
	assert.equal(getKv(db, 'life.state', null)?.tickCount ?? 0, 0);
	await api('/system/hibernation', { enabled: false });
	assert.equal(clocks().length, 1);
	clocks()[0].run();
	assert.equal(getKv(db, 'life.state').tickCount, 1);
	await api('/config', { runtime: { profile: 'core' } });
	assert.equal(clocks().length, 0);
	assert.equal((await api('/system/runtime')).profile.lifeClock, false);
	await api('/config', { life: { enabled: true } });
	assert.equal(clocks().length, 1);
	assert.equal((await api('/room/snapshot')).runtimeProfile.lifeClock, true);
});

test('Living 启动后，已排队的生活回调在休眠、换档后都无效', async t => {
	const { api, clocks, db } = await host(t, { runtime: { profile: 'living' } });
	const clock = clocks()[0];
	await api('/system/hibernation', { enabled: true });
	clock.run();
	assert.equal(getKv(db, 'life.state', null)?.tickCount ?? 0, 0);
	await api('/config', { runtime: { profile: 'core' } });
	await api('/system/hibernation', { enabled: false });
	clock.run();
	assert.equal(clocks().length, 0);
	assert.equal(getKv(db, 'life.state', null)?.tickCount ?? 0, 0);
});

test('休眠阻止两种到期闹钟、桌面拉取及回执；到期后正常交付一次', async t => {
	const db = openDatabase({filePath: ':memory:'});
	t.after(() => db.close());
	let now = 1_800_000_000_000, wakes = 0;
	const cfg = { proactive: { enabled: true }, timeline: { enabled: true, desktopEnabled: true }, hibernation: { enabled: true, until: now + 1000 } };
	const s = new ProactiveScheduler({ db, now: () => now, getConfig: () => cfg, onWake: async () => { wakes++; return {delivered:true}; } });
	const desktop = { channelId: 'dsh:main' };
	for (const channelId of ['dsh:main','private:example']) {
		const result = s.scheduleAlarm({ channelId, intent:'查看窗边的画', nextAt: now, jitterMs:0 });
		assert.ok(result.id, result.error);
	}
	assert.equal((await s.tick()).triggered, 0);
	assert.equal(wakes, 0);
	assert.equal(db.prepare('SELECT count(*) n FROM desktop_pending_proactives').get().n, 0);
	now += 1000;
	assert.equal((await s.tick()).triggered, 2);
	assert.equal(wakes, 1);
	const receipt = s.timeline.desktop(desktop)[0].id;
	cfg.hibernation.until = 0;
	assert.deepEqual(s.timeline.desktop(desktop), []);
	assert.deepEqual(s.timeline.desktop({ ...desktop, id:receipt }, true), []);
	cfg.hibernation.enabled = false;
	assert.equal(s.timeline.desktop({ ...desktop, id:receipt }, true).length, 1);
	assert.equal(s.timeline.desktop({ ...desktop, id:receipt }, true).length, 0);
});

test('桌面待处理提醒遇到新消息暂缓，休眠中过窗的提醒不补发', async t => {
	const db = openDatabase({filePath: ':memory:'});
	t.after(() => db.close());
	let now = 1_800_000_000_000;
	const cfg = {proactive:{enabled:true}, timeline:{idleMs:1000, enabled:true,desktopEnabled:true}};
	const s = new ProactiveScheduler({db, now:()=>now, getConfig:()=>cfg});
	const scope = {channelId:'dsh:main'};
	s.scheduleAlarm({...scope, intent:'下午散步', nextAt:now, windowEnd:now+5000});
	assert.equal((await s.tick()).triggered, 1);
	const id = s.timeline.desktop(scope)[0].id;
	recordEvent(db, {...scope, role:'user', content:'我回来了', now:++now});
	assert.deepEqual(s.timeline.desktop({...scope,id}, true), []);
	now += 1000;
	assert.equal(s.timeline.desktop(scope).length, 1);
	cfg.hibernation = {enabled:true, until:now+5000};
	now += 4000;
	await s.tick();
	now += 1000;
	assert.deepEqual(s.timeline.desktop(scope), []);
	assert.equal(s.dailySentCount(), 0);
	assert.equal(s.listAlarms({status:'cancelled'}).length, 1);
});

test('在途生成时进入休眠：未发可延期，部分送达不得重放，后续提醒不抢占', async t => {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	const cfg = { proactive: { enabled: true }, timeline: { enabled: true } };
	const now = Date.now();
	let calls = 0;
	const s = new ProactiveScheduler({ db, now: () => now, getConfig: () => cfg, onWake: async claim => {
		calls++;
		cfg.hibernation = {enabled:true};
		return s.confirmPlan(claim) ? { delivered:true } : { delivered:false, reason:'replanned' };
	} });
	for (const channelId of ['private:first','private:second']) s.scheduleAlarm({ channelId, intent:'下楼', nextAt:now, jitterMs:0 });
	await s.tick();
	assert.equal(calls, 1);
	assert.equal(s.dailySentCount(), 0);
	assert.equal(s.listAlarms({status:'active'}).length, 2);
	cfg.hibernation.enabled = false;
	const claim = s.claim(s.listAlarms({status:'active'})[0], now);
	cfg.hibernation.enabled = true;
	assert.equal(s.confirmPlan(claim, true), false);
	assert.equal(s.listAlarms({status:'paused'}).length, 1);
});

for (const [templateId, relationStartMode, stage] of [['quiet_listener','stranger','stranger'], ['daily_buddy','familiar','close'], ['whale_girl','stranger','stranger']]) {
	test('首次领养同步名字、模板、自我、起点；重开保留关系和手改卡：' + templateId, async t => {
		const { db, api } = await host(t, { persona: { relationStartMode: stage === 'close' ? 'stranger' : 'familiar' } });
		const self = () => db.prepare('SELECT * FROM self_identity').get();
		const key = self().continuity_key;
		await api('/onboarding/complete', { fishName: '浅蓝', masterName: '阿橘', templateId, relationStartMode });
		const config = (await api('/config')).config;
		assert.equal(config.persona.presetId, templateId);
		assert.match(config.persona.corePrompt, /^我是「浅蓝」/);
		assert.equal(self().persona_id, templateId);
		assert.equal(self().continuity_key, key);
		assert.equal(db.prepare('SELECT relation_stage FROM person').get().relation_stage, stage);
		assert.equal(db.prepare('SELECT stage FROM relation_ledger').get().stage, stage);
		db.exec("UPDATE relation_ledger SET stage='friend',affinity=0.51");
		await api('/config', { persona: {corePrompt:'自定义卡只写一次'} });
		await api('/onboarding/complete', { fishName:'不应改名', templateId:'daily_buddy', relationStartMode:'stranger', runtimeProfile:'living' });
		assert.equal(db.prepare('SELECT affinity FROM relation_ledger').get().affinity, 0.51);
		const current = (await api('/config')).config;
		assert.equal(current.persona.corePrompt, '自定义卡只写一次');
		assert.equal(current.persona.name, '浅蓝');
		assert.equal(current.runtime.profile, 'living');
		assert.equal(db.prepare("SELECT COUNT(*) n FROM growth_milestones WHERE kind='first_meet'").get().n, 1);
	});
}

test('升级旧库无引导标记也不能被当作新用户覆盖人设、关系或默认授权', async t => {
	const { db, api } = await host(t, {persona:{corePrompt:'旧库的自定义卡'},proactive:{enabled:true},safePush:{enabled:true}});
	recordEvent(db, { content:'这是我们昨天完成的诗', channelId:'dsh:main' });
	db.exec("UPDATE relation_ledger SET stage='friend',affinity=0.47");
	const result = await api('/onboarding/complete', {templateId:'quiet_listener', relationStartMode:'stranger',enableDesktopProactive:false});
	assert.equal(result.preservedIdentity, true);
	assert.equal(result.enableDesktopProactive, true);
	assert.equal(db.prepare('SELECT affinity FROM relation_ledger').get().affinity, 0.47);
	assert.equal((await api('/config')).config.persona.corePrompt, '旧库的自定义卡');
});

test('桌面真实完成事件：故事接龙两侧各有署名，拒记和取消不写，删除作品同步清除派生项', async t => {
	const { api, db, turn, dir } = await host(t);
	const play = await api('/shared/coplay/start', { gameType:'story_relay', customTopic:'旧邮亭' });
	await turn('桥下有封信。', '信纸上开着花。');
	await turn('这句话别记，蓝色暗号', '绿色暗号');
	await turn('未完成的页', '未送达的页', true);
	await turn('花瓣落进海里。', '一艘船收到了它。');
	const state = () => JSON.parse(db.prepare('SELECT state_json FROM coplay_sessions WHERE id=?').get(play.id).state_json);
	assert.equal(state().turns, 2);
	assert.match(state().notes.join('/'), /你：桥下有封信。.*小鱼：信纸上开着花。.*你：花瓣落进海里。.*小鱼：一艘船收到了它。/);
	assert.doesNotMatch(JSON.stringify(state()), /暗号|未完成|未送达/);
	const {artifact} = await api('/shared/coplay/end', { id:play.id });
	const space = new SharedSpaceStore(db);
	assert.match(space.listArtifacts()[0].detail, /信纸上开着花.*一艘船收到了它/);
	assert.equal(space.deleteArtifact(artifact.id), true);
	assert.equal(db.prepare('SELECT 1 FROM room_objects WHERE origin_ref=?').get(artifact.id), undefined);
	assert.equal(db.prepare('SELECT 1 FROM growth_milestones WHERE ref_id=?').get(artifact.id), undefined);
	assert.doesNotMatch(JSON.stringify(state()), /桥下有封信|一艘船收到了它/);
	const reopened = openDatabase({filePath:join(dir, 'fish-core.db')});
	try {
		assert.equal(new SharedSpaceStore(reopened).listArtifacts().length, 0);
		assert.equal(reopened.prepare('SELECT state_json FROM coplay_sessions WHERE id=?').get(play.id).state_json, '{}');
	} finally { reopened.close(); }
});

test('长接龙的作品、房间和里程碑保留末尾完整的一对，群聊不收私聊回复', t => {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	const space = new SharedSpaceStore(db);
	const { id } = space.startCoplay({gameType:'story_relay'});
	for (let i = 1; i <= 25; i++) {
		space.advanceCoplay({id, userText:'第' + i + '页' + '雨'.repeat(60), replyText:'结尾' + i + '🌧'.repeat(60)});
	}
	const { artifact } = space.endCoplay({id});
	for (const detail of [space.listArtifacts()[0].detail,
		db.prepare('SELECT detail FROM room_objects WHERE origin_ref=?').get(artifact.id).detail,
		db.prepare('SELECT detail FROM growth_milestones WHERE ref_id=?').get(artifact.id).detail]) {
		assert.match(detail,/你：第25页.*小鱼：结尾25/);
		assert.equal(detail.isWellFormed(),true);
		assert.equal(detail.split('你：').length,detail.split('小鱼：').length);
	}
	const group = space.startCoplay({gameType:'story_relay', channelId:'group:demo'});
	space.advanceCoplay({id:group.id, userText:'只看到这句', replyText:'不应自动存入'});
	assert.doesNotMatch(space.getActiveCoplay({channelId:'group:demo'}).state_json,/不应自动存入/);
});

// Exercise the actual settings component and its click handler, not a source-string assertion.
async function exportClick(api) {
	const downloads = [], notices = [], revoked = [];
	const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	const start = src.indexOf('function LifeSettingsTab(');
	const body = src.slice(start, src.indexOf('function FishWorkbench(', start));
	assert.ok(start >= 0);
	let index = 0;
	const states = [];
	const react = {useEffect(){}, useState(value) {
		const i = index++;
		if (!(i in states)) states[i] = value;
		return [states[i], x => { states[i] = x; }];
	}};
	const context = {
		React: react, api, Blob, h: (type, props, ...children) => ({type,props,children}), Input:'input', Button:'button',
		URL: {createObjectURL(blob){ downloads.push(blob); return 'blob:fixture'; }, revokeObjectURL(url){ revoked.push(url); }},
		document: {body:{appendChild(){}}, createElement: () => ({download:'', click(){assert.match(this.download, /\.json$/);}, remove(){}})},
		setTimeout(fn){fn();}
	};
	const render = vm.runInNewContext('(' + body.trim().replace(/\/\/ ---- Main Workbench Root ----$/, '').trim() + ')', context);
	const find = (node, match) => match(node) ? node : node?.children?.map(n=>find(n,match)).find(Boolean);
	const view = () => {index = 0; return render({config:{},toast:(...a)=>notices.push(a)});};
	find(view(), n=>n?.props?.type==='password').props.onChange('test-only-demo');
	await find(view(), n=>n?.children?.includes('导出整库备份')).props.onClick();
	return { downloads, notices, revoked };
}

test('设置页导出真实加密文件，解开后在空白库核对身份、记忆、关系、生活和作品', async t => {
	const { api, db, dir } = await host(t);
	ensureMasterPerson(db);
	addMemory(db, { content: '我最喜欢喝桂花乌龙茶', kind:'preference' });
	setKv(db, 'life.state', {tickCount:17});
	new SharedSpaceStore(db).addArtifact({title:'窗台边的诗', detail:'旧纸花'});
	const r = await exportClick((path, opts) => api(path, opts.body));
	assert.equal(r.downloads.length, 1);
	assert.deepEqual(r.revoked, ['blob:fixture']);
	const bytes = await r.downloads[0].text();
	assert.doesNotMatch(bytes, /桂花乌龙茶|旧纸花|test-only-demo/);
	const backup = JSON.parse(bytes);
	assert.equal(backup.encrypted, true);
	const dest = join(dir, 'new-home.db');
	assert.equal(importFullBackup(backup, { passphrase:'wrong' }).ok, false);
	assert.equal(importFullBackup(backup, { passphrase:'test-only-demo', dryRun:false, targetDbPath:dest }).ok, true);
	const moved = openDatabase({ filePath:dest });
	t.after(() => { if (moved.isOpen) moved.close(); });
	try {
		for (const table of ['self_identity','relation_ledger','memory_atoms','shared_artifacts']) {
			const rows = db.prepare('SELECT * FROM ' + table).all();
			assert.ok(rows.length, table);
			assert.deepEqual(moved.prepare('SELECT * FROM ' + table).all(), rows);
		}
		assert.equal(getKv(moved, 'life.state').tickCount, 17);
	} finally { moved.close(); }
});

test('失败或非加密响应不触发下载、不报成功', async () => {
	for (const reply of [{ok:false,error:'失败'}, {ok:true}, {ok:true,backup:{encrypted:false}}]) {
		const r = await exportClick(async () => reply);
		assert.equal(r.downloads.length, 0);
		assert.equal(r.notices.at(-1)?.[1], 'err');
	}
});
