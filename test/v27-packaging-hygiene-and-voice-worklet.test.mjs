import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const entry = resolve(process.argv[1] || '');
const read = file => readFileSync(join(root, file), 'utf8');
const sha = data => createHash('sha256').update(data).digest('hex');

function scratch(t) {
	const dir = mkdtempSync(join(tmpdir(), 'fish-pack-'));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// Tiny synthetic public vocabulary. No real user data; never materialized in the checkout.
export async function createMemeFixture(t, { desktop = false, scale = false } = {}) {
	const { DatabaseSync } = await import('node:sqlite');
	const dir = scratch(t);
	const base = desktop ? join(dir, 'profiles', 'desktop', 'node_modules', 'dsh-memewiki') : dir;
	const file = join(base, 'data', 'memes.db');
	mkdirSync(dirname(file), { recursive: true });
	const db = new DatabaseSync(file);
	try {
		db.exec(`CREATE TABLE memes (title TEXT PRIMARY KEY, slug TEXT, tags TEXT, usage TEXT,
			origin TEXT, other TEXT, summary TEXT, aliases TEXT);
			INSERT INTO memes(title, usage, summary, aliases) VALUES
			('康神开播了', '直播开始时使用', '提醒同伴开播了', 'kskbl'),
			('硬控', '一下子被吸引住了', '注意力被牢牢抓住', ''),
			('电子榨菜', '吃饭时看的视频', '下饭的视频', '');`);
		if (scale) db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<6000)
			INSERT INTO memes(title) SELECT '样本词条' || i FROM n`);
	} finally { db.close(); }
	return { dir, file };
}

// npm test preloads this file. Only the two existing integration suites that use the
// default store need a desktop fallback (activation switches FISH_CORE_DATA_DIR mid-test).
// Other test processes get neither a dictionary nor a changed environment.
if (['learning-provenance.test.mjs', 'plugin-activation.test.mjs'].includes(basename(entry))) {
	const { after } = await import('node:test');
	const { dir } = await createMemeFixture({ after }, { desktop: true });
	process.env.DSH_HOME = dir;
	process.env.FISH_CORE_DATA_DIR = join(dir, 'fish-core');
}

if (entry === import.meta.filename) {
	const { default: test } = await import('node:test');
	const { openDatabase } = await import('../lib/memory/db.js');
	const { MemeWikiStore, resolveMemeDbPath, recordUserTaughtMeme } = await import('../lib/memory/memewiki.js');
	const { renderVoiceCallHtml } = await import('../lib/embodiment/voice-call-html.js');

	test('MIT text is unmodified; distribution keeps attribution but excludes the optional database', () => {
		const license = read('LICENSE').replace(/\r/g, '');
		assert.doesNotMatch(license, /Notice on third-party components|Based on/);
		assert.equal(sha(license), '1de9f7e5239982139d6d83da29cfe318ad09f4cc846dc5506bab1f0b2d1d49aa');
		assert.match(read('THIRD_PARTY_NOTICES.md'), /dsh-fish-soul[\s\S]*Notice on third-party components:[\s\S]*SnowLuma[\s\S]*UPSTREAM-MEMEWIKI-LICENSE/);
		assert.doesNotMatch(read('CREDITS.md'), /See Upstream License/);
		const { files, scripts } = JSON.parse(read('package.json'));
		assert.deepEqual(files.filter(f => /^data(?:\/|$)/.test(f)), ['data/UPSTREAM-MEMEWIKI-LICENSE.txt']);
		assert.ok(files.includes('THIRD_PARTY_NOTICES.md'));
		assert.equal(scripts['setup:memewiki'], 'node scripts/install-memewiki.mjs --download');
	});

	const payload = 'mock binary bytes';
	const variants = [
		{ id: 'kurolace', args: ['--mirror', 'hf', '--expected-vocab-sha256', sha('vocab')],
			file: 'models/kurolace-reranker-tiny-zh-v1/onnx/model_quantized.onnx' },
		{ id: 'embedding', args: ['--mode', 'local-llama', '--model', 'qwen3'], file: 'models/embeddings/Qwen3-Embedding-0.6B-Q8_0.gguf' },
		{ id: 'embedding', args: ['--mode', 'local-llama', '--model', 'bge-m3'], file: 'models/embeddings/bge-m3-Q8_0.gguf' },
		{ id: 'memewiki', args: ['--mirror', 'jsdelivr'], file: 'data/memes.db' }
	];
	function install(dir, variant, options = [], interrupted = false) {
		// Exercise the CLI including exit codes and fs operations. Never contact a live mirror.
		const fake = `globalThis.fetch = async url => {
			if (!/[a-f0-9]{40}\\//.test(url)) throw new Error('URL is not revision-pinned');
			if (url.endsWith('/vocab.txt')) return new Response('vocab');
			if (${interrupted}) return new Response(new ReadableStream({
				start(c) { c.enqueue(new Uint8Array(32)); setTimeout(() => c.error(new Error('stream interrupted')), 10); }
			}));
			return new Response(${JSON.stringify(payload)});
		};`;
		const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(fake)}`,
			`scripts/install-${variant.id}.mjs`, '--download', ...variant.args, ...options], {
			cwd: root, encoding: 'utf8', timeout: 30000, env: { ...process.env, FISH_CORE_DATA_DIR: dir, DSH_HOME: dir }
		});
		assert.ifError(result.error);
		assert.deepEqual(readdirSync(dir, { recursive: true }).filter(f => f.endsWith('.part')), []);
		return result;
	}
	for (const variant of variants) {
		test(`verified download: ${variant.file} rejects mismatches before publishing; explicit hash works`, t => {
			const dir = scratch(t), dest = join(dir, variant.file);
			const bad = install(dir, variant);
			assert.equal(bad.status, 1);
			assert.match(bad.stderr, /SHA-256 校验失败/);
			assert.equal(existsSync(dest), false);
			assert.equal(existsSync(join(dir, 'config.json')), false);
			if (variant.id === 'kurolace') assert.equal(existsSync(join(dirname(dest), '..', 'vocab.txt')), false);
			const good = install(dir, variant, ['--expected-sha256', sha(payload)]);
			assert.equal(good.status, 0, good.stderr);
			assert.equal(readFileSync(dest, 'utf8'), payload);
			if (variant.id === 'kurolace') assert.equal(readFileSync(join(dirname(dest), '..', 'vocab.txt'), 'utf8'), 'vocab');
			if (variant.id === 'embedding') assert.equal(existsSync(join(dir, 'config.json')), true);
			writeFileSync(dest, 'existing local file');
			const failed = install(dir, variant, ['--expected-sha256', '0'.repeat(64)]);
			assert.equal(failed.status, 1);
			assert.match(failed.stderr, /SHA-256/);
			assert.equal(readFileSync(dest, 'utf8'), 'existing local file');
		});
	}
	test('local-llama validates the existing sidecar file before binding it or changing configuration', t => {
		const dir = scratch(t), custom = join(dir, 'custom.gguf'), config = join(dir, 'config.json');
		const before = JSON.stringify({ sidecars: { embedModelPath: custom } });
		writeFileSync(custom, payload);
		writeFileSync(config, before);
		const run = (...args) => spawnSync(process.execPath, ['scripts/install-embedding.mjs', ...args], {
			cwd: root, encoding: 'utf8', env: { ...process.env, FISH_CORE_DATA_DIR: dir, DSH_HOME: dir }
		});
		const select = ['--mode', 'local-llama', '--model', 'bge-m3'];
		for (const args of [select, ['--check', '--expected-sha256', '0'.repeat(64)]]) {
			const rejected = run(...args);
			assert.equal(rejected.status, 1);
			assert.match(rejected.stderr, /SHA-256/);
			assert.equal(readFileSync(config, 'utf8'), before);
		}
		const accepted = run(...select, '--expected-sha256', sha(payload));
		assert.equal(accepted.status, 0, accepted.stderr);
		assert.equal(JSON.parse(accepted.stdout).modelPath, custom);
	});

	test('interrupted stream and empty digest do not leave an install or temporary files', t => {
		const dir = scratch(t), variant = variants[0];
		const interrupted = install(dir, variant, [], true);
		assert.equal(interrupted.status, 1);
		assert.match(interrupted.stderr, /stream interrupted/);
		const invalid = install(dir, variant, ['--expected-sha256=']);
		assert.equal(invalid.status, 1);
		assert.match(invalid.stderr, /SHA-256/);
		assert.equal(existsSync(join(dir, variant.file)), false);
	});

	test('absent public DB: no error spam, no file or sync process; owner-scoped teaching still works', async t => {
		const logs = [];
		const wiki = new MemeWikiStore({ log: (...args) => logs.push(args), spawnImpl: () => assert.fail('unexpected sync') });
		const db = openDatabase({ filePath: ':memory:' });
		t.after(() => { wiki.close(); db.close(); });
		// Register removal after closing SQLite handles (Windows).
		const dir = scratch(t), path = join(dir, 'data', 'memes.db');
		wiki.dbPath = () => path;
		for (let i = 0; i < 3; ++i) {
			assert.equal(wiki.openReadOnly(), null);
			assert.equal(wiki.openWritable(), null);
			assert.equal(wiki.lookup('硬控'), null);
			assert.equal(wiki.lookupWithOverlay('硬控', db), null);
			assert.equal(wiki.matchForMessage('硬控是什么梗').hit, false);
			assert.equal(wiki.pickForTone({ tone: '损' }), null);
			assert.deepEqual(wiki.list({ q: '硬控' }), { ok: false, total: 0, items: [] });
			assert.equal(wiki.get('硬控'), null);
			assert.equal(wiki.save({ title: '硬控' }).ok, false);
			assert.equal(wiki.remove('硬控').ok, false);
			assert.deepEqual(wiki.stats(), { available: false, dbPath: path, total: 0, builtAt: '' });
			assert.equal(wiki.startSync().ok, false);
			assert.equal(wiki.syncState().running, false);
			assert.equal(wiki.stopSync().stopped, false);
		}
		assert.deepEqual(logs, []);
		assert.equal(existsSync(path), false);
		recordUserTaughtMeme(db, { title: '橙子灯', usage: '等天晴', ownerId: 'alice' });
		assert.equal(wiki.lookupWithOverlay('橙子灯', db).usage, '等天晴');
		const match = ownerId => wiki.matchForMessage('橙子灯是什么梗', {}, { mainDb: db, ownerId });
		assert.equal(match('alice').row.fromOverlay, true);
		assert.equal(match('bob').hit, false);
		const fixture = await createMemeFixture(t);
		mkdirSync(dirname(path));
		writeFileSync(path, readFileSync(fixture.file));
		assert.equal(wiki.get('硬控').title, '硬控', 'a late install must be discovered without restarting');
		wiki.reopen();
		assert.equal(wiki.stats().total, 3);
	});

	test('dictionary resolution prefers explicit paths and dataDir before development and desktop copies', async t => {
		const desktop = await createMemeFixture(t, { desktop: true });
		const installed = await createMemeFixture(t), custom = await createMemeFixture(t);
		const env = { DSH_HOME: desktop.dir, FISH_CORE_DATA_DIR: installed.dir };
		assert.equal(resolveMemeDbPath(custom.file, env), custom.file);
		assert.equal(resolveMemeDbPath('', env), installed.file);
		const dev = join(root, 'data', 'memes.db');
		assert.equal(resolveMemeDbPath('', { DSH_HOME: desktop.dir }), existsSync(dev) ? dev : desktop.file);
	});

	function callPage({ secure = true, modern = true, pending, denyModule = false } = {}) {
		const html = renderVoiceCallHtml();
		assert.match(html, /new window\.AudioWorkletNode/);
		assert.match(html, /window\.isSecureContext === false/);
		assert.doesNotMatch(html, /audioCtx\.createScriptProcessor/);
		const elements = {}, events = {}, turns = [], released = [];
		let blob, handler, requests = 0, audioNode, capture;
		function element(id) {
			return elements[id] ??= {
				getContext: () => ({ clearRect() {}, fillRect() {}, beginPath() {}, stroke() {}, moveTo() {}, lineTo() {} }),
				getAttribute() {}, setAttribute() {}, pause() {}, paused: true, classList: { add() {}, remove() {} },
				addEventListener(key, fn) { this[key] = fn; }
			};
		}
		class AudioContext {
			sampleRate = 48000;
			audioWorklet = modern && { addModule: async url => {
				assert.equal(url, 'blob:mic');
				if (pending) await pending;
				if (denyModule) throw new Error('module load failed');
				runInNewContext(await blob.text(), {
					AudioWorkletProcessor: class { port = { postMessage: (data, transfer) => {
						assert.equal(transfer[0], data.buffer);
						handler({ data: structuredClone(data, { transfer }) });
					} }; },
					registerProcessor(id, Processor) { assert.equal(id, 'fish-mic-capture'); capture = new Processor(); }
				});
			} };
			createMediaStreamSource() { return { connect() {}, disconnect() { released.push('source'); } }; }
			async close() { released.push('context'); }
			get createScriptProcessor() {
				assert.equal(modern, false, 'modern path must not depend on ScriptProcessor');
				return (...args) => {
					assert.deepEqual(args, [2048, 1, 1]);
					return audioNode = { connect() {}, disconnect() { released.push('legacy'); } };
				};
			}
		}
		class AudioWorkletNode {
			constructor() { audioNode = this; }
			port = { set onmessage(fn) { handler = fn; }, close() { released.push('port'); } };
			connect() {}
			disconnect() { released.push('worklet'); }
		}
		runInNewContext(html.match(/<script>([\s\S]+)<\/script>/)[1], {
			window: { isSecureContext: secure, AudioContext, AudioWorkletNode, addEventListener(k, fn) { events[k] = fn; } },
			document: { getElementById: element }, navigator: { mediaDevices: { async getUserMedia() {
				requests++;
				return { getTracks: () => [{ stop() { released.push('track'); } }] };
			} } },
			URL: { createObjectURL(b) { blob = b; return 'blob:mic'; }, revokeObjectURL() { released.push('blob'); } },
			Blob, AbortController, btoa, fetch: async (url, opts) => {
				if (url.endsWith('call-turn')) turns.push(JSON.parse(opts.body));
				return Response.json({ ok: true });
			}
		});
		return {
			click: () => element('btn-mic').click(), status: () => element('call-status').textContent,
			requests: () => requests, turns, released, events, element, node: () => audioNode,
			samples(value, length = 128) {
				const input = new Float32Array(length).fill(value);
				if (modern) capture.process([[input]]);
				else audioNode.onaudioprocess({ inputBuffer: { getChannelData: () => input } });
			}
		};
	}
	test('AudioWorklet: batch 128-frame quanta, preserve six quiet frames + WAV rate, release mic and port', async () => {
		const page = callPage();
		page.click(); await setImmediate();
		assert.match(page.status(), /连麦中/);
		for (let i = 0; i < 16; ++i) page.samples(0.5);
		assert.match(page.status(), /听你说话/);
		for (let i = 0; i < 95; ++i) page.samples(0);
		assert.equal(page.turns.length, 0);
		page.samples(0);
		assert.equal(page.turns.length, 1);
		const wav = Buffer.from(page.turns[0].audioBase64, 'base64');
		assert.equal(wav.readUInt32LE(24), 48000);
		assert.equal(wav.length, 44 + 2048 * 2 * 7);
		page.click();
		assert.deepEqual(page.released, ['blob', 'port', 'worklet', 'source', 'track', 'context']);
	});
	test('legacy capture is capability-gated; LAN HTTP requests no permission and text remains usable', async () => {
		const legacy = callPage({ modern: false });
		legacy.click(); await setImmediate();
		legacy.samples(0.2, 2048);
		assert.match(legacy.status(), /听你说话/);
		legacy.events.pagehide();
		assert.equal(legacy.node().onaudioprocess, null);
		assert.deepEqual(legacy.released, ['legacy', 'source', 'track', 'context']);
		const lan = callPage({ secure: false });
		lan.click(); await setImmediate();
		assert.match(lan.status(), /非 HTTPS 局域网.*Caddy.*Tailscale.*文字试测框/);
		assert.equal(lan.requests(), 0);
		lan.element('sim-text').value = '文字试测';
		lan.element('btn-sim-send').click();
		assert.equal(lan.turns[0].textOverride, '文字试测');
	});
	test('hangup during addModule and rejected modules free resources and never start late capture', async () => {
		const hold = Promise.withResolvers();
		const page = callPage({ pending: hold.promise });
		page.click(); await setImmediate();
		page.click(); hold.resolve(); await setImmediate();
		assert.equal(page.node(), undefined);
		assert.match(page.status(), /已静音断开/);
		assert.deepEqual(page.released, ['blob', 'source', 'track', 'context']);
		const failed = callPage({ denyModule: true });
		failed.click(); await setImmediate();
		assert.match(failed.status(), /无法初始化音频采集/);
		assert.deepEqual(failed.released, ['blob', 'source', 'track', 'context']);
	});
}
