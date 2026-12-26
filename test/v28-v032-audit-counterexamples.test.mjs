import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';
import { AffectEngine, evolvePersonRelation } from '../lib/affect/engine.js';
import {
	applyTurnOutcomeCredit,
	detectImplicitOutcomeReward,
	evaluateCompanionEvc,
	recordTurnDecision
} from '../lib/cognition/evc-governor.js';
import { resolveEvidenceBackread } from '../lib/retrieval/evidence-backread.js';
import { debugHybridRecall, hybridRecall } from '../lib/retrieval/recall.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { createRoutesHandler } from '../lib/routes.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const DAY = 86_400_000;

async function invokeRoute(handler, method, rawPath, body = null) {
	const req = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]);
	req.method = method;
	req.url = `/api/plugins/fish-core${rawPath}`;
	req.headers = { 'content-type': 'application/json' };
	let status = 200;
	let raw = '';
	const res = {
		headersSent: false,
		writeHead(c) { status = c; this.headersSent = true; },
		end(chunk) { if (chunk) raw += String(chunk); }
	};
	await handler(req, res, rawPath.split('?')[0]);
	return { status, json: raw ? JSON.parse(raw) : null };
}

test('v28.1: 60 days of "收到" vs "收到。" never inflate strangers into intimate friends', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		const affect = new AffectEngine(db, { now: () => T0 });
		const pA = resolveOrCreateQqPerson(db, { qqUin: '110001', nickname: '甲', now: T0 });
		const pB = resolveOrCreateQqPerson(db, { qqUin: '110002', nickname: '乙', now: T0 });
		const ownerA = `user:${pA.canonical_id}`;
		const ownerB = `user:${pB.canonical_id}`;

		for (let d = 0; d < 60; d++) {
			const ts = T0 + d * DAY;
			evolvePersonRelation(db, { ownerId: ownerA, scope: 'private', channel: 'qq_private', text: '收到', now: ts });
			evolvePersonRelation(db, { ownerId: ownerB, scope: 'private', channel: 'qq_private', text: '收到。', now: ts });
		}
		const relA = db.prepare('SELECT stage, affinity, trust FROM relation_ledger WHERE owner_id = ?').get(ownerA);
		const relB = db.prepare('SELECT stage, affinity, trust FROM relation_ledger WHERE owner_id = ?').get(ownerB);
		assert.equal(relA.stage, 'acquaintance');
		assert.equal(relB.stage, 'acquaintance');
		assert.equal(relA.affinity, relB.affinity);
		assert.equal(relA.trust, relB.trust);
		assert.ok(relB.affinity < 0.40);
	} finally {
		db.close();
	}
});

test('v28.2: master manual stage ("friend") and stranger start never snap back to "close"', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db, T0, { masterName: '阿明' });
		db.prepare("UPDATE person SET relation_stage = 'friend', intimacy_score = 0.55, trust_score = 0.60 WHERE canonical_id = 'master'").run();
		db.prepare("UPDATE relation_ledger SET stage = 'friend', affinity = 0.55, trust = 0.60 WHERE owner_id = 'user:master'").run();

		const res = evolvePersonRelation(db, {
			ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '今天外面好晴朗', now: T0 + 10 * 60_000
		});
		assert.equal(res.relationStage, 'friend');
		assert.ok(res.affinity < 0.65);

		const sDb = openDatabase({ filePath: ':memory:' });
		try {
			ensureMasterPerson(sDb, T0, { relationStartMode: 'stranger' });
			const sRes = evolvePersonRelation(sDb, {
				ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '你好呀', now: T0 + 10 * 60_000
			});
			assert.equal(sRes.relationStage, 'stranger');
			assert.ok(sRes.affinity < 0.30);
		} finally {
			sDb.close();
		}
	} finally {
		db.close();
	}
});

test('v28.3: EVC penalizes memory corrections, settles boundaries/cross-sessions, and isolates private buckets per owner', () => {
	assert.ok(detectImplicitOutcomeReward({ userText: '你记错了，我说的是想休两天假。', prevAction: 'warm_engage' }) < 0);
	assert.ok(detectImplicitOutcomeReward({ userText: '你记错了，我什么时候说过我准备辞职了？', prevAction: 'warm_engage' }) < 0);
	assert.ok(detectImplicitOutcomeReward({ userText: '我没说过要辞职，是不是把我和其他人记混了？', prevAction: 'warm_engage' }) < 0);
	assert.equal(detectImplicitOutcomeReward({ userText: '顺便问一下明天几点开会？', prevAction: 'warm_engage' }), 0);
	assert.ok(detectImplicitOutcomeReward({ userText: '谢谢你。', prevAction: 'warm_engage' }) > 0);

	const db = openDatabase({ filePath: ':memory:' });
	try {
		const decA = evaluateCompanionEvc(db, { ownerId: 'user:qq_20001', scope: 'private', scene: 'casual_chat', userText: 'hi', now: T0 });
		const decB = evaluateCompanionEvc(db, { ownerId: 'user:qq_20002', scope: 'private', scene: 'casual_chat', userText: 'hi', now: T0 });
		assert.notEqual(decA.bucketKey, decB.bucketKey);

		recordTurnDecision(db, { turnId: 't_a1', sessionId: 's_a', ownerId: 'user:qq_20001', scope: 'private', decision: decA, now: T0 });
		const crossSess = applyTurnOutcomeCredit(db, {
			ownerId: 'user:qq_20001', scope: 'private', sessionId: 's_a_new', userText: '晚饭吃面还是吃饭好呢', now: T0 + 15 * 60_000
		});
		assert.equal(crossSess.credited, false);
		assert.equal(crossSess.reason, 'session_changed');

		// 显式边界拒绝立即负结算
		recordTurnDecision(db, { turnId: 't_a2', sessionId: 's_a2', ownerId: 'user:qq_20001', scope: 'private', decision: decA, now: T0 + 20 * 60_000 });
		const boundRes = applyTurnOutcomeCredit(db, {
			ownerId: 'user:qq_20001', scope: 'private', sessionId: 's_a2', boundaryDeclined: true, userText: '面试的事先别问了', now: T0 + 21 * 60_000
		});
		assert.equal(boundRes.credited, true);
		assert.ok(boundRes.reward < 0);

		// B 的权重不受 A 的反馈影响
		const decBAfter = evaluateCompanionEvc(db, { ownerId: 'user:qq_20002', scope: 'private', scene: 'casual_chat', userText: 'hi', now: T0 + 22 * 60_000 });
		assert.equal(decBAfter.evcScore, decB.evcScore);
	} finally {
		db.close();
	}
});

test('v28.4: evidence-backread attributes each speaker accurately and never fakes quotes for manual memories', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db, T0);
		recordEvent(db, { sessionId: 's1', channelId: 'dsh', ownerId: 'user:master', role: 'assistant', content: '你不是说你准备辞职吗？', now: T0 - 20_000 });
		const evUsrId = recordEvent(db, { sessionId: 's1', channelId: 'dsh', ownerId: 'user:master', role: 'user', content: '我说的是想休两天假。', now: T0 - 10_000 });
		recordEvent(db, { sessionId: 's1', channelId: 'dsh', ownerId: 'user:master', role: 'assistant', content: '那我理解错了。', now: T0 - 5_000 });

		const mLinked = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'fact',
			content: '用户想休两天假', keywords: '休假', sourceEventId: evUsrId, now: T0 - 9_000
		});
		const linkedRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mLinked.id);
		const br = resolveEvidenceBackread(db, {
			ownerId: 'user:master', scope: 'private', userText: '我什么时候说过准备辞职', memories: [linkedRow], now: T0
		});
		assert.equal(br.triggered, true);
		assert.ok(br.hint.includes('我说:你不是说你准备辞职吗'));
		assert.ok(br.hint.includes('对方说:我说的是想休两天假'));
		assert.ok(br.hint.includes('我说:那我理解错了'));
		assert.ok(!br.hint.includes('【对方原话】我说:'));

		// 无 event_ledger 来源的手动记忆不得标记为【对方原话】
		const mManual = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'fact',
			content: '阿禾准备过年后换城市', keywords: '阿禾 换城市', sourceEventId: '', now: T0
		});
		const manualRow = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(mManual.id);
		const brManual = resolveEvidenceBackread(db, {
			ownerId: 'user:master', scope: 'private', userText: '谁说的阿禾换城市', memories: [manualRow], now: T0
		});
		assert.equal(brManual.triggered, true);
		assert.match(brManual.hint, /【记录摘要\(无原话\)】/);
		assert.ok(!brManual.hint.includes('【对方原话】'));
	} finally {
		db.close();
	}
});

test('v28.5: /backup -> fresh DB /restore preserves sourceEvents, favorites, self_identity, overwrite and >300KB payloads', async () => {
	const dbA = openDatabase({ filePath: ':memory:' });
	const dbB = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(dbA, T0);
		dbA.prepare(`
			INSERT INTO self_identity (self_id, persona_id, persona_revision, born_at, continuity_key, knowledge_bounds_json, presence_mode, updated_at)
			VALUES ('self:default', 'whale_girl', 3, ?, 'cont_key_2026', '{}', 'candid', ?)
		`).run(T0 - 100 * DAY, T0);
		const evJac = recordEvent(dbA, { sessionId: 's1', channelId: 'dsh', ownerId: 'user:master', role: 'user', content: '我最喜欢的花是蓝花楹', now: T0 });
		const m = addMemory(dbA, {
			ownerId: 'user:master', scope: 'private', kind: 'preference',
			content: '我最喜欢的花是蓝花楹', keywords: '花 蓝花楹', sourceEventId: evJac, importance: 0.72, now: T0
		});
		dbA.prepare('INSERT INTO memory_favorites (memory_id, saved_at) VALUES (?, ?)').run(m.id, T0);
		// 注入足量数据使快照 > 300KB，验证 /restore 放宽至 16MB
		for (let i = 0; i < 650; i++) {
			addMemory(dbA, {
				ownerId: 'user:master', scope: 'private', kind: 'fact',
				content: `填充记录_${i}_${'长文本'.repeat(40)}`, keywords: `填充${i}`, bypassGate: true, now: T0 - i * 1000
			});
		}

		const handlerA = createRoutesHandler({ db: dbA, getConfig: () => DEFAULT_CONFIG });
		const exp = await invokeRoute(handlerA, 'GET', '/backup?ownerId=user:master');
		assert.equal(exp.status, 200);
		const snapBytes = Buffer.byteLength(JSON.stringify(exp.json.snapshot), 'utf8');
		assert.ok(snapBytes > 300_000, `expected >300KB snapshot, got ${snapBytes}`);

		const handlerB = createRoutesHandler({ db: dbB, getConfig: () => DEFAULT_CONFIG });
		const imp = await invokeRoute(handlerB, 'POST', '/restore', { snapshot: exp.json.snapshot, overwrite: true });
		assert.equal(imp.status, 200);
		assert.equal(imp.json.ok, true);
		assert.equal(imp.json.restored.favorites, 1);
		assert.equal(imp.json.restored.selfIdentity, 1);
		assert.ok(imp.json.restored.sourceEvents >= 1);

		const siB = dbB.prepare('SELECT continuity_key, born_at FROM self_identity LIMIT 1').get();
		assert.equal(siB.continuity_key, 'cont_key_2026');
		assert.equal(siB.born_at, T0 - 100 * DAY);

		const recalled = await hybridRecall(dbB, { ownerId: 'user:master', scope: 'private', query: '我最喜欢的花是什么', now: T0 + 1000 });
		assert.ok(recalled.items.some((x) => x.content.includes('蓝花楹')));

		const pipelineB = new DialoguePipeline({
			db: dbB, affect: new AffectEngine(dbB, { now: () => T0 + 1000 }),
			router: new ModelRouter(() => DEFAULT_CONFIG), getConfig: () => DEFAULT_CONFIG, now: () => T0 + 1000
		});
		const turn = await pipelineB.prepareTurn({ sessionId: 's_new', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '我最喜欢的花是什么', isUserTurn: true });
		assert.ok(turn.dynamicContext.includes('蓝花楹'));
	} finally {
		dbA.close();
		dbB.close();
	}
});

test('v28.6: debugHybridRecall hydrates cue hits past 600 cap, and cancelled turn never consumes dedupe quota', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db, T0);
		const target = addMemory(db, {
			ownerId: 'user:master', scope: 'private', kind: 'fact',
			content: '老朋友阿禾最喜欢木槿花茶', keywords: '木槿花茶 阿禾', importance: 0.55, now: T0 - 1_000_000
		});
		for (let i = 0; i < 605; i++) {
			addMemory(db, {
				ownerId: 'user:master', scope: 'private', kind: 'fact',
				content: `无关日常记录编号${i}`, keywords: `无关${i}`, importance: 0.55, bypassGate: true, now: T0 - i * 100
			});
		}

		const real = await hybridRecall(db, { ownerId: 'user:master', scope: 'private', query: '木槿花茶', now: T0 + 1000 });
		const diag = await debugHybridRecall(db, { ownerId: 'user:master', scope: 'private', query: '木槿花茶', now: T0 + 1000 });
		assert.ok(real.items.some((x) => x.id === target.id));
		assert.ok(diag.recalled.some((x) => x.id === target.id));

		// 取消生成不得消耗 sessionDedupeTurns 去重额度
		const cfg = structuredClone(DEFAULT_CONFIG);
		cfg.memory = { ...(cfg.memory || {}), sessionDedupeTurns: 6 };
		const pipeline = new DialoguePipeline({
			db, affect: new AffectEngine(db, { now: () => T0 + 2000 }),
			router: new ModelRouter(() => cfg), getConfig: () => cfg, now: () => T0 + 2000
		});
		const t1 = await pipeline.prepareTurn({ sessionId: 's_cancel', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '木槿花茶', isUserTurn: true });
		assert.ok(t1.l2Text.includes('木槿花茶'));
		pipeline.finishTurn({ turnId: t1.turnId, cancelled: true });

		const tRetry = await pipeline.prepareTurn({ sessionId: 's_cancel', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '木槿花茶', isUserTurn: true });
		assert.ok(tRetry.l2Text.includes('木槿花茶'));
		pipeline.finishTurn({ turnId: tRetry.turnId, replyText: '我记得阿禾爱喝木槿花茶。' });

		const tNext = await pipeline.prepareTurn({ sessionId: 's_cancel', channel: 'dsh', ownerId: 'user:master', scope: 'private', text: '木槿花茶', isUserTurn: true });
		assert.ok(!tNext.l2Text.includes('木槿花茶'));
	} finally {
		db.close();
	}
});

test('v28.7: co-play story relay preserves actual story lines in artifacts and active context hint', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db, T0);
		const space = new SharedSpaceStore(db, { now: () => T0 });

		const g1 = space.startCoplay({ ownerId: 'user:master', channelId: 'dsh:main', gameType: 'story_relay', now: T0 });
		for (const line of ['月亮沉到了海底', '鲸鱼要把月亮推回天上', '可是寄居蟹已经把月亮当成了家', '每个满月它都会收到涨租信']) {
			space.advanceCoplay({ id: g1.id, userText: line, now: T0 + 1000 });
		}
		const activeHint = space.renderContextHint({ ownerId: 'user:master', channelId: 'dsh:main', text: '继续', now: T0 + 2000 });
		assert.ok(activeHint.hint.includes('寄居蟹'));
		const end1 = space.endCoplay({ id: g1.id, now: T0 + 3000 });
		const art1 = db.prepare('SELECT detail FROM shared_artifacts WHERE id = ?').get(end1.artifact.id);
		assert.ok(art1.detail.includes('寄居蟹'));

		const g2 = space.startCoplay({ ownerId: 'user:master', channelId: 'dsh:main', gameType: 'story_relay', now: T0 + 4000 });
		for (const line of ['最后一辆公交只在下雨天出发', '司机是一把折叠伞', '忘带伞的人才能上车', '坐过站就要留下一场雨']) {
			space.advanceCoplay({ id: g2.id, userText: line, now: T0 + 5000 });
		}
		const end2 = space.endCoplay({ id: g2.id, now: T0 + 6000 });
		const art2 = db.prepare('SELECT detail FROM shared_artifacts WHERE id = ?').get(end2.artifact.id);
		assert.ok(art2.detail.includes('折叠伞'));
		assert.notEqual(art1.detail, art2.detail);
	} finally {
		db.close();
	}
});
