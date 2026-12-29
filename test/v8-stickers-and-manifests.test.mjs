import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { openDatabase } from '../lib/memory/db.js';
import { FACE_NAMES, faceLabel, findFaceIdsByTag, segmentsToText } from '../lib/channels/onebot.js';
import {
	StickerPackStore,
	deriveTagsFromFilename,
	extractStickerTagDirective,
	inferStickerSignalsFromText
} from '../lib/media/stickers.js';
import { createRoutesHandler } from '../lib/routes.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

test('FACE_NAMES covers 180+ QQ system faces and preserves inbound sticker summaries', () => {
	assert.ok(Object.keys(FACE_NAMES).length >= 180, `expected >=180 QQ faces, got ${Object.keys(FACE_NAMES).length}`);
	assert.equal(faceLabel(350), '贴贴');
	assert.equal(faceLabel(264), '捂脸');
	assert.equal(faceLabel(179), 'doge');
	assert.equal(faceLabel(324), '吃瓜');

	const hits = findFaceIdsByTag('贴贴', 6);
	assert.ok(hits.some((x) => x.id === 350));

	const parsed = segmentsToText([
		{ type: 'image', data: { url: 'http://example.com/a.png', sub_type: 1, summary: '[气鼓鼓鲸]' } },
		{ type: 'face', data: { id: 350 } }
	]);
	assert.ok(parsed.text.includes('【表情图：气鼓鼓鲸】'));
	assert.ok(parsed.text.includes('【表情：贴贴】'));
});

test('bundled 10 whale-girl stickers are WebP, icon-180.png stays PNG and StickerPackStore matches & rotates cleanly', () => {
	const bundledDir = path.join(REPO_ROOT, 'assets', 'stickers');
	const tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-stickers-'));
	try {
		const icon = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'icon-180.png'));
		assert.equal(icon.subarray(0, 4).toString('hex'), '89504e47');
		fs.writeFileSync(path.join(tmpUserDir, 'manifest.json'), JSON.stringify({
			overrides: { 'whale-happy': { file: 'whale-happy.png', title: '我的开心' } }
		}));
		const store = new StickerPackStore({ bundledDir, userDir: tmpUserDir });
		assert.equal(store.getById('whale-happy').title, '我的开心');
		const items = store.list();
		assert.equal(items.length, 10);
		for (const item of items) {
			assert.equal(item.imageExists, true, `${item.id} file missing`);
			assert.ok(item.tags.length >= 6, `${item.id} should have rich tags`);
			const img = store.readImage(item.id);
			assert.equal(img.ok, true);
			assert.equal(img.mimeType, 'image/webp');
			assert.equal(img.bytes.toString('ascii', 0, 4), 'RIFF');
			assert.equal(img.bytes.toString('ascii', 8, 12), 'WEBP');
		}

		// Multi-format directive extraction
		const d1 = extractStickerTagDirective('好耶今天早点睡 [表情包:晚安]');
		assert.equal(d1.hasDirective, true);
		assert.equal(d1.directive, '晚安');
		assert.equal(d1.cleanedText, '好耶今天早点睡');

		const d2 = extractStickerTagDirective('抱抱你 ![贴贴](_stickers/@害羞)');
		assert.equal(d2.hasDirective, true);
		assert.equal(d2.directive, '害羞');
		assert.equal(d2.cleanedText, '抱抱你');

		const d3 = extractStickerTagDirective('收下啦 [收藏表情:傲娇鲸|气鼓鼓,傲娇]');
		assert.equal(d3.collectItems.length, 1);
		assert.equal(d3.collectItems[0].name, '傲娇鲸');
		assert.deepEqual(d3.collectItems[0].tags, ['气鼓鼓', '傲娇']);

		// Colloquial intent inference
		const sig = inferStickerSignalsFromText('哈哈哈笑死我了，好摸鱼');
		assert.ok(sig.tags.includes('偷笑'));
		assert.ok(sig.tags.includes('摸鱼'));

		// Crisis suppression & distress safety gate
		assert.equal(store.pickAutoSticker({ channelId: 'private:1', replyText: '[表情包:偷笑]', crisis: true, random: () => 0.01 }), null);
		const distressPick = store.pickAutoSticker({
			channelId: 'private:1',
			replyText: '抱抱你，别难过',
			emotion: 'sad',
			distress: true,
			random: () => 0.01
		});
		assert.ok(distressPick?.sticker);
		assert.equal(distressPick.sticker.safeInDistress, true);

		// Cooldown & hourly cap & tag overlay
		const updated = store.updateTags('whale-happy', { tags: ['开心', '贴贴', '定制标签'] });
		assert.ok(updated.tags.includes('定制标签'));
		assert.equal(store.getStats().untaggedCount, 0);
		fs.writeFileSync(path.join(tmpUserDir, 'whale-happy.png'), icon);
		assert.deepEqual(store.readImage('whale-happy').bytes, icon);
	} finally {
		fs.rmSync(tmpUserDir, { recursive: true, force: true });
	}
});

test('StickerPackStore directory import + deriveTagsFromFilename handles both named and numbered stickers cleanly', () => {
	const bundledDir = path.join(REPO_ROOT, 'assets', 'stickers');
	const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-src-stickers-'));
	const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-dst-stickers-'));
	try {
		const validPng = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'icon-180.png'));
		fs.writeFileSync(path.join(srcDir, '乖鲸.png'), validPng);
		fs.copyFileSync(path.join(bundledDir, 'whale-sad.webp'), path.join(srcDir, 'whale-001.webp'));

		const derivedNamed = deriveTagsFromFilename('乖鲸.png');
		assert.equal(derivedNamed.needsTagging, false);
		assert.ok(derivedNamed.tags.includes('乖巧'));

		const derivedMachine = deriveTagsFromFilename('whale-001.webp');
		assert.equal(derivedMachine.needsTagging, true);

		const store = new StickerPackStore({ bundledDir, userDir });
		const res = store.importFromDirectory(srcDir, {
			copyFiles: true,
			tagMap: { 'whale-001': { title: '开心比心', tags: ['开心', '比心', '可爱'], emotions: ['happy'], safeInDistress: true } }
		});
		assert.equal(res.ok, true);
		assert.equal(res.added, 2);
		assert.equal(res.untaggedRemaining, 0);
		assert.equal(store.getById('whale-001')?.title, '开心比心');
		assert.ok(store.getById('乖鲸')?.tags.includes('乖巧'));
		assert.equal(store.readImage('../package.json').ok, false);
	} finally {
		fs.rmSync(srcDir, { recursive: true, force: true });
		fs.rmSync(userDir, { recursive: true, force: true });
	}
});

test('sticker HTTP routes and DSH manifests + client ES5 syntax are valid', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpUserDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-route-stickers-'));
	let cfg = { media: { stickers: { enabled: true, autoSend: true, autoSendProb: 0.38, groupAutoSendProb: 0.24, cooldownMinutes: 2 } } };
	const stickerStore = new StickerPackStore({ bundledDir: path.join(REPO_ROOT, 'assets', 'stickers'), userDir: tmpUserDir });
	const handler = createRoutesHandler({
		db,
		gate: { getStatus: () => ({ state: 'ready' }) },
		getConfig: () => cfg,
		saveConfig: (p) => { cfg = { ...cfg, media: { ...cfg.media, stickers: { ...cfg.media.stickers, ...(p?.media?.stickers || {}) } } }; return cfg; },
		pipeline: null,
		usage: null,
		embedder: null,
		worker: null,
		channel: { getState: () => ({ connected: false }) },
		antiBan: { getState: () => ({ blockedCount: 0 }), isTripped: () => false },
		outbox: { getState: () => ({ queueDepth: 0 }) },
		qqGateway: null,
		stickerStore
	});
	const server = createServer((req, res) => {
		const url = req.url || '/';
		handler(req, res, url.split('?')[0]);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	try {
		const r1 = await fetch(`http://127.0.0.1:${port}/stickers?limit=5`);
		assert.equal(r1.status, 200);
		const d1 = await r1.json();
		assert.equal(d1.ok, true);
		assert.equal(d1.stickers.length, 5);
		assert.equal(d1.totalMatched, 10);
		assert.ok(d1.stats.qqFaceLabelCount >= 180);

		const rImg = await fetch(`http://127.0.0.1:${port}/stickers/image/whale-shy`);
		assert.equal(rImg.status, 200);
		assert.equal(rImg.headers.get('content-type'), 'image/webp');
		const buf = Buffer.from(await rImg.arrayBuffer());
		assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
		assert.equal(buf.toString('ascii', 8, 12), 'WEBP');

		const rTag = await fetch(`http://127.0.0.1:${port}/stickers/tags`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ id: 'whale-shy', tags: '害羞, 捂脸, 测试标签' })
		});
		const dTag = await rTag.json();
		assert.equal(dTag.ok, true);
		assert.ok(dTag.sticker.tags.includes('测试标签'));

		const rMatch = await fetch(`http://127.0.0.1:${port}/stickers/match`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ text: '哈哈哈笑死我了', limit: 3 })
		});
		const dMatch = await rMatch.json();
		assert.equal(dMatch.ok, true);
		assert.ok(dMatch.matches.length >= 1);
	} finally {
		server.close();
		db.close();
		fs.rmSync(tmpUserDir, { recursive: true, force: true });
	}

	// Manifest & package checks (pnpm 11 safe: no build-script optionalDependencies)
	const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
	assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/);
	assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
	assert.equal(pkg.optionalDependencies, undefined);
	assert.equal(pkg.peerDependenciesMeta?.['onnxruntime-node']?.optional, true);
	assert.ok(fs.existsSync(path.join(REPO_ROOT, 'cordis.patch.yml')));

	const dshManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'dsh.plugin.json'), 'utf8'));
	assert.equal(dshManifest.version, pkg.version);
	assert.equal(dshManifest.cordis, './cordis.patch.yml');
	assert.ok(fs.existsSync(path.join(REPO_ROOT, dshManifest.icon)));
	const iconBytes = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'icon-180.png'));
	assert.equal(iconBytes.subarray(0, 4).toString('hex'), '89504e47');

	const screenshots = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'screenshots.json'), 'utf8'));
	assert.ok(Array.isArray(screenshots) && screenshots.length >= 1 && screenshots.length <= 8);
	for (const rel of screenshots) {
		assert.equal(typeof rel, 'string');
		assert.equal(rel.startsWith('/') || rel.includes('..'), false);
		const fp = path.join(REPO_ROOT, rel);
		assert.ok(fs.existsSync(fp), `missing screenshot ${rel}`);
		assert.equal(fs.readFileSync(fp).subarray(0, 4).toString('hex'), '89504e47');
	}

	const clientSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib', 'client.js'), 'utf8');
	new vm.Script(clientSrc);
	assert.equal(/\buse(Memo|Callback)\b/.test(clientSrc), false);
});
