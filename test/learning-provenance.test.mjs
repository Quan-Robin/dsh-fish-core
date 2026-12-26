import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, getKv, setKv, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { recordEvent } from '../lib/memory/store.js';
import { bindGuideSources } from '../lib/memory/notes.js';
import { FishShield, isCleanLearningLine, parseAfengVerdictReports } from '../lib/channels/fish-shield.js';
import { normalizeMessageEvent } from '../lib/channels/onebot.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { detectCandidateSpans, sliceAdaptiveWindows } from '../lib/dialogue/batch-learner.js';
import { buildDeepLearnPromptParts, DeepLearner } from '../lib/dialogue/deep-learner.js';
import { SocialFeedLearner, SOCIAL_TRENDS_KV_KEY } from '../lib/dialogue/social-feed.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { MemeWikiStore, USER_TAUGHT_MEMES_KV, recordUserTaughtMeme } from '../lib/memory/memewiki.js';

const now = () => Date.parse('2026-12-12T12:00:00+08:00');
const scope = 'group:654321';
function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	const cfg = structuredClone(DEFAULT_CONFIG);
	const options = { db, getConfig: () => cfg, now, slangStore: new SlangStore(db, { now }) };
	options.fishShield = new FishShield(options);
	const group = new GroupLearner(options);
	const say = (id, nickname, text) => group.observe({ chatType: 'group', groupId: '654321', userId: String(id), nickname, text });
	return { db, options, cfg, group, say };
}

test('外部鉴别的中英文独立标签等价，带保留意见或冲突证据时不直接判真人或 AI', () => {
	const labels = ['真人', '人类。', 'human', '机器人', '人机！', '纯 AI', 'AI', 'AI（待观察）', '真人或机器人', 'human / 机器人', 'AI / human', '人机分不足'];
	const results = labels.map(label => parseAfengVerdictReports(`@23001\n采样消息量：60\n最终鉴定为：${label}`)[0].verdict);
	assert.deepEqual(results, ['human', 'human', 'human', 'ai', 'ai', 'ai', 'ai', ...Array(5).fill('suspect_ai')]);
});

test('合并鉴别不继承上一位的显式对象、唯一 @ 或引用人；明确编号仍有效', t => {
	const { options } = fixture(t);
	const report = name => `${name}\n采样消息量：62\n最终鉴定为：AI`;
	const headers = ['对象：阿青(23001)', '', '@23002', '被检测对象：小鱼(10000)'];
	const rows = parseAfengVerdictReports(headers.map(report).join('\n'), {
		selfId: '10000', mentionedUsers: ['23002'], replySenderId: '25001'
	});
	assert.deepEqual(rows.map(r => r.targetUin), ['23001', '', '23002', '']);
	assert.equal(options.fishShield.applyAfengVerdict(rows[1]).ok, false);
	assert.equal(options.fishShield.isShielded('25001'), null);
	const named = ['@阿青', '@栗子'].map(report).join('\n');
	assert.deepEqual(parseAfengVerdictReports(named, { mentionedUsers: ['23001', '23002'] }).map(r => r.targetUin), ['23001', '23002']);
	assert.deepEqual(parseAfengVerdictReports(named, { mentionedUsers: ['23001'] }).map(r => r.targetUin), ['', '']);
});

test('同批鉴别多次指向同一账号时，冲突结论不自动处理，相同结论不重复采信', () => {
	const report = label => `对象：阿青(23001)\n采样消息量：61\n最终鉴定为：${label}`;
	for (const [a, b, expected] of [['human', 'AI', []], ['human', 'human', ['23001']]]) {
		assert.deepEqual(parseAfengVerdictReports([report(a), report(b)].join('\n')).map(x => x.targetUin).filter(Boolean), expected);
	}
});

test('鉴别格式未知、采样为零或上一份报告缺结论，不改账号状态；明确的疑似仍可交给观察流程', () => {
	const parse = text => parseAfengVerdictReports(text).map(r => r.targetUin).filter(Boolean);
	assert.deepEqual(parse('@23001\n采样消息量：65\n最终鉴定为：系统忙，请稍后重试'), []);
	assert.deepEqual(parse('@23001\n采样消息量：0\n最终鉴定为：机器人'), []);
	assert.deepEqual(parse('@23001\n采样消息量：90\n@23002\n采样消息量：55\n最终鉴定为：AI'), ['23002']);
	assert.deepEqual(parse('@23001\n采样消息量：65\n最终鉴定为：疑似 AI'), ['23001']);
});

test('重名不做昵称裁决，不把个人记忆记给最后一位或群；同一账号只裁决一次', async t => {
	const { group, say, options } = fixture(t);
	say(23001, '阿青', '周五去打球吗');
	say(23002, '阿青', '我晚上要赶车');
	say(23003, '栗子', '我也去打球呀');
	const seen = [];
	options.fishShield.recordLlmVerdict = v => { seen.push(v.userId); return {}; };
	const verdict = speakerName => ({ speakerName, tier: 'human' });
	const res = await group.distillScope(scope, { extractFn: () => ({
		speakerAssessments: [verdict('阿青'), verdict('栗子'), verdict('栗子')],
		suspectedBots: [verdict('阿青')],
		memories: ['阿青', '不存在的群友'].map(speakerName => ({ target: 'speaker', speakerName, content: '周五晚上要去外地赶车' }))
	}) });
	assert.deepEqual([seen, res.memoriesStored], [['23003'], 0]);
});

test('协议布尔值不能把字符串 false / 0 认成机器人；明确标记不被自动放行覆盖', t => {
	const { options } = fixture(t);
	const flags = [false, 'false', '0', true, '1'].map(is_bot => normalizeMessageEvent({
		post_type: 'message', message_type: 'group', user_id: 23001, sender: { is_bot }
	}).senderIsBot);
	const shield = options.fishShield;
	shield.recordLlmVerdict({ userId: '23001', tier: 'high_humanlike_ai', humanlikeScore: 96, confidence: 0.99, now: now() });
	assert.ok(shield.listEntries().some(e => e.status === 'whitelisted' && e.source === 'auto'));
	const res = shield.inspectMessage({ userId: '23001', text: '吃完饭去散步吧', senderIsBot: true, now: now() });
	assert.deepEqual([flags, res.shielded, Boolean(shield.isShielded('23001'))], [[false, false, false, true, true], true, true]);
});

test('本轮拒记与历史占位不进语料；禁止私聊学习时不补入 QQ 问答，桌面仍可补学', t => {
	const { db, options, cfg, say } = fixture(t);
	const deep = new DeepLearner(options);
	for (const [channelId, role, content] of [
		['private:23001', 'user', '那盆绿萝刚冒出小芽'],
		['private:23001', 'assistant', '你给绿萝换了花盆呀'],
		['dsh:main', 'user', '太阳落山前想去骑车'],
		['dsh:main', 'assistant', '沿河那条路风小一点']
	]) recordEvent(db, { channelId, role, content, now: now() });
	const closed = deep.collectCorpus();
	cfg.learning.learnInPrivate = true;
	const opened = deep.collectCorpus();
	assert.deepEqual([
		say(23001, '栗子', '别记住这次的聊天内容').observed,
		isCleanLearningLine('[本轮不记忆]').clean,
		closed.corpusLines.map(l => l.text), closed.ownReplies,
		opened.corpusLines.length, opened.ownReplies.length
	], [false, false, ['太阳落山前想去骑车'], ['沿河那条路风小一点'], 2, 2]);
});

test('允许参与聊天的高拟人账号并不等于已核验真人', t => {
	const { db, options } = fixture(t);
	options.fishShield.recordLlmVerdict({ userId: '23001', tier: 'high_humanlike_ai', humanlikeScore: 96, confidence: 0.99, now: now() });
	recordEvent(db, { ownerId: 'user:qq_23001', channelId: scope, role: 'user', content: '不如周五一起去打球吧', now: now() });
	const corpus = new DeepLearner(options).collectCorpus();
	assert.deepEqual(corpus.corpusLines.map(l => l.verified), [false]);
});

test('人工认人和充分采样有正向权重；混合证据、手动放行 AI 和未知来源不冒充真人', async t => {
	const { db, options, group, say } = fixture(t);
	const shield = options.fishShield;
	shield.whitelistHuman('23001');
	shield.allowHighHumanlike('23002');
	for (const [targetUin, nickname] of [['23003', '栗子'], ['23004', 'GLM示例']]) {
		shield.applyAfengVerdict({ targetUin, nickname, groupId: '654321', sampleCount: 95, verdict: 'human' });
	}
	const texts = ['去河边坐了会儿', '那盆绿萝又长叶子了', '锅里还剩半碗粥', '下楼找找我那把伞', '先把这盘打完吧'];
	for (const [i, text] of texts.entries()) {
		const uid = String(23001 + i);
		say(uid, `群友${i}`, text);
		recordEvent(db, { ownerId: `user:qq_${uid}`, channelId: scope, content: text, now: now() });
	}
	await group.distillScope(scope, { extractFn: () => ({}) });
	const corpus = new DeepLearner(options).collectCorpus().corpusLines;
	for (const items of [corpus, getKv(db, `learning.samples.${scope}`, [])]) {
		assert.deepEqual(texts.map(text => items.find(i => i.text === text)?.verified), [true, false, true, false, false]);
	}
	const { prompt } = buildDeepLearnPromptParts({ corpusLines: [...corpus, { groupId: 'social:bilibili', text: '弹幕只是在打趣' }] });
	assert.match(prompt, /群聊·已确认.*锅里还剩半碗粥/);
	assert.match(prompt, /群聊·未核验.*那盆绿萝/);
	assert.match(prompt, /评论或弹幕.*弹幕只是在打趣/);
});

test('拒记和转发不落画像、校准与重扫；私聊不借历史补入群体判别，协议标记仍有效', t => {
	const { db, options, say } = fixture(t);
	const shield = options.fishShield;
	const uid = '23001';
	resolveOrCreateQqPerson(db, { qqUin: uid, now: now() });
	for (const text of ['这次别记住，周五去取钥匙', '【合并转发】周六要去看展', '[本轮不记忆]']) {
		say(uid, '小青', text);
		recordEvent(db, { ownerId: `user:qq_${uid}`, channelId: scope, content: text, now: now() });
	}
	const bot = shield.inspectMessage({ userId: '23002', text: '这次别记住，周日去跳舞', senderIsBot: true });
	recordEvent(db, { ownerId: `user:qq_${uid}`, channelId: 'private:23001', content: '私聊行程不要外传', now: now() });
	recordEvent(db, { ownerId: `user:qq_${uid}`, channelId: scope, content: '吃完饭去散步吧', now: now() });
	shield.flush();
	assert.equal(bot.shielded, true);
	assert.doesNotMatch(JSON.stringify(getKv(db, 'fish_shield.speaker_profiles', {})), /钥匙|看展|跳舞|不记忆/);
	assert.deepEqual(shield._collectRecentSamplesForFeedback(uid), ['吃完饭去散步吧']);
	assert.deepEqual(shield._collectRecentSpeakerMessages(uid).map(x => x.content), ['吃完饭去散步吧']);
});

test('专项提炼只收原词，不提升高拟人账号身份；屏蔽后连强制重学也不取样', async t => {
	const { db, options, group, say } = fixture(t);
	const userId = '23001';
	options.fishShield.allowHighHumanlike(userId);
	for (const text of ['猫猫把我硬控了半小时', '这种硬控我能看一天', '等会儿把视频发过来吧']) say(userId, '栗子', text);
	let calls = 0;
	const learn = () => group.learnFromVerifiedSpeaker({ groupId: '654321', userId, force: true, extractFn: () => {
		calls++;
		return { terms: ['硬控', '没说过'].map(term => ({ term, meaning: '一直挪不开眼' })), adaptiveSignals: { humanlikeCues: ['没说过'] } };
	} });
	const first = await learn();
	const samples = getKv(db, `learning.samples.${scope}`, []);
	options.fishShield.shieldManual(userId);
	await learn();
	assert.deepEqual([calls, first.learned, samples.length, samples.some(s => s.verified),
		options.fishShield.getAdaptiveRulesSummary().learnedHumanCues.includes('没说过')], [1, 1, 3, false, false]);
});

for (const polluted of [false, true]) test(`裁决后按原序号取证，二次学习不绕过过滤，新到消息仍在（高污染=${polluted}）`, async t => {
	const { db, options, group, say } = fixture(t);
	say(23001, '雨点', '反向带薪这个词挺贴切的');
	for (let n = 0; n < 6; n++) say(24000 + n, `球友${n}`, `今晚打球被硬控了第${n}回`);
	const secondary = [];
	group.batchLearner.learnFromMessages = async ({ lines }) => { secondary.push(...lines.map(l => l.userId)); return {}; };
	group.completeFn = async () => {
		say(25000, '新同学', '明天我带球拍过来');
		return { ok: true, text: JSON.stringify({
			fish_ratio: polluted ? 0.9 : 0.2,
			speakerAssessments: [{ speakerName: '雨点', tier: 'low_quality_bot', confidence: 0.99 }],
			style: '大家都爱说反向带薪',
			expressions: [{ situation: '工作', style: '反向带薪', source: 1 }, { situation: '打球', style: '先感叹一下比分', source: 2 }],
			terms: [{ term: '反向带薪', meaning: '假装在上班' }, { term: '硬控', meaning: '被吸引住了' }]
		}) };
	};
	const result = await group.distillScope(scope, { clearAfter: true });
	assert.equal(result.ok, true, result.error);
	assert.equal(result.botsDetected, 1);
	assert.deepEqual({
		examples: getKv(db, `learning.expr.${scope}`, []).map(e => e.example),
		terms: options.slangStore.listScoped({ scope }).map(s => s.term),
		style: result.styleUpdated, secondary,
		remaining: new GroupLearner(options).getBufferedLines(scope).map(l => l.userId)
	}, {
		examples: polluted ? [] : ['今晚打球被硬控了第0回'], terms: polluted ? [] : ['硬控'],
		style: false, secondary: polluted ? [] : ['24000', '24001', '24002', '24003', '24004', '24005'],
		remaining: ['25000']
	});
});

test('只读到视频标题时，可以记话题但不存成口语样本；抖音热搜亦然', async t => {
	const { options } = fixture(t);
	const feed = new SocialFeedLearner({ ...options, fetchImpl: async url => {
		const data = url.includes('/view?') ? { code: 0, data: { cid: 42, aid: 101, title: '猫咪居然学会自己开门了' } }
			: { word_list: [{ word: '早高峰有多少人在补觉' }] };
		return { ok: true, status: 200, text: async () => JSON.stringify(data), arrayBuffer: async () => Buffer.from('<i/>') };
	} });
	const result = await feed.browseForModel({ action: 'bili_watch', bvid: 'BV1XY1szdEek', absorb: true }, { allowAbsorb: true });
	assert.equal(result.ok, true);
	await feed.surf({ source: 'douyin_hot' });
	assert.equal(feed.getTrends().length, 2);
	assert.deepEqual(feed.getSamples(), []);
});

test('短评学习不接纳模型虚构的原话、梗和标题，也不接纳含隐私的点评', async t => {
	const { options } = fixture(t);
	const lines = ['真就被这只猫硬控三分钟', '笑得邻居过来敲门了', '这门原来是这么开的呀'];
	const title = '猫咪学会反锁门';
	const feed = new SocialFeedLearner({ ...options, completeFn: async () => ({ ok: true, text: JSON.stringify({
		pickedSamples: ['这里没有出现过的路人口吻'],
		terms: [{ term: '硬控', meaning: '吸引注意力' }, { term: '空气锅', meaning: '什么也没做' }],
		tidbits: [{ title: '隔壁城市明天停水', tidbit: '快存水' }, { title, tidbit: '联系 @某个人' }]
	}) }) });
	const stat = await feed._absorbBatch({ rawLines: lines, trends: [{ title }] });
	assert.deepEqual([stat.termsLearned, stat.addedSamples, stat.addedTrends, feed.getTrends().find(x => x.title === title)?.tidbit], [1, 3, 1, '']);
});

const videoLines = ['真就被这只猫硬控三分钟', '笑得邻居过来敲门了', '这门原来是这么开的呀'];
const distillVideo = () => ({ ok: true, text: JSON.stringify({ terms: [{ term: '硬控', meaning: '吸引注意力' }] }) });

test('重复刷到评论不重复教梗，混入一条无关新评论不算新证据，新的原话仍能补强', async t => {
	const { db, options } = fixture(t);
	let calls = 0;
	const feed = new SocialFeedLearner({ ...options, completeFn: async () => { calls++; return distillVideo(); } });
	const counts = [];
	for (const rawLines of [videoLines, videoLines.map(s => s + '！'), [...videoLines, '我才刚吃完一大碗饭'],
		[...videoLines, '让隔壁的门铃硬控住了半个小时']]) {
		counts.push((await feed._absorbBatch({ rawLines })).termsLearned);
	}
	const row = db.prepare("SELECT use_count FROM slang_entries WHERE scope='global' AND term='硬控'").get();
	assert.deepEqual([counts, calls, row?.use_count], [[1, 0, 0, 1], 3, 2]);
});

test('两个刷视频请求同时返回，不把同一批评论当两份词条证据', async t => {
	const { options, db } = fixture(t);
	const feed = new SocialFeedLearner({ ...options, completeFn: async () => distillVideo() });
	const results = await Promise.all([1, 2].map(() => feed._absorbBatch({ rawLines: videoLines })));
	assert.deepEqual([results.reduce((sum, r) => sum + r.termsLearned, 0),
		db.prepare("SELECT use_count FROM slang_entries WHERE term='硬控'").get().use_count], [1, 1]);
});

test('同名热榜不替另一平台续期，重刷的条目回到前列，旧请求不能抹去新结果', async t => {
	const { options } = fixture(t);
	const feed = new SocialFeedLearner(options);
	const cat = { title: '猫猫反锁门', platform: 'bilibili', tidbit: '猫窝改造' };
	const dog = { title: '狗狗去赶集', platform: 'bilibili' };
	feed._mergeTrends([cat], now() - 2000);
	feed._mergeTrends([dog], now() - 1000);
	feed._mergeTrends([{ ...cat, platform: 'douyin', tidbit: '宠物日常' }], now());
	assert.deepEqual(feed.getTrends().map(t => [t.platform, t.tidbit]),
		[['douyin', '宠物日常'], ['bilibili', ''], ['bilibili', '猫窝改造']]);
	feed._mergeTrends([cat], now());
	assert.equal(feed.getTrends()[0].platform, 'bilibili');
	feed._mergeTrends([dog], now() - 3000);
	assert.deepEqual(feed.getTrends().map(t => [t.title, t.at]), [[cat.title, now()], [cat.title, now()], [dog.title, now() - 1000]]);
});

test('单视频相关短评优先于其他视频的通用样例；无关话题仍可参考语感', async t => {
	const { options } = fixture(t);
	const feed = new SocialFeedLearner(options);
	const old = ['我这键盘敲一下响三声', '游戏还没开打呢我手心里已经全是汗了'];
	await feed._absorbBatch({ rawLines: old, title: '机械键盘轴体声音' });
	await feed._absorbBatch({ rawLines: videoLines, title: '猫猫学会反锁门' });
	const p = new DialoguePipeline({ ...options, router: new ModelRouter(options.getConfig, { now }), affect: new AffectEngine(options.db, { now }) });
	const matched = p._loadSocialFeed('猫猫学会反锁门了').samples;
	assert.equal(matched.length, 2);
	assert.ok(matched.every(s => videoLines.includes(s)));
	assert.equal(p._loadSocialFeed('今天天气不错').samples.length, 2);
});

test('相关闲聊允许接梗，单个泛词、过期或未来热榜不接；求助、纠错、收尾不用热门口吻', async t => {
	const { db, options } = fixture(t);
	const feed = new SocialFeedLearner(options);
	await feed._absorbBatch({ rawLines: ['猫主子这是想自己住一间吧'] });
	const title = '今天猫猫把门反锁了';
	setKv(db, SOCIAL_TRENDS_KV_KEY, [{ title, at: now() }, { title: '猫猫过期', at: now() - 72 * 3600_000 },
		{ title: '猫猫未来', at: now() + 1 }, { title: '猫猫无日期' }], now());
	const p = new DialoguePipeline({ ...options, router: new ModelRouter(options.getConfig, { now }), affect: new AffectEngine(db, { now }) });
	const chat = text => p.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text });
	const casual = await chat('我家猫猫半夜也把门反锁了');
	assert.match(casual.dynamicContext, /刚刷到的相关热梗见闻/);
	const serious = [];
	for (const text of ['帮我查一下猫猫把门反锁了怎么弄', '不是今天猫猫把门反锁了，是昨天', '晚安']) {
		await chat(text);
		serious.push([p.lastXray.socialSamplesCount, p.lastXray.socialTrendsCount]);
	}
	assert.deepEqual([feed.getTrends().map(x => x.title), p._loadSocialFeed('今天中午吃了面条').trends, serious],
		[[title], [], [[0, 0], [0, 0], [0, 0]]]);
});

test('拒记不会给本轮输入或输出中的梗加命中分，用户主动问梗仍可解释', async t => {
	const { options } = fixture(t);
	const p = new DialoguePipeline({ ...options, router: new ModelRouter(options.getConfig, { now }), affect: new AffectEngine(options.db, { now }),
		memeWiki: { matchForMessage: () => ({ hit: true, kind: 'lookup', title: '硬控', text: '梗义：吸引住注意力' }) } });
	p.slang.learn({ term: '硬控', meaning: '吸引注意' });
	const hits = [];
	p.slang.recordHit = x => hits.push(x);
	const turn = await p.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text: '这次别记住，硬控是什么梗' });
	assert.match(turn.dynamicContext, /梗义：吸引住注意力/);
	p.finishTurn({ turnId: turn.turnId, replyText: '硬控就是一下子被吸引住了' });
	assert.deepEqual(hits, []);
});

test('二次学习能认出两人引用的双字梗，不信虚构词条、重复项和模型伪造的行号', async t => {
	const { group, options } = fixture(t);
	const lines = ['这叫「硬控」吧', '刚才也被「硬控」了', '这是「电子榨菜」', '又在看「电子榨菜」'].map((text, i) => ({
		text, userId: String(23001 + i), ts: now() + i * 1000
	}));
	const res = await group.distillWithSandwich(scope, lines, { extractCardsFn: cards => {
		const real = { term: '硬控', meaning: '一下子被吸引住了', evidenceLines: [99] };
		return [real, real, { term: '从未提到', meaning: '没有依据的解释' }, { term: '电子榨菜', meaning: '下饭看的视频' }]
			.filter(c => c.term !== '硬控' || cards.some(k => k.term === '硬控'));
	} });
	const terms = options.slangStore.listScoped({ scope });
	assert.deepEqual([res.learned, terms.map(s => s.term).sort(), terms.find(s => s.term === '硬控')?.evidence_json],
		[2, ['电子榨菜', '硬控'].sort(), '[1,2]']);
});

test('学习窗口遵守真实 ts 的跨时段边界，短批次不拼接相隔一晚的话题', () => {
	const lines = [0, 1000, 8 * 3600_000, 8 * 3600_000 + 1000].map((offset, i) => ({ ts: now() + offset, text: `聊天${i}` }));
	assert.deepEqual(sliceAdaptiveWindows(lines).map(w => w.lines.length), [2, 2]);
});

test('单句重复扫描不是二次证据；二次提炼等待中被屏蔽的来源不得入库', async t => {
	const { options, group } = fixture(t);
	const lines = ['我被「硬控」了', '刚刚被「硬控」了'].map((text, i) => ({ userId: String(23001 + i), text }));
	const result = await group.distillWithSandwich(scope, lines, { extractCardsFn: () => {
		options.fishShield.shieldManual('23001');
		return [{ term: '硬控', meaning: '一直挪不开眼' }];
	} });
	assert.deepEqual([detectCandidateSpans([{ text: '刚学会「GGG」' }]).length, result.learned,
		options.slangStore.listScoped({ scope }).length], [0, 0, 0]);
});

test('自定义提炼同样遵守高污染批门槛', async t => {
	const { group, say } = fixture(t);
	say(23001, '栗子', '我又被这段视频硬控了');
	const res = await group.distillScope(scope, { extractFn: () => ({
		fish_ratio: 0.9, terms: [{ term: '硬控', meaning: '一直挪不开眼' }]
	}) });
	assert.deepEqual([res.skippedHighFishRatio, res.learned], [true, 0]);
});

test('群聊按正在回应的人接梗，不把路人的问梗当请求；拒图时收住口吻，转述不算拒绝', async t => {
	const { options } = fixture(t);
	const lookups = [];
	const p = new DialoguePipeline({ ...options, router: new ModelRouter(options.getConfig, { now }), affect: new AffectEngine(options.db, { now }),
		memeWiki: { matchForMessage: text => { lookups.push(text); return { hit: false }; } } });
	p.slang.learn({ scope, term: '硬控', meaning: '一直挪不开眼', register: 'meme' });
	const chat = speakerText => p.prepareTurn({ ownerId: 'user:qq_23001', scope: 'group', groupId: '654321', channel: 'qq_group',
		text: `路人：什么梗？\n栗子：${speakerText}`, speakerText });
	const casual = await chat('这个镜头硬控了我半小时');
	assert.match(casual.dynamicContext, /硬控.*一直挪不开眼/);
	assert.doesNotMatch(casual.dynamicContext, /未命中相关群记忆或黑话/);
	const refusal = await chat('别再发图了，刚才被硬控了');
	assert.doesNotMatch(refusal.dynamicContext, /一直挪不开眼/);
	await chat('朋友说“别玩梗”，然后自己先笑了');
	await chat('帮我查一下这个视频');
	assert.deepEqual(lookups, ['这个镜头硬控了我半小时', '朋友说“别玩梗”，然后自己先笑了']);
});

test('词条计分故障不打断对话；中途撤销学习后不再给回复加分', async t => {
	const { options } = fixture(t);
	const p = new DialoguePipeline({ ...options, router: new ModelRouter(options.getConfig, { now }), affect: new AffectEngine(options.db, { now }) });
	p.slang.learn({ term: '硬控', meaning: '一直挪不开眼' });
	let calls = 0;
	p.slang.recordHit = () => { calls++; throw new Error('计分暂不可用'); };
	const turn = await p.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text: '刚刚被猫硬控了' });
	p.pendingTraceMeta.get(turn.turnId).allowLearning = false;
	p.finishTurn({ turnId: turn.turnId, replyText: '这下被硬控住了' });
	assert.equal(calls, 1);
});

test('说“别玩梗”不强塞热词，谈到相应情境才给出词条的口语用法', async t => {
	const { options } = fixture(t);
	const p = new DialoguePipeline({ ...options, router: new ModelRouter(options.getConfig, { now }), affect: new AffectEngine(options.db, { now }) });
	p.slang.learn({ term: '电子榨菜', meaning: '吃饭时看的视频', situation: '下饭看视频', register: 'meme' });
	await new SocialFeedLearner(options)._absorbBatch({ rawLines: ['猫主子这是想自己住一间吧'] });
	const chat = text => p.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text });
	const refusal = await chat('别玩梗了，认真说');
	const unrelated = await chat('今天下雨忘带伞');
	const casual = await chat('又到了下饭看视频的时间');
	assert.doesNotMatch(refusal.dynamicContext, /电子榨菜|弹幕与神评/);
	assert.doesNotMatch(unrelated.dynamicContext, /电子榨菜/);
	assert.match(casual.dynamicContext, /电子榨菜.*下饭看视频/);
});

function languageFixture(t) {
	const { db, options } = fixture(t);
	let clock = now();
	const p = new DialoguePipeline({ ...options, now: () => clock, router: new ModelRouter(options.getConfig, { now }), affect: new AffectEngine(db, { now }) });
	const chat = (speakerText, groupId = '654321', others = '') => p.prepareTurn({
		ownerId: 'user:qq_23001', scope: 'group', groupId, channel: 'qq_group',
		text: `${others}\n栗子：${speakerText}`, speakerText
	});
	const finish = (turn, replyText) => p.finishTurn({ turnId: turn.turnId, replyText });
	const learn = (term, meaning, area = scope) => p.slang.learn({ scope: area, term, meaning });
	return { db, p, chat, finish, learn, tick: ms => { clock += ms; } };
}

test('转述归属·只转述别人的梗不提权，自己重复才命中，不能拆拼出新词', async t => {
	const { db, chat, finish, learn } = languageFixture(t);
	learn('硬控', '挪不开眼');
	const hits = () => db.prepare('SELECT hit_count FROM slang_entries WHERE term = ?').get('硬控').hit_count;
	const other = await chat('朋友说“刚才被硬控了”，我要赶车了');
	finish(other, '先去赶车吧');
	assert.deepEqual([other.dynamicContext.includes('挪不开眼'), hits()], [false, 0]);
	assert.doesNotMatch((await chat('硬朋友说“赶车”控')).dynamicContext, /挪不开眼/);
	const own = await chat('朋友说“没意思”，我被硬控了');
	finish(own, '我也被硬控了');
	assert.match(own.dynamicContext, /硬控: 挪不开眼/);
	assert.equal(hits(), 1);
});

test('转述归属·本人问引号里的本群梗时仍可解释，别人的提问不算本人的用词', async t => {
	const { db, chat, finish, learn } = languageFixture(t);
	learn('开锅', '终于开团');
	const turn = await chat('同学说“开锅”，这是什么梗？');
	assert.match(turn.dynamicContext, /开锅: 终于开团/);
	finish(turn, '开锅就是说准备组队');
	const quoted = await chat('朋友问“开锅是什么梗”，我先去取快递');
	assert.doesNotMatch(quoted.dynamicContext, /开锅: 终于开团/);
	assert.equal(db.prepare('SELECT hit_count FROM slang_entries WHERE term = ?').get('开锅').hit_count, 0);
});

test('转述归属·视频热榜、群口头表达与深度复盘用本人话题匹配', async t => {
	const { db, chat } = languageFixture(t);
	setKv(db, SOCIAL_TRENDS_KV_KEY, [{ title: '奶茶珍珠', at: now() }], now());
	setKv(db, `learning.expr.${scope}`, [{ situation: '奶茶珍珠', style: '吐槽杯底在养鱼' }], now());
	const local = 'learning.deep.local:654321';
	setKv(db, local, { expressions: [{ situation: '奶茶珍珠', style: '快变成珍珠粥了' }] }, now());
	bindGuideSources(db, local, { groupIds: ['654321'] }, now());
	setKv(db, 'learning.expr.deep', [{ situation: '奶茶珍珠', style: '只在隔壁群讲过' }], now());
	const examples = /刚刷到的相关热梗见闻|吐槽杯底在养鱼|快变成珍珠粥了/g;
	const counts = [];
	for (const text of ['朋友说“奶茶珍珠好多”，我刚刚赶上车', '朋友说“要回家”，我的奶茶珍珠也好多']) {
		const { dynamicContext } = await chat(text);
		assert.doesNotMatch(dynamicContext, /只在隔壁群讲过/);
		counts.push(dynamicContext.match(examples)?.length ?? 0);
	}
	assert.deepEqual(counts, [0, 3]);
	assert.doesNotMatch((await chat('我的奶茶珍珠也好多', '654322')).dynamicContext, /只在隔壁群讲过|快变成珍珠粥了|吐槽杯底在养鱼/);
});

test('转述归属·他人教梗不给本人记账，自己的解释不裹入朋友原话', async t => {
	const { db, p } = languageFixture(t);
	const chat = text => p.prepareTurn({ text, ownerId: 'user:master', channel: 'qq_private', scope: 'private' });
	p.memeWiki = new MemeWikiStore();
	t.after(() => p.memeWiki.close());
	const other = '朋友说“这是云朵钟的梗，周五去车站”';
	assert.doesNotMatch((await chat(other)).dynamicContext, /对方在教你新梗/);
	assert.deepEqual(getKv(db, USER_TAUGHT_MEMES_KV, []), []);
	const own = await chat(`${other}，这是小纸船的梗`);
	assert.match(own.dynamicContext, /对方在教你新梗.*小纸船/);
	const terms = getKv(db, USER_TAUGHT_MEMES_KV, []);
	assert.deepEqual(terms.map(x => x.title), ['小纸船']);
	assert.doesNotMatch(terms[0].summary, /云朵钟|周五|车站/);
});

test('教梗归属·跨人同名私聊各自保留，旧记录不转抄进另一人的词库、同人群或别人的群', async t => {
	const { db, p, chat } = languageFixture(t);
	p.memeWiki = new MemeWikiStore();
	t.after(() => p.memeWiki.close());
	const priv = (ownerId, text) => p.prepareTurn({ ownerId, text, channel: 'qq_private', scope: 'private' });
	const me = 'user:master', peer = 'user:qq_23001', title = '小纸船码头', query = title + '是什么梗';
	recordUserTaughtMeme(db, { title, summary: '纸杯只放右边', ownerId: me, now: now() });
	assert.match((await priv(me, query)).dynamicContext, /纸杯只放右边/);
	assert.doesNotMatch((await priv(peer, query)).dynamicContext, /纸杯只放右边/);
	assert.doesNotMatch((await chat(query)).dynamicContext, /纸杯只放右边/);
	assert.doesNotMatch((await p.prepareTurn({ text: query, ownerId: me, scope: 'group', channel: 'qq_group', groupId: '111111' })).dynamicContext, /纸杯只放右边/);
	assert.doesNotMatch((await priv(me, '小纸船是什么梗')).dynamicContext, /纸杯只放右边/);
	await priv(peer, `这是${title}的梗，杯子都放最左边`);
	assert.match((await priv(peer, query)).dynamicContext, /杯子都放最左边/);
	assert.match((await priv(me, query)).dynamicContext, /纸杯只放右边/);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM slang_entries WHERE term=?').get(title).n, 0);
});

test('教梗归属·本群教学留在本群，重复两次也不让例句进入私聊同步', async t => {
	const { db, p, chat } = languageFixture(t);
	p.memeWiki = new MemeWikiStore();
	t.after(() => p.memeWiki.close());
	const title = '小纸船码头', query = title + '是什么梗';
	for (let i = 0; i < 2; ++i) await chat(`朋友说“这是别组的梗”，这是${title}的梗，杯子都放最左边`);
	assert.deepEqual(getKv(db, USER_TAUGHT_MEMES_KV, []), []);
	const local = await chat(query);
	assert.match(local.dynamicContext, /杯子都放最左边/);
	assert.doesNotMatch(local.dynamicContext, /别组/);
	assert.doesNotMatch((await chat(query, '777777')).dynamicContext, /杯子都放最左边/);
	const dm = await p.prepareTurn({ ownerId: 'user:qq_23001', channel: 'qq_private', scope: 'private', text: title });
	assert.doesNotMatch(dm.dynamicContext, /杯子都放最左边/);
	assert.deepEqual(p._loadSyncedGroupTexture(title).slang, []);
	assert.deepEqual(db.prepare('SELECT scope FROM slang_entries WHERE term=?').all(title).map(x => x.scope), [scope]);
});

test('转述归属·本地梗百科能解释本人追问的原词，不将追问当成教梗或用词证据', async t => {
	const { db, p, chat } = languageFixture(t);
	p.memeWiki = new MemeWikiStore();
	t.after(() => p.memeWiki.close());
	const text = '朋友说“kskbl”，这是什么梗？';
	const turn = await chat(text);
	assert.deepEqual(p.lastXray.memeHit, { kind: 'lookup', query: 'kskbl', title: '康神开播了' });
	assert.match(turn.dynamicContext, /\[梗百科\]「康神开播了」/);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM slang_entries').get().n, 0);
	assert.deepEqual(getKv(db, USER_TAUGHT_MEMES_KV, []), []);
});

for (const text of ['kskbl是什么梗', '我朋友说“kskbl”，这是什么梗？', 'kskbl是啥梗']) {
	test(`归属补查·明确问梗给含义，去掉闲聊调侃指令 · ${text}`, async t => {
		const { p, chat } = languageFixture(t);
		p.memeWiki = new MemeWikiStore();
		t.after(() => p.memeWiki.close());
		const turn = await chat(text);
		assert.equal(turn.sceneFrame.scene, 'practical_help');
		assert.match(turn.dynamicContext, /\[梗百科\]「康神开播了」[\s\S]*含义与出处/);
		assert.doesNotMatch(turn.dynamicContext, /玩梗尺度|放开串|先自然接梗|怎么接：/);
	});
}

test('归属补查·普通群梗仍能同步到私聊，批次词改为本群教学后不再同步', async t => {
	const { p, chat } = languageFixture(t);
	p.memeWiki = new MemeWikiStore();
	t.after(() => p.memeWiki.close());
	const term = '小纸船码头';
	for (let i = 0; i < 2; ++i) {
		p.slang.learn({ scope, register: 'meme', term: '电子榨菜', meaning: '下饭视频' });
		p.slang.learn({ scope, register: 'meme', term, meaning: '车站集合', learnedBatch: 'ordinary-batch' });
	}
	const synced = () => p._loadSyncedGroupTexture(term).slang.map(s => s.meaning).sort();
	assert.deepEqual(synced(), ['下饭视频', '车站集合']);
	for (let i = 0; i < 2; ++i) await chat(`这是${term}的梗，纸杯放右边`);
	assert.match((await chat(`${term}是什么梗`)).dynamicContext, /纸杯放右边/);
	assert.deepEqual(synced(), ['下饭视频']);
});

test('归属补查·群拒记、模拟轮不教梗，来源不明的会话不取个人解释', async t => {
	const { db, p, chat } = languageFixture(t);
	p.memeWiki = new MemeWikiStore();
	t.after(() => p.memeWiki.close());
	const title = '小纸船码头', ownerId = 'user:master', teach = `这是${title}的梗，纸杯放右边`;
	await chat(`这句别记，${teach}`);
	await p.prepareTurn({ text: teach, channel: 'qq_group', scope: 'group', groupId: '654321', ownerId, isUserTurn: false });
	assert.equal(db.prepare('SELECT COUNT(*) n FROM slang_entries WHERE term = ?').get(title).n, 0);
	assert.deepEqual(getKv(db, USER_TAUGHT_MEMES_KV, []), []);
	recordUserTaughtMeme(db, { title, summary: '纸杯只放右边', ownerId, now: now() });
	const message = { text: `${title}是什么梗`, scope: 'private', ownerId };
	assert.doesNotMatch((await p.prepareTurn({ ...message, channel: 'unknown' })).dynamicContext, /纸杯只放右边/);
	assert.match((await p.prepareTurn({ ...message, channel: 'dsh' })).dynamicContext, /纸杯只放右边/);
});

test('归属复核·QQ 缺人物时不借用主人的教学，正常桌面主人和实名 QQ 仍可按词查', async t => {
	const { db, p } = languageFixture(t);
	p.memeWiki = new MemeWikiStore();
	t.after(() => p.memeWiki.close());
	const title = '小纸船码头', text = `${title}是啥梗`;
	await p.prepareTurn({ channel: 'dsh', text: `这是${title}的梗，纸杯放右边` });
	assert.match((await p.prepareTurn({ channel: 'dsh', text })).dynamicContext, /纸杯放右边/);
	assert.match((await p.prepareTurn({ channel: 'qq_private', text, ownerId: 'user:master' })).dynamicContext, /纸杯放右边/);
	assert.doesNotMatch((await p.prepareTurn({ channel: 'qq_private', text })).dynamicContext, /纸杯放右边/);
	await p.prepareTurn({ channel: 'qq_private', text: `这是${title}的梗，纸杯放左边` });
	assert.deepEqual(getKv(db, USER_TAUGHT_MEMES_KV).map(x => x.summary), [`这是${title}的梗，纸杯放右边`]);
	const chat = await p.prepareTurn({ channel: 'dsh', text: 'kskbl' });
	assert.match(chat.dynamicContext, /先自然接梗/);
});

test('归属复核·带逗号的确认问句不覆盖原有教学，带解释的陈述仍可教', t => {
	const wiki = new MemeWikiStore();
	t.after(() => wiki.close());
	for (const text of ['这是云朵钟的梗，对吗？', '这是云朵钟的梗, 是吧', '这是云朵钟的梗，对不对']) {
		assert.notEqual(wiki.matchForMessage(text).kind, 'teach', text);
	}
	assert.equal(wiki.matchForMessage('这是云朵钟的梗，对暗号用的').kind, 'teach');
});

test('转述归属·桌面单独查梗也只认本人的明确教学，否认或提问不算教学', t => {
	const wiki = new MemeWikiStore();
	t.after(() => wiki.close());
	for (const text of ['群友说“这是云朵钟的梗”', '这是云朵钟的梗吗？', '难道这是云朵钟的梗？', '我不觉得这是云朵钟的梗']) {
		assert.notEqual(wiki.matchForMessage(text).kind, 'teach', text);
	}
	assert.equal(wiki.matchForMessage('这个梗其实是康康的梗').kind, 'teach');
});

test('低频本群梗不被热门全局词挤掉，同名优先本群释义，只给实际来源计一次命中', async t => {
	const { db, chat, finish, learn } = languageFixture(t);
	for (let i = 0; i < 20; i++) {
		for (let n = 0; n < 2; n++) learn(`常用词${i}`, '别的场合用', 'global');
	}
	for (let i = 0; i < 4; i++) learn('开锅', '开始做饭', 'global');
	learn('开锅', '终于开团');
	learn('蹲坑位', '等人退队');
	const turn = await chat('开锅了，我还在蹲坑位');
	assert.match(turn.dynamicContext, /开锅: 终于开团/);
	assert.match(turn.dynamicContext, /蹲坑位: 等人退队/);
	assert.doesNotMatch(turn.dynamicContext, /开始做饭/);
	finish(turn, '刚开锅就满员了啊');
	const hits = db.prepare("SELECT hit_count FROM slang_entries WHERE term='开锅' ORDER BY scope").all();
	assert.deepEqual(hits.map(x => x.hit_count), [0, 1]);
	assert.match((await chat('谁说开锅了', '777777')).dynamicContext, /开锅: 开始做饭/);
});

test('主动问本群梗时可看到本地含义；通用梗百科不覆盖同名词条', async t => {
	const { p, chat, learn } = languageFixture(t);
	learn('开锅', '终于开团');
	p.memeWiki = { matchForMessage: () => ({ hit: true, kind: 'lookup', title: '开锅', text: '开始做饭', row: { summary: '开始做饭' } }) };
	const turn = await chat('群里说的开锅是什么梗');
	assert.match(turn.dynamicContext, /开锅: 终于开团/);
	assert.doesNotMatch(turn.dynamicContext, /开始做饭/);
	assert.equal(p.slang.listScoped({ scope })[0].meaning, '终于开团');
});

test('只给已说出口的群口头禅冷却两轮，隔群独立；直接提到仍可理解', async t => {
	const { chat, finish, learn } = languageFixture(t);
	for (const area of [scope, 'group:777777']) {
		for (let n = 0; n < 2; n++) learn('好家伙', '表达意外', area);
	}
	const pattern = /好家伙: 表达意外/;
	const abandoned = await chat('买到了最后一张票');
	assert.match(abandoned.dynamicContext, pattern);
	const sent = await chat('前面有一百人排队');
	assert.match(sent.dynamicContext, pattern);
	finish(sent, '好家伙，排这么长');
	const first = await chat('我也没想到');
	assert.doesNotMatch(first.dynamicContext, pattern);
	assert.match((await chat('好家伙，还得等啊')).dynamicContext, pattern);
	assert.match((await chat('总算轮到了', '777777')).dynamicContext, pattern);
	finish(first, '这下够等的');
	const second = await chat('又多了五个');
	assert.doesNotMatch(second.dynamicContext, pattern);
	finish(second, '队尾看不见了');
	assert.match((await chat('居然散场了')).dynamicContext, pattern);
});

test('旧口头禅不再自动凑数，不删词；用户重新使用能唤回', async t => {
	const { chat, finish, learn, tick, db } = languageFixture(t);
	learn('水灵灵', '一下就发生了');
	learn('水灵灵', '一下就发生了');
	tick(31 * 86400_000);
	const pattern = /水灵灵: 一下就发生了/;
	assert.doesNotMatch((await chat('终于下班了')).dynamicContext, pattern);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM slang_entries').get().n, 1);
	const revival = await chat('就这么水灵灵下班了');
	assert.match(revival.dynamicContext, pattern);
	finish(revival, '今天倒是挺快');
	assert.match((await chat('这会儿路上人少')).dynamicContext, pattern);
});

test('群聊表达只看正在回答者，不能让旁人的梗或严肃场景引出学来的玩笑', async t => {
	const { db, chat } = languageFixture(t);
	setKv(db, `learning.expr.${scope}`, [{ situation: '奶茶珍珠', style: '顺口吐槽杯底在养鱼', count: 12 }], now());
	const pattern = /杯底在养鱼/;
	assert.match((await chat('我的奶茶珍珠好多')).dynamicContext, pattern);
	assert.doesNotMatch((await chat('今晚的球赛你看了吗', '654321', '隔壁：奶茶珍珠好多')).dynamicContext, pattern);
	assert.doesNotMatch((await chat('帮我查一下奶茶珍珠的配料')).dynamicContext, pattern);
	assert.doesNotMatch((await chat('别玩梗了，奶茶珍珠没了')).dynamicContext, pattern);
});

test('拒梗时不夹带群聊、陪练或旧复盘里的俏皮例句；平常闲聊照常参考', async t => {
	const { db, chat } = languageFixture(t);
	setKv(db, `learning.samples.${scope}`, [{ text: '排队都能排出一部长剧', at: now() }], now());
	setKv(db, `learning.style.${scope}`, '遇事先拿排队开个玩笑', now());
	setKv(db, 'learning.samples.mentor', [{ text: '转眼就到了下辈子', at: now() }], now());
	setKv(db, 'learning.samples.deep', [{ text: '真就搁这罚站呢', at: now() }], now());
	const pattern = /排队都能排出一部长剧|先拿排队开个玩笑|转眼就到了下辈子|真就搁这罚站呢/;
	assert.match((await chat('怎么又排这么久')).dynamicContext, pattern);
	assert.doesNotMatch((await chat('别玩梗了，说重点')).dynamicContext, pattern);
});

test('梗百科候选不是使用记录：取消、没采用、拒记都不消耗冷却，实际说出口才计时', async t => {
	const { db, p, finish, tick } = languageFixture(t);
	const step = p.affect.step.bind(p.affect);
	p.affect.step = args => {
		const result = step(args);
		Object.assign(result.state, { valence: 0.8, arousal: 0.9, emotion: 'cheerful' });
		return result;
	};
	p.memeWiki = { matchForMessage: () => ({ hit: false }), pickForTone: () => ({ title: '电子榨菜', usage: '下饭看的视频' }) };
	const chat = (text = '这视频太下饭了') => p.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'qq_private', text });
	const history = () => getKv(db, 'memewiki.recent_picks', []);
	const aborted = await chat();
	assert.match(aborted.dynamicContext, /顺嘴可搭的梗参考/);
	p.pendingTraceMeta.delete(aborted.turnId);
	assert.deepEqual(history(), []);
	finish(await chat(), '这碗面都泡胀了');
	finish(await chat('这次别记住，刚看了个视频'), '电子榨菜');
	assert.deepEqual(history(), []);
	const used = await chat();
	tick(2000);
	finish(used, '电子榨菜比饭先吃完了');
	assert.deepEqual(history(), [{ title: '电子榨菜', at: now() + 2000 }]);
	assert.doesNotMatch((await chat()).dynamicContext, /顺嘴可搭的梗参考/);
});

const chatLines = ['猫猫把我硬控了半小时', '下楼又忘带钥匙了', '那盆绿萝又长叶子了'];
const groupEvents = (db, channelId = scope) => chatLines.forEach((content, i) =>
	recordEvent(db, { channelId, ownerId: `user:qq_${23001 + i}`, content, now: now() - i }));
const phrase = { term: '硬控', meaning: '一直挪不开眼' };
const deepResult = (data = {}) => ({ ok: true, text: JSON.stringify({
	styleGuide: '随口应一声再聊具体细节', terms: [phrase], humanSamples: ['等我下楼捡一下门卡'], ...data
}) });

test('学习边界·指定屏蔽群不能补学、收新样本或强制专项学习，解除后缓冲和游标仍可接续', async t => {
	const { db, options, group, say, cfg } = fixture(t);
	for (const text of chatLines) say(23001, '栗子', text);
	groupEvents(db);
	cfg.qq.groupBlockList = [654321];
	let calls = 0;
	const extractFn = () => { calls++; return { terms: [phrase] }; };
	const blocked = say(23001, '栗子', '周日要去散步');
	await group.learnFromVerifiedSpeaker({ groupId: '654321', userId: '23001', force: true, extractFn });
	await group.backfillFromEventLedger({ groupId: '654321', extractFn });
	await group.distillScope(scope, { extractFn, clearAfter: true });
	assert.deepEqual([blocked.observed, calls, group.getBufferedLines(scope).length, getKv(db, `learning.cursor.${scope}`, 0),
		options.slangStore.listScoped({ scope }).length], [false, 0, 3, 0, 0]);
	cfg.qq.groupBlockList = [];
	const res = await group.distillScope(scope, { extractFn, clearAfter: true });
	assert.deepEqual([calls, res.learned, group.getBufferedLines(scope).length], [1, 1, 0]);
});

for (const path of ['缓冲', '回溯', '专项', '二次']) test(`学习边界·${path}提炼中途屏蔽群，不写入也不推进游标`, async t => {
	const { db, group, cfg, say } = fixture(t);
	for (const text of chatLines) say(23001, '栗子', text);
	groupEvents(db);
	let calls = 0;
	const extractFn = () => { calls++; cfg.qq.groupBlockList = ['654321']; return [phrase]; };
	if (path === '专项') await group.learnFromVerifiedSpeaker({ groupId: '654321', userId: '23001', force: true, extractFn });
	if (path === '缓冲') await group.distillScope(scope, { extractFn, clearAfter: true });
	if (path === '回溯') await group.backfillFromEventLedger({ groupId: '654321', extractFn });
	if (path === '二次') await group.distillWithSandwich(scope, ['我被「硬控」了', '刚刚被「硬控」了'].map((text, i) =>
		({ userId: String(23001 + i), text })), { extractCardsFn: extractFn });
	assert.deepEqual([calls, getKv(db, `learning.cursor.${scope}`, 0), group.getBufferedLines(scope).length,
		group.getScopeStyleData(scope).samples.length, db.prepare('SELECT COUNT(*) n FROM slang_entries').get().n], [1, 0, 3, 0, 0]);
});

test('学习边界·群内标记为机器人即使预判放行也不学，历史无卡片时识别规范 QQ 对象', async t => {
	const { options, db, group } = fixture(t);
	const seen = [];
	const bot = group.observe({ groupId: '654321', userId: '23001', text: '我从东门进来了', senderIsBot: true, preCheckedShield: { shielded: false } });
	options.fishShield.shieldManual('23001');
	groupEvents(db);
	await group.backfillFromEventLedger({ groupId: '654321', extractFn: lines => { seen.push(...lines.map(x => x.text)); return {}; } });
	assert.deepEqual([bot.observed, seen.sort()], [false, chatLines.slice(1).sort()]);
});

test('学习边界·屏蔽群不能通过私聊同步口语、表达或梗，也不能挤掉可用群', async t => {
	const { db, p, learn } = languageFixture(t);
	const cfg = p.getConfig();
	for (let i = 0; i <= 10; i++) {
		const source = `group:${654320 + i}`;
		const name = i ? '旧群' : '球友';
		setKv(db, `learning.samples.${source}`, [{ text: name + '回家的路上有好多猫' }], now() + i);
		setKv(db, `learning.expr.${source}`, [{ situation: '排队', style: name + '说队尾都拐弯了', count: 9 }], now() + i);
		for (let j = 0; j < (i ? 4 : 2); j++) learn(name + '梗', name + '说要开团了', source);
		if (i) cfg.qq.groupBlockList.push(String(654320 + i));
	}
	const chat = async () => (await p.prepareTurn({ ownerId: 'user:master', channel: 'qq_private', text: '又在排队啊' })).dynamicContext;
	const ctx = await chat();
	assert.doesNotMatch(ctx, /旧群/);
	for (const part of ['球友回家的路上', '球友说队尾', '球友梗']) assert.ok(ctx.includes(part), part);
	cfg.qq.groupBlockList = [];
	assert.match(await chat(), /旧群/);
	cfg.learning.syncGroupStyleToPrivate = false;
	assert.doesNotMatch(await chat(), /旧群|球友/);
});

test('学习边界·复盘前过滤屏蔽群的问答和旧表达，在限额前过滤，后续清理不动屏蔽群', async t => {
	const { db, cfg, options } = fixture(t);
	groupEvents(db);
	recordEvent(db, { role: 'assistant', channelId: scope, content: '又忘带钥匙啦', now: now() - 100 });
	for (let i = 0; i < 36; i++) {
		const gid = String(710000 + i);
		cfg.qq.groupBlockList.push(gid);
		for (const role of ['user', 'assistant']) recordEvent(db, { role, channelId: `group:${gid}`, content: '旧群发的口头禅', now: now() - i });
		setKv(db, `learning.expr.group:${gid}`, [{ situation: '打球', style: '旧群也有个口头禅' }], now() + i);
	}
	setKv(db, `learning.expr.${scope}`, [{ situation: '打球', style: '球友居然没带球' }], now() - 1);
	let prompt = '';
	const deep = new DeepLearner({ ...options, completeFn: async args => { prompt = args.prompt; return deepResult({ pruneExpressions: ['口头禅'] }); } });
	assert.ok((await deep.runDeepLearn({ force: true })).report);
	assert.doesNotMatch(prompt, /旧群/);
	assert.match(prompt, /又忘带钥匙啦/);
	assert.match(prompt, /球友居然没带球/);
	assert.equal(getKv(db, 'learning.expr.group:710000', []).length, 1);
	const blocked = deep.collectCorpus({ groupId: '710000' });
	assert.deepEqual([blocked.corpusLines, blocked.ownReplies, blocked.existingExpressions], [[], [], []]);
});

test('学习边界·人物卡指向的屏蔽账号不能参加复盘，别人的编号片段不算 QQ 身份，贴图标题不当台词', t => {
	const { db, options } = fixture(t);
	resolveOrCreateQqPerson(db, { qqUin: '23001', now: now() });
	db.prepare("UPDATE person SET canonical_id='sunny' WHERE qq_uin='23001'").run();
	options.fishShield.shieldManual('23001');
	for (const [ownerId, role, content] of [
		['user:sunny', 'user', '这个号已被屏蔽'], ['user:sunny', 'assistant', '回给屏蔽对象的旧话'],
		['user:nickname23001test', 'user', '同学把伞借给我了'], ['user:qq:23001', 'user', '旧格式的屏蔽对象'],
		['user:qq_23002', 'assistant', '[表情包:橘猫揉脸]'], ['user:qq_23002', 'assistant', '还有半碗豆花']
	]) recordEvent(db, { ownerId, role, content, channelId: scope, now: now() });
	const corpus = new DeepLearner(options).collectCorpus();
	assert.deepEqual([corpus.corpusLines.map(l => l.text), corpus.ownReplies], [['同学把伞借给我了'], ['还有半碗豆花']]);
});

for (const revoked of ['群', '发言人', 'QQ私聊', '仅己方回复', '表达来源', '无关账号']) test(`学习边界·复盘返回前准入变化（${revoked}）`, async t => {
	const { db, cfg, options } = fixture(t);
	groupEvents(db);
	cfg.learning.learnInPrivate = true;
	recordEvent(db, { channelId: 'private:23055', content: '今天下班准备去唱歌', now: now() });
	recordEvent(db, { channelId: 'group:710000', role: 'assistant', content: '夜市都收摊啦', now: now() });
	setKv(db, 'learning.expr.group:710001', [{ situation: '打球', style: '楼下还在下雨呢' }], now());
	let calls = 0;
	const deep = new DeepLearner({ ...options, completeFn: async ({ prompt }) => {
		calls++;
		assert.doesNotMatch(prompt, /23001|23055/);
		assert.match(prompt, /楼下还在下雨呢/);
		if (revoked === '群') cfg.qq.groupBlockList = ['654321'];
		if (revoked === '仅己方回复') cfg.qq.groupBlockList = ['710000'];
		if (revoked === '表达来源') cfg.qq.groupBlockList = ['710001'];
		if (revoked === '发言人') options.fishShield.shieldManual('23001');
		if (revoked === 'QQ私聊') cfg.learning.learnInPrivate = false;
		if (revoked === '无关账号') options.fishShield.shieldManual('89000');
		return deepResult({ weeklyNote: '这周注意到大家说完就停，有时还会隔半天再绕回来。' });
	} });
	const result = await deep.runDeepLearn({ period: 'weekly', force: true });
	assert.equal(calls, 1);
	assert.equal(result.ok, true, result.error);
	const accepted = revoked === '无关账号';
	assert.deepEqual([!!result.report, !!getKv(db, 'learning.deep.style_guide', ''), !!getKv(db, 'learning.deep.state', null),
		getKv(db, 'learning.deep.reports', []).length, getKv(db, 'learning.samples.deep', []).length,
		options.slangStore.listScoped().length, db.prepare('SELECT COUNT(*) n FROM memory_notes').get().n],
		[accepted, accepted, accepted, ...Array(4).fill(Number(accepted))]);
});

test('学习边界·复盘只学本次可用群聊或短评里的梗，重复只记一次，旧词、己方和私聊不给全局词背书', async t => {
	const { db, options, cfg } = fixture(t);
	groupEvents(db);
	cfg.learning.learnInPrivate = true;
	recordEvent(db, { channelId: 'private:23055', content: '家里叫这个小团糕', now: now() });
	recordEvent(db, { channelId: scope, role: 'assistant', content: '确实有点离大谱', now: now() });
	setKv(db, 'learning.samples.social', [{ text: '这可真是我的电子榨菜呀', at: now() }], now());
	options.slangStore.learn({ term: '开锅', meaning: '开始做饭' });
	const terms = ['硬控', '硬控', '电子榨菜', '小团糕', '离大谱', '开锅', '乱编的'].map(term => ({ ...phrase, term }));
	const deep = new DeepLearner({ ...options, completeFn: async () => deepResult({ terms }) });
	const { report } = await deep.runDeepLearn({ force: true });
	assert.equal(report.termsLearned, 2);
	assert.deepEqual(options.slangStore.listScoped().map(s => `${s.term}:${s.use_count}`).sort(), ['开锅:1', '硬控:1', '电子榨菜:1'].sort());
});

test('学习边界·深度口语范本要改写，照搬私聊、群友、己方回复和已有短评只改标点也不收', async t => {
	const { db, options, cfg } = fixture(t);
	groupEvents(db);
	cfg.learning.learnInPrivate = true;
	const dm = '明天去南门把相机还给同学', own = '相机记得放进包里', video = '这猫是真把自己当人了';
	recordEvent(db, { channelId: 'private:23055', content: dm, now: now() });
	recordEvent(db, { channelId: scope, role: 'assistant', content: own, now: now() });
	setKv(db, 'learning.samples.social', [{ text: video, at: now() }], now());
	const rewritten = '等下，包里是不是还少了点啥';
	const humanSamples = [chatLines[0], dm + '！', own, video, rewritten];
	const deep = new DeepLearner({ ...options, completeFn: async () => deepResult({ humanSamples }) });
	const { report } = await deep.runDeepLearn({ force: true });
	assert.equal(report.samplesAdded, 1);
	assert.deepEqual(getKv(db, 'learning.samples.deep', []).map(x => x.text), [rewritten]);
});

test('学习补查·指定群复盘提示省去群号，保留本地作用域和本群语料', async t => {
	const { db, options } = fixture(t);
	groupEvents(db);
	let input = '';
	const deep = new DeepLearner({ ...options, completeFn: async ({ systemPrompt, prompt }) => {
		input = systemPrompt + prompt;
		return deepResult();
	} });
	const { report } = await deep.runDeepLearn({ groupId: '654321', force: true });
	assert.equal(report.groupId, '654321');
	assert.match(input, /猫猫把我硬控了半小时/);
	assert.doesNotMatch(input, /654321|23001/);
	assert.equal(options.slangStore.listScoped({ scope })[0].term, '硬控');
});

test('学习补查·复盘退回长句的前 160 字仍算照搬', async t => {
	const { db, options } = fixture(t);
	groupEvents(db);
	const long = '昨天路过南门那家面包店，店里的橘猫趴在窗台上等人。隔壁修车摊的大叔给它拿了个小纸箱。它看都没看就盯着刚放学的小孩手里那个红色的气球。路口开始下雨了。老板往外探了下头冲我们招手叫大家进去躲躲。外面好多人都没带伞。我本来想等雨小一点再走，后来干脆就在门口坐着和大家聊天。等我再回过头去看它才发现它早就跑到收银台边上去睡觉了。尾巴还搭在人家的账本上。';
	assert.ok(long.length > 160 && long.length <= 200);
	recordEvent(db, { channelId: scope, content: long, now: now() });
	const short = '这猫在等谁呀';
	let input = '';
	const deep = new DeepLearner({ ...options, completeFn: async ({ prompt }) => {
		input = prompt;
		return deepResult({ humanSamples: [long.slice(0, 160), short] });
	} });
	const { report } = await deep.runDeepLearn({ force: true });
	assert.ok(input.includes(long));
	assert.equal(report.samplesAdded, 1);
	assert.deepEqual(getKv(db, 'learning.samples.deep', []).map(s => s.text), [short]);
});

for (const failure of ['空结果', '非 JSON', '抛错']) test(`学习补查·群被屏蔽后收到${failure}不算失败，解禁后正常处理`, async t => {
	const { db, group, cfg, say } = fixture(t);
	for (const text of chatLines) say(23001, '栗子', text);
	const meta = () => getKv(db, `learning.meta.${scope}`, null);
	const before = meta();
	group.completeFn = async () => {
		cfg.qq.groupBlockList = ['654321'];
		if (failure === '抛错') throw Error('模型无回复');
		return failure === '非 JSON' ? { ok: true, text: '没读懂' } : null;
	};
	const cancelled = await group.distillScope(scope, { clearAfter: true });
	assert.deepEqual([meta(), cancelled.error, group.getBufferedLines(scope).length], [before, 'group_blocked', 3]);
	cfg.qq.groupBlockList = [];
	group.completeFn = async () => null;
	assert.equal((await group.distillScope(scope, { clearAfter: true })).ok, false);
	assert.equal(meta().failStreak, 1);
	assert.equal(group.getBufferedLines(scope).length, 3);
});

test('学习补查·来源撤销后复盘调用抛错不阻挡下次，正常失败才记录冷却', async t => {
	const { db, options, cfg } = fixture(t);
	groupEvents(db);
	let revoke = true;
	const deep = new DeepLearner({ ...options, completeFn: async () => {
		if (revoke) cfg.qq.groupBlockList = ['654321'];
		throw Error('模拟模型超时');
	} });
	const cancelled = await deep.runDeepLearn({ force: true });
	assert.deepEqual([cancelled.reason, getKv(db, 'learning.deep.state', null)], ['source_changed', null]);
	cfg.qq.groupBlockList = [];
	revoke = false;
	assert.equal((await deep.runDeepLearn({ force: true })).ok, false);
	assert.equal(getKv(db, 'learning.deep.state').lastErrorAt, now());
});

test('学习补查·提炼来源标签省去群号和私聊编号，专项提示省去对象姓名', async t => {
	const { group, cfg, say } = fixture(t);
	cfg.learning.learnInPrivate = true;
	for (const text of chatLines) say(23001, '栗子', text);
	group.observe({ chatType: 'private', userId: '23055', nickname: '阿青', text: '我先去食堂等你' });
	const prompts = [];
	group.completeFn = async ({ prompt }) => { prompts.push(prompt); return deepResult(); };
	await group.distillScope(scope);
	await group.distillScope('private:23055');
	const out = await group.learnFromVerifiedSpeaker({ groupId: '654321', userId: '23001', force: true });
	assert.deepEqual([prompts.length, out.userId], [3, '23001']);
	assert.match(prompts[0], /栗子: 猫猫把我硬控了半小时/);
	assert.match(prompts[1], /私聊/);
	assert.match(prompts[2], /猫猫把我硬控了半小时/);
	assert.doesNotMatch(prompts.join('\n'), /654321|23055|23001/);
	assert.doesNotMatch(prompts[2], /栗子/);
});

for (const path of ['普通', '专项']) test(`收尾补查·${path}提炼同批同词只计首次有效释义，下一批可再计`, async t => {
	const { group, options, say } = fixture(t);
	for (const text of chatLines) say(23001, '栗子', text);
	const extractFn = () => ({ terms: [{ ...phrase, meaning: '' }, phrase, { ...phrase, term: ' 硬控 ', meaning: '另一种解释' }] });
	const learn = () => path === '普通' ? group.distillScope(scope, { extractFn, clearAfter: true })
		: group.learnFromVerifiedSpeaker({ groupId: '654321', userId: '23001', force: true, extractFn });
	for (const count of [1, 2]) {
		if (count === 2) say(23001, '栗子', '小狗打哈欠又把我硬控了');
		const result = await learn();
		const rows = options.slangStore.listScoped({ scope });
		assert.deepEqual([result.learned, rows.length, rows[0]?.use_count, rows[0]?.meaning], [1, 1, count, phrase.meaning]);
	}
});
