import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';
import { chunkEventLedgerToBlocks, listEpisodeBlocks } from '../lib/memory/chunker.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { DiaryWriter } from '../lib/dialogue/life-loop.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { beijingDateParts } from '../lib/life/circadian.js';
import { recordPrivateEvent } from '../lib/life/private.js';

const DAY = 86_400_000;
const start = Date.parse('2026-12-21T12:00:00+08:00');
const date = ts => beijingDateParts(ts).dayKey;

test('跨年连续分批整理：同一日期的修订、同群不同归属和中断重试互不覆盖', t => {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	const store = new EpisodeRollupStore(db);
	const target = { ownerId: 'user:a', scope: 'group', groupId: '51' };
	function write(i, text, ownerId = 'user:a') {
		const ts = start + i * DAY;
		store.upsert({ ...target, ownerId, periodKey: date(ts), fromTs: ts, toTs: ts + 1, text });
	}
	for (let i = 0; i < 25; i++) {
		write(i, i === 7 ? '山顶；有雾' : `山行${i}🥾`);
		write(i, `湖边${i}`, 'user:b');
		store.compactHierarchy(target);
	}
	const rows = () => store.list(target);
	const mine = () => rows().filter(r => r.owner_id === target.ownerId);
	const week = () => mine().find(r => r.period_key === '2026-W53');
	assert.equal(rows().filter(r => r.owner_id === 'user:b' && r.level === 'day').length, 25);
	assert.ok(mine().every(r => !r.text.includes('湖边') && r.text.isWellFormed()));
	assert.match(week().text, /12-28:山顶；有雾.*12-31:山行10.*01-03:山行13/u);
	write(10, '折返🥾'.repeat(40));
	const before = rows();
	db.exec(`CREATE TEMP TRIGGER fail_compaction BEFORE DELETE ON episode_rollups
		BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END`);
	assert.throws(() => store.compactHierarchy(target), /simulated interruption/);
	assert.deepEqual(rows(), before);
	db.exec('DROP TRIGGER fail_compaction');
	store.compactHierarchy(target);
	const revised = week();
	assert.equal(revised.text.match(/12-31:/gu).length, 1);
	assert.match(revised.text, /12-28:山顶；有雾.*12-31:折返.*01-03:山行13/u);
	assert.ok(revised.text.length <= 120 && revised.text.isWellFormed());
	assert.deepEqual([revised.from_ts, revised.to_ts], [start + 7 * DAY, start + 13 * DAY + 1]);
	assert.equal(store.renderSkeleton({ ...target, maxChars: 0 }), '');
});

test('连续三周夜间反思不把别人的偏好变成自己的，不刷新旧经历或反转后来的改口', async t => {
	// 日记按宿主日历补写，需在当地 10 点后；另外两组验证的是北京时间的生活线。
	const start = Date.parse('2026-12-21T12:00:00');
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	let ts = start;
	const now = () => ts;
	ensureMasterPerson(db, ts);
	const identity = new PersonaIdentityStore(db, { now });
	const night = new SleepTimeConsolidator(db, { now });
	const diary = new DiaryWriter(db, { now });
	const getConfig = () => DEFAULT_CONFIG;
	const pipeline = new DialoguePipeline({ db, now, getConfig, identityStore: identity, embedder: { enabled: false },
		affect: new AffectEngine(db, { now }), router: new ModelRouter(getConfig, { now }) });
	async function prompt(options = {}) {
		const turn = await pipeline.prepareTurn({ text: '这几天在想什么呀', ...options });
		pipeline.finishTurn({ turnId: turn.turnId, replyText: '' });
		return turn.dynamicContext;
	}
	const topic = '海边的旧灯塔';
	const pref = () => identity.listPreferences().find(p => p.topic === topic);
	const sources = [
		{ content: topic }, { content: '红色背带裤', scope: 'group', groupId: '17' },
		{ content: '蓝色降落伞', ownerId: 'user:b' }, { content: '黄油小饼干', speakerRole: 'user' },
		{ content: '过期的罐头', validTo: start }, { content: '下个月的日历', validFrom: start + DAY * 30 }
	];
	for (const src of sources) {
		assert.ok(addMemory(db, { kind: 'preference', speakerRole: 'assistant', importance: 0.9, now: ts, ...src }).stored);
	}
	for (let i = 0; i < 21; i++) {
		ts = start + i * DAY;
		if (i === 10) identity.upsertPreference({ topic, polarity: 'neutral' });
		for (const ownerId of ['user:master', 'user:b']) night.consolidate({ ownerId });
		if (i === 0) {
			const out = await pipeline.rollupStore.rollupDayFromLedger({ scope: 'group', groupId: '', dateKey: date(ts) });
			assert.equal(out.written, false);
			assert.equal(pipeline.rollupStore.list({ scope: 'group' }).length, 0);
		}
		if (i === 0 || i === 9) {
			assert.equal(pref().updated_at, start);
			assert.match(await prompt(), /品味=偏爱海边的旧灯塔/u);
			assert.doesNotMatch(await prompt({ channel: 'qq_group', scope: 'group', groupId: '17' }), /旧灯塔/u);
			assert.doesNotMatch(await prompt({ channel: 'qq_private', ownerId: 'user:b' }), /旧灯塔/u);
		}
		recordEvent(db, { sessionId: '17', channelId: 'group:17', content: `今晚第${i}次值班`, now: ts });
		recordEvent(db, { sessionId: '17', channelId: 'group:17', ownerId: 'user:b', content: '红围巾的秘密', now: ts });
		for (const ownerId of ['user:master', 'user:b']) {
			const content = ownerId === 'user:master' ? `轮休第${i}天` : '红围巾的秘密';
			for (const role of ['user', 'assistant']) recordEvent(db, { ownerId, role, channelId: 'qq_private', content, now: ts });
		}
		const group = { scope: 'group', groupId: '17', now: ts };
		assert.equal(chunkEventLedgerToBlocks(db, { ...group, groupId: '' }).created, 0);
		assert.equal(chunkEventLedgerToBlocks(db, { ...group, channelId: 'group:18' }).created, 0);
		assert.equal(chunkEventLedgerToBlocks(db, group).created, 1);
		assert.equal(chunkEventLedgerToBlocks(db, { channelId: 'qq_private', now: ts }).created, 1);
		await diary.ensureDailyDiaries({ dailyHour: 10 });
	}
	const privateBlocks = listEpisodeBlocks(db, { limit: 30 });
	const groupBlocks = listEpisodeBlocks(db, { scope: 'group', groupId: '17', limit: 30 });
	assert.equal(privateBlocks.length, 21);
	assert.equal(groupBlocks.length, 21);
	assert.ok(privateBlocks.every(b => b.turn_count === 2 && b.text.includes('轮休') && !/红围巾|值班/u.test(b.text)));
	assert.ok(groupBlocks.every(b => b.turn_count === 2 && b.text.includes('值班') && !b.text.includes('轮休')));
	// 另一个私聊窗口攒了三周才整理，第一次达到上限，第二次应接上最后一天。
	const backlog = { ownerId: 'user:b', now: ts };
	assert.equal(chunkEventLedgerToBlocks(db, backlog).created, 20);
	assert.equal(chunkEventLedgerToBlocks(db, backlog).created, 1);
	assert.equal(chunkEventLedgerToBlocks(db, backlog).created, 0);
	assert.equal(new Set(listEpisodeBlocks(db, { ...backlog, limit: 30 }).map(b => b.from_ts)).size, 21);
	assert.deepEqual(identity.listPreferences().map(p => p.topic), [topic]);
	assert.equal(pref().updated_at, start + 10 * DAY);
	assert.equal(pref().polarity, 'neutral');
	assert.doesNotMatch(identity.renderIdentitySummary(), /旧灯塔/);
	const notes = db.prepare('SELECT body FROM memory_notes ORDER BY created_at').all();
	assert.equal(notes.length, 21);
	for (const [i, note] of notes.entries()) {
		assert.ok(note.body.includes(`[群聊] 主人: 今晚第${i}次值班`));
		assert.equal(note.body.match(/值班/g).length, 1);
		assert.doesNotMatch(note.body, /红围巾|降落伞|背带裤|过期的罐头|下个月的日历/u);
	}
});

test('半个月的生活线索只在有归属、有证据的一段闲聊中露面，跨窗口也不接连讲自己', async t => {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	let ts = start;
	const now = () => ts;
	const config = structuredClone(DEFAULT_CONFIG);
	const getConfig = () => config;
	ensureMasterPerson(db, ts);
	const identityStore = new PersonaIdentityStore(db, { now });
	identityStore.seedIfEmpty(config.persona.seedIdentity);
	const like = identityStore.listPreferences().find(p => p.polarity === 'like');
	const source = `db:preference_ledger:${like.id}`;
	function thought(id, when, witnessed = 1, ref = source) {
		db.prepare(`INSERT INTO life_events (id, day_key, kind, title, source, slot, witnessed, created_at)
			VALUES (?, ?, 'curiosity', '想到夜宵', ?, ?, ?, ?)`).run(id, date(when), ref, `pref:${like.topic}`, witnessed, when);
	}
	function open() {
		return new DialoguePipeline({ db, now, getConfig, identityStore, embedder: { enabled: false },
			affect: new AffectEngine(db, { now }), router: new ModelRouter(getConfig, { now }),
			lifeEngine: new BiomimeticLifeEngine({ db, now, getConfig }) });
	}
	let pipeline = open();
	async function hear(text, opts = {}) {
		const turn = await pipeline.prepareTurn({ text, ...opts });
		pipeline.finishTurn({ turnId: turn.turnId, replyText: '' });
		return turn.dynamicContext.split('\n').find(line => line.startsWith('[自己的近况]')) || '';
	}
	thought('first', ts);
	ts += 8 * DAY;
	thought('unseen', ts - DAY, 0);
	thought('other', ts - DAY, 1, 'db:preference_ledger:unknown');
	thought('future', ts + 3_600_000);
	recordPrivateEvent(db, { now: ts + 3_600_000, content: '到山顶看了晚霞' });
	db.prepare(`INSERT INTO life_events (id, day_key, kind, title, source, slot, witnessed, created_at)
		VALUES ('later', ?, 'routine', '戴上耳机随机播了首老歌', 'life_pool:routine:routine_music', 'music', 1, ?)`).run(date(ts), ts + 3_600_000);
	const hints = () => new BiomimeticLifeEngine({ db, now, getConfig }).buildContextHint();
	assert.doesNotMatch(hints(), /晚霞|老歌/u);
	const ask = '你这几天还想喝热汤吗';
	assert.equal(await hear(ask), '');
	ts += 3_600_000;
	assert.match(hints(), /老歌[\s\S]*晚霞/u);
	ts += DAY - 3_600_000;
	for (const opts of [{channel:'qq_private'}, {channel:'qq_private', ownerId:'user:b'},
		{channel:'qq_group', groupId:'1', scope:'group'}, {isUserTurn:false}]) assert.equal(await hear(ask, opts), '');
	for (const text of ['帮我做夜宵', '朋友说“你这几天还想喝热汤吗”', '这轮别记，想吃夜宵', '热汤这个话题先别聊了']) {
		assert.equal(await hear(text), '');
	}
	config.life.enabled = false;
	assert.equal(await hear(ask), '');
	config.life.enabled = true;
	assert.match(await hear(ask), /想到.*夜宵.*别说成做过/u);
	recordEvent(db, { sessionId: 'A', channelId: 'dsh:A', content: ask, now: ts });
	recordEvent(db, { sessionId: 'A', channelId: 'dsh:A', role: 'assistant', content: '光是想想就馋了', now: ts + 1 });
	ts += 600_000;
	pipeline = open();
	assert.equal(await hear('热汤洒了半碗，纸袋全湿了', { channel:'qq_private', ownerId:'user:master' }), '');
	assert.equal(await hear(ask, { channel:'qq_private', ownerId:'user:master' }), '');
	ts += DAY;
	assert.ok(await hear('那冰饮呢，你还惦记不'));
	identityStore.upsertPreference({topic:like.topic, polarity:'neutral'});
	ts += DAY;
	assert.equal(await hear(ask), '');
	identityStore.upsertPreference({topic:like.topic, polarity:'like'});
	ts += 3 * DAY;
	assert.equal(await hear(ask), '');
});
