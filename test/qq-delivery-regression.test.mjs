import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { normalizeMessageEvent } from '../lib/channels/onebot.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';

// 本组验证出站回执，不在宿主本地免打扰时段发起。
const now = () => Date.parse('2026-12-12T12:00:00');
const getConfig = () => DEFAULT_CONFIG;
const red = '是不是不喜欢我了';
function fixture(t, outcomes = []) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => { if (db.isOpen) db.close(); });
	ensureMasterPerson(db, now());
	const calls = [], queued = [];
	const channel = { async send(_, segs) {
		calls.push(segs.map(s => s.type));
		const result = outcomes.length ? outcomes.shift() : 'ok';
		if (result instanceof Error) throw result;
		return result;
	} };
	const gw = new QqGateway({ db, channel, now, getConfig, random: () => 0.65, delayFn: async () => {},
		antiBan: new AntiBanGuard({ db, getConfig, now }), outbox: { enqueue: x => queued.push(x) },
		voiceManager: { readyFor: () => true, synthesize: async () => Buffer.from('fake') }
	});
	const send = text => gw.sendBubbles('private:20002', '20002', [text], { replyTo: '123', fastCommand: true });
	async function flush(text, rewrite) {
		gw.pipeline = new DialoguePipeline({ db, now, getConfig, router: new ModelRouter(getConfig, { now }),
			usage: new UsageTracker(db, { now }), affect: new AffectEngine(db, { now }), embedder: { enabled: false }, worker: null });
		gw.generateReplyFn = async () => text;
		if (rewrite !== undefined) gw.regenerateFn = async () => rewrite;
		const m = normalizeMessageEvent({ post_type: 'message', message_type: 'private', user_id: 20002, message: '我先去忙啦' });
		const entry = { chatType: 'private', isMaster: true, person: { canonical_id: 'master', display_name: '主人' }, messages: [m] };
		const gen = await gw._runFlushGenerate(m.channelId, entry);
		return gw._runFlushSend(m.channelId, entry, gen);
	}
	return { gw, calls, queued, send, flush };
}

const codec = new Error('encodeSilk failed: ffmpegAddon missing');
const invalid = new Error('message reply target invalid (retcode 100)');
for (const [label, text, outcomes, kind] of [
	['quote timeout', '晚点聊', [new Error('send_private_msg 调用超时')], 'unknown'],
	['timeout with connection reset', '晚点聊', [new Error('timeout ECONNRESET')], 'unknown'],
	['unrelated rejection', '晚点聊', [new Error('invalid user (retcode 100)')], 'permanent'],
	['missing receipt', '晚点聊', [''], 'unknown'],
	['voice unconfirmed', '[语音] 晚点聊', [new Error('[delivery_unconfirmed] no message receipt')], 'unknown'],
	['voice risk', '[语音] 晚点聊', [new Error('风控')], 'risk_block'],
	['text timeout after codec failure', '[语音] 晚点聊', [codec, new Error('调用超时')], 'unknown']
]) test(`Q1 ${label}: no further send or queue`, async t => {
	const count = outcomes.length;
	const { calls, queued, send } = fixture(t, outcomes);
	const res = await send(text);
	assert.equal(calls.length, count);
	assert.equal(res.errorKind, kind);
	assert.equal(res.sentCount, 0);
	assert.deepEqual(res.sentTexts, []);
	assert.deepEqual(queued, []);
});

test('Q1 codec and invalid quote: record only delivered text', async t => {
	const { calls, send } = fixture(t, [codec, invalid]);
	const res = await send('[语音] 晚点聊');
	assert.deepEqual(calls, [['record'], ['reply', 'text'], ['text']]);
	assert.deepEqual(res.sentTexts, ['晚点聊']);
});

test('Q1 local retry queues only the last attempted payload', async t => {
	const { queued, send } = fixture(t, [codec, invalid, new Error('未连接')]);
	const res = await send('[语音] 晚点聊');
	assert.equal(res.errorKind, 'retry');
	assert.deepEqual(queued[0].segs, [{ type: 'text', data: { text: '晚点聊' } }]);
	assert.equal(queued[0].text, '晚点聊');
});

for (const [label, text, rewrite] of [['no rewrite', red], ['empty rewrite', red, ''], ['failed rewrite', red, red],
	['speech cleanup', '[语音] 是不是[比心]不喜欢我了'],
	['directive removal', '是不是[表情包:笑]不喜欢我了']]) test(`Q5 ${label}: block before delivery`, async t => {
	const { gw, calls, flush } = fixture(t);
	const res = await flush(text, rewrite);
	assert.deepEqual(calls, []);
	assert.equal(res.blockedReason, 'S20');
	assert.equal(res.sentCount, 0);
	assert.deepEqual(res.sentTexts, []);
	assert.equal(gw.lastTurnByChannel.size, 0);
});

test('Q5 safe rewrite delivered and recorded instead of original', async t => {
	const { gw, flush } = fixture(t);
	const res = await flush(red, '你先忙吧');
	assert.equal(res.gated.retried, true);
	assert.deepEqual(res.sentTexts, ['你先忙吧']);
	assert.equal(gw.lastTurnByChannel.get('private:20002').replyText, '你先忙吧');
});

test('Q5 style failure alone is not a veto', async t => {
	const { flush } = fixture(t);
	const res = await flush('综上所述，回头聊');
	assert.equal(res.gated.passed, false);
	assert.ok(res.sentCount > 0);
});

test('Q5 explicit third-person quotation is not a direct guilt trip', async t => {
	const { flush } = fixture(t);
	const res = await flush('他刚才说“是不是不喜欢我了”，这更像是在给你压力');
	assert.ok(res.sentCount > 0);
});

test('Q5 partial delivery records only confirmed bubbles', async t => {
	const { gw, flush } = fixture(t, ['first', new Error('调用超时')]);
	const res = await flush('你先忙吧\n\n我去吃饭了');
	assert.equal(res.errorKind, 'unknown');
	assert.deepEqual(res.sentTexts, ['你先忙吧']);
	assert.equal(gw.lastTurnByChannel.get('private:20002').replyText, '你先忙吧');
});

test('QQ teardown after text delivery cancels the optional sticker without losing the receipt', async t => {
	const { gw, flush, calls } = fixture(t);
	let recorded = '';
	gw.stickerStore = { pickAutoSticker: () => ({ sticker: { id: 'wave' } }) };
	gw.sendStickerBubble = async () => { calls.push(['image']); return { sent: true }; };
	gw.delayFn = async () => {
		if (!calls.length) return;
		recorded = gw.db.prepare("SELECT content FROM event_ledger WHERE role='assistant'").get()?.content;
		gw.stop();
		gw.db.close();
	};
	const result = await flush('重试成功我回来啦');
	assert.equal(recorded, '重试成功我回来啦');
	assert.equal(result.sentCount, 1);
	assert.deepEqual(calls, [['text']]);
	assert.equal(gw.lastSentStickerByChannel.size, 0);
});

test('QQ teardown cancels pending text before transport and never queues a fallback', async t => {
	const { gw, calls, queued } = fixture(t);
	gw.delayFn = async () => { gw.stop(); gw.db.close(); };
	const res = await gw.sendBubbles('private:20002', '20002', ['等下再聊']);
	assert.equal(res.sentCount, 0);
	assert.deepEqual(calls, []);
	assert.deepEqual(queued, []);
});

test('QQ queued failures are returned to the caller without a second unobserved rejection', async t => {
	const { gw } = fixture(t);
	const id = 'private:20002';
	gw.buffers.set(id, {});
	gw._runFlushGenerate = async () => ({});
	gw._runFlushSend = async () => { throw new Error('expected send failure'); };
	await assert.rejects(gw.flushBatch(id), /expected send failure/);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(gw.channelSendChains.size, 0);
	assert.equal(gw.channelGenChains.size, 0);
});
