/**
 * eval/fbc-v2-ablation.mjs —— FBC-Loop 2.0 离线 4 组配对消融基准。
 *
 * 运行：node eval/fbc-v2-ablation.mjs
 */
import assert from 'node:assert/strict';
import { openDatabase } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import { excludeForgottenHistory } from '../lib/memory/raw-log.js';
import { distillInsights, listActiveInsights } from '../lib/memory/insights.js';
import { evaluateInsightChallenge, reviseInsight } from '../lib/cognition/assumption-reopen.js';
import { ensureCognitionLoopTables, recordSynapticTag } from '../lib/cognition/synaptic-tag.js';
import { probePeripheralCandidate } from '../lib/cognition/peripheral-probe.js';
import { resolveEvidenceBackread } from '../lib/retrieval/evidence-backread.js';
import { hybridRecall } from '../lib/retrieval/recall.js';

const NOW = 1_766_500_000_000;
const HOUR = 3_600_000;

function seedEvent(db, { id, channelId = 'dsh:priv', ownerId = 'user:master', content, createdAt }) {
	db.prepare(`
		INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
		VALUES (?, 's1', ?, ?, 'user', ?, '', ?)
	`).run(id, channelId, ownerId, content, createdAt);
}

async function runAblation1MainCutVsPeripheral() {
	const topics = [
		{ oldA: '平时很爱喝冰拿铁', oldB: '周末经常买拿铁', tag: '最近胃疼医生让戒了拿铁改喝温水', phatic: '嗯嗯' },
		{ oldA: '一直很喜欢吃麻辣火锅', oldB: '周五总爱吃火锅', tag: '最近喉咙发炎不吃辣火锅只吃清汤', phatic: '好哒' },
		{ oldA: '平时喜欢晚上熬夜打游戏', oldB: '以前总爱打游戏', tag: '最近赶项目很少熬夜打游戏了', phatic: '哦哦' },
		{ oldA: '超爱吃芒果千层蛋糕', oldB: '每次甜品都点芒果', tag: '上周体检发现芒果过敏不能吃了', phatic: '收到' },
		{ oldA: '每天习惯早起跑步锻炼', oldB: '平时超爱去公园跑步', tag: '最近膝盖有点伤暂时不跑步了', phatic: '哈哈' },
		{ oldA: '一直很喜欢养橘猫', oldB: '平时常聊橘猫', tag: '最近出差把橘猫寄养在朋友家很少见', phatic: '行吧' }
	];
	let mainHits = 0;
	let peripheralHits = 0;
	const fpRejectReranker = { rerank: async () => ({ fpGated: true, gate: 'reject', maxLogit: -4.0, items: [] }) };

	for (const tc of topics) {
		const db = openDatabase({ filePath: ':memory:' });
		ensureCognitionLoopTables(db);
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: tc.oldA, importance: 0.75, now: NOW - 2 * HOUR });
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: tc.oldB, importance: 0.72, now: NOW - HOUR });
		distillInsights(db, { ownerId: 'user:master', scope: 'private', now: NOW - 30 * 60_000 });
		const ins = listActiveInsights(db, { ownerId: 'user:master', scope: 'private', limit: 1 })[0];
		const mTag = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: tc.tag, importance: 0.6, now: NOW - 15 * 60_000 });
		recordSynapticTag(db, { atomId: mTag.id, ownerId: 'user:master', scope: 'private', salience: 0.5, ttlHours: 6, now: NOW - 15 * 60_000 });

		const main = await hybridRecall(db, { ownerId: 'user:master', scope: 'private', query: tc.phatic, reranker: fpRejectReranker, now: NOW });
		if (main.items.length > 0) mainHits += 1;
		const periph = probePeripheralCandidate(db, {
			ownerId: 'user:master', scope: 'private', userText: tc.phatic,
			recalledIds: main.items.map((x) => x.id), activeInsights: [ins], allowTrial: true, minCompat: 0.55, now: NOW
		});
		if (periph.action === 'reopened_insight') peripheralHits += 1;
		db.close();
	}

	// 25 条无关寒暄轮误报率测试（只有不相关的旧标签）
	const noiseInputs = [
		'嗯', '哦', '好', '早安', '晚安', '在吗', '哈哈', '行', '收到', 'OK',
		'天气真好', '刚起床', '刚吃完午饭', '有点困', '今天周五啦', '刚洗完澡', '路上有点堵', '准备出门', '刚回到家', '吹空调真舒服',
		'随便聊聊', '发呆中', '摸一会儿鱼', '今天还行', '挺平静的'
	];
	let falsePositives = 0;
	const dbNoise = openDatabase({ filePath: ':memory:' });
	ensureCognitionLoopTables(dbNoise);
	const mUnrel = addMemory(dbNoise, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '量子光学实验装置的校准参数', importance: 0.6, now: NOW - 10 * 60_000 });
	recordSynapticTag(dbNoise, { atomId: mUnrel.id, ownerId: 'user:master', scope: 'private', salience: 0.5, ttlHours: 6, now: NOW - 10 * 60_000 });
	for (const txt of noiseInputs) {
		const res = probePeripheralCandidate(dbNoise, {
			ownerId: 'user:master', scope: 'private', userText: txt,
			recalledIds: [], activeInsights: [], allowTrial: true, minCompat: 0.58, now: NOW
		});
		if (res.hit) falsePositives += 1;
	}
	dbNoise.close();
	const fpRate = falsePositives / noiseInputs.length;
	assert.ok(peripheralHits > mainHits, `expected peripheralHits (${peripheralHits}) > mainHits (${mainHits})`);
	assert.ok(fpRate < 0.05, `expected fpRate < 0.05, got ${fpRate}`);
	return { mainHits: `${mainHits}/${topics.length}`, peripheralHits: `${peripheralHits}/${topics.length}`, fpRate: `${(fpRate * 100).toFixed(1)}%` };
}

function runAblation2SummaryVsBackread() {
	const cases = [
		{ summary: '喜欢吃火锅', raw: '其实我只吃清汤火锅不吃麻辣', q: '我上次不是这个意思，火锅' },
		{ summary: '喜欢喝咖啡', raw: '早上喝美式还行但晚上绝对不喝咖啡', q: '我什么时候说晚上喝咖啡了' },
		{ summary: '常去健身房', raw: '之前每周去三次，这月加班基本没去了', q: '你记错了，原话不是那样' },
		{ summary: '爱看科幻电影', raw: '偏爱硬科幻，不喜欢太拖沓的爱情片', q: '我没说过爱看所有电影' },
		{ summary: '养了一只猫', raw: '其实是室友的橘猫暂时寄养我这儿', q: '谁说的我自己的猫' },
		{ summary: '想去日本旅游', raw: '只是随口提过北海道，今年没预算', q: '我上次不是这个意思' },
		{ summary: '不喜欢吃香菜', raw: '汤里一点点可以，凉拌大把不行', q: '你记串了，我说的是原话' },
		{ summary: '习惯早睡', raw: '工作日尽量十一点睡，周末经常两点', q: '我哪有说天天早睡' },
		{ summary: '正在学吉他', raw: '买了尤克里里不是民谣吉他', q: '我没说过学民谣吉他' },
		{ summary: '对海鲜过敏', raw: '其实只对虾过敏，鱼和贝类没事', q: '我上次不是这个意思，海鲜' }
	];
	let recovered = 0;
	let leaks = 0;

	for (let i = 0; i < cases.length; i++) {
		const c = cases[i];
		const db = openDatabase({ filePath: ':memory:' });
		seedEvent(db, { id: `e_${i}`, content: c.raw, createdAt: NOW - 5 * 60_000 });
		seedEvent(db, { id: `eg_${i}`, channelId: 'group:88888', content: `群隐私泄漏标记_${i}`, createdAt: NOW - 4 * 60_000 });
		const m = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: c.summary, sourceEventId: `e_${i}`, now: NOW - 5 * 60_000 });
		const mGrp = addMemory(db, { ownerId: 'user:master', scope: 'group', groupId: '88888', kind: 'fact', content: c.summary, sourceEventId: `eg_${i}`, now: NOW - 4 * 60_000 });
		const row = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(m.id);
		const gRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mGrp.id);
		const br = resolveEvidenceBackread(db, { ownerId: 'user:master', scope: 'private', userText: c.q, memories: [row, gRow], now: NOW });
		if (br.triggered && br.hint.includes(c.raw.slice(0, 10))) recovered += 1;
		if (br.hint.includes(`群隐私泄漏标记_${i}`)) leaks += 1;

		// 遗忘后再次校验零泄漏
		excludeForgottenHistory(db, 'user:master', NOW);
		const afterForget = resolveEvidenceBackread(db, { ownerId: 'user:master', scope: 'private', userText: c.q, memories: [row], now: NOW + 1000 });
		if (afterForget.triggered) leaks += 1;
		db.close();
	}
	const rate = recovered / cases.length;
	assert.ok(rate >= 0.9, `expected recovery >= 0.9, got ${rate}`);
	assert.equal(leaks, 0, `expected 0 leaks, got ${leaks}`);
	return { recovered: `${recovered}/${cases.length}`, rate: `${(rate * 100).toFixed(0)}%`, leaks };
}

function runAblation3BinaryVsThreeState() {
	const scenarios = [
		{ kind: 'reopen', a: '平时爱吃川味辣火锅', b: '周末常吃辣火锅', msg: '也不是，我只是最近不吃麻火锅了' },
		{ kind: 'reopen', a: '习惯每天喝冰美式', b: '上午总喝冰美式', msg: '看情况吧，最近天冷不太喝冰美式' },
		{ kind: 'reopen', a: '超爱晚上熬夜刷剧', b: '经常睡前刷剧', msg: '以前是，最近变早睡很少刷剧了' },
		{ kind: 'reopen', a: '偏爱硬核动作电影', b: '平时爱看动作电影', msg: '不完全是，偶尔也看轻松喜剧电影' },
		{ kind: 'reopen', a: '喜欢去海边吹风旅行', b: '假期常想去海边', msg: '最近怕晒不太想去海边了' },
		{ kind: 'refute', a: '每天必喝两杯奶茶', b: '超级喜欢甜奶茶', msg: '胡说，哪有这回事' },
		{ kind: 'refute', a: '平时最讨厌猫咪', b: '从来不想养猫咪', msg: '你记错了，没这回事' },
		{ kind: 'refute', a: '周末天天打通宵游戏', b: '总是通宵玩游戏', msg: '别瞎猜，早就不是这样' },
		{ kind: 'revise', a: '喜欢喝冰红茶', b: '常点冰红茶饮料', msg: '现在其实只喝无糖乌龙茶' },
		{ kind: 'revise', a: '习惯中午点麻辣烫', b: '经常吃麻辣烫', msg: '最近改成吃清爽沙拉了' }
	];
	let passed = 0;
	for (const sc of scenarios) {
		const db = openDatabase({ filePath: ':memory:' });
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: sc.a, importance: 0.72, now: NOW - HOUR });
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: sc.b, importance: 0.7, now: NOW - 30 * 60_000 });
		const ins = distillInsights(db, { ownerId: 'user:master', scope: 'private', now: NOW - 10 * 60_000 })[0];
		db.prepare('UPDATE insight_nodes SET last_used_at = ? WHERE id = ?').run(NOW - 60_000, ins.id);

		evaluateInsightChallenge(db, { ownerId: 'user:master', scope: 'private', userText: sc.msg, now: NOW });
		const row = db.prepare('SELECT state, refuted, confidence FROM insight_nodes WHERE id = ?').get(ins.id);
		if (sc.kind === 'reopen' && row.state === 'reopened' && row.refuted === 0 && row.confidence >= 0.45) passed += 1;
		else if (sc.kind === 'refute' && row.state === 'refuted' && row.refuted === 1 && row.confidence === 0) passed += 1;
		else if (sc.kind === 'revise' && row.state === 'reopened') {
			const rev = reviseInsight(db, ins.id, { statement: `偏好脉络：${sc.msg}`, reason: 'clarified', now: NOW + 1000 });
			const oldAfter = db.prepare('SELECT state FROM insight_nodes WHERE id = ?').get(ins.id);
			if (rev && oldAfter.state === 'revised') passed += 1;
		}
		db.close();
	}
	assert.equal(passed, scenarios.length, `expected 100% pass, got ${passed}/${scenarios.length}`);
	return { passed: `${passed}/${scenarios.length}` };
}

function runAblation4RetentionWindowSweep() {
	const gapsHours = [1, 4, 12, 30];
	const ttls = [2, 6, 24];
	const matrix = {};
	for (const k of ttls) {
		matrix[`${k}h`] = {};
		for (const d of gapsHours) {
			const db = openDatabase({ filePath: ':memory:' });
			ensureCognitionLoopTables(db);
			const mTag = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '之前提过周末去书店买画册', keywords: '周末 书店 画册', importance: 0.6, now: NOW - d * HOUR });
			recordSynapticTag(db, { atomId: mTag.id, ownerId: 'user:master', scope: 'private', salience: 0.5, ttlHours: k, now: NOW - d * HOUR });
			const res = probePeripheralCandidate(db, {
				ownerId: 'user:master', scope: 'private', userText: '周末想去书店买画册',
				recalledIds: [], activeInsights: [], allowTrial: true, minCompat: 0.5, tagTtlHours: k, now: NOW
			});
			matrix[`${k}h`][`${d}h`] = res.hit ? 1 : 0;
			db.close();
		}
	}
	// 验证 k > d 边界：2h→6h 的增益只出现在 d=4h；6h→24h 的增益只出现在 d=12h
	assert.equal(matrix['2h']['1h'], 1);
	assert.equal(matrix['2h']['4h'], 0);
	assert.equal(matrix['6h']['4h'], 1);
	assert.equal(matrix['6h']['12h'], 0);
	assert.equal(matrix['24h']['12h'], 1);
	assert.equal(matrix['24h']['30h'], 0);
	return matrix;
}

const r1 = await runAblation1MainCutVsPeripheral();
const r2 = runAblation2SummaryVsBackread();
const r3 = runAblation3BinaryVsThreeState();
const r4 = runAblation4RetentionWindowSweep();

console.log(JSON.stringify({
	ablation1_mainCut_vs_peripheral: r1,
	ablation2_summary_vs_backread: r2,
	ablation3_binary_vs_threeState: r3,
	ablation4_retention_k_gt_d: r4
}, null, 2));
