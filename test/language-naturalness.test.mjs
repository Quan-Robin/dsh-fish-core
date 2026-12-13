import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSceneFrame, sampleContextualRules, compileDynamicContextParts } from '../lib/scene/compiler.js';
import { cleanOutboundText, dedupeParagraphs } from '../lib/expression/slop-gate.js';
import { injectControlledTypo } from '../lib/expression/typo.js';
import { openDatabase, ensureMasterPerson, getKv, setKv } from '../lib/memory/db.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { recordPrivateEvent } from '../lib/life/private.js';
import { enqueueShareDraft } from '../lib/life/draftbox.js';
import { recordNocturnalThought } from '../lib/persona/inner-life.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { addOpenLoop, recordEvent } from '../lib/memory/store.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { DialoguePipeline, SleepTimeConsolidator, createStage1Planner } from '../lib/dialogue/pipeline.js';
import { MentorSparringEngine } from '../lib/dialogue/mentor-sparring.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine, detectSignal, detectUserGoodNews } from '../lib/affect/engine.js';
import { appraiseEvent } from '../lib/affect/appraisal.js';
import { withoutReportedSpeech } from '../lib/retrieval/segment.js';

function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	const now = () => Date.parse('2026-12-12T12:00:00+08:00');
	ensureMasterPerson(db, now());
	const getConfig = () => DEFAULT_CONFIG;
	const pipeline = new DialoguePipeline({ db, now, getConfig,
		affect: new AffectEngine(db, { now }), router: new ModelRouter(getConfig, { now }),
		usage: new UsageTracker(db, { now }), embedder: { enabled: false } });
	const prepare = (text, options = {}) => pipeline.prepareTurn({ channel: 'qq_private', text, ...options });
	return { db, now, pipeline, prepare, guard: new AntiBanGuard({ db, now, getConfig }) };
}

test('闲聊采样能用到六种接法，快通路有不同角度，不指定篇幅或改变前缀', t => {
	let seed = 20261212;
	t.mock.method(Math, 'random', () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32));
	const recentShapes = [];
	const tails = new Set();
	const prefixes = new Set();
	for (let i = 0; i < 60; i++) {
		const frame = buildSceneFrame({ text: '刚洗完车就下雨了', recentShapes });
		assert.ok(!recentShapes.slice(-2).includes(frame.shape));
		recentShapes.push(frame.shape);
		const { l1Text, l2Text } = compileDynamicContextParts({ sceneFrame: frame, episodeSkeleton: '固定背景' });
		prefixes.add(l1Text);
		tails.add(l2Text);
		assert.doesNotMatch(l2Text, /本轮篇幅形状|约 \d+[-–]\d+ 字/);
	}
	assert.equal(new Set(recentShapes).size, 6);
	assert.equal(prefixes.size, 1);
	assert.equal(tails.size, 6);
	assert.match([...tails].join(''), /省略/);
	assert.match([...tails].join(''), /改口/);
});

for (const [text, affectState, scene] of [
	['帮我看这个报错', {}, 'practical_help'], ['你记错了，是周六', {}, 'conflict_repair'],
	['我很难受', { distress: true }, 'emotional_support'], ['别给建议，就想吐槽', {}, 'emotional_support'],
	['快来帮我', { crisis: true }, 'emotional_support']
]) {
	test(`认真场景不被闲聊、调侃或待办提示覆盖：${text}`, () => {
		for (const channel of ['dsh', 'qq_private', 'qq_group']) {
			const frame = buildSceneFrame({ channel, text, affectState, recalledCount: 1, affectParams: { lenScale: 1.2 } });
			assert.equal(frame.scene, scene);
			for (const x of [0, 0.5, 0.999]) {
				const sampledRules = sampleContextualRules(frame, { maxRules: 5, random: () => x });
				assert.ok(sampledRules.length >= 3);
				assert.ok(!sampledRules.some(r => ['r01', 'r02', 'r04', 'r05', 'r11', 'r16', 'r29'].includes(r.id)));
				const { l2Text } = compileDynamicContextParts({ sceneFrame: frame, sampledRules,
					isGroup: channel === 'qq_group', frictionHint: '轻轻调侃一下' });
				assert.doesNotMatch(l2Text, /神人|脑洞|反差吐槽|轻轻调侃|兴致不错|掺中长/);
				if (text.includes('吐槽')) {
					assert.match(l2Text, /不给建议|不提建议|不出主意/);
					assert.doesNotMatch(l2Text, /喝口水|先躺会儿/);
				}
			}
		}
	});
}

test('收尾可以连着短回，不把带晚安的提问当作告别', () => {
	for (const text of ['晚安啦', '我先下线了', '今天不聊了', '好', '行。']) {
		const sceneFrame = buildSceneFrame({ text, recentShapes: ['brief_ack'] });
		assert.equal(sceneFrame.shape, 'brief_ack');
		const sampledRules = sampleContextualRules(sceneFrame);
		const { l2Text } = compileDynamicContextParts({ sceneFrame, sampledRules });
		assert.match(l2Text, /不追问/);
		assert.doesNotMatch(l2Text, /神人|借着话头|脑洞|掺中长|顺带问|接茬口/);
	}
	assert.equal(buildSceneFrame({ text: '帮我看看晚安用日语怎么说' }).scene, 'practical_help');
});

test('纠错和反问分开；群聊只根据正在回应的人的话判断，私聊保留合并消息里的请求', async t => {
	const { prepare } = fixture(t);
	for (const text of ['你是不是饿了', '也不是不行', '我不是说你', '这么说对不对？', '其实我也喜欢']) {
		assert.notEqual((await prepare(text)).sceneFrame.scene, 'conflict_repair', text);
	}
	for (const text of ['不是周五，是周六', '不对，是下周', '你把时间记错了', '更正一下，六点见']) {
		assert.equal((await prepare(text)).sceneFrame.scene, 'conflict_repair', text);
	}
	const group = await prepare('甲：你记错了\n乙：这猫真胖', { channel: 'qq_group', scope: 'group', groupId: '8', speakerText: '这猫真胖' });
	assert.notEqual(group.sceneFrame.scene, 'conflict_repair');
	assert.equal((await prepare('帮我查一下\n这条呢', { speakerText: '这条呢' })).sceneFrame.scene, 'practical_help');
});

test('连续两次实际问题不把第二次的补充信息强改成自曝', async () => {
	const planner = createStage1Planner({ completeFn: async () => ({ text: '{"strategy":"补具体信息"}' }) });
	const plan = await planner({ sceneFrame: buildSceneFrame({ text: '帮我看看这个报错' }), lastStrategy: '补具体信息' });
	assert.equal(plan.strategy, '补具体信息');
	const invalid = createStage1Planner({ completeFn: async () => ({ text: '{"strategy":"不存在的策略"}' }) });
	assert.equal((await invalid({ sceneFrame: buildSceneFrame({ text: '帮我看看这个报错' }) })).strategy, '补具体信息');
});

test('沙盘改场景也要重选表达，不能在实用求助里塞闲聊角度或挂念', async t => {
	const { db, now, pipeline, prepare } = fixture(t);
	addOpenLoop(db, { topic: '体检结果', dueAt: now() - 1000, now: now() - 3 * 86400000 });
	const simulation = await pipeline.simulateCounterfactual({ text: '下午去哪儿', sceneOverride: 'practical_help' });
	assert.equal(simulation.sceneFrame.shapeInstruction, buildSceneFrame({ text: '帮我查一下' }).shapeInstruction);
	for (const turn of [simulation, await prepare('晚安'), await prepare('就想吐槽'), await prepare('帮我查一下')]) {
		assert.doesNotMatch(turn.dynamicContext, /惦记=|未完结挂念/);
	}
	assert.match((await prepare('刚吃完午饭')).cognitionFrame, /体检结果/);
});

test('已拒绝的话题和明确提醒不带闲聊钩子', async t => {
	const { prepare } = fixture(t);
	const stop = await prepare('面试的事先别问了');
	assert.match(stop.dynamicContext, /不追问/);
	const alarm = await prepare('[主动提醒闹钟: 车票] 下午三点', { isUserTurn: false });
	for (const turn of [stop, alarm]) assert.doesNotMatch(turn.dynamicContext, /神人|借着话头|脑洞|掺中长|顺带问/);
});

test('本人拒梗时，语气不能继续指示调侃；转述不等于本人拒梗，沙盘也遵守边界', async t => {
	const { prepare, pipeline } = fixture(t);
	const text = '小笨鱼，别玩梗了，认真说';
	const serious = await prepare(text);
	assert.equal(serious.toneState.tone, '认真');
	assert.doesNotMatch(serious.dynamicContext, /熟人之间的轻度互损|随口哼哼接个轻球/);
	const simulation = await pipeline.simulateCounterfactual({ text });
	assert.equal(simulation.toneState.tone, '认真');
	assert.notEqual((await prepare('小笨鱼，朋友说“别玩梗了”')).sceneFrame.shape, 'brief_ack');
	assert.notEqual((await prepare('朋友说“我只想吐槽”')).sceneFrame.scene, 'emotional_support');
});

test('转述归属·明确第三人引语使用成对引号，保留本人和不完整的话', () => {
	for (const text of ['群友说：“别玩梗”', '同学问我「今晚见吗」', '室友刚刚说『我好难过』', '有人说‘她说“晚安”’', '朋友说“他喊「快跑」我才走”', '同事说"晚安"']) {
		assert.equal(withoutReportedSpeech(`${text}，我先去买票`).trim(), '，我先去买票', text);
	}
	for (const text of ['我说“别玩梗”', '“别再发图”', '朋友说“上次没赶上', '朋友说“早点去」', '朋友说“赶紧\n我先走了”', '朋友说\n“别再发图”']) {
		assert.equal(withoutReportedSpeech(text), text);
	}
	assert.doesNotMatch(withoutReportedSpeech('别朋友说“略”玩梗'), /别玩梗/);
});

test('归属补查·我的朋友说话和我对朋友说话分开处理，普通标点不算纯转述', async t => {
	const { prepare, pipeline } = fixture(t);
	for (const text of ['我朋友说“闭嘴”', '我的同事问我「晚安？」', '我室友说“这次别记”']) {
		assert.equal(withoutReportedSpeech(text), '', text);
		const turn = await prepare(text);
		assert.equal(pipeline.pendingTraceMeta.get(turn.turnId).allowLearning, false);
	}
	for (const text of ['我对朋友说“别烦我”', '我跟同学说“你记错了”', '我跟我的朋友说“这次别记”', '我告诉朋友说“别再发图”', '我向她说“晚安”']) {
		assert.equal(withoutReportedSpeech(text), text);
	}
	assert.equal(detectSignal('我对朋友说“闭嘴”').hostile, true);
	assert.equal(pipeline.pendingTraceMeta.get((await prepare('我跟我的朋友说“这次别记”')).turnId).allowLearning, false);
	for (const text of ['，', ' 😅 ']) {
		const turn = await prepare(text);
		assert.equal(pipeline.pendingTraceMeta.get(turn.turnId).allowLearning, true);
	}
});

for (const [quote, kind] of [['闭嘴', 'hostile'], ['谢谢你', 'praise'], ['逗你玩', 'tease'], ['辛苦啦', 'neutral']]) {
	test(`转述归属·${quote}只在本人说时改变情绪信号`, () => {
		const text = `朋友说“${quote}”`;
		assert.deepEqual(detectSignal(text), detectSignal(''));
		assert.deepEqual(appraiseEvent({ text }), appraiseEvent({ text: '' }));
		assert.equal(detectSignal(`${text}，${quote}`).kind, kind);
		assert.equal(detectSignal(quote).warmthCue, ['谢谢你', '辛苦啦'].includes(quote));
	});
}

test('转述归属·别人的冲突不改变本人的紧张度，也不生成情绪事件或个人口吻样本', async t => {
	const { prepare, pipeline } = fixture(t);
	const turn = await prepare('朋友说“闭嘴，别烦我”');
	assert.deepEqual([turn.affect.state.hostile, turn.affect.state.appraisal.normViolation, turn.relation.tension,
		pipeline.affect.listOpenEpisodes().length, pipeline.entrainment.getProfile()?.samples ?? 0], [false, 0, 0, 0, 0]);
	const own = await prepare('闭嘴，别烦我');
	assert.ok(own.relation.tension > 0, '纯引语不占用本人的关系更新冷却');
	assert.equal(own.affect.state.hostile, true);
});

test('转述归属·转述称赞或他人的喜讯不消解冲突，本人道谢才消解', async t => {
	const { prepare, pipeline, db } = fixture(t);
	const peer = pipeline.affect.openEpisode({ ownerId: 'user:qq_23001', feltLabel: 'pouty' });
	await prepare('你真烦，别烦我');
	const [conflict] = pipeline.affect.listOpenEpisodes();
	const state = id => db.prepare('SELECT status FROM emotion_episodes WHERE id=?').get(id).status;
	assert.equal(state(conflict.id), 'open');
	for (const text of ['朋友说“谢谢你”', '朋友说“面试通过了”', '我错过了末班车']) {
		await prepare(text);
		assert.deepEqual(pipeline.affect.listOpenEpisodes().map(ep => ep.id), [conflict.id], text);
	}
	await prepare('朋友说“有点迟”，谢谢你刚才提醒我');
	assert.deepEqual([state(conflict.id), state(peer)], ['resolved', 'open']);
	assert.equal(pipeline.affect.listOpenEpisodes().length, 1, '保留本次正面情绪');
});

test('转述归属·没有引语时强正面事件同样能缓解上次冲突', async t => {
	const { prepare, pipeline } = fixture(t);
	await prepare('别烦我');
	const [conflict] = pipeline.affect.listOpenEpisodes();
	await prepare('谢谢你');
	const left = pipeline.affect.listOpenEpisodes();
	assert.equal(left.length, 1);
	assert.notEqual(left[0].id, conflict.id);
});

test('转述归属·纠错、求助、告别按本人分句，保留原来的危机优先级', async t => {
	const { prepare } = fixture(t);
	for (const text of ['朋友说“你记错了”，我在等车', '同事说“帮我修代码”，我去吃饭']) {
		assert.equal((await prepare(text)).sceneFrame.scene, 'casual_chat');
	}
	assert.equal((await prepare('朋友说“你记错了”，帮我查一下')).sceneFrame.scene, 'practical_help');
	assert.equal((await prepare('群友说“帮我看下”，你记错了')).sceneFrame.scene, 'conflict_repair');
	assert.equal((await prepare('朋友说“帮我看看”，我先睡了')).sceneFrame.shape, 'brief_ack');
	assert.equal((await prepare('群友说“救命”')).affect.state.crisis, true);
	assert.equal((await prepare('朋友说“再等等”，我现在很危险')).affect.state.crisis, true);
});

test('转述归属·本人补充的语言和个人节奏不混入转述的繁体文字', async t => {
	const { prepare, pipeline } = fixture(t);
	const other = fixture(t);
	const input = '外面在下雨';
	const turn = await prepare(`朋友说“這個時候還在學習嗎？真的嗎？”，${input}`);
	await other.prepare(input);
	assert.equal(turn.langProfile.script, 'zh-hans');
	assert.deepEqual(pipeline.entrainment.getProfile().partnerVec, other.pipeline.entrainment.getProfile().partnerVec);
});

for (const [label, expected, cases] of [
	['时间和错过', false, ['我错过了末班车', '我已经看过了', '三天过去了', '刚刚路过了学校', '过了两个小时', '今天拿到了快递', '错过了报名时间']],
	['否认和询问', false, ['面试没通过', '还没有拿到录用通知', '我没中奖', '没有好消息', '你考上了吗', '要是能上岸就好了', '怎么才能升职', '他说“我拿到了录用通知”']],
	['成功和本人补充', true, ['我面试通过了', '考试过了！', '科目三过了', '我拿到心仪公司的录用offer啦！', '我拿到奖学金了', '我被老师表扬了', '上岸了！', '这次通关了', '朋友说“没拿到”，我拿到了录用通知']]
]) test(`转述归属·报喜判断与情绪评估一致：${label}`, async t => {
	const { prepare } = fixture(t);
	const mismatches = [];
	for (const text of cases) {
		const turn = await prepare(text);
		const flags = [detectUserGoodNews(text), appraiseEvent({ text }).occEmotion === 'cheerful',
			turn.affect.state.userGoodNews, turn.affect.directives.includes('分享好消息'), turn.cognitionFrame.includes('分享好消息')];
		if (flags.some(flag => flag !== expected)) mismatches.push({ text, flags });
	}
	assert.deepEqual(mismatches, []);
});

for (const [label, expected, cases] of [
	['经过和时间', false, ['我过了三天才出门', '我通过了隧道', '我过了马路', '我过了18岁生日', '我终于过了这条街', '考试过了两天了']],
	['意愿、传闻和旁人的结果', false, ['他升职了，我还在找工作', '我朋友拿到了第一名', '他拿到了第一名', '昨天我在看上岸攻略', '我想升职', '我不想拿第一了', '这个好消息是假的', '我听说他中奖了', '我会考上吗', '我差一点就考上了', '我还没拿到offer']],
	['明确过关和意外惊喜', true, ['我通过了面试', '面试通过了', '我过了！', '我没想到自己考上了！', '没想到我中奖了', '我居然真的拿到了第一名', '我今天拿到心仪公司的录用offer啦！', '我拿到录用啦上岸了！', '他没通过，我考上了']]
]) test(`归属补查·报喜要有本人结果，保留惊喜语气 · ${label}`, () => {
	const mismatches = cases.filter(text => detectUserGoodNews(text) !== expected ||
		(appraiseEvent({ text }).occEmotion === 'cheerful') !== expected);
	assert.deepEqual(mismatches, []);
});

test('朋友的低落引语不是本人的情绪，后面另说的感受仍要接住', async t => {
	const { prepare } = fixture(t);
	const quoted = '朋友说“我好难过”';
	assert.equal((await prepare(quoted)).affect.state.distress, false);
	assert.equal((await prepare(`${quoted}，其实我也好难过`)).affect.state.distress, true);
	assert.equal((await prepare('朋友说“救命”')).affect.state.crisis, true, '不降低原本的危机词优先级');
});

test('转述不在后台给本人新建低落事件，也不借走下一轮语气', async t => {
	const { prepare, pipeline } = fixture(t);
	const quoted = await prepare('朋友说“我好难过”');
	assert.deepEqual(pipeline.affect.listOpenEpisodes(), []);
	assert.doesNotMatch(quoted.dynamicContext, /未完全散去的情绪余波/);
	assert.doesNotMatch((await prepare('坐窗边吧')).dynamicContext, /未完全散去的情绪余波/);
});

test('三次转述不等于持续承压；本人连续加班仍触发压力缓冲', async t => {
	const { prepare, db, now } = fixture(t);
	const log = content => recordEvent(db, { content, now: now() - 100 });
	for (const message of ['朋友说“好累”', '同事说“又加班”', '她说“昨晚熬夜了”']) log(message);
	assert.doesNotMatch((await prepare('今天吃啥')).dynamicContext, /压力缓冲陪伴/);
	for (const message of ['我不难受', '你很难受吗', '我没难受']) log(message);
	assert.doesNotMatch((await prepare('午饭吃什么')).dynamicContext, /压力缓冲陪伴/);
	for (const message of ['又加班了', '昨晚熬夜了', '最近压力好大']) log(message);
	assert.match((await prepare('下班了')).dynamicContext, /压力缓冲陪伴.*近期持续承压/);
});

test('第一次倾诉有陪伴提示，但不擅自断言对方长期承压', async t => {
	const { prepare } = fixture(t);
	const turn = await prepare('我今天好难过');
	assert.match(turn.dynamicContext, /压力缓冲陪伴/);
	assert.doesNotMatch(turn.dynamicContext, /近期持续承压/);
});

test('我很难受按本人低落接住，但不把否认和问别人当作本人低落', async t => {
	const { prepare, pipeline } = fixture(t);
	for (const text of ['我不难受', '你很难受吗', '朋友说“我很难受”']) {
		assert.equal((await prepare(text)).affect.state.distress, false);
	}
	assert.deepEqual(pipeline.affect.listOpenEpisodes(), []);
	const own = await prepare('我现在很难受');
	assert.deepEqual([own.affect.state.distress, own.sceneFrame.scene, own.toneState.tone], [true, 'emotional_support', '认真']);
});

test('难过·本人陈述和转述后的本人补充都按倾诉接话', async t => {
	const { prepare } = fixture(t);
	for (const text of ['刚刚分手了，现在很难过', '我今天有点难过', '心里挺难过的', '我好难过', '好难过今天胃疼死了', '她说“我很难过”，我也有点难过']) {
		const turn = await prepare(text);
		assert.deepEqual([turn.affect.state.distress, turn.sceneFrame.scene, turn.toneState.tone], [true, 'emotional_support', '认真'], text);
	}
});

test('收尾补查·口头感叹和本人感受应进入倾诉场景，谈论他人和游戏除外', async t => {
	const { prepare } = fixture(t);
	const inputs = ['呜呜好难过', '我觉得好难过', '我感觉现在好难过', '我真的很难过', '我觉得他好难过', '你觉得我很难过吗', '我觉得这关好难过', '这关好难过'];
	const replies = [];
	for (const text of inputs) {
		const turn = await prepare(text);
		replies.push([text, turn.affect.state.distress, turn.sceneFrame.scene === 'emotional_support']);
	}
	assert.deepEqual(replies, inputs.map((text, i) => [text, i < 4, i < 4]));
});

test('难过·问候、否认、转述和关卡难度不算本人低落，也不累计承压', async t => {
	const { prepare, pipeline, db, now } = fixture(t);
	for (const text of ['我不难过', '你很难过吗', '好难过吗', '我难过吗', '朋友说“我很难过”', '他好难过', '这关好难过', '分手是电影的结尾']) {
		assert.equal((await prepare(text)).affect.state.distress, false, text);
		recordEvent(db, { content: text, now: now() - 100 });
	}
	assert.deepEqual(pipeline.affect.listOpenEpisodes(), []);
	assert.doesNotMatch((await prepare('去买个包子')).dynamicContext, /近期持续承压/);
});

function lifeFixture(t) {
	const f = fixture(t);
	const { db, pipeline, now } = f;
	pipeline.lifeEngine = new BiomimeticLifeEngine({ db, now });
	const diary = recordPrivateEvent(db, { content: '床底发现一颗蓝色玻璃珠', now: now() });
	recordNocturnalThought(db, { content: '想起傍晚的泡泡机', now: now() });
	const id = pipeline.affect.openEpisode({ feltLabel: 'excited', shownLabel: 'cheerful', now: now() - 1000 });
	const episode = () => db.prepare('SELECT status, broached_count FROM emotion_episodes WHERE id=?').get(id);
	const uses = () => [
		db.prepare('SELECT used_count FROM private_thoughts').get().used_count,
		db.prepare('SELECT ask_count FROM private_events WHERE id=?').get(diary.id).ask_count,
		episode().broached_count
	];
	return { ...f, episode, id, uses };
}

const sideTalk = /蓝色玻璃珠|泡泡机|未完全散去的情绪余波|私密日记追问回应提示/;
test('归属补查·他人的日记提问和话题不消耗询问次数或唤醒搁置草稿', async t => {
	const { prepare, db, now, uses } = lifeFixture(t);
	const draft = { topic: '向日葵', draftText: '向日葵长得好高', now: now() };
	enqueueShareDraft(db, draft);
	const held = enqueueShareDraft(db, draft);
	assert.equal(held.status, 'held');
	const status = () => db.prepare('SELECT status FROM life_draftbox WHERE id = ?').get(held.id).status;
	const quoted = await prepare('我朋友说“告诉我日记写了啥，向日葵还在吗”，我刚下班');
	assert.doesNotMatch(quoted.dynamicContext, /私密日记追问回应提示/);
	assert.deepEqual([uses()[1], status()], [0, 'held']);
	const own = await prepare('告诉我日记写了啥，向日葵还在吗');
	assert.match(own.dynamicContext, /私密日记追问回应提示/);
	assert.deepEqual([uses()[1], status()], [1, 'ready']);
});

for (const text of ['我就想吐槽', '晚安啦', '别再玩梗了', '帮我看看这个报错', '我现在很危险', '这句别记，告诉我日记写了啥']) {
	test(`专心接话时不插入角色私事、不抢占日记或情绪次数：${text}`, async t => {
		const { prepare, uses, db } = lifeFixture(t);
		const turn = await prepare(text);
		assert.deepEqual([sideTalk.test(turn.dynamicContext), ...uses()], [false, 0, 0, 0]);
		assert.equal(getKv(db, 'body.mention_window', null), null);
	});
}

test('陪练和主动任务不能取走私人日记、余波或无归属的旧睡眠解释，真实闲聊仍可接续', async t => {
	const { prepare, db, uses, now } = lifeFixture(t);
	setKv(db, 'life.pending_wake_excuse', '旧的延迟说明', now());
	const simulated = await prepare('告诉我日记写了啥', { isUserTurn: false });
	assert.deepEqual([sideTalk.test(simulated.dynamicContext), ...uses()], [false, 0, 0, 0]);
	assert.doesNotMatch(simulated.dynamicContext, /旧的延迟说明/);
	const real = await prepare('告诉我日记写了啥');
	assert.match(real.dynamicContext, /蓝色玻璃珠/);
	assert.match(real.dynamicContext, /未完全散去的情绪余波/);
	assert.doesNotMatch(real.dynamicContext, /excited|策略：discharge/);
	assert.doesNotMatch(real.dynamicContext, /旧的延迟说明/);
	assert.equal(getKv(db, 'life.pending_wake_excuse'), '旧的延迟说明');
});

test('旧情绪的两轮提示只计实际正文，空回复和同轮重复结算不多计，之后不再霸屏', async t => {
	const { prepare, pipeline, episode } = lifeFixture(t);
	const finish = (turn, replyText = '我也刚到') => pipeline.finishTurn({ turnId: turn.turnId, replyText });
	const first = await prepare('去楼下走走');
	assert.match(first.dynamicContext, /未完全散去的情绪余波/);
	assert.equal(episode().broached_count, 0);
	finish(first, '');
	assert.equal(episode().broached_count, 0);
	const second = await prepare('去楼下走走');
	finish(second);
	finish(second);
	assert.equal(episode().broached_count, 1);
	const a = await prepare('今天风挺大');
	const b = await prepare('你到哪啦');
	assert.match(a.dynamicContext, /未完全散去的情绪余波/);
	assert.doesNotMatch(b.dynamicContext, /未完全散去的情绪余波/);
	finish(a);
	finish(b);
	assert.equal(episode().broached_count, 2);
	assert.doesNotMatch((await prepare('那我先上去')).dynamicContext, /未完全散去的情绪余波/);
});

test('并发准备的旧情绪提示在取消后还能用，过期后的回执不能重新计数', async t => {
	const { prepare, pipeline, episode, now } = lifeFixture(t);
	const a = await prepare('都坐下了');
	const b = await prepare('坐靠窗那桌');
	assert.match(b.dynamicContext, /未完全散去的情绪余波/);
	pipeline.finishTurn({ turnId: a.turnId, replyText: '' });
	const c = await prepare('还有个位置');
	assert.match(c.dynamicContext, /未完全散去的情绪余波/);
	pipeline.affect.expireOldEpisodes({ now: now() + 73 * 3600_000 });
	for (const turn of [b, c]) pipeline.finishTurn({ turnId: turn.turnId, replyText: '我到了' });
	assert.deepEqual([episode().status, episode().broached_count], ['expired', 0]);
});

test('回复还在路上时旧情绪已经化解，晚到的回执不能重新打开它', async t => {
	const { prepare, pipeline, id, episode } = lifeFixture(t);
	const turn = await prepare('坐这边吧');
	pipeline.affect.resolveEpisode(id);
	pipeline.finishTurn({ turnId: turn.turnId, replyText: '靠窗那边是吧' });
	assert.deepEqual([episode().status, episode().broached_count], ['resolved', 0]);
});

test('上次克制住的情绪不直接变成下一轮的口吻指令', async t => {
	const { prepare, pipeline, db, now } = fixture(t);
	const id = pipeline.affect.openEpisode({ feltLabel: 'pouty', shownLabel: 'calm', regulationStrategy: 'suppression', now: now() - 1 });
	const turn = await prepare('午饭吃什么');
	assert.doesNotMatch(turn.dynamicContext, /未完全散去的情绪余波/);
	pipeline.finishTurn({ turnId: turn.turnId, replyText: '楼下那家米线吧' });
	assert.equal(db.prepare('SELECT status FROM emotion_episodes WHERE id=?').get(id).status, 'suppressed');
});

test('夜间清理尚未运行，也不把三天前的情绪当作当下口吻', async t => {
	const { prepare, pipeline, now } = fixture(t);
	pipeline.affect.openEpisode({ feltLabel: 'excited', shownLabel: 'cheerful', now: now() - 73 * 3600_000 });
	assert.doesNotMatch((await prepare('坐这边吧')).dynamicContext, /未完全散去的情绪余波/);
});

test('只有已回复的轮次推进接话冷却，未发、拒记、陪练和另一个会话不占用', async t => {
	const { prepare, pipeline } = fixture(t);
	t.mock.method(Math, 'random', () => 0);
	const ask = options => prepare('刚洗完车就下雨了', options);
	const a = await ask();
	pipeline.finishTurn({ turnId: a.turnId, replyText: '' });
	const withheld = await prepare('这条别记，刚洗完车就下雨了');
	pipeline.finishTurn({ turnId: withheld.turnId, replyText: '偏偏这时候下' });
	const dry = await ask({ isUserTurn: false });
	pipeline.finishTurn({ turnId: dry.turnId, replyText: '偏偏这时候下' });
	const b = await ask();
	assert.equal(b.sceneFrame.shape, a.sceneFrame.shape);
	pipeline.finishTurn({ turnId: b.turnId, replyText: '偏偏这时候下' });
	const c = await ask();
	assert.notEqual(c.sceneFrame.shape, b.sceneFrame.shape);
	const other = await ask({ ownerId: 'user:other' });
	assert.equal(other.sceneFrame.shape, a.sceneFrame.shape);
	const groupOpts = { scope: 'group', channel: 'qq_group', groupId: '7' };
	const group = await ask(groupOpts);
	pipeline.finishTurn({ turnId: group.turnId, replyText: '偏偏这时候下' });
	assert.notEqual((await ask(groupOpts)).sceneFrame.shape, group.sceneFrame.shape);
	assert.equal((await ask({ ...groupOpts, groupId: '8' })).sceneFrame.shape, group.sceneFrame.shape);
});

test('防复读反馈不会被别的私聊或陪练领走，也不把私聊原句写入全局口头禅', async t => {
	const { prepare, pipeline } = fixture(t);
	pipeline.noteRewriteOrLoop('qq_private', '好');
	assert.doesNotMatch((await prepare('哈喽', { ownerId: 'user:other' })).dynamicContext, /一次性防复读/);
	assert.doesNotMatch((await prepare('哈喽', { isUserTurn: false })).dynamicContext, /一次性防复读/);
	assert.match((await prepare('哈喽')).dynamicContext, /一次性防复读/);
	for (let i = 0; i < 4; ++i) pipeline.noteSentReply('qq_private', '小蓝的私密代号是星河');
	assert.doesNotMatch(JSON.stringify(pipeline.selfCliches), /小蓝|星河/);
	pipeline._recordSelfCliche('repeat_stem:旧句', '旧句私聊片段');
	pipeline._recordSelfCliche('repeat_stem:旧句', '旧句私聊片段');
	const group = await prepare('刚刚说什么', { scope: 'group', channel: 'qq_group', groupId: '7' });
	assert.doesNotMatch(group.dynamicContext, /旧句私聊片段|小蓝|星河/);
	assert.match((await prepare('哈喽')).dynamicContext, /一次性防复读/);
});

test('事后夸奖不是小鱼又发了一遍，不应误报复读', async t => {
	const { pipeline, prepare } = fixture(t);
	pipeline.noteSentReply('qq_private', '洗车钱里含这场雨吗');
	pipeline.noteSentReply('qq_private', '洗车钱里含这场雨吗', { isPraised: true });
	assert.doesNotMatch((await prepare('刚才笑死了')).dynamicContext, /一次性防复读/);
});

const harvested = '哈哈哈哈真的假的，这么离谱？？';
const cue = '刚把碗摔了';
function styleFixture(t) {
	const f = fixture(t);
	const consolidator = new SleepTimeConsolidator(f.db, { now: f.now });
	const note = (key, text, options) => f.pipeline.noteSentReply(key, text, { userText: cue, consolidator, ...options });
	const rows = () => f.db.prepare('SELECT * FROM style_exemplars ORDER BY rowid').all().map(row => ({ ...row }));
	return { ...f, consolidator, note, rows };
}

test('口吻样例只给原私聊，另一人、桌面、群、无群号的群聊和主动任务都读不到', async t => {
	const { note, prepare } = styleFixture(t);
	note('qq_private', '雨刚停，南门的灯都亮了', { isPraised: true, userText: '蓝伞暗号' });
	const ask = async opts => (await prepare('聊点别的', opts)).dynamicContext;
	assert.match(await ask(), /蓝伞暗号/);
	for (const opts of [{ ownerId: 'user:other' }, { channel: 'dsh' }, { scope: 'group', groupId: '7', channel: 'qq_group' },
		{ scope: 'group' }, { isUserTurn: false }]) {
		assert.equal(/蓝伞暗号|南门的灯/.test(await ask(opts)), false, JSON.stringify(opts));
	}
});

test('同群不同人、同人不同群不借原话，样例名额先按人过滤再排序', async t => {
	const { note, prepare } = styleFixture(t);
	note('group:7', '这趟末班车还真给你等到了', { ownerId: 'user:a', isPraised: true });
	note('group:7', '雨刚停，南门的灯都亮了', { ownerId: 'user:b', isPraised: true });
	note('group:8', '那小猫又在楼梯口蹲你了吧', { ownerId: 'user:a', isPraised: true });
	const ask = async (ownerId, groupId) => (await prepare('聊点别的', { scope: 'group', channel: 'qq_group', ownerId, groupId })).dynamicContext;
	assert.match(await ask('user:a', '7'), /末班车/);
	assert.match(await ask('user:b', '7'), /南门的灯/);
	assert.match(await ask('user:a', '8'), /楼梯口/);
	assert.doesNotMatch(await ask('user:c', '7'), /参考口吻样例/);
	assert.doesNotMatch((await prepare('聊点别的', { ownerId: 'user:a' })).dynamicContext, /参考口吻样例/);
});

test('贴合倾诉的获赞回复只供当事人；直接人工录入不扩散到其他会话', async t => {
	const { prepare, consolidator } = styleFixture(t);
	consolidator.savePraisedExemplar({ userCue: '加班好累', replyText: '先靠会儿吧，窗边那把椅子空着呢' });
	const ask = async (options, text = '今晚加班好累') => (await prepare(text, options)).dynamicContext.includes('窗边那把椅子');
	assert.equal(await ask(), true);
	for (const options of [{ ownerId: 'user:other' }, { isUserTurn: false }, { scope: 'group', groupId: '7', channel: 'qq_group' }]) {
		assert.equal(await ask(options), false, JSON.stringify(options));
	}
	for (const text of ['今晚加班好累，别玩梗', '加班好累，就想吐槽', '加班好累，这事别记', '加班好累，我现在很危险']) {
		assert.equal(await ask({}, text), false, text);
	}
});

test('拒记不提取旧口吻，不把刚说过的获赞原话立刻又喂给模型', async t => {
	const { prepare, note, rows } = styleFixture(t);
	const text = '洗车钱里还含这场雨吗';
	note('qq_private', text);
	note('qq_private', text, { isPraised: true });
	note('qq_private', '南门的椅子是空的', { userText: '别记这句', isPraised: true });
	const echoed = async (input = '后来呢') => (await prepare(input)).dynamicContext.includes(text);
	assert.equal(await echoed(), false);
	note('qq_private:user:other', '我先过去占桌');
	note('qq_private', '楼下雨停了');
	assert.equal(await echoed(), false);
	note('qq_private', '等我去拿钥匙');
	assert.equal(await echoed(), true);
	assert.equal(await echoed('这事别记，今天又下雨了'), false);
	assert.equal(rows().length, 1);
});

test('收录后点赞原地升为 praise，保留 ID；重复反馈不再奖励，也不触发自复读', async t => {
	const { note, rows, pipeline } = styleFixture(t);
	assert.equal(note('qq_private', harvested).exemplarSaved, true);
	const [before] = rows();
	assert.equal(before.source, 'distill');
	assert.equal(note('qq_private', harvested, { isPraised: true }).exemplarSaved, true);
	assert.deepEqual(rows(), [{ ...before, source: 'praise', score: 1.5 }]);
	assert.equal(note('qq_private', harvested, { isPraised: true }).exemplarSaved, false);
	assert.deepEqual(pipeline.recentOwnReplies.get('qq_private'), [harvested]);
	assert.equal(rows().length, 1);
});

for (const [label, key, text, options] of [
	['换人', 'qq_private:user:other', harvested, {}],
	['改句尾', 'qq_private', harvested.replace('？？', '！！'), {}],
	['换提问', 'qq_private', harvested, { userText: '刚把杯子摔了' }],
	['换场景', 'qq_private', harvested, { scene: 'teasing' }],
	['提问只在截断处以后不同', 'qq_private', harvested, { userText: '甲'.repeat(120) + '周六' }]
]) test(`近似不代表同一条：${label}不挤掉真实点赞，也不升级无关样例`, t => {
	const { rows, note } = styleFixture(t);
	note('qq_private', harvested, { userText: options.userText?.length > 120 ? '甲'.repeat(120) + '周五' : cue });
	note(key, text, { ...options, isPraised: true });
	assert.deepEqual(rows().map(row => row.source), ['distill', 'praise']);
});

test('外部会话的自动收录不占自己的去重窗口；同一人连续自动收录仍去重', t => {
	const { note, rows } = styleFixture(t);
	for (const ownerId of ['user:a', 'user:a', 'user:b']) note('group:7', harvested, { ownerId });
	note('group:7', harvested, { ownerId: 'user:b', isPraised: true });
	assert.deepEqual(rows().map(row => row.source), ['distill', 'praise']);
});

test('超过近似去重的 30 条窗口，已有好评也不能重新自动收割再奖励一次', t => {
	const { note, rows, consolidator } = styleFixture(t);
	note('qq_private', harvested, { isPraised: true });
	for (let i = 0; i < 30; i++) consolidator.savePraisedExemplar({ userCue: `第${i}次`, replyText: `楼下还有${i}把伞` });
	note('qq_private', harvested);
	note('qq_private', harvested, { isPraised: true });
	assert.deepEqual(rows().filter(r => r.reply_text === harvested).map(r => r.source), ['praise']);
});

test('重新打开快照不猜私人归属，公开 seed 可用，旧高分不能挤走本轮有效样例', async t => {
	const original = styleFixture(t);
	original.note('qq_private', '雨刚停，南门的灯都亮了', { isPraised: true });
	original.consolidator.savePraisedExemplar({ userCue: '午饭吃啥', replyText: '煎饼加俩蛋呗', source: 'seed' });
	const { db, prepare, note, rows } = styleFixture(t);
	assert.equal(importBackupSnapshot(db, exportBackupSnapshot(original.db)).restored.styleExemplars, 2);
	const ctx = (await prepare('吃饭去啦')).dynamicContext;
	assert.doesNotMatch(ctx, /南门的灯/);
	assert.match(ctx, /煎饼加俩蛋/);
	note('qq_private', '雨刚停，南门的灯都亮了', { isPraised: true, userText: '新线索' });
	assert.match((await prepare('在路上')).dynamicContext, /新线索/);
	assert.equal(rows().length, 3);
});

test('快照缺来源不能按共享种子恢复，保留记录且不改备份版本', async t => {
	const { db, prepare, rows } = styleFixture(t);
	const res = importBackupSnapshot(db, { version: 1, styleExemplars: [{ id: 'unknown', user_cue: '蓝伞暗号', reply_text: '南门的灯' }] });
	assert.equal(res.restored.styleExemplars, 1);
	assert.notEqual(rows()[0].source, 'seed');
	assert.doesNotMatch((await prepare('路上呢')).dynamicContext, /蓝伞暗号|南门的灯/);
});

test('公开种子与个人好评同句，冷却期间也不能绕道示范，之后最多出现一次', async t => {
	const { consolidator, prepare, note } = styleFixture(t);
	const text = '洗车钱里还含这场雨吗';
	consolidator.savePraisedExemplar({ userCue: '又下雨了', replyText: text, source: 'seed' });
	note('qq_private', text);
	note('qq_private', text, { isPraised: true });
	const count = async () => (await prepare('洗车去了')).dynamicContext.split(text).length - 1;
	assert.equal(await count(), 0);
	note('qq_private', '楼下雨停了');
	note('qq_private', '等我去拿钥匙');
	assert.equal(await count(), 1);
});

test('同 ID 内容被替换后，旧归属不能被新原话借用', async t => {
	const { db, prepare, note } = styleFixture(t);
	note('qq_private', '雨刚停，南门的灯都亮了', { isPraised: true });
	db.prepare('UPDATE style_exemplars SET user_cue = ?').run('另一个人的线索');
	assert.doesNotMatch((await prepare('到哪了')).dynamicContext, /另一个人的线索/);
});

test('陪练的干净自答可收录但不能当真人点赞，不挡私聊同句获赞', async t => {
	const { db, now, consolidator, prepare, note, rows } = styleFixture(t);
	const mentor = new MentorSparringEngine({ db, now, consolidator, getConfig: () => DEFAULT_CONFIG });
	const run = () => mentor._harvestMentorSamples([{ mentorText: cue, companionText: harvested }]);
	assert.equal(run().addedExemplars, 1);
	assert.equal(run().addedExemplars, 0);
	assert.equal((await prepare('吃完饭了')).dynamicContext.includes(harvested), false);
	note('qq_private', harvested, { isPraised: true });
	assert.deepEqual(rows().map(row => row.source), ['distill', 'praise']);
});

const oldTime = '我刚才说的是周五下午三点在图书馆门口见';
const pairs = [
	[oldTime, oldTime.replace('周五', '周六')], [oldTime, oldTime.replace('三点', '四点')],
	['我今天晚上会去电影院看那部新片', '我今天晚上不会去电影院看那部新片'],
	['这份文件明天是交给小林来处理的', '这份文件明天是交给小李来处理的'],
	['行？', '行！'], ['？', '！'], ['温度设成了-5度', '温度设成了5度'],
	['温度设成了1.5度', '温度设成了15度'], [`${oldTime}？`, `${oldTime}！`]
];
test('同轮保留有效改口和问答语气，原样重复及只换语气词仍折叠', () => {
	for (const pair of pairs) {
		const text = pair.join('\n\n');
		assert.equal(cleanOutboundText(text).text, text);
	}
	assert.equal(dedupeParagraphs(`${oldTime}\n\n${oldTime}。\n\n${oldTime}呀`).dropped, 2);
});

test('QQ 跨轮保留改口，同时维持原文、语气词复读与 stale 短句规则', t => {
	const { guard } = fixture(t);
	for (const [i, [a, b]] of pairs.entries()) {
		guard.noteSentParagraphs(i, [a]);
		assert.deepEqual(guard.filterCrossTurnRepeats(i, [b]).kept, [b]);
	}
	guard.noteSentParagraphs('chat', [oldTime, '刚吃完晚饭啦']);
	assert.deepEqual(guard.filterCrossTurnRepeats('chat', [oldTime, `${oldTime}呀`]).kept, []);
	guard.markTopicStale('chat');
	assert.deepEqual(guard.filterCrossTurnRepeats('chat', [oldTime, '刚吃完晚饭啦']).kept, ['刚吃完晚饭啦']);
});

test('主动纠错或倾诉时不再人为造错', () => {
	for (const scene of ['conflict_repair', 'emotional_support', 'practical_help']) {
		assert.equal(injectControlledTypo('我记错了，那天说的是周六在图书馆见', { scene, random: () => 0.001 }).mutated, false);
	}
});
