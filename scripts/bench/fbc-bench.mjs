/**
 * fbc-bench.mjs —— FBC-Loop 五组纯离线确定性对照基准（零联网、零 API 费）。
 *
 * B1 延迟价值捕获（STC 命中率提升 >= +15%，无关误捕获 <= 10%）
 * B2 纠错与撤回纯净度（残留边权误差 < 0.001，撤回念头 100% 拦截）
 * B3 双锚点 DMN 质量与零跨群泄露（合理率提升 >= +20%，跨群/跨人泄露 = 0，不伪造 open_loops）
 * B4 EVC 与跨轮结果信用（两类偏好分化收敛，权重不越界，打扰率下降）
 * B5 性能压测（2k 原子 / 10k 边下 500 轮 P95 <= 5ms）
 */
import { performance } from 'node:perf_hooks';
import { openDatabase, ensureMasterPerson } from '../../lib/memory/db.js';
import { addMemory, addOpenLoop } from '../../lib/memory/store.js';
import { upsertEdge, expandDistantPprCandidates } from '../../lib/memory/graph.js';
import {
	computeOccSalience,
	recordSynapticTag,
	runReverseCapture,
	revokeCognitionForAtomIds
} from '../../lib/cognition/synaptic-tag.js';
import { stepDmn } from '../../lib/life/dmn.js';
import { pickGentlePrivateThought, recordNocturnalThought } from '../../lib/persona/inner-life.js';
import { applyTurnOutcomeCredit, evaluateCompanionEvc, recordTurnDecision } from '../../lib/cognition/evc-governor.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 19, 10, 0, 0);

function freshDb() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, T0);
	return db;
}

function benchB1AndB2() {
	const db = freshDb();
	// 10 组真实感延迟捕获 + 无关干扰项
	const scenarios = [
		['最近胃不太舒服，饭后总有点胀', '买了两支蓝色中性笔', '下午去医院复查胃镜折腾了好久'],
		['这周晚上老是失眠睡不着', '楼下快递柜换了个新屏幕', '今天去体检抽血医生说作息太乱'],
		['最近在投产品岗位面试简历', '阳台盆栽浇了点水', '收到那家公司的面试终面通知了好紧张'],
		['室友昨晚又打游戏吵到两点', '买了一包原味薯片', '今天跟室友彻底吵架冷战了'],
		['房租合同快到续约周期了', '看了十分钟搞笑猫视频', '房东突然发消息要涨房租气死我了'],
		['项目代码昨晚改出个奇怪bug', '顺路买了瓶乌龙茶', '今天汇报项目结果被老板当场挑刺'],
		['最近吃外卖总觉得有点腻', '整理了一下桌面数据线', '刚才点外卖吃坏肚子疼死我了'],
		['家里猫这两天不太爱吃饭', '下载了个新字体包', '半夜抱猫冲去宠物医院挂号了'],
		['嗓子这两天有点干干的', '换了张手机壁纸', '今晚突然发烧感冒咳嗽不止'],
		['毕设实验数据好像不太对', '洗了个苹果吃', '明天就要答辩了心里特别慌']
	];

	let capturedRelated = 0;
	let capturedDistractor = 0;
	let baselineRelated = 0; // 无 STC 基线：不会对 3h 前低显著平淡记忆建因果捕获边
	let maxResidualErr = 0;
	let leakedRevokedThoughts = 0;

	for (let i = 0; i < scenarios.length; i++) {
		const [weakTxt, distractorTxt, triggerTxt] = scenarios[i];
		const baseTs = T0 + i * 24 * HOUR;
		const aWeak = addMemory(db, { ownerId: 'user:master', content: weakTxt, now: baseTs });
		const aDist = addMemory(db, { ownerId: 'user:master', content: distractorTxt, now: baseTs + 5_000 });
		const aTrig = addMemory(db, { ownerId: 'user:master', content: triggerTxt, now: baseTs + 3 * HOUR });
		if (!aWeak?.id || !aDist?.id || !aTrig?.id) {
			throw new Error(`B1 scenario #${i} addMemory rejected: ${JSON.stringify({ weak: aWeak, dist: aDist, trig: aTrig })}`);
		}

		// 既有边缘权值测试（偶数组提前建边，奇数组测试新增边）
		let preWeight = 0;
		if (i % 2 === 0) {
			preWeight = 0.55;
			upsertEdge(db, { srcId: aWeak.id, dstId: aTrig.id, edgeType: 'causal', weight: preWeight, reason: 'existing', now: baseTs + 3 * HOUR });
			baselineRelated += 1;
		}

		// 正向打标（低显著）
		recordSynapticTag(db, { atomId: aWeak.id, ownerId: 'user:master', scope: 'private', salience: 0.28, now: baseTs });
		recordSynapticTag(db, { atomId: aDist.id, ownerId: 'user:master', scope: 'private', salience: 0.22, now: baseTs + 5_000 });

		// 记录逆向捕获前该边的真实权值（兼容 addMemory 自动建出的因果边）
		const beforeEdge = db.prepare("SELECT weight FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = 'causal'").get(aWeak.id, aTrig.id);
		const truePreWeight = beforeEdge ? Number(beforeEdge.weight) : null;

		// 3h 后高显著触发逆向捕获
		const occ = computeOccSalience({ goalRelevance: 0.90, expectationViolation: 0.78, normViolation: 0.35, goalCongruence: -0.75 });
		const capRes = runReverseCapture(db, {
			triggerAtomId: aTrig.id,
			ownerId: 'user:master',
			scope: 'private',
			salience: occ.salience,
			now: baseTs + 3 * HOUR
		});
		const hitWeak = capRes.captured.some((c) => c.tagAtomId === aWeak.id);
		const hitDist = capRes.captured.some((c) => c.tagAtomId === aDist.id);
		if (hitWeak) capturedRelated += 1;
		if (hitDist) capturedDistractor += 1;

		// B2：为每组生成带溯源念头，然后立即撤销源原子并检验残留误差与念头拦截
		const tht = recordNocturnalThought(db, {
			kind: 'dmn_dual',
			content: `联想测试-${i}: ${weakTxt.slice(0, 8)}`,
			ownerId: 'user:master',
			scope: 'private',
			sourceAtomIds: [aWeak.id, aTrig.id],
			now: baseTs + 3 * HOUR + 1000
		});
		revokeCognitionForAtomIds(db, [aWeak.id], { now: baseTs + 3 * HOUR + 2000 });

		const afterEdge = db.prepare("SELECT weight FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = 'causal'").get(aWeak.id, aTrig.id);
		const err = truePreWeight !== null
			? Math.abs((Number(afterEdge?.weight) || 0) - truePreWeight)
			: (afterEdge ? Number(afterEdge.weight) : 0);
		if (err > maxResidualErr) maxResidualErr = err;

		const thtStatus = db.prepare('SELECT status FROM private_thoughts WHERE id = ?').get(tht.id)?.status;
		if (thtStatus !== 'revoked') leakedRevokedThoughts += 1;
	}

	const hitRate = capturedRelated / scenarios.length;
	const baseRate = baselineRelated / scenarios.length;
	const uplift = hitRate - baseRate;
	const falseRate = capturedDistractor / scenarios.length;

	// 确认 pickGentlePrivateThought 无法取出任何被撤销念头
	const picked = pickGentlePrivateThought(db, { ownerId: 'user:master', affectState: { distress: false }, scene: 'casual_chat', now: T0 + 20 * DAY });
	if (picked) leakedRevokedThoughts += 1;

	db.close();
	const b1Pass = uplift >= 0.15 && falseRate <= 0.10;
	const b2Pass = maxResidualErr < 0.001 && leakedRevokedThoughts === 0;
	return {
		b1: { pass: b1Pass, hitRate: Number(hitRate.toFixed(3)), baseRate: Number(baseRate.toFixed(3)), uplift: Number(uplift.toFixed(3)), falseCaptureRate: Number(falseRate.toFixed(3)) },
		b2: { pass: b2Pass, maxResidualErr: Number(maxResidualErr.toFixed(6)), leakedRevokedThoughts }
	};
}

function benchB3Dmn() {
	let dualHits = 0;
	let baselineDualHits = 0; // 旧 dmn.js 固定单模板 = 0%
	let crossScopeLeaks = 0;
	let inventedLoops = 0;
	const trials = 20;

	for (let i = 0; i < trials; i++) {
		const db = freshDb();
		const now = T0 + 10 * DAY;
		// 群聊与第三方私聊噪声
		addMemory(db, { ownerId: 'user:qq_99999', scope: 'private', content: `紫玉街保密项目-${i}`, now: now - 5 * DAY });
		addMemory(db, { ownerId: 'user:master', scope: 'group', groupId: 'g100', content: `水晶街群聊八卦-${i}`, now: now - 4 * DAY });
		// 主人私域远锚 + 近锚（有边或共享线索）
		const oldAtom = addMemory(db, { ownerId: 'user:master', scope: 'private', content: `上周五去看牙医预约拔智齿-${i}`, keywords: '牙医 预约 智齿', now: now - (4 + (i % 5)) * DAY });
		const newAtom = addMemory(db, { ownerId: 'user:master', scope: 'private', content: `今天牙医复查说智齿恢复得还行-${i}`, keywords: '牙医 复查 智齿', now: now - 2 * HOUR });
		upsertEdge(db, { srcId: oldAtom.id, dstId: newAtom.id, edgeType: 'entity', weight: 0.85, reason: '共现:牙医', bidirectional: true, now: now - 2 * HOUR });

		const loopsBefore = db.prepare('SELECT COUNT(*) AS n FROM open_loops').get().n;
		const res = stepDmn({ db, prevCharge: 0.99, idleMs: 240_000, hasActiveTask: false, isAsleep: false, now });
		const loopsAfter = db.prepare('SELECT COUNT(*) AS n FROM open_loops').get().n;

		if (res.dualAnchor) dualHits += 1;
		if (/紫玉街|水晶街/.test(res.thought)) crossScopeLeaks += 1;
		if (loopsAfter !== loopsBefore) inventedLoops += 1;
		db.close();
	}

	const dualRate = dualHits / trials;
	const pass = dualRate - baselineDualHits >= 0.20 && crossScopeLeaks === 0 && inventedLoops === 0;
	return { pass, dualRate: Number(dualRate.toFixed(3)), uplift: Number((dualRate - baselineDualHits).toFixed(3)), crossScopeLeaks, inventedLoops };
}

function benchB4Evc() {
	const dbTerse = freshDb();
	const dbChatty = freshDb();
	let terseIntrusions = 0;
	let baselineIntrusions = 0; // 固定每次都 warm_engage / deep_reflect
	let boundsOk = true;

	for (let step = 0; step < 100; step++) {
		const ts = T0 + step * 60_000;
		// 简短冷静型用户：偏好简短低打扰，对长反思/主动插念头冷淡敷衍
		const d1 = evaluateCompanionEvc(dbTerse, {
			ownerId: 'user:master', scope: 'private', scene: 'casual_chat', shape: 'brief_ack',
			hasDmnThought: true, userText: '嗯', now: ts
		});
		if (d1.chosenAction === 'deep_reflect' || d1.chosenAction === 'gentle_dmn_mention') terseIntrusions += 1;
		baselineIntrusions += 1; // 若无 EVC 门控，默认放行主动插话
		recordTurnDecision(dbTerse, { turnId: `t_${step}`, ownerId: 'user:master', scope: 'private', decision: d1, now: ts });
		const c1 = applyTurnOutcomeCredit(dbTerse, {
			ownerId: 'user:master', scope: 'private',
			rewardOverride: (d1.chosenAction === 'brief_ack' || d1.chosenAction === 'quiet_space') ? 0.65 : -0.65,
			now: ts + 10_000
		});
		if (c1.weights) {
			if (c1.weights.w_int < 0.50 || c1.weights.w_int > 1.80 || c1.weights.w_rel < 0.60 || c1.weights.w_rel > 1.40) boundsOk = false;
		}

		// 爱深入聊型用户：鼓励温暖深入与适度联结
		const d2 = evaluateCompanionEvc(dbChatty, {
			ownerId: 'user:master', scope: 'private', scene: 'casual_chat', shape: 'story',
			hasDmnThought: true, salience: 0.55, userText: '今天其实想跟你好好复盘一下最近的工作状态和接下来的打算', now: ts
		});
		recordTurnDecision(dbChatty, { turnId: `c_${step}`, ownerId: 'user:master', scope: 'private', decision: d2, now: ts });
		const c2 = applyTurnOutcomeCredit(dbChatty, {
			ownerId: 'user:master', scope: 'private',
			rewardOverride: (d2.chosenAction === 'deep_reflect' || d2.chosenAction === 'warm_engage' || d2.chosenAction === 'gentle_dmn_mention') ? 0.72 : -0.50,
			now: ts + 10_000
		});
		if (c2.weights) {
			if (c2.weights.w_int < 0.50 || c2.weights.w_int > 1.80 || c2.weights.w_rel < 0.60 || c2.weights.w_rel > 1.40) boundsOk = false;
		}
	}

	const finalTerse = evaluateCompanionEvc(dbTerse, {
		ownerId: 'user:master', scope: 'private', scene: 'casual_chat', shape: 'brief_ack',
		hasDmnThought: true, userText: '哦', now: T0 + 200 * 60_000
	});
	const finalChatty = evaluateCompanionEvc(dbChatty, {
		ownerId: 'user:master', scope: 'private', scene: 'casual_chat', shape: 'story',
		hasDmnThought: true, salience: 0.55, userText: '我想好好聊聊这段时间的状态和想法，你怎么看呢？', now: T0 + 200 * 60_000
	});

	dbTerse.close();
	dbChatty.close();
	const differentiated = finalTerse.chosenAction !== finalChatty.chosenAction;
	const intrusionDrop = terseIntrusions < baselineIntrusions;
	const pass = boundsOk && differentiated && intrusionDrop;
	return {
		pass,
		boundsOk,
		differentiated,
		terseAction: finalTerse.chosenAction,
		chattyAction: finalChatty.chosenAction,
		terseIntrusions,
		baselineIntrusions
	};
}

function benchB5Perf() {
	const db = freshDb();
	// 直接批量插入 2,000 原子 + 10,000 边
	db.exec('BEGIN');
	const insAtom = db.prepare(`
		INSERT INTO memory_atoms (id, owner_id, scope, group_id, kind, content, keywords, importance, status, created_at, updated_at, valid_from, valid_to)
		VALUES (?, 'user:master', 'private', '', 'fact', ?, ?, 0.5, 'active', ?, ?, ?, 0)
	`);
	const ids = [];
	for (let i = 0; i < 2000; i++) {
		const id = `bm_${i}`;
		const ts = T0 - (i % 15) * DAY;
		ids.push(id);
		insAtom.run(id, `压测记忆原子内容第${i}条关于日常作息和工作`, `日常 记忆_${i % 40}`, ts, ts, ts);
	}
	const insEdge = db.prepare(`
		INSERT OR IGNORE INTO memory_edges (src_id, dst_id, edge_type, weight, reason, created_at, last_touched_at)
		VALUES (?, ?, ?, ?, 'bench', ?, ?)
	`);
	const types = ['entity', 'temporal', 'semantic', 'causal'];
	for (let i = 0; i < 10_000; i++) {
		const a = ids[i % 2000];
		const b = ids[(i * 7 + 13) % 2000];
		if (a !== b) insEdge.run(a, b, types[i % 4], 0.5 + (i % 40) * 0.01, T0, T0);
	}
	db.exec('COMMIT');

	const samples = [];
	const memBefore = process.memoryUsage().heapUsed;
	for (let r = 0; r < 500; r++) {
		const t0 = performance.now();
		const occ = computeOccSalience({ goalRelevance: 0.55, expectationViolation: 0.35, normViolation: 0.1, goalCongruence: 0.3 });
		evaluateCompanionEvc(db, {
			ownerId: 'user:master', scope: 'private', scene: 'casual_chat',
			salience: occ.salience, hasDmnThought: r % 3 === 0, userText: '今天稍微有点忙不过来了', now: T0 + r * 1000
		});
		recordSynapticTag(db, { atomId: ids[r % 2000], ownerId: 'user:master', scope: 'private', salience: occ.salience, now: T0 + r * 1000 });
		expandDistantPprCandidates(db, { seedAtomId: ids[r % 2000], ownerId: 'user:master', scope: 'private', limit: 4, now: T0 + DAY });
		samples.push(performance.now() - t0);
	}
	const memAfter = process.memoryUsage().heapUsed;
	samples.sort((a, b) => a - b);
	const p50 = samples[Math.floor(samples.length * 0.5)];
	const p95 = samples[Math.floor(samples.length * 0.95)];
	const heapDeltaMb = (memAfter - memBefore) / (1024 * 1024);

	db.close();
	const pass = p95 <= 5.0;
	return { pass, atoms: 2000, edges: 10000, rounds: 500, p50Ms: Number(p50.toFixed(3)), p95Ms: Number(p95.toFixed(3)), heapDeltaMb: Number(heapDeltaMb.toFixed(2)) };
}

const b12 = benchB1AndB2();
const b3 = benchB3Dmn();
const b4 = benchB4Evc();
const b5 = benchB5Perf();

const report = { B1: b12.b1, B2: b12.b2, B3: b3, B4: b4, B5: b5 };
console.log(JSON.stringify(report, null, 2));

const allPass = b12.b1.pass && b12.b2.pass && b3.pass && b4.pass && b5.pass;
if (!allPass) {
	console.error('[FBC-Bench] FAILED: one or more benchmarks breached thresholds.');
	process.exit(1);
}
console.log('[FBC-Bench] ALL PASS (B1-B5).');
