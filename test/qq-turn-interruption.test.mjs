import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, getKv } from '../lib/memory/db.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { SHARE_FEEDBACK_KV } from '../lib/life/draftbox.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { addOpenLoop } from '../lib/memory/store.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { StickerPackStore } from '../lib/media/stickers.js';
import { GroupInterjectController } from '../lib/channels/interject-controller.js';
import { detectGroupAddressee } from '../lib/channels/addressee.js';

const cid = 'private:20001';
const gid = 'group:30001';
const first = '我先看看这份安排';
const second = '然后再商量一下细节';
const two = `${first}\n\n${second}`;
const atBot = { type: 'at', data: { qq: '10000' } };
const echo = { post_type: 'message_sent', message_type: 'private', user_id: '10000', target_id: '20001', message_id: 'manual', message: '我自己回了' };
const recall = { post_type: 'notice', notice_type: 'friend_recall', user_id: '20001', message_id: '1' };

// 在真实 await 边界停下；不用 sleep 猜测生成、网络和定时器的相对速度。
function gate() {
	const entered = Promise.withResolvers();
	const release = Promise.withResolvers();
	return { entered: entered.promise, release: release.resolve, wait: () => { entered.resolve(); return release.promise; } };
}

function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	let clock = new Date(2026, 11, 12, 12).getTime();
	const now = () => clock;
	ensureMasterPerson(db, now());
	const cfg = structuredClone(DEFAULT_CONFIG);
	Object.assign(cfg.qq, { enabled: true, masterQqUin: '20001', allFriends: true, groupsEnabled: true, allGroups: true,
		debounceMinMs: 3000, debounceMaxMs: 3000 });
	cfg.expression.typo = { enabled: false };
	const getConfig = () => cfg;
	const pipeline = new DialoguePipeline({ db, now, getConfig, router: new ModelRouter(getConfig, { now }),
		usage: new UsageTracker(db, { now }), affect: new AffectEngine(db, { now }), embedder: { enabled: false }, worker: null });
	const prompts = [], sent = [], typing = [], digests = [], queued = [], delays = [];
	const channel = {
		selfId: '10000',
		async setTyping(_, status) { typing.push(status); return true; },
		async send(_, segs) { sent.push(segs.find(s => s.type === 'text')?.data.text ?? segs.at(-1).type); return `out-${sent.length}`; }
	};
	const gw = new QqGateway({ db, channel, pipeline, now, getConfig, random: () => 0.65,
		antiBan: new AntiBanGuard({ db, getConfig, now }), outbox: { enqueue: x => queued.push(x) },
		delayFn: async ms => delays.push(ms), digester: { digestTurn: x => digests.push(x.userText) },
		generateReplyFn: async ({ text }) => { prompts.push(text); return first; }
	});
	t.after(() => { gw.stop(); db.close(); });
	let next = 0;
	const receive = (text, { group = false, uid = '20001', at = group, prefix = [], bot = false } = {}) => gw.handleRawEvent({
		post_type: 'message', message_type: group ? 'group' : 'private', sub_type: group ? 'normal' : 'friend',
		user_id: uid, group_id: group ? '30001' : undefined, message_id: String(++next), is_bot: bot,
		message: [...prefix, ...(at ? [atBot] : []), { type: 'text', data: { text } }]
	});
	const events = role => db.prepare('SELECT content FROM event_ledger WHERE role = ? ORDER BY rowid').all(role).map(x => x.content);
	const clean = () => {
		assert.equal(gw.buffers.size, 0);
		assert.equal(gw.channelGenChains.size, 0);
		assert.equal(gw.channelSendChains.size, 0);
		assert.equal(pipeline.pendingTraceMeta.size, 0);
		assert.equal(gw.activeBatches?.size ?? 0, 0);
	};
	return { gw, cfg, receive, prompts, sent, digests, events, clean, queued, typing, delays, tick: ms => { clock += ms; } };
}

function withSticker(t) {
	const f = fixture(t);
	const { gw } = f;
	const store = new StickerPackStore({ now: gw.now });
	store.match = () => [{ sticker: { id: 'cat', title: '偷笑' }, score: 8 }];
	store.readImage = () => ({ ok: true, base64: 'eA==' });
	gw.stickerStore = store;
	gw.db.exec("INSERT INTO sticker_items(id, file, created_at, updated_at) VALUES ('cat', 'cat.png', 1, 1)");
	gw.generateReplyFn = async () => '[表情包:偷笑]';
	return { ...f, store };
}

function withSleep(t) {
	const f = fixture(t);
	const { gw, receive } = f;
	const life = new BiomimeticLifeEngine({ db: gw.db, now: gw.now });
	const state = { isAsleep: true };
	life.loadState = () => state;
	gw.lifeEngine = gw.pipeline.lifeEngine = life;
	const turns = [];
	gw.generateReplyFn = async ({ turn }) => { turns.push(turn); return [first, second, '我刚到门口', '大门还开着呢'][turns.length - 1]; };
	const call = async (text, uid = '20002') => {
		const result = await receive(`小鱼，${text}`, { uid, group: true, at: false });
		assert.equal(result.accepted, true);
	};
	return { ...f, state, turns, call };
}

test('睡着时群里喊名字也能听到本人这次连发的低落，不把普通聊天都当紧急求助', async t => {
	const { gw, turns, call, sent, delays, clean } = withSleep(t);
	await call('下午好呀');
	await gw.flushBatch(gid);
	assert.equal(turns.length, 0);
	await call('我今天好难过');
	assert.equal(turns.length, 0, '保留连发合并窗口');
	await call('我在车站门口');
	await gw.flushBatch(gid);
	assert.deepEqual([turns.length, turns[0]?.sceneFrame.scene, turns[0]?.toneState.tone, sent], [1, 'emotional_support', '认真', [first]]);
	assert.equal(delays.length, 1, '不是紧急求助，保留正常打字');
	clean();
});

test('群聊当前低落不多等忙碌延迟，前后的普通消息保持原来的节奏', async t => {
	const { gw, state, call, delays, clean } = withSleep(t);
	Object.assign(state, { isAsleep: false, flow: { active: true, engagement: 0.9 } });
	const waits = [];
	for (const text of ['楼下猫又在晒太阳', '刚失恋了', '我到楼下了']) {
		const before = delays.length;
		await call(text);
		await gw.flushBatch(gid);
		waits.push(delays.length - before);
	}
	assert.deepEqual(waits, [2, 1, 2]);
	clean();
});

test('群里静默不产生全局睡眠解释，主人私聊不会替群友接到解释', async t => {
	const { gw, state, turns, call, receive, clean } = withSleep(t);
	await call('昨晚那张橘猫图');
	await gw.flushBatch(gid);
	assert.equal(turns.length, 0);
	const pending = getKv(gw.db, 'life.pending_wake_excuse', '');
	state.isAsleep = false;
	await receive('今天吃啥');
	await gw.flushBatch(cid);
	assert.deepEqual([pending, /刚醒|刚睡醒|昨晚那张橘猫图/.test(turns[0].dynamicContext)], ['', false]);
	clean();
});

test('睡眠不改变普通私聊和群内直接 @ 的直达策略', async t => {
	const { gw, receive, sent, delays, clean } = withSleep(t);
	await receive('在嘛', { uid: '20002' });
	await gw.flushBatch('private:20002');
	await receive('来看看', { uid: '20002', group: true });
	await gw.flushBatch(gid);
	assert.deepEqual(sent, [first, second]);
	assert.equal(delays.length, 2);
	clean();
});

test('不借另一位群友的低落或朋友引语唤醒普通消息', async t => {
	const { gw, turns, call, clean } = withSleep(t);
	await call('我好难过');
	await call('我到了', '20003');
	await gw.flushBatch(gid);
	await call('朋友说“刚失恋了”');
	await gw.flushBatch(gid);
	assert.equal(turns.length, 0);
	clean();
});

function withOpenFloor(t, wait = null) {
	const f = fixture(t);
	const { gw, cfg } = f;
	cfg.qq.groupMentionOnly = false;
	cfg.qq.groupInterject.enabled = true;
	const decisions = [], turns = [];
	gw.interjectController = new GroupInterjectController({
		db: gw.db, getConfig: () => cfg, now: gw.now, random: () => 0.1,
		completeFn: async ({ prompt }) => {
			decisions.push(prompt);
			if (wait) await wait.wait();
			return { ok: true, text: JSON.stringify({ valueAdd: '接奶茶的梗', joinProbability: 1, suggestedTurns: 5 }) };
		}
	});
	gw.interjectController.forceCheckWindowNow('30001');
	gw.generateReplyFn = async ({ text, turn, person }) => {
		turns.push({ text, context: turn.dynamicContext, uid: person.qq_uin });
		return `我想想看${turns.length}`;
	};
	return { ...f, decisions, turns };
}

test('插话尚未取得最后一轮的回执，不为公屏再排一轮；直接点名仍能接', async t => {
	const { gw, receive, turns, clean } = withOpenFloor(t);
	const wait = gate();
	const send = gw.channel.send;
	gw.channel.send = async (...args) => { await wait.wait(); return send(...args); };
	await receive('珍珠只剩一颗了', { group: true, at: false });
	const session = gw.interjectController.states.get('30001').active;
	session.repliedCount = session.maxReplies - 1;
	const firstSend = gw.flushBatch(gid);
	await wait.entered;
	const aside = await receive('再来一杯', { group: true, uid: '20002', at: false });
	const extra = gw.flushBatch(gid);
	const direct = await receive('帮我算下总价', { group: true, uid: '20003' });
	const last = gw.flushBatch(gid);
	wait.release();
	await Promise.all([firstSend, extra, last]);
	assert.deepEqual([aside.accepted, direct.accepted, turns.map(r => r.uid)], [false, true, ['20001', '20003']]);
	clean();
});

test('私聊连发前一句的情绪和本地词义不能被最后的补充吞掉', async t => {
	const { gw, receive, clean } = fixture(t);
	const turns = [];
	gw.generateReplyFn = async ({ turn }) => { turns.push(turn); return turns.length === 1 ? first : second; };
	gw.pipeline.slang.learn({ scope: 'private:user:master', term: '开锅', meaning: '终于开团' });
	await receive('开锅了');
	await receive('等了两个小时');
	await gw.flushBatch(cid);
	await receive('我今天好难过');
	await receive('在车站门口');
	await gw.flushBatch(cid);
	assert.deepEqual([turns[0].dynamicContext.includes('开锅: 终于开团'), turns[1].affect.state.distress], [true, true]);
	clean();
});

test('本人直接说现在很危险时走紧急回复，不把朋友的转述或游戏台词当成当事人求助', async t => {
	const { gw, receive, clean } = withSticker(t);
	const turns = [];
	gw.generateReplyFn = async ({ turn }) => { turns.push(turn); return `${first}[表情包:偷笑]`; };
	await receive('朋友说“我现在很危险”');
	await receive('游戏台词是我现在很危险');
	assert.equal(turns.length, 0);
	await gw.flushBatch(cid);
	assert.equal(turns[0].affect.state.crisis, false);
	await receive('我现在很危险');
	assert.equal(turns.length, 2);
	assert.equal(turns[1].affect.state.crisis, true);
	assert.equal(turns[1].sceneFrame.scene, 'emotional_support');
	assert.doesNotMatch(turns[1].dynamicContext, /硬凑“神人”梗/);
	clean();
});

test('危险陈述在第二个分句也立即响应，朋友引语和游戏台词中的同句不触发', async t => {
	const { gw, receive, clean } = fixture(t);
	const turns = [];
	gw.generateReplyFn = async ({ turn }) => { turns.push(turn); return first; };
	await receive('朋友说“你快走，我现在很危险，先别回来”');
	await receive('游戏台词是「当心！我现在很危险！」');
	assert.equal(turns.length, 0);
	await gw.flushBatch(cid);
	assert.equal(turns[0].affect.state.crisis, false);
	await receive('加班好累，我现在很危险');
	assert.equal(turns.length, 2);
	assert.equal(turns[1].affect.state.crisis, true);
	assert.doesNotMatch(turns[1].dynamicContext, /参考口吻样例/);
	clean();
});

test('群里选图和口吻反馈不把前一个人的话当成本人的话', async t => {
	const { gw, receive, store, digests, clean } = withSticker(t);
	const cues = [];
	store.pickAutoSticker = opt => { cues.push(opt.userText); return null; };
	gw.generateReplyFn = async () => first;
	await receive('可以接奶茶那个梗', { group: true, uid: '20002' });
	await receive('猫今天又跑酷了', { group: true });
	await gw.flushBatch(gid);
	assert.deepEqual([cues, gw.lastTurnByChannel.get(gid)?.userText, digests],
		[['猫今天又跑酷了'], '猫今天又跑酷了', ['可以接奶茶那个梗', '猫今天又跑酷了']]);
	clean();
});

const reply = id => [{ type: 'reply', data: { id } }];
test('真人引用正文说绝了，真实收录从 distill 升级一次；下一轮不示范刚说过的句子', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	gw.consolidator = new SleepTimeConsolidator(gw.db, { now: gw.now });
	const turns = [];
	gw.generateReplyFn = async ({ turn }) => {
		turns.push(turn);
		return turns.length === 1 ? '哈哈哈哈真的假的，这么离谱？？' : second;
	};
	await receive('刚把碗摔了');
	await gw.flushBatch(cid);
	const getRows = () => gw.db.prepare('SELECT id, source FROM style_exemplars WHERE reply_text = ?').all(sent[0]);
	const [auto] = getRows();
	assert.equal(auto?.source, 'distill');
	await receive('绝了', { prefix: reply('out-1') });
	await gw.flushBatch(cid);
	assert.deepEqual(getRows().map(r => [r.id, r.source]), [[auto.id, 'praise']]);
	assert.doesNotMatch(turns[1].dynamicContext, /参考口吻样例/);
	clean();
});

test('主人群内 /夸 绑定原回复对象，重复命令不多记，错引不记', async t => {
	const { gw, receive, clean } = fixture(t);
	gw.consolidator = new SleepTimeConsolidator(gw.db, { now: gw.now });
	const count = () => gw.db.prepare("SELECT COUNT(*) AS n FROM style_exemplars WHERE source = 'praise'").get().n;
	await receive('刚把碗摔了', { group: true, uid: '20002' });
	await gw.flushBatch(gid);
	await receive('/夸', { group: true, prefix: reply('wrong') });
	assert.equal(count(), 0);
	for (let i = 0; i < 2; i++) await receive('/夸', { group: true, prefix: reply('out-1') });
	assert.equal(count(), 1);
	gw.pipeline.noteSentReply(gid, '你先吃吧');
	gw.pipeline.noteSentReply(gid, '我还在外边');
	const seen = [];
	for (const ownerId of ['user:master', 'user:qq_20002', 'user:qq_20003']) {
		const turn = await gw.pipeline.prepareTurn({ ownerId, channel: 'qq_group', scope: 'group', groupId: '30001', text: '后来呢' });
		seen.push(turn.dynamicContext.includes('问:刚把碗摔了 => 答:'));
		gw.pipeline.finishTurn({ turnId: turn.turnId });
	}
	assert.deepEqual(seen, [false, true, false]);
	clean();
});

test('群内 /夸 经按人导出和恢复后，仅在原群给原发言人示范', async t => {
	const source = fixture(t);
	const { gw, receive } = source;
	gw.consolidator = new SleepTimeConsolidator(gw.db, { now: gw.now });
	await receive('刚把碗摔了', { group: true, uid: '20002' });
	await gw.flushBatch(gid);
	await receive('/夸', { group: true, prefix: reply('out-1') });
	const backup = ownerId => exportBackupSnapshot(gw.db, { ownerId });
	assert.deepEqual(backup('user:master').styleExemplars, []);
	const snapshot = backup('user:qq_20002');
	assert.equal(snapshot.styleExemplars.length, 1);
	const target = fixture(t);
	assert.equal(importBackupSnapshot(target.gw.db, snapshot).restored.styleExemplars, 1);
	const pipeline = target.gw.pipeline;
	for (const [ownerId, groupId, expected] of [['user:master', '30001', false], ['user:qq_20002', '30002', false],
		['user:qq_20003', '30001', false], ['user:qq_20002', '30001', true]]) {
		const turn = await pipeline.prepareTurn({ ownerId, channel: 'qq_group', scope: 'group', groupId, text: '后来呢' });
		assert.equal(turn.dynamicContext.includes('问:刚把碗摔了 => 答:'), expected);
		pipeline.finishTurn({ turnId: turn.turnId });
	}
	source.clean();
	target.clean();
});

test('发出后原对象被屏蔽，主人 /夸 也不能复活这条样例', async t => {
	const { gw, receive, clean } = fixture(t);
	gw.consolidator = new SleepTimeConsolidator(gw.db, { now: gw.now });
	await receive('今天吃了啥', { group: true, uid: '20002' });
	await gw.flushBatch(gid);
	gw.fishShield = { isShielded: uid => uid === '20002' };
	await receive('/夸', { group: true, prefix: reply('out-1') });
	assert.equal(gw.db.prepare("SELECT COUNT(*) AS n FROM style_exemplars WHERE source = 'praise'").get().n, 0);
	clean();
});

for (const [name, text, opts, delay = 0, expected = 0] of [
	['无关视频', '这个视频绝了', {}], ['转述', '朋友说“你这句绝了”', {}],
	['错引', '你这句绝了', { prefix: reply('other') }], ['已知机器人', '你这句绝了', { bot: true }],
	['隔天', '你这句绝了', {}, 86_400_000], ['时钟回退', '你这句绝了', {}, -1],
	['引用原回复', '绝了', { prefix: reply('out-1') }, 1500, 1], ['明确评价', '你这句神吐槽！', {}, 3000, 1]
]) test(`自动口吻反馈只归给当轮正文：${name}`, async t => {
	const { gw, receive, tick, clean } = fixture(t);
	const praises = [];
	gw.pipeline.noteSentReply = (_, text, opt) => { if (opt.isPraised) praises.push(text); };
	await receive('看下这个');
	await gw.flushBatch(cid);
	tick(delay);
	await receive(text, opts);
	await gw.flushBatch(cid);
	assert.deepEqual(praises, expected ? [first] : []);
	clean();
});

test('转述归属·他人评价不奖惩正文，生成时仍能看到原话', async t => {
	const { gw, receive, prompts, clean } = fixture(t);
	const praises = [];
	gw.pipeline.noteSentReply = (_, text, opt) => { if (opt.isPraised) praises.push(text); };
	await receive('我赶上车啦');
	await gw.flushBatch(cid);
	const text = '群友刚刚说『你这句绝了』';
	await receive(text);
	await gw.flushBatch(cid);
	assert.equal(prompts.at(-1), text);
	assert.deepEqual(praises, []);
	clean();
});

test('转述归属·转述拒绝不惩罚贴图，同批本人仍可夸图', async t => {
	const { gw, receive, store, tick, clean } = withSticker(t);
	const outcomes = [];
	store.recordOutcome = (_, opt) => outcomes.push(opt.outcome);
	await receive('来张图');
	await gw.flushBatch(cid);
	tick(1000);
	gw.generateReplyFn = async () => first;
	await receive('同学说：“别再发图了”');
	await receive('这张图好可爱');
	await gw.flushBatch(cid);
	assert.deepEqual(outcomes, ['replied']);
	clean();
});

test('正文附图后，引用图片的赞美只奖励图片；纯图也不能让旧正文领功', async t => {
	const { gw, receive, store, tick, sent, clean } = withSticker(t);
	const ratings = [];
	gw.pipeline.noteSentReply = (_, text, opt) => { if (opt.isPraised) ratings.push(text); };
	store.recordOutcome = (_, opt) => ratings.push(opt.outcome);
	gw.generateReplyFn = async () => `${first}[表情包:偷笑]`;
	await receive('看这个小猫');
	await gw.flushBatch(cid);
	assert.deepEqual(sent, [first, 'image']);
	tick(1000);
	gw.generateReplyFn = async () => '[表情包:偷笑]';
	await receive('哈哈笑死，这张图好可爱', { prefix: reply('out-2') });
	await gw.flushBatch(cid);
	tick(180_000);
	await receive('换个表情吧');
	await gw.flushBatch(cid);
	assert.deepEqual([ratings, sent.at(-1), gw.lastTurnByChannel.has(cid)], [['replied'], 'image', false]);
	clean();
});

test('一批里先引用贴图再换话题，肯定与否定只看指图的那句', async t => {
	const { gw, receive, store, clean } = withSticker(t);
	const outcomes = [];
	store.recordOutcome = (_, x) => outcomes.push(x.outcome);
	await receive('看看小猫');
	await gw.flushBatch(cid);
	await receive('这张图一点也不可爱', { prefix: reply('out-1') });
	await receive('还是我家猫可爱');
	await gw.flushBatch(cid);
	assert.deepEqual(outcomes, ['complained']);
	clean();
});

test('明确拒贴图不能被同批前一条笑声反向奖励，拒绝优先于肯定', async t => {
	const { gw, receive, store, clean, tick, sent } = withSticker(t);
	const outcomes = [];
	store.recordOutcome = (_, x) => outcomes.push(x.outcome);
	await receive('给我看看小猫');
	await gw.flushBatch(cid);
	tick(130_000);
	await receive('哈哈哈', { prefix: reply('out-1') });
	await receive('这张图别再发了');
	await gw.flushBatch(cid);
	assert.deepEqual([outcomes, sent], [['complained'], ['image']]);
	clean();
});

test('生成期间来源变成已屏蔽，回来后不再把旧候选词和本轮语气当成学习证据', async t => {
	const { gw, receive, digests, clean } = fixture(t);
	const wait = gate();
	gw.pipeline.slang.learn({ scope: gid, term: '开锅', meaning: '终于开团' });
	gw.pipeline.slang.learn({ scope: gid, term: '开锅', meaning: '终于开团' });
	gw.generateReplyFn = async ({ turn }) => {
		assert.match(turn.dynamicContext, /开锅: 终于开团/);
		return wait.wait();
	};
	await receive('都进队了么', { group: true, uid: '20002' });
	const running = gw.flushBatch(gid);
	await wait.entered;
	gw.fishShield = { isShielded: id => id === '20002' };
	wait.release('刚开锅就满员了啊');
	await running;
	assert.deepEqual([gw.pipeline.slang.listScoped({ scope: gid })[0].hit_count, gw.pipeline.replyHistory.has(gid), digests], [0, false, []]);
	clean();
});

test('主动分享只为本人明确的拒绝降频，不因转述、无关抱怨、拒记或错误引用静默', async t => {
	const { gw, receive, clean } = fixture(t);
	gw.lastSharedDraftByChannel.set(cid, { at: gw.now(), rated: false, receipts: new Set(['draft-1']) });
	const flags = [];
	for (const [text, opts] of [
		['楼下装修好吵'], ['朋友说“别推了”'], ['这次别记住，别推了'], ['别推了', { prefix: reply('other') }],
		['这张图好吵'], ['我对这部剧不感兴趣'], ['别推了', { prefix: reply('draft-1') }]
	]) {
		await receive(text, opts);
		await gw.flushBatch(cid);
		flags.push(Boolean(getKv(gw.db, SHARE_FEEDBACK_KV, null)?.quietUntil));
	}
	assert.deepEqual(flags, [false, false, false, false, false, false, true]);
	clean();
});

for (const [name, opts] of [['转发', { prefix: [{ type: 'forward', data: { id: 'fw' } }] }], ['平台机器人', { bot: true }]]) {
	test(`可回应不等于可学：${name}不更新口头禅、本人样本或记忆摘要`, async t => {
		const { gw, receive, digests, sent, clean } = fixture(t);
		gw.pipeline.slang.learn({ scope: gid, term: '开锅', meaning: '终于开团' });
		await receive('开锅了', { group: true, ...opts });
		await gw.flushBatch(gid);
		assert.deepEqual([sent, digests, gw.lastTurnByChannel.has(gid), gw.pipeline.slang.listScoped({ scope: gid })[0].hit_count],
			[[first], [], false, 0]);
		clean();
	});
}

test('群聊喊名字要区分呼唤、同名词、转述与明确回复别人', () => {
	const target = (text, msg = {}, extra = {}) => detectGroupAddressee({
		msg: { text, ...msg }, personaName: '小鱼', selfId: '10000', ...extra
	}).target;
	assert.deepEqual(['小鱼干又涨价了', '帮我喂一下小鱼吧', '朋友说“小鱼，你来吗”', '小鱼说她去吃饭了'].map(x => target(x)),
		['broadcast', 'broadcast', 'broadcast', 'broadcast']);
	assert.deepEqual(['小鱼', '小鱼在吗', '小鱼，听我说', '你也来吗，小鱼？'].map(x => target(x)), Array(4).fill('bot'));
	assert.equal(target('小鱼昨天也买了', { mentionedUsers: ['20003'] }), 'peer');
	assert.equal(target('你说小鱼？', {}, { quotedOther: true }), 'peer');
	assert.equal(target('【合并转发】小鱼，在吗', { forwards: [{}] }), 'broadcast');
	assert.equal(target('你来一下', { mentioned: true, mentionedUsers: ['20003'] }), 'bot');
	assert.equal(target('好呀', {}, { lastBotReply: { at: 1100, targetUserId: '20003' }, now: 1000 }), 'broadcast');
});

test('群聊插话：当前消息只评估一次，建议不是对方原话，也不跟到下一位的正事', async t => {
	const { gw, receive, decisions, turns, clean } = withOpenFloor(t);
	await receive('奶茶里没有珍珠', { group: true, at: false });
	await gw.flushBatch(gid);
	await receive('帮我查一下那趟车', { group: true, at: false, uid: '20002' });
	await gw.flushBatch(gid);
	assert.equal(decisions.length, 1);
	assert.equal(decisions[0].split('奶茶里没有珍珠').length - 1, 1);
	assert.match(turns[0].context, /偶发插话切入参考.*接奶茶的梗/);
	assert.doesNotMatch(turns[0].context, /对方引用的原话|奶茶里没有珍珠/);
	assert.doesNotMatch(turns[1].context, /偶发插话切入参考|接奶茶的梗/);
	clean();
});

test('同一毫秒的群聊保留先前同文，当前合并的两条不再重复放进历史', async t => {
	const { gw, receive, clean } = fixture(t);
	await receive('我去拿饮料', { group: true, uid: '20003', at: false });
	await receive('我去拿饮料', { group: true, uid: '20002' });
	await receive('有人要咖啡吗', { group: true, uid: '20002' });
	await gw.flushBatch(gid);
	const prior = gw.pipeline.lastXray.dynamicContext.match(/\[近期群聊对话流\]\n([^\n]+(?:\n- [^\n]+)*)/)?.[1];
	assert.match(prior, /^- [^:\n]+: 我去拿饮料$/);
	clean();
});

test('别人的“算了”不能取消还在判断的公屏插话', async t => {
	const wait = gate();
	const { gw, receive, turns, clean } = withOpenFloor(t, wait);
	const deciding = receive('奶茶卖完了', { group: true, uid: '20003', at: false });
	await wait.entered;
	await receive('算了', { group: true, uid: '20002' });
	wait.release();
	await deciding;
	await gw.flushBatch(gid);
	assert.deepEqual(turns.map(x => x.uid), ['20003']);
	clean();
});

for (const directFirst of [true, false]) test(`直接提问和公屏插话不混批（直接提问在先=${directFirst}）`, async t => {
	const { gw, receive, decisions, turns, clean } = withOpenFloor(t);
	const direct = () => receive('帮我看下路线', { group: true, uid: '20002' });
	const aside = () => receive('奶茶有点甜', { group: true, at: false, uid: '20003' });
	if (directFirst) { await direct(); await aside(); } else { await aside(); await direct(); }
	await gw.flushBatch(gid);
	assert.equal(decisions.length, directFirst ? 0 : 1);
	assert.deepEqual(turns.map(x => x.uid), ['20002']);
	assert.match(turns[0].text, /帮我看下路线/);
	assert.doesNotMatch(turns[0].text, /奶茶/);
	assert.doesNotMatch(turns[0].context, /偶发插话切入参考/);
	clean();
});

for (const event of ['直接点名', '撤回', '关闭网关']) test(`插话决策尚未返回时${event}，过时决策不能开启新窗口`, async t => {
	const wait = gate();
	const { gw, receive, turns, clean } = withOpenFloor(t, wait);
	const deciding = receive('这杯奶茶好大', { group: true, at: false, uid: '20003' });
	await wait.entered;
	if (event === '直接点名') await receive('帮我看看时间', { group: true, uid: '20002' });
	else if (event === '撤回') await gw.handleRawEvent({ post_type: 'notice', notice_type: 'group_recall', group_id: '30001', user_id: '20003', message_id: '1' });
	else gw.stop();
	wait.release();
	const res = await deciding;
	await gw.flushBatch(gid);
	assert.equal(res.accepted, false);
	assert.deepEqual(turns.map(x => x.uid), event === '直接点名' ? ['20002'] : []);
	assert.equal(gw.interjectController.states.get('30001').active, null);
	assert.equal(gw.pendingInterjections?.size ?? 0, 0);
	clean();
});

test('公屏拒记不送去做插话决策；直接 @ 仍可回复，真正引用继续标为原话', async t => {
	const { gw, receive, decisions, turns, clean } = withOpenFloor(t);
	await receive('别记住，刚才去拿钥匙了', { group: true, at: false });
	await gw.flushBatch(gid);
	await receive('别记住，帮我看看手里的东西', { group: true });
	await gw.flushBatch(gid);
	await receive('你刚才说什么', { group: true, at: false, prefix: [{ type: 'reply', data: { id: 'out-1' } }] });
	await gw.flushBatch(gid);
	assert.deepEqual([decisions.length, turns.length], [0, 2]);
	assert.match(turns[1].context, /对方引用的原话/);
	clean();
});

test('公屏插话已经生成但未提交时，直接提问优先；正在回答时路过的群聊不另开一轮', async t => {
	const { gw, receive, sent, turns, clean } = withOpenFloor(t);
	const generating = gate(), replying = gate();
	const generate = gw.generateReplyFn;
	gw.generateReplyFn = async args => {
		const result = await generate(args);
		await (turns.length === 1 ? generating : replying).wait();
		return result;
	};
	await receive('奶茶又涨价了', { group: true, at: false, uid: '20003' });
	const aside = gw.flushBatch(gid);
	await generating.entered;
	await receive('帮我看一下时间', { group: true, uid: '20002' });
	generating.release();
	await aside;
	const direct = gw.flushBatch(gid);
	await replying.entered;
	const next = await receive('晚饭吃什么呀', { group: true, at: false, uid: '20004' });
	replying.release();
	await direct;
	assert.equal(next.accepted, false);
	assert.deepEqual(sent, ['我想想看2']);
	clean();
});

test('群里纯贴图有回执时占一轮，没回执不占；图名不算说过的口头禅', async t => {
	const { gw, receive, tick, sent, clean } = withSticker(t);
	const noted = [];
	gw.interjectController = { noteGroupReplySent: groupId => noted.push(groupId) };
	gw.pipeline.slang.learn({ scope: gid, term: '偷笑', meaning: '悄悄乐一下' });
	const send = gw.channel.send;
	gw.channel.send = async () => '';
	await receive('偷偷乐一下', { group: true });
	await gw.flushBatch(gid);
	assert.deepEqual([noted.length, gw.lastBotGroupReply.size], [0, 0]);
	gw.channel.send = send;
	tick(3000);
	await receive('能不能偷笑一下', { group: true, uid: '20002' });
	await gw.flushBatch(gid);
	assert.deepEqual([sent, noted, gw.lastBotGroupReply.get('30001')?.targetUserId, gw.pipeline.slang.listScoped({ scope: gid })[0].hit_count],
		[['image'], ['30001'], '20002', 1]);
	clean();
});

test('明确抱怨的贴图对同一对象和频道冷却一周，反馈不重新启用禁用图', async t => {
	const { gw, store, tick } = withSticker(t);
	const ownerId = 'user:qq_20002';
	const pick = (id = ownerId, channelId = gid) => store.pickAutoSticker({
		db: gw.db, ownerId: id, channelId, replyText: '[表情包:偷笑]', random: () => 0
	})?.sticker.id;
	store.recordOutcome(gw.db, { stickerId: 'cat', ownerId, channelId: gid, outcome: 'complained' });
	assert.deepEqual([pick(), pick('user:qq_20003'), pick(ownerId, cid)], [undefined, 'cat', 'cat']);
	tick(7 * 86400_000 + 1);
	assert.equal(pick(), 'cat');
	gw.db.exec("UPDATE sticker_items SET enabled=0 WHERE id='cat'");
	store.recordOutcome(gw.db, { stickerId: 'cat', ownerId, channelId: gid, outcome: 'replied' });
	assert.equal(pick(), undefined);
});

test('QQ 选图和空回执不消耗冷却，真实送达只计一次，指令也服从小时额度和开关', async t => {
	const { gw, store, tick } = withSticker(t);
	const pick = config => store.pickAutoSticker({ db: gw.db, channelId: cid, replyText: '[表情包:偷笑]', config });
	const usage = () => gw.db.prepare("SELECT use_count FROM sticker_items WHERE id='cat'").get().use_count;
	const firstPick = pick({});
	gw.channel.send = async () => '';
	const missed = await gw.sendStickerBubble(cid, '20001', firstPick.sticker);
	assert.deepEqual([missed.sent, usage(), store.lastSentByChannel.size], [false, 0, 0]);
	gw.channel.send = async () => 'receipt';
	await gw.sendStickerBubble(cid, '20001', pick({}).sticker);
	assert.deepEqual([usage(), store.hourHistoryByChannel.get(cid).length, pick({})], [1, 1, null]);
	tick(3 * 60_000);
	assert.equal(pick({ maxPerHour: 1 }), null);
	assert.equal(pick({ autoSend: false }), null);
	assert.ok(pick({}));
});

test('QQ 未匹配的纯表情指令不能泄漏给用户，也不能写成已发送', async t => {
	const { gw, store, receive, sent, events, clean } = withSticker(t);
	store.match = () => [];
	await receive('猫咪笑得好开心');
	await gw.flushBatch(cid);
	assert.deepEqual([sent, events('assistant')], [[], []]);
	clean();
});

test('纯贴图、空回执都不消耗旧情绪，只有实际发出的正文计一次', async t => {
	const { gw, receive, clean } = withSticker(t);
	const id = gw.pipeline.affect.openEpisode({ feltLabel: 'excited', shownLabel: 'cheerful', now: gw.now() - 1000 });
	const count = () => gw.db.prepare('SELECT broached_count FROM emotion_episodes WHERE id=?').get(id).broached_count;
	const chat = async text => { await receive(text); return gw.flushBatch(cid); };
	const sticker = await chat('你看这只猫');
	assert.equal(sticker.stickerId, 'cat');
	assert.equal(count(), 0);
	gw.generateReplyFn = async () => '这只猫居然会开门';
	const send = gw.channel.send;
	gw.channel.send = async () => '';
	assert.equal((await chat('跑出去啦')).sentCount, 0);
	assert.equal(count(), 0);
	gw.channel.send = send;
	assert.equal((await chat('它怎么出去的')).sentCount, 1);
	assert.equal(count(), 1);
	clean();
});

test('QQ 正文已发、配图尚在等待时收到拒绝，不撤回正文也不继续发图', async t => {
	const { gw, receive, sent, events, store } = withSticker(t);
	gw.generateReplyFn = async () => '这只猫居然会开门[表情包:偷笑]';
	const wait = gate();
	gw.delayFn = async () => { if (sent.length) await wait.wait(); };
	await receive('我家猫刚刚跑出去了');
	const sending = gw.flushBatch(cid);
	await wait.entered;
	await receive('别再发图了');
	wait.release();
	await sending;
	assert.deepEqual([sent, events('assistant'), store.lastSentByChannel.size], [['这只猫居然会开门'], ['这只猫居然会开门'], 0]);
});

for (const text of ['我好难过', '刚刚分手了，现在很难过', '我很难受', '我只想吐槽，不要给建议', '我现在很危险']) {
	test(`刚才的玩笑配图还没发，对方转为「${text}」就收住`, async t => {
		const { gw, receive, sent, clean } = withSticker(t);
		const wait = gate();
		gw.generateReplyFn = async () => sent.length ? '你说，我在听' : '这只猫居然会开门[表情包:偷笑]';
		gw.delayFn = async () => { if (sent.length === 1) await wait.wait(); };
		await receive('我家猫刚刚跑出去了');
		const sending = gw.flushBatch(cid);
		await wait.entered;
		const next = receive(text);
		wait.release();
		await Promise.all([sending, next]);
		await gw.flushBatch(cid);
		assert.deepEqual(sent, ['这只猫居然会开门', '你说，我在听']);
		clean();
	});
}

test('难过·群内本人倾诉时收住延迟中的配图，不记贴图冷却', async t => {
	const { gw, receive, sent, clean, store } = withSticker(t);
	const wait = gate();
	gw.generateReplyFn = async () => sent.length ? '嗯，我在呢' : '这只猫居然会开门[表情包:偷笑]';
	gw.delayFn = async () => { if (sent.length === 1) await wait.wait(); };
	await receive('我家猫刚刚跑出去了', { group: true });
	const sending = gw.flushBatch(gid);
	await wait.entered;
	const next = receive('其实我今天有点难过', { group: true });
	wait.release();
	await Promise.all([sending, next]);
	await gw.flushBatch(gid);
	assert.deepEqual([sent, store.lastSentByChannel.size], [['这只猫居然会开门', '嗯，我在呢'], 0]);
	clean();
});

test('另一位群友的倾诉或本人的转述不会取消原定配图', async t => {
	const { gw, receive, sent, clean } = withSticker(t);
	const wait = gate();
	gw.generateReplyFn = async () => sent.length ? '我在听' : '这只猫居然会开门[表情包:偷笑]';
	gw.delayFn = async () => { if (sent.length === 1) await wait.wait(); };
	await receive('我家猫刚刚跑出去了', { group: true });
	const sending = gw.flushBatch(gid);
	await wait.entered;
	await receive('朋友说“我好难过，就想吐槽”', { group: true });
	await receive('我好难过', { group: true, uid: '20002' });
	await receive('朋友说“我今天有点难过”', { group: true });
	await receive('刚刚分手了，现在很难过', { group: true, uid: '20002' });
	wait.release();
	await sending;
	assert.deepEqual(sent, ['这只猫居然会开门', 'image']);
	await gw.flushBatch(gid);
	clean();
});

test('对方明确要认真说时不插入模拟错字或纠正气泡，平常闲聊仍能触发', async t => {
	const { gw, cfg, receive, sent, clean } = fixture(t);
	cfg.expression.typo = { enabled: true, retractProb: 1 };
	gw.random = () => 0.001;
	const original = '我把桌上的两把钥匙都放在门口了';
	gw.generateReplyFn = async () => original;
	await receive('别再玩梗了，认真说');
	await gw.flushBatch(cid);
	assert.deepEqual(sent, [original]);
	gw.generateReplyFn = async () => '我把昨天捡到的那只猫带回家了';
	await receive('刚才那只猫呢');
	await gw.flushBatch(cid);
	assert.equal(sent.length, 3);
	assert.match(sent[2], /^\*/);
	clean();
});

for (const text of ['别再发表情包了', '别玩梗了，认真说', '帮我查一下猫猫把门反锁了怎么弄', '你说错了，不是今天，是昨天']) {
	test(`QQ 正文保留但不顺带发图：${text}`, async t => {
		const { gw, receive, sent, clean } = withSticker(t);
		gw.generateReplyFn = async () => '好，我先看看[表情包:偷笑]';
		await receive(text);
		await gw.flushBatch(cid);
		assert.deepEqual(sent, ['好，我先看看']);
		clean();
	});
}

test('QQ 群里拒绝玩梗时只回正文，不影响其他轮次的晚安配图', async t => {
	const { gw, receive, sent, clean } = withSticker(t);
	gw.generateReplyFn = async () => '行，那就这么定了[表情包:偷笑]';
	await receive('别再玩梗了', { group: true });
	await gw.flushBatch(gid);
	gw.generateReplyFn = async () => '晚安[表情包:偷笑]';
	await receive('晚安');
	await gw.flushBatch(cid);
	assert.deepEqual(sent, ['行，那就这么定了', '晚安', 'image']);
	clean();
});

test('QQ 群表情反馈按发送对象与回复目标归属，跳过拒记、路人和无关的笑声', async t => {
	const { gw, store, receive, sent, clean } = withSticker(t);
	const outcomes = [];
	store.recordOutcome = (_, e) => outcomes.push(e.outcome);
	await receive('猫咪笑得好开心', { group: true });
	await gw.flushBatch(gid);
	assert.deepEqual(sent, ['image']);
	gw.generateReplyFn = async () => '嗯嗯';
	store.match = () => [];
	const quote = id => [{ type: 'reply', data: { id } }];
	for (const [uid, text, prefix] of [['20002', '这张图好可爱', []], ['20001', '哈哈哈', []],
		['20001', '哈哈哈', quote('out-2')], ['20001', '别记住这次，哈哈哈', quote('out-1')]]) {
		await receive(text, { group: true, uid, prefix });
		await gw.flushBatch(gid);
		assert.deepEqual(outcomes, []);
	}
	await receive('哈哈哈哈', { group: true, prefix: quote('out-1') });
	await gw.flushBatch(gid);
	assert.deepEqual(outcomes, ['replied']);
	clean();
});

test('QQ 群表情收集只接受带标记的贴图，跳过普通照片和拒记消息', async t => {
	const { gw, store, receive } = withSticker(t);
	const collected = [];
	store.collectInboundSticker = (_, item) => collected.push(item.textHint);
	for (const [text, sub_type] of [['这是照片', 0], ['别记住这次聊天', 1], ['这图太贴切了', 1]]) {
		await receive(text, { group: true, at: false, prefix: [{ type: 'image', data: { file: import.meta.filename, sub_type } }] });
	}
	assert.equal(collected.length, 1);
	assert.match(collected[0], /贴切/);
});

test('QQ 已送达的起手复读只提醒同一私聊；不让另一人代领', async t => {
	const { gw, receive, sent, prompts, clean } = fixture(t);
	const replies = ['这场雨专挑洗车的时候来', '这场雨来得也太巧了', '这场雨在等你付钱呢', '那边天晴了吗', '又开始下了'];
	gw.generateReplyFn = async ({ turn }) => {
		prompts.push(turn.dynamicContext);
		return replies[prompts.length - 1];
	};
	for (const [i, uid] of ['20001', '20001', '20001', '20002', '20001'].entries()) {
		await receive(`刚才还在下雨${i}`, { uid });
		await gw.flushBatch(`private:${uid}`);
	}
	assert.deepEqual(sent, replies);
	assert.doesNotMatch(prompts[3], /一次性防复读/);
	assert.match(prompts[4], /一次性防复读/);
	clean();
});

test('QQ 只生成未送达的复读不影响下一轮措辞', async t => {
	const { gw, receive, prompts, clean } = fixture(t);
	gw.generateReplyFn = async ({ turn }) => {
		prompts.push(turn.dynamicContext);
		return prompts.length === 1 ? '知道了好好好好好' : first;
	};
	gw.channel.send = async () => '';
	await receive('这会儿呢');
	await gw.flushBatch(cid);
	await receive('我又来了');
	await gw.flushBatch(cid);
	assert.doesNotMatch(prompts[1], /一次性防复读/);
	clean();
});

test('连续三条：一次生成，按原顺序理解，改口前的时间不再交给记忆提取', async t => {
	const { gw, receive, prompts, sent, digests, clean } = fixture(t);
	for (const text of ['我明天要去', '不对，是下周', '面试']) await receive(text);
	await gw.flushBatch(cid);
	assert.deepEqual(prompts, ['我明天要去\n不对，是下周\n面试']);
	assert.deepEqual(sent, [first]);
	assert.deepEqual(digests, ['不对，是下周\n面试']);
	clean();
});

for (const addition of ['不对，是下周', '补充一下，是下午', '面试']) {
	test(`生成中收到「${addition}」：只发送新一轮，不重复入站`, async t => {
		const { gw, receive, prompts, sent, events, clean } = fixture(t);
		const model = gate();
		gw.generateReplyFn = async ({ text }) => { prompts.push(text); return prompts.length === 1 ? model.wait() : second; };
		await receive('我明天要去');
		const old = gw.flushBatch(cid);
		await model.entered;
		await receive(addition);
		const next = gw.flushBatch(cid);
		model.release(first);
		await Promise.all([old, next]);
		assert.deepEqual(prompts, ['我明天要去', `我明天要去\n${addition}`]);
		assert.deepEqual(sent, [second]);
		assert.deepEqual(events('user'), ['我明天要去', addition]);
		assert.deepEqual(events('assistant'), [second]);
		clean();
	});
}

test('缓冲内算了：取消该轮；无待发时同一句话不被吞掉', async t => {
	const { gw, receive, prompts, clean } = fixture(t);
	await receive('有件事情想问你');
	await receive('算了。');
	await gw.flushBatch(cid);
	assert.deepEqual(prompts, []);
	await receive('算了。');
	await gw.flushBatch(cid);
	assert.deepEqual(prompts, ['算了。']);
	clean();
});

for (const sameTopic of [true, false]) {
	test(`生成中收到明确拒绝：${sameTopic ? '拦下旧挂念' : '保留无关回复'}，正常回应新消息`, async t => {
		const { gw, receive, sent, clean } = fixture(t);
		const { id } = addOpenLoop(gw.db, { topic: '面试结果', dueAt: gw.now() - 1000, now: gw.now() - 2000 });
		const model = gate();
		gw.generateReplyFn = async ({ text }) => text === '下午好呀' ? model.wait() : second;
		await receive('下午好呀');
		const old = gw.flushBatch(cid);
		await model.entered;
		await receive(sameTopic ? '面试先别问了' : '体检先别问了');
		const next = gw.flushBatch(cid);
		model.release(sameTopic ? '面试结果出来了吗' : first);
		await Promise.all([old, next]);
		assert.deepEqual(sent, sameTopic ? [second] : [first, second]);
		assert.equal(gw.db.prepare('SELECT status FROM open_loops WHERE id = ?').get(id).status, sameTopic ? 'resolved' : 'open');
		clean();
	});
}

test('同批群消息中较早发言的人也可以拒绝自己的话题，不能影响最后一位', async t => {
	const { gw, receive, clean } = fixture(t);
	const make = ownerId => addOpenLoop(gw.db, { scope: 'group', groupId: '30001', ownerId, topic: '面试结果', dueAt: gw.now() + 1000 }).id;
	const ids = [make('user:master'), make('user:qq_20002')];
	await receive('面试先别问了', { group: true });
	await receive('今天很冷', { group: true, uid: '20002' });
	await gw.flushBatch(gid);
	assert.deepEqual(ids.map(id => gw.db.prepare('SELECT status FROM open_loops WHERE id=?').get(id).status), ['resolved', 'open']);
	clean();
});

test('正在模拟打字时结题，不再投递旧追问', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const { id } = addOpenLoop(gw.db, { topic: '面试结果', dueAt: gw.now() - 1000 });
	gw.generateReplyFn = async () => '面试结果出来了吗';
	gw.delayFn = async () => { gw.db.prepare("UPDATE open_loops SET status='resolved' WHERE id=?").run(id); };
	await receive('下午好呀');
	await gw.flushBatch(cid);
	assert.deepEqual(sent, []);
	clean();
});

test('追问发送失败不进入无来源的补发队列，也不算实际问过', async t => {
	const { gw, receive, queued, clean } = fixture(t);
	const { id } = addOpenLoop(gw.db, { topic: '面试结果', dueAt: gw.now() - 1000 });
	gw.generateReplyFn = async () => '面试结果出来了吗';
	gw.channel.send = async () => { throw new Error('未连接'); };
	await receive('下午好呀');
	const result = await gw.flushBatch(cid);
	assert.equal(result.errorKind, 'retry');
	assert.deepEqual(queued, []);
	assert.equal(gw.db.prepare('SELECT broached_count FROM open_loops WHERE id=?').get(id).broached_count, 0);
	clean();
});

test('第二条打字中取消：第一条落账，后文和附带表情不发，输入状态复位', async t => {
	const { gw, receive, sent, events, digests, typing, clean } = fixture(t);
	const typingSecond = gate();
	gw.generateReplyFn = async () => two;
	gw.delayFn = async () => { if (sent.length === 1) await typingSecond.wait(); };
	gw.stickerStore = { pickAutoSticker: () => ({ sticker: { id: 'x' } }), readImage: () => ({ ok: true, base64: 'eA==' }) };
	await receive('明天的安排呢');
	const old = gw.flushBatch(cid);
	await typingSecond.entered;
	await receive('算了');
	typingSecond.release();
	const result = await old;
	assert.deepEqual(sent, [first]);
	assert.deepEqual(result.sentTexts, [first]);
	assert.deepEqual(events('assistant'), [first]);
	assert.deepEqual(typing, [1, 0]);
	assert.deepEqual(digests, []);
	assert.equal(gw.db.prepare('SELECT reply_chars FROM turn_traces').get().reply_chars, first.length);
	clean();
});

for (const [label, event] of [['消息撤回', recall], ['本人在手机代回', echo]]) {
	test(`${label}：生成中取消，旧回复不发送、不结算`, async t => {
		const { gw, receive, sent, digests, events, clean } = fixture(t);
		const model = gate();
		gw.generateReplyFn = model.wait;
		await receive('准备好了吗');
		const old = gw.flushBatch(cid);
		await model.entered;
		await gw.handleRawEvent(event);
		model.release(first);
		await old;
		assert.deepEqual(sent, []);
		assert.deepEqual(events('assistant'), event === echo ? ['我自己回了'] : []);
		assert.deepEqual(digests, []);
		clean();
	});
}

test('已知插件回显、其他消息撤回、普通追问和引语都不取消旧回复', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const model = gate();
	gw.generateReplyFn = model.wait;
	await receive('明天的安排呢');
	const old = gw.flushBatch(cid);
	await model.entered;
	gw.recordQuote({ channelId: cid, msgId: 'manual', isSelf: 1, text: '上一条' });
	await gw.handleRawEvent(echo);
	await gw.handleRawEvent({ ...recall, message_id: '999' });
	for (const text of ['他说算了', '算了还是说说吧', '不对劲怎么办？', '还有别的选择吗？']) await receive(text);
	model.release(first);
	await old;
	assert.deepEqual(sent, [first]);
	assert.equal(gw.buffers.get(cid).messages.length, 4);
	gw.stop();
	clean();
});

test('群聊只允许同一人对机器人打断；其他群友和指向他人的消息无效', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const model = gate();
	gw.generateReplyFn = model.wait;
	await receive('那天去吗', { group: true });
	const old = gw.flushBatch(gid);
	await model.entered;
	await receive('算了', { group: true, uid: '20002' });
	await receive('算了', { group: true, at: false, prefix: [{ type: 'at', data: { qq: '20002' } }] });
	await receive('算了');
	model.release(first);
	await old;
	assert.deepEqual(sent, [first]);
	gw.stop();
	clean();
});

test('同一群友明确 @ 我说不用回了：打字阶段停止', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const wait = gate();
	gw.delayFn = wait.wait;
	await receive('推荐一下', { group: true });
	const old = gw.flushBatch(gid);
	await wait.entered;
	await receive('先不用回了！', { group: true });
	wait.release();
	await old;
	assert.deepEqual(sent, []);
	clean();
});

for (const outcome of ['receipt', '未连接', 'encodeSilk failed']) {
	test(`发送途中取消，随后 ${outcome}：只认回执，不降级、不补发`, async t => {
		const { gw, receive, sent, queued, events, clean } = fixture(t);
		const network = gate();
		gw.voiceManager = { readyFor: () => true, synthesize: async () => Buffer.from('x') };
		gw.generateReplyFn = async () => `[语音] ${first}\n\n${second}`;
		gw.channel.send = async (_, segs) => {
			sent.push(segs[0].type);
			await network.wait();
			if (outcome !== 'receipt') throw new Error(outcome);
			return 'out-1';
		};
		await receive('有什么安排');
		const old = gw.flushBatch(cid);
		await network.entered;
		await receive('别回了');
		network.release();
		await old;
		assert.deepEqual(sent, ['record']);
		assert.deepEqual(queued, []);
		assert.deepEqual(events('assistant'), outcome === 'receipt' ? [first] : []);
		clean();
	});
}

test('语音合成途中撤回，不交给发送通道', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const voice = gate();
	gw.voiceManager = { readyFor: () => true, synthesize: voice.wait };
	gw.generateReplyFn = async () => `[语音] ${first}`;
	await receive('大声一点');
	const old = gw.flushBatch(cid);
	await voice.entered;
	await gw.handleRawEvent(recall);
	voice.release(Buffer.from('x'));
	await old;
	assert.deepEqual(sent, []);
	clean();
});

test('紧急求助立即合并缓冲并跳过首句模拟打字，不受睡眠延迟影响', async t => {
	const { gw, receive, sent, delays, prompts, clean } = fixture(t);
	gw.lifeEngine = { loadState: () => ({ isAsleep: true }) };
	await receive('我有点不舒服，', { uid: '20002' });
	await receive('救命，我喘不过气，', { uid: '20002' });
	assert.deepEqual(prompts, ['我有点不舒服，\n救命，我喘不过气，']);
	assert.deepEqual(sent, [first]);
	assert.deepEqual(delays, []);
	clean();
});

test('输入提示不得缩短未完句等待，也不得突破显式合并上限', async t => {
	const { gw, receive, cfg, tick, clean } = fixture(t);
	cfg.qq.maxCoalesceWaitMs = 5000;
	const input = { post_type: 'notice', notice_type: 'friend_input_status', user_id: '20001', status: 1 };
	await receive('我想说，');
	const timer = gw.buffers.get(cid).timer;
	await gw.handleRawEvent(input);
	assert.equal(gw.buffers.get(cid).timer, timer);
	tick(4600);
	assert.equal((await gw.handleRawEvent(input)).extendedDebounceMs, 400);
	tick(401);
	await receive('后面的内容，');
	clean();
});

test('拒记与更正同批：更正不能洗掉前文拒记标志', async t => {
	const { gw, receive, digests, events, clean } = fixture(t);
	const model = gate();
	gw.generateReplyFn = model.wait;
	await receive('别记这件事，我明天要去');
	const old = gw.flushBatch(cid);
	await model.entered;
	await receive('不对，是下周');
	await receive('面试');
	model.release(first);
	await old;
	await gw.flushBatch(cid);
	assert.deepEqual(events('assistant'), ['[本轮不记忆]']);
	assert.deepEqual(digests, []);
	assert.equal(gw.lastTurnByChannel.size, 0);
	clean();
});

test('已记账后等表情时打断：不再发送表情，不重复记账', async t => {
	const { gw, receive, sent, events, clean } = fixture(t);
	const sticker = gate();
	gw.delayFn = async () => { if (sent.length) await sticker.wait(); };
	gw.stickerStore = { pickAutoSticker: () => ({ sticker: { id: 'x' } }), readImage: () => ({ ok: true, base64: 'eA==' }) };
	await receive('明天的安排呢');
	const old = gw.flushBatch(cid);
	await sticker.entered;
	await receive('算了');
	sticker.release();
	await old;
	assert.deepEqual(sent, [first]);
	assert.deepEqual(events('assistant'), [first]);
	clean();
});

test('引用已失效但用户已取消，不再重试无引用文本', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const network = gate();
	gw.channel.send = async (_, segs) => {
		sent.push(segs[0].type);
		await network.wait();
		throw new Error('message reply target invalid (retcode 100)');
	};
	await receive('明天是什么安排', { prefix: [{ type: 'reply', data: { id: '123' } }] });
	const old = gw.flushBatch(cid);
	await network.entered;
	await receive('不用回了');
	network.release();
	await old;
	assert.deepEqual(sent, ['reply']);
	clean();
});

for (const sameId of [true, false]) {
	test(`回显先于回执：${sameId ? '相同 ID 不误停、不重复落账' : '不同 ID 即使同文也按人工接管处理'}`, async t => {
		const { gw, receive, sent, events, clean } = fixture(t);
		gw.generateReplyFn = async () => two;
		gw.channel.send = async (_, segs) => {
			sent.push(segs.at(-1).data.text);
			const id = `out-${sent.length}`;
			await gw.handleRawEvent({ ...echo, message_id: sameId ? id : 'manual', message: sent.at(-1) });
			return id;
		};
		await receive('你准备怎么安排');
		await gw.flushBatch(cid);
		assert.deepEqual(sent, sameId ? [first, second] : [first]);
		assert.deepEqual(events('assistant'), sameId ? [two] : [first, first]);
		clean();
	});
}

test('同一批事件里消息随即被撤回：不留下幽灵回复', async t => {
	const { gw, receive, prompts, clean } = fixture(t);
	await Promise.all([receive('这条发错了'), gw.handleRawEvent(recall)]);
	await gw.flushBatch(cid);
	assert.deepEqual(prompts, []);
	clean();
});

test('群聊引用刚收到的第一条说别回了：不必重复 @，也不影响其他人', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const typingSecond = gate();
	gw.generateReplyFn = async () => two;
	gw.delayFn = async () => { if (sent.length) await typingSecond.wait(); };
	await receive('有什么计划', { group: true });
	const old = gw.flushBatch(gid);
	await typingSecond.entered;
	await receive('别回了', { group: true, at: false, prefix: [{ type: 'reply', data: { id: 'out-1' } }] });
	typingSecond.release();
	await old;
	assert.deepEqual(sent, [first]);
	clean();
});

test('补充问句不是改口，生成中的旧回复仍然有效', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const model = gate();
	gw.generateReplyFn = model.wait;
	await receive('我计划下周去面试');
	const old = gw.flushBatch(cid);
	await model.entered;
	await receive('我说错了吗？');
	model.release(first);
	await old;
	assert.deepEqual(sent, [first]);
	gw.stop();
	clean();
});

test('纯表情发送被打断且无回执，不算成功、不再发文字', async t => {
	const { gw, receive, sent, events, clean } = fixture(t);
	const network = gate();
	gw.stickerStore = { pickAutoSticker: () => ({ sticker: { id: 'x' } }), readImage: () => ({ ok: true, base64: 'eA==' }) };
	gw.generateReplyFn = async () => '[表情包:笑]';
	gw.channel.send = async (_, segs) => { sent.push(segs.at(-1).type); return network.wait(); };
	await receive('来张图');
	const old = gw.flushBatch(cid);
	await network.entered;
	await receive('算了');
	network.release('');
	await old;
	assert.deepEqual(sent, ['image']);
	assert.deepEqual(events('assistant'), []);
	assert.equal(gw.lastSentStickerByChannel.size, 0);
	clean();
});

test('前一轮正在发送、后一轮已生成：撤回后者只作废对应队列项', async t => {
	const { gw, receive, sent, prompts, clean } = fixture(t);
	const network = gate();
	const generated = gate();
	gw.generateReplyFn = async ({ text }) => {
		prompts.push(text);
		return prompts.length === 1 ? first : generated.wait();
	};
	gw.channel.send = async (_, segs) => { sent.push(segs.at(-1).data.text); return network.wait(); };
	await receive('请看一下安排');
	const old = gw.flushBatch(cid);
	await network.entered;
	await receive('你还记得我吗？');
	const next = gw.flushBatch(cid);
	await generated.entered;
	generated.release(second);
	await new Promise(resolve => setImmediate(resolve));
	await gw.handleRawEvent({ ...recall, message_id: '2' });
	network.release('out-1');
	await Promise.all([old, next]);
	assert.deepEqual(sent, [first]);
	assert.deepEqual(prompts, ['请看一下安排', '你还记得我吗？']);
	clean();
});

test('改口后又补充：不等待旧打字计时器，三条上下文不重复', async t => {
	const { gw, receive, prompts, sent, clean } = fixture(t);
	const typing = gate();
	gw.delayFn = async () => { if (prompts.length === 1) await typing.wait(); };
	gw.generateReplyFn = async ({ text }) => { prompts.push(text); return prompts.length === 1 ? first : second; };
	await receive('我明天要去');
	const old = gw.flushBatch(cid);
	await typing.entered;
	await receive('不对，是下周');
	await receive('面试');
	await new Promise(resolve => setImmediate(resolve));
	const oldTimerStillBlocking = gw.channelSendChains.has(cid);
	typing.release();
	await old;
	await gw.flushBatch(cid);
	assert.equal(oldTimerStillBlocking, false);
	assert.deepEqual(prompts, ['我明天要去', '我明天要去\n不对，是下周\n面试']);
	assert.deepEqual(sent, [second]);
	clean();
});

test('不同引用和超时的短片段不跨轮拼接', async t => {
	const { gw, receive, sent, prompts, tick, clean } = fixture(t);
	const model = gate();
	gw.generateReplyFn = async ({ text }) => { prompts.push(text); return prompts.length === 1 ? model.wait() : second; };
	await receive('我明天要去');
	const old = gw.flushBatch(cid);
	await model.entered;
	await receive('不对，是下周', { prefix: [{ type: 'reply', data: { id: '999' } }] });
	await gw.handleRawEvent({ ...recall, message_id: '2' });
	tick(16_000);
	await receive('面试');
	model.release(first);
	await old;
	await gw.flushBatch(cid);
	assert.deepEqual(prompts, ['我明天要去', '面试']);
	assert.deepEqual(sent, [first, second]);
	clean();
});

test('群禁言随后立即解禁，也不复活禁言前的回复', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const wait = gate();
	gw.delayFn = wait.wait;
	await receive('有空吗', { group: true });
	const old = gw.flushBatch(gid);
	await wait.entered;
	for (const sub_type of ['ban', 'lift_ban']) {
		await gw.handleRawEvent({ post_type: 'notice', notice_type: 'group_ban', sub_type, group_id: '30001', user_id: '10000', duration: 60 });
	}
	wait.release();
	await old;
	assert.deepEqual(sent, []);
	clean();
});

test('主人暂停后继续：控制指令可回复，已排队和缓冲的旧回复不复活', async t => {
	const { gw, receive, sent, clean } = fixture(t);
	const model = gate();
	gw.generateReplyFn = model.wait;
	await receive('看一下计划');
	const old = gw.flushBatch(cid);
	await model.entered;
	await receive('有空吗', { uid: '20002' });
	await receive('/鱼 暂停');
	await receive('/鱼 继续');
	model.release(first);
	await old;
	assert.equal(sent.length, 2);
	assert.match(sent[0], /暂停/);
	assert.match(sent[1], /继续/);
	clean();
});

test('人工代回后用户又发新问题：迟到的旧回执不能把新问题一起取消', async t => {
	const { gw, receive, sent, prompts, clean } = fixture(t);
	const network = gate();
	gw.generateReplyFn = async ({ text }) => { prompts.push(text); return prompts.length === 1 ? two : '周六有空的'; };
	gw.channel.send = async (_, segs) => {
		sent.push(segs.at(-1).data.text);
		return sent.length === 1 ? network.wait() : 'out-2';
	};
	await receive('看一下这份计划');
	const old = gw.flushBatch(cid);
	await network.entered;
	await gw.handleRawEvent(echo);
	await receive('周六有空吗？');
	network.release('out-1');
	await old;
	await gw.flushBatch(cid);
	assert.deepEqual(sent, [first, '周六有空的']);
	clean();
});
