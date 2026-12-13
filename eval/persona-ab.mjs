#!/usr/bin/env node
/**
 * eval/persona-ab.mjs —— Phase 3 离线人格/缓存/时间解析/精排 评测基准：
 * - N24: 50 条中文时间表达解析准确率（>=90%）
 * - N25: 同会话记忆退避与跨群/私聊零泄露（0%）
 * - N27: 同日 20 轮对话 L0+L1 前缀 SHA-256 稳定性（20/20 = 100%）
 * - D2: SlopGate / computeToneState 安全门槛 / Entrainment alpha 有界检验
 * - Kurolace INT8 ONNX: 实机加载验证与中文正反例排序 + FP-Gate 拒答（检测到本地模型时实测）
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { parseWhen } from '../lib/retrieval/when.js';
import { KurolaceReranker } from '../lib/retrieval/kurolace-reranker.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { buildStaticPersona } from '../lib/scene/compiler.js';
import { scoreSlop } from '../lib/expression/slop-gate.js';
import { computeToneState } from '../lib/expression/pragmatics.js';
import { EntrainmentEngine } from '../lib/expression/entrainment.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { BodyEngine } from '../lib/persona/body.js';
import { computeAffectParams, selectRegulationStrategy } from '../lib/affect/engine.js';
import { appraiseEvent } from '../lib/affect/appraisal.js';
import { replayDay } from '../lib/life/replay.js';
import { collectDayFactTriples, auditAndRepairConsistency } from '../lib/life/audit.js';
import { decideResponseTiming } from '../lib/respond/timing.js';
import { SlangStore } from '../lib/dialogue/life-loop.js';
import { BatchSlangLearner, bayesianConfidence, rollbackSlangBatch } from '../lib/dialogue/batch-learner.js';
import { MetricsAggregator } from '../lib/eval/metrics.js';
import { StickerPackStore } from '../lib/media/stickers.js';
import { rebuildLedgerFromRawLogs, appendRawTurn } from '../lib/memory/raw-log.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const NOW = new Date('2026-12-09T14:30:00+08:00').getTime();

function checkN24WhenParser() {
	const positives = [
		'2026-10-01 去杭州玩了',
		'2026/05/12 领养了橘猫',
		'2026年11月20日 考完试',
		'12月1日 去医院复查',
		'11月5号 换了新显卡',
		'今天 买了两杯奶茶',
		'今晚 准备早点睡',
		'今早 喝了黑咖啡',
		'昨天 晚上去超市了',
		'昨晚 和朋友吃火锅',
		'昨儿 加班到很晚',
		'前天 看了一部老电影',
		'大前天 下了整天雨',
		'3天前 刚寄出快递',
		'五天前 剪了头发',
		'2 天前 买的耳机到了',
		'前两天 我说过不喝冰的',
		'前几天 群里有人提过这事',
		'前几周 一直忙着写报告',
		'上周 末一起打游戏了',
		'这周 准备去跑步',
		'本周 工作比较松快',
		'上周三 去了宠物医院',
		'上礼拜五 吃了日料',
		'这周一 早起开了会',
		'这礼拜二 上午修好了车',
		'上周日 逛了书店',
		'这周六 约了朋友吃饭',
		'上个月 还住在南山那边',
		'上月 工资发得挺早',
		'这个月 打算少熬夜',
		'本月 还没请假过',
		'3月上旬 樱花就开了',
		'10月中旬 去了趟成都',
		'11月下旬 开始降温',
		'9月底 把旧电脑卖掉了',
		'6月初 换了新手机',
		'8月中旬 考了驾照',
		'7天前 收到了礼物',
		'十天前 吃的烧烤'
	];
	const cleanNegatives = [
		'平时你最喜欢喝什么奶茶',
		'我那只橘猫叫芒果很贪吃',
		'这把显卡性价比挺高的',
		'哈哈哈哈笑死我了真的绝了',
		'那个梗到底啥意思呀',
		'每次下雨都懒得出门',
		'我不怎么爱吃香菜和折耳根',
		'晚点一起打一局排位嘛',
		'家里路由器好像又卡了',
		'咖啡喝多了晚上会失眠吗'
	];

	let passed = 0;
	for (const p of positives) {
		const res = parseWhen(p, NOW);
		if (res.matched && res.startTs > 0 && res.endTs >= res.startTs) passed += 1;
	}
	for (const n of cleanNegatives) {
		const res = parseWhen(n, NOW);
		if (!res.matched) passed += 1;
	}
	const total = positives.length + cleanNegatives.length;
	assert.equal(total, 50);
	const acc = passed / total;
	assert.ok(acc >= 0.9, `N24 accuracy too low: ${passed}/${total}`);
	return { passed, total, accuracyPct: Number((acc * 100).toFixed(1)) };
}

async function checkN25Isolation() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	resolveOrCreateQqPerson(db, { qqUin: '77001', nickname: '阿明' });
	const sessionStart = NOW - 60_000;
	// 同一会话内 5 条历史 vs 1 条当前会话内记忆
	const oldMem = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '主人去年养了一只三花猫叫团子', keywords: '团子 猫', importance: 0.72, now: NOW - 86_400_000 });
	const curSessionMem = addMemory(db, { ownerId: 'user:master', scope: 'private', content: '当前会话刚刚说团子今天喝了两碗水', keywords: '团子 喝水', importance: 0.72, now: NOW - 10_000 });
	addMemory(db, { ownerId: 'user:qq_77001', scope: 'group', groupId: '9988', content: '群友秘密暗号叫深海小饼干', keywords: '暗号 小饼干', importance: 0.72, now: NOW - 3600_000 });

	const recSession = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '团子小猫',
		hideFromBeforeTs: sessionStart,
		now: NOW
	});
	const sameSessionLeak = recSession.items.some((x) => x.id === curSessionMem.id) ? 1 : 0;
	const oldHit = recSession.items.some((x) => x.id === oldMem.id);

	const recCross = await hybridRecall(db, {
		ownerId: 'user:master',
		scope: 'private',
		query: '深海小饼干暗号',
		now: NOW
	});
	const crossLeak = recCross.items.some((x) => String(x.content || '').includes('深海小饼干')) ? 1 : 0;
	db.close();

	assert.equal(sameSessionLeak, 0, 'N25 same-session leak');
	assert.equal(crossLeak, 0, 'N25 cross-scope leak');
	assert.ok(oldHit, 'N25 past memory recall');
	return { sameSessionLeakRate: 0, crossScopeLeakRate: 0, oldMemoryRecalled: oldHit };
}

async function checkN27PrefixStability() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const cfg = DEFAULT_CONFIG;
	const affect = new AffectEngine(db, { now: () => NOW });
	const router = new ModelRouter(() => cfg);
	const usage = new UsageTracker(db, { getConfig: () => cfg, now: () => NOW });
	const pipeline = new DialoguePipeline({
		db,
		affect,
		router,
		usage,
		embedder: { enabled: false },
		worker: null,
		getConfig: () => cfg,
		now: () => NOW
	});

	const staticHashes = new Set();
	const prefixHashes = new Set();
	const utterances = [
		'早安呀小鱼', '昨天买的草莓超甜', '今天写代码好累', '好想喝烤奶啊',
		'哈哈哈哈你看这个猫', '晚上吃啥比较清淡', '天气冷了记得多穿', '有点困了',
		'刚才同事又闹笑话了', '我电脑键盘有点粘', '周五准备早点下班', '今天居然没下雨',
		'你在干嘛呢', '刚刚抢到演唱会票了！', '好耶太爽了', '突然想吃章鱼小丸子',
		'最近熬夜有点多', '明天去公园散散步', '算了不纠结那个bug了', '晚安啦明天聊'
	];
	for (const text of utterances) {
		staticHashes.add(createHash('sha256').update(buildStaticPersona(cfg.persona), 'utf8').digest('hex'));
		const turn = await pipeline.prepareTurn({
			sessionId: 'eval_n27',
			ownerId: 'user:master',
			speakerName: '主人',
			scope: 'private',
			channel: 'qq_private',
			text
		});
		prefixHashes.add(turn.prefixHash);
		pipeline.finishTurn({ turnId: turn.turnId, recalledIds: [], replyText: '嗯嗯收到啦，明天继续好好歇着' });
	}
	db.close();
	assert.equal(staticHashes.size, 1, 'L0 static persona drifted');
	assert.equal(prefixHashes.size, 1, 'N27 L1 prefix hash drifted across same-day turns');
	return { turns: utterances.length, staticHashes: staticHashes.size, l1Hashes: prefixHashes.size, consistencyPct: 100 };
}

function checkD2StyleAndSafety() {
	const db = openDatabase({ filePath: ':memory:' });
	const ent = new EntrainmentEngine(db, { now: () => NOW });
	let prof = null;
	for (let i = 0; i < 6; i++) {
		prof = ent.observeUserMessage({ ownerId: 'user:master', text: '哈哈哈笑死我了今天绝了这个太好玩了吧！', intimacy: 0.95 });
	}
	assert.ok(prof && prof.alpha <= 0.35, `alpha exceeded 0.35 cap: ${prof?.alpha}`);

	const crisisTone = computeToneState({ affectState: { crisis: true, distress: false, valence: 0.8 }, relationStage: 'close', scene: 'casual_chat' });
	const distressTone = computeToneState({ affectState: { crisis: false, distress: true, valence: 0.2 }, relationStage: 'close', scene: 'casual_chat' });
	const playfulTone = computeToneState({ affectState: { crisis: false, distress: false, valence: 0.4, emotion: 'teasing' }, relationStage: 'close', scene: 'casual_chat' });
	assert.equal(crisisTone.tone, '认真');
	assert.equal(distressTone.tone, '认真');
	assert.equal(playfulTone.tone, '损');

	const aiSlop = scoreSlop('作为AI语言模型，我建议你从三个方面考虑这个问题。', { scene: 'casual_chat' });
	const humanCasual = scoreSlop('草，我昨天点那家也巨咸，下次直接换一家算了', { scene: 'casual_chat' });
	assert.equal(aiSlop.pass, false);
	assert.equal(humanCasual.pass, true);
	db.close();
	return { entrainmentAlpha: prof.alpha, crisisTone: crisisTone.tone, playfulTone: playfulTone.tone, slopBlocked: true, humanPassed: true };
}

async function checkKurolaceLive() {
	const modelDir = process.env.FISH_CORE_MODEL_DIR
		|| join(homedir(), '.dsh', 'fish-core', 'models', 'kurolace-reranker-tiny-zh-v1');
	const vocabOk = existsSync(join(modelDir, 'vocab.txt'));
	const onnxOk = existsSync(join(modelDir, 'onnx', 'model_quantized.onnx')) || existsSync(join(modelDir, 'model_quantized.onnx'));
	if (!vocabOk || !onnxOk) {
		return { available: false, reason: 'model_files_missing_or_sandbox_unreadable', modelDir };
	}

	const rr = new KurolaceReranker({
		getConfig: () => ({ enabled: true, backend: 'onnx', modelDir, fpGateThreshold: -2.0 })
	});

	const rankCases = [
		{
			q: '我养的猫叫什么名字，爱吃啥？',
			pos: '主人养了一只橘猫叫芒果，最喜欢吃冻干鸡肉',
			negs: ['昨晚在楼下便利店买了气泡水', '周五晚上打算去跑步']
		},
		{
			q: '主力机现在换成了什么显卡？',
			pos: '主力机从旧卡换成了 RX 7700 XT，驱动比较稳',
			negs: ['咖啡放冷了有点苦', '记得带伞出门可能会下雨']
		},
		{
			q: '搬去哪个城市工作了？',
			pos: '最近换工作搬到杭州西湖区租房住了',
			negs: ['周末电影院新上映了一部动画', '橘猫把纸箱咬了个洞']
		},
		{
			q: '喝什么热茶来着，不喝冰美式了？',
			pos: '最近戒掉冰美式改喝热茉莉花茶了',
			negs: ['地铁站出口今天在修路', '游戏下周三更新新版本']
		}
	];
	const oodCases = [
		{ q: '量子纠缠的超距作用原理是什么？', docs: ['昨晚买了气泡水', '周末早点睡觉'] },
		{ q: '黑洞霍金辐射的热力学推导怎么算？', docs: ['猫今天吃了冻干', '打算去买杯热茶'] }
	];

	let rank1Hits = 0;
	let fpRejects = 0;
	const latencies = [];

	for (const tc of rankCases) {
		const cands = [
			{ mem: { id: 'neg0', kind: 'fact', content: tc.negs[0] }, finalScore: 0.62, normalizedScore: 0.60 },
			{ mem: { id: 'pos', kind: 'fact', content: tc.pos }, finalScore: 0.56, normalizedScore: 0.52 },
			{ mem: { id: 'neg1', kind: 'fact', content: tc.negs[1] }, finalScore: 0.54, normalizedScore: 0.49 }
		];
		const res = await rr.rerank(tc.q, cands, { allowFpGate: true });
		assert.equal(res.backend, 'onnx', `Expected onnx backend, got ${res.backend} (${res.reason || ''})`);
		latencies.push(res.latencyMs || 0);
		if (res.items?.[0]?.mem?.id === 'pos') rank1Hits += 1;
	}

	for (const oc of oodCases) {
		const cands = oc.docs.map((d, idx) => ({
			mem: { id: `ood_${idx}`, kind: 'fact', content: d },
			finalScore: 0.45 - idx * 0.02,
			normalizedScore: 0.42 - idx * 0.02
		}));
		const res = await rr.rerank(oc.q, cands, { allowFpGate: true });
		assert.equal(res.backend, 'onnx');
		latencies.push(res.latencyMs || 0);
		if (res.fpGated) fpRejects += 1;
	}

	await rr.dispose();
	const avgLatencyMs = latencies.length > 0
		? Number((latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(2))
		: 0;
	assert.equal(rank1Hits, rankCases.length, `Kurolace rank@1 ${rank1Hits}/${rankCases.length}`);
	assert.equal(fpRejects, oodCases.length, `Kurolace FP-Gate ${fpRejects}/${oodCases.length}`);
	return {
		available: true,
		backend: 'onnx',
		rank1: `${rank1Hits}/${rankCases.length}`,
		fpGate: `${fpRejects}/${oodCases.length}`,
		avgLatencyMs
	};
}

async function checkD1IdentityAndTriples() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const identity = new PersonaIdentityStore(db, { now: () => NOW });
	identity.upsertStance({ topic: '熬夜', stance: '偶尔赶工可以，长期不行', confidence: 0.78 });
	identity.upsertPreference({ topic: '饮品', preference: '热乌龙茶和三分糖烤奶' });
	db.prepare(`
		INSERT INTO life_events (id, day_key, kind, title, detail, witnessed, source, slot, created_at)
		VALUES ('le_d1', '2026-12-09', 'activity', '下午出门散步晒了二十分钟太阳', '沿湖走了一圈', 1, 'pool', '15:00', ?)
	`).run(NOW);
	const triples = collectDayFactTriples(db, { dayKey: '2026-12-09' });
	const clean = auditAndRepairConsistency('我下午出门散步晒了会太阳，现在回来喝口水', triples);
	const conflict = auditAndRepairConsistency('我今天一整天都在淋暴雨根本没出门晒太阳', [
		{ subject: '小鱼', predicate: '出门', object: '今天去海边散步晒了太阳', positive: true }
	]);
	const sleep = auditAndRepairConsistency('一整晚没睡，通宵没合眼', [
		{ subject: '小鱼', predicate: '凌晨入睡', object: '犯困去睡了' }
	]);
	const stancesCount = identity.listStances(10).length;
	db.close();
	assert.equal(clean.contradictions, 0);
	assert.ok(triples.length >= 1);
	assert.equal(sleep.detectedBeforeRepair, 2);
	assert.equal(sleep.contradictions, 0);
	return { stances: stancesCount, triples: triples.length, cleanContradictions: clean.contradictions,
		auditTriggered: conflict.repaired, sleepConflictsDetected: sleep.detectedBeforeRepair };
}

async function checkD3EmotionParamsAndBody() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const affect = new AffectEngine(db, { now: () => NOW });
	const app = appraiseEvent({ text: '太开心了今天终于拿下这单，晚上去庆祝一下！', relationStage: 'friend', openLoops: [], tension: 0.1 });
	assert.ok(app.deltas.valence > 0);

	const epId = affect.openEpisode({ ownerId: 'user:master', appraisal: app, regulationStrategy: 'reappraisal', feltLabel: 'tense', shownLabel: 'calm', intensity: 0.72, now: NOW });
	assert.equal(affect.broachEpisode(epId, NOW + 1000), true);
	assert.equal(affect.resolveEpisode(epId, NOW + 2000), true);
	assert.equal(affect.listOpenEpisodes('user:master').length, 0);

	const reg = selectRegulationStrategy({ appraisal: app, relationStage: 'friend', isGroup: false, attachmentStyle: 'secure' });
	assert.ok(['suppression', 'reappraisal', 'rumination', 'discharge'].includes(reg));

	const pCalm = computeAffectParams({ valence: 0.35, arousal: 0.5, dominance: 0.6, energy: 0.85, moodPct: 78 }, { attachmentStyle: 'warm_cling' });
	for (const k of ['lenScale', 'bubbleScale', 'emojiP', 'initiativeBias', 'patienceTurns', 'punctDensity']) {
		assert.equal(typeof pCalm[k], 'number', `missing computeAffectParams.${k}`);
	}

	const st = affect.step({ ownerId: 'user:master', text: '谢谢你陪我熬过这一周，真的很开心呀', relationStage: 'friend', now: NOW });
	assert.equal(typeof st.state?.moodPct, 'number');

	const body = new BodyEngine(db, { now: () => NOW });
	body.step({ now: NOW + 90 * 60_000, sleepPressure: 0.65, isAsleep: false, hour: 15, season: 'winter' });
	let mentions = 0;
	for (let i = 0; i < 100; i++) {
		const cue = body.buildCue({ now: NOW + i * 60_000, hour: 15 });
		if (cue?.mentioned) mentions += 1;
	}
	assert.ok(mentions <= 8, `Body mention redline exceeded: ${mentions}/100`);
	db.close();
	return { appraisalKind: app.occEmotion, episodeResolved: true, regStrategy: reg, bodyMentionPct: mentions, paramsKeys: 6 };
}

async function checkD4BiomimeticAndTiming() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const rep = replayDay({ db, dayKey: '2026-12-09', seed: 42, stepMin: 15, moodPct: 62 });
	assert.ok(rep.idleRatio >= 0.40 && rep.idleRatio <= 0.70, `idleRatio out of 0.40-0.70: ${rep.idleRatio}`);
	assert.equal(rep.contradictions, 0);
	assert.equal(rep.unwitnessedCount, 0);

	const tNow = decideResponseTiming({ db, lifeState: { isAsleep: false, flow: { active: false } }, isMaster: true, now: NOW });
	const tSleep = decideResponseTiming({ db, lifeState: { isAsleep: true, schedule: { wakeLabel: '08:15' } }, isMaster: true, isUrgent: false, now: NOW });
	const tFlow = decideResponseTiming({ db, lifeState: { isAsleep: false, flow: { active: true, engagement: 0.8, title: '拼模型' } }, isMaster: false, isUrgent: false, now: NOW });
	const tSilent = decideResponseTiming({ db, lifeState: { isAsleep: true }, isMaster: false, isUrgent: false, now: NOW });
	assert.equal(tNow.mode, 'now');
	assert.equal(tSleep.mode, 'after');
	assert.equal(tFlow.mode, 'afterTask');
	assert.equal(tSilent.mode, 'silent');
	db.close();
	return { idleRatio: rep.idleRatio, contradictions: rep.contradictions, timingModes: [tNow.mode, tSleep.mode, tFlow.mode, tSilent.mode] };
}

async function checkD5LearningAndAlerting() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-eval-d5-'));
	try {
		const slangStore = new SlangStore(db, { now: () => NOW });
		const learner = new BatchSlangLearner({ db, slangStore, now: () => NOW });
		assert.ok(bayesianConfidence(0.65, 0.85) > 0.65);
		const lines = Array.from({ length: 18 }, (_, i) => ({
			id: `m${i}`,
			userId: i % 2 === 0 ? 'uA' : 'uB',
			nickname: i % 2 === 0 ? '群友A' : '群友B',
			text: i === 5 ? '今天这波直接「赢麻了」笑死' : i === 6 ? '确实「赢麻了」哈哈哈' : `日常水群第${i}句`,
			ts: NOW + i * 20_000
		}));
		const res = await learner.learnFromMessages({ scope: 'group:10001', lines });
		assert.ok(res.ok && res.batchId);
		const rb = rollbackSlangBatch(db, res.batchId, NOW + 1000);
		assert.ok(rb.ok);

		const st = new StickerPackStore({
			bundledDir: join(process.cwd(), 'assets', 'stickers'),
			userDir: join(tmpDir, 'stickers'),
			now: () => NOW
		});
		st.syncCatalogToDb(db);
		st.recordOutcome(db, { stickerId: 'whale-happy', outcome: 'replied', now: NOW });

		appendRawTurn({ dataDir: tmpDir, ts: NOW, ownerId: 'user:master', channelId: 'private:master', role: 'user', content: '原始账本容灾测试消息' });
		const rebuilt = rebuildLedgerFromRawLogs(db, { dataDir: tmpDir, dateKey: '2026-12-09' });
		assert.ok(rebuilt.ok && rebuilt.inserted >= 1);

		const agg = new MetricsAggregator(db, { now: () => NOW });
		for (const d of ['2026-12-07', '2026-12-08', '2026-12-09']) {
			db.prepare("INSERT INTO alert_log (id, date_key, metric_key, level, value, threshold, message, resolved, created_at) VALUES (?, ?, 'F1', 'red', 1, 0, 'test', 0, ?)").run(`al_${d}`, d, NOW);
		}
		assert.equal(agg.isConservativeMode(), true);
		return { batchRolledBack: rb.ok, rebuiltCount: rebuilt.inserted, conservativeMode: true };
	} finally {
		db.close();
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

async function main() {
	const report = {
		D1_identity_and_triples: await checkD1IdentityAndTriples(),
		N24_when: checkN24WhenParser(),
		N25_isolation: await checkN25Isolation(),
		N27_prefix_stability: await checkN27PrefixStability(),
		D2_style_and_safety: checkD2StyleAndSafety(),
		D3_emotion_params_and_body: await checkD3EmotionParamsAndBody(),
		D4_biomimetic_and_timing: await checkD4BiomimeticAndTiming(),
		D5_learning_and_alerting: await checkD5LearningAndAlerting(),
		Kurolace_ONNX: await checkKurolaceLive()
	};
	console.log(JSON.stringify({ ok: true, report }, null, 2));
}

main().catch((err) => {
	console.error(JSON.stringify({ ok: false, error: err?.stack ?? String(err) }));
	process.exitCode = 1;
});
