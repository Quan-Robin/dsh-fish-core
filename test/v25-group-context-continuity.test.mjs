import test from 'node:test';
import { createMemeFixture } from './v27-packaging-hygiene-and-voice-worklet.test.mjs';
import { apply } from '../lib/index.js';
import { SessionRegistry } from '../lib/host/adapter.js';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { openDatabase, getKv, setKv } from '../lib/memory/db.js';
import { recordEvent, addMemory, forgetMemory, forgetPerson } from '../lib/memory/store.js';
import { saveSessionCheckpoint } from '../lib/memory/chunker.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';
import { OneBotForwardWsChannel } from '../lib/channels/onebot-forward-ws.js';
import { OneBotReverseWsChannel } from '../lib/channels/onebot-reverse-ws.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { DeepLearner } from '../lib/dialogue/deep-learner.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { GroupInterjectController } from '../lib/channels/interject-controller.js';
import { groupRevision, selectGroupContext } from '../lib/memory/group-turns.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';

const A = '510001', B = '510002', who = '220002', self = '310001', ownerId = `user:qq_${who}`;
const Q = '夜航那张票我挑了薄荷座，你觉得呢？', R = '等雨小点再走吧', again = '刚才那个你觉得呢？';
const original = text => text.includes('薄荷座') && text.includes(R);
const cases = [0, 2, 3, 4, 5, 6, 8, 9, 10, 15, 16, 24, 60, 200];
const start = new Date(2026, 11, 10, 14).getTime();
function fixture(t, Type = OneBotForwardWsChannel, filePath = ':memory:', time = start, host = null) {
	const db = host?.app.db || openDatabase({ filePath });
	const cfg = structuredClone(DEFAULT_CONFIG);
	Object.assign(cfg.qq, { enabled: true, groupsEnabled: true, groupAllowList: [A, B], groupMentionOnly: true,
		debounceMinMs: 0, debounceMaxMs: 0, maxBubblesGroup: 1, quietHours: { enabled: false } });
	cfg.expression.typo = { enabled: false };
	if (host) host.time = () => time;
	const now = () => time, getConfig = () => cfg, router = new ModelRouter(getConfig, { now });
	const pipeline = host?.app.pipeline || new DialoguePipeline({ db, getConfig, now, router, affect: new AffectEngine(db, { now }), embedder: { enabled: false } });
	const antiBan = new AntiBanGuard({ db, now, getConfig });
	const turns = [], sent = [];
	const timeAtOpen = time;
	let pending, seq = time - start;
	const channel = new Type({ getConfig: () => cfg.qq, onEvent: ev => { pending = gw.handleRawEvent(ev); } });
	channel.selfId = self;
	channel.call = async (action, params) => {
		if (action === 'get_msg') return channel.remote?.(params.message_id);
		if (action === 'send_group_msg') { sent.push(params); return { message_id: 8000 + (timeAtOpen - start) + sent.length }; }
		return {};
	};
	const gw = new QqGateway({ db, getConfig, now, channel, pipeline, antiBan, delayFn: async () => {}, random: () => 0.4,
		generateReplyFn: async args => { turns.push(args.turn); if (host) return host.app.qqGateway.generateReplyFn(args); return turns.length === 1 ? R : `再聊聊第${turns.length}件事`; } });
	const frame = obj => {
		channel.handleFrame(JSON.stringify({ self_id: self, time: time / 1000, ...obj }));
		return pending;
	};
	const say = (text, { group = A, uid = who, card = '南风', at = self, id = String(++seq), reply = '' } = {}) => frame({
		post_type: 'message', message_type: 'group', message_id: id, group_id: group, user_id: uid,
		sender: { user_id: uid, nickname: '账号昵称', card }, message: [
			...(reply ? [{ type: 'reply', data: { id: reply } }] : []), ...(at ? [{ type: 'at', data: { qq: at } }] : []),
			{ type: 'text', data: { text } }
		]
	});
	const noise = async count => {
		for (let i = 0; i < count; i++) {
			time += 500;
			await say(`球场边的风向${i}`, { uid: String(730000 + i % 7), at: '', card: `球友${i % 7}` });
		}
		time += 180_000 - count * 500;
	};
	const recall = (id, group = A) => frame({ post_type: 'notice', notice_type: 'group_recall', group_id: group, user_id: who, message_id: id });
	const prepare = (text, groupId = A, owner = ownerId, extra) => pipeline.prepareTurn({ scope: 'group', channel: 'qq_group',
		ownerId: owner, speakerName: '路人', groupId, channelLabel: `QQ群(${groupId})`, text, ...extra });
	const close = () => { if (db.isOpen) { gw.stop(); if (!host) db.close(); } };
	t.after(close);
	return { db, getConfig, now, router, pipeline, gw, cfg, channel, turns, sent, say, frame, noise, recall, prepare, close };
}

for (const Type of [OneBotForwardWsChannel, OneBotReverseWsChannel]) {
	test(`${Type.name}: 三分钟后 14 种旁聊密度，相关双方原话不被挤出，也不增加十条预算`, async t => {
		const misses = [];
		for (const n of cases) {
			const f = fixture(t, Type);
			await f.say(Q);
			await f.noise(n);
			await f.say(again);
			assert.equal(f.turns.length, 2);
			const { dynamicContext } = f.turns.at(-1);
			const recent = dynamicContext.match(/\[近期群聊对话流\]\n(- [^\n]+(?:\n- [^\n]+)*)/)?.[1] || '';
			assert.ok(recent.split('\n').length <= 10);
			assert.ok(!recent.includes(again));
			if (!original(recent)) misses.push(n);
			f.close();
		}
		assert.deepEqual(misses, []);
	});
	test(`${Type.name}: 异常引用不拼接正文，正常本地和远端引用可用`, async t => {
		const f = fixture(t, Type), bad = [];
		const remote = { message_type: 'group', group_id: A, message_id: 701, raw_message: '风铃厅的紫荆火锅' };
		for (const diff of [{ group_id: B }, { message_type: 'private' }, { group_id: undefined }, { message_id: '9' },
			{ message_type: undefined }, { message_id: undefined }]) {
			f.channel.remote = () => ({ ...remote, ...diff });
			await f.say('你看这条', { reply: '701' });
			if (f.turns.at(-1).dynamicContext.includes('风铃厅')) bad.push(Object.keys(diff)[0]);
		}
		assert.equal(f.turns.length, 6);
		f.channel.remote = () => remote;
		assert.match(await f.gw.resolveQuoteText(`group:${A}`, '701'), /风铃厅/);
		f.gw.recordQuote({ channelId: `group:${A}`, msgId: '701', senderId: who, text: '本地原话' });
		assert.match(await f.gw.resolveQuoteText(`group:${A}`, '701'), /本地原话/);
		assert.deepEqual(bad, []);
	});
	test(`${Type.name}: 重开数据库后引用回执恢复问答，撤回后重启不复活`, async t => {
		const path = join(mkdtempSync(join(tmpdir(), 'fish-group-context-')), 'fixture.db');
		const f = fixture(t, Type, path);
		await f.say(Q, { id: 'q' });
		await f.noise(60);
		f.close();
		const g = fixture(t, Type, path, start + 180_000);
		await g.say('这条怎么说', { reply: '8001', uid: '220004' });
		assert.ok(original(g.turns.at(-1).dynamicContext));
		await g.recall('q');
		g.close();
		const h = fixture(t, Type, path, start + 210_000);
		h.channel.remote = id => ({ message_type: 'group', group_id: A, message_id: id, raw_message: Q });
		assert.equal(await h.gw.resolveQuoteText(`group:${A}`, 'q'), '');
		assert.equal(await h.gw.resolveQuoteText(`group:${A}`, '8001'), '');
		assert.doesNotMatch((await h.prepare(again)).dynamicContext, /薄荷座|等雨小点/);
	});
}

test('缺失来源的转发只读同群已见片段，拒绝混入新正文、换群、错号、伪造内联与撤回后再取', async t => {
	const f = fixture(t), channel = `group:${A}`;
	const segment = { type: 'forward', data: { id: 'fw' } };
	let fetches = 0;
	f.channel.getForwardMessage = async () => {
		fetches++;
		return { messages: [{ sender: { nickname: '群友' }, content: fetches === 1 ? '这里是本群原件' : '外部新内容' }] };
	};
	await f.frame({ post_type: 'message', message_type: 'group', group_id: A, message_id: 'src', user_id: who,
		sender: { nickname: '南风' }, message: [segment] });
	const resolve = (data, cid = channel) => {
		f.channel.getMessage = async () => ({ message: [segment], ...data });
		return f.gw.resolveQuoteText(cid, 'other');
	};
	assert.match(await resolve({}), /本群原件/);
	assert.equal(await resolve({}, `group:${B}`), '');
	for (const malformed of [{ group_id: B }, { message_type: 'private' }, { message_id: 'wrong' },
		{ message: [segment, { type: 'text', data: { text: '外群新正文' } }] },
		{ message: [{ type: 'forward', data: { id: 'fw', content: [{ content: '伪造内联' }] } }] }]) {
		assert.equal(await resolve(malformed), '');
	}
	await f.recall('src');
	assert.equal(await resolve({}), '');
	assert.equal(fetches, 1);
});

test('插话判断使用群内名片；群撤回后缓冲、回溯、专项、在途提炼和插话均不可再取', async t => {
	const f = fixture(t), scope = `group:${A}`;
	const slang = new SlangStore(f.db, { now: f.now });
	const learner = f.gw.groupLearner = new GroupLearner({ ...f, slangStore: slang });
	const interject = new GroupInterjectController(f);
	await f.say(Q, { at: '', id: 'drop' });
	for (const text of ['出门要带把雨伞', '楼下的树又开花了', '门口的花又长高了']) await f.say(text, { at: '' });
	assert.match(learner.getBufferedLines(scope).map(l => l.text).join(), /薄荷座/);
	const out = await learner.distillScope(scope, { extractFn: async lines => {
		assert.ok(lines.some(l => l.text === Q));
		await f.recall('drop');
		return { terms: [{ term: '薄荷座', meaning: '窗边的位子' }], style: '每次接话都说薄荷座' };
	} });
	assert.equal(out.learned, 0);
	assert.doesNotMatch(JSON.stringify(learner.getBufferedLines(scope)), /薄荷座/);
	const inputs = [];
	const extractFn = lines => { inputs.push(lines); return {}; };
	await learner.backfillFromEventLedger({ groupId: A, extractFn });
	await learner.learnFromVerifiedSpeaker({ groupId: A, userId: who, force: true, extractFn });
	assert.equal(inputs.length, 2);
	assert.doesNotMatch(JSON.stringify(inputs), /薄荷座|账号昵称/);
	const context = interject._getRecentGroupContext(scope).join('\n');
	assert.match(context, /南风:/);
	assert.doesNotMatch(context, /薄荷座|账号昵称/);
});

test('多话题按词回接，泛问澄清，收尾后不自动续聊，点名仍可恢复', async t => {
	const f = fixture(t);
	await f.say(Q);
	await f.say('要买相机镜头了，选哪个？');
	const pick = text => selectGroupContext(f.db, { ownerId, groupId: A, text, now: f.now() });
	assert.ok(pick(again).clarify);
	assert.equal(pick('换个话题，薄荷座').stop, true);
	await f.say('我先睡了，晚安');
	assert.deepEqual(pick('薄荷座呢').ids, []);
	assert.equal(pick('刚才那个薄荷座呢').ids.length, 2);
});

test('同批多位群友只给实际受答人挂回执，空回执不登记为已回复', async t => {
	const f = fixture(t), cid = `group:${A}`;
	Object.assign(f.cfg.qq, { debounceMinMs: 3000, debounceMaxMs: 3000 });
	await f.say(Q, { id: 'one' });
	await f.say('今晚星星亮吗', { id: 'two', uid: '220004', card: '阿星' });
	await f.gw.flushBatch(cid);
	const texts = replyId => selectGroupContext(f.db, { groupId: A, ownerId, replyId, text: '看看', now: f.now() }).ids
		.map(id => f.db.prepare('SELECT content FROM event_ledger WHERE id = ?').get(id).content);
	assert.deepEqual(texts('one'), [Q]);
	assert.deepEqual(texts('two'), ['今晚星星亮吗', R]);
	assert.deepEqual(texts('8001'), texts('two'));
	f.channel.send = async () => '';
	await f.say('楼下那家店还开吗', { id: 'no-receipt' });
	await f.gw.flushBatch(cid);
	assert.deepEqual(texts('no-receipt'), ['楼下那家店还开吗']);
	assert.equal(f.db.prepare("SELECT count(*) n FROM event_ledger WHERE role='assistant'").get().n, 1);
});

test('上轮被隐式接续时撤回：正在生成的答复不发，已送达的衍生答句不再引用，不误伤别群同号', async t => {
	for (const inFlight of [false, true]) {
		const f = fixture(t);
		await f.say(Q, { id: 'one' });
		await f.say('乙群的阳台', { group: B, id: 'one', at: '' });
		await f.noise(16);
		f.gw.generateReplyFn = async ({ turn }) => {
			assert.ok(original(turn.dynamicContext));
			if (inFlight) await f.recall('one');
			return '薄荷座先别退票';
		};
		await f.say(again);
		if (!inFlight) await f.recall('one');
		assert.equal(f.sent.length, inFlight ? 1 : 2);
		assert.equal(await f.gw.resolveQuoteText(`group:${A}`, '8002'), '');
		assert.doesNotMatch((await f.prepare('随便说说')).dynamicContext, /薄荷座|等雨小点/);
		assert.match(await f.gw.resolveQuoteText(`group:${B}`, 'one'), /乙群的阳台/);
	}
});

test('跨群混合复盘只提升本地公开词义，无来源旧总纲、同名话题和私有释义不能回流', async t => {
	const { dir } = await createMemeFixture(t);
	const previous = process.env.FISH_CORE_DATA_DIR;
	process.env.FISH_CORE_DATA_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = previous;
	});
	const f = fixture(t);
	for (const [groupId, text] of [[A, '我被猫猫硬控半小时'], [B, '薄荷河畔今天开业啦'], [A, '放学要记得带伞'], [B, '去了趟老城的南门']]) {
		recordEvent(f.db, { ownerId, channelId: `group:${groupId}`, content: text, now: start - 4000_000 });
	}
	const deep = new DeepLearner({ ...f, slangStore: f.pipeline.slang,
		completeFn: async () => ({ ok: true, text: JSON.stringify({ terms: ['硬控', '薄荷河畔'].map(term => ({ term, meaning: '朋友们在风铃厅的私约' })),
			styleGuide: '平时开头就先提一下风铃厅的约定', humanSamples: ['下次还在风铃厅见呗'],
			refinedExpressions: [{ situation: '等位排队', style: '风铃厅还有人吗' }] }) }) });
	assert.ok((await deep.runDeepLearn({ force: true })).report);
	assert.deepEqual(f.pipeline.slang.listScoped().map(x => x.term), ['硬控']);
	assert.equal(f.pipeline.slang.listScoped()[0].meaning, '一下子被吸引住了');
	assert.doesNotMatch(JSON.stringify(f.pipeline.slang.listScoped()), /风铃厅/);
	setKv(f.db, `learning.expr.group:${A}`, [{ situation: '等位排队', style: '好久才到我' }]);
	setKv(f.db, 'learning.expr.deep', [{ situation: '等位排队', style: '风铃厅见' }]);
	const context = (await f.prepare('等位排队真久')).dynamicContext;
	assert.match(context, /好久才到我/);
	assert.doesNotMatch(context, /风铃厅|薄荷河畔/);
});

test('群名片按群读取；同号换群、名片变动与缺失都不借别群名字', async t => {
	const f = fixture(t);
	await f.say(Q, { card: '甲群南风', id: 'first' });
	await f.say('紫荆火锅风铃厅', { group: B, card: '乙群晚霞', at: '' });
	await f.frame({ post_type: 'notice', notice_type: 'group_card', group_id: B, user_id: who, card_new: '乙群改名' });
	const a = await f.prepare('刚才聊了啥', A, 'user:qq_220004');
	assert.doesNotMatch(a.dynamicContext, /乙群|紫荆火锅/);
	assert.match(a.dynamicContext, /甲群南风: 夜航/);
	assert.match((await f.prepare('嗯嗯', B)).dynamicContext, /乙群改名/);
	assert.doesNotMatch(f.db.prepare('SELECT display_name FROM person WHERE qq_uin = ?').get(who).display_name, /甲群|乙群/);
});

test('非主人断点按群和对象恢复，有近期流水不再引导装作不记得', async t => {
	const f = fixture(t);
	saveSessionCheckpoint(f.db, { channelId: `group:${A}`, ownerId, lastUserText: '相机镜头还没挑完', now: start - 3600_000 });
	assert.equal((await f.prepare('继续吧', A, 'user:qq_99009', { sessionId: 'g' })).checkpointRestored, false);
	assert.equal((await f.prepare('继续吧', A, ownerId, { sessionId: 'g' })).checkpointRestored, true);
	await f.say('我刚拆开相机', { at: '' });
	assert.doesNotMatch((await f.prepare(again)).dynamicContext, /翻不到就说翻不到/);
});

test('忘记原子使问答和旧宿主上下文失效，不连带清空同群其他人', async t => {
	const f = fixture(t), cid = `group:${A}`;
	await f.say(Q, { id: 'orig' });
	await f.say('今晚下楼看看小猫', { uid: '220003', at: '', id: 'other' });
	const before = groupRevision(f.db, cid);
	const sourceEventId = f.db.prepare('SELECT id FROM event_ledger WHERE msg_id = ?').get('orig').id;
	const saved = addMemory(f.db, { ownerId, scope: 'group', groupId: A, kind: 'fact', content: '夜航挑了薄荷座', sourceEventId, now: start });
	assert.ok(saved.stored);
	forgetMemory(f.db, saved.id, start);
	const ctx = (await f.prepare(again)).dynamicContext;
	assert.doesNotMatch(ctx, /薄荷座|等雨小点/);
	assert.match(ctx, /今晚下楼看看小猫/);
	assert.equal(await f.gw.resolveQuoteText(cid, '8001'), '');
	assert.notEqual(groupRevision(f.db, cid), before);
});

test('删人后未回复的旁聊不得从本地或远端重新引用', async t => {
	const f = fixture(t), cid = `group:${A}`;
	await f.say(Q, { id: 'side', at: '' });
	await f.say('另一位在聊校运会', { id: 'other', uid: '220004', at: '' });
	const before = groupRevision(f.db, cid);
	f.channel.getMessage = async id => ({ message_id: id, message_type: 'group', group_id: A, user_id: who, raw_message: Q });
	assert.match(await f.gw.resolveQuoteText(cid, 'side'), /薄荷座/);
	forgetPerson(f.db, ownerId);
	assert.equal(await f.gw.resolveQuoteText(cid, 'side'), '');
	assert.notEqual(groupRevision(f.db, cid), before);
	assert.match(await f.gw.resolveQuoteText(cid, 'other'), /校运会/);
});

for (const phase of ['日结前', '等待摘要', '等待失败回退', '日结保存后']) {
	test(`群撤回发生在${phase}：摘要不复活问答，保留另一位群友和同号异群原文`, async t => {
		const f = fixture(t), day = { scope: 'group', groupId: A, dateKey: '2026-12-10' };
		const book = new EpisodeRollupStore(f.db, { now: () => start + 86_400_000 });
		await f.say(Q, { id: 'orig' });
		await f.say('蓝船停在北码头', { uid: '220004', at: '' });
		await f.say('乙群的山景', { group: B, id: 'orig', at: '' });
		const other = { ...day, groupId: B };
		await book.rollupDayFromLedger(other);
		if (phase === '日结前') await f.recall('orig');
		let called = false;
		const saved = await book.rollupDayFromLedger({ ...day, completeFn: async () => {
			called = true;
			if (phase.startsWith('等待')) await f.recall('orig');
			if (phase === '等待失败回退') throw new Error('模拟离线');
			return { text: '薄荷座等雨小点再走，蓝船停在北码头' };
		} });
		assert.equal(saved.written, true);
		assert.equal(called, phase !== '日结前');
		if (phase === '日结保存后') {
			assert.match(book.renderSkeleton(day), /薄荷座/);
			await f.recall('orig');
		}
		assert.doesNotMatch(book.renderSkeleton(day), /薄荷座|等雨小点|乙群/);
		assert.match(book.renderSkeleton(day), /蓝船停在北码头/);
		assert.match(book.renderSkeleton(other), /乙群的山景/);
	});
}

test('忘掉助手答句：撤销其派生回执，不误伤群友原问', async t => {
	const f = fixture(t), cid = `group:${A}`;
	await f.say(Q, { id: 'original' });
	const sourceEventId = f.db.prepare("SELECT id FROM event_ledger WHERE role = 'assistant'").get().id;
	const atom = addMemory(f.db, { ownerId, scope: 'group', groupId: A, kind: 'fact', author: 'assistant', content: R, sourceEventId, now: start });
	assert.ok(atom.stored);
	f.gw.generateReplyFn = async () => '等雨小点再走吧，路滑';
	await f.say('你刚刚怎么说的', { uid: '220004', reply: '8001' });
	assert.match(await f.gw.resolveQuoteText(cid, '8002'), /路滑/);
	forgetMemory(f.db, atom.id, start);
	assert.equal(await f.gw.resolveQuoteText(cid, '8001'), '');
	assert.equal(await f.gw.resolveQuoteText(cid, '8002'), '');
	assert.match(await f.gw.resolveQuoteText(cid, 'original'), /薄荷座/);
	assert.doesNotMatch((await f.prepare(again)).dynamicContext, /等雨小点|路滑/);
});

test('发送途中撤回：已提交的回执不能重新成为可引用的回答', async t => {
	const f = fixture(t);
	f.channel.send = async () => { await f.recall('orig'); return 'late-receipt'; };
	await f.say(Q, { id: 'orig' });
	assert.equal(await f.gw.resolveQuoteText(`group:${A}`, 'late-receipt'), '');
	assert.doesNotMatch((await f.prepare(again)).dynamicContext, /薄荷座|等雨小点/);
});

test('撤回后的迟到自发回显不能重新记入近期现场，别群同号回显仍正常', async t => {
	const f = fixture(t);
	await f.say(Q, { id: 'orig' });
	await f.recall('orig');
	const echo = (group, message) => f.frame({ post_type: 'message_sent', message_type: 'group', group_id: group,
		user_id: self, message_id: '8001', message });
	await echo(A, R);
	await echo(B, '乙群的独立回显');
	assert.doesNotMatch((await f.prepare(again)).dynamicContext, /等雨小点/);
	assert.match((await f.prepare(again, B)).dynamicContext, /乙群的独立回显/);
});

test('生成期间撤回近期旁聊：仅取消实际使用该群现场的回复', async t => {
	for (const target of [A, B]) {
		const f = fixture(t);
		await f.say('礼物藏在青瓷瓶里', { id: 'side', uid: '220003', at: '' });
		f.gw.generateReplyFn = async ({ turn }) => {
			assert.match(turn.dynamicContext, /青瓷瓶/);
			await f.recall('side', target);
			return '青瓷瓶啊';
		};
		await f.say('大家在说什么');
		assert.equal(f.sent.length, target === A ? 0 : 1);
	}
});

test('拒记回合清空引用缓存后也不能回源读取答句，下一次群会话不复用拒记上下文', async t => {
	const f = fixture(t), cid = `group:${A}`;
	const before = groupRevision(f.db, cid);
	await f.say('这段话别记，雨天的玻璃书房', { id: 'opt-out' });
	assert.equal(f.sent.length, 1);
	assert.notEqual(groupRevision(f.db, cid), before);
	f.db.prepare('DELETE FROM quote_map WHERE channel_id = ?').run(cid);
	f.channel.getMessage = async id => ({ message_id: id, message_type: 'group', group_id: A, raw_message: '雨天的玻璃书房' });
	for (const id of ['opt-out', '8001']) assert.doesNotMatch(await f.gw.resolveQuoteText(cid, id), /玻璃书房/);
	assert.doesNotMatch((await f.prepare(again)).dynamicContext, /玻璃书房|等雨小点/);
});

test('复盘：总纲、样本、表达仅回到唯一来源群；新一轮复盘也不能从旧总纲串群', async t => {
	const f = fixture(t);
	for (const text of ['风铃厅的位置得预约', '火锅里面还能加青菜', '晚上要排多长时间啊', '去早一点挑个好位置']) {
		recordEvent(f.db, { ownerId, role: 'user', channelId: `group:${B}`, content: text, now: start - 4000_000 });
	}
	const deep = new DeepLearner({ db: f.db, getConfig: f.getConfig, now: f.now, router: f.router,
		completeFn: async () => ({ ok: true, text: JSON.stringify({ styleGuide: '接话时先说紫荆火锅的风铃厅再聊下一句',
			humanSamples: ['我先去紫荆火锅的风铃厅等你啦'], refinedExpressions: [{ situation: '等位排队', style: '风铃厅还有人吗' }] }) }) });
	assert.ok((await deep.runDeepLearn({ force: true })).report);
	assert.doesNotMatch((await f.prepare('等位排队真久')).dynamicContext, /紫荆火锅|风铃厅/);
	assert.match((await f.prepare('等位排队真久', B)).dynamicContext, /紫荆火锅/);
	assert.doesNotMatch(JSON.stringify(deep.collectCorpus({ groupId: A })), /紫荆火锅|风铃厅/);
});

// 真实 apply → SessionRegistry → setup → followup，模型、会话事件和 OneBot RPC 全部本地替身。
async function simulatedHost(t) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-host-context-'));
	const prev = [process.env.FISH_CORE_DATA_DIR, process.env.FISH_CORE_NO_AUTOSPAWN, Date.now];
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';
	const agents = new Map(), subs = new Set(), teardown = [], requests = [], disposed = [];
	const host = { agents, requests, disposed, time: () => start };
	Date.now = () => host.time();
	t.after(() => {
		for (const stop of teardown.reverse()) stop();
		Date.now = prev[2];
		for (const [i, k] of ['FISH_CORE_DATA_DIR', 'FISH_CORE_NO_AUTOSPAWN'].entries()) {
			if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i];
		}
	});
	const noop = () => () => {};
	const ctx = {
		logger: { info() {}, error() {}, warn() {}, debug() {} },
		get(k) { if (k === 'llm') return { listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-flash'] }] }; },
		webServer: { register: noop }, tools: { register: noop },
		effect(fn) { const stop = fn(); if (typeof stop === 'function') teardown.push(stop); return () => {}; },
		on(ev, fn) { if (ev === 'session/event') subs.add(fn); return () => subs.delete(fn); },
		agents: {
			onSessionStart: noop,
			get(sid) { return host.wrongFor === sid ? agents.get(host.other) : agents.get(sid); },
			async create({ sessionId: sid, setup }) {
				const agent = { id: sid, session: { id: sid, header: { meta: {} } },
					model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }), select: async () => {} },
					followup(msg) {
						const text = msg.content.map(p => p.text).join('');
						requests.push({ sid, text, group: msg.source.groupId });
						if (host.breakNext) { host.breakNext = false; throw Error('session not found'); }
						const emit = (type, data) => { for (const fn of subs) fn({ id: sid }, { type, data }); };
						const end = () => {
							emit('reasoning-delta', { text: msg.source.groupId === A ? '甲' : '乙乙乙' });
							emit('text-delta', { delta: text.endsWith(Q) ? R : `收到第${requests.length}条了` });
							emit('turn/end', { reason: { kind: 'completed' } });
						};
						if (host.waitForA && msg.source.groupId === A) host.release = end; else queueMicrotask(end);
					}
				};
				await setup({ systemPrompt: { section: noop, context: noop }, tools: { restrict: noop, register: noop }, on: noop, effect: noop }, agent);
				agents.set(sid, agent);
				return { agent, dispose() { disposed.push(sid); } };
			}
		}
	};
	// apply 不向外暴露宿主句柄；只在本测试启动期间截取构造时传入的真实生成函数。
	Object.defineProperty(QqGateway.prototype, 'generateReplyFn', { configurable: true, set(value) {
		Object.defineProperty(this, 'generateReplyFn', { value, writable: true, configurable: true });
		host.app = { db: this.db, qqGateway: this, pipeline: this.pipeline, sessions: new SessionRegistry(this.db) };
	} });
	try { await apply(ctx, { embedding: { enabled: false }, qq: { enabled: false, groupsEnabled: true, groupAllowList: [A, B] } }); }
	finally { delete QqGateway.prototype.generateReplyFn; }
	assert.ok(host.app);
	host.app.pipeline.embedder = { enabled: false };
	return host;
}

for (const Type of [OneBotForwardWsChannel, OneBotReverseWsChannel]) {
	test(`${Type.name}: 两群 26 对并发交替乱序结束，宿主会话、前情与推理统计隔离`, async t => {
		const host = await simulatedHost(t), f = fixture(t, Type, ':memory:', start, host);
		const seen = new Map();
		for (let i = 0; i < 26; i++) {
			const send = async (groupId, label, other) => {
				const text = `${label}第${i}轮`;
				recordEvent(f.db, { ownerId, channelId: `group:${groupId}`, content: `${label}的前情`, now: start });
				const turn = await f.prepare(text, groupId);
				assert.ok(turn.dynamicContext.includes(label) && !turn.dynamicContext.includes(other));
				await host.app.qqGateway.generateReplyFn({ turn, text, channelId: `group:${groupId}` });
				assert.equal(f.pipeline.getXray({ groupId, turnId: turn.turnId }).turnReasoning.reasoningChars, groupId === A ? 1 : 3);
			};
			host.waitForA = true;
			host.release = null;
			const pending = send(A, '薄荷夜航', '紫荆火锅');
			for (let spin = 0; spin < 60 && !host.release; spin++) await new Promise(resolve => setImmediate(resolve));
			assert.ok(host.release);
			const b = send(B, '紫荆火锅', '薄荷夜航');
			if (i % 2) host.release();
			await b;
			if (!(i % 2)) host.release();
			await pending;
		}
		assert.equal(host.requests.length, 52);
		for (const { sid, group, text } of host.requests) {
			if (seen.has(sid)) assert.equal(seen.get(sid), group);
			seen.set(sid, group);
			assert.ok(text.includes(group === A ? '薄荷夜航' : '紫荆火锅'));
			assert.ok(!text.includes(group === A ? '紫荆火锅' : '薄荷夜航'));
		}
		assert.equal(seen.size, 4);
	});

	test(`${Type.name}: 宿主 24→25 轮换，交接和动态使用同一问答，输入不重复`, async t => {
		const host = await simulatedHost(t), f = fixture(t, Type, ':memory:', start, host);
		const bad = [];
		for (const n of [0, 5, 16, 60]) {
			for (let i = 0; i < (n ? 22 : 23); i++) {
				const turn = await f.prepare(`群里热身${i}`, A, 'user:qq_220004');
				await host.app.qqGateway.generateReplyFn({ turn, text: `群里热身${i}`, channelId: `group:${A}` });
			}
			await f.say(Q, { uid: String(550000 + n) });
			const prev = host.requests.at(-1);
			await f.noise(n);
			await f.say(again, { uid: String(550000 + n) });
			const current = host.requests.at(-1);
			assert.notEqual(current.sid, prev.sid);
			if (!original(current.text) || current.text.split(again).length !== 2 || !original(f.turns.at(-1).dynamicContext)) bad.push(n);
		}
		assert.deepEqual(bad, []);
	});
}

test('故意返回其他群的 Agent 必须新建，不触碰乙群；重试与撤回都会重建正确前情', async t => {
	const host = await simulatedHost(t), f = fixture(t, undefined, ':memory:', start, host);
	await f.say(Q, { id: 'first' });
	host.wrongFor = host.requests.at(-1).sid;
	await f.say('紫荆火锅风铃厅', { group: B, card: '乙群晚霞' });
	host.other = host.requests.at(-1).sid;
	await f.noise(60);
	await f.say(again);
	const fresh = host.requests.at(-1);
	assert.notEqual(fresh.sid, host.other);
	assert.notEqual(fresh.sid, host.wrongFor);
	assert.ok(original(fresh.text));
	assert.doesNotMatch(fresh.text, /乙群|风铃厅/);
	assert.equal(host.app.sessions.get(host.other).channel_id, `group:${B}`);
	assert.ok(!host.disposed.includes(host.other));
	host.breakNext = true;
	await f.say('再说说薄荷座');
	const retry = host.requests.at(-1);
	assert.notEqual(retry.sid, fresh.sid);
	assert.ok(original(retry.text));
	await f.recall('first');
	await f.say('下一步呢');
	assert.notEqual(host.requests.at(-1).sid, retry.sid);
	assert.doesNotMatch(host.requests.at(-1).text, /夜航那张票|等雨小点/);
});

test('两群乱序结束，推理计数只归原 turn；错群和不存在的回合不回落全局', async t => {
	const host = await simulatedHost(t), f = fixture(t, undefined, ':memory:', start, host);
	host.waitForA = true;
	const a = f.say(Q);
	for (let i = 0; i < 20 && !host.release; i++) await new Promise(resolve => setImmediate(resolve));
	assert.ok(host.release);
	await f.say('紫荆火锅风铃厅', { group: B });
	host.release();
	await a;
	const [one, two] = f.turns;
	assert.equal(f.pipeline.lastXray.turnId, two.turnId);
	assert.equal(f.pipeline.lastXray.turnReasoning.reasoningChars, 3);
	assert.equal(f.pipeline.getXray({ turnId: one.turnId, groupId: A }).turnReasoning.reasoningChars, 1);
	assert.equal(f.pipeline.getXray({ groupId: B }).turnId, two.turnId);
	assert.equal(f.pipeline.getXray({ groupId: B, turnId: one.turnId }), null);
	assert.equal(f.pipeline.getXray({ groupId: '999999' }), null);
});
