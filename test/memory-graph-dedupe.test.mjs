import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/memory/db.js';
import { addMemory, applyCorrection, forgetMemory } from '../lib/memory/store.js';
import {
	backfillGraphEdges,
	getMemoryNeighbors,
	graphStats,
	hasNegationFlip
} from '../lib/memory/graph.js';
import { EmbeddingClient, VectorWorker } from '../lib/retrieval/embedder.js';
import { debugHybridRecall, hybridRecall } from '../lib/retrieval/recall.js';

function normVec(x, y, z = 0) {
	const len = Math.hypot(x, y, z) || 1;
	return [x / len, y / len, z / len, 0];
}

test('Four-graph links temporal, entity, causal on write and blocks cross-scope links', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const t0 = 1_750_000_000_000;

	const a = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'event',
		content: '昨晚在深圳湾公园加班写代码到深夜',
		keywords: '深圳湾公园 加班',
		bypassGate: true,
		now: t0
	});
	const b = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'event',
		content: '结果第二天胃疼去医院挂号开了奥美拉唑',
		keywords: '医院 奥美拉唑',
		bypassGate: true,
		now: t0 + 10 * 60_000
	});
	// 同一用户的群聊记忆不能与私聊记忆建立任何跨分区图边
	const g = addMemory(db, {
		ownerId: 'user:master',
		scope: 'group',
		groupId: '888888',
		kind: 'event',
		content: '结果群里大家相约去深圳湾公园夜跑',
		keywords: '深圳湾公园',
		bypassGate: true,
		now: t0 + 12 * 60_000
	});

	const nbA = getMemoryNeighbors(db, { memoryId: a.id, ownerId: 'user:master', scope: 'private' });
	assert.ok(nbA.some((n) => n.id === b.id && (n.edgeType === 'causal' || n.edgeType === 'temporal')));
	assert.ok(!nbA.some((n) => n.id === g.id), '私聊邻居绝不可越界连到群聊记忆');

	// 无共同词的因果后续记忆也能通过 1-hop 图扩展在查原因时一同召回
	const rec = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '深圳湾公园 加班',
		topK: 4,
		now: t0 + 15 * 60_000
	});
	assert.ok(rec.items.some((it) => it.id === a.id));
	assert.ok(rec.items.some((it) => it.id === b.id), '1-hop 因果/时序后续记忆应被联想召回');

	const dbgGroup = await debugHybridRecall(db, {
		ownerId: 'user:master',
		scope: 'group',
		groupId: '888888',
		query: '奥美拉唑 加班 深圳湾公园',
		now: t0 + 15 * 60_000
	});
	assert.ok(dbgGroup.recalled.every((it) => it.scope !== 'private'));
	assert.ok(dbgGroup.excludedPrivateCount >= 2);
	db.close();
});

test('VectorWorker builds semantic edges (0.78-0.93), deduplicates >=0.93 paraphrases, and protects negation flips', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const now = 1_750_000_000_000;

	const mBase = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		content: '小宇晚上喜欢喝无糖热拿铁配曲奇饼',
		bypassGate: true,
		now
	});
	const mSim = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		content: '小宇咖啡馆点单常选纯黑卡布奇诺',
		bypassGate: true,
		now: now + 7_200_000
	});
	const mDup = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		content: '小宇偏爱深夜来一杯不加糖的热拿铁配曲奇',
		importance: 0.9,
		bypassGate: true,
		now: now + 14_400_000
	});
	const mNeg = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		content: '小宇明确表示不喜欢喝任何热拿铁',
		bypassGate: true,
		now: now + 21_600_000
	});

	assert.equal(hasNegationFlip('小宇晚上喜欢喝热拿铁', '小宇不喜欢喝热拿铁'), true);

	// 构造精确向量：
	// vBase = [1, 0, 0, 0]
	// vSim  = [0.85, 0.5268, 0, 0]  -> dot = 0.85 (0.78 <= cos < 0.93 -> 建 semantic 边)
	// vDup  = [0.97, 0.2431, 0, 0]  -> dot = 0.97 (>= 0.93 且极性相同 -> 语义去重)
	// vNeg  = [0.98, 0.199, 0, 0]   -> dot = 0.98 (>= 0.93 但有否定词翻转 -> 严禁去重)
	const vecById = new Map([
		[mBase.id, normVec(1, 0)],
		[mSim.id, normVec(0.85, 0.5268)],
		[mDup.id, normVec(0.97, 0.2431)],
		[mNeg.id, normVec(0.98, 0.199)]
	]);
	const vecByText = new Map([
		['小宇晚上喜欢喝无糖热拿铁配曲奇饼', vecById.get(mBase.id)],
		['小宇咖啡馆点单常选纯黑卡布奇诺', vecById.get(mSim.id)],
		['小宇偏爱深夜来一杯不加糖的热拿铁配曲奇', vecById.get(mDup.id)],
		['小宇明确表示不喜欢喝任何热拿铁', vecById.get(mNeg.id)]
	]);

	const embedder = new EmbeddingClient(
		() => ({ enabled: true, baseURL: 'http://127.0.0.1:18082/v1', model: 'mock', preset: 'raw' }),
		{
			fetchImpl: async (_url, opts) => {
				const body = JSON.parse(opts.body);
				const data = body.input.map((inp, index) => ({
					index,
					embedding: vecByText.get(inp) || normVec(0, 0, 1)
				}));
				return new Response(JSON.stringify({ data }), { status: 200 });
			}
		}
	);

	const worker = new VectorWorker({ db, embedder, now: () => now + 30_000 });
	// 1) mBase 与 mSim 建索引，生成 semantic 边
	worker.enqueueRealtime(mBase.id);
	worker.enqueueRealtime(mSim.id);
	const r1 = await worker.processBatch({ limit: 4, includeBackfill: false });
	assert.equal(r1.processed, 2);
	assert.ok(r1.semanticEdgesLinked >= 1);

	const nbBase = getMemoryNeighbors(db, { memoryId: mBase.id, ownerId: 'user:master', scope: 'private', edgeType: 'semantic' });
	assert.ok(nbBase.some((n) => n.id === mSim.id && n.edgeWeight >= 0.8));

	// 2) mDup 实时入队，与 mBase cos=0.97 触发语义去重
	worker.enqueueRealtime(mDup.id);
	const r2 = await worker.processBatch({ limit: 2, includeBackfill: false });
	assert.equal(r2.semanticDeduped, 1);

	const dupRow = db.prepare('SELECT status, superseded_by FROM memory_atoms WHERE id = ?').get(mDup.id);
	assert.equal(dupRow.status, 'superseded');
	assert.equal(dupRow.superseded_by, mBase.id);
	const baseRow = db.prepare('SELECT access_count, importance FROM memory_atoms WHERE id = ?').get(mBase.id);
	assert.equal(baseRow.access_count, 1);
	assert.ok(baseRow.importance >= 0.9);

	// 3) mNeg 虽 cos=0.98 但极性反转，绝不能去重，而是保留并连 semantic 边
	worker.enqueueRealtime(mNeg.id);
	const r3 = await worker.processBatch({ limit: 2, includeBackfill: false });
	assert.equal(r3.semanticDeduped, 0);
	const negRow = db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(mNeg.id);
	assert.equal(negRow.status, 'active');

	// 4) 遗忘级联清理图边 & 纠错保留 causal 演进边 & backfillStats
	const corr = applyCorrection(db, {
		ownerId: 'user:master',
		scope: 'private',
		newContent: '小宇现在只喝气泡水不喝咖啡了',
		supersedeIds: [mSim.id]
	});
	assert.equal(corr.ok, true);
	forgetMemory(db, mNeg.id);
	const edgesOfDeleted = db.prepare('SELECT COUNT(*) AS n FROM memory_edges WHERE src_id = ? OR dst_id = ?').get(mNeg.id, mNeg.id).n;
	assert.equal(edgesOfDeleted, 0);

	const bf = backfillGraphEdges(db);
	assert.ok(bf.scanned >= 2);
	const st = graphStats(db);
	assert.equal(st.semanticDeduped, 1);
	assert.ok(st.total >= 1);
	db.close();
});
