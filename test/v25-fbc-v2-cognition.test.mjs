import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, inferSourceOrigin } from '../lib/memory/store.js';
import { appendRawTurn, excludeForgottenHistory } from '../lib/memory/raw-log.js';
import { distillInsights, detectInsightRefutation, listActiveInsights } from '../lib/memory/insights.js';
import {
	countReopenedInsights,
	evaluateInsightChallenge,
	pickReopenedInsightHint,
	reopenInsight,
	reviseInsight
} from '../lib/cognition/assumption-reopen.js';
import {
	ensureCognitionLoopTables,
	purgeCognitionForOwner,
	recordSynapticTag,
	revokeCognitionForAtomIds
} from '../lib/cognition/synaptic-tag.js';
import { probePeripheralCandidate } from '../lib/cognition/peripheral-probe.js';
import { resolveEvidenceBackread } from '../lib/retrieval/evidence-backread.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { createRoutesHandler } from '../lib/routes.js';
import { SoulEventBus } from '../lib/runtime/event-bus.js';
import { withdrawGroupMessage } from '../lib/memory/group-turns.js';
import { ensureDreamProposalsTable } from '../lib/memory/dream-proposals.js';

const NOW = 1_766_500_000_000;
const HOUR = 3_600_000;

function seedEvent(db, { id, sessionId = 's_priv', channelId = 'dsh:priv', ownerId = 'user:master', role = 'user', content, createdAt = NOW }) {
	db.prepare(`
		INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, '', ?)
	`).run(id, sessionId, channelId, ownerId, role, content, createdAt);
	return id;
}

function mockInvoke(handler, method, urlPath) {
	return new Promise((resolve) => {
		const req = Readable.from([]);
		req.method = method;
		req.url = urlPath;
		req.headers = { host: '127.0.0.1' };
		const chunks = [];
		const res = {
			statusCode: 200,
			headers: {},
			setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
			getHeader(k) { return this.headers[k.toLowerCase()]; },
			writeHead(code, hdrs = {}) {
				this.statusCode = code;
				for (const [k, v] of Object.entries(hdrs)) this.headers[k.toLowerCase()] = v;
			},
			end(data) {
				if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
				const text = Buffer.concat(chunks).toString('utf8');
				try { resolve({ status: this.statusCode, json: JSON.parse(text) }); }
				catch { resolve({ status: this.statusCode, text }); }
			}
		};
		void handler(req, res, urlPath);
	});
}

test('v25.1: legacy DB migration adds insight_nodes v2 columns & memory_atoms source_origin cleanly', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		db.prepare("INSERT INTO insight_nodes (id, owner_id, scope, statement, refuted, created_at, updated_at) VALUES ('ins_old_refuted', 'user:master', 'private', '旧已证伪洞察', 1, ?, ?)").run(NOW, NOW);
		// 重新打开/迁移语义直接执行 PRAGMA 核对
		const memCols = new Set(db.prepare('PRAGMA table_info(memory_atoms)').all().map((c) => c.name));
		assert.ok(memCols.has('source_origin'));
		const insCols = new Set(db.prepare('PRAGMA table_info(insight_nodes)').all().map((c) => c.name));
		for (const col of ['group_id', 'state', 'assumption_gap', 'reopen_reason', 'reopen_cue_id', 'reopened_at', 'reopen_broach_count', 'revised_from_id', 'source_origin']) {
			assert.ok(insCols.has(col), `missing insight_nodes.${col}`);
		}
		assert.equal(inferSourceOrigin({ speaker_role: 'third_party', source_origin: 'direct_user' }), 'third_party');
		assert.equal(inferSourceOrigin({ speaker_role: 'assistant', source_origin: 'direct_user' }), 'distilled');
		assert.equal(inferSourceOrigin({ speaker_role: 'user', kind: 'fact', source_origin: 'direct_user' }), 'direct_user');
	} finally {
		db.close();
	}
});

test('v25.2: three-state insight lifecycle (assumed -> reopened -> revised vs hard refuted), TTL cooling & cascade revoke', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		const m1 = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '平时很爱吃川味麻辣火锅', keywords: '火锅 辣', importance: 0.72, now: NOW - HOUR });
		const m2 = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '周末喜欢约朋友吃火锅', keywords: '火锅 周末', importance: 0.7, now: NOW - 30 * 60_000 });
		const created = distillInsights(db, { ownerId: 'user:master', scope: 'private', now: NOW });
		assert.equal(created.length, 1);
		assert.equal(created[0].state, 'assumed');
		assert.ok(created[0].assumptionGap.length > 0);

		const insId = created[0].id;
		// 限定词修正语：迁入 reopened（不清零 confidence，不直接 refuted）
		const affected = evaluateInsightChallenge(db, {
			ownerId: 'user:master',
			scope: 'private',
			userText: '也不是，我只是最近不吃麻和太辣的火锅了',
			now: NOW + 10_000
		});
		assert.equal(affected, 1);
		const reopenedRow = db.prepare('SELECT * FROM insight_nodes WHERE id = ?').get(insId);
		assert.equal(reopenedRow.state, 'reopened');
		assert.equal(reopenedRow.refuted, 0);
		assert.ok(reopenedRow.confidence >= 0.45);
		assert.equal(countReopenedInsights(db, { ownerId: 'user:master', scope: 'private' }), 1);

		// 最多求证 2 次，第 3 次自动冷却回 assumed
		const h1 = pickReopenedInsightHint(db, { ownerId: 'user:master', scope: 'private', now: NOW + 20_000 });
		assert.ok(h1.hint.startsWith('[待核实旧印象]') && h1.hint.length <= 90);
		const h2 = pickReopenedInsightHint(db, { ownerId: 'user:master', scope: 'private', now: NOW + 30_000 });
		assert.ok(h2.hint.length > 0);
		const h3 = pickReopenedInsightHint(db, { ownerId: 'user:master', scope: 'private', now: NOW + 40_000 });
		assert.equal(h3.hint, '');
		assert.equal(db.prepare('SELECT state FROM insight_nodes WHERE id = ?').get(insId).state, 'assumed');

		// 再次重审并经用户澄清后核实修订（保留 revised_from_id 溯源链）
		assert.equal(reopenInsight(db, insId, { reason: 'polar:不吃辣', now: NOW + 50_000 }), true);
		const revised = reviseInsight(db, insId, { statement: '偏好脉络：火锅现在只吃清汤或微辣', reason: 'user_clarified', now: NOW + 60_000 });
		assert.ok(revised);
		assert.equal(revised.revisedFromId, insId);
		assert.equal(db.prepare('SELECT state FROM insight_nodes WHERE id = ?').get(insId).state, 'revised');
		assert.equal(db.prepare('SELECT state, revised_from_id FROM insight_nodes WHERE id = ?').get(revised.id).revised_from_id, insId);

		// 强否认仍走 refuted
		const hardRow = db.prepare(`
			INSERT INTO insight_nodes (id, owner_id, scope, state, statement, evidence_ids_json, confidence, refuted, last_used_at, created_at, updated_at)
			VALUES ('ins_hard', 'user:master', 'private', 'assumed', '偏好脉络：每天必须喝冰美式', ?, 0.72, 0, ?, ?, ?)
		`).run(JSON.stringify([m1.id, m2.id]), NOW + 65_000, NOW, NOW + 65_000);
		assert.ok(hardRow.changes === 1);
		detectInsightRefutation(db, { ownerId: 'user:master', scope: 'private', userText: '胡说，哪有这回事', now: NOW + 70_000 });
		assert.equal(db.prepare("SELECT state, refuted, confidence FROM insight_nodes WHERE id = 'ins_hard'").get().state, 'refuted');

		// 源原子撤回级联撤销洞察 + 删档清空
		const rev = revokeCognitionForAtomIds(db, [m1.id], { now: NOW + 80_000 });
		assert.ok(rev.revokedInsights >= 1);
		assert.equal(db.prepare('SELECT state, refuted FROM insight_nodes WHERE id = ?').get(revised.id).refuted, 1);

		// TTL 72h 自动冷却验证
		db.prepare(`
			INSERT INTO insight_nodes (id, owner_id, scope, state, statement, evidence_ids_json, confidence, refuted, reopened_at, created_at, updated_at)
			VALUES ('ins_ttl', 'user:master', 'private', 'reopened', '相处印象：周日爱睡懒觉', '[]', 0.7, 0, ?, ?, ?)
		`).run(NOW - 80 * HOUR, NOW - 90 * HOUR, NOW - 80 * HOUR);
		const ttlRes = pickReopenedInsightHint(db, { ownerId: 'user:master', scope: 'private', ttlMs: 72 * HOUR, now: NOW });
		assert.equal(ttlRes.hint, '');
		assert.equal(db.prepare("SELECT state FROM insight_nodes WHERE id = 'ins_ttl'").get().state, 'assumed');

		const purged = purgeCognitionForOwner(db, 'user:master', { now: NOW + 90_000 });
		assert.ok(purged.purgedInsights >= 1);
		assert.equal(db.prepare("SELECT COUNT(*) AS n FROM insight_nodes WHERE owner_id = 'user:master'").get().n, 0);
	} finally {
		db.close();
	}
});

test('v25.3: gray-zone raw back-read enforces zero trigger on normal turns, <=160 budget, and strict privacy/forget/opt-out isolation', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbc-v2-br-'));
	try {
		seedEvent(db, { id: 'e_prev', content: '昨天说去吃川菜', createdAt: NOW - 3 * 60_000 });
		seedEvent(db, { id: 'e_main', content: '其实我喜欢火锅但不吃麻椒，微辣可以', createdAt: NOW - 2 * 60_000 });
		seedEvent(db, { id: 'e_next', content: '特别是牛油锅底别放花椒', createdAt: NOW - 60_000 });
		seedEvent(db, { id: 'e_grp', channelId: 'group:90001', ownerId: 'user:master', content: '群里私下说我最讨厌火锅', createdAt: NOW - 90_000 });
		seedEvent(db, { id: 'e_optout', content: '这句别记住我讨厌香菜', createdAt: NOW - 50_000 });
		seedEvent(db, { id: 'e_raw_only', content: '磁盘日志里的原话补充说明微辣锅', createdAt: NOW - 4 * 60_000 });
		appendRawTurn({
			dataDir: tmpDir,
			ts: NOW - 4 * 60_000,
			sessionId: 's_priv',
			channelId: 'dsh:priv',
			ownerId: 'user:master',
			role: 'user',
			content: '磁盘日志里的原话补充说明微辣锅',
			eventId: 'e_raw_only'
		});

		const mMain = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'preference',
			content: '喜欢吃火锅', keywords: '火锅', sourceEventId: 'e_main', now: NOW - 2 * 60_000
		});
		const mGrp = addMemory(db, {
			ownerId: 'user:master', scope: 'group', groupId: '90001', kind: 'preference',
			content: '讨厌吃火锅', keywords: '火锅', sourceEventId: 'e_grp', now: NOW - 90_000
		});
		const mRaw = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'preference',
			content: '火锅偏微辣', keywords: '火锅 微辣', sourceEventId: 'e_raw_only', now: NOW - 4 * 60_000
		});
		// 仅保留磁盘 raw_logs（event_ledger 删掉 e_raw_only 模拟缺失回退）
		db.prepare("DELETE FROM event_ledger WHERE id = 'e_raw_only'").run();

		const memMainRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mMain.id);
		const memGrpRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mGrp.id);
		const memRawRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mRaw.id);

		// 普通无冲突轮：0 触发、0 字
		const normalRes = resolveEvidenceBackread(db, {
			ownerId: 'user:master', scope: 'private', userText: '今晚早点睡啦',
			memories: [memMainRow], dataDir: tmpDir, now: NOW
		});
		assert.equal(normalRes.triggered, false);
		assert.equal(normalRes.hint, '');

		// 冲突/质疑轮：回读原话 ±1 邻句，带来源标签且 <=160 字，绝不混入群聊 e_grp 或拒记句
		const disputeRes = resolveEvidenceBackread(db, {
			ownerId: 'user:master', scope: 'private', userText: '我上次不是这个意思，我什么时候说不吃微辣火锅了',
			memories: [memMainRow, memGrpRow, memRawRow], dataDir: tmpDir, now: NOW
		});
		assert.equal(disputeRes.triggered, true);
		assert.ok(disputeRes.hint.startsWith('[原话核对(防简述失真)]'));
		assert.ok(disputeRes.hint.length <= 160);
		assert.ok(disputeRes.hint.includes('【对方原话】'));
		assert.ok(disputeRes.hint.includes('不吃麻椒'));
		assert.ok(!disputeRes.hint.includes('群里私下说'));
		assert.ok(!disputeRes.hint.includes('香菜'));

		// 磁盘 raw_logs 回退命中测试
		const rawOnlyRes = resolveEvidenceBackread(db, {
			ownerId: 'user:master', scope: 'private', userText: '你记串了，我当时说的原话是什么',
			memories: [memRawRow], dataDir: tmpDir, now: NOW
		});
		assert.equal(rawOnlyRes.triggered, true);
		assert.ok(rawOnlyRes.hint.includes('磁盘日志里的原话补充说明微辣锅'));

		// forgottenThrough 截断后必须返回空（0 泄漏）
		excludeForgottenHistory(db, 'user:master', NOW);
		const forgottenRes = resolveEvidenceBackread(db, {
			ownerId: 'user:master', scope: 'private', userText: '我什么时候说过火锅',
			memories: [memMainRow, memRawRow], dataDir: tmpDir, now: NOW + 1000
		});
		assert.equal(forgottenRes.triggered, false);
		assert.equal(forgottenRes.hint, '');
	} finally {
		db.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('v25.4: peripheral probe bypasses main fpGate (repeat_main_cut), enforces absent_site, private-only & cooldown', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureCognitionLoopTables(db);
		const mA = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'preference',
			content: '平时总爱喝加冰咖啡', keywords: '咖啡', importance: 0.75, now: NOW - 2 * HOUR
		});
		const mB = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'preference',
			content: '周五也常聊手冲咖啡', keywords: '咖啡 周五', importance: 0.72, now: NOW - 90 * 60_000
		});
		distillInsights(db, { ownerId: 'user:master', scope: 'private', now: NOW - HOUR });
		const ins = listActiveInsights(db, { ownerId: 'user:master', scope: 'private', limit: 1 })[0];
		assert.ok(ins);

		// 弱显著外围突触标记：医生嘱咐最近胃不好不能喝咖啡（撞上 assumed 洞察）
		const mTag = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'fact',
			content: '最近胃不舒服暂时戒了咖啡改喝温水', keywords: '胃 咖啡 戒了', importance: 0.6, now: NOW - HOUR
		});
		recordSynapticTag(db, {
			atomId: mTag.id, ownerId: 'user:master', scope: 'private',
			salience: 0.48, occEmotion: 'concern', ttlHours: 6, now: NOW - HOUR
		});

		// 模拟主召回被 Kurolace fpGate 拒绝（repeat_main_cut 场景）
		const fpRejectReranker = { rerank: async () => ({ fpGated: true, gate: 'reject', maxLogit: -4.2, items: [] }) };
		const mainRec = await hybridRecall(db, {
			ownerId: 'user:master', scope: 'private', query: '嗯嗯', reranker: fpRejectReranker, now: NOW
		});
		assert.equal(mainRec.fpGated, true);

		// 群聊禁用外围试接
		const grpTry = probePeripheralCandidate(db, {
			ownerId: 'user:master', scope: 'group', groupId: '90001',
			userText: '嗯嗯', activeInsights: [ins], now: NOW
		});
		assert.equal(grpTry.tried, false);
		assert.equal(grpTry.reason, 'group_disabled');

		// 私聊外围试接绕过主 fpGate，成功将 assumed 洞察温和迁为 reopened
		const periphRes = probePeripheralCandidate(db, {
			ownerId: 'user:master', scope: 'private', userText: '嗯嗯',
			recalledIds: mainRec.items.map((x) => x.id),
			activeInsights: [ins], openLoops: [],
			allowTrial: true, minCompat: 0.55, tagTtlHours: 6, now: NOW
		});
		assert.equal(periphRes.tried, true);
		assert.equal(periphRes.hit, true);
		assert.equal(periphRes.action, 'reopened_insight');
		assert.equal(db.prepare('SELECT state, refuted FROM insight_nodes WHERE id = ?').get(ins.id).state, 'reopened');
		assert.equal(db.prepare('SELECT state, refuted FROM insight_nodes WHERE id = ?').get(ins.id).refuted, 0);

		// absent_site：引用已删除源原子的 DMN 念头必须被静默跳过
		const mDead = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'fact',
			content: '一个很快会被撤回的临时念头咖啡', keywords: '咖啡', importance: 0.6, now: NOW - 10_000
		});
		db.prepare(`
			INSERT INTO private_thoughts (id, kind, content, used_count, created_at, owner_id, scope, source_atom_ids_json, status)
			VALUES ('th_dead', 'dmn_wander', '想到之前聊过的咖啡', 0, ?, 'user:master', 'private', ?, 'active')
		`).run(NOW - 5_000, JSON.stringify([mDead.id]));
		db.prepare("UPDATE memory_atoms SET status = 'deleted' WHERE id = ?").run(mDead.id);

		const deadSkip = probePeripheralCandidate(db, {
			ownerId: 'user:master', scope: 'private', userText: '咖啡',
			recalledIds: [mTag.id, mA.id, mB.id], activeInsights: [], openLoops: [],
			allowTrial: true, minCompat: 0.5, cooldownTurns: 1, now: NOW + 1000
		});
		assert.notEqual(deadSkip.candidateId, 'th_dead');

		// 闪念冷却验证（命中一次后立即再查应进入 cooldown）
		const mCue = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'fact',
			content: '想起来周末要去买新咖啡豆和滤纸', keywords: '周末 咖啡豆', importance: 0.65, now: NOW - 20_000
		});
		recordSynapticTag(db, {
			atomId: mCue.id, ownerId: 'user:master', scope: 'private',
			salience: 0.52, occEmotion: 'curiosity', ttlHours: 6, now: NOW - 20_000
		});
		const cue1 = probePeripheralCandidate(db, {
			ownerId: 'user:master', scope: 'private', userText: '周末去买咖啡豆',
			recalledIds: [mTag.id, mA.id, mB.id], activeInsights: [], openLoops: [],
			allowTrial: true, minCompat: 0.5, cooldownTurns: 6, now: NOW + 2000
		});
		assert.equal(cue1.action, 'trial_cue');
		assert.ok(cue1.hint.startsWith('[余光闪念(可忽略)]') && cue1.hint.length <= 72);
		const cue2 = probePeripheralCandidate(db, {
			ownerId: 'user:master', scope: 'private', userText: '周末去买咖啡豆',
			recalledIds: [mTag.id, mA.id, mB.id], activeInsights: [], openLoops: [],
			allowTrial: true, minCompat: 0.5, cooldownTurns: 6, now: NOW + 3000
		});
		assert.equal(cue2.hit, false);
		assert.equal(cue2.reason, 'cooldown');
	} finally {
		db.close();
	}
});

test('v25.5: DialoguePipeline end-to-end budget <=240, /cognition/telemetry v2 counters & hot-disable fallback', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbc-v2-e2e-'));
	try {
		ensureMasterPerson(db, NOW, { masterName: '主人' });
		const affect = new AffectEngine(db, { now: () => NOW });
		let cogLoopCfg = {
			enabled: true,
			prpThreshold: 0.62,
			tagTtlHours: 6,
			maxCaptureBoost: 0.32,
			assumptionReopenEnabled: true,
			rawBackreadEnabled: true,
			peripheralProbeEnabled: true,
			peripheralCooldownTurns: 6,
			peripheralMinCompat: 0.55
		};
		const getConfig = () => ({
			persona: { name: '小鱼', masterName: '主人' },
			models: { strategy: 'flash_only', flashModel: 'deepseek-flash', reasoningEffort: 'high' },
			cognitionLoop: cogLoopCfg,
			memory: { recallPolicy: 'balanced' },
			expression: {}
		});
		const router = new ModelRouter(getConfig);
		const pipeline = new DialoguePipeline({
			db, affect, router, usage: null, embedder: null, worker: null,
			dataDir: tmpDir, getConfig, now: () => NOW
		});

		seedEvent(db, { id: 'ev_1', content: '我其实挺喜欢火锅，只是不爱吃特别麻的那种', createdAt: NOW - 10 * 60_000 });
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '平时喜欢吃火锅', keywords: '火锅', sourceEventId: 'ev_1', importance: 0.72, now: NOW - 10 * 60_000 });
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '周五晚上想约火锅', keywords: '火锅 周五', sourceEventId: 'ev_1', importance: 0.7, now: NOW - 9 * 60_000 });
		distillInsights(db, { ownerId: 'user:master', scope: 'private', now: NOW - 5 * 60_000 });

		const turnRes = await pipeline.prepareTurn({
			sessionId: 's_priv',
			channel: 'dsh',
			ownerId: 'user:master',
			scope: 'private',
			text: '我上次不是这个意思，其实最近不太爱吃太辣的火锅了',
			isUserTurn: true
		});
		assert.ok(turnRes.cognition?.v2);
		assert.ok(turnRes.cognition.v2.reopenedInsights >= 1);
		assert.ok(turnRes.cognition.v2.rawBackreads >= 1);
		assert.ok(turnRes.l2Text.includes('[原话核对(防简述失真)]'));

		// 校验新增 3 块总预算严格 <= 240 字
		const addedLen = ['[原话核对(防简述失真)]', '[待核实旧印象]', '[余光闪念(可忽略)]'].reduce((acc, tag) => {
			const idx = turnRes.l2Text.indexOf(tag);
			if (idx < 0) return acc;
			const end = turnRes.l2Text.indexOf('\n', idx);
			return acc + (end < 0 ? turnRes.l2Text.length - idx : end - idx);
		}, 0);
		assert.ok(addedLen <= 240, `combined v2 block length ${addedLen} exceeds 240`);

		// /cognition/telemetry 接口包含 v2 只读指标且保留 regions 结构
		const bus = new SoulEventBus();
		const handler = createRoutesHandler({ db, soulBus: bus, getConfig });
		const tel = await mockInvoke(handler, 'GET', '/cognition/telemetry');
		assert.equal(tel.status, 200);
		assert.ok(tel.json.regions?.hippocampus);
		assert.ok(tel.json.v2);
		assert.ok(tel.json.v2.reopenedInsights >= 1);
		assert.ok(tel.json.v2.rawBackreads >= 1);

		// 热关闭 3 开关后退回零新增注入
		cogLoopCfg = {
			...cogLoopCfg,
			assumptionReopenEnabled: false,
			rawBackreadEnabled: false,
			peripheralProbeEnabled: false
		};
		const offRes = await pipeline.prepareTurn({
			sessionId: 's_priv',
			channel: 'dsh',
			ownerId: 'user:master',
			scope: 'private',
			text: '我上次不是这个意思，你记串了吧火锅',
			isUserTurn: true
		});
		assert.ok(!offRes.l2Text.includes('[原话核对(防简述失真)]'));
		assert.ok(!offRes.l2Text.includes('[待核实旧印象]'));
		assert.ok(!offRes.l2Text.includes('[余光闪念(可忽略)]'));
	} finally {
		db.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('v25.6: group recall blocks ±1 backread neighbor leak and cascades FBC-Loop 2.0 cognition revoke', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureCognitionLoopTables(db);
		ensureDreamProposalsTable(db);
		const gid = '90088';
		const channelId = `group:${gid}`;
		const ownerId = 'user:qq_880011';
		const recalledMsgId = 'msg_recalled_88';

		db.prepare(`
			INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
			VALUES (?, ?, ?, ?, 'user', ?, ?, ?)
		`).run('ev_live', channelId, channelId, ownerId, '周末我想去逛旧书市场挑点漫画', 'msg_live_88', NOW - 120_000);
		db.prepare(`
			INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
			VALUES (?, ?, ?, ?, 'user', ?, ?, ?)
		`).run('ev_recalled', channelId, channelId, ownerId, '秘密暗号青柠汽水不能留', recalledMsgId, NOW - 60_000);

		const mLive = addMemory(db, {
			ownerId, scope: 'group', groupId: gid, kind: 'fact',
			content: '周末想去逛旧书市场', keywords: '旧书市场', sourceEventId: 'ev_live', importance: 0.7, now: NOW - 120_000
		});
		const mRecalled = addMemory(db, {
			ownerId, scope: 'group', groupId: gid, kind: 'fact',
			content: '提到青柠汽水暗号', keywords: '青柠汽水', sourceEventId: 'ev_recalled', importance: 0.7, now: NOW - 60_000
		});
		assert.ok(mLive.stored && mRecalled.stored);

		const tag = recordSynapticTag(db, {
			atomId: mRecalled.id, ownerId, scope: 'group', groupId: gid,
			salience: 0.65, occEmotion: 'surprise', ttlHours: 6, now: NOW - 50_000
		});
		assert.ok(tag.ok);

		db.prepare(`
			INSERT INTO insight_nodes (id, owner_id, scope, group_id, statement, evidence_ids_json, state, refuted, created_at, updated_at)
			VALUES (?, ?, 'group', ?, ?, ?, 'assumed', 0, ?, ?)
		`).run('ins_grp_recalled', ownerId, gid, '对方常提青柠汽水', JSON.stringify([mRecalled.id]), NOW - 40_000, NOW - 40_000);

		db.prepare(`
			INSERT INTO dream_proposals (id, owner_id, scope, kind, summary, payload_json, source_atom_ids_json, status, applied_result_json, created_at, updated_at)
			VALUES (?, ?, 'group', 'memory_archive_candidate', ?, ?, ?, 'pending', '{}', ?, ?)
		`).run('drm_grp_recalled', ownerId, '建议归档青柠汽水', JSON.stringify({ targetId: mRecalled.id }), JSON.stringify([mRecalled.id]), NOW - 30_000, NOW - 30_000);

		withdrawGroupMessage(db, channelId, recalledMsgId, NOW);

		const liveAtomRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mLive.id);
		const recalledAtomRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mRecalled.id);

		const liveBr = resolveEvidenceBackread(db, {
			ownerId, scope: 'group', groupId: gid,
			userText: '我什么时候说过旧书市场',
			memories: [liveAtomRow],
			now: NOW
		});
		assert.equal(liveBr.triggered, true);
		assert.match(liveBr.hint, /旧书市场/);
		assert.doesNotMatch(liveBr.hint, /青柠汽水/);

		const recalledBr = resolveEvidenceBackread(db, {
			ownerId, scope: 'group', groupId: gid,
			userText: '我什么时候说过青柠汽水',
			memories: [recalledAtomRow],
			now: NOW
		});
		assert.equal(recalledBr.triggered, false);

		assert.equal(db.prepare('SELECT refuted FROM insight_nodes WHERE id = ?').get('ins_grp_recalled').refuted, 1);
		assert.equal(db.prepare('SELECT status FROM memory_synaptic_tags WHERE id = ?').get(tag.id).status, 'revoked');
		assert.equal(db.prepare('SELECT status FROM dream_proposals WHERE id = ?').get('drm_grp_recalled').status, 'rejected');
	} finally {
		db.close();
	}
});
