import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { openDatabase, ensureMasterPerson, writeVecMeta } from '../lib/memory/db.js';
import { addMemory } from '../lib/memory/store.js';
import { distillInsights } from '../lib/memory/insights.js';
import { reopenInsight } from '../lib/cognition/assumption-reopen.js';
import { revokeCognitionForAtomIds } from '../lib/cognition/synaptic-tag.js';
import {
	applyDreamProposal,
	generateDreamProposals,
	listDreamProposals,
	rejectDreamProposal,
	undoDreamProposal
} from '../lib/memory/dream-proposals.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { normalizeToBlob } from '../lib/retrieval/embedder.js';
import { normalizeWavForQq } from '../lib/media/voice.js';
import { splitIntoBubbles } from '../lib/expression/splitter.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { computeReplyExpectation } from '../lib/affect/expectation.js';
import { computeAttentionScore } from '../lib/proactive/scheduler.js';
import { createHostLlmCaller, isAbortError } from '../lib/models/llm-caller.js';
import { ModelRouter } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { createRoutesHandler } from '../lib/routes.js';
import { runReadOnlyDiagnosis } from '../scripts/diagnose-host.mjs';

const NOW = 1_766_550_000_000;
const DAY = 86_400_000;

function makePcmWav({ sampleRate = 16_000, channels = 1, bitsPerSample = 16, durationMs = 1350, corruptHeader = false }) {
	const blockAlign = (channels * bitsPerSample) / 8;
	const byteRate = sampleRate * blockAlign;
	const numSamples = Math.floor((sampleRate * durationMs) / 1000);
	const dataSize = numSamples * blockAlign;
	const buf = Buffer.alloc(44 + dataSize, 1);
	buf.write('RIFF', 0, 'latin1');
	buf.writeUInt32LE(corruptHeader ? 0xffffffff : 36 + dataSize, 4);
	buf.write('WAVE', 8, 'latin1');
	buf.write('fmt ', 12, 'latin1');
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20); // PCM
	buf.writeUInt16LE(channels, 22);
	buf.writeUInt32LE(sampleRate, 24);
	buf.writeUInt32LE(byteRate, 28);
	buf.writeUInt16LE(blockAlign, 32);
	buf.writeUInt16LE(bitsPerSample, 34);
	buf.write('data', 36, 'latin1');
	buf.writeUInt32LE(corruptHeader ? 0xffffffff : dataSize, 40);
	return buf;
}

function invokeRoute(handler, method, urlPath, bodyObj = null) {
	return new Promise((resolve) => {
		const req = Readable.from(bodyObj ? [Buffer.from(JSON.stringify(bodyObj))] : []);
		req.method = method;
		req.url = urlPath;
		req.headers = { host: '127.0.0.1' };
		const chunks = [];
		const res = {
			statusCode: 200,
			writeHead(c) { this.statusCode = c; },
			end(data) {
				if (data) chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data)));
				resolve({ status: this.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
			}
		};
		void handler(req, res, urlPath.split('?')[0]);
	});
}

test('v26.1: low-contrast vector downweighting & lexical anchor protection preserve exact ID/date recall', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		writeVecMeta(db, { generationId: 1, baseUrl: 'http://127.0.0.1:18082/v1', model: 'm', preset: 'qwen3', dim: 4 });
		const upsertVec = db.prepare('INSERT INTO vec (memory_id, generation_id, dim, blob, updated_at) VALUES (?, 1, 4, ?, ?)');
		const target = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '订单号 ZX-202612 预约下周取货', keywords: 'ZX-202612 取货', now: NOW });
		upsertVec.run(target.id, normalizeToBlob([0.50, 0.50, 0.50, 0.50]), NOW);
		// 6 条几乎扁平的干扰向量（对比度极低）
		for (let i = 0; i < 6; i++) {
			const noise = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: `普通日常闲聊记录第${i}条关于天气`, keywords: '天气', bypassGate: true, now: NOW - i * 1000 });
			upsertVec.run(noise.id, normalizeToBlob([0.51 + i * 0.001, 0.50, 0.49, 0.49]), NOW);
		}
		// 故意让干扰项向量分略高但平缓
		const flatEmbedder = {
			embedDetailed: async () => ({ ok: true, dim: 4, vectors: [[0.52, 0.50, 0.49, 0.49]] })
		};
		const res = await hybridRecall(db, {
			ownerId: 'user:master', scope: 'private', query: '查一下 ZX-202612', embedder: flatEmbedder, topK: 3, now: NOW
		});
		assert.equal(res.vecStatus, 'ok');
		assert.equal(res.lexicalAnchor, true);
		assert.ok(res.vecContrast < 0.08, `expected low vecContrast, got ${res.vecContrast}`);
		const byScore = [...res.items].sort((a, b) => b.score - a.score);
		assert.equal(byScore[0].id, target.id);

		// 未向量化新记忆依然享受 PENDING_VEC_COMPENSATION
		const fresh = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '新编号 AB-8899 明天到货', keywords: 'AB-8899 到货', now: NOW + 1000 });
		const resFresh = await hybridRecall(db, {
			ownerId: 'user:master', scope: 'private', query: 'AB-8899 到货了吗', embedder: flatEmbedder, topK: 3, now: NOW + 1000
		});
		assert.ok(resFresh.items.some((x) => x.id === fresh.id && x.vecMissing === true));
	} finally {
		db.close();
	}
});

test('v26.2: cross-turn session memory ID dedupe skips repeats, protects correction/boundary, and diagnose runs read-only', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-v26-diag-'));
	try {
		ensureMasterPerson(db, NOW, { masterName: '主人' });
		const affect = new AffectEngine(db, { now: () => NOW });
		const cfg = {
			persona: { name: '小鱼', masterName: '主人' },
			models: { strategy: 'flash_only', flashModel: 'deepseek-flash', reasoningEffort: 'high' },
			memory: { recallPolicy: 'balanced', sessionDedupeTurns: 6 },
			cognitionLoop: { enabled: true },
			expression: {}
		};
		const getConfig = () => cfg;
		const pipeline = new DialoguePipeline({ db, affect, router: new ModelRouter(getConfig), getConfig, now: () => NOW });

		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '我养了一只叫汤圆的橘猫', keywords: '汤圆 橘猫', importance: 0.7, now: NOW - 10_000 });
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'correction', content: '绝对不要叫我大叔', keywords: '橘猫 称呼', importance: 0.85, now: NOW - 9_000 });

		const t1 = await pipeline.prepareTurn({ sessionId: 'sA', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '橘猫汤圆今天很调皮', isUserTurn: true });
		assert.ok(t1.l2Text.includes('养了一只叫汤圆的橘猫'));
		assert.equal(t1.cognition.v2.dedupedMemoryCount, 0);
		pipeline.finishTurn({ turnId: t1.turnId, replyText: '汤圆今天又拆家了？' });

		const t2 = await pipeline.prepareTurn({ sessionId: 'sA', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '橘猫汤圆又把杯子打翻了', isUserTurn: true });
		assert.ok(!t2.l2Text.includes('养了一只叫汤圆的橘猫'), 'ordinary repeated memory should be deduped on turn 2');
		assert.ok(t2.l2Text.includes('绝对不要叫我大叔'), 'correction memory must never be deduped');
		assert.ok(t2.cognition.v2.dedupedMemoryCount >= 1);

		// 新会话重置去重状态
		const tNew = await pipeline.prepareTurn({ sessionId: 'sB', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '橘猫汤圆最近胖了', isUserTurn: true });
		assert.ok(tNew.l2Text.includes('养了一只叫汤圆的橘猫'));

		// 显式只读 diagnose（空目录绝不创建 db 文件）
		const diagEmpty = runReadOnlyDiagnosis(tmpDir);
		assert.equal(diagEmpty.readOnly, true);
		assert.equal(diagEmpty.dbPresent, false);
		assert.equal(fs.readdirSync(tmpDir).length, 0);

		// 有 DB 文件时 mtime 与文件集合完全不变
		const dbFile = path.join(tmpDir, 'fish-core.db');
		const diskDb = openDatabase({ filePath: dbFile });
		addMemory(diskDb, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '诊断测试记忆一条', now: NOW });
		diskDb.close();
		const mtimeBefore = fs.statSync(dbFile).mtimeMs;
		const diagOk = runReadOnlyDiagnosis(tmpDir);
		assert.equal(diagOk.ok, true);
		assert.equal(diagOk.dbPresent, true);
		assert.equal(diagOk.counts.activeMemories, 1);
		assert.equal(fs.statSync(dbFile).mtimeMs, mtimeBefore);
	} finally {
		db.close();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('v26.3: normalizeWavForQq repairs streaming headers + pads tail silence; splitter preserves mixed CJK/English tokens', () => {
	// 1.35s 16kHz mono 16-bit PCM WAV with corrupt 0xFFFFFFFF header -> should fix header and pad to 2.0s
	const rawWav = makePcmWav({ sampleRate: 16_000, channels: 1, bitsPerSample: 16, durationMs: 1350, corruptHeader: true });
	const norm = normalizeWavForQq(rawWav);
	assert.equal(norm.readUInt32LE(4), norm.length - 8);
	const dataSize = norm.readUInt32LE(40);
	assert.equal(dataSize, 2 * 16_000 * 2); // 2.000s exact

	// 已对齐整秒且头正常的 WAV 零拷贝原样返回
	const exactWav = makePcmWav({ sampleRate: 16_000, channels: 1, bitsPerSample: 16, durationMs: 2000, corruptHeader: false });
	assert.equal(normalizeWavForQq(exactWav), exactWav);

	// 非 WAV（MP3 ID3 头）原样返回
	const fakeMp3 = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(60, 0x22)]);
	assert.equal(normalizeWavForQq(fakeMp3), fakeMp3);

	// 中文混排含 "D 级" 空格且超过 charLimit 时，优先按中文标点切分，绝不把 "D" 单独切成碎片
	const text = '今天测了那个 D 级副本真的挺离谱的，前半段机制简单得像教学关，结果到了二阶段突然加了一堆全屏弹幕，打得我手忙脚乱差点团灭';
	const bubbles = splitIntoBubbles(text, { maxBubbles: 4, charLimit: 32 });
	assert.ok(bubbles.length >= 2);
	assert.ok(!bubbles.some((b) => b.trim() === 'D' || b.trim() === '级'));
	assert.ok(bubbles.some((b) => b.includes('D 级副本')));
});

test('v26.4: smooth 4-tier replyExpectation & anti-mood-projection behavioral directive', () => {
	const low = computeReplyExpectation({ hoursIdle: 0.1, unansweredCount: 3, relationStage: 'acquaintance', valence: 0 });
	const mid = computeReplyExpectation({ hoursIdle: 4, unansweredCount: 0, relationStage: 'friend', valence: 0.3 });
	const high = computeReplyExpectation({ hoursIdle: 12, unansweredCount: 0, hasDueOpenLoop: true, relationStage: 'close', valence: 0.7, energy: 0.85, arousal: 0.7, initiativeBias: 1.4 });
	const crisis = computeReplyExpectation({ hoursIdle: 12, crisis: true });
	assert.equal(crisis.expectLevel, 0);
	assert.ok(low.score < mid.score && mid.score < high.score);
	assert.ok(high.expectLevel >= 2);
	assert.ok(computeAttentionScore({ hoursIdle: 4, hasDueOpenLoop: true, initiativeBias: 1.1 }) > 0.3);

	const db = openDatabase({ filePath: ':memory:' });
	try {
		const affect = new AffectEngine(db, { now: () => NOW });
		const dir = affect.renderBehavioralConstraints(
			{ emotion: 'annoyed_light', shownEmotion: 'calm', feltEmotion: 'annoyed_light', valence: -0.25, arousal: 0.7, energy: 0.6, regulationStrategy: 'suppression', crisis: false },
			{ ownerId: 'user:master', relationStage: 'close' }
		);
		assert.ok(dir.includes('别把自己的烦躁或惦记猜成对方的心情'));
	} finally {
		db.close();
	}
});

test('v26.5: llm-caller cleanly separates external ABORTED (no fallback, no warn) from TimeoutError', async () => {
	assert.equal(isAbortError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
	assert.equal(isAbortError(Object.assign(new Error('ABORTED'), { code: 'ABORT_ERR' })), true);
	assert.equal(isAbortError(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), false);
	assert.equal(isAbortError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), false);

	const warns = [];
	let calls = 0;
	const fakeLlm = {
		listProviders: () => [{ id: 'p1' }, { id: 'p2' }],
		listModels: async () => ['m1'],
		stream: async function* () {
			calls += 1;
			yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'window closed' } } };
		}
	};
	const fakeCtx = {
		get: (name) => {
			if (name === 'llm') return fakeLlm;
			if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p2', model: 'fallback-m' }) };
			return null;
		}
	};
	const db = openDatabase({ filePath: ':memory:' });
	try {
		const complete = createHostLlmCaller({
			ctx: fakeCtx,
			db,
			log: (lvl, msg) => { if (lvl === 'warn') warns.push(msg); }
		});
		const out = await complete({ route: { provider: 'p1', model: 'm1' }, prompt: 'hello', taskType: 'digest' });
		assert.equal(out.ok, false);
		assert.equal(out.aborted, true);
		assert.equal(out.error, 'aborted');
		assert.equal(calls, 1, 'external abort must not trigger host fallback retry');
		assert.equal(warns.length, 0, 'external abort must not log warnings');
	} finally {
		db.close();
	}
});

test('v26.6: reviewable dream proposals (generate/apply/undo/reject/revoke/routes) & cross-switch isolation matrix', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		const m1 = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '喜欢喝手冲咖啡', keywords: '咖啡', importance: 0.72, now: NOW - 10_000 });
		const m2 = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '周末总点咖啡', keywords: '咖啡', importance: 0.7, now: NOW - 9_000 });
		const stale = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '一条百天前的无用碎碎念', importance: 0.25, now: NOW - 120 * DAY });
		const ins = distillInsights(db, { ownerId: 'user:master', scope: 'private', now: NOW - 5_000 })[0];
		assert.ok(reopenInsight(db, ins.id, { reason: 'polar:最近戒咖啡改喝茶', now: NOW - 1_000 }));

		const created = generateDreamProposals(db, { ownerId: 'user:master', scope: 'private', maxProposals: 4, now: NOW });
		assert.equal(created.length, 2);
		const insProp = created.find((p) => p.kind === 'insight_revise');
		const arcProp = created.find((p) => p.kind === 'memory_archive_candidate');
		assert.ok(insProp && arcProp);

		// 应用并撤销洞察修订提案
		const appIns = applyDreamProposal(db, insProp.id, { now: NOW + 100 });
		assert.equal(appIns.ok, true);
		assert.equal(db.prepare('SELECT state FROM insight_nodes WHERE id = ?').get(ins.id).state, 'revised');
		const undoIns = undoDreamProposal(db, insProp.id, { now: NOW + 200 });
		assert.equal(undoIns.ok, true);
		assert.equal(db.prepare('SELECT state, refuted FROM insight_nodes WHERE id = ?').get(ins.id).state, 'reopened');
		assert.equal(db.prepare('SELECT state, refuted FROM insight_nodes WHERE id = ?').get(ins.id).refuted, 0);

		// 路由测试：生成 → 列表 → 驳回
		const handler = createRoutesHandler({ db, getConfig: () => ({ cognitionLoop: { enabled: true } }) });
		const gList = await invokeRoute(handler, 'GET', '/cognition/dreams?ownerId=user:master&status=pending');
		assert.equal(gList.status, 200);
		assert.equal(gList.json.proposals.length, 1);

		const arcApp = await invokeRoute(handler, 'POST', '/cognition/dreams/review', { id: arcProp.id, action: 'apply' });
		assert.equal(arcApp.status, 200);
		assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(stale.id).status, 'superseded');
		const arcUndo = await invokeRoute(handler, 'POST', '/cognition/dreams/review', { id: arcProp.id, action: 'undo' });
		assert.equal(arcUndo.status, 200);
		assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(stale.id).status, 'active');

		// 拒绝与源原子撤回级联
		const rejCreated = generateDreamProposals(db, { ownerId: 'user:master', scope: 'private', now: NOW + 300 });
		const rejProp = rejCreated.find((p) => p.kind === 'memory_archive_candidate');
		assert.equal(rejectDreamProposal(db, rejProp.id, { now: NOW + 400 }).ok, true);
		const insProp2 = rejCreated.find((p) => p.kind === 'insight_revise');
		revokeCognitionForAtomIds(db, [m1.id, m2.id], { now: NOW + 500 });
		assert.equal(listDreamProposals(db, { ownerId: 'user:master', status: 'pending' }).some((p) => p.id === insProp2.id), false);

		// 交叉开关矩阵：关闭 cognitionLoop 总开关后，v2 子特性全部静默，dedupeTurns=0 独立保留不连累
		ensureMasterPerson(db, NOW, { masterName: '主人' });
		const matrixCfg = {
			persona: { name: '小鱼', masterName: '主人' },
			models: { strategy: 'flash_only', flashModel: 'deepseek-flash', reasoningEffort: 'high' },
			cognitionLoop: { enabled: false, assumptionReopenEnabled: true, rawBackreadEnabled: true, peripheralProbeEnabled: true },
			memory: { recallPolicy: 'balanced', sessionDedupeTurns: 0 },
			expression: {}
		};
		const pipe = new DialoguePipeline({ db, affect: new AffectEngine(db, { now: () => NOW }), router: new ModelRouter(() => matrixCfg), getConfig: () => matrixCfg, now: () => NOW });
		const rOff = await pipe.prepareTurn({ sessionId: 'mx1', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '我上次不是这个意思你记错了', isUserTurn: true });
		assert.equal(rOff.cognition, null);
		assert.ok(!rOff.l2Text.includes('[原话核对(防简述失真)]'));
		assert.ok(!rOff.l2Text.includes('[待核实旧印象]'));
		assert.ok(!rOff.l2Text.includes('[余光闪念(可忽略)]'));
	} finally {
		db.close();
	}
});
