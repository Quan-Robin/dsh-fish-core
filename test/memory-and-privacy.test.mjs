import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import {
	addMemory, applyCorrection, forgetMemory, forgetPerson,
	listScopedMemories, markMemoriesUsed
} from '../lib/memory/store.js';
import { hybridRecall } from '../lib/retrieval/recall.js';

test('Write-Gate rejects low-entropy filler, redirects plans to open_loops, and prevents duplicates', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);

	const r1 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '嗯好的哈哈' });
	assert.equal(r1.stored, false);
	assert.equal(r1.reason, 'low_entropy_filler');

	const r2 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '明天打算去买一台新的显卡' });
	assert.equal(r2.stored, false);
	assert.equal(r2.reason, 'redirect_to_open_loop');
	assert.ok(r2.openLoopId);

	const r3 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '我养了一只叫汤圆的银渐层猫' });
	assert.equal(r3.stored, true);

	const r4 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '我养了一只叫汤圆的银渐层猫咪' });
	assert.equal(r4.stored, false);
	assert.equal(r4.reason, 'duplicate');
	db.close();
});

test('Fast Path explicit correction atomically supersedes old memory and surfaces on next turn', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);

	const old = addMemory(db, {
		ownerId: 'user:master',
		kind: 'preference',
		content: '对方最喜欢喝冰美式咖啡',
		keywords: '咖啡 美式'
	});
	assert.equal(old.stored, true);

	const corr = applyCorrection(db, {
		ownerId: 'user:master',
		newContent: '对方已经戒冰美式了，现在改喝热乌龙茶',
		keywords: '咖啡 乌龙茶',
		supersedeTopic: '冰美式'
	});
	assert.equal(corr.ok, true);
	assert.ok(corr.superseded.includes(old.id));

	const oldRow = db.prepare('SELECT status, superseded_by FROM memory_atoms WHERE id = ?').get(old.id);
	assert.equal(oldRow.status, 'superseded');
	assert.equal(oldRow.superseded_by, corr.id);

	// 无向量环境下也必须在下一轮立刻召回新纠正事实，且老记录绝不再现
	const recalled = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '我平时喝什么咖啡茶饮',
		embedder: null
	});
	assert.ok(recalled.items.some((m) => m.id === corr.id));
	assert.ok(!recalled.items.some((m) => m.id === old.id));
	db.close();
});

test('Zero cross-scope privacy leak between private owners and group chat', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const friend = resolveOrCreateQqPerson(db, { qqUin: '888888', nickname: '小王' });

	addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '主人私下秘密：上周悄悄存了一万块私房钱在抽屉里',
		keywords: '私房钱 秘密 抽屉'
	});
	addMemory(db, {
		ownerId: `user:${friend.canonical_id}`,
		scope: 'private',
		kind: 'fact',
		content: '小王私聊说过他怕黑',
		keywords: '怕黑'
	});
	addMemory(db, {
		ownerId: 'user:master',
		scope: 'group',
		groupId: '100001',
		kind: 'episode',
		content: '大家约好周六在群里一起打游戏',
		keywords: '周六 游戏'
	});

	// 群聊召回绝不可泄露出任何 private 记忆
	const groupRecall = await hybridRecall(db, {
		ownerId: `user:${friend.canonical_id}`,
		scope: 'group',
		groupId: '100001',
		query: '私房钱 抽屉 怕黑 游戏',
		embedder: null
	});
	assert.ok(!groupRecall.items.some((m) => m.scope === 'private'));
	assert.ok(groupRecall.items.some((m) => m.scope === 'group'));

	// 好友私聊绝不可见主人的 private 记忆
	const friendRecall = await hybridRecall(db, {
		ownerId: `user:${friend.canonical_id}`,
		scope: 'private',
		query: '私房钱 抽屉 怕黑',
		embedder: null
	});
	assert.ok(!friendRecall.items.some((m) => m.owner_id === 'user:master'));
	assert.ok(friendRecall.items.some((m) => m.owner_id === `user:${friend.canonical_id}`));
	db.close();
});

test('Reinforce-only-when-used and cascade forget work cleanly', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const m1 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '家里养了一只橘猫叫芒果', keywords: '橘猫 芒果' });
	const m2 = addMemory(db, { ownerId: 'user:master', kind: 'fact', content: '周末喜欢去南山公园散步', keywords: '南山公园 散步' });

	// 仅在回复里引用了芒果，未引用南山公园
	const used = markMemoriesUsed(db, [m1.id, m2.id], '对了 芒果今天有没有抢你小鱼干呀');
	assert.deepEqual(used, [m1.id]);

	const row1 = db.prepare('SELECT access_count FROM memory_atoms WHERE id = ?').get(m1.id);
	const row2 = db.prepare('SELECT access_count FROM memory_atoms WHERE id = ?').get(m2.id);
	assert.equal(row1.access_count, 1);
	assert.equal(row2.access_count, 0);

	forgetMemory(db, m1.id);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cue WHERE memory_id = ?').get(m1.id).n, 0);
	assert.equal(listScopedMemories(db, { ownerId: 'user:master' }).length, 1);

	const delAll = forgetPerson(db, 'user:master');
	assert.equal(delAll.memoriesDeleted, 2);
	db.close();
});
