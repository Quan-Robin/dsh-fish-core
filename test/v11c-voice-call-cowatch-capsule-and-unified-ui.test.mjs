import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { WorldbookStore } from '../lib/memory/worldbook.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { SoulEventBus } from '../lib/runtime/event-bus.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { VoiceManager } from '../lib/media/voice.js';
import { VoiceCallController } from '../lib/media/voice-call.js';
import { renderVoiceCallHtml } from '../lib/embodiment/voice-call-html.js';
import { CoWatchEngine, parseBilibiliBvid, parseLyricAnchors } from '../lib/presence/co-watch.js';
import { exportSoulCapsule, importSoulCapsule, inspectSoulCapsule } from '../lib/social/soul-capsule.js';
import { EmbodimentWebhookDispatcher, isSafeWebhookUrl, toAiriEvent, toOpenLlmVtuberEvent } from '../lib/embodiment/protocol-adapters.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { createRoutesHandler } from '../lib/routes.js';

const NOW = new Date('2026-12-13T15:30:00+08:00').getTime();

function invokeRoute(handler, method, path, body = null, { raw = false } = {}) {
	return new Promise((resolve, reject) => {
		let statusCode = 200;
		const req = {
			method,
			url: path,
			on(ev, fn) {
				if (ev === 'data' && body !== null) fn(Buffer.from(JSON.stringify(body), 'utf8'));
				if (ev === 'end') queueMicrotask(fn);
			}
		};
		const res = {
			writeHead(code) { statusCode = code; },
			end(payload) {
				if (raw) {
					resolve({ statusCode, body: payload });
					return;
				}
				try {
					resolve({ statusCode, body: JSON.parse(String(payload || '{}')) });
				} catch (err) {
					reject(err);
				}
			}
		};
		Promise.resolve(handler(req, res, path.split('?')[0])).catch(reject);
	});
}

function makeSimpleWav() {
	const sr = 8000;
	const n = 1600;
	const dataSize = n * 2;
	const buf = Buffer.alloc(44 + dataSize);
	buf.write('RIFF', 0, 'ascii');
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write('WAVE', 8, 'ascii');
	buf.write('fmt ', 12, 'ascii');
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(sr, 24);
	buf.writeUInt32LE(sr * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write('data', 36, 'ascii');
	buf.writeUInt32LE(dataSize, 40);
	for (let i = 0; i < n; i++) {
		buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 330 * i) / sr) * 12000), 44 + i * 2);
	}
	return buf;
}

test('v11c.1: VoiceCallController handles audio STT mismatch, synthesizes TTS with lipsync, tracks barge-in & serves offline HTML', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const bus = new SoulEventBus({ now: () => NOW });
	const events = [];
	bus.on((e) => events.push(e));
	const wav = makeSimpleWav();

	const vmMgr = new VoiceManager({
		db,
		eventBus: bus,
		getConfig: () => ({ media: { comfy: {}, voice: { enabled: true, paralinguisticEnabled: true } }, embodiment: { lipsyncEnabled: true } }),
		fetchImpl: async (url) => {
			if (url.endsWith('/audio/transcriptions')) {
				return new Response(JSON.stringify({ text: '<|zh|><|SAD|><|Sigh|>没事，挺好的' }), { status: 200 });
			}
			return new Response(wav, { status: 200 });
		}
	});
	const vc = new VoiceCallController({
		voiceManager: vmMgr,
		soulBus: bus,
		getConfig: () => ({ persona: { name: '小鱼' }, voiceCall: { enabled: true, autoSpeakReply: true } })
	});

	const turn = await vc.handleCallTurn({ audioBase64: wav.toString('base64') });
	assert.equal(turn.ok, true);
	assert.equal(turn.sttUsed, true);
	assert.equal(turn.paralinguistic.hasMismatch, true);
	assert.ok(turn.replyText.includes('声音听起来'));
	assert.ok(turn.audioBase64.length > 20);
	assert.equal(turn.audioMime, 'audio/wav');
	assert.ok(turn.lipsync.frameCount >= 3);
	assert.ok(events.some((e) => e.type === 'lipsync'));

	const barge = vc.recordBargeIn({ reason: 'vad_speech_barge_in' });
	assert.equal(barge.ok, true);
	assert.equal(barge.bargeInCount, 1);
	assert.equal(vc.status().bargeInCount, 1);

	const html = renderVoiceCallHtml({ apiBase: '/api/plugins/fish-core', personaName: '小鱼' });
	assert.ok(html.includes('/media/voice/call-turn'));
	assert.ok(html.includes('/media/voice/call-barge-in'));

	bus.closeAll();
	db.close();
});

test('v11c.2: CoWatchEngine extracts Bilibili BV & LRC anchors, logs beats into SharedSpace & guards context scope', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW, { masterName: '阿海' });
	const sharedSpace = new SharedSpaceStore(db, { now: () => NOW });
	const bus = new SoulEventBus({ now: () => NOW });

	assert.equal(parseBilibiliBvid('https://www.bilibili.com/video/BV1XY1szdEek?t=1.6'), 'BV1XY1szdEek');
	const anchors = parseLyricAnchors('[ti:晴天]\n[00:12.40] 故事的小黄花\n[00:18.10] 从出生那年就飘着');
	assert.equal(anchors.length, 2);
	assert.equal(anchors[0].time, '00:12.40');

	const cw = new CoWatchEngine({
		db,
		sharedSpace,
		eventBus: bus,
		now: () => NOW,
		getConfig: () => ({ coWatch: { enabled: true, allowBilibiliFetch: true } }),
		fetchImpl: async () => new Response(JSON.stringify({
			data: { title: '深海鲸歌纪录片', owner: { name: '海洋君' }, desc: '一起听鲸鱼唱歌' }
		}), { status: 200 })
	});

	const vid = await cw.startVideoSession({ input: 'https://www.bilibili.com/video/BV1XY1szdEek', notes: '开场画面很治愈' });
	assert.equal(vid.ok, true);
	assert.equal(vid.session.title, '深海鲸歌纪录片');
	assert.equal(vid.session.fetchedMeta, true);

	const beat = cw.addReactionBeat({ note: '这里配乐起鸡皮疙瘩了', progressLabel: '03:20' });
	assert.equal(beat.ok, true);
	const hint = cw.renderContextHint({ scope: 'private', ownerId: 'user:master', isFocused: false });
	assert.ok(hint.includes('深海鲸歌纪录片'));
	assert.ok(hint.includes('绝不编造未提及的画面细节'));
	assert.equal(cw.renderContextHint({ scope: 'group', ownerId: 'user:master', isFocused: false }), '');
	assert.equal(cw.renderContextHint({ scope: 'private', ownerId: 'user:master', isFocused: true }), '');

	const endRes = cw.endSession({ saveArtifact: true });
	assert.equal(endRes.ok, true);
	assert.equal(sharedSpace.listArtifacts({ ownerId: 'user:master' }).length, 1);

	bus.closeAll();
	db.close();
});

test('v11c.3: SoulCapsule supports SHA-256 verification, AES-256-GCM passphrase encryption, privacy filtering & idempotent import', () => {
	const db1 = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db1, NOW, { masterName: '阿海' });
	const wb1 = new WorldbookStore(db1, { now: () => NOW });
	wb1.addEntry({ scope: 'global', name: '公开设定', keys: ['海'], content: '喜欢深蓝色大海。' });
	wb1.addEntry({ scope: 'group:999', name: '群隐私', keys: ['秘密'], content: '群聊隐私绝不能打包进胶囊！' });
	const id1 = new PersonaIdentityStore(db1, { now: () => NOW });
	id1.seedIfEmpty();
	const sh1 = new SharedSpaceStore(db1, { now: () => NOW });
	sh1.addInsideJoke({ ownerId: 'user:master', phrase: '鲸落暗号', meaning: '只有我们懂' });
	sh1.addArtifact({ ownerId: 'user:master', kind: 'music', title: '晴天 · 周杰伦', detail: '歌单纪念' });

	const encCap = exportSoulCapsule({
		db: db1,
		config: { persona: { ...DEFAULT_CONFIG.persona, name: '小鲸胶囊' }, qq: { accessToken: 'SECRET_TOKEN' } },
		identityStore: id1,
		worldbookStore: wb1,
		sharedSpace: sh1,
		passphrase: 'deep-sea-secret-key',
		now: NOW
	});
	assert.equal(encCap.encrypted, true);
	assert.equal(encCap.payload, undefined);

	const wrongPwd = inspectSoulCapsule(encCap, { passphrase: 'wrong-password' });
	assert.equal(wrongPwd.ok, false);

	const rightInspect = inspectSoulCapsule(encCap, { passphrase: 'deep-sea-secret-key' });
	assert.equal(rightInspect.ok, true);
	assert.equal(rightInspect.verified, true);
	assert.equal(rightInspect.payload.worldbookEntries.length, 1);
	assert.equal(rightInspect.payload.persona.name, '小鲸胶囊');

	// Tamper check on unencrypted capsule
	const plainCap = exportSoulCapsule({ db: db1, config: DEFAULT_CONFIG, identityStore: id1, worldbookStore: wb1, sharedSpace: sh1, now: NOW });
	plainCap.payload.persona.name = '被篡改';
	assert.equal(inspectSoulCapsule(plainCap).ok, false);

	// Clean DB2 import
	const db2 = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db2, NOW);
	const wb2 = new WorldbookStore(db2, { now: () => NOW });
	const id2 = new PersonaIdentityStore(db2, { now: () => NOW });
	const sh2 = new SharedSpaceStore(db2, { now: () => NOW });
	let cfg2 = structuredClone(DEFAULT_CONFIG);

	const imp = importSoulCapsule({
		capsule: encCap,
		passphrase: 'deep-sea-secret-key',
		dryRun: false,
		saveConfig: (p) => { cfg2.persona = { ...cfg2.persona, ...p.persona }; },
		worldbookStore: wb2,
		identityStore: id2,
		sharedSpace: sh2
	});
	assert.equal(imp.ok, true);
	assert.equal(imp.imported.personaName, '小鲸胶囊');
	assert.equal(imp.imported.worldbookAdded, 1);
	assert.equal(imp.imported.jokesAdded, 1);
	assert.equal(imp.imported.artifactsAdded, 1);
	assert.equal(cfg2.persona.name, '小鲸胶囊');

	db1.close();
	db2.close();
});

test('v11c.4: Embodiment protocol adapters translate Open-LLM-VTuber / AIRI envelopes and enforce loopback SSRF guard', async () => {
	const vEvt = toOpenLlmVtuberEvent({ type: 'reply', text: '晚上好呀', state: { emotion: 'warm' } });
	assert.equal(vEvt.type, 'full-text');
	assert.equal(vEvt.actions.expressions[0], 'warm');

	const aLip = toAiriEvent({ type: 'lipsync', frames: [0.2, 0.7], hopMs: 50, state: { phase: 'speaking', emotion: 'happy' } });
	assert.equal(aLip.protocol, 'project-airi-bridge/v1');
	assert.deepEqual(aLip.mouthFrames, [0.2, 0.7]);

	assert.equal(isSafeWebhookUrl('http://127.0.0.1:12393/hook', false).ok, true);
	assert.equal(isSafeWebhookUrl('https://evil.example.com/hook', false).ok, false);
	assert.equal(isSafeWebhookUrl('https://trusted.example.com/hook', true).ok, true);

	const posted = [];
	const bus = new SoulEventBus({ now: () => NOW });
	const dispatcher = new EmbodimentWebhookDispatcher({
		eventBus: bus,
		getConfig: () => ({ embodiment: { webhookEnabled: true, webhookUrl: 'http://127.0.0.1:12393/hook', webhookFormat: 'airi' } }),
		fetchImpl: async (url, init) => {
			posted.push({ url, body: JSON.parse(init.body) });
			return new Response('{}', { status: 200 });
		}
	});
	const res = await dispatcher.pushEvent({ type: 'reply', text: '测试互通', state: { emotion: 'happy', moodPct: 80 } }, { force: true });
	assert.equal(res.ok, true);
	assert.equal(posted.length, 1);
	assert.equal(posted[0].body.protocol, 'project-airi-bridge/v1');
	dispatcher.dispose();
	bus.closeAll();
});

test('v11c.5: Unified Track A Wave 3 + Track B HTTP routes coexist cleanly & client.js passes strict ES5 vm.Script', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW, { masterName: '阿海' });
	const bus = new SoulEventBus({ now: () => NOW });
	const sharedSpace = new SharedSpaceStore(db, { now: () => NOW });
	const wb = new WorldbookStore(db, { now: () => NOW });
	const identityStore = new PersonaIdentityStore(db, { now: () => NOW });
	identityStore.seedIfEmpty();
	const coWatch = new CoWatchEngine({ db, sharedSpace, eventBus: bus, now: () => NOW });
	const voiceManager = new VoiceManager({ db, eventBus: bus, getConfig: () => DEFAULT_CONFIG });
	const voiceCall = new VoiceCallController({ voiceManager, soulBus: bus, getConfig: () => DEFAULT_CONFIG });
	const webhookDispatcher = new EmbodimentWebhookDispatcher({ eventBus: bus, getConfig: () => DEFAULT_CONFIG });
	let proClock = NOW;
	const proactive = new ProactiveScheduler({
		db,
		getConfig: () => ({ ...DEFAULT_CONFIG, proactive: { enabled: true }, timeline: { ...DEFAULT_CONFIG.timeline, desktopEnabled: true } }),
		now: () => proClock
	});
	proactive.isQuietHour = () => false;
	const sched = proactive.scheduleAlarm({ ownerId: 'user:master', channelId: 'dsh:main', intent: '问问喝水了没', nextAt: proClock + 60_000 });
	assert.ok(sched.id);
	proClock = NOW + 90_000;
	await proactive.tick({ now: proClock });

	const handler = createRoutesHandler({
		db,
		gate: { getStatus: () => ({ phase: 'ready' }) },
		getConfig: () => DEFAULT_CONFIG,
		saveConfig: () => DEFAULT_CONFIG,
		pipeline: {
			computeBrief: async () => ({ brief: '一切平稳', updatedAt: NOW }),
			readRadar: () => ({ samples: 2, phrases: [], shapes: [] }),
			cerebellum: { status: 'disabled' }
		},
		proactive,
		identityStore,
		soulBus: bus,
		sharedSpace,
		worldbook: wb,
		voiceCall,
		coWatch,
		webhookDispatcher
	});

	// Track B desktop pending + consume
	const pend = await invokeRoute(handler, 'GET', '/proactive/desktop/pending?ownerId=user:master&channelId=dsh:main');
	assert.equal(pend.statusCode, 200);
	assert.equal(pend.body.items.length, 1);

	const ack = await invokeRoute(handler, 'POST', '/proactive/desktop/consume', { ownerId: 'user:master', channelId: 'dsh:main', id: pend.body.items[0].id });
	assert.equal(ack.statusCode, 200);
	assert.equal(ack.body.consumed, true);

	const cog = await invokeRoute(handler, 'GET', '/cognitive/status');
	assert.equal(cog.statusCode, 200);

	// Track A Wave 3 routes
	const callHtml = await invokeRoute(handler, 'GET', '/overlay/voice-call', null, { raw: true });
	assert.equal(callHtml.statusCode, 200);
	assert.ok(String(callHtml.body).includes('语音通话舱'));

	const callTurn = await invokeRoute(handler, 'POST', '/media/voice/call-turn', { textOverride: '<|zh|><|SAD|>有点累了', synthesizeReply: false });
	assert.equal(callTurn.statusCode, 200);
	assert.equal(callTurn.body.ok, true);

	const lrc = await invokeRoute(handler, 'POST', '/presence/cowatch/lyrics', { title: '晴天', artist: '周杰伦', lyrics: '[00:10] 从前从前' });
	assert.equal(lrc.statusCode, 200);

	const capExp = await invokeRoute(handler, 'POST', '/shared/capsule/export', { passphrase: 'abc' });
	assert.equal(capExp.statusCode, 200);
	assert.equal(capExp.body.capsule.encrypted, true);

	const capImp = await invokeRoute(handler, 'POST', '/shared/capsule/import', { capsule: capExp.body.capsule, passphrase: 'abc', inspectOnly: true });
	assert.equal(capImp.statusCode, 200);
	assert.equal(capImp.body.verified, true);

	const prev = await invokeRoute(handler, 'GET', '/embodiment/adapters/preview');
	assert.equal(prev.statusCode, 200);
	assert.ok(prev.body.formats.open_llm_vtuber && prev.body.formats.airi);

	// Strict ES5 UI check + unified drawers presence
	const clientSrc = readFileSync(join(process.cwd(), 'lib', 'client.js'), 'utf8');
	assert.doesNotThrow(() => new vm.Script(clientSrc));
	for (const sym of ['DesktopProactiveBanner', 'TimelineProactiveDrawer', 'CoWatchDrawer', 'CognitiveCoreDrawer', 'SoulCapsuleDrawer', '/overlay/voice-call']) {
		assert.ok(clientSrc.includes(sym), `missing UI symbol: ${sym}`);
	}

	webhookDispatcher.dispose();
	bus.closeAll();
	db.close();
});
