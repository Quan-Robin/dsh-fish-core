import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { EventEmitter } from 'node:events';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { EntrainmentEngine, PersonDialectStore, extractStyleVector } from '../lib/expression/entrainment.js';
import { buildReadabilityDirective, computeToneState, detectLanguageProfile } from '../lib/expression/pragmatics.js';
import { MemeWikiStore, lookupUserTaughtOverlay, recordUserTaughtMeme } from '../lib/memory/memewiki.js';
import { chunkEventLedgerToBlocks, listEpisodeBlocks, loadSessionCheckpoint, saveSessionCheckpoint } from '../lib/memory/chunker.js';
import { MetricsAggregator, evaluateFailureLights } from '../lib/eval/metrics.js';
import {
	applyWeeklyGrowth,
	buildKnowledgeBoundaryDirective,
	buildPresenceDirective,
	detectAndCrystallizeRituals,
	ensureSelfEntity,
	matchActiveRitual,
	pickGentlePrivateThought,
	recordNocturnalThought
} from '../lib/persona/inner-life.js';
import { KurolaceReranker } from '../lib/retrieval/kurolace-reranker.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { createRoutesHandler } from '../lib/routes.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { ModelRouter, UsageTracker, dateKeyOf } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';

function invokeMockRoute(handler, { method = 'GET', subPath = '/', body = null } = {}) {
	return new Promise((resolve, reject) => {
		const req = new EventEmitter();
		req.method = method;
		req.url = subPath;
		let statusCode = 200;
		let rawBody = '';
		const res = {
			writeHead(code) { statusCode = code; },
			end(chunk) {
				rawBody += chunk ? Buffer.from(chunk).toString('utf8') : '';
				try {
					resolve({ statusCode, json: rawBody ? JSON.parse(rawBody) : null, rawBody });
				} catch {
					resolve({ statusCode, json: null, rawBody });
				}
			}
		};
		Promise.resolve(handler(req, res, subPath)).catch(reject);
		queueMicrotask(() => {
			if (body !== null && body !== undefined) {
				req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
			}
			req.emit('end');
		});
	});
}

test('Phase 3 schema creates all new tables and ensureSelfEntity preserves immutable born_at', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const expectedTables = [
		'self_identity', 'style_profiles', 'person_dialect',
		'episode_blocks', 'session_checkpoints', 'metric_daily',
		'rituals', 'private_thoughts'
	];
	for (const tbl of expectedTables) {
		const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
		assert.ok(row, `Missing table: ${tbl}`);
	}
	const t1 = 1_760_000_000_000;
	const t2 = 1_760_500_000_000;
	const first = ensureSelfEntity(db, { presetId: 'whale_girl', presenceMode: 'candid' }, t1);
	const second = ensureSelfEntity(db, { presetId: 'cat_fewshot', presenceMode: 'playful' }, t2);
	assert.equal(first.born_at, t1);
	assert.equal(second.born_at, t1);
	assert.equal(second.continuity_key, first.continuity_key);
	assert.equal(second.persona_id, 'cat_fewshot');
	assert.equal(second.presence_mode, 'playful');
	db.close();
});

test('EntrainmentEngine bounds coupling alpha<=0.35 and PersonDialectStore renders hints', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const vec = extractStyleVector('哈哈哈哈绝了这个！！！hello???');
	assert.equal(vec.length, 12);
	const ent = new EntrainmentEngine(db);
	let last = null;
	for (let i = 0; i < 5; i++) {
		last = ent.observeUserMessage({
			ownerId: 'user:master',
			text: '哈哈哈哈笑死我了今天这个事情真的绝了！而且还带了一点英文 nice 节奏感拉满',
			intimacy: 1.0
		});
	}
	assert.ok(last.alpha <= 0.35);
	assert.equal(last.samples, 5);
	const hint = ent.buildEntrainmentHint('user:master', { minSamples: 3 });
	assert.match(hint, /表面节奏默契/);

	const dialect = new PersonDialectStore(db);
	dialect.upsert('user:master', { nickname: '阿鱼哥', lengthPref: 'short' });
	dialect.observePhrase('user:master', '真香定律');
	dialect.observePhrase('user:master', '鱼饼暗号', { asJoke: true });
	const dHint = dialect.renderDialectHint('user:master');
	assert.match(dHint, /阿鱼哥/);
	assert.match(dHint, /真香定律/);
	assert.match(dHint, /鱼饼暗号/);
	db.close();
});

test('Pragmatics computeToneState obeys crisis/distress guardrails and detects scripts', () => {
	const crisis = computeToneState({ affectState: { crisis: true, distress: false, valence: 0.9 }, relationStage: 'close', scene: 'casual_chat' });
	const distressBool = computeToneState({ affectState: { crisis: false, distress: true, valence: 0.1 }, relationStage: 'close', scene: 'casual_chat' });
	const teasing = computeToneState({ affectState: { crisis: false, distress: false, emotion: 'teasing', valence: 0.35 }, relationStage: 'close', scene: 'casual_chat' });
	const lateNight = computeToneState({ affectState: { crisis: false, distress: false, period: 'late_night', energy: 0.35 }, relationStage: 'close', scene: 'casual_chat' });
	const closeAffection = computeToneState({ affectState: { crisis: false, distress: false, emotion: 'affectionate', valence: 0.5, energy: 0.7 }, relationStage: 'close', scene: 'casual_chat' });

	assert.equal(crisis.tone, '认真');
	assert.equal(distressBool.tone, '认真');
	assert.equal(teasing.tone, '损');
	assert.equal(lateNight.tone, '困');
	assert.equal(closeAffection.tone, '撒娇');

	assert.equal(detectLanguageProfile('這個問題其實沒那麼複雜，我們慢慢討論').script, 'zh-hant');
	assert.equal(detectLanguageProfile('Hey what are we having for dinner tonight?').script, 'en');
	assert.equal(detectLanguageProfile('这个问题其实不复杂').script, 'zh-hans');
	assert.match(buildReadabilityDirective('voice_friendly'), /语音/);
	assert.equal(buildReadabilityDirective('standard'), '');
});

test('MemeWikiStore pickForTone respects safety/cooldown and user-taught overlay is non-destructive', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const mw = new MemeWikiStore({ log: () => {} });

	assert.equal(mw.pickForTone({ tone: '损', crisis: true, relationStage: 'close' }), null);
	assert.equal(mw.pickForTone({ tone: '损', distress: 0.6, relationStage: 'close' }), null);
	assert.equal(mw.pickForTone({ tone: '损', scene: 'emotional_support', relationStage: 'close' }), null);
	assert.equal(mw.pickForTone({ tone: '损', relationStage: 'stranger' }), null);

	if (mw.stats().available) {
		const first = mw.pickForTone({ tone: '损', scene: 'casual_chat', relationStage: 'close' });
		assert.ok(first && first.title);
		const second = mw.pickForTone({ tone: '损', scene: 'casual_chat', relationStage: 'close', recentTitles: [first.title] });
		if (second) assert.notEqual(second.title, first.title);
	}

	recordUserTaughtMeme(db, { title: '赛博摸鱼', summary: '指假装看文档其实在神游', ownerId: 'user:master' });
	const overlayHit = lookupUserTaughtOverlay(db, '赛博摸鱼');
	assert.ok(overlayHit && overlayHit.summary.includes('假装看文档'));
	const hitRes = mw.matchForMessage('赛博摸鱼什么意思？', { enabled: true, autoInject: true }, { mainDb: db });
	assert.equal(hitRes.hit, true);
	assert.equal(hitRes.row?.fromOverlay, true);

	mw.close();
	db.close();
});

test('Semantic chunker splits on gap/topic shift and session checkpoints emit resume hint on session switch', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const base = 1_760_000_000_000;
	recordEvent(db, { sessionId: 's1', channelId: 'qq_private', ownerId: 'user:master', role: 'user', content: '橘猫芒果今天又抢冻干吃了', now: base });
	recordEvent(db, { sessionId: 's1', channelId: 'qq_private', ownerId: 'user:master', role: 'assistant', content: '它也太贪吃了吧', now: base + 10_000 });
	recordEvent(db, { sessionId: 's1', channelId: 'qq_private', ownerId: 'user:master', role: 'user', content: '后来我去修了路由器驱动', now: base + 35 * 60_000 });
	recordEvent(db, { sessionId: 's1', channelId: 'qq_private', ownerId: 'user:master', role: 'assistant', content: '修好了网速稳多了吧', now: base + 36 * 60_000 });

	const chunked = chunkEventLedgerToBlocks(db, { ownerId: 'user:master', channelId: 'qq_private', scope: 'private', now: base + 40 * 60_000 });
	assert.equal(chunked.created, 2);
	const blocks = listEpisodeBlocks(db, { ownerId: 'user:master', scope: 'private' });
	assert.equal(blocks.length, 2);

	saveSessionCheckpoint(db, {
		channelId: 'qq_private',
		sessionId: 's1',
		ownerId: 'user:master',
		lastTopic: '橘猫芒果抢冻干',
		lastTone: '撒娇',
		now: base
	});
	const sameSessRecent = loadSessionCheckpoint(db, 'qq_private', { currentSessionId: 's1', now: base + 60_000 });
	assert.equal(sameSessRecent.resumeHint, '');
	const newSessionResume = loadSessionCheckpoint(db, 'qq_private', { currentSessionId: 's2', now: base + 60_000 });
	assert.match(newSessionResume.resumeHint, /橘猫芒果抢冻干/);
	db.close();
});

test('MetricsAggregator and evaluateFailureLights persist daily snapshots and detect red/yellow degradations', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const cfg = DEFAULT_CONFIG;
	const now = new Date('2026-12-09T12:00:00+08:00').getTime();
	const pipeline = new DialoguePipeline({
		db,
		affect: new AffectEngine(db, { now: () => now }),
		router: new ModelRouter(() => cfg),
		usage: new UsageTracker(db, { getConfig: () => cfg, now: () => now }),
		embedder: { enabled: false },
		worker: null,
		getConfig: () => cfg,
		now: () => now
	});

	for (let i = 0; i < 6; i++) {
		db.prepare(`
			INSERT INTO turn_traces (turn_id, session_id, channel, owner_id, scene, recalled_count, fp_gated, slop_score, rewritten, reply_chars, prefix_hash, mood_pct, created_at)
			VALUES (?, 's1', 'qq_private', 'user:master', 'casual_chat', 2, 0, 0, 0, 26, 'samehash', 64, ?)
		`).run(`tr_${i}`, now + i * 1000);
	}
	const agg = new MetricsAggregator(db, { now: () => now });
	const snap = agg.persistDaily({
		dateKey: dateKeyOf(now),
		rerankerStatus: { enabled: true, onnxReady: true, vocabReady: true, lastStatus: { backend: 'onnx' } },
		vectorCoverage: { activeAtoms: 12, vecIndexed: 12 }
	});
	assert.equal(snap.metrics.turnCount, 6);
	assert.equal(snap.metrics.l1PrefixConsistency, 1);
	assert.equal(snap.summary.red, 0);
	assert.equal(agg.listRecentDaily(5).length, 1);

	const degraded = evaluateFailureLights({
		turnCount: 10,
		fpGateRate: 0.9,
		l1PrefixConsistency: 0.3,
		slopRate: 0.3,
		avgReplyChars: 4,
		dailyCostCny: 80
	});
	assert.equal(degraded.F2_fp_gate_overreject, 'red');
	assert.equal(degraded.F3_prefix_cache_thrash, 'red');
	assert.equal(degraded.F5_slop_regression, 'red');
	assert.equal(degraded.F8_length_collapse, 'red');
	assert.equal(degraded.F21_daily_cost_spike, 'red');
	void pipeline;
	db.close();
});

test('Inner-life rituals, nocturnal thought redlines, and weekly growth 5% clamping work safely', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const t0 = new Date('2026-12-01T22:15:00+08:00').getTime();
	for (let d = 0; d < 4; d++) {
		recordEvent(db, {
			sessionId: `s${d}`,
			channelId: 'qq_private',
			ownerId: 'user:master',
			role: 'user',
			content: '晚安啦准备休息',
			now: t0 + d * 86_400_000
		});
	}
	const rituals = detectAndCrystallizeRituals(db, { ownerId: 'user:master', now: t0 + 4 * 86_400_000 });
	assert.ok(rituals.some((r) => r.pattern === '睡前闲聊' && r.count >= 4));
	const rHint = matchActiveRitual(db, { ownerId: 'user:master', now: new Date('2026-12-05T22:20:00+08:00').getTime() });
	assert.match(rHint, /睡前闲聊/);

	const kb = buildKnowledgeBoundaryDirective({ knowsWell: ['日常闲聊'], knowsLittle: ['高能物理'] });
	assert.match(kb, /高能物理/);
	assert.match(buildPresenceDirective('candid'), /不编造|不端着/);

	recordNocturnalThought(db, { kind: 'cringe', content: '刚才突然想起去年把奶茶盖拧反洒了一桌子', now: t0 });
	assert.equal(pickGentlePrivateThought(db, { affectState: { distress: true }, scene: 'casual_chat', now: t0 + 1000 }), '');
	const tHit = pickGentlePrivateThought(db, { affectState: { distress: false }, scene: 'casual_chat', now: t0 + 1000 });
	assert.match(tHit, /奶茶盖/);
	assert.equal(pickGentlePrivateThought(db, { affectState: { distress: false }, scene: 'casual_chat', now: t0 + 2000 }), '');

	for (let i = 0; i < 12; i++) {
		db.prepare(`
			INSERT INTO turn_traces (turn_id, session_id, channel, owner_id, mood_pct, slop_score, created_at)
			VALUES (?, 's1', 'dsh', 'user:master', 75, 0, ?)
		`).run(`wg_${i}`, t0 + i * 1000);
	}
	const g1 = applyWeeklyGrowth(db, { ownerId: 'user:master', now: t0 + 100_000 });
	assert.equal(g1.applied, true);
	assert.ok(Math.abs(g1.dWarmth) <= 0.05);
	assert.ok(Math.abs(g1.dPlay) <= 0.05);
	const g2 = applyWeeklyGrowth(db, { ownerId: 'user:master', now: t0 + 200_000 });
	assert.equal(g2.skipped, true);
	assert.equal(g2.reason, 'cooldown_7d');
	db.close();
});

test('Routes expose /reranker/status, /reranker/test, /metrics/health, /identity, and sanitize reranker.apiKey', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	let cfgState = structuredClone(DEFAULT_CONFIG);
	const reranker = new KurolaceReranker({
		getConfig: () => cfgState.reranker,
		scorePairsFn: async (_q, docs) => docs.map((d) => (d.includes('芒果') ? 1.6 : -2.6))
	});
	const identityStore = new PersonaIdentityStore(db);
	const metrics = new MetricsAggregator(db);
	const handler = createRoutesHandler({
		db,
		gate: { state: { phase: 'ready' } },
		getConfig: () => cfgState,
		saveConfig: (patch) => {
			cfgState = {
				...cfgState,
				...(patch.reranker ? { reranker: { ...cfgState.reranker, ...patch.reranker } } : {})
			};
			return cfgState;
		},
		pipeline: { identityStore, lastXray: null },
		usage: { summary: () => ({}) },
		embedder: { lastProbe: null },
		reranker,
		identityStore,
		metrics,
		worker: { coverage: () => ({ activeAtoms: 0, vecIndexed: 0 }) }
	});

	const cfgSave = await invokeMockRoute(handler, {
		method: 'POST',
		subPath: '/config',
		body: { reranker: { apiKey: 'secret-reranker-key-xyz', topN: 12 } }
	});
	assert.equal(cfgSave.statusCode, 200);
	assert.equal(cfgSave.json.config.reranker.hasApiKey, true);
	assert.equal(cfgSave.json.config.reranker.apiKey, undefined);

	const rrSt = await invokeMockRoute(handler, { method: 'GET', subPath: '/reranker/status' });
	assert.equal(rrSt.statusCode, 200);
	assert.equal(rrSt.json.ok, true);

	const rrTest = await invokeMockRoute(handler, { method: 'POST', subPath: '/reranker/test', body: {} });
	assert.equal(rrTest.statusCode, 200);
	assert.equal(rrTest.json.ok, true);
	assert.match(rrTest.json.items[0].content, /芒果/);

	const postStance = await invokeMockRoute(handler, {
		method: 'POST',
		subPath: '/identity',
		body: { kind: 'stance', topic: '香菜', stance: '坚决不吃香菜' }
	});
	assert.equal(postStance.statusCode, 200);

	const idRes = await invokeMockRoute(handler, { method: 'GET', subPath: '/identity' });
	assert.equal(idRes.statusCode, 200);
	assert.ok(idRes.json.selfIdentity?.continuity_key);
	assert.ok(idRes.json.stances.some((s) => s.topic === '香菜'));

	const healthRes = await invokeMockRoute(handler, { method: 'GET', subPath: '/metrics/health' });
	assert.equal(healthRes.statusCode, 200);
	assert.ok(healthRes.json.lights && healthRes.json.lights.F17_reranker_degraded);
	db.close();
});

test('Live Kurolace INT8 ONNX model ranks Chinese memory #1 and triggers FP-Gate when weights are accessible', async (t) => {
	const modelDir = process.env.FISH_CORE_MODEL_DIR
		|| join(homedir(), '.dsh', 'fish-core', 'models', 'kurolace-reranker-tiny-zh-v1');
	const hasFiles = existsSync(join(modelDir, 'vocab.txt'))
		&& (existsSync(join(modelDir, 'onnx', 'model_quantized.onnx')) || existsSync(join(modelDir, 'model_quantized.onnx')));
	if (!hasFiles) {
		t.skip(`Model directory inaccessible or absent in current execution mode: ${modelDir}`);
		return;
	}
	const rr = new KurolaceReranker({
		getConfig: () => ({ enabled: true, backend: 'onnx', modelDir, fpGateThreshold: -2.0 })
	});
	const res = await rr.rerank('我养的猫叫什么名字，喜欢吃啥？', [
		{ mem: { id: 'noise', kind: 'fact', content: '昨晚十点在超市买了两瓶气泡水' }, finalScore: 0.62, normalizedScore: 0.58 },
		{ mem: { id: 'cat', kind: 'fact', content: '主人养了一只橘猫叫芒果，最爱吃冻干鸡肉' }, finalScore: 0.56, normalizedScore: 0.51 }
	], { allowFpGate: true });
	assert.equal(res.backend, 'onnx');
	assert.equal(res.fpGated, false);
	assert.equal(res.items[0].mem.id, 'cat');
	assert.ok(res.latencyMs >= 0);

	const ood = await rr.rerank('量子纠缠的超距作用原理是什么？', [
		{ mem: { id: 'n1', kind: 'fact', content: '昨晚买了两瓶气泡水' }, finalScore: 0.45, normalizedScore: 0.41 }
	], { allowFpGate: true });
	assert.equal(ood.backend, 'onnx');
	assert.equal(ood.fpGated, true);
	await rr.dispose();
});
