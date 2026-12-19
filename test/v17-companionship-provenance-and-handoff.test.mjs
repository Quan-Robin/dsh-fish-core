import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, getKv, setKv, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import * as store from '../lib/memory/store.js';
import * as rollups from '../lib/memory/rollups.js';
import { addNote, readNote, searchNoteCovers } from '../lib/memory/notes.js';
import * as chunk from '../lib/memory/chunker.js';
import { closeFollowup, followupBoundary, mentionsLoop, pickDueOpenLoop, staleFollowupCue } from '../lib/memory/open-loops.js';
import { nightlyForgetting, runSelectiveForgetting, temporalValue } from '../lib/memory/temporal-forgetting.js';
import { TurnReceiptStore } from '../lib/memory/receipts.js';
import { hybridRecall, ebbinghausDecay } from '../lib/retrieval/recall.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import * as deep from '../lib/dialogue/deep-learner.js';

const DAY = 86400000, T = Date.parse('2026-12-07T12:00:00+08:00');
const works = '柳堤 细雨廊 芦苇滩 石灰桥 借风人 雁字书 平房区 透光纸 邮票盒 贝壳罐 旧票夹 茶样匣 早饭摊 窗台菜 夜跑圈 阳台桌 无声站 白帆号 六点钟 屋檐下 照相铺 山间邮 沙漏镇 水族馆'.split(' ');
const channelId = 'dsh:main', ownerId = 'user:master';
const scope = { ownerId, scope: 'private', groupId: '' };
function database(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	return db;
}
const event = (db, content, extra = {}) => store.recordEvent(db, { channelId, now: T, content, ...extra });
const atom = (db, content, extra = {}) => {
	const out = store.addMemory(db, { kind: 'episode', importance: 0.25, bypassGate: true, now: T, content, ...extra });
	assert.ok(out.stored, out.reason);
	return out.id;
};
const get = (db, id) => db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(id);

test('G1 作者以真实事件为准，编辑留源；独立来源只在同一对象和频道临时合读', t => {
	const db = database(t);
	const mine = event(db, '山间邮留一盏灯'), fish = event(db, '山间邮留一片叶', { role: 'assistant' });
	const a = atom(db, '山间邮留一盏灯', { sourceEventId: mine, author: 'user' });
	const b = atom(db, '山间邮留一片叶', { sourceEventId: fish, personaNote: '折角' });
	assert.equal(get(db, b).speaker_role, 'assistant');
	for (const opts of [{ author: 'user' }, { ownerId: 'user:other' }, { scope: 'group', groupId: '1' },
		{ author: 'assistant', speakerRole: 'user' }, { sourceEventId: event(db, '这次别记') }]) {
		assert.equal(store.addMemory(db, { content: '不能错绑作品来源', sourceEventId: fish, ...opts }).stored, false);
	}
	assert.equal(store.editMemory(db, { id: b, author: 'user' }).ok, false);
	const edited = store.editMemory(db, { id: b, content: '山间邮留一片红叶', now: T + 1 });
	const row = get(db, edited.id);
	assert.deepEqual([row.speaker_role, row.source_event_id, row.persona_note], ['assistant', fish, '折角']);
	const read = (extra = {}) => rollups.composeWorkExcerpt(db, { channelId, workId: '山间邮', memoryIds: [a, edited.id], now: T + 3, ...extra });
	assert.deepEqual(read().parts.map(x => x.author), ['user', 'assistant']);
	assert.match(read().text, /红叶/u);
	for (const extra of [{ channelId: 'private:1' }, { ownerId: 'user:other' }, { workId: '' }]) assert.equal(read(extra).text, '');
	const note = addNote(db, { title: '合作', body: '依赖封面', sources: { memoryIds: [a] } });
	const independent = addNote(db, { title: '合作', body: '独立封面', sources: { eventIds: [fish] } });
	store.forgetMemory(db, a, T + 2);
	assert.deepEqual(read().parts.map(x => x.author), ['assistant']);
	assert.equal(readNote(db, note), null);
	assert.equal(readNote(db, independent).body, '独立封面');
	assert.equal(get(db, edited.id).status, 'active');
});

for (const phase of ['before', 'waiting', 'saved', 'compacted']) for (const fallback of [false, true]) {
	test(`G1 ${phase} / ${fallback ? '失败回退' : '生成'}：第八日 L1 撤回 0/24，另一侧 24/24`, async t => {
		const db = database(t);
		let revoked = 0, retained = 0, calls = 0;
		for (const [i, work] of works.entries()) {
			const ownerId = `user:artist${i}`, group = { ownerId };
			const lines = [`${work}留青灯`, `${work}画白帆`];
			const ids = lines.map((s, n) => {
				const role = n ? 'assistant' : 'user';
				const sourceEventId = event(db, s, { ownerId, role });
				return atom(db, s, { ownerId, speakerRole: role, sourceEventId });
			});
			event(db, '屋外雨停了', { ownerId });
			const remove = () => assert.ok(store.forgetMemory(db, ids[i % 2], T + 4000).deleted);
			const book = new rollups.EpisodeRollupStore(db, { now: () => T + 5000 });
			if (phase === 'before') remove();
			let input;
			const day = await book.rollupDayFromLedger({ ...group, dateKey: '2026-12-07', completeFn: async ({ prompt }) => {
				input = prompt; calls++;
				await Promise.resolve();
				if (phase === 'waiting') remove();
				if (fallback) throw new Error('offline');
				return { text: '今天一起聊了' + lines.filter(s => prompt.includes(s)).join('；') };
			} });
			assert.equal(input.includes(lines[i % 2]), phase !== 'before');
			assert.ok(day.written);
			if (phase === 'saved') remove();
			for (let d = 1; d <= 7; d++) book.upsert({ ...group, periodKey: `2026-12-${String(7 + d).padStart(2, '0')}`, text: '街上的铃声', fromTs: T + d * DAY, toTs: T + d * DAY });
			assert.equal(book.compactHierarchy(group).mergedWeeks, 1);
			if (phase === 'compacted') remove();
			const l1 = new rollups.EpisodeRollupStore(db, { now: () => T + 8 * DAY }).renderSkeleton(group);
			revoked += Number(l1.includes(lines[i % 2]));
			retained += Number(l1.includes(lines[1 - i % 2]));
		}
		assert.deepEqual({ calls, revoked, retained }, { calls: 24, revoked: 0, retained: 24 });
	});
}

test('G1 宽泛改口只筛当前同作长期规则；一次代班、已完成不顶替长期，原文可查', t => {
	const db = database(t), workId = '山间邮';
	const old = atom(db, '山间邮长期分工：对方来收尾', { kind: 'boundary' });
	const scene = atom(db, '山间邮屋顶留灯');
	const latest = store.recordExtractedCorrection(db, { supersedeTopic: workId, newContent: '山间邮以后改由小鱼收尾', now: T + 1 });
	assert.ok(latest.ok);
	atom(db, '山间邮这回对方代班', { now: T + 2 });
	atom(db, '山间邮这回对方做完了', { now: T + 3 });
	atom(db, '山间邮局长期分工：对方来收尾', { kind: 'boundary', now: T + 4 });
	const current = () => store.currentWorkAssignment(db, { workId, now: T + 9 });
	assert.equal(current().id, latest.id);
	assert.equal(get(db, old).status, 'active');
	assert.equal(get(db, scene).status, 'active');
	const exact = store.applyCorrection(db, { newContent: '山间邮以后改由对方收尾', supersedeIds: [latest.id], now: T + 5 });
	assert.equal(current().id, exact.id);
	assert.equal(get(db, latest.id).status, 'superseded');
});

for (const cid of [channelId, 'qq_private']) test(`G2 ${cid} 双向离场，点名 24/24 对，次日闲聊 0/24`, t => {
	const db = database(t);
	for (const workId of works) for (const who of ['我', '你']) {
		const ownerId = `user:${workId}${who}`, opts = { channelId: cid, ownerId };
		chunk.saveSessionCheckpoint(db, { ...opts, unresolvedCue: '之前的旧事', now: T });
		chunk.saveSessionCheckpoint(db, { ...opts, lastUserText: `我先走了，${workId}留给${who}做`, now: T + 5 });
		chunk.saveSessionCheckpoint(db, { ...opts, unresolvedCue: '在途的旧事', createdAt: T + 1, now: T + 8 });
	}
	for (const workId of works) for (const who of ['我', '你']) {
		const ownerId = `user:${workId}${who}`, opts = { channelId: cid, ownerId, now: T + DAY };
		assert.equal(chunk.loadSessionCheckpoint(db, cid, opts).resumeHint, '');
		const query = `${workId}，咱俩接着弄吧`;
		assert.equal(chunk.resolveWorkHandoff(db, { ...opts, query })?.assignee, who === '我' ? 'user' : 'assistant');
		for (const q of ['楼下来了辆单车', '接着做吧', `${workId}，别再问了`]) assert.equal(chunk.resolveWorkHandoff(db, { ...opts, query: q }), null);
		assert.equal(chunk.resolveWorkHandoff(db, { ...opts, channelId: 'private:other', query }), null);
	}
});

test('G2 旧主人的断点和他人隔离，拒记清空提示而不写分工，拒绝迟到覆盖', t => {
	const db = database(t), cid = 'qq_private';
	db.prepare('INSERT INTO session_checkpoints(channel_id, unresolved_cue, updated_at) VALUES (?, ?, ?)').run(cid, '河口的灯', T);
	const other = { channelId: cid, ownerId: 'user:guest' }, later = { now: T + DAY };
	assert.equal(chunk.loadSessionCheckpoint(db, cid, { ...other, ...later }).checkpoint, null);
	chunk.saveSessionCheckpoint(db, { ...other, unresolvedCue: '另一个约定', now: T + 1 });
	assert.match(chunk.loadSessionCheckpoint(db, cid, later).resumeHint, /河口的灯/);
	assert.match(chunk.loadSessionCheckpoint(db, cid, { ...other, ...later }).resumeHint, /另一个约定/);
	chunk.saveSessionCheckpoint(db, { ...other, lastUserText: '这句话别记，我先走了，柳堤留给我做', now: T + 2 });
	assert.equal(chunk.loadSessionCheckpoint(db, cid, { ...other, ...later }).resumeHint, '');
	assert.equal(chunk.resolveWorkHandoff(db, { ...other, ...later, query: '柳堤继续' }), null);
	assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM session_checkpoints').all()), /柳堤|这句话别记/u);
});

test('G2 24 件短名全部识别；无挂念也尊重别再问，点名不重开追问', t => {
	const db = database(t);
	assert.deepEqual(works.filter(name => !mentionsLoop(name, `那个${name}已经完成了`)), []);
	assert.equal(mentionsLoop('明天', '明天吃饭'), false);
	for (const name of works) {
		const channelId = `dsh:${name}`;
		chunk.saveSessionCheckpoint(db, { channelId, unresolvedCue: `上回${name}还没收尾`, now: T });
		closeFollowup(db, { ...scope, now: T + 1 }, followupBoundary(`${name}，别再问了`));
	}
	for (const name of works) {
		assert.equal(staleFollowupCue(db, `再问${name}`, T, scope), true);
		assert.equal(staleFollowupCue(db, `再问${name}`, T, { ...scope, ownerId: 'user:other' }), false);
		assert.equal(chunk.loadSessionCheckpoint(db, `dsh:${name}`, { now: T + DAY }).resumeHint, '');
		assert.equal(staleFollowupCue(db, `接着做${name}`, T + DAY, scope), true);
	}
	assert.equal(db.prepare('SELECT count(*) AS n FROM open_loops').get().n, 0);
	store.forgetPerson(db, ownerId);
	assert.equal(staleFollowupCue(db, '再问山间邮', T, scope), false);
});

test('G3 只读回执和空回复反复点名一年也不延寿，实际使用会延寿，回执仍可查', t => {
	const db = database(t), ids = works.map(w => atom(db, `${w}练习版`));
	const used = atom(db, '路口山茶花已开');
	let now = T;
	const receipts = new TurnReceiptStore(db, { now: () => now });
	for (let d = 1; d <= 365; d += 7) {
		now = T + d * DAY;
		receipts.upsert({ turnId: `practice:${d}`, viewRevision: 'wm:0', reads: ids.map(id => ({ tier: 'atoms', id })) });
		assert.deepEqual(store.markMemoriesUsed(db, ids, '', now), []);
	}
	assert.deepEqual(store.markMemoriesUsed(db, [used], '路口山茶花已开', now), [used]);
	assert.equal(runSelectiveForgetting(db, { now, dryRun: true }).candidates.length, 24);
	assert.equal(temporalValue({ ...get(db, ids[0]), recalled_at: now }, now).eligible, true);
	assert.equal(nightlyForgetting(db, {}, now).archived, 24);
	assert.ok(ids.every(id => get(db, id).access_count === 0 && get(db, id).status === 'deleted'));
	assert.equal(get(db, used).status, 'active');
	assert.equal(receipts.get('practice:365').reads.length, 24);
});

test('G3 维护改写 updated_at 不返老还童，零次、一、二次使用不倒挂', () => {
	const base = { created_at: T, updated_at: T + 32 * DAY, importance: 0.3, kind: 'episode' };
	const scores = [0, 1, 2].map(n => ebbinghausDecay({ ...base, last_used_at: n ? T + DAY : 0, access_count: n }, T + 32 * DAY));
	assert.ok(scores[0] < scores[1] && scores[1] < scores[2], scores.join(','));
	assert.equal(scores[0], ebbinghausDecay({ ...base, updated_at: T }, T + 32 * DAY));
});

test('G3 精准补回只越过同会话时间避重，不越过 owner、频道、有效期、撤回及异步返回重验', async t => {
	const db = database(t), query = '山间邮分工收尾';
	const ids = [], allowEventIds = [];
	for (const extra of [{}, { validFrom: T + DAY }, { ownerId: 'user:guest' }, { channelId: 'private:1' }, { validTo: T + 1 }, {}]) {
		const sourceEventId = event(db, query, extra);
		allowEventIds.push(sourceEventId);
		ids.push(atom(db, query, { ...extra, sourceEventId }));
	}
	allowEventIds.pop();
	const read = extra => hybridRecall(db, { query, channelId, hideFromBeforeTs: T - 1000, now: T + 10, ...extra });
	assert.deepEqual((await read()).items, []);
	assert.deepEqual((await read({ allowEventIds })).items.map(r => [r.id, r.kind]), [[ids[0], 'episode']]);
	let ran = false;
	const result = await read({ allowEventIds, reranker: { rerank: async (_, items) => {
		ran = true; store.forgetMemory(db, ids[0], T + 11); return { items };
	} } });
	assert.ok(ran);
	assert.deepEqual(result.items, []);
	assert.deepEqual((await read({ allowEventIds })).items, []);
});

const weekly = { styleGuide: '停一下再说，不必帮别人总结整句话', weeklyNote: '这周从大家放学以后买什么吃的，聊到了沿江骑车的路，也听了不少冷笑话。' };
function corpus(db, qqUin = '32001') {
	const person = resolveOrCreateQqPerson(db, { qqUin, now: T - DAY });
	const ownerId = `user:${person.canonical_id}`, channelId = `group:${qqUin}`;
	const eventIds = ['这条路尽头还有一家茶摊', '我的车钥匙又掉进沙发缝了', '别急呀锅里的面刚下去', '晚点一起去看落日吧', '沿江骑车那条路风小一些'].map(content => event(db, content, { ownerId, channelId }));
	return { eventIds, channelId, ownerId };
}
function learner(db, during = () => {}) {
	return new deep.DeepLearner({ db, now: () => T + 10, getConfig: () => ({ learning: { deepLearning: { minMessagesDaily: 3, minMessagesWeekly: 5 } } }),
		completeFn: async args => { await during(args); return { text: JSON.stringify(weekly) }; } });
}
const run = d => d.runDeepLearn({ period: 'weekly', force: true });

test('G4 群语料已足时，不向另一侧借用桌面私聊', async t => {
	const db = database(t);
	corpus(db);
	event(db, '主人桌面私事不准拿走', { role: 'assistant' });
	const d = learner(db);
	assert.deepEqual(d.collectCorpus({ period: 'weekly' }).ownReplies, []);
	const out = await run(d);
	assert.equal(out.report.ownRepliesCount, 0);
});

test('G4 在途删人，24/24 进入生成、0/24 写下周记或总纲', async t => {
	const db = database(t);
	let calls = 0, saved = 0;
	for (const [i] of works.entries()) {
		const src = corpus(db, String(32100 + i));
		const result = await run(learner(db, async () => { calls++; await Promise.resolve(); store.forgetPerson(db, src.ownerId); }));
		saved += Number(!!result.report || !!getKv(db, deep.DEEP_STYLE_KV_KEY) || searchNoteCovers(db).length > 0);
	}
	assert.deepEqual({ calls, saved }, { calls: 24, saved: 0 });
	assert.equal(getKv(db, deep.DEEP_REPORTS_KV_KEY), null);
});

for (const change of ['declined', 'person', 'soft-delete', 'reply']) test(`G4 复盘落笔前重验实际来源 ${change}`, async t => {
	const db = database(t), src = corpus(db);
	const reply = event(db, '山上的风更大了', { ...src, role: 'assistant' });
	const id = atom(db, '记住茶摊', { ...src, sourceEventId: src.eventIds[0], scope: 'group', groupId: '32001' });
	const out = await run(learner(db, () => {
		if (change === 'declined') db.prepare("UPDATE event_ledger SET content = '[本轮不记忆]' WHERE id = ?").run(src.eventIds[0]);
		if (change === 'person') db.prepare('DELETE FROM person WHERE canonical_id = ?').run(src.ownerId.slice(5));
		if (change === 'soft-delete') store.forgetMemory(db, id, T + 10);
		if (change === 'reply') db.prepare('DELETE FROM event_ledger WHERE id = ?').run(reply);
	}));
	assert.equal(out.reason, 'source_changed');
	assert.equal(getKv(db, deep.DEEP_STATE_KV_KEY), null);
});

for (const by of ['event', 'person']) test(`G4 ${by} 撤回只停用受影响周记、混合总纲，不碰独立笔记与人格`, async t => {
	const db = database(t), src = corpus(db);
	const other = addNote(db, { title: '独立', body: '另有来源' });
	setKv(db, 'persona.untouched', '保留');
	const { report } = await run(learner(db));
	assert.ok(report.weeklyNoteId);
	assert.ok(getKv(db, deep.DEEP_STYLE_KV_KEY));
	assert.doesNotMatch(JSON.stringify(report), /32001/u);
	store.forgetPerson(db, 'user:unrelated');
	assert.ok(readNote(db, { id: report.weeklyNoteId }));
	if (by === 'event') deep.invalidateDeepLearningSources(db, { eventId: src.eventIds[0] });
	else store.forgetPerson(db, src.ownerId);
	assert.equal(getKv(db, deep.DEEP_STYLE_KV_KEY), null);
	assert.equal(readNote(db, { id: report.weeklyNoteId }), null);
	assert.deepEqual(searchNoteCovers(db).map(n => n.id), [other.id]);
	assert.equal(getKv(db, 'persona.untouched'), '保留');
});

// 共同兴趣不是同一件事：双方同好、同一人两件事、相同叙述模板分别检验。
const pairs = [
	['乐队', '春季乐队选拔', '周日乐队排练', '橘灯', '铜刷'],
	['画册', '参赛画册评审', '旅行画册装订', '花砖', '银钉'],
	['合唱', '学校合唱面试', '室内合唱录音', '纸鹤', '木凳'],
	['陶艺', '市集陶艺评比', '周末陶艺烧制', '雨帘', '梅瓶'],
	['演出', '剧团演出选角', '公园演出走台', '青瓦', '风铃'],
	['配音', '社团配音复试', '短片配音剪辑', '竹签', '铁盒'],
	['长跑', '校队长跑测试', '夜间长跑练习', '蓝旗', '绿桥'],
	['手帐', '展会手帐审核', '暑假手帐拼贴', '彩绳', '蜡封'],
	['吉他', '民谣吉他考试', '河畔吉他合奏', '朱砂', '苇叶'],
	['动画', '学院动画答辩', '社团动画配乐', '云雀', '鲸尾'],
	['散步', '街区散步征文', '傍晚散步拍照', '藤椅', '灰猫'],
	['烘焙', '咖啡店烘焙笔试', '露营烘焙试吃', '纸船', '椰蓉'],
	['游戏', '独立游戏投稿', '双人游戏联机', '松塔', '石门'],
	['舞蹈', '舞团舞蹈初试', '朋友舞蹈排练', '星砂', '旧伞'],
	['拼图', '联赛拼图竞速', '家里拼图装框', '桦树', '雏菊'],
	['电影', '毕业电影展映', '假日电影共赏', '风筝', '山雀'],
];

test('G1 同一偏好分属两人 16/16，不靠外键才区分；同一人仍去重', t => {
	const db = database(t);
	for (const [theme, a, , x] of pairs) {
		const opts = { kind: 'preference', content: `我喜欢${a}时的${x}和${theme}`, now: T };
		for (const speakerRole of ['user', 'assistant']) {
			const first = store.addMemory(db, { ...opts, speakerRole });
			assert.ok(first.stored, a + speakerRole);
			assert.equal(store.addMemory(db, { ...opts, author: speakerRole }).duplicateId, first.id);
		}
	}
});

for (const phase of ['before', 'saved']) test(`G1 ${phase} 精确纠错只移除旧分句，不吞同一事件的创作`, async t => {
	const db = database(t), workId = '山间邮', first = '风穿过两条石头缝', old = '收尾我来，前面由你起笔';
	const sourceEventId = event(db, `${first}。${old}`);
	event(db, '远处灯塔晃了一下', { role: 'assistant' });
	const id = atom(db, `《${workId}》的分工：${old}`, { sourceEventId, kind: 'preference' });
	const book = new rollups.EpisodeRollupStore(db, { now: () => T + DAY });
	let input = '';
	const day = () => book.rollupDayFromLedger({ dateKey: '2026-12-07', completeFn: async q => {
		input = q.prompt;
		return phase === 'saved' ? { text: first + old } : { ok: false };
	} });
	if (phase === 'saved') await day();
	const next = '以后最后一句换你写，前面我接';
	const update = store.applyCorrection(db, { newContent: `《${workId}》的分工：${next}`, supersedeIds: [id],
		sourceEventId: event(db, next, { now: T + DAY }), now: T + DAY });
	assert.deepEqual(update.superseded, [id]);
	if (phase === 'before') {
		await day();
		assert.ok(input.includes(first) && !input.includes(old));
	}
	const text = book.renderSkeleton();
	assert.ok(text.includes(first) && text.includes('远处灯塔') && !text.includes(old), text);
	assert.equal(store.currentWorkAssignment(db, { workId, now: T + DAY })?.id, update.id);
	assert.equal(db.prepare('SELECT content FROM event_ledger WHERE id = ?').get(sourceEventId).content, `${first}。${old}`);
});

test('G1 代班与本次完成不允许被提取器改成永久换手', t => {
	const db = database(t), workId = '柳堤';
	const id = atom(db, '柳堤长期分工：小鱼收尾', { kind: 'boundary' });
	for (const text of ['柳堤只有这次我来，以后照旧', '柳堤这次已经做完了']) {
		store.recordExtractedCorrection(db, { sourceEventId: event(db, text), supersedeIds: [id],
			newContent: '柳堤以后改由对方收尾', now: T + 1 });
		assert.equal(store.currentWorkAssignment(db, { workId, now: T + 2 }).id, id);
	}
});

for (const suffix of ['以后别再问了', '已经结束了', '先别问了，咱们只聊乙', '今天先别问了', '先别问了，明天再问我']) {
	test(`G2 同爱好两件事只停甲，不牵连乙：${suffix} ×16`, t => {
		const db = database(t);
		const later = /今天|明天/u.test(suffix);
		for (const [theme, a, b] of pairs) {
			const opts = { ownerId: `user:${theme}`, now: T };
			const [one, two] = [a, b].map(name => store.addOpenLoop(db, { ...opts, topic: name + '结果', dueAt: T - 500 }).id);
			const read = id => db.prepare('SELECT * FROM open_loops WHERE id = ?').get(id);
			assert.ok(mentionsLoop(a + '结果', a));
			assert.ok(!mentionsLoop(b + '结果', a));
			closeFollowup(db, opts, followupBoundary(a + suffix.replace('乙', b)));
			assert.equal(read(two).status, 'open', b);
			assert.equal(read(one).status, later ? 'open' : 'resolved', a);
			assert.equal(pickDueOpenLoop(db, opts).loop.id, two);
			store.resolveOpenLoop(db, two, T);
			assert.equal(pickDueOpenLoop(db, opts), null);
			assert.equal(pickDueOpenLoop(db, { ...opts, now: T + DAY })?.loop.id, later ? one : undefined);
		}
	});
}

test('G2 短名、初试复试的结果与主体互认，但不混为一场；无行暂缓不转为永久静音', t => {
	const db = database(t);
	for (const name of [...works, '校队初试', '舞团复试', '初试', '复试']) {
		assert.ok(mentionsLoop(name + '结果', name), name);
		assert.ok(mentionsLoop(name, `刚聊到${name}的结果`), name);
	}
	assert.equal(mentionsLoop('配音初试结果', '配音复试'), false);
	closeFollowup(db, { ...scope, now: T }, followupBoundary('柳堤，今天先别问了'));
	assert.equal(staleFollowupCue(db, '旧事柳堤', T, { ...scope, now: T + 1 }), true);
	assert.equal(staleFollowupCue(db, '旧事柳堤', T, { ...scope, now: T + DAY }), false);
});

test('G2 已过期 180 天的到期项退场，未到约定日期的长约不被误清', t => {
	const db = database(t);
	const [stale, future] = [T - 181 * DAY, T + DAY].map((dueAt, i) => store.addOpenLoop(db, {
		topic: i ? '春天交换画册' : '旧年初试结果', dueAt, now: T - 300 * DAY }).id);
	assert.equal(pickDueOpenLoop(db, { now: T }), null);
	assert.equal(db.prepare('SELECT status FROM open_loops WHERE id = ?').get(stale).status, 'expired');
	assert.deepEqual(store.listOpenLoops(db, { now: T }).map(row => row.id), [future]);
	assert.equal(pickDueOpenLoop(db, { now: T + DAY }).loop.id, future);
});

test('G2 兼容桌面裸键和 Track B 按人私聊键，不能跨人借断点', t => {
	const db = database(t);
	for (const [channelId, ownerId] of [['dsh', 'user:master'], ['private:user:guest', 'user:guest']]) {
		chunk.saveSessionCheckpoint(db, { channelId, ownerId, unresolvedCue: '河口的灯', now: T });
		assert.equal(db.prepare('SELECT updated_at FROM session_checkpoints WHERE channel_id = ?').get(channelId)?.updated_at, T);
		assert.match(chunk.loadSessionCheckpoint(db, channelId, { now: T + DAY }).resumeHint, /河口的灯/);
		assert.equal(chunk.loadSessionCheckpoint(db, channelId, { ownerId: 'user:other', now: T + DAY }).checkpoint, null);
	}
});

test('G3 16 组同爱好全名、信物与共用模板：只使用乙，不能给甲或无关记忆刷满三次', t => {
	const db = database(t);
	for (const [theme, a, b, x, y] of pairs) {
		const ids = [`${a}那天我带了${x}`, `${b}那天我带了${y}`, '周五买菜那天我带了茄子', '衣柜里有条蓝裙子']
			.map(line => atom(db, line, { ownerId: `user:${theme}` }));
		for (const text of [`你说的是${theme}吧`, '那天我带了伞', '嗯，听着呢']) {
			assert.deepEqual(store.markMemoriesUsed(db, ids, text, T + 5), [], a + text);
		}
		for (const text of [b, `${b}，带了${y}。`, `是${y}呀`]) {
			assert.deepEqual(store.markMemoriesUsed(db, [...ids, ids[1]], text, T + 10), [ids[1]], text);
		}
		assert.deepEqual(ids.map(id => get(db, id).access_count), [0, 3, 0, 0]);
		assert.deepEqual(store.markMemoriesUsed(db, ids, `${a}带${x}，${b}带${y}`, T + 11), ids.slice(0, 2));
	}
});

test('G3 同会话避重，压缩清零后仅放回已生效的分工', async t => {
	const db = database(t), query = '雁字书分工留给谁';
	const valid = atom(db, '雁字书分工留给我', { sourceEventId: event(db, '雁字书分工留给我') });
	atom(db, '雁字书分工留给你', { validFrom: T + DAY });
	const read = hideFromBeforeTs => hybridRecall(db, { query, now: T + 2000, hideFromBeforeTs });
	assert.deepEqual((await read(T)).items, []);
	assert.deepEqual((await read(0)).items.map(r => r.id), [valid]);
});

test('G3 真 prepareTurn 只写回执、未完成送达，不阻止夜间归档', async t => {
	const db = database(t), now = () => T + 365 * DAY, getConfig = () => DEFAULT_CONFIG;
	ensureMasterPerson(db, T);
	const id = atom(db, '雁字书收尾写了红枫树', { keywords: '雁字书 红枫树' });
	const pipe = new DialoguePipeline({ db, getConfig, now, router: new ModelRouter(getConfig, { now }),
		usage: new UsageTracker(db, { now }), affect: new AffectEngine(db, { now }), embedder: { enabled: false } });
	const turn = await pipe.prepareTurn({ channel: 'dsh', ownerId, text: '雁字书收尾写了红枫树吗' });
	assert.ok(new TurnReceiptStore(db).get(turn.turnId).reads.some(r => r.id === id));
	assert.equal(get(db, id).access_count, 0);
	assert.equal(nightlyForgetting(db, {}, now()).archived, 1);
});

test('G4 关闭深度注入后普通召回不可从封面绕回，显式查看周记仍可用', async t => {
	const db = database(t);
	corpus(db);
	const cfg = { minMessagesWeekly: 5, injectIntoChat: true };
	const d = new deep.DeepLearner({ db, now: () => T + 10, getConfig: () => ({ learning: { deepLearning: cfg } }),
		completeFn: async () => ({ text: JSON.stringify(weekly) }) });
	const { report } = await run(d);
	const normal = addNote(db, { title: '沿江骑车', body: '普通便签' });
	const covers = async () => (await hybridRecall(db, { query: '沿江骑车' })).noteCovers.map(n => n.id);
	assert.ok((await covers()).includes(report.weeklyNoteId));
	cfg.injectIntoChat = false;
	assert.deepEqual(await covers(), [normal.id]);
	assert.equal(readNote(db, { id: report.weeklyNoteId }).body, weekly.weeklyNote);
	cfg.injectIntoChat = true;
	assert.ok((await covers()).includes(report.weeklyNoteId));
});

test('G1 同题不是来源关系，不能混入另一作品；撤回后不能拿旧事件重新拆写', t => {
	const db = database(t);
	const sourceEventId = event(db, '山间邮：信封画了星星');
	const a = atom(db, '信封画了星星', { sourceEventId, keywords: '山间邮' });
	const b = atom(db, '柳堤的船上留了两个座位', { sourceEventId: event(db, '柳堤的小船', { role: 'assistant' }) });
	const read = workId => rollups.composeWorkExcerpt(db, { channelId, workId, memoryIds: [a, b], now: T + 5 });
	assert.deepEqual(read('山间邮').parts.map(p => p.id), [a]);
	assert.equal(read('旧票夹').text, '');
	store.forgetMemory(db, a, T + 2);
	assert.equal(store.addMemory(db, { sourceEventId, content: '信封画了星星', bypassGate: true }).stored, false);
	assert.equal(read('山间邮').text, '');
});

test('G1 只有一段同名创作时，宽泛的长期换手也不能把它改写成分工', t => {
	const db = database(t);
	const original = atom(db, '山间邮的结尾画了月亮');
	const latest = store.recordExtractedCorrection(db, { supersedeTopic: '山间邮', newContent: '山间邮以后改由小鱼收尾', now: T + 1 });
	assert.ok(latest.ok);
	assert.equal(get(db, original).status, 'active');
	assert.equal(store.currentWorkAssignment(db, { workId: '山间邮', now: T + 2 }).id, latest.id);
});

test('G1 跨月周压入月与年后撤回，仅余有效侧；按事件挂靠的异主封面随删人停用', async t => {
	const db = database(t), ownerId = 'user:guest', start = Date.parse('2026-01-31T12:00:00+08:00');
	const book = new rollups.EpisodeRollupStore(db, { now: () => T });
	const d1 = event(db, '保留前一天的落日', { ownerId, now: start });
	const note = addNote(db, { title: '独立归属', body: '从另一位的贡献整理', sources: { eventIds: [d1] } });
	const sourceEventId = event(db, '撤回纸鸢', { ownerId, now: start + DAY });
	const id = atom(db, '撤回纸鸢', { ownerId, sourceEventId, now: start + DAY });
	event(db, '蓝船', { ownerId, now: start + DAY, role: 'assistant' });
	for (const dateKey of ['2026-01-31', '2026-02-01']) await book.rollupDayFromLedger({ ownerId, dateKey });
	for (let n = 2; n < 180; n += 3) {
		const ts = start + n * DAY;
		book.upsert({ ownerId, periodKey: new Date(ts).toISOString().slice(0, 10), text: '等风', fromTs: ts, toTs: ts });
	}
	assert.ok(book.compactHierarchy({ ownerId, maxChars: 5 }).mergedYears);
	const year = () => book.list({ ownerId, levels: ['year'] })[0].text;
	assert.match(year(), /撤回纸鸢/);
	store.forgetMemory(db, id, T);
	assert.doesNotMatch(year(), /撤回纸鸢/);
	assert.match(year(), /蓝船/);
	assert.ok(readNote(db, note));
	store.forgetPerson(db, ownerId);
	assert.equal(readNote(db, note), null);
});

test('G2 有来源的交接随撤回失效，点名不是重新发起追问的授权', t => {
	const db = database(t), workId = '山间邮';
	const userText = '我先走了，山间邮留给你做', sourceEventId = event(db, userText);
	const id = atom(db, userText, { sourceEventId });
	chunk.saveSessionCheckpoint(db, { userText, channelId, sourceEventId, now: T });
	const back = (query, now = T + DAY) => chunk.resolveWorkHandoff(db, { query, now, channelId });
	assert.equal(back('山间邮，接着来').assignee, 'assistant');
	assert.equal(back('山间邮，接着来', T + 31 * DAY), null);
	assert.equal(back('我先去洗菜'), null);
	closeFollowup(db, { now: T + 1 }, followupBoundary(`${workId}，别再问了`));
	assert.equal(store.addOpenLoop(db, { topic: `${workId}结果`, now: T + DAY }).muted, true);
	assert.equal(back('山间邮，接着来').assignee, 'assistant');
	assert.equal(pickDueOpenLoop(db, { now: T + 4 * DAY }), null);
	store.forgetMemory(db, id, T + 2);
	assert.equal(back('山间邮，接着来'), null);
});

test('G3 仅有一个候选也不能用共用模板延寿；同日旧回执不是隔日保护', t => {
	const db = database(t), now = T + 300 * DAY;
	const id = atom(db, '春季乐队选拔那天我带了橘灯');
	assert.deepEqual(store.markMemoriesUsed(db, [id], '那天我带了伞', now), []);
	new TurnReceiptStore(db, { now: () => now }).upsert({ turnId: 'legacy', reads: [{ tier: 'atoms', id }] });
	assert.equal(runSelectiveForgetting(db, { now, dryRun: true }).candidates.length, 0);
	assert.equal(runSelectiveForgetting(db, { now: now + DAY, dryRun: true }).candidates.length, 1);
	assert.equal(nightlyForgetting(db, {}, now).archived, 1);
});

test('G3 异步重排期间撤回，关联封面不能留在同轮返回；限定频道时不搬运另一端', async t => {
	const db = database(t), query = '柳堤藏了一片叶子';
	const id = atom(db, query, { sourceEventId: event(db, query) });
	atom(db, query, { sourceEventId: event(db, query, { channelId: 'private:other' }) });
	addNote(db, { title: query, body: query, sources: { memoryIds: [id] } });
	const result = await hybridRecall(db, { channelId, query, now: T + 2, reranker: { rerank: async (_, items) => {
		assert.deepEqual(items.map(x => x.mem.id), [id]);
		store.forgetMemory(db, id, T + 3); return { items };
	} } });
	assert.deepEqual([result.items, result.noteCovers], [[], []]);
});

test('G4 主动撤回正在复盘的事件后不写盘，二次运行也不重新采样；同库另一来源不受牵连', async t => {
	const db = database(t), src = corpus(db);
	const d = learner(db, () => deep.invalidateDeepLearningSources(db, { eventId: src.eventIds[0] }));
	assert.equal((await run(d)).reason, 'source_changed');
	assert.equal(learner(db).collectCorpus({ period: 'weekly' }).corpusLines.length, 4);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM event_ledger').get().n, 5);
});

test('G4 等待时关闭复盘、或在原处改动事件正文，整轮作废', async t => {
	const db = database(t), src = corpus(db), cfg = { learning: { deepLearning: { enabled: true } } };
	for (const change of [() => { cfg.learning.deepLearning.enabled = false; },
		() => db.prepare("UPDATE event_ledger SET content = '这是后来重写的话' WHERE id = ?").run(src.eventIds[1])]) {
		cfg.learning.deepLearning.enabled = true;
		const d = new deep.DeepLearner({ db, getConfig: () => cfg, now: () => T + 1,
			completeFn: async () => { change(); return { text: JSON.stringify(weekly) }; } });
		assert.equal((await run(d)).reason, 'source_changed');
		assert.equal(getKv(db, deep.DEEP_STATE_KV_KEY), null);
	}
});

test('G2 口语省略可以回答面试，但只说同一爱好不算同时回应两场活动', t => {
	const db = database(t);
	assert.equal(mentionsLoop('去面试那家公司', '面试昨天挺顺利的'), true);
	for (const [theme, a, b] of pairs) {
		assert.equal(mentionsLoop(a + '结果', theme), false);
		assert.equal(mentionsLoop(b + '结果', theme), false);
	}
	const a = store.addOpenLoop(db, { topic: '校队配音初试结果', now: T });
	const b = store.addOpenLoop(db, { topic: '校队配音复试结果', now: T });
	assert.notEqual(a.id, b.id);
	closeFollowup(db, { now: T + 1 }, followupBoundary('校队配音初试，别再问了'));
	assert.deepEqual(store.listOpenLoops(db).map(l => l.id), [b.id]);
});

test('G2 临时延后也撤下已排到桌面的同题待触达，不误伤独立提醒或手动暂停项', async t => {
	const db = database(t);
	let now = T;
	const scheduler = new ProactiveScheduler({ db, now: () => now, getConfig: () => ({
		proactive: { enabled: true, dailyCap: 5 }, timeline: { enabled: true, desktopEnabled: true } }) });
	const loopId = store.addOpenLoop(db, { topic: '复试结果', dueAt: now, now }).id;
	const plan = { channelId, intent: '复试怎么样了', windowStart: now, windowEnd: now + 3600_000 };
	const linked = scheduler.scheduleAlarm({ ...plan, loopId });
	const paused = scheduler.scheduleAlarm({ ...plan, loopId });
	db.prepare("UPDATE proactive_alarms SET status = 'paused' WHERE id = ?").run(paused.id);
	const free = scheduler.scheduleAlarm(plan);
	await scheduler.tick();
	const pending = () => scheduler.timeline.desktop({ channelId }).map(item => item.alarmId);
	assert.equal(pending().length, 2);
	closeFollowup(db, { now: ++now }, followupBoundary('复试，明天再问我'));
	assert.deepEqual(pending(), [free.id]);
	assert.equal(scheduler.listAlarms().find(a => a.id === paused.id).status, 'paused');
	const next = scheduler.listAlarms().find(a => a.id === linked.id).next_at;
	assert.ok(next > now && next <= T + DAY);
	now = next;
	await scheduler.tick();
	assert.deepEqual(pending(), [linked.id]);
});

test('G2 交接只认明确作品，不能把较长题名、不同分工或第三人的转述挂进旧作', t => {
	const db = database(t), workId = '山间邮';
	const text = '我先走了，《山间邮》那一步交给你了。';
	const sourceEventId = event(db, text);
	chunk.saveSessionCheckpoint(db, { channelId, sourceEventId, lastUserText: text, now: T });
	const back = query => chunk.resolveWorkHandoff(db, { channelId, query, now: T + DAY });
	assert.equal(back('接着写《山间邮》吧')?.assignee, 'assistant');
	assert.equal(back('《山间邮局》继续'), null);
	assert.equal(back('山间邮局下班了'), null);
	assert.equal(chunk.saveHandoffState(db, { workId, channelId, sourceEventId, assignee: 'user', now: T + 1 }), null);
	assert.equal(chunk.saveHandoffState(db, { workId: '柳堤', channelId, sourceEventId, assignee: 'assistant', now: T + 1 }), null);
	assert.equal(back('同学说“山间邮，接着来吧”'), null);
	assert.equal(back('山间邮，接着来吧').assignee, 'assistant');
});

test('G3 约定来源只在当前作品和时间范围放行；同名旧规和未生效记忆不能在补捞时回流', async t => {
	const db = database(t), workId = '夜跑圈', query = '夜跑圈谁收尾';
	const lines = ['夜跑圈长期分工：我来收尾', '夜跑圈以后改由小鱼收尾', '夜跑圈以后改由其他人收尾'];
	const allowEventIds = lines.map((s, i) => event(db, s, { now: T + i }));
	const ids = lines.map((s, i) => atom(db, s, { kind: 'episode', sourceEventId: allowEventIds[i],
		now: T + i, validFrom: i === 2 ? T + DAY : 0 }));
	const sql = db.prepare(`INSERT INTO memory_atoms (id, owner_id, content, kind, scope, created_at, updated_at)
		VALUES (?, 'user:master', '无关的街景', 'episode', 'private', ?, ?)`);
	for (let i = 0; i < 620; i++) sql.run('crowd-' + i, T + 10 + i, T + 10 + i);
	const read = () => hybridRecall(db, { query, workId, channelId, now: T + 1000, hideFromBeforeTs: T, allowEventIds });
	assert.deepEqual((await read()).items.map(r => r.id), [ids[1]]);
});

test('G1 同一事件分句的原子先删一段，只能给日结仍然有效的另一段；拒记替换后彻底清空', async t => {
	const db = database(t), line = '门口有支花。灯上是飞鸟。', sourceEventId = event(db, line);
	const first = atom(db, '门口有支花', { source_event_id: sourceEventId });
	const other = atom(db, '灯上是飞鸟', { source_event_id: sourceEventId });
	assert.equal(store.editMemory(db, { id: other, speakerRole: 'assistant', now: T + 1 }).ok, false);
	store.forgetMemory(db, first, T + 1);
	const book = new rollups.EpisodeRollupStore(db, { now: () => T + DAY });
	const roll = () => book.rollupDayFromLedger({ dateKey: '2026-12-07' });
	assert.equal((await roll()).text, '灯上是飞鸟');
	db.prepare("UPDATE event_ledger SET content = '[本轮不记忆]' WHERE id = ?").run(sourceEventId);
	assert.equal((await roll()).written, false);
	assert.equal(book.renderSkeleton(), '');
});

test('G1 另一位作者不能通过同名纠错被覆盖；无来源编辑也不能悄悄换作者', t => {
	const db = database(t);
	const id = atom(db, '小鱼喜欢咖啡加糖', { kind: 'preference', author: 'assistant' });
	assert.equal(store.editMemory(db, { id, speakerRole: 'user', content: '小鱼更喜欢喝茶' }).ok, false);
	const res = store.recordExtractedCorrection(db, { sourceEventId: event(db, '我喜欢咖啡不加糖'),
		newContent: '我现在喜欢咖啡不加糖', supersedeTopic: '咖啡', now: T + 1 });
	assert.ok(res.ok);
	assert.deepEqual(res.superseded, []);
	assert.equal(get(db, id).status, 'active');
});

test('G1 群内异主汇编：撤回某一群友后，保留同群其他人的作品，也不动同人其他频道', async t => {
	const db = database(t), book = new rollups.EpisodeRollupStore(db, { now: () => T + DAY });
	const group = { scope: 'group', groupId: '74' };
	for (const [ownerId, line] of [['user:red', '红船进了港口'], ['user:blue', '蓝船还在海边']]) {
		const sourceEventId = event(db, line, { channelId: 'group:74', ownerId });
		atom(db, line, { ownerId, sourceEventId, ...group });
	}
	event(db, '私聊有自己的故事');
	for (const opts of [group, {}]) await book.rollupDayFromLedger({ ...opts, dateKey: '2026-12-07' });
	store.forgetPerson(db, 'user:red');
	assert.match(book.renderSkeleton(group), /蓝船/);
	assert.doesNotMatch(book.renderSkeleton(group), /红船|私聊/);
	assert.match(book.renderSkeleton(), /私聊/);
});

test('G2 同名书目相互独立，旧私聊裸键由主人接手后原联系人仍能读取自己的断点', t => {
	const db = database(t), cid = 'qq_private';
	db.prepare('INSERT INTO session_checkpoints(channel_id, owner_id, unresolved_cue, updated_at) VALUES (?, ?, ?, ?)')
		.run(cid, 'user:guest', '嘉宾的旧书', T);
	chunk.saveSessionCheckpoint(db, { channelId: cid, unresolvedCue: '主人的书', now: T + 1 });
	assert.match(chunk.loadSessionCheckpoint(db, cid, { ownerId: 'user:guest', now: T + DAY }).resumeHint, /嘉宾/);
	assert.match(chunk.loadSessionCheckpoint(db, cid, { now: T + DAY }).resumeHint, /主人/);
});

test('G4 复盘总纲作为下一轮输入时保留上游依赖；撤回旧源时不清空无关周记', async t => {
	const db = database(t), src = corpus(db), d = learner(db);
	const first = await run(d);
	assert.ok(first.report.weeklyNoteId);
	const newer = corpus(db, '32345');
	const later = new deep.DeepLearner({ db, now: () => T + 9 * DAY, getConfig: () => ({}),
		completeFn: async ({ prompt }) => {
			assert.ok(prompt.includes(weekly.styleGuide));
			return { text: JSON.stringify({ ...weekly, styleGuide: '我更想把话说得短些，有回应再接下一句' }) };
		} });
	db.prepare('UPDATE event_ledger SET created_at = ? WHERE owner_id = ?').run(T + 8 * DAY, newer.ownerId);
	const second = await run(later);
	assert.notEqual(first.report.weeklyNoteId, second.report.weeklyNoteId);
	store.forgetPerson(db, newer.ownerId);
	assert.ok(readNote(db, { id: first.report.weeklyNoteId }));
	assert.equal(readNote(db, { id: second.report.weeklyNoteId }), null);
	assert.equal(getKv(db, deep.DEEP_STYLE_KV_KEY), null);
	assert.equal(db.prepare('SELECT count(*) AS n FROM event_ledger WHERE owner_id = ?').get(src.ownerId).n, 5);
});

test('G1 手动删除与派生物停用在同一事务，写盘异常不会删半边', async t => {
	const db = database(t);
	const id = atom(db, '风筝缠上了屋檐', { sourceEventId: event(db, '风筝缠上了屋檐') });
	const note = addNote(db, { title: '当天作品', body: '旧风筝', sources: { memoryIds: [id] } });
	const book = new rollups.EpisodeRollupStore(db, { now: () => T + DAY });
	await book.rollupDayFromLedger({ dateKey: '2026-12-07' });
	db.exec(`CREATE TEMP TRIGGER fail_retire BEFORE DELETE ON episode_rollups
		BEGIN SELECT RAISE(ABORT, '模拟不可写'); END`);
	assert.throws(() => store.forgetMemory(db, id), /模拟不可写/);
	assert.equal(get(db, id).status, 'active');
	assert.equal(readNote(db, note).body, '旧风筝');
	assert.match(book.renderSkeleton(), /风筝/);
});

test('G1 同作原子关联在日结模型输入中标明实际作者，不把两边的话都归给对方', async t => {
	const db = database(t);
	for (const [role, content] of [['assistant', '小鱼留下蓝色的尾灯'], ['user', '对方写下石板路']]) {
		atom(db, content, { sourceEventId: event(db, content, { role }) });
	}
	let seen = '';
	const book = new rollups.EpisodeRollupStore(db, { now: () => T + DAY });
	await book.rollupDayFromLedger({ dateKey: '2026-12-07', completeFn: async ({ prompt }) => {
		seen = prompt; return { ok: false };
	} });
	assert.match(seen, /\[记忆\] 我: 小鱼留下蓝色的尾灯/);
	assert.match(seen, /\[记忆\] 对方: 对方写下石板路/);
});

test('G3 一个来源里写了两件事，按作品豁免避重时只补该作品', async t => {
	const db = database(t), sourceEventId = event(db, '柳堤我来。山间邮你来。');
	const id = atom(db, '柳堤长期分工：我来收尾', { sourceEventId });
	atom(db, '山间邮长期分工：你来收尾', { sourceEventId });
	const result = await hybridRecall(db, { channelId, workId: '柳堤', query: '柳堤和山间邮的长期分工谁来收尾',
		hideFromBeforeTs: T, allowEventIds: [sourceEventId], now: T + 10 });
	assert.deepEqual(result.items.map(item => item.id), [id]);
});

test('G4 同一侧只取获准的私聊，原子级撤回复盘授权保留原聊天、原人格与其他来源', async t => {
	const db = database(t);
	const src = corpus(db);
	const id = atom(db, '沿江骑车', { ...src, scope: 'group', groupId: '32001', sourceEventId: src.eventIds[4] });
	const { report } = await run(learner(db));
	deep.invalidateDeepLearningSources(db, { memoryId: id });
	assert.equal(get(db, id).status, 'active');
	assert.equal(readNote(db, { id: report.weeklyNoteId }), null);
	assert.equal(getKv(db, deep.DEEP_STYLE_KV_KEY), null);
	assert.equal(learner(db).collectCorpus({ period: 'weekly' }).totalCleanCount, 4);
	event(db, '雨停了我就下楼散步');
	event(db, '带上门口那把伞吧', { role: 'assistant' });
	event(db, '不要拿走这句别人的回复', { ownerId: 'user:other', role: 'assistant' });
	const d = new deep.DeepLearner({ db, now: () => T + 3, getConfig: () => ({ learning: { learnInPrivate: true } }) });
	assert.deepEqual(d.collectCorpus({ period: 'weekly' }).ownReplies, ['带上门口那把伞吧']);
});
