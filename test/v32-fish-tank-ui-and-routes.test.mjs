import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { saveHandoffState, resolveWorkHandoff } from '../lib/memory/chunker.js';
import { TurnReceiptStore } from '../lib/memory/receipts.js';
import { UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG, deepMerge } from '../lib/host/config.js';
import { createRoutesHandler } from '../lib/routes.js';
import { SafePushAdapter } from '../lib/channels/safe-push.js';
import { scrubConfigForBackup } from '../lib/memory/full-backup.js';

function invokeRoute(handler, method, path, body = null) {
	return new Promise((resolve, reject) => {
		const req = new EventEmitter();
		req.method = method;
		req.url = `/api/plugins/fish-core${path}`;
		req.headers = { 'content-type': 'application/json', host: '127.0.0.1' };
		req.destroy = () => {};

		const chunks = [];
		const res = {
			statusCode: 200,
			headers: {},
			writeHead(code, headers = {}) {
				this.statusCode = code;
				this.headers = headers;
			},
			end(data = '') {
				if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
				const text = Buffer.concat(chunks).toString('utf8');
				let json = null;
				try { json = JSON.parse(text); } catch { json = null; }
				resolve({ status: this.statusCode, text, json });
			}
		};

		const subPath = path.split('?')[0];
		Promise.resolve(handler(req, res, subPath)).catch(reject);
		queueMicrotask(() => {
			if (body !== null && method !== 'GET') {
				req.emit('data', Buffer.from(JSON.stringify(body)));
			}
			req.emit('end');
		});
	});
}

test('v32.1: shared-work handoff slides TTL when revisited weekly, expires after 31 idle days', (t) => {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, 1_700_000_000_000);
	const DAY = 86_400_000;
	const t0 = Date.UTC(2026, 0, 1, 12, 0);

	const ev1 = recordEvent(db, { channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '我先走了，山间邮留给你做', now: t0 });
	saveHandoffState(db, { channelId: 'dsh:main', ownerId: 'user:master', workId: '山间邮', assignee: 'assistant', sourceEventId: ev1, now: t0 });

	// 每 14 天续接一次，跨越 60 天仍然有效
	assert.equal(resolveWorkHandoff(db, { channelId: 'dsh:main', query: '山间邮接着写', now: t0 + 14 * DAY })?.assignee, 'assistant');
	assert.equal(resolveWorkHandoff(db, { channelId: 'dsh:main', query: '山间邮接着写', now: t0 + 28 * DAY })?.assignee, 'assistant');
	assert.equal(resolveWorkHandoff(db, { channelId: 'dsh:main', query: '山间邮接着写', now: t0 + 42 * DAY })?.assignee, 'assistant');
	assert.equal(resolveWorkHandoff(db, { channelId: 'dsh:main', query: '山间邮接着写', now: t0 + 60 * DAY })?.assignee, 'assistant');

	// 无人再提超过 31 天，照常过期
	assert.equal(resolveWorkHandoff(db, { channelId: 'dsh:main', query: '山间邮接着写', now: t0 + 92 * DAY }), null);
});

test('v32.2: all Wave 3 HTTP routes (room, pursuits, explain/govern, immortal/fading, archetype, slots, lifecycle, checkup, onboarding, safePush)', async (t) => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-v32-'));
	t.after(() => {
		db.close();
		rmSync(tmpDir, { recursive: true, force: true });
	});
	ensureMasterPerson(db, Date.UTC(2026, 10, 1, 2, 0), { relationStartMode: 'stranger' });
	let cfg = deepMerge(DEFAULT_CONFIG, {});
	const usage = new UsageTracker(db, { getConfig: () => cfg });
	const safePush = new SafePushAdapter({ db, getConfig: () => cfg, usage, notify: () => true });
	const shielded = [];
	const fishShield = {
		setManualStatus(uin, status, meta) { shielded.push({ uin, status, meta }); }
	};
	const handler = createRoutesHandler({
		db,
		gate: { phase: 'ready' },
		getConfig: () => cfg,
		saveConfig: async (patch) => { cfg = deepMerge(cfg, patch); return cfg; },
		usage,
		safePush,
		fishShield,
		dataDir: tmpDir
	});

	// 4 步领养向导
	const onb = await invokeRoute(handler, 'POST', '/onboarding/complete', {
		fishName: '蓝汐',
		masterName: '小橘',
		templateId: 'daily_buddy',
		relationStartMode: 'stranger',
		runtimeProfile: 'living',
		dailyCapRmb: 2,
		enableDesktopProactive: true
	});
	assert.equal(onb.status, 200);
	assert.equal(cfg.ui.onboardingCompleted, true);
	assert.equal(cfg.budget.dailyCapRmb, 2);
	assert.equal(cfg.safePush.enabled, true);

	// 房间快照 + 陪她一会儿 + 追求分叉 + 里程碑
	const snap = await invokeRoute(handler, 'GET', '/room/snapshot');
	assert.equal(snap.status, 200);
	assert.equal(snap.json.personaName, '蓝汐');
	assert.equal((await invokeRoute(handler, 'POST', '/room/keep-company', {})).status, 200);
	const forked = await invokeRoute(handler, 'POST', '/pursuits/fork', { topicHint: '拼图', userText: '先拼四个角', giftTitle: '海边拼图盒' });
	assert.equal(forked.status, 200);
	assert.equal((await invokeRoute(handler, 'GET', '/pursuits')).json.items.length >= 1, true);
	assert.equal((await invokeRoute(handler, 'GET', '/milestones')).json.items.some((m) => m.kind === 'first_meet'), true);
	assert.equal((await invokeRoute(handler, 'GET', '/traits/latent')).status, 200);

	// 记忆策略 + 永远记得 + 快淡忘预览 + 你为什么这么说？ + 6 项治理
	const oldTs = Date.now() - 85 * 86_400_000;
	const evId = recordEvent(db, { channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '我喜欢喝热乌龙茶', now: oldTs });
	const mem = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'event', content: '那天在雨里买了一束白菊', importance: 0.3, sourceEventId: evId, now: oldTs });
	assert.equal((await invokeRoute(handler, 'GET', '/memory/fading')).json.items.some((x) => x.memoryId === mem.id), true);
	assert.equal((await invokeRoute(handler, 'POST', '/memory/immortal', { memoryId: mem.id, immortal: true })).status, 200);
	assert.equal((await invokeRoute(handler, 'GET', '/memory/fading')).json.items.some((x) => x.memoryId === mem.id), false);
	assert.equal((await invokeRoute(handler, 'POST', '/memory/policy', { memoryId: mem.id, patch: { canProactivelyMention: false } })).status, 200);

	const receipts = new TurnReceiptStore(db);
	receipts.upsert({ turnId: 't-wave3', sessionId: 's1', ownerId: 'user:master', reads: [{ tier: 'atoms', id: mem.id }], injected: [{ id: mem.id }], replyExcerpt: '记得那天买的白菊' });
	assert.equal((await invokeRoute(handler, 'GET', '/turn/recent')).json.items[0].turnId, 't-wave3');
	const exp = await invokeRoute(handler, 'GET', '/turn/explain?turnId=t-wave3');
	assert.equal(exp.status, 200);
	assert.equal(exp.json.availableActions.length, 6);
	assert.equal((await invokeRoute(handler, 'POST', '/turn/govern', { memoryId: mem.id, action: 'private_only' })).status, 200);

	// 陪伴原型 + 温和模式 + 费用明细 + 别学这个人/群
	assert.equal((await invokeRoute(handler, 'POST', '/relation/archetype', { archetype: 'quiet_desk_buddy' })).status, 200);
	assert.equal((await invokeRoute(handler, 'GET', '/relation/profile')).json.profile.archetype, 'quiet_desk_buddy');
	assert.equal((await invokeRoute(handler, 'POST', '/tuning/gentle', { enabled: true, hours: 12 })).json.gentleModeActive, true);
	assert.equal((await invokeRoute(handler, 'GET', '/usage/breakdown')).status, 200);
	assert.equal((await invokeRoute(handler, 'POST', '/shield/block-learning', { qqUin: '100001' })).status, 200);
	assert.equal(shielded.length, 1);
	assert.equal((await invokeRoute(handler, 'POST', '/shield/block-learning', { groupId: '200002' })).status, 200);
	assert.ok(cfg.learning.blockedGroups.includes('200002'));

	// 多鱼缸槽位 + 5 选生命周期
	assert.equal((await invokeRoute(handler, 'POST', '/slots/create', { id: 'sea', name: '海盐' })).status, 200);
	assert.equal((await invokeRoute(handler, 'POST', '/slots/switch', { id: 'sea' })).status, 200);
	assert.equal((await invokeRoute(handler, 'GET', '/slots/list')).json.activeId, 'sea');
	const plan = await invokeRoute(handler, 'POST', '/lifecycle/plan', { mode: 'style_only', persona: { voiceRules: '轻声说话' } });
	assert.equal(plan.status, 200);
	assert.equal((await invokeRoute(handler, 'POST', '/lifecycle/apply', { plan: plan.json.plan })).status, 200);
	assert.equal((await invokeRoute(handler, 'GET', '/lifecycle/snapshots')).status, 200);

	// 性格体检 (mockReply) + 备份脱敏覆盖 deviceKey
	const chk = await invokeRoute(handler, 'POST', '/models/checkup/run', { model: 'test-model', saveBaseline: true, mockReply: '嗯嗯我在听呢，慢慢说。' });
	assert.equal(chk.status, 200);
	assert.equal((await invokeRoute(handler, 'GET', '/models/checkup/baseline')).json.baseline.model, 'test-model');

	const scrubbed = scrubConfigForBackup({ persona: { name: 'x' }, safePush: { bark: { deviceKey: 'secret' } } });
	assert.equal(JSON.stringify(scrubbed).includes('secret'), false);
});

test('v32.3: lib/client.js keeps classic ES5 syntax without useMemo/useCallback and exposes 5-entry Fish-Tank Life Mode', () => {
	const src = readFileSync('lib/client.js', 'utf8');
	new vm.Script(src, { filename: 'lib/client.js' });
	assert.equal(/\b(?:useMemo|useCallback)\b/.test(src), false, 'must not use useMemo/useCallback');
	for (const label of ['LIFE_NAV', '🐋 小鱼', '📖 我们的故事', '🧠 她记得的我', '💬 相处方式', '⚙️ 设置', '开发者实验室', '回到鱼缸', '你为什么这么说？', '永远记得', '别学这个人', '性格体检', '领养向导']) {
		assert.ok(src.includes(label), `client.js should include ${label}`);
	}
});
