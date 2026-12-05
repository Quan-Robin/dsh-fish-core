import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { openDatabase } from '../lib/memory/db.js';
import {
	addMemory,
	buildInspectorFilterSql,
	bulkMemories,
	countInspectorTiers,
	importanceToTier,
	rebalanceMemoryTiers,
	tierToImportance
} from '../lib/memory/store.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { createRoutesHandler } from '../lib/routes.js';

function startTestServer(deps) {
	const handler = createRoutesHandler(deps);
	const server = http.createServer(async (req, res) => {
		const subPath = new URL(req.url, 'http://127.0.0.1').pathname;
		const ok = await handler(req, res, subPath);
		if (ok === false || (!res.writableEnded && !ok)) {
			res.writeHead(404);
			res.end('not found');
		}
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			const addr = server.address();
			resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
		});
	});
}

test('5-tier importance mapping stratifies 0.50 as 2-star and defaults vary by kind/scope', () => {
	assert.equal(importanceToTier(0.22).tier, 1);
	assert.equal(importanceToTier(0.50).tier, 2); // 不再被 Math.round(0.5*5)=3 拉进 3★
	assert.equal(importanceToTier(0.64).tier, 3);
	assert.equal(importanceToTier(0.80).tier, 4);
	assert.equal(importanceToTier(0.94).tier, 5);

	assert.equal(tierToImportance(1), 0.22);
	assert.equal(tierToImportance(5), 0.94);

	const db = openDatabase({ filePath: ':memory:' });
	const now = 1_760_000_000_000;
	const rEpGroup = addMemory(db, {
		ownerId: 'group:1001',
		scope: 'group',
		groupId: '1001',
		kind: 'episode',
		content: '昨晚大家在群里随口聊了几句奶茶店优惠',
		now
	});
	const rEvGroup = addMemory(db, {
		ownerId: 'group:1001',
		scope: 'group',
		groupId: '1001',
		kind: 'event',
		content: '群友周末一起组织了一次线上看电影活动',
		now: now + 100
	});
	const rFactPriv = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '主人日常开发主要用 Node.js 和 SQLite 写个人插件',
		now: now + 200
	});
	const rPromise = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'promise',
		content: '约定周六晚上一起复盘本周学习笔记和代码清单',
		now: now + 300
	});
	const rBoundary = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'boundary',
		content: '绝不要用霸总腔或者说教语气和主人说话',
		now: now + 400
	});
	const rExplicit = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '测试显式传入重要度值应当原样保留',
		importance: 0.51,
		now: now + 500
	});

	const getImp = (id) => db.prepare('SELECT importance FROM memory_atoms WHERE id = ?').get(id).importance;
	assert.equal(importanceToTier(getImp(rEpGroup.id)).tier, 1);
	assert.equal(importanceToTier(getImp(rEvGroup.id)).tier, 2);
	assert.equal(importanceToTier(getImp(rFactPriv.id)).tier, 3);
	assert.equal(importanceToTier(getImp(rPromise.id)).tier, 4);
	assert.equal(importanceToTier(getImp(rBoundary.id)).tier, 5);
	assert.equal(getImp(rExplicit.id), 0.51);

	const dist = countInspectorTiers(db, { status: 'active' });
	assert.equal(dist.total, 6);
	assert.equal(dist.counts[1], 1);
	assert.equal(dist.counts[2], 2);
	assert.equal(dist.counts[3], 1);
	assert.equal(dist.counts[4], 1);
	assert.equal(dist.counts[5], 1);

	const t2Sql = buildInspectorFilterSql({ status: 'active', tier: '2' });
	const t2Rows = db.prepare(`SELECT id FROM memory_atoms m WHERE ${t2Sql.sql}`).all(...t2Sql.params);
	assert.equal(t2Rows.length, 2);

	const bulkRes = bulkMemories(db, { ids: [rEpGroup.id], action: 'tier', value: 4, now: now + 600 });
	assert.equal(bulkRes.ok, true);
	assert.equal(importanceToTier(getImp(rEpGroup.id)).tier, 4);

	db.close();
});

test('rebalanceMemoryTiers stratifies clustered 0.65 memories into 1..5 tiers without mutating updated_at', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const origTs = 1_750_000_000_000;
	const ids = [
		addMemory(db, { ownerId: 'group:2002', scope: 'group', groupId: '2002', kind: 'episode', content: '刚才群里随口聊到奶茶第二杯半价', importance: 0.65, now: origTs }).id,
		addMemory(db, { ownerId: 'group:2002', scope: 'group', groupId: '2002', kind: 'event', content: '群友们周末一起去本地漫展拍了合影照片', importance: 0.65, now: origTs + 10 }).id,
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '主人喝美式咖啡只喜欢冰的不放糖', importance: 0.65, now: origTs + 20 }).id,
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'promise', content: '约定下周一起整理项目文档并做一次回归', importance: 0.65, now: origTs + 30 }).id,
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'boundary', content: '叫我阿清，绝对不要随便给我乱起外号', importance: 0.65, now: origTs + 40 }).id
	];

	const preview = rebalanceMemoryTiers(db, { dryRun: true });
	assert.equal(preview.ok, true);
	assert.equal(preview.before[3], 5);
	assert.equal(preview.after[1], 1);
	assert.equal(preview.after[2], 1);
	assert.equal(preview.after[3], 1);
	assert.equal(preview.after[4], 1);
	assert.equal(preview.after[5], 1);

	const applied = rebalanceMemoryTiers(db, { dryRun: false });
	assert.equal(applied.changed, 4);
	// 验证 updated_at 未被改动
	const row0 = db.prepare('SELECT updated_at, importance FROM memory_atoms WHERE id = ?').get(ids[0]);
	assert.equal(row0.updated_at, origTs);
	assert.ok(row0.importance < 0.35);

	db.close();
});

test('inspector and shield routes expose tier filtering, rebalance, and categorized shield entries', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const getConfig = () => ({ qq: {}, learning: {}, memory: {} });
	const fishShield = new FishShield({ db, getConfig });
	fishShield.shieldManual('10001', { nickname: '复读机一号', groupId: '999', reason: '刷屏菜单Bot' });
	fishShield.allowHighHumanlike('10002', { nickname: 'GLM示例鱼', groupId: '999', reason: '高拟人放行' });
	fishShield.whitelistHuman('10003', { nickname: '群友小张', groupId: '999', reason: '外部判别助手鉴定 human (采样60)' });

	const now = 1_760_000_000_000;
	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '人工偏低重要度的临时印象记录', importance: 0.65, now });

	const { server, baseUrl } = await startTestServer({
		db,
		fishShield,
		getConfig: () => ({ qq: {}, learning: {}, memory: {} })
	});

	try {
		const addRes = await fetch(`${baseUrl}/inspector/memory-add`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ownerId: 'user:master', scope: 'private', kind: 'episode', tier: 1, content: '随口提到今天下雨没带伞' })
		}).then((r) => r.json());
		assert.equal(addRes.ok, true);

		const listRes = await fetch(`${baseUrl}/inspector/memories?tier=1&sort=importance_asc`).then((r) => r.json());
		assert.equal(listRes.ok, true);
		assert.equal(listRes.items.length, 1);
		assert.equal(listRes.tierCounts[1], 1);
		assert.equal(listRes.tierCounts[3], 1);

		const rebRes = await fetch(`${baseUrl}/inspector/rebalance-tiers`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ dryRun: true })
		}).then((r) => r.json());
		assert.equal(rebRes.ok, true);
		assert.equal(rebRes.total, 2);

		const shRes = await fetch(`${baseUrl}/learning/shield`).then((r) => r.json());
		assert.equal(shRes.ok, true);
		const byCat = Object.fromEntries(shRes.entries.map((e) => [e.user_id, e.category]));
		assert.equal(byCat['10001'], 'shielded');
		assert.equal(byCat['10002'], 'humanlike_ai');
		assert.equal(byCat['10003'], 'whitelist');
	} finally {
		server.close();
		db.close();
	}
});

test('lib/client.js keeps classic syntax without useMemo/useCallback and includes tiered inspector & categorized shield tabs', () => {
	const clientCode = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	const cssCode = readFileSync(new URL('../lib/panel.css', import.meta.url), 'utf8');

	assert.ok(!/useMemo|useCallback/.test(clientCode), '禁止在 lib/client.js 使用 useMemo/useCallback');
	assert.ok(clientCode.includes('MEMORY_TIERS'));
	assert.ok(clientCode.includes('重评存量分级'));
	assert.ok(clientCode.includes('分类名单检视'));
	assert.ok(clientCode.includes('switchRosterTab'));
	assert.ok(cssCode.includes('.fc-mini-kpis'));
	assert.ok(cssCode.includes('.fc-ctrl-grid'));
	assert.ok(cssCode.includes('.fc-tier-badge'));

	let loadedSpec = null;
	vm.runInNewContext(clientCode, {
		window: { __ModuleLoader__: { load(spec) { loadedSpec = spec; } } }
	});
	assert.equal(loadedSpec.id, 'dsh-fish-core');
});
