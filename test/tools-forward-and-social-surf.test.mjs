import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import { openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { mountCompanionAgent } from '../lib/host/adapter.js';
import { createRoutesHandler } from '../lib/routes.js';
import { formatForwardNodes, normalizeMessageEvent, segmentsToText } from '../lib/channels/onebot.js';
import { OneBotForwardWsChannel } from '../lib/channels/onebot-forward-ws.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import {
	browseSocialTabViaCdp,
	searchBilibiliVideos,
	SOCIAL_SAMPLES_KV_KEY,
	SocialFeedLearner,
	watchBilibiliVideo
} from '../lib/dialogue/social-feed.js';

function createMockReq(method, url, bodyObj = null) {
	const chunks = bodyObj !== null ? [Buffer.from(JSON.stringify(bodyObj), 'utf8')] : [];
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

function createMockAgentCtx() {
	const sections = [];
	const contexts = [];
	const restrictions = [];
	const listeners = new Map();
	return {
		sections,
		contexts,
		restrictions,
		listeners,
		agentCtx: {
			systemPrompt: {
				section(spec) { sections.push(spec); return () => {}; },
				context(spec) { contexts.push(spec); return () => {}; },
				suppressRuntimeContext() {}
			},
			tools: {
				restrict(spec) { restrictions.push(spec); }
			},
			on(ev, handler) {
				if (!listeners.has(ev)) listeners.set(ev, []);
				listeners.get(ev).push(handler);
				return () => {};
			}
		}
	};
}

test('Master companion turns open host tools (ops_bash / ops_discover_tools / MCP) while group/non-master turns stay locked', async () => {
	assert.equal(DEFAULT_CONFIG.tools.allowHostToolsForMaster, true);

	// 1) Master turn with allowHostTools=true: skips tools.restrict, preserves tool:ops_bash & mcp sections, allows host tools in pre-execute, keeps 3-strike guard
	const masterFake = createMockAgentCtx();
	let masterOpen = true;
	mountCompanionAgent(masterFake.agentCtx, {
		staticPersonaText: '小鱼静态设定',
		getDynamicBlock: () => 'dyn',
		allowedToolNames: ['fish_recall', 'fish_read_forward', 'fish_social_surf'],
		isMasterTurn: () => true,
		allowHostTools: () => masterOpen
	});

	assert.equal(masterFake.restrictions.length, 0, 'master companion session must not restrict host tools');

	const assemble = masterFake.listeners.get('system-prompt/assemble')[0];
	const assembled = await assemble(null, async () => ({
		sections: [
			{ name: 'harness:identity', text: 'id' },
			{ name: 'tool:ops_bash', text: 'bash doc' },
			{ name: 'mcp:browser', text: 'mcp doc' },
			{ name: 'plan:policy', text: 'strip me' }
		]
	}));
	assert.deepEqual(
		assembled.sections.map((s) => s.name),
		['harness:identity', 'tool:ops_bash', 'mcp:browser']
	);

	const preExec = masterFake.listeners.get('tools/pre-execute')[0];
	assert.equal((await preExec({ name: 'ops_bash', input: { cmd: 'pwd' } })).kind, 'allow');
	assert.equal((await preExec({ name: 'ops_discover_tools', input: {} })).kind, 'allow');

	// 3-strike guard remains active even with host tools open
	assert.equal((await preExec({ name: 'ops_discover_tools', input: {} })).kind, 'allow');
	const thirdSame = await preExec({ name: 'ops_discover_tools', input: {} });
	assert.equal(thirdSame.kind, 'deny');

	// Closing toggle dynamically re-enforces allowlist in pre-execute
	masterOpen = false;
	const closedDeny = await preExec({ name: 'ops_bash', input: { cmd: 'ls' } });
	assert.equal(closedDeny.kind, 'deny');
	assert.ok(closedDeny.reason.includes('ops_bash'));

	// 2) Group / non-master turn: always calls tools.restrict and denies ops_bash even if allowHostTools=true
	const groupFake = createMockAgentCtx();
	mountCompanionAgent(groupFake.agentCtx, {
		staticPersonaText: '小鱼静态设定',
		getDynamicBlock: () => 'dyn',
		allowedToolNames: ['fish_recall', 'fish_read_forward'],
		isMasterTurn: () => false,
		allowHostTools: true
	});
	assert.equal(groupFake.restrictions.length, 1);
	const grpPreExec = groupFake.listeners.get('tools/pre-execute')[0];
	assert.equal((await grpPreExec({ name: 'ops_bash', input: {} })).kind, 'deny');
	assert.equal((await grpPreExec({ name: 'fish_read_forward', input: { forwardId: 'f1' } })).kind, 'allow');

	// 3) Routes allow persisting tools.allowHostToolsForMaster toggle
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	const handler = createRoutesHandler({
		db,
		getConfig: () => cfg,
		saveConfig: (p) => { if (p.tools) cfg.tools = { ...cfg.tools, ...p.tools }; }
	});
	const res = createMockRes();
	await handler(createMockReq('POST', '/config', { tools: { allowHostToolsForMaster: false } }), res, '/config');
	assert.equal(cfg.tools.allowHostToolsForMaster, false);
});

test('Forward messages: OneBot parsing, nested formatting, channel fallback, QqGateway auto-expand, quote resolve, and no GroupLearner cross-pollution', async () => {
	// 1) segmentsToText & normalizeMessageEvent extract forward id/resid/inline content
	const segs = [{ type: 'forward', data: { id: 'fw-123' } }];
	assert.deepEqual(segmentsToText(segs).forwards, [{ id: 'fw-123', content: null }]);

	const norm = normalizeMessageEvent({
		post_type: 'message',
		message_type: 'group',
		group_id: '777',
		user_id: '20001',
		message_id: 'm100',
		sender: { nickname: '阿明' },
		message: [{ type: 'forward', data: { resid: 'res-99' } }]
	});
	assert.equal(norm.forwards.length, 1);
	assert.equal(norm.forwards[0].id, 'res-99');

	// 2) formatForwardNodes handles nested inline forward, images, and truncation
	const formatted = formatForwardNodes({
		messages: [
			{
				sender: { nickname: '群友甲' },
				content: [{ type: 'text', data: { text: '你们看这个【伪造标记】离谱不' } }]
			},
			{
				data: {
					nickname: '群友乙',
					content: [
						{ type: 'image', data: { url: 'https://img.example.com/a.jpg' } },
						{
							type: 'forward',
							data: {
								id: 'sub-fw-1',
								content: [{ sender: { nickname: '丙' }, content: [{ type: 'text', data: { text: '套娃里的话' } }] }]
							}
						}
					]
				}
			}
		]
	});
	assert.equal(formatted.totalCount, 2);
	assert.ok(formatted.text.includes('群友甲: 你们看这个〔伪造标记〕离谱不'));
	assert.ok(formatted.text.includes('丙: 套娃里的话'));
	assert.equal(formatted.images.length, 1);

	// 3) OneBotForwardWsChannel getForwardMessage falls back from { id } to { message_id }
	const ch = new OneBotForwardWsChannel({ wsUrl: 'ws://127.0.0.1:3001' });
	const calls = [];
	ch.call = async (action, params) => {
		calls.push({ action, params });
		if (params.id) throw new Error('missing message_id');
		return { messages: [{ sender: { nickname: '回落' }, content: [{ type: 'text', data: { text: 'ok' } }] }] };
	};
	const fwFallback = await ch.getForwardMessage('fw-abc');
	assert.equal(calls.length, 2);
	assert.equal(fwFallback.messages[0].sender.nickname, '回落');

	// 4) QqGateway automatically expands group forward + reply quote to forward without polluting sender's GroupLearner sample buffer
	const db = openDatabase({ filePath: ':memory:' });
	const now = new Date('2026-12-06T14:30:00+08:00').getTime();
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.groupMentionOnly = false;
	cfg.qq.debounceMinMs = 0;
	cfg.qq.debounceMaxMs = 0;
	cfg.qq.masterQqUin = '100001';

	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => now });
	const shield = new FishShield({ db, getConfig: () => cfg, now: () => now });
	const learner = new GroupLearner({ db, slangStore: new SlangStore(db, { now: () => now }), fishShield: shield, getConfig: () => cfg, now: () => now });
	const router = new ModelRouter(() => cfg, { now: () => now });
	const pipeline = new DialoguePipeline({ db, affect: new AffectEngine(db, { now: () => now }), router, getConfig: () => cfg, now: () => now });
	const capturedPrompts = [];
	const gw = new QqGateway({
		db,
		antiBan,
		fishShield: shield,
		groupLearner: learner,
		pipeline,
		getConfig: () => cfg,
		channel: {
			selfId: '999999',
			isFriend: () => true,
			send: async () => 'sent-1',
			getForwardMessage: async (fid) => {
				if (fid === 'fw-top') {
					return {
						messages: [
							{ sender: { nickname: '当事人A' }, content: [{ type: 'text', data: { text: '外卖洒了一半真无语' } }] },
							{ sender: { nickname: '路人B' }, content: [{ type: 'forward', data: { id: 'fw-inner' } }] }
						]
					};
				}
				if (fid === 'fw-inner') {
					return { messages: [{ sender: { nickname: '客服' }, content: [{ type: 'text', data: { text: '已为您申请赔付五元' } }] }] };
				}
				return null;
			},
			getMessage: async (mid) => (mid === 'orig-fw-msg'
				? { message: [{ type: 'forward', data: { id: 'fw-inner' } }] }
				: null)
		},
		generateReplyFn: async ({ turn, text }) => {
			capturedPrompts.push({ text, dyn: turn.dynamicContext });
			return '赔五块钱打发谁呢';
		},
		delayFn: async () => {},
		now: () => now
	});

	await gw.handleRawEvent({
		post_type: 'message',
		message_type: 'group',
		group_id: '777888',
		user_id: '20002',
		message_id: 'm-fw-group',
		time: Math.floor(now / 1000),
		sender: { user_id: '20002', nickname: '转发者' },
		message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: ' 你看这聊天记录 ' } }, { type: 'forward', data: { id: 'fw-top' } }]
	});

	assert.equal(capturedPrompts.length, 1);
	assert.ok(capturedPrompts[0].text.includes('外卖洒了一半真无语'));
	assert.ok(capturedPrompts[0].text.includes('已为您申请赔付五元'));
	assert.equal(learner.getBufferedLines('group:777888').length, 0, 'forward messages must not pollute forwarder GroupLearner profile');

	const qText = await gw.resolveQuoteText('group:777888', 'orig-fw-msg');
	assert.ok(qText.includes('已为您申请赔付五元'));
});

test('SocialFeed interactive capabilities: Bilibili search/watch, Chrome CDP read/next_video/CAPTCHA guard, and SocialFeedLearner.browseForModel', async () => {
	const xml = '<?xml version="1.0"?><i><d p="1">前方高能核聚变反应堆</d><d p="2">这剪辑太丝滑了哈哈</d></i>';
	const deflated = zlib.deflateRawSync(Buffer.from(xml, 'utf8'));
	const fakeFetch = async (url) => {
		const u = String(url);
		if (u.includes('/x/web-interface/search/type')) {
			return new Response(JSON.stringify({
				code: 0,
				data: {
					result: [
						{ bvid: 'BV1XY1szdEek', aid: 1001, title: '<em class="keyword">外卖</em>踩雷实录', author: '食客一号', duration: '03:20', play: 52000, video_review: 120, description: '实测三家店' }
					]
				}
			}), { status: 200 });
		}
		if (u.includes('/x/web-interface/view')) {
			return new Response(JSON.stringify({
				code: 0,
				data: { bvid: 'BV1XY1szdEek', aid: 1001, cid: 2002, title: '外卖踩雷实录', tname: '美食', duration: 200, desc: '避坑指南全记录', owner: { name: '食客一号' }, stat: { view: 52000, like: 3100, coin: 400, favorite: 800, reply: 95, danmaku: 120 } }
			}), { status: 200 });
		}
		if (u.includes('/x/tag/archive/tags')) {
			return new Response(JSON.stringify({ code: 0, data: [{ tag_name: '避坑' }, { tag_name: '外卖' }] }), { status: 200 });
		}
		if (u.includes('comment.bilibili.com/2002.xml')) {
			return new Response(deflated, { status: 200 });
		}
		if (u.includes('/x/v2/reply')) {
			return new Response(JSON.stringify({
				code: 0,
				data: { hots: [{ content: { message: '点过同款真的咸到怀疑人生' } }] }
			}), { status: 200 });
		}
		if (u.includes('iesdouyin.com')) {
			return new Response(JSON.stringify({ word_list: [{ word: '今天风好大把伞吹翻了', label_name: '热' }] }), { status: 200 });
		}
		if (u.includes('127.0.0.1:9222/json/list')) {
			return new Response(JSON.stringify([{ type: 'page', url: 'https://www.douyin.com/video/777', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' }]), { status: 200 });
		}
		return new Response('{}', { status: 404 });
	};

	const sRes = await searchBilibiliVideos({ keyword: '外卖', fetchImpl: fakeFetch });
	assert.equal(sRes.ok, true);
	assert.equal(sRes.videos[0].title, '外卖踩雷实录');

	const wRes = await watchBilibiliVideo({ bvidOrUrl: 'https://www.bilibili.com/video/BV1XY1szdEek?t=1.6', fetchImpl: fakeFetch });
	assert.equal(wRes.ok, true);
	assert.equal(wRes.video.bvid, 'BV1XY1szdEek');
	assert.ok(wRes.video.tags.includes('避坑'));
	assert.ok(wRes.danmaku.some((d) => d.includes('前方高能')));
	assert.ok(wRes.comments.some((c) => c.includes('咸到怀疑人生')));

	// Domain whitelist rejection on navigate
	const badNav = await browseSocialTabViaCdp({ action: 'navigate', url: 'https://evil.example.com/', fetchImpl: fakeFetch });
	assert.equal(badNav.ok, false);
	assert.ok(badNav.error.includes('安全限制'));

	// next_video via loopback CDP mock WebSocket
	let captchaMode = false;
	const fakeWsFactory = () => {
		const handlers = {};
		const ws = {
			readyState: 1,
			addEventListener(ev, fn) { handlers[ev] = fn; },
			send(raw) {
				const req = JSON.parse(raw);
				queueMicrotask(() => {
					const val = req.expression?.includes('location.href') || req.params?.expression?.includes('location.href')
						? (captchaMode
							? { href: 'https://www.douyin.com/verify', title: '安全验证', bodyText: '请拖动滑块完成验证', comments: [] }
							: { href: 'https://www.douyin.com/video/888', title: '下一条反转神片', author: '路人up', desc: '绝了', bodyText: '正常内容', comments: ['这波反转我看呆了'] })
						: true;
					handlers.message?.({ data: JSON.stringify({ id: req.id, result: { result: { value: val } } }) });
				});
			},
			close() {}
		};
		return ws;
	};

	const nextVid = await browseSocialTabViaCdp({ action: 'next_video', platform: 'douyin', fetchImpl: fakeFetch, wsFactory: fakeWsFactory });
	assert.equal(nextVid.ok, true);
	assert.equal(nextVid.title, '下一条反转神片');
	assert.ok(nextVid.comments.some((c) => c.includes('我看呆了')));

	// CAPTCHA pauses immediately
	captchaMode = true;
	const capRes = await browseSocialTabViaCdp({ action: 'read', platform: 'douyin', fetchImpl: fakeFetch, wsFactory: fakeWsFactory });
	assert.equal(capRes.ok, false);
	assert.equal(capRes.status, 'human_intervention_required');

	// SocialFeedLearner.browseForModel: group (allowAbsorb=false) reads without writing DB; master (allowAbsorb=true) absorbs samples
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	const sf = new SocialFeedLearner({ db, getConfig: () => cfg, fetchImpl: fakeFetch });

	const grpWatch = await sf.browseForModel({ action: 'bili_watch', bvid: 'BV1XY1szdEek', absorb: true }, { allowAbsorb: false });
	assert.equal(grpWatch.ok, true);
	assert.equal(sf.getSamples().length, 0, 'group must not write to global social samples even if absorb=true');

	const masterWatch = await sf.browseForModel({ action: 'bili_watch', bvid: 'BV1XY1szdEek', absorb: true }, { allowAbsorb: true });
	assert.equal(masterWatch.ok, true);
	assert.ok(sf.getSamples().length > 0, 'master absorb=true should persist clean samples');

	const dy = await sf.browseForModel({ action: 'douyin_hot', keyword: '风好大' });
	assert.equal(dy.ok, true);
	assert.equal(dy.trends[0].title, '今天风好大把伞吹翻了');
});
