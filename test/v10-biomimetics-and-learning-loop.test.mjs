import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { replayDay } from '../lib/life/replay.js';
import { auditAndRepairConsistency } from '../lib/life/audit.js';
import { extractPrivateLeak, handlePrivateDiaryInquiry, recordPrivateEvent, writeDualDiary } from '../lib/life/private.js';
import { decideResponseTiming, consumePendingWakeExcuse } from '../lib/respond/timing.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { BatchSlangLearner, bayesianConfidence, listSlangBatches, recordSlangHit, rollbackSlangBatch } from '../lib/dialogue/batch-learner.js';
import { computeStickerPhash, phashDistanceHex, StickerPackStore } from '../lib/media/stickers.js';
import { distillInsights, listActiveInsights, refuteInsight, renderInsightContext } from '../lib/memory/insights.js';
import { appendRawTurn, checkRawLogIntegrity, rebuildLedgerFromRawLogs } from '../lib/memory/raw-log.js';
import { confirmLoopResponse, markLoopBroached } from '../lib/memory/open-loops.js';
import { decayCueWeights, decayMemoryEdges, reinforceCueWeight } from '../lib/memory/graph.js';
import { MetricsAggregator } from '../lib/eval/metrics.js';
import { createRoutesHandler } from '../lib/routes.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { GroupInterjectController } from '../lib/channels/interject-controller.js';
import { enqueueShareDraft } from '../lib/life/draftbox.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';

const NOW = new Date('2026-12-12T15:00:00+08:00').getTime();

function invokeRoute(handler, method, path, body = null) {
	return new Promise((resolve, reject) => {
		let statusCode = 200;
		const req = {
			method,
			url: path,
			on(ev, fn) {
				if (ev === 'data' && body !== null) fn(Buffer.from(JSON.stringify(body), 'utf8'));
				if (ev === 'end') queueMicrotask(fn);
			}
		};
		const res = {
			writeHead(code) { statusCode = code; },
			end(raw) {
				try {
					resolve({ statusCode, body: JSON.parse(String(raw || '{}')) });
				} catch {
					resolve({ statusCode, body: raw });
				}
			}
		};
		Promise.resolve(handler(req, res, path.split('?')[0])).catch(reject);
	});
}

test('v10.1: biomimetic 24h replay, private leak/diary, fact audit & standalone fishd CLI', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);

	for (const seed of [1, 7, 42]) {
		const rep = replayDay({ db, dayKey: '2026-12-12', seed, stepMin: 15, moodPct: 62 });
		assert.ok(rep.idleRatio >= 0.40 && rep.idleRatio <= 0.70, `seed=${seed} idleRatio=${rep.idleRatio}`);
		assert.equal(rep.contradictions, 0);
		assert.equal(rep.unwitnessedCount, 0);
	}

	const pe = recordPrivateEvent(db, {
		dayKey: '2026-12-12',
		kind: 'private_log',
		content: '看中一只灰色绒毛海豹抱枕先放购物车了',
		fragmentHint: '想买海豹抱枕',
		moodTint: '挺松弛',
		now: NOW
	});
	assert.ok(pe && pe.id);
	const dual = writeDualDiary(db, {
		ownerId: 'user:master',
		dayKey: '2026-12-12',
		publicSummary: '今天挺松弛',
		publicBody: '逛了一圈顺便想了想抱枕',
		privateThought: pe.content,
		moodTint: '挺松弛',
		now: NOW
	});
	assert.ok(dual.publicNote && dual.privateEntry);
	const leak = extractPrivateLeak(db, { dayKey: '2026-12-12', limit: 2 });
	assert.ok(leak.fragments.length >= 1 && leak.hint.length > 0 && leak.hint.length <= 160);
	assert.equal(handlePrivateDiaryInquiry(db, pe.id, NOW + 1000).deflected, false);
	assert.equal(handlePrivateDiaryInquiry(db, pe.id, NOW + 2000).deflected, false);
	assert.equal(handlePrivateDiaryInquiry(db, pe.id, NOW + 3000).deflected, true);

	const aud = auditAndRepairConsistency('刚才逛了公园回来超开心', [{ subject: '小鱼', predicate: '逛了', object: '公园', positive: true }]);
	assert.equal(aud.contradictions, 0);

	// 4-way response timing
	const tSleep = decideResponseTiming({ db, lifeState: { isAsleep: true, schedule: { wakeLabel: '08:00' } }, isMaster: true, now: NOW });
	assert.equal(tSleep.mode, 'after');
	assert.equal(decideResponseTiming({ db, lifeState: { isAsleep: false, flow: { active: true, engagement: 0.8, title: '打代码' } }, isMaster: false, now: NOW }).mode, 'afterTask');
	assert.equal(decideResponseTiming({ db, lifeState: { isAsleep: true }, isMaster: false, now: NOW }).mode, 'silent');
	const excuse = consumePendingWakeExcuse(db, NOW + 60_000);
	assert.ok(excuse.includes('刚睡醒'));

	const cliOut = execFileSync(process.execPath, ['scripts/fishd.mjs', '--replay-day', '2026-12-12', '--seed', '42'], { encoding: 'utf8' });
	const cliJson = JSON.parse(cliOut);
	assert.equal(cliJson.ok, true);
	assert.ok(cliJson.idleRatio >= 0.40 && cliJson.idleRatio <= 0.70);
	assert.equal(cliJson.contradictions, 0);

	db.close();
});

test('v10.2: 2-pass sandwich slang + 3-batch rollback, pHash stickers, insights, raw_logs rebuild, open loops, cue decay & routes', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-v10-'));

	try {
		// Batch slang + 3-batch rollback retention
		const slangStore = new SlangStore(db, { now: () => NOW });
		const learner = new BatchSlangLearner({ db, slangStore, now: () => NOW });
		assert.ok(bayesianConfidence(0.6, 0.9) > 0.6);
		const batchIds = [];
		for (let b = 0; b < 4; b++) {
			const res = await learner.learnFromMessages({
				scope: 'group:888',
				lines: Array.from({ length: 14 }, (_, i) => ({
					id: `m_${b}_${i}`,
					userId: i % 2 === 0 ? 'uA' : 'uB',
					nickname: i % 2 === 0 ? '群友A' : '群友B',
					text: i === 5 || i === 6 ? `这波 yyds${b} 绝了哈哈哈` : `普通发言${i}`,
					ts: NOW + b * 100_000 + i * 10_000
				}))
			});
			if (res.batchId && res.learned > 0) batchIds.push(res.batchId);
		}
		const retained = listSlangBatches(db);
		assert.ok(retained.length <= 3 && retained.length >= 1, `retained=${retained.length}`);
		const firstTerm = retained[0].changes?.[0]?.before?.term || 'yyds';
		recordSlangHit(db, { scope: 'group:888', term: firstTerm, positive: true, now: NOW });
		const rb = rollbackSlangBatch(db, retained[0].batchId, NOW + 5000);
		assert.equal(rb.ok, true);

		// Sticker pHash dedup + Bandit + clearByGroup
		const store = new StickerPackStore({
			bundledDir: join(process.cwd(), 'assets', 'stickers'),
			userDir: join(tmpDir, 'stickers'),
			now: () => NOW
		});
		store.syncCatalogToDb(db);
		const bufA = Buffer.alloc(2400, 0x22);
		const bufB = Buffer.alloc(2400, 0x22);
		assert.equal(phashDistanceHex(computeStickerPhash(bufA), computeStickerPhash(bufB)), 0);
		const col1 = store.collectInboundSticker(db, { buffer: bufA, groupId: '888', textHint: '哈哈哈' });
		assert.equal(col1.ok, true);
		const col2 = store.collectInboundSticker(db, { buffer: bufB, groupId: '888', textHint: '哈哈哈' });
		assert.equal(col2.duplicate, true);
		store.recordOutcome(db, { stickerId: 'whale-happy', outcome: 'replied', now: NOW });
		assert.equal(store.clearByGroup(db, '888') >= 1, true);

		// Insights + refutation + raw_logs rebuild
		const m1 = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '主人最近周末经常泡热乌龙茶打代码', now: NOW - 2 * 86400_000 });
		const m2 = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '主人喝乌龙茶不喜欢加糖喜欢配坚果', now: NOW - 86400_000 });
		distillInsights(db, { ownerId: 'user:master', scope: 'private', now: NOW });
		const ins = listActiveInsights(db, { ownerId: 'user:master', scope: 'private', limit: 5 });
		assert.ok(m1.id && m2.id && Array.isArray(ins));
		assert.ok(renderInsightContext(db, { ownerId: 'user:master', scope: 'private', maxChars: 120 }).length <= 120);
		if (ins[0]) assert.equal(refuteInsight(db, ins[0].id, { now: NOW }), true);

		appendRawTurn({ dataDir: tmpDir, ts: NOW, ownerId: 'user:master', channelId: 'private:master', role: 'user', content: '灾备校验台词' });
		const preChk = checkRawLogIntegrity(db, { dataDir: tmpDir, dateKey: '2026-12-12' });
		assert.equal(preChk.ok, false);
		assert.equal(preChk.missing, 1);
		const reb = rebuildLedgerFromRawLogs(db, { dataDir: tmpDir, dateKey: '2026-12-12' });
		assert.ok(reb.ok && reb.inserted >= 1);
		const postChk = checkRawLogIntegrity(db, { dataDir: tmpDir, dateKey: '2026-12-12' });
		assert.equal(postChk.ok, true);
		assert.equal(postChk.missing, 0);

		// Open-loop confirmation & cue reinforcement/decay
		db.prepare(`
			INSERT INTO open_loops (id, owner_id, scope, topic, detail, due_at, status, created_at, updated_at)
			VALUES ('ol_1', 'user:master', 'private', '周末去看新电影', '一起看', ?, 'open', ?, ?)
		`).run(NOW - 10_000, NOW - 100_000, NOW - 100_000);
		markLoopBroached(db, 'ol_1', NOW - 60_000);
		assert.equal(confirmLoopResponse(db, 'user:master', '对呀周末去看新电影', NOW), 1);

		recordEvent(db, { sessionId: 's1', channelId: 'private:master', ownerId: 'user:master', role: 'user', content: 'hi', now: NOW });
		reinforceCueWeight(db, { memoryId: m1.id, terms: ['乌龙茶'], delta: 0.2 });
		decayCueWeights(db, { now: NOW, ageDays: 0, factor: 0.9 });
		decayMemoryEdges(db, { now: NOW, ageDays: 0, factor: 0.9 });

		// Alerting N37-N46 + routes
		const metrics = new MetricsAggregator(db, { now: () => NOW });
		const affect = new AffectEngine(db, { now: () => NOW });
		const lifeEngine = new BiomimeticLifeEngine({ db, affectEngine: affect, getConfig: () => ({}), now: () => NOW });
		const handler = createRoutesHandler({
			db,
			gate: { state: { phase: 'ready' } },
			getConfig: () => ({ qq: {}, memewiki: {}, models: {} }),
			saveConfig: () => {},
			pipeline: null,
			usage: { summary: () => ({ cacheHitRate: 0, totalCostCny: 0 }) },
			embedder: null,
			metrics,
			worker: null,
			channel: null,
			antiBan: null,
			outbox: null,
			qqGateway: null,
			stickerStore: store,
			lifeEngine,
			dataDir: tmpDir
		});

		const rLife = await invokeRoute(handler, 'GET', '/life/status');
		assert.equal(rLife.statusCode, 200);
		assert.equal(rLife.body.ok, true);

		const rReplay = await invokeRoute(handler, 'POST', '/life/replay', { seed: 42, dayKey: '2026-12-12' });
		assert.equal(rReplay.statusCode, 200);
		assert.equal(rReplay.body.replay.contradictions, 0);

		const rBatches = await invokeRoute(handler, 'GET', '/slang/batches');
		assert.equal(rBatches.statusCode, 200);

		const rAlerts = await invokeRoute(handler, 'GET', '/alerts');
		assert.equal(rAlerts.statusCode, 200);

		const rRebuild = await invokeRoute(handler, 'POST', '/memory/rebuild-raw', { dryRun: true, dateKey: '2026-12-12' });
		assert.equal(rRebuild.statusCode, 200);
	} finally {
		db.close();
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('v10.3: full API parity routes (/life/draftbox, /life/private, /body/*, /affect/episodes, /slang/sandwich-distill, /insights/distill, /config media.stickers) & scheduler/interjector conservative throttling', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW);
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-v10-routes-'));
	try {
		let liveCfg = structuredClone(DEFAULT_CONFIG);
		const saveConfig = (patch) => {
			if (patch.media?.stickers) liveCfg.media.stickers = { ...liveCfg.media.stickers, ...patch.media.stickers };
			if (patch.life) liveCfg.life = { ...liveCfg.life, ...patch.life };
			return liveCfg;
		};
		const metrics = new MetricsAggregator(db, { now: () => NOW });
		const affect = new AffectEngine(db, { now: () => NOW });
		const lifeEngine = new BiomimeticLifeEngine({ db, affectEngine: affect, getConfig: () => liveCfg, now: () => NOW });
		const slangStore = new SlangStore(db, { now: () => NOW });
		const groupLearner = new GroupLearner({ db, slangStore, getConfig: () => liveCfg, now: () => NOW });
		const store = new StickerPackStore({
			bundledDir: join(process.cwd(), 'assets', 'stickers'),
			userDir: join(tmpDir, 'stickers'),
			now: () => NOW
		});
		store.syncCatalogToDb(db);

		const epId = affect.openEpisode({ ownerId: 'user:master', feltLabel: 'pouty', shownLabel: 'calm', regulationStrategy: 'reappraisal', intensity: 0.65, now: NOW });
		const priv = recordPrivateEvent(db, { dayKey: '2026-12-12', content: '私密备忘录内容', fragmentHint: '私密小记', now: NOW });
		enqueueShareDraft(db, { dayKey: '2026-12-12', topic: '晚霞', draftText: '刚刚抬头看见窗外云朵粉粉的', now: NOW });
		addMemory(db, { ownerId: 'user:master', scope: 'private', content: '主人每次写完测试都会去喝一杯冰美式', now: NOW - 2 * 86400_000 });
		addMemory(db, { ownerId: 'user:master', scope: 'private', content: '主人平时写完代码习惯点杯冰美式歇会儿', now: NOW - 86400_000 });

		const handler = createRoutesHandler({
			db,
			gate: { state: { phase: 'ready' } },
			getConfig: () => liveCfg,
			saveConfig,
			pipeline: null,
			usage: { summary: () => ({ cacheHitRate: 0, totalCostCny: 0 }) },
			embedder: null,
			metrics,
			groupLearner,
			stickerStore: store,
			lifeEngine,
			affect,
			dataDir: tmpDir
		});

		assert.equal((await invokeRoute(handler, 'GET', '/life/draftbox')).body.drafts.length, 1);
		assert.equal((await invokeRoute(handler, 'POST', '/life/draftbox/feedback', { negative: true })).statusCode, 200);
		assert.equal((await invokeRoute(handler, 'GET', '/life/private')).body.entries[0].id, priv.id);
		assert.equal((await invokeRoute(handler, 'POST', '/life/private/inquire', { id: priv.id })).body.askCount, 1);
		assert.equal((await invokeRoute(handler, 'GET', '/body/state')).body.modifiers.delayScale > 0, true);
		assert.equal((await invokeRoute(handler, 'POST', '/body/action', { action: 'meal' })).statusCode, 200);
		assert.equal((await invokeRoute(handler, 'POST', '/body/action', { action: 'rest', hours: 8 })).statusCode, 200);
		assert.equal((await invokeRoute(handler, 'POST', '/body/action', { action: 'cycle' })).body.state.cycle_enabled, 1);
		assert.equal((await invokeRoute(handler, 'GET', '/affect/episodes')).body.openEpisodes.length, 1);
		assert.equal((await invokeRoute(handler, 'POST', '/affect/episodes/resolve', { id: epId })).body.resolved, true);
		assert.equal((await invokeRoute(handler, 'POST', '/insights/distill', { ownerId: 'user:master', scope: 'private' })).statusCode, 200);
		assert.equal((await invokeRoute(handler, 'POST', '/config', {
			life: { shareDraftsEnabled: false },
			media: { stickers: { collectInbound: false } }
		})).statusCode, 200);
		assert.equal(liveCfg.life.shareDraftsEnabled, false);
		assert.equal(liveCfg.media.stickers.collectInbound, false);

		const swOut = await invokeRoute(handler, 'POST', '/slang/sandwich-distill', {
			scope: 'group:5566',
			lines: Array.from({ length: 12 }, (_, i) => ({
				id: `s${i}`, userId: i % 2 === 0 ? 'u1' : 'u2', nickname: i % 2 === 0 ? 'A' : 'B',
				text: i === 4 || i === 5 ? '今天这波直接「绝绝子」哈哈哈' : `水群${i}`, ts: NOW + i * 5000
			}))
		});
		assert.equal(swOut.statusCode, 200);
		assert.equal(swOut.body.ok, true);

		// ProactiveScheduler auto-shares ready draft at daytime when gate passes & throttles interval alarms in conservative mode
		const dayTs = new Date('2026-12-12T15:00:00+08:00').getTime();
		let sharedCount = 0;
		const sched = new ProactiveScheduler({
			db,
			getConfig: () => ({ proactive: { enabled: true, dailyCap: 3 }, life: { shareDraftsEnabled: true, conservativeAutoDegrade: true } }),
			onShareDraft: async () => { sharedCount += 1; return { delivered: true }; },
			isConservativeMode: () => false,
			now: () => dayTs,
			random: () => 0.1
		});
		db.prepare("DELETE FROM life_draftbox WHERE status = 'ready'").run();
		enqueueShareDraft(db, { dayKey: '2026-12-12', topic: '夕阳', draftText: '窗外夕阳橘子汽水一样好看', now: dayTs });
		// Clear 24h share gate quiet from earlier feedback test
		db.prepare("DELETE FROM kv WHERE key = 'life.share_gate'").run();
		const tickOk = await sched.tick();
		assert.equal(sharedCount, 1);
		assert.ok(tickOk.sharedDraftId);

		// Conservative mode throttles group interjection
		const interject = new GroupInterjectController({
			db,
			getConfig: () => ({ qq: { groupInterject: { enabled: true } }, life: { conservativeAutoDegrade: true } }),
			isConservativeMode: () => true,
			now: () => dayTs
		});
		const iRes = await interject.evaluateIncoming({ groupId: '777', channelId: 'group:777', msg: { text: '哈哈' }, person: null });
		assert.equal(iRes.reason, 'conservative_mode_throttle');
	} finally {
		db.close();
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
