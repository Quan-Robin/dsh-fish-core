import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AntiBanGuard, classifySendError } from '../lib/channels/anti-ban.js';
import { OneBotForwardWsChannel, OneBotError } from '../lib/channels/onebot-forward-ws.js';
import { Outbox } from '../lib/channels/outbox.js';
import { createRoutesHandler } from '../lib/routes.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { GroupInterjectController } from '../lib/channels/interject-controller.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';

// Only the remote model and the socket are substituted. Use real OneBot frames, routing,
// group social context, anti-ban, reply generation gates and SQLite receipt accounting.
function setup(t) {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	Object.assign(cfg.qq, { enabled: true, groupsEnabled: true, groupAllowList: ['510001', '510002'],
		masterQqUin: '220001', debounceMinMs: 0, debounceMaxMs: 0, maxBubblesGroup: 1 });
	const getConfig = () => cfg;
	const clock = { ts: new Date(2026, 11, 10, 14).getTime() };
	const now = () => clock.ts;
	ensureMasterPerson(db, now(), { masterQqUin: cfg.qq.masterQqUin });
	const antiBan = new AntiBanGuard({ db, getConfig, now });
	const router = new ModelRouter(getConfig, { now });
	const pipeline = new DialoguePipeline({ db, getConfig, now, router,
		affect: new AffectEngine(db, now), usage: new UsageTracker(db, now), embedder: { isEnabled: () => false } });
	const interjectController = new GroupInterjectController({ db, getConfig, now, router, random: () => 0,
		completeFn: async () => ({ ok: true, text: '{"joinProbability":1,"valueAdd":"说说天气"}' }) });
	const sends = [], responses = [], turns = [];
	let pending, seq = 0;
	const channel = new OneBotForwardWsChannel({ getConfig: () => cfg.qq,
		onEvent: event => { pending = gateway.handleRawEvent(event); } });
	channel.selfId = '310001';
	channel.connected = true;
	channel.ws = { send(raw) {
		const { echo, action, params } = JSON.parse(raw);
		const isSend = action === 'send_group_msg' || action === 'send_private_msg';
		if (isSend) sends.push({ action, ...params });
		const result = isSend && responses.length ? responses.shift()
			: { status: 'ok', retcode: 0, data: { message_id: 7000 + sends.length } };
		channel.handleFrame(JSON.stringify({ echo, ...result }));
	} };
	const gateway = new QqGateway({ db, channel, antiBan, pipeline, interjectController, getConfig, now,
		delayFn: async () => {}, random: () => 0.1,
		generateReplyFn: async ({ turn }) => { turns.push(turn); return ['等雨小点再走吧', '窗边还有点风', '我去收衣服啦'][turns.length - 1] || '天又晴了'; } });
	t.after(() => { gateway.stop(); db.close(); });
	function incoming({ group = 510001, user = 220002, at = 310001, text = '外面下雨了吗', reply = null, wire = {} } = {}) {
		const message = [];
		if (reply) message.push({ type: 'reply', data: { id: String(reply) } });
		if (at) message.push({ type: 'at', data: { qq: String(at) } });
		message.push({ type: 'text', data: { text } });
		channel.handleFrame(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 310001,
			group_id: group, user_id: user, message_id: ++seq, message, sender: { nickname: '路人' }, ...wire }));
		return pending;
	}
	return { db, cfg, clock, incoming, channel, gateway, antiBan, getConfig, sends, responses, turns, interjectController };
}

const reject = wording => ({ status: 'failed', retcode: 1200, wording });

test('QQ group: a rejected stale quote does not permanently freeze all groups; only the text retry is receipted', async t => {
	const { incoming, db, responses, sends, antiBan } = setup(t);
	responses.push(reject('引用消息不存在'));
	await incoming();
	assert.equal(antiBan.isTripped(), false);
	assert.deepEqual(sends.map(s => [s.action, s.group_id, ...s.message.map(m => m.type)]), [
		['send_group_msg', 510001, 'reply', 'text'], ['send_group_msg', 510001, 'text']
	]);
	assert.equal(sends[0].message.at(-1).data.text, sends[1].message[0].data.text);
	assert.equal(db.prepare("SELECT count(*) n FROM event_ledger WHERE role='assistant'").get().n, 1);
	assert.equal(antiBan.status().globalLastHourCount, 1);
	await incoming({ group: 510002 });
	assert.equal(sends.at(-1).group_id, 510002);
});

test('QQ group: explicit blocklist rejection stays local, genuine account risk remains frozen until manual recovery', async t => {
	const { db, incoming, responses, sends, antiBan, getConfig, gateway } = setup(t);
	const local = new OneBotError('[group_blocked] group is shielded by blocklist', { action: 'send_group_msg', retcode: 1200 });
	for (let i = 0; i < 6; i++) assert.equal(antiBan.recordSendFailure(local, { chatType: 'group', targetId: '510001' }), 'permanent');
	assert.equal(antiBan.isTripped(), false);
	assert.equal(classifySendError(new OneBotError('未知错误', { retcode: 1200 })), 'risk_block');
	assert.equal(classifySendError(new OneBotError('引用消息不存在，触发风控', { action: 'send_group_msg', retcode: 1200 })), 'risk_block');
	responses.push(reject('[group_risk] send group message rejected: result=241'));
	await incoming();
	assert.equal(sends.length, 1);
	assert.equal(new AntiBanGuard({ db, getConfig }).isTripped(), true);
	assert.equal((await incoming({ group: 510002 })).reason, 'circuit_breaker_tripped');
	assert.equal(gateway.groupReplyState().reason, 'circuit_breaker_tripped');
	antiBan.resetCircuitBreaker();
	await incoming({ group: 510002 });
	assert.equal(sends.length, 2);
	assert.equal(gateway.groupReplyState().lastSentAt > 0, true);
});

test('QQ group: reset during quiet hours shows the remaining gate; no paid turn for a blocked @, master exemption still works', async t => {
	const { incoming, antiBan, gateway, clock, sends, turns } = setup(t);
	clock.ts = new Date(2026, 11, 11, 1, 40).getTime();
	antiBan.tripBreaker('risk');
	antiBan.resetCircuitBreaker();
	assert.equal((await incoming()).reason, 'quiet_hours');
	assert.equal(turns.length, 0);
	assert.equal(gateway.groupReplyState().reason, 'quiet_hours');
	await incoming({ user: 220001 });
	assert.equal(sends.length, 1);
	clock.ts = new Date(2026, 11, 11, 7).getTime();
	await incoming({ at: null, reply: 7001, text: '你刚说什么？' });
	assert.equal(sends.length, 2);
	assert.equal(gateway.groupReplyState().reason, 'ready');
});

test('QQ group: a missing receipt never triggers a downgrade, replay, or a false success; status contains no message or IDs', async t => {
	const { incoming, gateway, responses, sends } = setup(t);
	responses.push({ status: 'async', retcode: 1, data: null });
	await incoming({ text: '不应出现在状态里的内容' });
	assert.equal(sends.length, 1);
	const state = gateway.groupReplyState();
	assert.equal(state.lastSentAt, 0);
	assert.equal(state.lastIssue.reason, 'unknown');
	assert.doesNotMatch(JSON.stringify(state), /不应出现在|510001|220002|310001/);
});

test('QQ group: no blind interjection, peers stay private, eligible open floor and direct name calls reach the right group', async t => {
	const { cfg, incoming, gateway, sends, interjectController } = setup(t);
	cfg.qq.groupAllowList = [];
	assert.equal(gateway.groupReplyState().reason, 'no_allowed_group');
	assert.equal((await incoming()).reason, 'not_in_group_allowlist');
	cfg.qq.groupAllowList = ['510001'];
	cfg.qq.groupBlockList = ['510001'];
	assert.equal(gateway.groupReplyState().reason, 'no_allowed_group');
	assert.equal((await incoming()).reason, 'group_blocked');
	cfg.qq.groupBlockList = [];
	cfg.qq.groupInterject.enabled = true;
	assert.equal((await incoming({ at: 330001 })).reason, 'group_addressed_other');
	assert.equal((await incoming({ at: null })).reason, 'group_not_addressed');
	assert.equal(sends.length, 0);
	cfg.qq.groupMentionOnly = false;
	interjectController.forceCheckWindowNow('510001');
	await incoming({ at: null, text: '这边下午一直下雨' });
	await incoming({ at: null, text: cfg.persona.name + '，窗户关了没？' });
	assert.deepEqual(sends.map(s => s.group_id), [510001, 510001]);
});

test('QQ group: CQ-only @ is recognised for missing segments but cannot override a real peer address', async t => {
	const { incoming, sends } = setup(t);
	const raw_message = '[CQ:at,qq=310001] 窗户还开着吗';
	for (const message of [[], '']) await incoming({ wire: { message, raw_message } });
	assert.equal((await incoming({ at: 330001, wire: { raw_message } })).reason, 'group_addressed_other');
	assert.deepEqual(sends.map(s => s.group_id), [510001, 510001]);
});

test('QQ group: revoking permission during typing stops dispatch and cannot create a reply receipt', async t => {
	const { gateway, cfg, turns, incoming, sends, db } = setup(t);
	gateway.delayFn = async () => { cfg.qq.groupAllowList = ['510002']; };
	await incoming();
	assert.equal(turns.length, 1);
	assert.equal(sends.length, 0);
	assert.equal(gateway.groupReplyState().lastIssue.reason, 'not_in_group_allowlist');
	assert.equal(db.prepare("SELECT count(*) n FROM event_ledger WHERE role='assistant'").get().n, 0);
	await incoming({ group: 510002 });
	assert.deepEqual(sends.map(s => s.group_id), [510002]);
});

test('QQ group: a per-group mute expires locally, limits count actual group sends, and quota alone is not a receipt', async t => {
	const { gateway, cfg, antiBan, clock, responses, incoming, sends } = setup(t);
	cfg.qq.rateLimitPerGroupPerMin = 1;
	antiBan.recordOutboundSent({ chatType: 'group', targetId: '510003' });
	assert.equal(gateway.groupReplyState().lastSentAt, 0);
	responses.push(reject('send group message rejected: result=120'));
	await incoming();
	assert.equal((await incoming()).reason, 'group_muted');
	assert.equal(gateway.groupReplyState().reason, 'ready');
	await incoming({ group: 510002 });
	assert.equal(gateway.groupReplyState().reason, 'group_rate_limit');
	assert.equal(gateway.groupReplyState().lastSentAt, clock.ts);
	cfg.qq.groupAllowList = ['510001'];
	assert.equal(gateway.groupReplyState().reason, 'group_muted');
	clock.ts += 601000;
	assert.equal(gateway.groupReplyState().reason, 'ready');
	await incoming();
	assert.deepEqual(sends.map(s => s.group_id), [510001, 510002, 510001]);
	assert.equal(antiBan.isTripped(), false);
});

test('QQ group: local blocklist with 403 in the group number is not HTTP 403; explicit risk still wins', async t => {
	const { gateway, incoming, antiBan, responses, sends } = setup(t);
	responses.push(reject('[group_blocked] group 5104032 is shielded by blocklist'));
	await incoming();
	assert.equal(antiBan.isTripped(), false);
	assert.equal(gateway.groupReplyState().lastIssue.reason, 'permanent');
	responses.push(reject('reply id not found (HTTP 403)'));
	await incoming({ group: 510002 });
	assert.equal(antiBan.isTripped(), true);
	assert.equal(sends.length, 2);
});

test('QQ group: distinguish an empty model turn from a failed one without exposing raw errors; later sends still work', async t => {
	const { incoming, gateway, sends } = setup(t);
	gateway.generateReplyFn = async () => { throw new Error('private error 220002'); };
	await assert.rejects(incoming(), /private error/);
	assert.equal(gateway.groupReplyState().lastIssue.reason, 'generation_error');
	assert.doesNotMatch(JSON.stringify(gateway.groupReplyState()), /private error|220002/);
	gateway.generateReplyFn = async () => '';
	await incoming();
	assert.equal(gateway.groupReplyState().lastIssue.reason, 'all_repeated_or_empty');
	assert.equal(sends.length, 0);
	gateway.generateReplyFn = async () => '刚关上窗';
	await incoming();
	assert.equal(sends.length, 1);
});

test('QQ group: offline retry rechecks the destination allowlist and updates the receipt only for delivered groups', async t => {
	const { db, channel, clock, antiBan, gateway, cfg, sends } = setup(t);
	const queue = new Outbox({ db, channel, antiBan, now: () => clock.ts });
	try {
		for (const id of cfg.qq.groupAllowList) {
			queue.enqueue({ channelId: `group:${id}`, targetId: id, segs: [{ type: 'text', data: { text: '等雨停' } }] });
		}
		cfg.qq.groupAllowList = ['510002'];
		clock.ts += 3100;
		assert.equal((await queue.flush()).flushed, 1);
		assert.deepEqual(sends.map(s => s.group_id), [510002]);
		assert.equal(queue.size(), 0);
		assert.equal(gateway.groupReplyState().lastSentAt, clock.ts);
	} finally { queue.stop(); }
});

test('QQ group: overview and workbench report the same live gates, including quiet hours after a manual reset', async t => {
	const { db, channel, getConfig, antiBan, gateway, clock } = setup(t);
	const handle = createRoutesHandler({ db, channel, getConfig, antiBan, qqGateway: gateway,
		gate: { state: { phase: 'ready' } }, usage: new UsageTracker(db), embedder: {} });
	async function call(path, method = 'GET') {
		let result;
		await handle({ method, url: path }, { writeHead() {}, end(data) { result = JSON.parse(data); } }, path);
		assert.equal(result.ok, true);
		return result;
	}
	antiBan.tripBreaker('blocked', 1200);
	clock.ts = new Date(2026, 11, 11, 3).getTime();
	const state = await call('/qq/state');
	assert.equal(state.connection.connected, true);
	assert.equal(state.groupReply.reason, 'circuit_breaker_tripped');
	assert.equal(state.groupReply.quiet, true);
	assert.deepEqual((await call('/status')).qq.groupReply, state.groupReply);
	await call('/qq/reset-breaker', 'POST');
	assert.equal((await call('/qq/state')).groupReply.reason, 'quiet_hours');
	clock.ts = new Date(2026, 11, 11, 7).getTime();
	assert.equal((await call('/status')).qq.groupReply.reason, 'ready');
});

const videoAt = { type: 'at', data: { qq: '310001' } };
const videoSeg = { type: 'video', data: { file: 'clip.mp4', url: 'https://multimedia.nt.qq.com.cn/clip?test=private-sample' } };

test('QQ video: only the addressed sender reaches vision; no link, frame or audio claim is recorded', async t => {
	const { incoming, gateway, db } = setup(t);
	const decoded = [], requests = [];
	gateway.readVideo = async item => { decoded.push(item); return { frames: [Buffer.from('frame-a'), Buffer.from('frame-b')] }; };
	gateway.generateReplyFn = async req => { requests.push(req); return '第二下好快'; };
	await incoming({ wire: { message: [videoSeg] } });
	await incoming({ wire: { message: [{ type: 'at', data: { qq: '330001' } }, videoSeg] } });
	assert.equal(decoded.length, 0);
	await incoming({ wire: { message: [videoAt, videoSeg] } });
	assert.equal(decoded.length, 1);
	assert.equal(decoded[0].url, videoSeg.data.url);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].video.frames.length, 2);
	assert.match(requests[0].turn.dynamicContext, /视频/);
	assert.doesNotMatch(requests[0].turn.dynamicContext, /图片\/截图/);
	const evidence = [gateway.diagnostics(), db.prepare('SELECT text FROM quote_map').all(), db.prepare('SELECT content FROM event_ledger').all(), requests[0].text];
	assert.doesNotMatch(JSON.stringify(evidence), /private-sample|frame-a|clip.mp4/);
});

test('QQ video: a group @ quoting the sender’s own clip works, never another sender or mismatched channel', async t => {
	const { incoming, gateway, channel } = setup(t);
	const decoded = [];
	gateway.readVideo = async item => { decoded.push(item); return { frames: [Buffer.from('frame')] }; };
	await incoming({ wire: { message: [videoSeg] } });
	let group = 510002;
	channel.getMessage = async id => ({ message_id: id, message_type: 'group', group_id: group, user_id: 220002, message: [videoSeg] });
	await incoming({ reply: 1, text: '这个视频呢' });
	assert.equal(decoded.length, 0);
	group = 510001;
	await incoming({ reply: 1, user: 220003, text: '这个视频呢' });
	assert.equal(decoded.length, 0);
	await incoming({ reply: 1, text: '这个视频呢' });
	assert.equal(decoded.length, 1);
});

test('QQ video: withdrawal or loss of access while decoding stops model and delivery', async t => {
	for (const reason of ['recall', 'blocked']) {
		const { incoming, gateway, cfg, sends, turns } = setup(t);
		let called = false;
		gateway.readVideo = async () => {
			called = true;
			if (reason === 'blocked') cfg.qq.groupBlockList = ['510001'];
			else await gateway.handleRawEvent({ post_type: 'notice', notice_type: 'group_recall', group_id: 510001, user_id: 220002, message_id: 1 });
			return { frames: [Buffer.from('frame')] };
		};
		await incoming({ wire: { message: [videoAt, videoSeg] } });
		assert.equal(called, true);
		assert.equal(turns.length, 0);
		assert.equal(sends.length, 0);
	}
});

test('QQ group: creator mode must not break chat or inject the master’s private creator instructions in a group', async t => {
	const { incoming, cfg, turns, sends } = setup(t);
	cfg.persona.creatorMode = true;
	cfg.persona.creatorPrompt = '仅供主人捏鱼用的段落';
	await incoming({ user: 220001 });
	await incoming({ user: 220002 });
	assert.equal(sends.length, 2);
	for (const turn of turns) assert.doesNotMatch(turn.dynamicContext, /仅供主人捏鱼用的段落|专属小鱼共创已激活/);
	await incoming({ user: 220001, wire: { message_type: 'private', message: [{ type: 'text', data: { text: '一起捏鱼吧' } }] } });
	assert.equal(sends.at(-1).action, 'send_private_msg');
	assert.match(turns.at(-1).dynamicContext, /专属小鱼共创已激活/);
	assert.match(turns.at(-1).dynamicContext, /仅供主人捏鱼用的段落/);
});

test('QQ video: raw CQ quote fallback must not forward an attachment URL as dialogue', async t => {
	const { channel, gateway } = setup(t);
	channel.getMessage = async () => ({ message: [], raw_message: `[CQ:video,url=${videoSeg.data.url}]` });
	assert.equal(await gateway.resolveQuoteText('group:510001', '9011'), '引用消息: 【视频】');
});

test('QQ video: private clips reach vision while opt-out, quiet and revoked turns do not upload frames', async t => {
	const { incoming, gateway, cfg, clock } = setup(t);
	const calls = [], requests = [];
	gateway.readVideo = async item => { calls.push(item); return { frames: [Buffer.from('one')] }; };
	gateway.generateReplyFn = async req => { requests.push(req); return '刚才那下没注意'; };
	const privateClip = text => incoming({ user: 220002, wire: { message_type: 'private', sub_type: 'friend',
		message: [videoSeg, { type: 'text', data: { text } }] } });
	cfg.qq.privateAllowList = ['220002'];
	await privateClip('帮我看看');
	assert.equal(calls.length, 1);
	assert.equal(requests[0].video.frames.length, 1);
	cfg.qq.userBlockList = ['220002'];
	assert.equal(requests[0].canUseMedia(), false);
	cfg.qq.userBlockList = [];
	await privateClip('这句话别记');
	assert.equal(requests.at(-1).video.reason, 'memory_opt_out');
	clock.ts = new Date(2026, 11, 12, 3).getTime();
	await privateClip('小鱼帮我看看');
	assert.equal(calls.length, 1);
	assert.equal(requests.length, 2);
});
