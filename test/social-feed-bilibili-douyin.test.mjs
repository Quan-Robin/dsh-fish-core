import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { openDatabase, getKv } from '../lib/memory/db.js';
import { DEFAULT_CONFIG, deepMerge } from '../lib/host/config.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { SlangStore } from '../lib/dialogue/life-loop.js';
import { DeepLearner } from '../lib/dialogue/deep-learner.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { createRoutesHandler } from '../lib/routes.js';
import {
	decodeDanmakuBody,
	filterCleanSocialLines,
	parseBilibiliDanmakuXml,
	readVisibleSocialTabViaCdp,
	SOCIAL_SAMPLES_KV_KEY,
	SOCIAL_TRENDS_KV_KEY,
	SocialFeedLearner
} from '../lib/dialogue/social-feed.js';

function createMockReq(method, url, bodyObj = null) {
	const chunks = bodyObj ? [Buffer.from(JSON.stringify(bodyObj), 'utf8')] : [];
	return {
		method,
		url,
		on(ev, cb) {
			if (ev === 'data') {
				for (const c of chunks) cb(c);
			} else if (ev === 'end') {
				cb();
			}
			return this;
		}
	};
}

function createMockRes() {
	return {
		statusCode: 200,
		headers: {},
		body: '',
		writeHead(code, headers) {
			this.statusCode = code;
			this.headers = headers || {};
		},
		end(chunk) {
			this.body = String(chunk || '');
		},
		json() {
			return JSON.parse(this.body || '{}');
		}
	};
}

test('decodeDanmakuBody 与 parseBilibiliDanmakuXml 正确解压 XML 弹幕，filterCleanSocialLines 严格去广告和八股', () => {
	const xml = `<?xml version="1.0" encoding="UTF-8"?><i>
		<d p="1,1,25">一键三连求关注</d>
		<d p="2,1,25">这操作给我看沉默了哈哈哈哈 &amp; 真离谱</d>
		<d p="3,1,25">前排打卡第一</d>
		<d p="4,1,25">刚才弹幕那个哥们说得太对了，看着简单自己上手直接废一半</d>
	</i>`;
	const deflated = zlib.deflateRawSync(Buffer.from(xml, 'utf8'));
	const gzipped = zlib.gzipSync(Buffer.from(xml, 'utf8'));

	assert.equal(decodeDanmakuBody(deflated).includes('这操作给我看沉默了'), true);
	assert.equal(decodeDanmakuBody(gzipped).includes('废一半'), true);
	const lines = parseBilibiliDanmakuXml(decodeDanmakuBody(deflated));
	assert.equal(lines.length, 4);

	const clean = filterCleanSocialLines([
		...lines,
		'https://spam.example.com',
		'我认了算你赢记账本里',
		'哈哈哈哈哈哈哈哈哈哈',
		'短',
		'其实很多看起来离谱的设计都是被甲方临时改需求逼出来的，最后背锅的还是做视频的兄弟'
	]);
	assert.equal(clean.some((s) => s.includes('一键三连')), false);
	assert.equal(clean.some((s) => s.includes('打卡')), false);
	assert.equal(clean.some((s) => s.includes('我认了')), false);
	assert.equal(clean.some((s) => s.includes('spam.example.com')), false);
	assert.equal(clean.some((s) => s.includes('看沉默了')), true);
	assert.equal(clean.some((s) => s.includes('甲方临时改需求')), true);
});

test('SocialFeedLearner 一键刷 B站+抖音、v41f 提炼黑话、反哺 v4p 深度学习并按主题匹配跨频道注入', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const nowTs = new Date('2026-12-06T22:20:00+08:00').getTime();
	let cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg, { now: () => nowTs });
	const affect = new AffectEngine(db, { now: () => nowTs });
	const slangStore = new SlangStore(db, { now: () => nowTs });
	const pipeline = new DialoguePipeline({ db, affect, router, getConfig: () => cfg, now: () => nowTs });

	const xmlBody = `<?xml version="1.0"?><i>
		<d p="1,1">不是哥们这猫怎么自己把门锁上了</d>
		<d p="2,1">我家逆子半夜三点也这样满屋子跑酷，看着像被隐身刺客追杀</d>
		<d p="3,1">猫猫：这一脚直接给你干到沙发底下去</d>
	</i>`;
	const compressedXml = zlib.deflateRawSync(Buffer.from(xmlBody, 'utf8'));

	const mockFetch = async (url) => {
		const u = String(url);
		if (u.includes('api.bilibili.com/x/web-interface/popular')) {
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify({
					code: 0,
					data: {
						list: [
							{ aid: 1001, bvid: 'BV1cat123', cid: 9001, title: '半夜猫猫把主人锁门外了', tname: '动物圈' }
						]
					}
				})
			};
		}
		if (u.includes('s.search.bilibili.com/main/hotword')) {
			return { ok: true, status: 200, text: async () => JSON.stringify({ list: [{ show_name: '冬天热奶茶续命' }] }) };
		}
		if (u.includes('comment.bilibili.com/9001.xml')) {
			return { ok: true, status: 200, arrayBuffer: async () => compressedXml };
		}
		if (u.includes('api.bilibili.com/x/v2/reply')) {
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify({
					code: 0,
					data: {
						replies: [
							{ content: { message: '猫猫当时肯定在门里翘着二郎腿看笑话呢' } },
							{ content: { message: '一键三连求关注啦' } }
						]
					}
				})
			};
		}
		if (u.includes('iesdouyin.com')) {
			return {
				ok: true,
				status: 200,
				text: async () => JSON.stringify({
					word_list: [
						{ word: '冬天点外卖汤撒一路有多崩溃', label_name: '热' }
					]
				})
			};
		}
		return { ok: false, status: 404, text: async () => '{}' };
	};

	const mockComplete = async ({ taskType }) => {
		if (taskType === 'digest') {
			return {
				ok: true,
				text: JSON.stringify({
					pickedSamples: [
						'不是哥们这猫怎么自己把门锁上了',
						'我家逆子半夜三点也这样满屋子跑酷，看着像被隐身刺客追杀'
					],
					terms: [{ term: '隐身刺客', meaning: '调侃猫猫半夜对着空气疯狂跑酷', confidence: 0.8 }],
					tidbits: [{ title: '半夜猫猫把主人锁门外了', tidbit: '猫主子反手锁门看笑话' }]
				})
			};
		}
		return {
			ok: true,
			model: 'deepseek-v4-pro',
			text: JSON.stringify({
				styleGuide: '说话带点活人网感，短句接梗配合中长具体细节吐槽',
				humanSamples: ['我家那只逆子也是半夜三点满屋子拆家'],
				refinedExpressions: [],
				pruneExpressions: [],
				terms: [],
				selfCritique: { roboticHabits: [], correctionAdvice: '' }
			})
		};
	};

	const socialFeed = new SocialFeedLearner({
		db,
		slangStore,
		completeFn: mockComplete,
		router,
		getConfig: () => cfg,
		now: () => nowTs,
		fetchImpl: mockFetch
	});

	const surfRes = await socialFeed.surf({ source: 'all' });
	assert.equal(surfRes.ok, true);
	assert.ok(surfRes.run.addedSamples >= 3);
	assert.ok(surfRes.run.addedTrends >= 2);
	assert.equal(surfRes.run.termsLearned, 1);

	const savedSamples = getKv(db, SOCIAL_SAMPLES_KV_KEY, []);
	const savedTrends = getKv(db, SOCIAL_TRENDS_KV_KEY, []);
	assert.ok(savedSamples.some((s) => s.text.includes('隐身刺客')));
	assert.equal(savedSamples.some((s) => s.text.includes('一键三连')), false);
	assert.ok(savedTrends.some((t) => t.title.includes('猫猫')));

	// Verify DeepLearner collects social samples into v4p corpus even when group ledger has few lines
	const deepLearner = new DeepLearner({
		db,
		slangStore,
		fishShield: new FishShield({ db, getConfig: () => cfg, now: () => nowTs }),
		pipeline,
		completeFn: mockComplete,
		router,
		getConfig: () => cfg,
		now: () => nowTs
	});
	const corpus = deepLearner.collectCorpus({ period: 'daily', nowTs });
	assert.ok(corpus.corpusLines.some((c) => c.groupId === 'social:bilibili'));

	// Verify Pipeline injects social samples into BOTH qq_group (v41f) & qq_private (v4p),
	// and injects socialTrends ONLY when message matches trend keywords!
	const grpUnrelated = await pipeline.prepareTurn({
		ownerId: 'user:qq:550001',
		scope: 'group',
		groupId: '950001',
		channel: 'qq_group',
		text: '晚饭吃面条还是米饭'
	});
	assert.equal(grpUnrelated.route.model, 'deepseek-flash');
	assert.ok(grpUnrelated.dynamicContext.includes('[B站/抖音活人弹幕与神评语感参考'));
	assert.equal(grpUnrelated.dynamicContext.includes('[刚刷到的相关热梗见闻'), false);

	const privMatched = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'qq_private',
		text: '我家猫猫半夜也差点头脑发昏把门反锁'
	});
	assert.equal(privMatched.route.model, 'deepseek-v4-pro');
	assert.ok(privMatched.dynamicContext.includes('[B站/抖音活人弹幕与神评语感参考'));
	assert.ok(privMatched.dynamicContext.includes('[刚刷到的相关热梗见闻'));
	assert.ok(privMatched.dynamicContext.includes('猫猫'));

	db.close();
});

test('readVisibleSocialTabViaCdp 遵守回环地址与验证码立刻暂停，手动投喂与路由读写正常', async () => {
	// 1. Rejects non-loopback host
	const nonLoop = await readVisibleSocialTabViaCdp({ host: '10.0.0.5', port: 9222 });
	assert.equal(nonLoop.ok, false);
	assert.match(nonLoop.error, /回环/);

	// 2. Pauses immediately on CAPTCHA / slider without bypassing
	const makeMockWs = (domVal) => {
		const listeners = {};
		return {
			readyState: 1,
			addEventListener(ev, fn) {
				listeners[ev] = listeners[ev] || [];
				listeners[ev].push(fn);
			},
			send(raw) {
				const req = JSON.parse(raw);
				setTimeout(() => {
					for (const fn of (listeners.message || [])) {
						fn({ data: JSON.stringify({ id: req.id, result: { result: { value: domVal } } }) });
					}
				}, 2);
			},
			close() {}
		};
	};
	const cdpFetch = async () => ({
		ok: true,
		status: 200,
		json: async () => [{ id: 't1', type: 'page', title: 'B站视频', url: 'https://www.bilibili.com/video/BV1xx411c7mD', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/t1' }]
	});
	const blocked = await readVisibleSocialTabViaCdp({
		host: '127.0.0.1',
		port: 9222,
		fetchImpl: cdpFetch,
		wsFactory: () => makeMockWs({ href: 'https://www.bilibili.com/', title: '验证', bodyText: '请拖动滑块完成安全验证', comments: [] })
	});
	assert.equal(blocked.ok, false);
	assert.equal(blocked.status, 'human_intervention_required');

	// 3. Reads clean visible comments cleanly
	const okTab = await readVisibleSocialTabViaCdp({
		host: '127.0.0.1',
		port: 9222,
		fetchImpl: cdpFetch,
		wsFactory: () => makeMockWs({
			href: 'https://www.bilibili.com/video/BV1xx411c7mD',
			title: '离谱厨房翻车合集',
			bodyText: '',
			comments: ['看着火苗窜起来我血压都高了', '这锅底估计能当防弹盾牌使了哈哈']
		})
	});
	assert.equal(okTab.ok, true);
	assert.equal(okTab.platform, 'bilibili');
	assert.equal(okTab.rawLines.length, 2);

	// 4. Manual ingest & HTTP routes /learning/social/*
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	const socialFeed = new SocialFeedLearner({ db, getConfig: () => cfg });
	const routes = createRoutesHandler({
		db,
		gate: {},
		getConfig: () => cfg,
		saveConfig: (patch) => { cfg = deepMerge(cfg, patch); return cfg; },
		pipeline: null,
		usage: { getSummary: () => ({}) },
		embedder: {},
		worker: {},
		channel: {},
		antiBan: {},
		outbox: {},
		qqGateway: null,
		socialFeed
	});

	const rIngest = createMockRes();
	await routes(createMockReq('POST', '/learning/social/ingest', {
		platform: 'douyin',
		title: '冬天起床',
		text: '一到冬天被窝就像长了磁铁一样根本掀不开\n求关注转发抽奖\n早上睁眼看到零下一度直接灵魂休眠'
	}), rIngest, '/learning/social/ingest');
	assert.equal(rIngest.statusCode, 200);
	assert.equal(rIngest.json().addedSamples, 2);

	const rCfg = createMockRes();
	await routes(createMockReq('POST', '/learning/social/config', {
		autoRefreshHours: 12,
		biliCategories: '搞笑, 游戏'
	}), rCfg, '/learning/social/config');
	assert.equal(rCfg.statusCode, 200);
	assert.equal(rCfg.json().config.autoRefreshHours, 12);
	assert.deepEqual(rCfg.json().config.biliCategories, ['搞笑', '游戏']);

	const rDel = createMockRes();
	await routes(createMockReq('POST', '/learning/social/samples/delete', { clearAll: true }), rDel, '/learning/social/samples/delete');
	assert.equal(rDel.statusCode, 200);
	assert.equal(rDel.json().sampleCount, 0);

	db.close();
});
