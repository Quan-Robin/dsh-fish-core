import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/memory/db.js';
import { WorkingMemoryCapacityError, WorkingMemoryConflictError, WorkingMemoryStore } from '../lib/memory/runtime.js';
import { addNote, readNote, searchNoteCovers } from '../lib/memory/notes.js';
import { findRelatedByEntity, listTopEntities } from '../lib/memory/entities.js';
import { addMemory, applyCorrection } from '../lib/memory/store.js';
import { applyRecallQualityPolicy } from '../lib/retrieval/quality.js';
import { captureToMemory, TurnReceiptStore } from '../lib/memory/receipts.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { hybridRecall } from '../lib/retrieval/recall.js';

test('Tier 1 WorkingMemory enforces optimistic revision fencing, pinned budget, and archives overflow to Tier 3', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const wm = new WorkingMemoryStore(db, { maxBytes: 70 });

	const r1 = wm.mutate('user:master', { action: 'add', target: 'user', content: '叫我阿清别太客气', importance: 'critical', pinned: true });
	assert.equal(r1.revision, 1);

	// 乐观版本号冲突必须被拒绝
	assert.throws(
		() => wm.mutate('user:master', { action: 'add', target: 'memory', content: '过期写入', expectedRevision: 0 }),
		WorkingMemoryConflictError
	);

	// 非置顶溢出自动沉降进 Tier 3 memory_atoms，而不丢失记忆
	const r2 = wm.mutate('user:master', { action: 'add', target: 'memory', content: '这周先把老显卡拆下来清一下灰顺便换硅脂', importance: 'low', pinned: false });
	assert.equal(r2.archivedToAtoms.length, 1);

	const atom = db.prepare('SELECT content FROM memory_atoms WHERE id = ?').get(r2.archivedToAtoms[0]);
	assert.ok(atom.content.includes('清一下灰'));

	// 如果置顶项本身超预算则抛出 WorkingMemoryCapacityError
	assert.throws(
		() => wm.mutate('user:master', { action: 'add', target: 'user', content: '置顶内容非常非常非常非常非常非常长超出字节上限啦', pinned: true }),
		WorkingMemoryCapacityError
	);
	db.close();
});

test('Tier 2 Notes search-then-read & Tier 3 Entity 1-hop maintain strict privacy scope isolation', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const n = addNote(db, {
		ownerId: 'user:master',
		scope: 'private',
		title: '装机排障笔记',
		tags: '显卡 Vulkan',
		body: 'RX 7700 XT 需要确认 llama-server 开启 -ngl 99 和 --pooling last。'
	});

	const covers = searchNoteCovers(db, { ownerId: 'user:master', scope: 'private', query: '显卡 排障' });
	assert.equal(covers.length, 1);
	assert.equal(covers[0].body, undefined, '搜索封面阶段不提前暴露正文');

	const full = readNote(db, { id: n.id, ownerId: 'user:master', scope: 'private' });
	assert.ok(full.body.includes('-ngl 99'));

	// 群聊绝不能读到主人私密笔记
	assert.equal(searchNoteCovers(db, { ownerId: 'user:qq_888', scope: 'group', groupId: 'g1', query: '显卡' }).length, 0);
	assert.equal(readNote(db, { id: n.id, ownerId: 'user:qq_888', scope: 'group', groupId: 'g1' }), null);

	// Entity 1-hop 关联查询
	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '芒果昨天晚上偷吃了一口桌上的酸奶', keywords: '芒果 橘猫' });
	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '芒果下周三要去宠物医院打疫苗', keywords: '芒果 疫苗' });

	const topEnts = listTopEntities(db, { ownerId: 'user:master', scope: 'private' });
	assert.ok(topEnts.some((e) => e.entity === '芒果' && e.count >= 2));

	const related = findRelatedByEntity(db, { ownerId: 'user:master', scope: 'private', entity: '芒果' });
	assert.equal(related.length, 2);
	assert.equal(findRelatedByEntity(db, { ownerId: 'user:qq_888', scope: 'private', entity: '芒果' }).length, 0);
	db.close();
});

test('RecallQualityPolicy drops low-score noise under strict mode while protecting corrections', () => {
	const candidates = [
		{ id: 'c1', mem: { kind: 'fact' }, finalScore: 0.03, debug: { bm25Rank: 1, vecRank: 1, cueHits: 1 } },
		{ id: 'c2', mem: { kind: 'fact' }, finalScore: 0.001, debug: { bm25Rank: null, vecRank: null, cueHits: 0 } },
		{ id: 'c3', mem: { kind: 'correction' }, finalScore: 0.002, debug: { bm25Rank: null, vecRank: null, cueHits: 0 } }
	];
	const strict = applyRecallQualityPolicy(candidates, { policy: 'strict', requestedLimit: 6 });
	assert.equal(strict.droppedLowScoreCount, 1);
	assert.deepEqual(strict.selected.map((s) => s.id), ['c1', 'c3']);
});

test('Turn receipts, one-click capture deduplication, and backup/restore round-trip work end-to-end', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cap1 = captureToMemory(db, { ownerId: 'user:master', text: '我以后只喝无糖气泡水了，不喝可乐', target: 'atoms' });
	assert.equal(cap1.stored, true);
	const cap2 = captureToMemory(db, { ownerId: 'user:master', text: '我以后只喝无糖气泡水了 不喝可乐', target: 'atoms' });
	assert.equal(cap2.deduplicated, true);

	const corr = applyCorrection(db, { ownerId: 'user:master', newContent: '其实偶尔喝零度可乐也可以', supersedeTopic: '可乐' });
	const rec = await hybridRecall(db, { ownerId: 'user:master', scope: 'private', query: '可乐' });
	const receipts = new TurnReceiptStore(db);
	receipts.upsert({
		turnId: 't-100',
		sessionId: 's-1',
		ownerId: 'user:master',
		viewRevision: 'wm:0',
		reads: rec.items.map((m) => ({ tier: 'atoms', id: m.id })),
		superseded: corr.superseded
	});
	assert.equal(receipts.get('t-100').superseded.length, 1);

	const snap = exportBackupSnapshot(db, { ownerId: 'user:master' });
	assert.ok(!JSON.stringify(snap).includes('accessToken'));

	const db2 = openDatabase({ filePath: ':memory:' });
	const imp = importBackupSnapshot(db2, snap);
	assert.equal(imp.ok, true);
	assert.ok(imp.restored.memories >= 1);
	db.close();
	db2.close();
});
