import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openDatabase, ensureMasterPerson, setKv } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { decodeWsFrames, encodeWsFrame, OneBotReverseWsChannel } from '../lib/channels/onebot-reverse-ws.js';
import { MilkyChannel, milkyMessageToOneBotEvent, oneBotSegmentsToMilky } from '../lib/channels/milky.js';
import { OfficialQqBotChannel, officialDispatchToOneBotEvent } from '../lib/channels/official-qq-bot.js';
import { QqBridgeChannel } from '../lib/channels/qq-bridge.js';
import { AffectEngine, computeMoodPct, moodTierOf, setPersonMood } from '../lib/affect/engine.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { SlangStore } from '../lib/dialogue/life-loop.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { addMemory } from '../lib/memory/store.js';
import { scoreSlop } from '../lib/expression/slop-gate.js';
import { compileDynamicContext } from '../lib/scene/compiler.js';

function maskClientFrame(opcode, text) {
	const payload = Buffer.from(text, 'utf8');
	const len = payload.length;
	const mask = randomBytes(4);
	let hdr;
	if (len < 126) {
		hdr = Buffer.allocUnsafe(6);
		hdr[0] = 0x80 | opcode;
		hdr[1] = 0x80 | len;
		mask.copy(hdr, 2);
	} else {
		hdr = Buffer.allocUnsafe(8);
		hdr[0] = 0x80 | opcode;
		hdr[1] = 0x80 | 126;
		hdr.writeUInt16BE(len, 2);
		mask.copy(hdr, 4);
	}
	const masked = Buffer.allocUnsafe(len);
	for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
	return Buffer.concat([hdr, masked]);
}

test('OneBotReverseWsChannel decodes RFC 6455 masked frames and serves live WS client RPC + inbound events', async () => {
	// 1. Frame encode/decode round-trip (short + 16-bit masked)
	const shortRaw = encodeWsFrame(0x1, Buffer.from('hello-onebot', 'utf8'));
	const decShort = decodeWsFrames(shortRaw);
	assert.equal(decShort.frames.length, 1);
	assert.equal(decShort.frames[0].payload.toString('utf8'), 'hello-onebot');

	const longMsg = 'a'.repeat(300);
	const maskedLong = maskClientFrame(0x1, longMsg);
	const decLong = decodeWsFrames(maskedLong);
	assert.equal(decLong.frames.length, 1);
	assert.equal(decLong.frames[0].payload.toString('utf8'), longMsg);

	// 2. Live loopback WS handshake with token auth
	const inbound = [];
	const rev = new OneBotReverseWsChannel({
		getConfig: () => ({ enabled: true, reverseWsHost: '127.0.0.1', reverseWsPort: 0, reverseWsPath: '/ob/ws', accessToken: 'rev-secret' }),
		onEvent: (ev) => inbound.push(ev)
	});
	rev.start();
	await new Promise((r) => setTimeout(r, 80));
	const port = rev.boundPort;
	assert.ok(port > 0, 'reverse ws server should bind ephemeral port');

	const client = new globalThis.WebSocket(`ws://127.0.0.1:${port}/ob/ws?access_token=rev-secret`);
	const sentFrames = [];
	await new Promise((resolve, reject) => {
		client.onopen = resolve;
		client.onerror = reject;
	});
	client.onmessage = (ev) => {
		const frame = JSON.parse(String(ev.data));
		sentFrames.push(frame);
		if (frame.action === 'get_login_info') {
			client.send(JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { user_id: '880099', nickname: '小鱼' } }));
		} else if (frame.action === 'get_friend_list') {
			client.send(JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: [{ user_id: '100001' }] }));
		} else if (frame.action === 'send_group_msg') {
			client.send(JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { message_id: 'g-555' } }));
		}
	};

	await new Promise((r) => setTimeout(r, 120));
	assert.equal(rev.connected, true);
	assert.equal(rev.selfId, '880099');

	const sentId = await rev.send('group:7788', [{ type: 'text', data: { text: '你好呀' } }]);
	assert.equal(sentId, 'g-555');

	client.send(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: '7788', user_id: '100001', message_id: 'm1', message: [{ type: 'text', data: { text: '在吗' } }] }));
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(inbound.length, 1);
	assert.equal(inbound[0].user_id, '100001');

	client.close();
	rev.stop();
});

test('MilkyChannel and OfficialQqBotChannel normalize events & send outbound messages cleanly', async () => {
	// 1. Milky translation & transport
	const milkyOb = milkyMessageToOneBotEvent({
		event_type: 'message_receive',
		data: {
			message_scene: 'group',
			peer_id: 9988,
			sender_id: 123456,
			message_seq: 77,
			group_member: { card: '阿林' },
			segments: [{ type: 'mention', data: { user_id: 99999 } }, { type: 'text', data: { text: ' 吃啥' } }]
		}
	}, { selfId: '99999' });
	assert.equal(milkyOb.message_type, 'group');
	assert.equal(milkyOb.group_id, '9988');
	assert.equal(milkyOb.sender.card, '阿林');
	assert.equal(milkyOb.message[0].type, 'at');

	const convSegs = oneBotSegmentsToMilky([{ type: 'reply', data: { id: '77' } }, { type: 'text', data: { text: '吃面' } }]);
	assert.equal(convSegs[0].type, 'reply');
	assert.equal(convSegs[0].data.message_seq, 77);

	const milkyCalls = [];
	const milkyCh = new MilkyChannel({
		getConfig: () => ({ enabled: true, milkyBaseUrl: 'http://127.0.0.1:3000', accessToken: 'mtok' }),
		WebSocketImpl: class FakeWs {
			constructor() { queueMicrotask(() => this.onopen?.()); }
			close() {}
		},
		fetchImpl: async (url, opts) => {
			milkyCalls.push({ url, body: JSON.parse(opts.body) });
			const action = url.split('/').pop();
			if (action === 'get_login_info') return new Response(JSON.stringify({ retcode: 0, data: { uin: 99999, nickname: '小鱼' } }));
			if (action === 'get_friend_list') return new Response(JSON.stringify({ retcode: 0, data: { friends: [] } }));
			return new Response(JSON.stringify({ retcode: 0, data: { message_seq: 888 } }));
		}
	});
	milkyCh.start();
	await new Promise((r) => setTimeout(r, 40));
	const mSeq = await milkyCh.send('private:123456', [{ type: 'text', data: { text: '收到' } }]);
	assert.equal(mSeq, '888');
	assert.ok(milkyCalls.some((c) => c.url.endsWith('/api/send_private_message')));
	milkyCh.stop();

	// 2. Official QQ Bot API v2
	const offEv = officialDispatchToOneBotEvent('GROUP_AT_MESSAGE_CREATE', {
		id: 'off-msg-1',
		group_openid: 'GRP_OPEN_1',
		content: ' /你好',
		author: { member_openid: 'USR_OPEN_1' }
	}, { selfId: 'BOT_1' });
	assert.equal(offEv.message_type, 'group');
	assert.equal(offEv.message[0].type, 'at');
	assert.equal(offEv.message[1].data.text, '你好');

	const offReqs = [];
	const offEvents = [];
	const offCh = new OfficialQqBotChannel({
		getConfig: () => ({ enabled: true, officialAppId: 'app1', officialClientSecret: 'sec1' }),
		onEvent: (e) => offEvents.push(e),
		fetchImpl: async (url, opts) => {
			offReqs.push({ url, body: opts?.body ? JSON.parse(opts.body) : null });
			if (url.includes('getAppAccessToken')) return new Response(JSON.stringify({ access_token: 'qqtok', expires_in: 7200 }));
			if (url.endsWith('/gateway')) return new Response(JSON.stringify({ url: 'wss://mock.qq.gateway' }));
			return new Response(JSON.stringify({ id: 'sent-off-1' }));
		},
		WebSocketImpl: class FakeOfficialWs {
			constructor() {
				queueMicrotask(() => {
					this.onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) });
				});
			}
			send(raw) {
				const p = JSON.parse(raw);
				if (p.op === 2) {
					queueMicrotask(() => {
						this.onmessage?.({ data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 's-1', user: { id: 'BOT_1', username: '官方小鱼' } } }) });
						this.onmessage?.({ data: JSON.stringify({ op: 0, s: 2, t: 'GROUP_AT_MESSAGE_CREATE', d: { id: 'm-ref-9', group_openid: 'G1', content: '早呀', author: { member_openid: 'U1' } } }) });
					});
				}
			}
			close() {}
		}
	});
	offCh.start();
	await new Promise((r) => setTimeout(r, 60));
	assert.equal(offCh.connected, true);
	assert.equal(offEvents.length, 1);
	const offSentId = await offCh.send('group:G1', [{ type: 'text', data: { text: '早安呀' } }]);
	assert.equal(offSentId, 'sent-off-1');
	assert.equal(offReqs.find((r) => r.url.includes('/v2/groups/G1/messages')).body.msg_id, 'm-ref-9');
	offCh.stop();
});

test('QqBridgeChannel applies risk profiles and hot-swaps primary -> backup -> primary failover', async () => {
	let cfg = {
		enabled: true,
		backend: 'onebot_ws',
		riskProfile: 'protocol_strict',
		wsUrl: 'ws://127.0.0.1:3999',
		backupEnabled: true,
		backupBackend: 'official_bot',
		officialAppId: 'app1',
		officialClientSecret: 'sec1'
	};
	const bridge = new QqBridgeChannel({
		getConfig: () => cfg,
		WebSocketImpl: class StubWs { close() {} },
		fetchImpl: async () => new Response(JSON.stringify({ id: 'bak-msg-1' }))
	});

	let primSendCount = 0;
	let bakSendCount = 0;
	bridge.primary.connected = true;
	bridge.primary.send = async () => { primSendCount += 1; return 'prim-1'; };
	bridge.primary.setTyping = async () => true;
	bridge.primary.sendPoke = async () => true;

	// protocol_strict blocks setTyping and sendPoke while keeping send() operational
	assert.equal(await bridge.setTyping('100001'), false);
	assert.equal(await bridge.sendPoke('100001'), false);
	assert.equal(await bridge.send('private:100001', [{ type: 'text', data: { text: 'hi' } }]), 'prim-1');
	assert.equal(primSendCount, 1);

	// Failover promotion routes sends to backup, then restores primary when reconnected
	bridge.primary.connected = false;
	bridge.backup.start = () => { bridge.backup.connected = true; };
	bridge.backup.stop = () => { bridge.backup.connected = false; };
	bridge.backup.send = async () => { bakSendCount += 1; return 'bak-1'; };

	assert.equal(bridge.switchToBackup(), true);
	assert.equal(bridge.status().activeRole, 'backup');
	assert.equal(bridge.status().failoverCount, 1);
	assert.equal(await bridge.send('private:100001', [{ type: 'text', data: { text: 'backup' } }]), 'bak-1');
	assert.equal(bakSendCount, 1);

	bridge.primary.connected = true;
	assert.equal(bridge.switchToPrimary(), true);
	assert.equal(bridge.status().activeRole, 'primary');
});

test('Mood percentage (moodPct) + setPersonMood + S15 three-part fish-slop detector + v41f->v4p private style sync without leaking group memories', async () => {
	// 1. Mood percentage & numeric-free directives
	const crisisPct = computeMoodPct({ valence: 0.05, tension: 0.2, crisis: true });
	assert.ok(crisisPct <= 18);
	assert.equal(moodTierOf(90).tier, 'high');
	assert.equal(moodTierOf(15).tier, 'low');

	const db = openDatabase({ filePath: ':memory:' });
	const nowTs = new Date('2026-06-05T18:00:00').getTime();
	const cfg = structuredClone(DEFAULT_CONFIG);

	try {
		ensureMasterPerson(db, nowTs, { masterName: '主人', masterQqUin: '100001' });
		const savedMood = setPersonMood(db, 'user:master', { moodPct: 20, now: nowTs });
		assert.equal(savedMood.moodPct, 20);
		assert.equal(savedMood.moodTier, '低落敏感');

		const affect = new AffectEngine(db, { now: () => nowTs + 60_000 });
		const stepRes = affect.step({ text: '今天天气怎么样', ownerId: 'user:master', relationStage: 'close', affinity: 0.9 });
		assert.ok(Number.isInteger(stepRes.state.moodPct));
		assert.ok(!/\d/.test(stepRes.directives), `directives must never expose digits/percentages: ${stepRes.directives}`);

		// 2. S15 three-part 鱼八股 detection (BV1XY1szdEek pattern) vs natural concrete chat
		const threePartSlop = '听着就挺烦的，我理解你现在很不好受。不过没关系，你可以先喝杯温水缓一缓，然后再把难点拆成小块一个个看。要不要先和我说说今天卡在哪一道题了？';
		const slopEval = scoreSlop(threePartSlop, { scene: 'casual_chat', userLength: 10 });
		assert.equal(slopEval.pass, false);
		assert.ok(slopEval.hits.some((h) => h.code === 'S15'));

		const concreteHuman = '又卡在阅读那块了？这玩意最烦人的就是时间根本不够用，写到后面直接眼神发直';
		assert.equal(scoreSlop(concreteHuman, { scene: 'casual_chat', userLength: 10 }).pass, true);

		// 3. v41f -> v4p private sync: shares group human voice samples/expressions/slang WITHOUT leaking group memory_atoms
		setKv(db, 'learning.samples.group:9001', [{ text: '写到后面直接眼神发直好吧', verified: true, at: nowTs }], nowTs);
		setKv(db, 'learning.expr.group:9001', [{ situation: '考试或加班卡住了', style: '先骂两句出出气再慢慢啃', count: 3 }], nowTs);
		new SlangStore(db, { now: () => nowTs }).learn({ scope: 'group:9001', term: '水灵灵', meaning: '顺溜发生' });
		new SlangStore(db, { now: () => nowTs }).learn({ scope: 'group:9001', term: '水灵灵', meaning: '顺溜发生' });
		addMemory(db, { ownerId: 'group:9001', scope: 'group', groupId: '9001', kind: 'event', content: '群友隐私秘密代号XYZZY999', now: nowTs });

		const pipeline = new DialoguePipeline({
			db,
			affect,
			router: new ModelRouter(() => cfg),
			usage: new UsageTracker(db),
			embedder: { isEnabled: () => false },
			worker: { enqueueRealtime() {} },
			getConfig: () => cfg,
			now: () => nowTs
		});

		const v4pTurn = await pipeline.prepareTurn({
			ownerId: 'user:master',
			speakerName: '主人',
			scope: 'private',
			channel: 'qq_private',
			text: '我四级又卡住了好烦'
		});
		assert.equal(v4pTurn.route.model, 'deepseek-v4-pro');
		assert.ok(v4pTurn.dynamicContext.includes('写到后面直接眼神发直好吧'), 'v4p private turn should receive anonymized v41f group samples');
		assert.ok(v4pTurn.dynamicContext.includes('先骂两句出出气再慢慢啃'), 'v4p private turn should receive group natural expressions');
		assert.ok(v4pTurn.dynamicContext.includes('水灵灵'), 'v4p private turn should receive high-freq group slang');
		assert.ok(!v4pTurn.dynamicContext.includes('XYZZY999'), 'v4p private turn MUST NEVER leak group memory_atoms');
		assert.ok(!v4pTurn.dynamicContext.includes('[本轮篇幅形状]'), 'private casual_chat should not force rigid shape cage');

		const directCompile = compileDynamicContext({
			speakerName: '主人',
			channelLabel: 'DSH对话',
			relationStage: 'close',
			sceneFrame: { scene: 'casual_chat', shape: 'single_short', shapeInstruction: '旧限制' },
			groupSamples: ['刚才风好大'],
			isGroup: false
		});
		assert.ok(directCompile.includes('近期群聊学到的自然口语语感参考'));
		assert.ok(!directCompile.includes('[本轮篇幅形状]'));
	} finally {
		db.close();
	}
});
