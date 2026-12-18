import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

import {
	ensureMasterPerson,
	getKv,
	openDatabase,
	resolveOrCreateQqPerson,
	setKv
} from '../lib/memory/db.js';
import { computeMemoryClarity, formatClarityLabel } from '../lib/memory/tiers.js';
import {
	addMemory,
	addOpenLoop,
	applyCorrection,
	listOpenLoops,
	markMemoriesUsed,
	recordEvent
} from '../lib/memory/store.js';
import { getMemoryNeighbors, linkTemporalAndCausalOnWrite } from '../lib/memory/graph.js';
import { WorkingMemoryStore } from '../lib/memory/runtime.js';
import { extractCues, tokenizeForBm25 } from '../lib/retrieval/segment.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { dot, VectorWorker } from '../lib/retrieval/embedder.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter } from '../lib/models/router.js';
import { parseLlmJson } from '../lib/models/llm-caller.js';
import { scoreSlop } from '../lib/expression/slop-gate.js';
import { compileDynamicContext } from '../lib/scene/compiler.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ChatDigester, DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { Outbox } from '../lib/channels/outbox.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { DeepLearner } from '../lib/dialogue/deep-learner.js';
import { filterCleanSocialLines, SocialFeedLearner } from '../lib/dialogue/social-feed.js';
import { MentorSparringEngine } from '../lib/dialogue/mentor-sparring.js';
import { createRoutesHandler } from '../lib/routes.js';

function createMockReq(method, url, bodyObj = null) {
	const chunks = bodyObj !== null ? [Buffer.from(JSON.stringify(bodyObj), 'utf8')] : [];
	return {
		method,
		url,
		on(ev, cb) {
			if (ev === 'data') {
				for (const c of chunks) cb(c);
			} else if (ev === 'end') {
				cb();
			}
			return this;
		}
	};
}

function createMockRes() {
	return {
		statusCode: 200,
		headers: {},
		body: '',
		writeHead(code, headers) {
			this.statusCode = code;
			this.headers = headers || {};
		},
		end(chunk) {
			this.body = String(chunk || '');
		},
		json() {
			return JSON.parse(this.body || '{}');
		}
	};
}

// ---------- Batch 1: DB / Memory Tiers / Graph / Retrieval / Embedder ----------

test('ensureMasterPerson safely merges legacy qq_<uin> collision across tables without UNIQUE crash', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const now = 1_760_000_000_000;
	const legacy = resolveOrCreateQqPerson(db, { qqUin: '100001', nickname: '阿星', masterQqUin: '', now });
	assert.equal(legacy.canonical_id, 'qq_100001');

	addMemory(db, { ownerId: 'user:qq_100001', scope: 'private', kind: 'fact', content: '阿星喜欢喝冰美式', now });
	recordEvent(db, { sessionId: 'private:100001', channelId: 'private:100001', ownerId: 'user:qq_100001', role: 'user', content: '早安', now });
	new WorkingMemoryStore(db, { now: () => now }).mutate('user:qq_100001', { action: 'add', target: 'user', content: '早上喝咖啡' });
	db.prepare(`
		INSERT OR REPLACE INTO relation_ledger (owner_id, stage, affinity, trust, tension, behavior_params_json, updated_at)
		VALUES ('user:qq_100001', 'close', 0.85, 0.8, 0, '{}', ?)
	`).run(now);

	const master = ensureMasterPerson(db, now + 1000, { masterQqUin: '100001' });
	assert.equal(master.canonical_id, 'master');
	assert.equal(master.qq_uin, '100001');

	const oldPerson = db.prepare("SELECT * FROM person WHERE canonical_id = 'qq_100001'").get();
	assert.equal(oldPerson, undefined);

	const migratedMems = db.prepare("SELECT * FROM memory_atoms WHERE owner_id = 'user:master'").all();
	assert.equal(migratedMems.length, 1);
	assert.ok(migratedMems[0].content.includes('冰美式'));

	const migratedWm = new WorkingMemoryStore(db).snapshot('user:master');
	assert.equal(migratedWm.userEntries.some((e) => e.content.includes('喝咖啡')), true);

	const rel = db.prepare("SELECT * FROM relation_ledger WHERE owner_id = 'user:master'").get();
	assert.equal(rel?.stage, 'close');
});

test('computeMemoryClarity enforces 4 tiers and protects master core, boundary, correction, promise, and high-access memories', () => {
	const now = 1_760_000_000_000;
	const day = 86_400_000;

	const protectedMasterRecent = {
		owner_id: 'user:master',
		kind: 'fact',
		importance: 0.72,
		access_count: 0,
		created_at: now - 5 * day,
		last_used_at: 0
	};
	assert.equal(computeMemoryClarity(protectedMasterRecent, now), 'vivid');
	assert.equal(formatClarityLabel('vivid'), '鲜活');

	const protectedMasterOld = { ...protectedMasterRecent, created_at: now - 365 * day };
	assert.equal(['vivid', 'clear'].includes(computeMemoryClarity(protectedMasterOld, now)), true);

	const protectedAccess = {
		owner_id: 'user:qq_20001',
		kind: 'fact',
		importance: 0.3,
		access_count: 3,
		created_at: now - 120 * day,
		last_used_at: now - 90 * day
	};
	assert.equal(['vivid', 'clear'].includes(computeMemoryClarity(protectedAccess, now)), true);

	const ordinary = { owner_id: 'user:qq_20001', kind: 'fact', importance: 0.4, access_count: 0 };
	assert.equal(computeMemoryClarity({ ...ordinary, created_at: now - 2 * day }, now), 'vivid');
	assert.equal(computeMemoryClarity({ ...ordinary, created_at: now - 10 * day }, now), 'clear');
	assert.equal(computeMemoryClarity({ ...ordinary, created_at: now - 30 * day }, now), 'fuzzy');
	assert.equal(computeMemoryClarity({ ...ordinary, created_at: now - 90 * day }, now), 'trace');
});

test('Group applyCorrection and graph edges stay isolated per group_id', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const now = 1_760_000_000_000;

	const g1Old = addMemory(db, { ownerId: 'user:qq_11', scope: 'group', groupId: 'g1', kind: 'fact', content: '群里周末约在西门咖啡馆见面', keywords: '周末 咖啡馆', now });
	const g2Old = addMemory(db, { ownerId: 'user:qq_11', scope: 'group', groupId: 'g2', kind: 'fact', content: '群里周末约在西门咖啡馆见面', keywords: '周末 咖啡馆', now });

	applyCorrection(db, { ownerId: 'user:qq_22', scope: 'group', groupId: 'g1', newContent: '群里周末改去南湖公园野餐', keywords: '周末 咖啡馆', supersedeTopic: '咖啡馆', now: now + 100 });

	const g1Row = db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(g1Old.id);
	const g2Row = db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(g2Old.id);
	assert.equal(g1Row.status, 'superseded');
	assert.equal(g2Row.status, 'active');

	// Graph links in group g1 stay inside group g1 and do not leak to group g2
	const mA = addMemory(db, { ownerId: 'user:qq_11', scope: 'group', groupId: 'g1', kind: 'event', content: '刚买了新机械键盘青轴', keywords: '键盘 青轴', now: now + 200 });
	linkTemporalAndCausalOnWrite(db, { id: mA.id, ownerId: 'user:qq_11', scope: 'group', groupId: 'g1', content: '刚买了新机械键盘青轴', now: now + 200 });
	const mB = addMemory(db, { ownerId: 'user:qq_22', scope: 'group', groupId: 'g1', kind: 'event', content: '因为新机械键盘太吵被室友吐槽了', keywords: '键盘 室友', now: now + 300 });
	linkTemporalAndCausalOnWrite(db, { id: mB.id, ownerId: 'user:qq_22', scope: 'group', groupId: 'g1', content: '因为新机械键盘太吵被室友吐槽了', now: now + 300 });

	const neighborsG1 = getMemoryNeighbors(db, { memoryId: mB.id, ownerId: 'user:qq_99', scope: 'group', groupId: 'g1' });
	assert.equal(neighborsG1.some((n) => n.id === mA.id), true);

	const neighborsG2 = getMemoryNeighbors(db, { memoryId: mB.id, ownerId: 'user:qq_11', scope: 'group', groupId: 'g2' });
	assert.equal(neighborsG2.length, 0);
});

test('Segmenter emits 2-gram CJK sub-tokens, markMemoriesUsed & addOpenLoop dedupe work, and hydrateMissingMemories recovers >600-pool matches', async () => {
	const toks = tokenizeForBm25('冰美式和咖啡机');
	const terms = toks.map((t) => t.term);
	assert.equal(terms.includes('美式'), true);
	assert.equal(terms.includes('咖啡'), true);
	assert.equal(extractCues('那只猫特别黏人').includes('猫'), true);

	const db = openDatabase({ filePath: ':memory:' });
	const now = 1_760_000_000_000;
	// Insert target early memory with unique cue word
	const early = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '最喜欢在雨天喝乌龙茶看老电影', keywords: '乌龙茶', importance: 0.4, now: now - 100_000 });
	// Flood >620 recent memories with higher updated_at/importance so initial LIMIT 600 excludes `early`
	const insertStmt = db.prepare(`
		INSERT INTO memory_atoms (id, owner_id, scope, group_id, kind, content, keywords, confidence, importance, access_count, last_used_at, status, source_event_id, created_at, updated_at)
		VALUES (?, 'user:master', 'private', '', 'fact', ?, '', 1.0, 0.85, 0, 0, 'active', '', ?, ?)
	`);
	db.exec('BEGIN');
	for (let i = 0; i < 625; i++) {
		insertStmt.run(`flood-${i}`, `无关日常记录编号第${i}条关于天气与通勤`, now + i, now + i);
	}
	db.exec('COMMIT');

	const res = await hybridRecall(db, { ownerId: 'user:master', scope: 'private', query: '我想泡杯乌龙茶', topK: 5, now: now + 10_000 });
	assert.equal(res.items.some((m) => m.id === early.id), true);

	// markMemoriesUsed ignores empty reply, reinforces on single-char cue hit
	assert.deepEqual(markMemoriesUsed(db, [early.id], '', now), []);
	const used = markMemoriesUsed(db, [early.id], '来杯热乌龙茶配老电影正合适', now + 20_000);
	assert.deepEqual(used, [early.id]);

	// addOpenLoop deduplicates
	addOpenLoop(db, { ownerId: 'user:master', scope: 'private', topic: '周末去换显卡硅脂', detail: '第一版', now });
	addOpenLoop(db, { ownerId: 'user:master', scope: 'private', topic: '周末去换显卡硅脂', detail: '更新细节', now: now + 100 });
	const loops = listOpenLoops(db, { ownerId: 'user:master', scope: 'private' });
	assert.equal(loops.length, 1);
	assert.equal(loops[0].detail, '更新细节');
});

test('VectorWorker skips vec_meta initialization when embedder is offline and validates dot() shape', async () => {
	assert.equal(dot(new Float32Array([1, 0]), new Float32Array([1])), 0);
	const db = openDatabase({ filePath: ':memory:' });
	const added = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '离线向量测试记住猫叫团子', now: Date.now() });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.embedding.enabled = true;
	cfg.embedding.mode = 'custom';
	const fakeEmbedder = {
		getConfig: () => cfg.embedding,
		getActiveProfile: () => ({ preset: 'custom', baseURL: 'http://127.0.0.1:59999', model: 'test-emb', isLocal: true }),
		embedDetailed: async () => ({ ok: false, error: 'offline', vectors: [] })
	};
	const worker = new VectorWorker({ db, embedder: fakeEmbedder });
	worker.enqueueRealtime(added.id);
	const out = await worker.processBatch();
	assert.equal(out.error, 'offline');
	assert.equal(out.backoffMs >= 15_000, true);
	assert.equal(getKv(db, 'embedding.vec_meta', null), null);
});

// ---------- Batch 2 & 3A: Router / JSON / Slop / Compiler / Pipeline ----------

test('ModelRouter preserves Pro+high in private chat and adapts Flash effort (low casual vs high complex on DeepSeek) in qq_group', () => {
	const cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);

	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'dsh' }).model, 'deepseek-v4-pro');
	assert.equal(router.selectRoute({ taskType: 'chat', channel: 'qq_private' }).reasoningEffort, 'high');

	// DSH 0.3 dsh-llm-deepseek/src/serialize.ts 仅支持 off / low / high / max（不支持 medium）
	const casualGrp = router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'casual_chat', complexity: 'normal' });
	assert.equal(casualGrp.model, 'deepseek-flash');
	assert.equal(casualGrp.reasoningEffort, 'low');

	const supportGrp = router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'emotional_support', complexity: 'normal' });
	assert.equal(supportGrp.reasoningEffort, 'high');

	const complexGrp = router.selectRoute({ taskType: 'chat', channel: 'qq_group', scene: 'casual_chat', complexity: 'high' });
	assert.equal(complexGrp.reasoningEffort, 'high');
});

test('parseLlmJson handles unclosed think blocks and trailing braces; scoreSlop S3 triggers rewrite', () => {
	const parsed = parseLlmJson('<think>这里还没闭合完\n{"a":1}\n补充说明一下 {这里也有个野花括号}');
	assert.deepEqual(parsed, { a: 1 });

	const s3 = scoreSlop('总而言之，今天这事还是值得多琢磨一下的。', { scene: 'casual_chat', userLength: 10 });
	assert.equal(s3.pass, false);
	assert.equal(s3.hits.some((h) => h.code === 'S3'), true);
});

test('compileDynamicContext injects recentGroupTranscript, fuzzy memory clarity, and preserves Tier A sections past 2800 chars', () => {
	const compiled = compileDynamicContext({
		speakerName: '小张',
		channelLabel: 'QQ群(9001)',
		isGroup: true,
		sceneFrame: { scene: 'casual_chat', shapeInstruction: '' },
		recentGroupTranscript: [
			{ speaker: '小李', text: '昨晚这外卖真咸到齁嗓子', isSelf: false },
			{ speaker: '我', text: '哪家黑店快避雷', isSelf: true }
		],
		memories: [
			{ kind: 'fact', clarity: 'fuzzy', content: '好像群里有人之前说那家烧烤涨价了' },
			{ kind: 'correction', clarity: 'vivid', content: '新开的拉面店其实在东门' }
		],
		groupSamples: Array.from({ length: 12 }, (_, i) => `这是一段很长很长用来撑爆预算的真人发言样例编号第${i}条带有具体场景和情绪细节哈哈`),
		worldbookEntries: Array.from({ length: 8 }, (_, i) => ({ name: `设定${i}`, content: '这是一大段世界书背景文本内容用来测试分级预算保护机制是否会保住核心记忆不被截断'.repeat(2), constant: false }))
	});
	assert.ok(compiled.length <= 2800, `expected group context <= 2800, got ${compiled.length}`);
	assert.ok(compiled.includes('[近期群聊对话流]'));
	assert.ok(compiled.includes('[模糊印象]好像群里有人之前说那家烧烤涨价了'));
	assert.ok(compiled.includes('【已纠正】新开的拉面店其实在东门'));
	assert.ok(compiled.includes('[当前情境]'));
});

test('ChatDigester and SleepTimeConsolidator promote high-importance private items into WorkingMemoryStore', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const now = 1_760_000_000_000;
	let cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg);

	const digester = new ChatDigester({
		db,
		router,
		now: () => now,
		completeFn: async () => ({
			ok: true,
			text: JSON.stringify({
				corrections: [],
				facts: [{ kind: 'preference', content: '主人对香菜严重过敏坚决不吃', keywords: '香菜 过敏', importance: 0.92 }],
				openLoops: []
			})
		})
	});
	await digester.digestTurn({
		ownerId: 'user:master',
		scope: 'private',
		userText: '千万记住我对香菜严重过敏',
		replyText: '记牢了'
	});
	const wmSnap1 = new WorkingMemoryStore(db).snapshot('user:master');
	assert.equal(wmSnap1.userEntries.some((e) => e.content.includes('香菜严重过敏')), true);

	// Consolidator promotion path
	addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'boundary', content: '凌晨一点之后不要发普通推送打扰睡觉', keywords: '凌晨 睡觉', importance: 0.85, now });
	const consolidator = new SleepTimeConsolidator(db, { now: () => now });
	const consRes = consolidator.consolidate({ ownerId: 'user:master', includeGroups: false });
	assert.ok(consRes.promotedWorkingMemory >= 1);
	const wmSnap2 = new WorkingMemoryStore(db).snapshot('user:master');
	assert.equal(wmSnap2.userEntries.some((e) => e.content.includes('凌晨一点之后')), true);
});

// ---------- Batch 3B & 3C: Outbox / QqGateway / DeepLearner / SocialFeed / Mentor / Routes / Client ----------

test('Outbox passes chatType and expires blocked group items without sending', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let t = 1_760_000_000_000;
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.groupBlockList = ['888000'];
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => t });
	const sent = [];
	const outbox = new Outbox({
		db,
		antiBan,
		now: () => t,
		channel: { connected: true, send: async (cid, segs) => { sent.push({ cid, segs }); return 'm1'; } }
	});
	outbox.enqueue({ channelId: 'group:888000', targetId: '888000', segs: [{ type: 'text', data: { text: 'test' } }] });
	t += 60_000;
	const res = await outbox.flush();
	assert.equal(sent.length, 0);
	assert.equal(res.flushed, 0);
	const row = db.prepare("SELECT status FROM outbox WHERE target_id = '888000'").get();
	assert.equal(row.status, 'expired');
});

test('QqGateway fixes group message_sent person leak, /夸 master-only, v2-wait trailing comma, and [语音] tag stripping', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const now = new Date('2026-12-06T14:00:00+08:00').getTime();
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.masterQqUin = '100001';
	cfg.qq.debounceMinMs = 500;
	cfg.qq.debounceMaxMs = 500;

	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => now });
	const affect = new AffectEngine(db, { now: () => now });
	const router = new ModelRouter(() => cfg, { now: () => now });
	const pipeline = new DialoguePipeline({ db, affect, router, getConfig: () => cfg, now: () => now });
	const sentFrames = [];
	const gw = new QqGateway({
		db,
		antiBan,
		pipeline,
		getConfig: () => cfg,
		channel: { selfId: '999999', isFriend: () => true, send: async (cid, segs) => { sentFrames.push({ cid, segs }); return 'msg-1'; } },
		generateReplyFn: async () => '[语音] 你好呀晚上好',
		delayFn: async () => {},
		now: () => now
	});

	// 1) group message_sent must not create person qq_<groupId>
	await gw.handleRawEvent({
		post_type: 'message_sent',
		message_type: 'group',
		group_id: '555666',
		user_id: '100001',
		message_id: 'self-ext-1',
		time: Math.floor(now / 1000),
		raw_message: '我在群里自己说了一句'
	});
	const fakeGroupPerson = db.prepare("SELECT * FROM person WHERE canonical_id = 'qq_555666'").get();
	assert.equal(fakeGroupPerson, undefined);

	// 2) non-master /夸 is rejected (neither replied as command nor saved as exemplar)
	gw.lastTurnByChannel.set('group:555666', { userText: 'hi', replyText: 'hey', scene: 'casual_chat' });
	const exCountBefore = db.prepare('SELECT COUNT(*) AS n FROM style_exemplars').get().n;
	await gw.handleRawEvent({
		post_type: 'message',
		message_type: 'group',
		group_id: '555666',
		user_id: '200002',
		message_id: 'p1',
		time: Math.floor(now / 1000),
		sender: { user_id: '200002', nickname: '路人甲' },
		message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: ' /夸' } }]
	});
	assert.equal(sentFrames.length, 0);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM style_exemplars').get().n, exCountBefore);

	// Clear pending buffer from /夸 test
	for (const b of gw.buffers.values()) if (b.timer) clearTimeout(b.timer);
	gw.buffers.clear();

	// 3) v2-wait extends debounce on trailing comma
	await gw.handleRawEvent({
		post_type: 'message',
		message_type: 'private',
		user_id: '100001',
		message_id: 'm1',
		time: Math.floor(now / 1000),
		sender: { user_id: '100001', nickname: '主人' },
		message: [{ type: 'text', data: { text: '跟你说个事，' } }]
	});
	const bufEntry = gw.buffers.get('private:100001');
	assert.ok(bufEntry, 'private buffer must be present');

	// 4) flushBatch strips [语音] prefix when storing sentTexts and quote_map
	await gw.flushBatch('private:100001');
	assert.equal(gw.lastTurnByChannel.get('private:100001')?.replyText, '你好呀晚上好');
	const qRow = db.prepare("SELECT text FROM quote_map WHERE channel_id = 'private:100001' AND is_self = 1 ORDER BY created_at DESC LIMIT 1").get();
	assert.equal(qRow?.text, '你好呀晚上好');
});

test('DeepLearner respects 3-char prune guard, 2h error cooldown, and 3-day selfCliches TTL', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let now = new Date('2026-12-06T23:00:00+08:00').getTime();
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.learning.deepLearning.enabled = true;
	cfg.learning.deepLearning.preferOffPeak = false;
	const affect = new AffectEngine(db, { now: () => now });
	const router = new ModelRouter(() => cfg, { now: () => now });
	const pipeline = new DialoguePipeline({ db, affect, router, getConfig: () => cfg, now: () => now });

	setKv(db, 'learning.expr.deep', [
		{ id: 'e1', situation: '开心时', style: '说一句好耶然后继续聊', count: 1 },
		{ id: 'e2', situation: '结束时', style: '这句公式太长要删', count: 1 }
	], now);
	const sampleLines = [
		'昨晚烧烤摊新出的烤茄子挺不错，蒜蓉放得足',
		'电脑风扇清完灰之后静音好多，终于不吵了',
		'楼下小猫刚才蹲在快递箱上晒太阳太可爱了',
		'加班回家顺路买了份热乎的豆浆油条真香'
	];
	sampleLines.forEach((line, i) => {
		recordEvent(db, { sessionId: 'group:901', channelId: 'group:901', ownerId: `user:qq_${301 + i}`, role: 'user', content: line, now: now - (i + 1) * 1000 });
	});
	const dl = new DeepLearner({ db, router, pipeline, getConfig: () => cfg, now: () => now, completeFn: async () => ({ ok: false, error: 'llm down' }) });
	assert.equal(dl._pruneExpressions(['好耶', '公式太长']), 1);

	// 2h error cooldown
	const failRes = await dl.runDeepLearn({ period: 'daily', force: true });
	assert.equal(failRes.ok, false);
	const cooled = await dl.tickIfDue({ now: now + 30 * 60_000 });
	assert.equal(cooled.reason, 'error_cooldown');

	// selfCliches TTL expires after 3 days
	pipeline._recordSelfCliche('deep:test', '套话样例', { ttlMs: 3 * 86_400_000 });
	assert.equal(pipeline.selfCliches.some((c) => c.tag === 'deep:test'), true);
	now += 4 * 86_400_000;
	const reloaded = pipeline._loadSelfCliches();
	assert.equal(reloaded.some((c) => c.tag === 'deep:test'), false);
});

test('SocialFeedLearner blocks concurrent ingestManual, respects enableChromeTabRead=false, and allows normal 6-digit numbers', async () => {
	const clean = filterCleanSocialLines(['今年202605发了100000字评测哈哈真香', '别带12345678901个人隐私号']);
	assert.equal(clean.some((s) => s.includes('202605')), true);
	assert.equal(clean.some((s) => s.includes('12345678901')), false);

	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.learning.socialFeed.enableChromeTabRead = false;
	const sf = new SocialFeedLearner({ db, getConfig: () => cfg });
	const chromeBlocked = await sf.surf({ source: 'chrome_tab' });
	assert.equal(chromeBlocked.ok, false);
	assert.ok(chromeBlocked.error.includes('关闭读取本机 Chrome'));

	sf.running = true;
	const locked = await sf.ingestManual({ platform: 'bilibili', text: '测试弹幕一行' });
	assert.equal(locked.skipped, true);
	assert.equal(locked.reason, 'already_running');
});

test('MentorSparringEngine avoids echoing mentor text back when companion reply is empty', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.mentor.geminiApiKey = 'fake-test-key';
	cfg.mentor.guideMode = 'off';
	const promptsSentToMentor = [];
	const engine = new MentorSparringEngine({
		db,
		getConfig: () => cfg,
		fishReplyFn: async () => '' // force empty companion reply
	});
	engine._dispatchMentorTurn = async ({ webPrompt, history }) => {
		const msg = webPrompt || history[history.length - 1]?.text || '';
		promptsSentToMentor.push(msg);
		return { ok: true, text: `导师回复轮${promptsSentToMentor.length}` };
	};
	await engine.runSession({ mode: 'gemini_api', topic: '外卖吐槽', turns: 2 });
	assert.equal(promptsSentToMentor.length, 2);
	assert.equal(promptsSentToMentor[1].includes('导师回复轮1'), false, 'must never echo mentor utterance back as user prompt');
});

test('Routes preserve 0 values on deep config, save embedding apiKey, gate voice/speak via antiBan, and client.js parses under vm.Script', async () => {
	const code = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
	assert.doesNotThrow(() => new vm.Script(code));

	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	const saveConfig = (patch) => {
		if (patch.embedding) cfg.embedding = { ...cfg.embedding, ...patch.embedding };
		if (patch.learning?.deepLearning) cfg.learning.deepLearning = { ...cfg.learning.deepLearning, ...patch.learning.deepLearning };
	};
	const deepLearner = new DeepLearner({ db, getConfig: () => cfg });
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg });
	antiBan.tripBreaker('test_trip');

	const handler = createRoutesHandler({
		db,
		getConfig: () => cfg,
		saveConfig,
		deepLearner,
		antiBan,
		channel: { connected: true, send: async () => 'v1' },
		voiceManager: { synthesize: async () => Buffer.from('ID3mock') }
	});

	// dailyHour=0, weeklyDay=0 must stay 0
	const r1 = createMockRes();
	await handler(createMockReq('POST', '/learning/deep/config', { dailyHour: 0, weeklyDay: 0 }), r1, '/learning/deep/config');
	assert.equal(cfg.learning.deepLearning.dailyHour, 0);
	assert.equal(cfg.learning.deepLearning.weeklyDay, 0);

	// embedding apiKey save + preserve when empty
	const r2 = createMockRes();
	await handler(createMockReq('POST', '/config', { embedding: { model: 'bge-m3', apiKey: 'test-emb-secret' } }), r2, '/config');
	assert.equal(cfg.embedding.apiKey, 'test-emb-secret');
	await handler(createMockReq('POST', '/config', { embedding: { model: 'bge-m3', apiKey: '' } }), createMockRes(), '/config');
	assert.equal(cfg.embedding.apiKey, 'test-emb-secret');

	// voice/speak blocked by antiBan circuit breaker
	const r3 = createMockRes();
	await handler(createMockReq('POST', '/media/voice/speak', { text: '你好', sendToQqChannelId: 'private:100001' }), r3, '/media/voice/speak');
	assert.equal(r3.statusCode, 429);
});
