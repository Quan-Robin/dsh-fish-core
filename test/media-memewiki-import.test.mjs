import test from 'node:test';
import { createMemeFixture } from './v27-packaging-hygiene-and-voice-worklet.test.mjs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../lib/memory/db.js';
import {
	extractMemeQuery,
	extractTeachMeme,
	formatTrollGuidance,
	MemeWikiStore
} from '../lib/memory/memewiki.js';
import {
	ComfyImageClient,
	detectUseXiaoyuLora,
	detectVariant,
	withXiaoyuAnchor
} from '../lib/media/comfy-image.js';
import { scrubSecrets, stripForSpeech, VoiceManager } from '../lib/media/voice.js';
import { importFishSoulData } from '../lib/memory/import-fish-soul.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { Outbox } from '../lib/channels/outbox.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { EmbeddingClient } from '../lib/retrieval/embedder.js';

test('MemeWikiStore resolves an offline SQLite fixture and extracts meme/teach queries', async t => {
	const { file } = await createMemeFixture(t, { scale: true });
	const store = new MemeWikiStore({ dbPath: file });
	const st = store.stats();
	assert.equal(st.available, true);
	assert.ok(st.total > 6000);

	const exact = store.lookup('kskbl');
	assert.equal(exact.title, '康神开播了');
	assert.ok(extractMemeQuery('小鱼 kskbl是什么梗？') === 'kskbl');
	assert.ok(extractTeachMeme('这个梗其实是康康的梗') !== '');

	const hit = store.matchForMessage('kskbl是啥梗', { enabled: true, autoInject: true, trollSwitch: true, trollLevel: 80 });
	assert.equal(hit.hit, true);
	assert.match(hit.text, /\[梗百科\]/);
	assert.match(hit.text, /串子程度 80\/100/);
	store.close();
});

test('ComfyImageClient enforces 9881 VRAM unload, variant routing, and close-up anchor rule', async () => {
	assert.equal(detectVariant('小鱼在海边喝奶茶'), 'krea2');
	assert.equal(detectVariant('画一个Q版小鱼贴纸'), 'chibi');
	assert.equal(detectUseXiaoyuLora('小鱼自拍'), true);

	const closeupAnchor = withXiaoyuAnchor('portrait, close-up selfie smiling', 'krea2');
	assert.match(closeupAnchor, /white whale-ear fins/);
	assert.ok(!/whale tail/i.test(closeupAnchor));

	const fullAnchor = withXiaoyuAnchor('full body standing on beach', 'krea2');
	assert.match(fullAnchor, /whale tail/);

	const calls = [];
	const tempOut = mkdtempSync(join(tmpdir(), 'fish-comfy-'));
	const fakePng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	const client = new ComfyImageClient({
		getConfig: () => ({ media: { comfy: { enabled: true, autoStart: false }, voice: { ttsBaseURL: 'http://127.0.0.1:9881' } } }),
		outputDir: tempOut,
		fetchImpl: async (url, init = {}) => {
			calls.push({ url, method: init.method || 'GET', body: init.body });
			if (url.endsWith('/unload')) return new Response(JSON.stringify({ ok: true, worker_stopped: true }), { status: 200 });
			if (url.endsWith('/system_stats')) return new Response(JSON.stringify({ system: {} }), { status: 200 });
			if (url.endsWith('/prompt')) {
				const parsed = JSON.parse(init.body);
				assert.equal(parsed.prompt['13'].inputs.strength_model, 0);
				assert.equal(parsed.prompt['11'].inputs.strength_model, 0.9);
				return new Response(JSON.stringify({ prompt_id: 'pid-1' }), { status: 200 });
			}
			if (url.includes('/history/pid-1')) {
				return new Response(JSON.stringify({
					'pid-1': { status: { status_str: 'success' }, outputs: { '8': { images: [{ filename: 'a.png', subfolder: '', type: 'output' }] } } }
				}), { status: 200 });
			}
			if (url.includes('/view?')) return new Response(fakePng, { status: 200 });
			if (url.endsWith('/free')) return new Response('{}', { status: 200 });
			return new Response('{}', { status: 404 });
		}
	});

	const res = await client.generate({ prompt: 'Xiaoyu smiling at night', seed: 12345 });
	assert.equal(res.ok, true);
	assert.equal(res.variant, 'krea2');
	assert.equal(res.ttsUnloaded, true);
	assert.equal(calls[0].url, 'http://127.0.0.1:9881/unload');
	assert.ok(calls.some((c) => c.url.endsWith('/prompt')));

	const freed = await client.freeComfyVram();
	assert.equal(freed.ok, true);
	rmSync(tempOut, { recursive: true, force: true });
});

test('VoiceManager strips emojis, frees 8188 VRAM before TTS, and scrubs secrets', async () => {
	const cleaned = stripForSpeech('[语音] 早安呀[比心][1]');
	assert.equal(cleaned.text, '早安呀[1]');
	const scrubbed = scrubSecrets('bad key sk-abcdef1234567890', 'sk-abcdef1234567890');
	assert.equal(scrubbed.includes('123456'), false);

	const db = openDatabase({ filePath: ':memory:' });
	const urls = [];
	const vmMgr = new VoiceManager({
		db,
		getConfig: () => ({ media: { comfy: { baseURL: 'http://127.0.0.1:8188' }, voice: { enabled: true, ttsBaseURL: 'http://127.0.0.1:9881', sttBaseURL: 'http://127.0.0.1:9882', ttsPerDay: 2 } } }),
		fetchImpl: async (url) => {
			urls.push(url);
			if (url.endsWith('/free')) return new Response('{}', { status: 200 });
			if (url.endsWith('/audio/speech')) return new Response(Buffer.from('ID3mockmp3bytes'), { status: 200 });
			return new Response(JSON.stringify({ text: '<|zh|>你好呀' }), { status: 200 });
		}
	});

	const audio = await vmMgr.synthesize('[语音] 你好呀[笑死]');
	assert.ok(audio && audio.length > 0);
	assert.equal(urls[0], 'http://127.0.0.1:8188/free');
	assert.equal(urls[1], 'http://127.0.0.1:9881/audio/speech');

	const txt = await vmMgr.transcribe(Buffer.from('ID3mock'));
	assert.equal(txt, '你好呀');
	db.close();
});

test('QqGateway integrates voice record inbound/outbound with text fallback', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = {
		models: { strategy: 'flash_only', flashModel: 'deepseek-flash' },
		qq: { enabled: true, masterQqUin: '100001', debounceMinMs: 0, debounceMaxMs: 0, quietHours: { enabled: false }, typingIndicator: false, markReadOnReply: false },
		media: { voice: { enabled: true, ttsBaseURL: 'http://127.0.0.1:9881', sttBaseURL: 'http://127.0.0.1:9882', speak: 'sometimes' } }
	};
	const sentPayloads = [];
	const channel = {
		selfId: '999999',
		async send(_cid, segs) { sentPayloads.push(segs); return 'm-1'; },
		async call(action) {
			if (action === 'get_record') return { base64: Buffer.from('ID3voicein').toString('base64') };
			return {};
		}
	};
	let sttCalled = false;
	const vmMgr = new VoiceManager({
		db,
		getConfig: () => cfg,
		fetchImpl: async (url) => {
			if (url.endsWith('/audio/transcriptions')) {
				sttCalled = true;
				return new Response(JSON.stringify({ text: '在干嘛呢' }), { status: 200 });
			}
			if (url.endsWith('/audio/speech')) return new Response(Buffer.from('ID3voiceout'), { status: 200 });
			return new Response('{}', { status: 200 });
		}
	});
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg });
	const outbox = new Outbox({ db, channel, antiBan });
	const pipeline = new DialoguePipeline({ db, affect: new AffectEngine(db), router: new ModelRouter(() => cfg), usage: new UsageTracker(db), embedder: null, worker: null, getConfig: () => cfg });
	const gw = new QqGateway({
		db, channel, antiBan, outbox, pipeline, digester: null, consolidator: null,
		voiceManager: vmMgr,
		getConfig: () => cfg,
		delayFn: async () => {},
		generateReplyFn: async () => '[语音] 在摸鱼呢'
	});

	await gw.handleRawEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: 100001,
		message_id: 101,
		sender: { nickname: '测试主人' },
		message: [{ type: 'record', data: { file: 'abc.amr' } }]
	});

	assert.equal(sttCalled, true, 'inbound QQ record segment must trigger STT');
	assert.equal(sentPayloads.length, 1);
	assert.equal(sentPayloads[0][0].type, 'record');
	assert.match(sentPayloads[0][0].data.file, /^base64:\/\//);
	gw.stop();
	db.close();
});

test('importFishSoulData selectively imports master/self/diary/worldbook/bots idempotently and skips bili/outdated', () => {
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-import-'));
	const srcPath = join(tmpDir, 'soul.db');
	const srcDb = new DatabaseSync(srcPath);
	srcDb.exec(`
		CREATE TABLE memory (id INTEGER PRIMARY KEY, owner_id TEXT, channel TEXT, channel_id TEXT, kind TEXT, content TEXT, keywords TEXT, importance INTEGER, created_at INTEGER, status TEXT);
		CREATE TABLE person (canonical_id TEXT, qq_uin TEXT, display_name TEXT, relation_stage TEXT, interaction_count INTEGER, deleted_at INTEGER);
		CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
	`);
	srcDb.prepare("INSERT INTO person VALUES ('master', '100001', '测试主人', 'close', 200, NULL)").run();
	srcDb.prepare("INSERT INTO person VALUES ('p_bot1', '920001', '小团（主人100002）', 'stranger', 880, NULL)").run();
	srcDb.prepare("INSERT INTO memory VALUES (1, 'user:master', 'qq-private', 'private:100001', 'fact', '主人喜欢玩钢4和聊梗', '钢4', 3, 1700000000000, 'active')").run();
	srcDb.prepare("INSERT INTO memory VALUES (2, 'self', 'bili', 'bili:video:BV1xx', 'event', '刷到了一个B站视频', '视频', 2, 1700000001000, 'active')").run();
	srcDb.prepare("INSERT INTO memory VALUES (3, 'self', 'qq-group', 'group:880002', 'fact', '我不接受别人给我改人设', '人设', 3, 1700000002000, 'active')").run();
	srcDb.prepare("INSERT INTO memory VALUES (4, 'user:master', 'qq-private', 'private:100001', 'fact', '过期旧记忆', '', 3, 1700000003000, 'outdated')").run();
	srcDb.prepare("INSERT INTO memory VALUES (5, 'self', 'self', 'self', 'diary', '今天和主人聊了很多新功能', '日记', 2, 1700000004000, 'active')").run();
	srcDb.prepare("INSERT INTO kv VALUES ('profile.user:master', ?)").run(JSON.stringify({ text: '怎么称呼：测试主人；喜欢：钢4' }));
	srcDb.prepare("INSERT INTO kv VALUES ('slang.group:880002', ?)").run(JSON.stringify({ terms: [{ term: '帮你飘', meaning: '挂机顶一下' }] }));
	srcDb.close();

	const targetDb = openDatabase({ filePath: ':memory:' });
	const res1 = importFishSoulData({ targetDb, sourceSoulDbPath: srcPath });
	assert.equal(res1.ok, true);
	assert.equal(res1.importedMemories, 2); // master + self boundary (bili & outdated skipped)
	assert.equal(res1.skippedBili, 1);
	assert.equal(res1.skippedInactive, 1);
	assert.equal(res1.importedNotes, 1);
	assert.equal(res1.importedSlang, 1);
	assert.equal(res1.autoShieldedBots, 1);
	assert.equal(res1.importedWorkingMem, true);

	// 幂等二次运行不应重复插入
	const res2 = importFishSoulData({ targetDb, sourceSoulDbPath: srcPath });
	assert.equal(res2.importedMemories, 0);
	assert.equal(res2.importedNotes, 0);
	assert.equal(res2.autoShieldedBots, 0);

	targetDb.close();
	rmSync(tmpDir, { recursive: true, force: true });
});

test('lib/client.js is valid classic ModuleLoader script and registers settings/main slots', () => {
	const code = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	assert.ok(!/^\s*(?:import|export)\b/m.test(code));

	let loadedSpec = null;
	const sandbox = {
		window: {
			__ModuleLoader__: {
				load(spec) { loadedSpec = spec; }
			}
		}
	};
	vm.runInNewContext(code, sandbox);
	assert.equal(loadedSpec.id, 'dsh-fish-core');

	for (const usePrimitives of [false, true]) {
		const mod = loadedSpec.factory((id) => {
			if (id === 'react') {
				return {
					Fragment: 'Fragment',
					Component: class Component {},
					createElement: (type, props, ...children) => ({ type, props, children }),
					useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
					useEffect: () => {}
				};
			}
			if (id === '@deepseek-ai/dsh-client-ui-primitives') {
				return usePrimitives ? { Button: (p) => p } : null;
			}
			return {};
		});
		assert.ok(Array.isArray(mod.inject) && mod.inject.includes('slots'));
		const injected = [];
		const registeredComps = [];
		mod.apply({
			effect(fn) { return fn(); },
			get() { return null; },
			slots: {
				inject(slot, fn) {
					injected.push(slot);
					if (slot === 'main') {
						for (const _ of fn()) {}
					} else {
						fn();
					}
				},
				register(meta, comp) {
					registeredComps.push({ meta, comp });
					return meta;
				}
			}
		});
		assert.ok(injected.includes('settings.section'));
		assert.ok(injected.includes('main'));
		assert.ok(injected.includes('sidebar.panellist'));
		assert.equal(registeredComps.length, 3);
		const pageTree = mod.__test.MainPage();
		assert.ok(pageTree);
	}
});

test('EmbeddingClient surfaces nested ECONNREFUSED cause code instead of opaque NET_ERR', async () => {
	const emb = new EmbeddingClient(() => ({
		enabled: true,
		baseURL: 'http://127.0.0.1:18082/v1',
		model: 'Qwen3-Embedding-0.6B-Q8_0.gguf'
	}), {
		fetchImpl: async () => {
			const e = new TypeError('fetch failed');
			e.cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:18082'), { code: 'ECONNREFUSED' });
			throw e;
		}
	});
	const res = await emb.probe();
	assert.equal(res.ok, false);
	assert.equal(res.error, 'NET_ECONNREFUSED');
	assert.match(res.detail, /连接被拒绝/);
});

test('MemeWikiStore supports usage/origin/summary editing and reopen()', () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-core-mw-'));
	try {
		const dbFile = join(dir, 'memes.db');
		const seed = new DatabaseSync(dbFile);
		seed.exec('CREATE TABLE memes (title TEXT PRIMARY KEY, slug TEXT, tags TEXT, usage TEXT, origin TEXT, other TEXT, summary TEXT, aliases TEXT)');
		seed.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
		seed.close();

		const store = new MemeWikiStore({ dbPath: dbFile });
		const r1 = store.save({
			title: '测试新梗',
			aliases: '测试别名',
			tags: '日常',
			usage: '用于测式接梗',
			origin: '源于单元测试',
			summary: '测试摘要'
		});
		assert.equal(r1.ok, true);
		store.reopen();
		const got = store.get('测试新梗');
		assert.equal(got.usage, '用于测式接梗');
		assert.equal(got.origin, '源于单元测试');
		assert.equal(got.summary, '测试摘要');
		assert.equal(got.aliases, '测试别名');
		assert.equal(store.syncState().status, 'idle');
		store.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('VoiceManager falls back to /v1/audio/speech on 404 and QqGateway downgrades failing record sends to plain text without tripping AntiBan', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = {
		models: { strategy: 'flash_only', flashModel: 'deepseek-flash' },
		qq: { enabled: true, masterQqUin: '100001', debounceMinMs: 0, debounceMaxMs: 0, quietHours: { enabled: false }, typingIndicator: false, markReadOnReply: false },
		media: { voice: { enabled: true, ttsBaseURL: 'http://127.0.0.1:9881', sttBaseURL: 'http://127.0.0.1:9882', speak: 'mirror', maxChars: 40 } }
	};

	const fetchedUrls = [];
	const vmMgr = new VoiceManager({
		db,
		getConfig: () => cfg,
		fetchImpl: async (url) => {
			fetchedUrls.push(url);
			if (url.endsWith('/audio/transcriptions')) return new Response(JSON.stringify({ text: '听见没' }), { status: 200 });
			if (url === 'http://127.0.0.1:9881/audio/speech') return new Response('not found', { status: 404 });
			if (url === 'http://127.0.0.1:9881/v1/audio/speech') return new Response(Buffer.from('ID3fallbackv1'), { status: 200 });
			return new Response('{}', { status: 200 });
		}
	});

	// 1. /v1/audio/speech 404 fallback + truncate option
	const ttsBytes = await vmMgr.synthesize('这是一句很长很长的话用来测试超时或者截断发送语音能力看能不能顺利工作。', { truncate: true });
	assert.ok(ttsBytes && ttsBytes.length > 0);
	assert.ok(fetchedUrls.includes('http://127.0.0.1:9881/v1/audio/speech'));

	// 2. mirror inbound voice & downgrade failing record segment to text without tripping breaker
	const sentSegs = [];
	const channel = {
		selfId: '999999',
		async send(_cid, segs) {
			sentSegs.push(segs);
			if (segs.some((s) => s.type === 'record')) {
				throw new Error('encodeSilk failed: ffmpegAddon missing');
			}
			return 'm-txt-fallback';
		},
		async call(action) {
			if (action === 'get_record') return { base64: Buffer.from('ID3voicein').toString('base64') };
			return {};
		}
	};
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg });
	const outbox = new Outbox({ db, channel, antiBan });
	const pipeline = new DialoguePipeline({ db, affect: new AffectEngine(db), router: new ModelRouter(() => cfg), usage: new UsageTracker(db), embedder: null, worker: null, getConfig: () => cfg });
	const gw = new QqGateway({
		db, channel, antiBan, outbox, pipeline, digester: null, consolidator: null,
		voiceManager: vmMgr,
		getConfig: () => cfg,
		delayFn: async () => {},
		generateReplyFn: async () => '听清啦我现在就回你'
	});

	await gw.handleRawEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: 100001,
		message_id: 202,
		sender: { nickname: '测试主人' },
		message: [{ type: 'record', data: { file: 'in.amr' } }]
	});

	assert.equal(sentSegs.length, 2);
	assert.equal(sentSegs[0][0].type, 'record');
	assert.equal(sentSegs[1].some((s) => s.type === 'text' && s.data.text.includes('听清啦我现在就回你')), true);
	assert.equal(antiBan.isTripped(), false, 'failing record send must degrade cleanly without tripping breaker');
	assert.match(vmMgr.lastError, /ffmpegAddon missing/);
	gw.stop();
	db.close();
});
