import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDatabase, readVecMeta, writeVecMeta } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import { EmbeddingClient, VectorWorker, formatInputsForModel, isLoopbackUrl } from '../lib/retrieval/embedder.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { detectTemporalIntent, tokenizeForBm25 } from '../lib/retrieval/segment.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';

function fakeVectorFor(text) {
	// 确定性 8 维向量：按关键词投射不同方向
	const v = new Array(8).fill(0.05);
	const s = String(text ?? '');
	if (/猫|宠物|汤圆|橘猫/.test(s)) v[0] += 3.0;
	if (/咖啡|乌龙茶|奶茶/.test(s)) v[1] += 3.0;
	if (/显卡|RX7700|Vulkan|电脑/.test(s)) v[2] += 3.0;
	if (/火锅|美食|辣椒/.test(s)) v[3] += 3.0;
	return v;
}

test('Segmenter downscales single chars and detects temporal intent without pronoun pollution', () => {
	const toks = tokenizeForBm25('的 你好 显卡');
	assert.ok(!toks.some((t) => t.term === '的'));
	const intent = detectTemporalIntent('你刚才刷的什么东西');
	assert.equal(intent.hasIntent, true);
	assert.equal(intent.days, 1);
	assert.ok(!intent.coreTerms.includes('什么'));
	assert.ok(!intent.coreTerms.includes('东西'));
});

test('EmbeddingClient adapts to localhost llama-server without apiKey and supports qwen3 vs bge-m3 formatting', async () => {
	assert.equal(isLoopbackUrl('http://127.0.0.1:18082/v1'), true);
	assert.equal(isLoopbackUrl('https://api.example.com/v1'), false);

	const qwenInputs = formatInputsForModel(['吃什么'], { mode: 'query', preset: 'qwen3' });
	assert.ok(qwenInputs[0].startsWith('Instruct: '));
	const docInputs = formatInputsForModel(['吃火锅'], { mode: 'document', preset: 'qwen3' });
	assert.equal(docInputs[0], '吃火锅');
	const bgeInputs = formatInputsForModel(['吃什么'], { mode: 'query', preset: 'bge-m3' });
	assert.equal(bgeInputs[0], '吃什么');

	let observedAuthHeader = 'UNSET';
	const server = http.createServer((req, res) => {
		observedAuthHeader = req.headers.authorization;
		const chunks = [];
		req.on('data', (c) => chunks.push(c));
		req.on('end', () => {
			const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
			const data = body.input.map((inp, index) => ({
				index,
				embedding: fakeVectorFor(inp)
			}));
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ data }));
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;

	try {
		let curCfg = {
			enabled: true,
			baseURL: `http://127.0.0.1:${port}/v1`,
			apiKey: '', // 本地无需 apiKey
			model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
			preset: 'qwen3',
			timeoutMs: 800,
			writeTimeoutMs: 3000
		};
		const db = openDatabase({ filePath: ':memory:' });
		const embedder = new EmbeddingClient(() => curCfg);
		const worker = new VectorWorker({ db, embedder });

		const probe = await embedder.probe();
		assert.equal(probe.ok, true);
		assert.equal(probe.dim, 8);
		assert.equal(observedAuthHeader, undefined);

		const m1 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '那张显卡跑 Vulkan 很稳', keywords: 'RX7700 显卡' });
		const m2 = addMemory(db, { ownerId: 'user:master', kind: 'preference', content: '周五最想吃牛油火锅', keywords: '火锅' });
		worker.enqueueRealtime(m1.id);
		worker.enqueueRealtime(m2.id);

		const batch = await worker.processBatch();
		assert.equal(batch.processed, 2);
		assert.equal(readVecMeta(db).generation_id, 1);

		// 刚写入尚未向量化的一条新记忆 m3，必须通过 0.85× 补偿分立刻进入召回
		const m3 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '刚买了那张显卡的新散热垫', keywords: '显卡 散热' });
		const recallRes = await hybridRecall(db, {
			ownerId: 'user:master',
			scope: 'private',
			query: '显卡',
			embedder
		});
		assert.equal(recallRes.vecStatus, 'ok');
		assert.ok(recallRes.items.some((x) => x.id === m3.id && x.vecMissing === true));

		// 切换模型到 bge-m3 触发 generation_id 递增与旧向量清空
		curCfg = { ...curCfg, model: 'bge-m3-Q8_0.gguf', preset: 'bge-m3' };
		const batch2 = await worker.processBatch({ limit: 8, includeBackfill: true });
		assert.equal(batch2.generationId, 2);
		assert.equal(readVecMeta(db).generation_id, 2);
		db.close();
	} finally {
		server.close();
	}
});

test('Hybrid recall fails open to BM25 cleanly when local embedding server is unreachable or times out', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	writeVecMeta(db, {
		generationId: 1,
		baseUrl: 'http://127.0.0.1:18082/v1',
		model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
		preset: 'qwen3',
		dim: 8
	});
	const m = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '约好了周六去看午夜场电影', keywords: '周六 电影' });
	const slowFetch = (_url, opts) => new Promise((resolve, reject) => {
		const t = setTimeout(resolve, 2000);
		opts?.signal?.addEventListener('abort', () => {
			clearTimeout(t);
			const err = new Error('aborted');
			err.name = 'AbortError';
			reject(err);
		});
	});
	const embedder = new EmbeddingClient(() => ({
		enabled: true,
		baseURL: 'http://127.0.0.1:18082/v1',
		apiKey: '',
		model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
		timeoutMs: 60
	}), { fetchImpl: slowFetch });

	const res = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '周六看什么电影',
		embedder
	});
	assert.equal(res.vecStatus, 'fail_open:TIMEOUT');
	assert.ok(res.items.some((x) => x.id === m.id));
	db.close();
});

test('VectorWorker enforces embedding.rebuildRatePerMin for backfill only while keeping realtime unthrottled', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let nowMs = 1_700_000_000_000;
	const curCfg = {
		enabled: true,
		baseURL: 'http://127.0.0.1:18082/v1',
		model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
		preset: 'qwen3',
		rebuildRatePerMin: 3,
		writeTimeoutMs: 3000
	};
	const embedder = {
		getConfig: () => curCfg,
		embedDetailed: async (inputs) => ({
			ok: true,
			dim: 8,
			latencyMs: 1,
			vectors: inputs.map(fakeVectorFor)
		})
	};
	const worker = new VectorWorker({ db, embedder, now: () => nowMs });
	try {
		for (let i = 1; i <= 7; i++) {
			addMemory(db, { ownerId: 'user:master', kind: 'fact', content: `回填记忆条目 ${i} 显卡`, keywords: `m${i}` });
		}

		const r1 = await worker.processBatch({ limit: 8, includeBackfill: true });
		assert.equal(r1.processed, 3);
		assert.equal(r1.backfillCount, 3);
		assert.equal(r1.rateLimited, true);

		nowMs += 10_000;
		const r2 = await worker.processBatch({ limit: 8, includeBackfill: true });
		assert.equal(r2.processed, 0);
		assert.equal(r2.skipped, 'rate_limited');
		assert.equal(r2.rateLimitPerMin, 3);

		const rt1 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '实时新记忆 猫咪', keywords: 'rt1' });
		const rt2 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '实时新记忆 咖啡', keywords: 'rt2' });
		worker.enqueueRealtime(rt1.id);
		worker.enqueueRealtime(rt2.id);

		const rRt = await worker.processBatch({ limit: 8, includeBackfill: true });
		assert.equal(rRt.processed, 2);
		assert.equal(rRt.backfillCount, 0);

		nowMs += 61_000;
		const r3 = await worker.processBatch({ limit: 8, includeBackfill: true });
		assert.equal(r3.processed, 3);
		assert.equal(r3.backfillCount, 3);
		assert.equal(r3.rateLimited, true);

		curCfg.rebuildRatePerMin = 0;
		addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '不限速回填记忆 A 火锅', keywords: 'unlimA' });
		addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '不限速回填记忆 B 乌龙茶', keywords: 'unlimB' });
		const r4 = await worker.processBatch({ limit: 8, includeBackfill: true });
		assert.equal(r4.processed, 3);
		assert.equal(r4.backfillCount, 3);
		assert.ok(!r4.rateLimited);
	} finally {
		worker.stop();
		db.close();
	}
});

test('DEFAULT_CONFIG keeps rebuildRatePerMin and omits removed unwired memory keys', () => {
	assert.equal(DEFAULT_CONFIG.embedding.rebuildRatePerMin, 32);
	assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG.memory, 'compactionTriggerRatio'), false);
	assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG.memory, 'compactionKeepTail'), false);
	assert.equal(Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG.memory, 'retentionDays'), false);
	assert.equal(DEFAULT_CONFIG.memory.workingMemoryMaxBytes, 1800);
	assert.equal(DEFAULT_CONFIG.memory.recallPolicy, 'balanced');
});
