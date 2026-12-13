import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AmbientPresenceEngine, parseSmtcJson } from '../lib/presence/ambient.js';
import { buildExpressiveTtsDirective, parseSenseVoiceTags } from '../lib/media/paralinguistic.js';
import { VoiceManager } from '../lib/media/voice.js';
import { SoulEventBus } from '../lib/runtime/event-bus.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { createRoutesHandler } from '../lib/routes.js';

const NOW = new Date('2026-12-13T11:30:00+08:00').getTime();

function invokeRoute(handler, method, path, body = null) {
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
			end(raw) {
				try {
					resolve({ statusCode, body: JSON.parse(String(raw || '{}')) });
				} catch (err) {
					reject(err);
				}
			}
		};
		Promise.resolve(handler(req, res, path.split('?')[0])).catch(reject);
	});
}

test('v11.1: AmbientPresenceEngine parses SMTC media, records sustained track into SharedSpace with cooldown, and avoids hallucinated experience claims', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW);
	let clock = NOW;
	const sharedSpace = new SharedSpaceStore(db, { now: () => clock });
	const bus = new SoulEventBus({ now: () => clock });

	const parsed = parseSmtcJson('{"app":"cloudmusic.exe","title":"深海来信","artist":"鲸落","album":"潮汐","status":"Playing"}');
	assert.equal(parsed.ok, true);
	assert.equal(parsed.playing, true);
	assert.equal(parsed.displayTitle, '鲸落 - 深海来信');

	let trackCalls = 0;
	const amb = new AmbientPresenceEngine({
		db,
		getConfig: () => ({ presence: { enabled: true, smtcEnabled: true, workflowEnabled: true, autoRecordMusic: true } }),
		probeSmtcFn: async () => {
			trackCalls += 1;
			return parseSmtcJson('{"app":"qqmusic.exe","title":"夜风里的小店","artist":"林鹿","album":"晚霞电台","status":"Playing"}');
		},
		sharedSpace,
		eventBus: bus,
		now: () => clock
	});

	// First probe sees track (<45s) -> emits ambient event, waits for sustained listen
	const r1 = await amb.probeMedia();
	assert.equal(r1.ok, true);
	assert.equal(r1.active, true);
	assert.equal(sharedSpace.listArtifacts({ ownerId: 'user:master', kind: 'music' }).length, 0);

	// 50s later, sustained listen records deduplicated music artifact
	clock += 50_000;
	const r2 = await amb.probeMedia();
	assert.equal(r2.ok, true);
	assert.equal(trackCalls, 2);
	const musicArts = sharedSpace.listArtifacts({ ownerId: 'user:master', kind: 'music' });
	assert.equal(musicArts.length, 1);
	assert.equal(musicArts[0].title, '林鹿 - 夜风里的小店');

	// Workflow tracking + strict honesty hint boundaries
	amb.recordWorkflowEvent({ kind: 'turn_start' });
	clock += 35 * 60_000;
	amb.recordWorkflowEvent({ kind: 'tool_error', detail: 'vitest fail' });
	amb.recordWorkflowEvent({ kind: 'tool_error', detail: 'type fail' });
	clock = NOW + 55_000;
	const r3 = await amb.probeMedia();
	assert.equal(r3.ok, true);
	const hint = amb.renderContextHint({ scope: 'private', ownerId: 'user:master', isFocused: false, now: clock });
	assert.ok(hint.includes('[此刻共处感知]'));
	assert.ok(hint.includes('未听旋律/未看画面'));
	assert.equal(amb.renderContextHint({ scope: 'group', ownerId: 'user:master', isFocused: false, now: clock }), '');
	assert.equal(amb.renderContextHint({ scope: 'private', ownerId: 'user:qq_20001', isFocused: false, now: clock }), '');
	assert.equal(amb.renderContextHint({ scope: 'private', ownerId: 'user:master', isFocused: true, now: clock }), '');

	bus.closeAll();
	db.close();
});

test('v11.2: SenseVoice paralinguistic mismatch detection & CosyVoice 3 / IndexTTS2 expressive synthesis directives preserve neutral compatibility', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const sad = parseSenseVoiceTags('<|zh|><|SAD|><|Sigh|>没事，挺好的');
	assert.equal(sad.cleanText, '没事，挺好的');
	assert.equal(sad.emotion, 'SAD');
	assert.deepEqual(sad.events, ['Sigh']);
	assert.equal(sad.hasMismatch, true);

	const neutral = parseSenseVoiceTags('<|zh|>你好呀');
	assert.equal(neutral.cleanText, '你好呀');
	assert.equal(neutral.hasMismatch, false);

	const cosy = buildExpressiveTtsDirective({ affectState: { emotion: 'pouty' }, ttsEngine: 'cosyvoice3' });
	assert.ok(cosy.instruct_text && cosy.instruct_text.includes('傲娇'));
	const idx2 = buildExpressiveTtsDirective({ affectState: { emotion: 'teasing' }, ttsEngine: 'indextts2' });
	assert.ok(idx2.emo_text && idx2.emo_alpha > 0.5);

	const capturedBodies = [];
	let sttRaw = '<|zh|><|SAD|><|Sigh|>没事，挺好的';
	const vmMgr = new VoiceManager({
		db,
		getConfig: () => ({ media: { comfy: {}, voice: { enabled: true, ttsEngine: 'cosyvoice3', paralinguisticEnabled: true } } }),
		fetchImpl: async (url, init) => {
			if (url.endsWith('/audio/speech')) {
				capturedBodies.push(JSON.parse(init.body));
				return new Response(Buffer.from('ID3mockaudio'), { status: 200 });
			}
			return new Response(JSON.stringify({ text: sttRaw }), { status: 200 });
		}
	});
	vmMgr.setCurrentAffectContext({ affectState: { emotion: 'teasing' }, scene: 'teasing' });
	const audio = await vmMgr.synthesize('才没有想你呢');
	assert.ok(audio);
	assert.ok(capturedBodies[0].instruct_text.includes('俏皮'));

	const richOut = await vmMgr.transcribe(Buffer.from('ID3mock'));
	assert.ok(richOut.startsWith('[语音神态：低落 · 叹气（文字表面平静但声音偏低落/带叹气）] 没事，挺好的'));

	sttRaw = '<|zh|>你好呀';
	const neutralOut = await vmMgr.transcribe(Buffer.from('ID3mock'));
	assert.equal(neutralOut, '你好呀');
	db.close();
});

test('v11.3: SoulEventBus SSE streaming, SharedSpace CRUD/isolation/coplay & Track A routes + ES5 client check', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW);
	let liveCfg = structuredClone(DEFAULT_CONFIG);
	const saveConfig = (patch) => {
		if (patch.presence) liveCfg.presence = { ...liveCfg.presence, ...patch.presence };
		if (patch.sharedSpace) liveCfg.sharedSpace = { ...liveCfg.sharedSpace, ...patch.sharedSpace };
		if (patch.media?.voice) liveCfg.media.voice = { ...liveCfg.media.voice, ...patch.media.voice };
		return liveCfg;
	};

	const bus = new SoulEventBus({ now: () => NOW });
	const sharedSpace = new SharedSpaceStore(db, { now: () => NOW });
	const ambientPresence = new AmbientPresenceEngine({
		db,
		getConfig: () => liveCfg,
		probeSmtcFn: async () => parseSmtcJson('{"app":"cloudmusic.exe","title":"潮汐声声","artist":"鲸鱼电台","status":"Playing"}'),
		sharedSpace,
		eventBus: bus,
		now: () => NOW
	});

	const handler = createRoutesHandler({
		db,
		gate: { state: { phase: 'ready' } },
		getConfig: () => liveCfg,
		saveConfig,
		pipeline: null,
		usage: { summary: () => ({ cacheHitRate: 0, totalCostCny: 0 }) },
		embedder: null,
		ambientPresence,
		soulBus: bus,
		sharedSpace
	});

	// SSE subscribe test via lightweight req/res
	const sseChunks = [];
	const reqSse = new EventEmitter();
	reqSse.method = 'GET';
	reqSse.url = '/events/stream';
	const resSse = {
		headers: null,
		status: 0,
		writeHead(code, headers) { this.status = code; this.headers = headers; },
		write(chunk) { sseChunks.push(String(chunk)); },
		end() {}
	};
	await handler(reqSse, resSse, '/events/stream');
	assert.equal(resSse.status, 200);
	assert.equal(bus.subscriberCount(), 1);

	const emitRes = await invokeRoute(handler, 'POST', '/events/emit', {
		type: 'reply',
		payload: { phase: 'speaking', emotion: 'warm', moodPct: 78, text: '海底气泡冒泡啦' }
	});
	assert.equal(emitRes.statusCode, 200);
	assert.ok(sseChunks.some((c) => c.includes('event: snapshot')));
	assert.ok(sseChunks.some((c) => c.includes('海底气泡冒泡啦')));
	reqSse.emit('close');
	assert.equal(bus.subscriberCount(), 0);

	// Shared space routes + owner isolation
	const j1 = await invokeRoute(handler, 'POST', '/shared/inside-jokes', { ownerId: 'user:master', phrase: '柠檬大巴', meaning: '一起通宵改 bug 的暗号' });
	assert.equal(j1.statusCode, 200);
	assert.equal(sharedSpace.matchInsideJoke({ ownerId: 'user:master', text: '今晚又坐柠檬大巴了', now: NOW })?.phrase, '柠檬大巴');
	assert.equal(sharedSpace.matchInsideJoke({ ownerId: 'user:qq_999', text: '今晚又坐柠檬大巴了', now: NOW }), null);
	sharedSpace.noteInsideJokeUsed(j1.body.id, NOW);
	assert.equal(sharedSpace.matchInsideJoke({ ownerId: 'user:master', text: '柠檬大巴', now: NOW + 1000 }), null);

	const playStart = await invokeRoute(handler, 'POST', '/shared/coplay/start', { gameType: 'turtle_soup', customTopic: '灯塔密室' });
	assert.equal(playStart.statusCode, 200);
	const playEnd = await invokeRoute(handler, 'POST', '/shared/coplay/end', { summary: '猜出真相啦', saveArtifact: true });
	assert.equal(playEnd.statusCode, 200);
	assert.ok(playEnd.body.artifact.id);

	const ov = await invokeRoute(handler, 'GET', '/shared/overview');
	assert.equal(ov.statusCode, 200);
	assert.equal(ov.body.insideJokes.length, 1);
	assert.equal(ov.body.artifacts.length, 1);

	const pinRes = await invokeRoute(handler, 'POST', `/shared/artifacts/${playEnd.body.artifact.id}/pin`, {});
	assert.equal(pinRes.statusCode, 200);
	assert.equal(pinRes.body.pinned, true);

	const probeRes = await invokeRoute(handler, 'POST', '/presence/probe', {});
	assert.equal(probeRes.statusCode, 200);
	assert.equal(probeRes.body.active, true);

	const svRes = await invokeRoute(handler, 'POST', '/media/paralinguistic/analyze', { rawText: '<|zh|><|SAD|><|Sigh|>我没事' });
	assert.equal(svRes.statusCode, 200);
	assert.equal(svRes.body.hasMismatch, true);

	const cfgRes = await invokeRoute(handler, 'POST', '/config', {
		presence: { smtcEnabled: true },
		media: { voice: { ttsEngine: 'cosyvoice3', paralinguisticEnabled: false } }
	});
	assert.equal(cfgRes.statusCode, 200);
	assert.equal(liveCfg.presence.smtcEnabled, true);
	assert.equal(liveCfg.media.voice.ttsEngine, 'cosyvoice3');
	assert.equal(liveCfg.media.voice.paralinguisticEnabled, false);

	// Client ES5 validation
	const clientSrc = readFileSync(join(process.cwd(), 'lib', 'client.js'), 'utf8');
	new vm.Script(clientSrc);

	bus.closeAll();
	db.close();
});
