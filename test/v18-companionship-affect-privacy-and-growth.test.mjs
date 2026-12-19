import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson, getKv, setKv } from '../lib/memory/db.js';
import { addMemory, forgetMemory, recordEvent } from '../lib/memory/store.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import {
	AffectEngine,
	DIRECT_PRAISE_TO_BOT_RE,
	EXPLICIT_RECONCILE_RE,
	evolvePersonRelation
} from '../lib/affect/engine.js';
import { applyWeeklyGrowth } from '../lib/persona/inner-life.js';
import { PersonaIdentityStore, activePreferences, extractShortPreferenceTopic } from '../lib/persona/identity.js';
import { loadWeightedEventPool, recentInterest } from '../lib/life/pool.js';
import { beijingDateParts } from '../lib/life/circadian.js';
import { ChatDigester, DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';

function makeDb() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	return db;
}

function makePipeline(db, nowRef) {
	const router = new ModelRouter(() => structuredClone(DEFAULT_CONFIG), { now: () => nowRef.t });
	const affect = new AffectEngine(db, { now: () => nowRef.t });
	return new DialoguePipeline({
		db,
		router,
		affect,
		getConfig: () => structuredClone(DEFAULT_CONFIG),
		now: () => nowRef.t
	});
}

test('v18 A-1: group chat blocks Master inside-joke leaks and decouples coplay toggle', () => {
	const db = makeDb();
	const now = Date.UTC(2026, 11, 19, 12, 0, 0);
	const shared = new SharedSpaceStore(db, { now: () => now });
	shared.addInsideJoke({ ownerId: 'user:master', phrase: '午夜泡面', meaning: '咱俩熬夜吃宵夜的秘密暗号', now });
	const play = shared.startCoplay({ ownerId: 'user:master', channelId: 'dsh:main', gameType: 'turtle_soup', customTopic: '雨夜阁楼', now });

	const groupByScope = shared.renderContextHint({
		ownerId: 'user:master',
		channelId: 'dsh:main',
		scope: 'group',
		text: '今天聊到午夜泡面了',
		now
	});
	assert.equal(groupByScope.matchedJokeId, '');
	assert.doesNotMatch(groupByScope.hint, /午夜泡面|熬夜吃宵夜/);

	const groupByChan = shared.renderContextHint({
		ownerId: 'user:master',
		channelId: 'group:888999',
		text: '午夜泡面好香',
		now
	});
	assert.equal(groupByChan.matchedJokeId, '');
	assert.equal(groupByChan.activeCoplayId, '');
	assert.doesNotMatch(groupByChan.hint, /午夜泡面|雨夜阁楼/);

	const privateJokeOnly = shared.renderContextHint({
		ownerId: 'user:master',
		channelId: 'dsh:main',
		scope: 'private',
		text: '今晚又想吃午夜泡面了',
		includeCoplay: false,
		includeInsideJokes: true,
		now
	});
	assert.ok(privateJokeOnly.matchedJokeId);
	assert.equal(privateJokeOnly.activeCoplayId, '');
	assert.match(privateJokeOnly.hint, /午夜泡面/);
	assert.doesNotMatch(privateJokeOnly.hint, /雨夜阁楼/);

	const privateBoth = shared.renderContextHint({
		ownerId: 'user:master',
		channelId: 'dsh:main',
		scope: 'private',
		text: '今晚又想吃午夜泡面了',
		includeCoplay: true,
		includeInsideJokes: true,
		now
	});
	assert.equal(privateBoth.activeCoplayId, play.id);
	assert.ok(privateBoth.matchedJokeId);
	assert.match(privateBoth.hint, /午夜泡面/);
	assert.match(privateBoth.hint, /雨夜阁楼/);
	db.close();
});

test('v18 A-2: real-clock tension never rebounds after cooling and updates on real friction', () => {
	const db = makeDb();
	const nowRef = { t: Date.UTC(2026, 11, 19, 10, 0, 0) };
	const affect = new AffectEngine(db, { now: () => nowRef.t });

	// Seed tension at 0.15
	const s0 = affect.step({
		ownerId: 'user:master',
		text: '嗯',
		relationStage: 'close',
		affinity: 0.85,
		tension: 0.15
	});
	assert.equal(s0.state.tension, 0.15);

	// 4 hours later: neutral turn cools 0.15 -> 0.05 (even with stale ledger 0.15)
	nowRef.t += 4 * 3_600_000;
	const s1 = affect.step({
		ownerId: 'user:master',
		text: '今天天气还行',
		relationStage: 'close',
		affinity: 0.85,
		tension: 0.15
	});
	assert.equal(s1.state.tension, 0.05);

	// 10 seconds later: second neutral turn MUST NOT rebound back to stale ledger 0.15
	nowRef.t += 10_000;
	const s2 = affect.step({
		ownerId: 'user:master',
		text: '刚喝了杯水',
		relationStage: 'close',
		affinity: 0.85,
		tension: 0.15
	});
	assert.equal(s2.state.tension, 0.05);

	// Genuine new ledger bump (0.42 > prevLedger 0.15) is respected
	nowRef.t += 10_000;
	const s3 = affect.step({
		ownerId: 'user:master',
		text: '晚点聊',
		relationStage: 'close',
		affinity: 0.85,
		tension: 0.42
	});
	assert.equal(s3.state.tension, 0.42);
	db.close();
});

test('v18 A-2: conflict episodes ignore third-party praise and resolve on explicit reconcile or direct praise', () => {
	assert.equal(EXPLICIT_RECONCILE_RE.test('说开了，我不介意了'), true);
	assert.equal(DIRECT_PRAISE_TO_BOT_RE.test('刚才那条天气预报好准'), false);
	assert.equal(DIRECT_PRAISE_TO_BOT_RE.test('谢谢你刚才陪我聊'), true);

	const db = makeDb();
	const nowRef = { t: Date.UTC(2026, 11, 19, 10, 0, 0) };
	const affect = new AffectEngine(db, { now: () => nowRef.t });
	const ep1 = affect.openEpisode({ ownerId: 'user:master', feltLabel: 'annoyed_light', shownLabel: 'defensive_mild', now: nowRef.t });
	const ep2 = affect.openEpisode({ ownerId: 'user:master', feltLabel: 'pouty', shownLabel: 'pouty', now: nowRef.t });
	const ep3 = affect.openEpisode({ ownerId: 'user:master', feltLabel: 'alert', shownLabel: 'alert', now: nowRef.t });

	// Third-party praise must NOT resolve any conflict episode
	nowRef.t += 60_000;
	affect.step({ ownerId: 'user:master', text: '刚才那条天气预报好准', relationStage: 'close', tension: 0.15 });
	const afterWeather = db.prepare('SELECT id, status FROM emotion_episodes').all();
	assert.equal(afterWeather.every((r) => r.status === 'open'), true);

	// dryRun must NOT resolve conflict episodes or open new episodes or persist state
	const beforeSave = getKv(db, 'affect.person.user:master', null);
	const beforeOpenCount = affect.listOpenEpisodes('user:master', 10).length;
	affect.step({ ownerId: 'user:master', text: '说开了，我不介意了', relationStage: 'close', tension: 0.15, dryRun: true });
	assert.equal(affect.listOpenEpisodes('user:master', 10).length, beforeOpenCount);
	assert.equal(db.prepare('SELECT status FROM emotion_episodes WHERE id = ?').get(ep1).status, 'open');
	assert.equal(db.prepare('SELECT status FROM emotion_episodes WHERE id = ?').get(ep2).status, 'open');
	assert.equal(db.prepare('SELECT status FROM emotion_episodes WHERE id = ?').get(ep3).status, 'open');
	assert.deepEqual(getKv(db, 'affect.person.user:master', null), beforeSave);

	// Real explicit reconciliation resolves open conflicts
	nowRef.t += 60_000;
	affect.step({ ownerId: 'user:master', text: '说开了，我不介意了', relationStage: 'close', tension: 0.15 });
	const resolvedStatuses = [ep1, ep2, ep3].map((id) => db.prepare('SELECT status FROM emotion_episodes WHERE id = ?').get(id).status);
	assert.deepEqual(resolvedStatuses, ['resolved', 'resolved', 'resolved']);

	// evolvePersonRelation idle cooling + explicit reconcile
	const peer = resolveOrCreateQqPerson(db, { qqUin: '31001', nickname: '阿明', now: nowRef.t });
	const peerOwner = `user:${peer.canonical_id}`;
	evolvePersonRelation(db, { ownerId: peerOwner, scope: 'private', text: '你真烦，滚', now: nowRef.t });
	const afterHostile = db.prepare('SELECT tension FROM relation_ledger WHERE owner_id = ?').get(peerOwner).tension;
	assert.ok(afterHostile >= 0.15);

	const afterCool = evolvePersonRelation(db, {
		ownerId: peerOwner,
		scope: 'private',
		text: '说开了，我不介意了',
		now: nowRef.t + 4 * 3_600_000
	});
	assert.ok(afterCool.tension <= Math.max(0, afterHostile - 0.17));
	db.close();
});

test('v18 A-2: weekly warmth directive never leaks to strangers or non-master peers', () => {
	const db = makeDb();
	const affect = new AffectEngine(db);
	setKv(db, 'inner_life.weekly_growth', { warmthOffset: 0.08, playfulnessOffset: 0.04 });

	const masterDir = affect.renderBehavioralConstraints(
		{ emotion: 'warm', shownEmotion: 'warm', valence: 0.3, energy: 0.7, moodPct: 72, affection: 0.85 },
		{ ownerId: 'user:master', relationStage: 'close' }
	);
	assert.match(masterDir, /更松弛熟稔/);

	const strangerDir = affect.renderBehavioralConstraints(
		{ emotion: 'calm', shownEmotion: 'calm', valence: 0.14, energy: 0.65, moodPct: 60, affection: 0.25 },
		{ ownerId: 'user:qq_999', relationStage: 'stranger' }
	);
	assert.doesNotMatch(strangerDir, /更松弛熟稔/);

	const peerWarmDir = affect.renderBehavioralConstraints(
		{ emotion: 'warm', shownEmotion: 'warm', valence: 0.25, energy: 0.65, moodPct: 66, affection: 0.8 },
		{ ownerId: 'user:qq_999', relationStage: 'close' }
	);
	assert.doesNotMatch(peerWarmDir, /更松弛熟稔/);
	db.close();
});

test('v18 A-3: applyWeeklyGrowth excludes sparring rows and keeps dsh rows without reply_chars', () => {
	const db = makeDb();
	const t0 = Date.UTC(2026, 11, 19, 12, 0, 0);
	for (let i = 0; i < 15; i += 1) {
		db.prepare(`
			INSERT INTO turn_traces (turn_id, session_id, channel, owner_id, scene, path_mode, mood_pct, slop_score, created_at)
			VALUES (?, 'sp', ?, 'user:master', ?, ?, 80, 0, ?)
		`).run(`sp_${i}`, i % 3 === 0 ? 'sparring' : 'qq_private', i % 3 === 1 ? 'sparring' : 'casual_chat', i % 3 === 2 ? 'sparring' : 'fast_single_pass', t0 + i * 1000);
	}
	const skipped = applyWeeklyGrowth(db, { ownerId: 'user:master', now: t0 + 50_000 });
	assert.equal(skipped.skipped, true);
	assert.equal(skipped.reason, 'insufficient_evidence');
	assert.equal(skipped.turns, 0);

	for (let i = 0; i < 10; i += 1) {
		db.prepare(`
			INSERT INTO turn_traces (turn_id, session_id, channel, owner_id, mood_pct, slop_score, created_at)
			VALUES (?, 'dsh1', 'dsh', 'user:master', 76, 0, ?)
		`).run(`dsh_${i}`, t0 + i * 1000);
	}
	const applied = applyWeeklyGrowth(db, { ownerId: 'user:master', now: t0 + 60_000 });
	assert.equal(applied.applied, true);
	assert.equal(applied.turns, 10);
	db.close();
});

test('v18 A-3: short reflected preference topic hits short query and reason shifts pool deterministically', () => {
	const db = makeDb();
	const t0 = Date.UTC(2026, 11, 19, 12, 0, 0);
	assert.equal(extractShortPreferenceTopic('我平时超喜欢拼图，因为拼完很有成就感'), '拼图');
	assert.equal(extractShortPreferenceTopic('我讨厌香菜，因为味道奇怪'), '香菜');

	const mem = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		groupId: '',
		kind: 'preference',
		speakerRole: 'assistant',
		content: '我平时超喜欢拼图，因为拼完很有成就感',
		importance: 0.85,
		bypassGate: true,
		now: t0 - 10_000
	});
	const identity = new PersonaIdentityStore(db, { now: () => t0 });
	const refl = identity.reflectFromMemories({ ownerId: 'user:master' });
	assert.equal(refl.reflected, 1);

	const pref = identity.listPreferences(5).find((p) => p.origin === 'memory_reflect');
	assert.equal(pref.topic, '拼图');
	assert.equal(pref.reason, '拼完很有成就感');

	// Verify activePreferences validates short topic + separated reason
	assert.equal(activePreferences(db, t0 + 1000).some((p) => p.id === pref.id), true);

	// recentInterest matches short query '说到拼图，你呢？'
	const dayKey = beijingDateParts(t0).dayKey;
	db.prepare(`
		INSERT INTO life_events (id, day_key, kind, title, detail, source, slot, witnessed, created_at)
		VALUES (?, ?, 'curiosity', '想起拼图', '拼完很有成就感', ?, ?, 1, ?)
	`).run('ev_pref_1', dayKey, `db:preference_ledger:${pref.id}`, `pref:${pref.topic}`, t0 + 500);
	const query = '说到拼图，你呢？';
	const hit = recentInterest(db, t0 + 2000, (topic) => (query.includes(topic) ? 1 : 0));
	assert.ok(hit);
	assert.equal(hit.topic, '拼图');

	// loadWeightedEventPool reflects reason into detail and score
	const poolA = loadWeightedEventPool({ db, dayKey, recentTopic: '拼图', now: t0 + 2000, limit: 12 });
	const puzzleA = poolA.find((c) => c.slot === 'puzzle');
	assert.ok(puzzleA);
	assert.match(puzzleA.detail, /拼完很有成就感/);
	assert.equal(puzzleA.limit, '进度只到挑边块');
	assert.ok(puzzleA.reasonBias > 0 && puzzleA.reasonBias <= 0.04);

	// Change reason -> score and detail change deterministically
	identity.upsertPreference({ topic: '拼图', polarity: 'like', strength: 0.85, reason: '只是打发时间', origin: 'manual' });
	const poolB = loadWeightedEventPool({ db, dayKey, recentTopic: '拼图', now: t0 + 2000, limit: 12 });
	const puzzleB = poolB.find((c) => c.slot === 'puzzle');
	assert.ok(puzzleB);
	assert.match(puzzleB.detail, /只是打发时间/);
	assert.notEqual(puzzleB.score, puzzleA.score);

	// Legacy 20-char prefix row still validates against active source atom and vanishes after forget
	const legacyContent = '我特别喜欢深夜听着窗外小雨慢慢看旧电影，觉得很安心';
	const legacyMem = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		groupId: '',
		kind: 'preference',
		speakerRole: 'assistant',
		content: legacyContent,
		importance: 0.82,
		bypassGate: true,
		now: t0 - 5000
	});
	identity.upsertPreference({
		topic: [...legacyContent].slice(0, 20).join(''),
		polarity: 'like',
		strength: 0.82,
		reason: [...legacyContent].slice(0, 64).join(''),
		origin: 'memory_reflect'
	});
	assert.equal(activePreferences(db, t0 + 3000).some((p) => p.topic === [...legacyContent].slice(0, 20).join('')), true);
	forgetMemory(db, mem.id, t0 + 4000);
	forgetMemory(db, legacyMem.id, t0 + 4000);
	// Restore origin for first row to prove deletion drops reflected preference
	db.prepare("UPDATE preference_ledger SET origin = 'memory_reflect' WHERE topic = '拼图'").run();
	assert.equal(activePreferences(db, t0 + 5000).length, 0);
	db.close();
});

test('v18 A-4: sparring and cancelled turns skip receipts, reinforcement, and turn_traces', async () => {
	const db = makeDb();
	const nowRef = { t: Date.UTC(2026, 11, 19, 12, 0, 0) };
	const pipeline = makePipeline(db, nowRef);
	const m = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '家里养了一只叫布丁的橘猫',
		importance: 0.8,
		bypassGate: true,
		now: nowRef.t - 5000
	});

	const spTurn = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'qq_private',
		isUserTurn: false,
		text: '布丁今天干嘛呢'
	});
	assert.equal(spTurn.receipt.skipped, true);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_memory_receipts WHERE turn_id = ?').get(spTurn.turnId).n, 0);

	pipeline.finishTurn({ turnId: spTurn.turnId, recalledIds: [m.id], replyText: '布丁还在阳台晒太阳呢' });
	assert.equal(db.prepare('SELECT access_count FROM memory_atoms WHERE id = ?').get(m.id).access_count, 0);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_traces WHERE turn_id = ?').get(spTurn.turnId).n, 0);

	const realTurn = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		isUserTurn: true,
		text: '布丁今天怎么样'
	});
	pipeline.finishTurn({ turnId: realTurn.turnId, recalledIds: [m.id], replyText: '布丁刚刚还在舔爪子', cancelled: true });
	assert.equal(db.prepare('SELECT access_count FROM memory_atoms WHERE id = ?').get(m.id).access_count, 0);
	assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_traces WHERE turn_id = ?').get(realTurn.turnId).n, 0);
	db.close();
});

test('v18 A-4: SleepTimeConsolidator decay preserves updated_at and enforces 24h cadence', () => {
	const db = makeDb();
	const oldTs = Date.UTC(2026, 9, 1, 12, 0, 0);
	const nowRef = { t: Date.UTC(2026, 11, 19, 12, 0, 0) };
	const f = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'fact',
		content: '上次顺路去过城西那家书店',
		importance: 0.5,
		bypassGate: true,
		now: oldTs
	});
	const g = addMemory(db, {
		ownerId: 'user:master',
		scope: 'group',
		groupId: '12345',
		kind: 'event',
		content: '群里今天讨论了新款键盘',
		importance: 0.4,
		bypassGate: true,
		now: oldTs
	});
	db.prepare('UPDATE memory_atoms SET updated_at = ?, last_used_at = 0, confidence = 0.8 WHERE id IN (?, ?)').run(oldTs, f.id, g.id);

	const cons = new SleepTimeConsolidator(db, { now: () => nowRef.t });
	const r1 = cons.consolidate({ ownerId: 'user:master', includeGroups: true });
	assert.equal(r1.decayedCount, 1);
	assert.equal(r1.groupDecayedCount, 1);

	const fRow = db.prepare('SELECT confidence, updated_at FROM memory_atoms WHERE id = ?').get(f.id);
	const gRow = db.prepare('SELECT confidence, updated_at FROM memory_atoms WHERE id = ?').get(g.id);
	assert.equal(fRow.updated_at, oldTs);
	assert.equal(gRow.updated_at, oldTs);
	assert.ok(fRow.confidence < 0.8);
	assert.ok(gRow.confidence < 0.8);

	// Second call within 24h skips decay
	nowRef.t += 2 * 3_600_000;
	const r2 = cons.consolidate({ ownerId: 'user:master', includeGroups: true });
	assert.equal(r2.decayedCount, 0);
	assert.equal(r2.groupDecayedCount, 0);
	db.close();
});

test('v18 A-4: ChatDigester attributes assistant facts to assistantEventId and speaker_role=assistant', async () => {
	const db = makeDb();
	const now = Date.UTC(2026, 11, 19, 12, 0, 0);
	const userEv = recordEvent(db, { sessionId: 's1', channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '你平时爱喝啥', now });
	const assistantEv = recordEvent(db, { sessionId: 's1', channelId: 'dsh:main', ownerId: 'user:master', role: 'assistant', content: '我其实超爱冰美式', now: now + 100 });
	const router = new ModelRouter(() => structuredClone(DEFAULT_CONFIG), { now: () => now });
	const digester = new ChatDigester({
		db,
		router,
		now: () => now + 200,
		completeFn: async () => ({
			text: JSON.stringify({
				corrections: [],
				openLoops: [],
				facts: [
					{ kind: 'fact', content: '用户今天问了饮品偏好', importance: 0.6, speakerRole: 'user' },
					{ kind: 'preference', content: '我其实超爱冰美式', importance: 0.82, explicit: true, confidence: 0.9, speakerRole: 'assistant' }
				]
			})
		})
	});

	const res = await digester.digestTurn({
		ownerId: 'user:master',
		scope: 'private',
		userText: '你平时爱喝啥',
		replyText: '我其实超爱冰美式',
		sourceEventId: userEv,
		assistantEventId: assistantEv
	});
	assert.equal(res.stored, 2);

	const rows = db.prepare('SELECT content, speaker_role, source_event_id FROM memory_atoms').all();
	const userFact = rows.find((r) => r.content.includes('用户今天问了'));
	const assistantFact = rows.find((r) => r.content.includes('冰美式'));
	assert.equal(userFact.speaker_role, 'user');
	assert.equal(userFact.source_event_id, userEv);
	assert.equal(assistantFact.speaker_role, 'assistant');
	assert.equal(assistantFact.source_event_id, assistantEv);
	db.close();
});
