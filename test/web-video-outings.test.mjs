import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { videoPageAction } from '../lib/dialogue/video-page.js';
import { Readable } from 'node:stream';
import { openDatabase } from '../lib/memory/db.js';
import { createHostLlmCaller } from '../lib/models/llm-caller.js';
import { createRoutesHandler } from '../lib/routes.js';
import { VideoBrowser, VideoPageError } from '../lib/dialogue/video-browser.js';
import { VideoOutings } from '../lib/dialogue/video-outings.js';
import { browseSocialTabViaCdp, readVisibleSocialTabViaCdp, SocialFeedLearner } from '../lib/dialogue/social-feed.js';

// Synthetic pages and a host stream, never the user's browser, model or database.
const minute = 60000;
const decision = { action: 'comment', observation: '小猫伸了两次爪子', text: '第二下扑了个空哈哈' };
const row = { author: 'public-nickname-id', content: '有没有人看到后面的尾巴', own: false, id: '77' };
function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	const f = {
		now: new Date(2026, 11, 18, 9).getTime(), life: {}, decision: { ...decision }, calls: [], sent: [],
		config: { learning: { socialFeed: { enabled: true, enableChromeTabRead: true } }, persona: { masterName: 'private-name' } },
		route: { provider: 'fixture', model: 'vision' },
		page: { videoId: '100', title: '猫的日常', account: '12345678', comments: [row] }, moved: 0, confirmed: true
	};
	const browser = { async connect(id) {
		return { platform: id, async inspect(expected) {
			if (expected && (expected.videoId !== f.page.videoId || expected.account !== f.page.account)) throw new VideoPageError('changed');
			return structuredClone(f.page);
		}, async frames() {
			return [0,1,2].map(i => ({ data: '/9j/frame' + i, time: i * 1.1 }));
		}, async next() {
			f.moved++; f.page.videoId = String(+f.page.videoId + 1); return structuredClone(f.page);
		}, async publish(page, draft, guard, charge) {
			await this.inspect(page); guard(); charge(); f.sent.push(draft); return f.confirmed ? { id: 'posted-' + f.sent.length } : false;
		} };
	} };
	const completeFn = createHostLlmCaller({ ctx: { llm: { async *stream(req) {
		f.calls.push(req);
		await f.onModel?.();
		if (f.failed) throw new Error('image not supported');
		yield { type: 'text-delta', text: JSON.stringify(f.decision) };
		yield { type: 'finish', reason: 'stop' };
	} } } });
	const create = () => new VideoOutings({ db, getConfig: () => f.config, getRoute: () => ({ ...f.route }),
		getAttachments: () => ({ admitPromptContent: async input => {
			if (f.rejectImage) throw new Error('invalid attachment');
			return input.map(p => ({ type: 'image', attachment: { attachmentId: p.name } }));
		} }), completeFn, browser, now: () => f.now, random: () => 0, life: () => f.life });
	f.v = create();
	f.restart = () => { f.v.dispose(); f.v = create(); };
	f.act = (action, rest = {}) => f.v.request({ action, id: f.id, ...rest });
	f.bind = async (tabId = 'bilibili') => {
		const r = await f.act('bind', { tabId }); assert.equal(r.ok, true, r.error); f.id = r.id;
	};
	f.current = () => f.v.status().sessions.find(s => s.id === f.id);
	f.advance = async (minutes = 36) => { f.now += minutes * minute; await f.v.tick(); };
	t.after(() => { f.v.dispose(); db.close(); });
	return f;
}

test('共赏：绑定不取帧，按宿主附件契约看 3 帧；草稿可改、可放弃、只能发一次', async t => {
	const f = fixture(t); await f.bind();
	assert.equal(f.calls.length, 0);
	assert.equal((await f.act('watch')).ok, true);
	const req = f.calls[0];
	assert.equal(req.provider, 'fixture'); assert.equal(req.model, 'vision');
	assert.equal(req.messages.length, 1);
	assert.deepEqual(req.messages[0].content.slice(1).map(p => p.attachment.attachmentId), ['video-1.jpg','video-2.jpg','video-3.jpg']);
	assert.doesNotMatch(JSON.stringify(req), /private-name|public-nickname-id|12345678|\/9j/);
	assert.equal(f.v.recent('bilibili').frames, 3); assert.equal(f.v.recent('douyin').ok, false);
	assert.equal(f.sent.length, 0);
	const discarded = f.current().draft.id;
	await f.act('discard');
	assert.equal((await f.act('publish', { draftId: discarded, text: '别发出去' })).ok, false);
	await f.act('watch');
	const opts = { draftId: f.current().draft.id, text: '尾巴把自己绊了一跤' };
	const replies = await Promise.all([f.act('publish', opts), f.act('publish', opts)]);
	assert.equal(replies.filter(r => r.ok).length, 1); assert.equal(f.sent.length, 1); assert.equal(f.sent[0].text, opts.text);
	assert.equal(f.v.status().posts, 1); assert.equal(f.v.status().views, 0);
	assert.equal((await f.act('publish', opts)).ok, false);
	await f.act('stop'); assert.equal(f.v.recent().ok, false);
});

test('自主：空闲才出门，发评、回复、沉默分别受控，专用页不允许被另一次绑定默默替换', async t => {
	const f = fixture(t); await f.bind('douyin');
	await f.act('start', { reply: true });
	assert.equal((await f.act('bind', { tabId: 'douyin' })).ok, false);
	await f.advance(2); assert.equal(f.calls.length, 0);
	for (const life of [{ chatting: true }, { flow: { active: true } }, { isAsleep: true }, { lastChatAt: f.now + 64 * minute }]) {
		f.life = life; await f.advance(16); assert.equal(f.calls.length, 0);
	}
	f.life = {}; await f.advance(); assert.equal(f.calls.length, 1); assert.equal(f.sent.length, 0);
	f.decision.action = 'reply'; f.decision.target = 1;
	await f.advance(); assert.equal(f.moved, 1); assert.equal(f.sent.length, 1); assert.deepEqual(f.sent[0].reply, row);
	f.decision.target = 2; await f.advance(); assert.equal(f.sent.length, 1);
	f.decision.action = 'skip'; await f.advance(); assert.equal(f.sent.length, 1);
	assert.equal(f.v.status().views, 4); assert.equal(f.current().auto, true);
});

test('两站共享限额，重启不续授权、当日不重投，次日复位不丢去重', async t => {
	const f = fixture(t); await f.bind(); await f.act('start', { comment: true });
	for (let i = 0; i < 5; i++) { f.decision.text = '怎么连摔了' + (i + 1) + '跤'; await f.advance(); }
	assert.equal(f.sent.length, 3); assert.equal(f.v.status().views, 5);
	f.restart(); assert.equal(f.v.status().sessions.length, 0); assert.equal(f.v.status().posts, 3);
	await f.bind('douyin'); await f.act('start', { comment: true });
	for (let i = 0; i < 4; i++) await f.advance();
	assert.equal(f.sent.length, 3); assert.equal(f.calls.length, 8);
	f.restart(); f.now += 24 * 60 * minute; f.page.videoId = '100';
	assert.equal(f.v.status().posts, 0); assert.equal(f.v.status().views, 0);
	await f.bind(); await f.act('watch');
	assert.equal((await f.act('publish', { draftId: f.current().draft.id, text: '不再刷屏' })).reason, 'duplicate');
	assert.equal(f.sent.length, 3);
});

test('回执不明停发，重启也不重复；匿名、超时草稿和换号无投稿', async t => {
	const f = fixture(t); f.confirmed = false; await f.bind(); await f.act('start', { comment: true });
	await f.advance(); assert.equal(f.current().auto, false); assert.match(f.current().message, /未确认/);
	await f.advance(); assert.equal(f.sent.length, 1); assert.equal(f.v.status().posts, 1);
	f.restart(); await f.bind(); await f.act('watch');
	assert.equal((await f.act('publish', { draftId: f.current().draft.id, text: decision.text })).reason, 'duplicate');
	await f.act('stop'); f.page.account = ''; await f.bind();
	assert.equal((await f.act('start', { reply: true })).reason, 'login');
	await f.act('watch'); assert.equal(f.current().draft, null);
	await f.act('stop'); f.page.account = '1234'; await f.bind(); await f.act('watch');
	const draftId = f.current().draft.id; await f.advance(11);
	assert.equal((await f.act('publish', { draftId, text: decision.text })).reason, 'draft');
	await f.act('start', { comment: true }); f.page.account = '9999'; await f.advance();
	assert.equal(f.current().auto, false); assert.equal(f.sent.length, 1);
});

test('宿主拒图、模型故障或中途改模型均不回退重试；关闭读取即时撤销全部授权', async t => {
	const f = fixture(t); await f.bind(); f.rejectImage = true;
	assert.equal((await f.act('watch')).reason, 'vision'); assert.equal(f.calls.length, 0);
	f.rejectImage = false; f.failed = true; assert.equal((await f.act('watch')).reason, 'vision'); assert.equal(f.calls.length, 1);
	f.failed = false; f.onModel = () => { f.route.model = 'other'; };
	assert.equal((await f.act('watch')).reason, 'changed'); assert.equal(f.current().draft, null);
	f.config.learning.socialFeed.enableChromeTabRead = false; f.v.syncPermissions();
	assert.equal(f.v.status().sessions.length, 0); assert.equal(f.sent.length, 0);
});

test('模型尚在生成时停止：信号传给宿主，晚到的返回不生成草稿也不发布', async t => {
	const f = fixture(t); await f.bind(); await f.act('start', { comment: true });
	f.onModel = async () => { await f.act('stop'); };
	await f.advance(); assert.equal(f.sent.length, 0); assert.equal(f.calls[0].signal.aborted, true);
	assert.equal(f.v.status().sessions.length, 0);
});

test('放映室接口仅限本机面板，普通浏览工具无群聊访问权，旧阅读器不猜测多标签页', async t => {
	const f = fixture(t);
	const route = createRoutesHandler({ videoOutings: f.v });
	async function invoke(remoteAddress, method, marker) {
		const req = Object.assign(Readable.from([Buffer.from('{"action":"bind","tabId":"douyin"}')]),
			{ method, socket: { remoteAddress }, headers: { 'x-fish-video-panel': marker } });
		let status; await route(req, { writeHead(n) { status = n; }, end() {} }, '/learning/social/video'); return status;
	}
	assert.equal(await invoke('192.0.2.1', 'GET'), 403); assert.equal(await invoke('::1', 'POST'), 403);
	assert.equal(await invoke('::ffff:127.0.0.1', 'POST', '1'), 200); assert.equal(await invoke('127.0.0.1', 'GET'), 200);
	const feed = new SocialFeedLearner({ getConfig: () => f.config });
	assert.equal((await feed.browseForModel({ action: 'chrome_browse' }, { allowAbsorb: false })).ok, false);
	const fetchImpl = async () => Response.json([1,2].map(i => ({ type: 'page', url: 'https://www.douyin.com/video/' + i, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/' + i })));
	for (const fn of [browseSocialTabViaCdp, readVisibleSocialTabViaCdp]) {
		const res = await fn({ fetchImpl, wsFactory() { throw new Error('wrong tab'); } });
		assert.equal(res.ok, false); assert.match(res.error, /多个/);
	}
});

test('浏览器只绑定选定页；回评需核对父楼、本人和新 ID，不凭相同文字确认', async () => {
	const calls = [];
	let parentId = 'wrong';
	const video = { ok: true, videoId: '888', account: '123', comments: [row] };
	const fetchImpl = async () => Response.json(['A','B'].map(id => ({ type: 'page', url: 'https://www.douyin.com/video/888?extra=hidden', id,
		title: '合成页', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/' + id })));
	const wsFactory = url => {
		assert.match(url, /page\/B$/);
		const ws = new EventTarget();
		return Object.assign(ws, { readyState: 1, close() {}, send(raw) {
			const { params } = JSON.parse(raw);
			const req = JSON.parse(params.expression.slice(params.expression.lastIndexOf(')(') + 2, -1));
			calls.push(req.action);
			const after = calls.includes('submit');
			const value = after ? { ...video, comments: [row, { id: 'new', own: true, parentId, content: '我看见啦' }] } : video;
			ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: 1, result: { result: { value } } }) }));
		} });
	};
	const browser = new VideoBrowser({ getConfig: () => ({}), fetchImpl, wsFactory, delay: async () => {} });
	const signal = new AbortController().signal;
	assert.doesNotMatch(JSON.stringify(await browser.list(signal)), /hidden|ws:/);
	const tab = await browser.connect('B', signal);
	const post = () => tab.publish(video, { reply: row, text: '我看见啦' }, () => {}, () => {});
	assert.equal(await post(), false); assert.equal(calls.filter(a => a === 'submit').length, 1);
	calls.length = 0; parentId = '77'; assert.equal((await post()).id, 'new');
	assert.deepEqual(calls, ['inspect','reply','fill','ready','submit','inspect']);
});

test('回访只接本次公开留言的直接回复，最多一次，忽略另一楼和自己的内容', async t => {
	const f = fixture(t); await f.bind(); await f.act('start', { comment: true, reply: true });
	await f.advance(); assert.equal(f.sent.length, 1);
	f.page.comments.push(
		{ id: 'unrelated', author: 'elsewhere', parentId: '999', content: '另一楼内容' },
		{ id: 'posted-1', author: f.page.account, own: true, content: decision.text },
		{ id: 'our-response', author: f.page.account, own: true, parentId: 'posted-1', content: '自己写的' },
		{ id: 'valid', author: 'another', parentId: 'posted-1', content: '还有一只躲在后面呢' }
	);
	f.decision = { ...decision, action: 'reply', target: 1, text: '还真是，尾巴露出来了' };
	await f.advance(); assert.equal(f.moved, 0); assert.equal(f.sent[1].reply.id, 'valid');
	const prompt = f.calls[1].messages[0].content[0].text;
	assert.doesNotMatch(prompt, /另一楼内容|自己写的|posted-1/); assert.match(prompt, /还有一只/);
	f.decision = { ...decision, action: 'skip' };
	await f.advance(); assert.equal(f.moved, 1); assert.equal(f.sent.length, 2); assert.equal(f.v.status().views, 3);
});

test('手动草稿不能串页、切片或触发未定义的网页操作', async t => {
	const f = fixture(t); await f.bind(); const first = f.id; await f.bind('douyin');
	assert.equal(f.v.status().sessions.length, 2); await f.act('watch');
	const draft = f.current().draft;
	assert.equal((await f.act('publish', { id: first, draftId: draft.id, text: draft.text })).ok, false);
	f.page.videoId = '456';
	assert.equal((await f.act('publish', { draftId: draft.id, text: draft.text })).reason, 'changed');
	assert.equal((await f.act('exec')).ok, false); assert.equal(f.sent.length, 0);
});

test('序列化页面脚本：验证页、非公开视频路径、隐藏、受保护或无法读取的画面都不是有效观看', () => {
	const player = { isConnected: true, getBoundingClientRect: () => ({ x: 0, y: 0, width: 640, height: 360 }),
		readyState: 4, videoWidth: 640, videoHeight: 360, currentTime: 5, paused: false, closest: () => null };
	const doc = { visibilityState: 'visible', title: '本地合成网页', querySelector: () => null,
		querySelectorAll: selector => selector === 'video' ? [player] : [],
		createElement: () => ({ getContext: () => ({ drawImage() {} }), toDataURL() { throw new Error('not readable'); } }) };
	const read = (path = '/video/123') => runInNewContext('(' + videoPageAction.toString() + ')(request)', {
		request: { action: 'frame', platform: 'douyin' }, location: new URL('https://www.douyin.com' + path),
		window: { innerWidth: 900, innerHeight: 700 }, URL, document: doc
	});
	assert.equal(read('/verify').reason, 'verify'); assert.equal(read('/message?modal_id=123').reason, 'changed');
	doc.visibilityState = 'hidden'; assert.equal(read().reason, 'hidden'); doc.visibilityState = 'visible';
	player.mediaKeys = {}; assert.equal(read().reason, 'player'); player.mediaKeys = null;
	assert.equal(read().reason, 'no_pixels');
});

test('只看不发：即使模型要求留言也不出站；无评论区不借其他输入框发言，关停后重开不续权', async t => {
	const f = fixture(t); await f.bind(); await f.act('start'); await f.advance();
	assert.equal(f.sent.length, 0); assert.equal(f.current().draft, null);
	f.config.learning.socialFeed.enabled = false; f.v.syncPermissions();
	f.config.learning.socialFeed.enabled = true; assert.equal(f.v.status().sessions.length, 0);
	f.page.hasComments = false; f.page.comments = []; await f.bind(); await f.act('start', { comment: true }); await f.advance();
	assert.equal(f.sent.length, 0); assert.equal(f.current().auto, true);
});
