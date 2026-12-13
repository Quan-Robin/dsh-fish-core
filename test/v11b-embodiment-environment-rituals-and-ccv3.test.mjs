import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase, ensureMasterPerson, getKv, setKv } from '../lib/memory/db.js';
import { recordEvent } from '../lib/memory/store.js';
import { reconcilePersonRelation } from '../lib/affect/engine.js';
import { WorldbookStore } from '../lib/memory/worldbook.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { SoulEventBus } from '../lib/runtime/event-bus.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { VoiceManager } from '../lib/media/voice.js';
import { computeDayPhase, computeSolarTerm, EnvironmentSenseEngine } from '../lib/presence/environment.js';
import { estimateTextProsodyEnvelope, extractLipSyncEnvelope, extractWavRmsEnvelope } from '../lib/media/audio-envelope.js';
import { buildVtsRequest, VTubeStudioBridge } from '../lib/embodiment/vts-bridge.js';
import { renderPetOverlayHtml } from '../lib/embodiment/overlay-html.js';
import { CoplayRitualEngine } from '../lib/social/coplay-rituals.js';
import { buildRelationshipChronicle, renderKeepsakeCardHtml, renderKeepsakeCardSvg } from '../lib/social/keepsake.js';
import { applyCcv3Import, crc32, exportPersonaToCcv3, exportPersonaToCcv3Png, extractPngTextChunks, parseCcv3Payload } from '../lib/persona/ccv3-codec.js';
import { createRoutesHandler } from '../lib/routes.js';

const NOW = new Date('2026-12-22T17:15:00+08:00').getTime();

function invokeRoute(handler, method, path, body = null, { raw = false } = {}) {
	return new Promise((resolve, reject) => {
		let statusCode = 200;
		let headers = {};
		const req = {
			method,
			url: path,
			on(ev, fn) {
				if (ev === 'data' && body !== null) fn(Buffer.from(JSON.stringify(body), 'utf8'));
				if (ev === 'end') queueMicrotask(fn);
			}
		};
		const res = {
			writeHead(code, hdrs = {}) {
				statusCode = code;
				headers = hdrs;
			},
			end(payload) {
				if (raw) {
					resolve({ statusCode, headers, body: payload });
					return;
				}
				try {
					resolve({ statusCode, headers, body: JSON.parse(String(payload || '{}')) });
				} catch (err) {
					reject(err);
				}
			}
		};
		Promise.resolve(handler(req, res, path.split('?')[0])).catch(reject);
	});
}

function makeTestWavPcm16({ sampleRate = 8000, durationMs = 200, amplitude = 16000 } = {}) {
	const numSamples = Math.floor((sampleRate * durationMs) / 1000);
	const dataSize = numSamples * 2;
	const buf = Buffer.alloc(44 + dataSize);
	buf.write('RIFF', 0, 'ascii');
	buf.writeUInt32LE(36 + dataSize, 4);
	buf.write('WAVE', 8, 'ascii');
	buf.write('fmt ', 12, 'ascii');
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(sampleRate * 2, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write('data', 36, 'ascii');
	buf.writeUInt32LE(dataSize, 40);
	for (let i = 0; i < numSamples; i++) {
		const env = i < numSamples / 2 ? 1.0 : 0.2;
		const val = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude * env);
		buf.writeInt16LE(val, 44 + i * 2);
	}
	return buf;
}

test('v11b.1: EnvironmentSenseEngine computes 24 solar terms, Open-Meteo weather + temp drop alert & private-only hints', async () => {
	const solstice = computeSolarTerm(new Date('2026-12-22T10:00:00+08:00'));
	assert.equal(solstice.current, '冬至');
	assert.equal(solstice.isExactDay, true);

	const summer = computeSolarTerm(new Date('2026-06-21T12:00:00+08:00'));
	assert.equal(summer.current, '夏至');
	assert.equal(summer.season, '夏');

	const golden = computeDayPhase(new Date('2026-12-22T17:10:00+08:00'), '2026-12-22T06:50', '2026-12-22T17:00');
	assert.equal(golden, 'golden_hour');

	const db = openDatabase({ filePath: ':memory:' });
	const bus = new SoulEventBus({ now: () => NOW });
	const busEvents = [];
	bus.on((e) => busEvents.push(e));

	let clock = NOW;
	let mockTemp = 18.0;
	let mockCode = 61;
	const env = new EnvironmentSenseEngine({
		db,
		eventBus: bus,
		now: () => clock,
		getConfig: () => ({
			presence: { enabled: true, weatherEnabled: true, weatherCity: '上海', solarTermsEnabled: true, weatherCacheMin: 30 }
		}),
		fetchImpl: async () => new Response(JSON.stringify({
			current: { temperature_2m: mockTemp, apparent_temperature: mockTemp - 1.5, weather_code: mockCode, precipitation: 1.2, wind_speed_10m: 14 },
			daily: { sunrise: ['2026-12-22T06:50'], sunset: ['2026-12-22T17:02'] }
		}), { status: 200 })
	});

	const r1 = await env.refreshWeather({ force: true });
	assert.equal(r1.ok, true);
	assert.equal(r1.weather.city, '上海');
	assert.equal(r1.weather.label, '小雨');
	assert.equal(r1.weather.ambiance, 'rain');
	assert.equal(busEvents.some((e) => e.type === 'environment' && e.city === '上海'), true);

	// 骤降温检测 (>=5C)
	clock += 45 * 60_000;
	mockTemp = 11.5;
	mockCode = 63;
	const r2 = await env.refreshWeather({ force: true });
	assert.equal(r2.ok, true);
	assert.equal(r2.weather.tempDropAlert, true);
	assert.ok(r2.weather.tempDropC >= 6);

	const hint = env.renderContextHint({ scope: 'private', ownerId: 'user:master', isFocused: false, now: clock });
	assert.ok(hint.includes('冬至'));
	assert.ok(hint.includes('上海天气预报：中雨'));
	assert.ok(hint.includes('严禁假装自己亲眼看见窗外实景'));
	assert.equal(env.renderContextHint({ scope: 'group', ownerId: 'user:master', isFocused: false, now: clock }), '');
	assert.equal(env.renderContextHint({ scope: 'private', ownerId: 'user:qq_20002', isFocused: false, now: clock }), '');
	assert.equal(env.renderContextHint({ scope: 'private', ownerId: 'user:master', isFocused: true, now: clock }), '');

	bus.closeAll();
	db.close();
});

test('v11b.2: extractLipSyncEnvelope parses PCM16 WAV RMS, falls back to Chinese prosody, and VoiceManager emits lipsync onto SoulEventBus', async () => {
	const wavBytes = makeTestWavPcm16({ durationMs: 250 });
	const rms = extractWavRmsEnvelope(wavBytes, { hopMs: 50 });
	assert.ok(rms);
	assert.equal(rms.source, 'wav_rms');
	assert.ok(rms.frameCount >= 4);
	assert.ok(rms.frames[0] > rms.frames[rms.frames.length - 1]);

	const prosody = estimateTextProsodyEnvelope('今晚月亮好亮，你要不要一起去散步？', { hopMs: 50 });
	assert.equal(prosody.source, 'text_prosody');
	assert.ok(prosody.frameCount > 10);

	const db = openDatabase({ filePath: ':memory:' });
	const bus = new SoulEventBus({ now: () => NOW });
	const captured = [];
	bus.on((evt) => captured.push(evt));

	const vmMgr = new VoiceManager({
		db,
		eventBus: bus,
		getConfig: () => ({ media: { comfy: {}, voice: { enabled: true } }, embodiment: { lipsyncEnabled: true } }),
		fetchImpl: async () => new Response(wavBytes, { status: 200 })
	});
	const audio = await vmMgr.synthesize('晚安，明天见！');
	assert.ok(audio);
	const lipEvt = captured.find((e) => e.type === 'lipsync');
	assert.ok(lipEvt);
	assert.equal(lipEvt.source, 'wav_rms');
	assert.ok(Array.isArray(lipEvt.frames) && lipEvt.frames.length >= 4);

	bus.closeAll();
	db.close();
});

test('v11b.3: VTubeStudioBridge completes mock WS token/auth handshake, drives emotions/lipsync, and overlay HTML serves offline', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const bus = new SoulEventBus({ now: () => NOW });
	const reqPayload = buildVtsRequest('AuthenticationTokenRequest', { pluginName: 'dsh-fish-core' }, 'req_1');
	assert.equal(reqPayload.apiName, 'VTubeStudioPublicAPI');
	assert.equal(reqPayload.apiVersion, '1.0');

	const sentFrames = [];
	let fakeWs = null;
	const bridge = new VTubeStudioBridge({
		db,
		eventBus: bus,
		getConfig: () => ({ embodiment: { vtsEnabled: true, vtsUrl: 'ws://127.0.0.1:8001', vtsHotkeys: { happy: 'HappyWave' }, lipsyncEnabled: true } }),
		wsFactory: () => {
			const handlers = {};
			fakeWs = {
				readyState: 0,
				addEventListener(ev, fn) { handlers[ev] = fn; },
				send(raw) {
					const parsed = JSON.parse(raw);
					sentFrames.push(parsed);
					if (parsed.messageType === 'AuthenticationTokenRequest') {
						queueMicrotask(() => handlers.message?.({
							data: JSON.stringify({ messageType: 'AuthenticationTokenResponse', data: { authenticationToken: 'tok_vts_12345' } })
						}));
					} else if (parsed.messageType === 'AuthenticationRequest') {
						queueMicrotask(() => handlers.message?.({
							data: JSON.stringify({ messageType: 'AuthenticationResponse', data: { authenticated: true } })
						}));
					}
				},
				close() { fakeWs.readyState = 3; handlers.close?.(); },
				_triggerOpen() { fakeWs.readyState = 1; handlers.open?.(); }
			};
			return fakeWs;
		}
	});

	const cRes = bridge.connect();
	assert.equal(cRes.ok, true);
	fakeWs._triggerOpen();
	await new Promise((r) => setTimeout(r, 30));

	assert.equal(bridge.status().authenticated, true);
	assert.equal(getKv(db, 'embodiment.vts.token', ''), 'tok_vts_12345');

	bus.emit('state', { emotion: 'happy', phase: 'speaking' });
	bus.emit('lipsync', { frames: [0.8, 0.2], hopMs: 25 });
	await new Promise((r) => setTimeout(r, 95));

	assert.ok(sentFrames.some((f) => f.messageType === 'HotkeyTriggerRequest' && f.data.hotkeyID === 'HappyWave'));
	assert.ok(sentFrames.some((f) => f.messageType === 'InjectParameterDataRequest' && f.data.parameterValues.some((p) => p.id === 'MouthOpenY')));

	const overlayHtml = renderPetOverlayHtml({ apiBase: '/api/plugins/fish-core', personaName: '小鱼', transparent: true });
	assert.ok(overlayHtml.includes('/events/stream'));
	assert.ok(overlayHtml.includes('/overlay/interact'));
	assert.ok(overlayHtml.includes('--bg: transparent'));

	bridge.dispose();
	bus.closeAll();
	db.close();
});

test('v11b.4: CoplayRitualEngine hides Turtle Soup truth, gates DeepTalk by stage, draws idempotent fortunes & grounded keepsakes', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW, { masterName: '阿海' });
	const sharedSpace = new SharedSpaceStore(db, { now: () => NOW });
	const rituals = new CoplayRitualEngine({ db, sharedSpace, now: () => NOW });

	// Sparse chronicle must not fabricate memories
	const emptyChron = buildRelationshipChronicle(db, sharedSpace, { ownerId: 'user:master', days: 7, now: NOW });
	assert.equal(emptyChron.isSparse, true);
	assert.ok(emptyChron.summaryLine.includes('刚刚翻开第一页'));
	const emptySvg = renderKeepsakeCardSvg(emptyChron);
	assert.ok(emptySvg.includes('<svg') && emptySvg.includes('尚未收录专属暗号'));

	// Turtle soup hides truth from draw response, reveals via hint(revealTruth), and injects private truth for AI host
	const bank = rituals.listTurtleSoupBank();
	assert.equal(bank.length, 12);
	assert.equal(bank[0].truth, undefined);

	const draw = rituals.drawTurtleSoup({ ownerId: 'user:master', channelId: 'dsh:main', mysteryId: 'soup_midnight_elevator' });
	assert.equal(draw.ok, true);
	assert.equal(draw.puzzle.truth, undefined);
	assert.ok(draw.puzzle.surface.includes('14 楼'));

	const hostCtx = sharedSpace.renderContextHint({ ownerId: 'user:master', channelId: 'dsh:main', text: '他是因为脚疼吗？', isFocused: false, now: NOW });
	assert.ok(hostCtx.hint.includes('仅主持人可见汤底'));
	assert.ok(hostCtx.hint.includes('长柄雨伞'));

	const h1 = rituals.revealTurtleSoupHint({ ownerId: 'user:master', channelId: 'dsh:main' });
	assert.equal(h1.ok, true);
	assert.equal(h1.hintIndex, 1);
	const revealed = rituals.revealTurtleSoupHint({ ownerId: 'user:master', channelId: 'dsh:main', revealTruth: true });
	assert.equal(revealed.ok, true);
	assert.ok(revealed.truth.includes('雨伞'));

	// Daily fortune is idempotent for same day & saves deduped artifact
	const f1 = rituals.drawDailyFortune({ ownerId: 'user:master', saveToArtifacts: true, now: NOW });
	const f2 = rituals.drawDailyFortune({ ownerId: 'user:master', saveToArtifacts: true, now: NOW + 60_000 });
	assert.equal(f1.fortune.index, f2.fortune.index);
	assert.equal(sharedSpace.listArtifacts({ ownerId: 'user:master' }).length, 1);

	// Stage-gated DeepTalk: stranger cannot receive 'deep' card; confidant can
	const strangerCards = rituals.drawDeepTalk({ ownerId: 'user:stranger_1', stage: 'stranger', now: NOW });
	assert.deepEqual(strangerCards.allowedTiers, ['early']);
	assert.equal(strangerCards.card.tier, 'early');

	const confidantCards = rituals.drawDeepTalk({ ownerId: 'user:master', stage: 'confidant', now: NOW });
	assert.deepEqual(confidantCards.allowedTiers, ['early', 'mid', 'deep']);

	// Populated chronicle reflects real DB data cleanly
	reconcilePersonRelation(db, 'user:master', { note: '和好', now: NOW });
	sharedSpace.addInsideJoke({ ownerId: 'user:master', phrase: '海底暗号&<测试>', meaning: '夜聊用' });
	recordEvent(db, { sessionId: 'dsh:main', channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '测试第一条', now: NOW });
	setKv(db, 'affect.person.user:master', { moodPct: 84, valence: 0.65, arousal: 0.45 }, NOW);

	const fullChron = buildRelationshipChronicle(db, sharedSpace, { ownerId: 'user:master', days: 7, now: NOW });
	assert.equal(fullChron.isSparse, false);
	assert.equal(fullChron.moodPct, 84);
	assert.equal(fullChron.turnCount, 1);
	const fullSvg = renderKeepsakeCardSvg(fullChron);
	assert.ok(fullSvg.includes('海底暗号&amp;&lt;测试&gt;'));
	const fullHtml = renderKeepsakeCardHtml(fullChron);
	assert.ok(fullHtml.includes('<!DOCTYPE html>') && fullHtml.includes('fish-keepsake-'));
	db.close();
});

test('v11b.5: CCv3 PNG/JSON lossless roundtrip, dry-run import, Track A Wave 2 HTTP routes & ES5 client check', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW, { masterName: '阿海' });
	const sharedSpace = new SharedSpaceStore(db, { now: () => NOW });
	const bus = new SoulEventBus({ now: () => NOW });
	const envSense = new EnvironmentSenseEngine({
		db,
		eventBus: bus,
		now: () => NOW,
		getConfig: () => ({ presence: { enabled: true, weatherEnabled: true, weatherCity: '上海', solarTermsEnabled: true } }),
		fetchImpl: async () => new Response(JSON.stringify({
			current: { temperature_2m: 15.2, apparent_temperature: 14.0, weather_code: 1, precipitation: 0, wind_speed_10m: 8 },
			daily: { sunrise: ['2026-12-22T06:50'], sunset: ['2026-12-22T17:02'] }
		}), { status: 200 })
	});
	const coplayRituals = new CoplayRitualEngine({ db, sharedSpace, now: () => NOW });
	const identityStore = new PersonaIdentityStore(db);
	identityStore.seedIfEmpty();
	const wb = new WorldbookStore(db, { now: () => NOW });
	wb.addEntry({ scope: 'global', name: '深海设定', keys: ['海底'], content: '鲸鱼娘住在安静的深海小屋。' });
	wb.addEntry({ scope: 'group:12345', name: '某群隐私黑话', keys: ['秘密'], content: '绝不能导出到公开角色卡！' });

	let liveCfg = structuredClone(DEFAULT_CONFIG);
	const saveConfig = (patch) => {
		if (patch?.persona) liveCfg.persona = { ...liveCfg.persona, ...patch.persona };
		return liveCfg;
	};

	const card = exportPersonaToCcv3({ config: liveCfg, identityStore, worldbookStore: wb, sharedSpace, now: NOW });
	assert.equal(card.spec, 'chara_card_v3');
	assert.equal(card.spec_version, '3.0');
	assert.equal(card.data.character_book.entries.length, 1);
	assert.equal(card.data.character_book.entries[0].name, '深海设定');

	const pngBytes = exportPersonaToCcv3Png({ card });
	assert.equal(pngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
	assert.ok(crc32(Buffer.from('IEND', 'ascii')) > 0);
	const chunks = extractPngTextChunks(pngBytes);
	assert.ok(chunks.ccv3 && chunks.chara);

	const parsed = parseCcv3Payload(pngBytes);
	assert.equal(parsed.ok, true);
	assert.equal(parsed.sourceKind, 'png');
	assert.equal(parsed.worldbookEntries.length, 1);

	const dry = applyCcv3Import({ parsed, saveConfig, worldbookStore: wb, identityStore, dryRun: true });
	assert.equal(dry.ok, true);
	assert.equal(dry.dryRun, true);
	assert.equal(dry.skippedEntries, 1); // identical entry already present

	// Modify entry name/content and import for real
	const customCard = structuredClone(card);
	customCard.data.name = '深海阿鲸';
	customCard.data.character_book.entries.push({ name: '夜宵约定', keys: ['夜宵'], content: '深夜一起喝热椰奶。', insertion_order: 90, enabled: true });

	const handler = createRoutesHandler({
		db,
		gate: { getStatus: () => ({ phase: 'ready' }) },
		getConfig: () => liveCfg,
		saveConfig,
		identityStore,
		soulBus: bus,
		sharedSpace,
		environmentSense: envSense,
		coplayRituals,
		worldbook: wb,
		vtsBridge: new VTubeStudioBridge({ db, eventBus: bus, getConfig: () => liveCfg })
	});

	const envRes = await invokeRoute(handler, 'POST', '/presence/environment/refresh', { city: '上海' });
	assert.equal(envRes.statusCode, 200);
	assert.equal(envRes.body.weather.city, '上海');

	const petRes = await invokeRoute(handler, 'GET', '/overlay/pet', null, { raw: true });
	assert.equal(petRes.statusCode, 200);
	assert.ok(String(petRes.body).includes('/events/stream'));

	const interactRes = await invokeRoute(handler, 'POST', '/overlay/interact', { action: 'headpat' });
	assert.equal(interactRes.statusCode, 200);
	assert.equal(interactRes.body.state.stickerId, 'whale-love');

	const vtsRes = await invokeRoute(handler, 'GET', '/embodiment/vts/status');
	assert.equal(vtsRes.statusCode, 200);

	const fortRes = await invokeRoute(handler, 'POST', '/shared/rituals/fortune', { saveToArtifacts: true });
	assert.equal(fortRes.statusCode, 200);
	assert.ok(fortRes.body.fortune.headline);

	const svgRes = await invokeRoute(handler, 'GET', '/shared/chronicle/card?format=svg&days=7', null, { raw: true });
	assert.equal(svgRes.statusCode, 200);
	assert.ok(String(svgRes.body).includes('<svg'));

	const expPng = await invokeRoute(handler, 'GET', '/persona/ccv3/export?format=png', null, { raw: true });
	assert.equal(expPng.statusCode, 200);
	assert.equal(Buffer.from(expPng.body).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

	const impRes = await invokeRoute(handler, 'POST', '/persona/ccv3/import', { card: customCard, dryRun: false });
	assert.equal(impRes.statusCode, 200);
	assert.equal(impRes.body.importedEntries, 1);
	assert.equal(liveCfg.persona.name, '深海阿鲸');

	const clientSrc = readFileSync(join(process.cwd(), 'lib', 'client.js'), 'utf8');
	assert.doesNotThrow(() => new vm.Script(clientSrc));
	assert.ok(clientSrc.includes('Ccv3CodecDrawer'));
	assert.ok(clientSrc.includes('/overlay/pet'));

	bus.closeAll();
	db.close();
});
