import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson, getKv, setKv } from '../lib/memory/db.js';
import { addMemory, addOpenLoop } from '../lib/memory/store.js';
import { WorkingMemoryStore } from '../lib/memory/runtime.js';
import { saveSessionCheckpoint, loadSessionCheckpoint } from '../lib/memory/chunker.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { buildCognitionFrame } from '../lib/cognition/frame.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { loadWeightedEventPool } from '../lib/life/pool.js';
import { beijingDateParts } from '../lib/life/circadian.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { CoWatchEngine } from '../lib/presence/co-watch.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { findAnniversaryCapsule, matchActiveRitual } from '../lib/persona/inner-life.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY = 86_400_000;

function makeDb() {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW);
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

test('v19 #1: WorkingMemoryStore and nightly promotion enforce validity window and exclude assistant atoms', () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const wm = new WorkingMemoryStore(db, { now: () => nowRef.t });

	const activeUser = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		speakerRole: 'user',
		content: '我平时喜欢喝温热的红茶',
		importance: 0.85,
		bypassGate: true,
		now: NOW - 10_000
	});
	const futureUser = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		speakerRole: 'user',
		content: '下个月开始准备晨跑打卡',
		importance: 0.85,
		validFrom: NOW + 7 * DAY,
		bypassGate: true,
		now: NOW - 10_000
	});
	const expiredUser = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		speakerRole: 'user',
		content: '上个月暂时不喝冰饮了',
		importance: 0.85,
		validTo: NOW - 1000,
		bypassGate: true,
		now: NOW - 10 * DAY
	});
	const assistantPref = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'preference',
		speakerRole: 'assistant',
		content: '我自己超爱听深夜雨声白噪音',
		importance: 0.88,
		bypassGate: true,
		now: NOW - 10_000
	});

	const promoted = wm.promote('user:master', [activeUser.id, futureUser.id, expiredUser.id, assistantPref.id], 4);
	assert.equal(promoted, 1);
	const snap = wm.snapshot('user:master');
	assert.match(snap.projectionText, /红茶/);
	assert.doesNotMatch(snap.projectionText, /晨跑|冰饮|雨声/);

	// Force-insert stale/assistant working memory rows and verify snapshot filters them
	db.prepare("INSERT OR REPLACE INTO working_memory (id, owner_id, target, content, importance, pinned, created_at, updated_at) VALUES (?, 'user:master', 'user', ?, 'critical', 0, ?, ?)")
		.run(`atom:${expiredUser.id}`, '上个月暂时不喝冰饮了', NOW - 10 * DAY, NOW - 10 * DAY);
	db.prepare("INSERT OR REPLACE INTO working_memory (id, owner_id, target, content, importance, pinned, created_at, updated_at) VALUES (?, 'user:master', 'user', ?, 'critical', 0, ?, ?)")
		.run(`atom:${assistantPref.id}`, '我自己超爱听深夜雨声白噪音', NOW - 5000, NOW - 5000);
	const filtered = wm.snapshot('user:master');
	assert.doesNotMatch(filtered.projectionText, /冰饮|雨声/);

	// Nightly consolidation also ignores assistant/expired/future atoms
	db.prepare('DELETE FROM working_memory').run();
	new SleepTimeConsolidator(db, { now: () => nowRef.t }).consolidate({ ownerId: 'user:master', includeGroups: false });
	const nightlySnap = wm.snapshot('user:master');
	assert.match(nightlySnap.projectionText, /红茶/);
	assert.doesNotMatch(nightlySnap.projectionText, /晨跑|冰饮|雨声/);
	db.close();
});

test('v19 #2: opt-out combined with stop-asking closes open_loops and opt-out leaving clears checkpoint without storing text', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const pipeline = makePipeline(db, nowRef);

	const loop = addOpenLoop(db, {
		ownerId: 'user:master',
		scope: 'private',
		groupId: '',
		topic: '面试',
		detail: '明天去参加面试',
		now: NOW - 3600_000
	});
	saveSessionCheckpoint(db, {
		channelId: 'dsh',
		sessionId: 's_prev',
		ownerId: 'user:master',
		lastTopic: '面试',
		unresolvedCue: '明天面试好紧张',
		lastTone: 'calm',
		lastUserText: '明天面试好紧张',
		now: NOW - 3600_000
	});

	await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		sessionId: 's_1',
		text: '面试以后别再问了，这句话不要记'
	});
	const loopAfter = db.prepare('SELECT status FROM open_loops WHERE id = ?').get(loop.id);
	assert.equal(loopAfter.status, 'resolved');

	nowRef.t += 60_000;
	const leaveTurn = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		sessionId: 's_1',
		text: '秘密包裹在蓝陶巷，这句话别记，我先走了'
	});
	pipeline.finishTurn({
		turnId: leaveTurn.turnId,
		replyText: '好，去忙吧',
		cancelled: true
	});
	const cp = db.prepare('SELECT unresolved_cue, last_user_text, last_topic FROM session_checkpoints WHERE channel_id = ?').get('dsh');
	assert.equal(cp.unresolved_cue, '');
	assert.equal(cp.last_user_text, '');
	assert.equal(cp.last_topic, '');
	db.close();
});

test('v19 #3: mixed leaving preserves focused shapeInstruction while pure leaving stays brief_ack', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const pipeline = makePipeline(db, nowRef);

	const helpLeave = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		text: '帮我算下七点四十往前推二十五分钟是几点，我先下线了'
	});
	assert.equal(helpLeave.sceneFrame.scene, 'practical_help');
	assert.notEqual(helpLeave.sceneFrame.shape, 'brief_ack');
	assert.match(helpLeave.sceneFrame.shapeInstruction, /爽快收住放行/);

	const pureLeave = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		text: '先不聊啦，我去陪朋友吃饭了'
	});
	assert.equal(pureLeave.sceneFrame.shape, 'brief_ack');
	assert.match(pureLeave.dynamicContext, /爽快放行/);
	db.close();
});

test('v19 #4: QQ private checkpoints are isolated per owner and out-of-order finish cannot overwrite newer release', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const pipeline = makePipeline(db, nowRef);
	const peer = resolveOrCreateQqPerson(db, { qqUin: '51001', nickname: '阿乐', now: NOW });
	const peerOwner = `user:${peer.canonical_id}`;

	const masterTurn = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'qq_private',
		sessionId: 'qq_s1',
		text: '明天一起聊山间邮第二段'
	});
	pipeline.finishTurn({ turnId: masterTurn.turnId, replyText: '好呀，等你回来聊' });

	nowRef.t += 60_000;
	const peerTurn = await pipeline.prepareTurn({
		ownerId: peerOwner,
		scope: 'private',
		channel: 'qq_private',
		sessionId: 'qq_p1',
		text: '我刚买了一袋橘子'
	});
	pipeline.finishTurn({ turnId: peerTurn.turnId, replyText: '橘子挺甜吧' });

	const masterCp = loadSessionCheckpoint(db, 'private:user:master', { currentSessionId: 'qq_s2', now: nowRef.t + 3_600_000 });
	assert.match(masterCp.resumeHint, /山间邮/);

	// Overlapping older turn finishing after newer leaving turn must not restore old cue
	const older = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		sessionId: 'desk_1',
		text: '等下我们继续修海报标题'
	});
	nowRef.t += 30_000;
	const newerLeave = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		sessionId: 'desk_1',
		text: '我先走了，拜拜'
	});
	pipeline.finishTurn({ turnId: newerLeave.turnId, replyText: '去吧' });
	nowRef.t += 5_000;
	pipeline.finishTurn({ turnId: older.turnId, replyText: '好呀' });

	const deskCp = db.prepare('SELECT unresolved_cue FROM session_checkpoints WHERE channel_id = ?').get('dsh');
	assert.equal(deskCp.unresolved_cue, '');
	db.close();
});

test('v19 #5: good news suppresses follow-up prompts when user wants listening, boundary, or leaving', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const pipeline = makePipeline(db, nowRef);

	for (const text of [
		'我面试通过了，但今天只想说说',
		'我面试通过了，细节先别问',
		'我面试通过了，我去上课了'
	]) {
		nowRef.t += 60_000;
		const turn = await pipeline.prepareTurn({
			ownerId: 'user:master',
			scope: 'private',
			channel: 'dsh',
			text
		});
		assert.doesNotMatch(turn.affect.directives, /顺嘴追问/, text);
		assert.doesNotMatch(turn.cognitionFrame, /顺嘴追问/, text);
	}

	const frameAllowed = buildCognitionFrame({ userGoodNews: true, suppressGoodNewsFollowup: false });
	const frameSuppressed = buildCognitionFrame({ userGoodNews: true, suppressGoodNewsFollowup: true });
	assert.match(frameAllowed, /顺嘴追问/);
	assert.match(frameSuppressed, /不追问细节/);
	db.close();
});

test('v19 #6: AffectEngine.peekStateAt decays solitude mood read-only and BiomimeticLifeEngine uses it', () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const affect = new AffectEngine(db, { now: () => nowRef.t });
	affect.step({ ownerId: 'user:master', text: '你真烦，滚开', relationStage: 'close', tension: 0.2 });
	const savedBefore = getKv(db, 'affect.person.user:master', null);

	const fourWeeksLater = NOW + 28 * DAY;
	const peeked = affect.peekStateAt('user:master', fourWeeksLater);
	assert.equal(peeked.readOnly, true);
	assert.ok(peeked.moodPct > savedBefore.moodPct);
	assert.equal(peeked.tension, 0);
	assert.deepEqual(getKv(db, 'affect.person.user:master', null), savedBefore);

	const life = new BiomimeticLifeEngine({ db, affectEngine: affect, now: () => fourWeeksLater });
	life.tick({ now: fourWeeksLater, dtMinutes: 15 });
	assert.deepEqual(getKv(db, 'affect.person.user:master', null), savedBefore);
	db.close();
});

test('v19 #7: Timeline.decide reframes on real AffectEngine protective/caring distress episodes', () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const affect = new AffectEngine(db, { now: () => nowRef.t });
	affect.openEpisode({
		ownerId: 'user:master',
		appraisal: { occEmotion: 'protective' },
		feltLabel: 'protective',
		shownLabel: 'protective',
		intensity: 0.495,
		now: NOW - 10 * 60_000
	});
	const scheduler = new ProactiveScheduler({
		db,
		now: () => nowRef.t,
		getConfig: () => ({ proactive: { enabled: true }, timeline: {} })
	});
	const alarm = scheduler.scheduleAlarm({
		ownerId: 'user:master',
		channelId: 'private:10001',
		title: '还书提醒',
		intent: '提醒还图书馆的书',
		windowStart: NOW - 60_000,
		windowEnd: NOW + 3600_000,
		angles: ['只说时间，别催', '顺手开个小玩笑']
	});
	assert.ok(alarm.id, JSON.stringify(alarm));
	const row = db.prepare('SELECT * FROM proactive_alarms WHERE id = ?').get(alarm.id);
	const decision = scheduler.timeline.decide(row, NOW);
	assert.equal(decision.action, 'reframe');
	assert.equal(decision.reason, 'distress');
	assert.match(decision.prompt, /只说时间，别催/);
	db.close();
});

test('v19 #8: CoWatchEngine expires stale sessions/beats and SharedSpaceStore.endCoplay skips empty artifacts', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const shared = new SharedSpaceStore(db, { now: () => nowRef.t });
	const coWatch = new CoWatchEngine({
		db,
		sharedSpace: shared,
		getConfig: () => ({ coWatch: { enabled: true, allowBilibiliFetch: false } }),
		now: () => nowRef.t
	});
	await coWatch.startVideoSession({ title: '深夜散步vlog', ownerId: 'user:master', now: NOW });
	coWatch.addReactionBeat({ note: '路灯真好看', ownerId: 'user:master', now: NOW });
	assert.match(coWatch.renderContextHint({ now: NOW + 30 * 60_000 }), /路灯真好看/);
	assert.doesNotMatch(coWatch.renderContextHint({ now: NOW + 3 * 3600_000 }), /对方刚吐槽/);
	assert.equal(coWatch.renderContextHint({ now: NOW + 7 * 3600_000 }), '');

	const emptyPlay = shared.startCoplay({ ownerId: 'user:master', channelId: 'dsh:main', gameType: 'story_relay', now: NOW });
	const endedEmpty = shared.endCoplay({ id: emptyPlay.id, saveArtifact: true, now: NOW + 1000 });
	assert.equal(endedEmpty.artifact, null);
	assert.equal(shared.listArtifacts({ ownerId: 'user:master' }).length, 0);

	const realPlay = shared.startCoplay({ ownerId: 'user:master', channelId: 'dsh:main', gameType: 'turtle_soup', customTopic: '海边灯塔', now: NOW + 2000 });
	const endedSummary = shared.endCoplay({ id: realPlay.id, summary: '猜出谜底啦', saveArtifact: true, now: NOW + 3000 });
	assert.ok(endedSummary.artifact?.id);
	db.close();
});

test('v19 #9: sparring turns do not trigger windDownStates for subsequent user QQ turns', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const pipeline = makePipeline(db, nowRef);

	await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'qq_private',
		isUserTurn: false,
		text: '嗯'
	});
	nowRef.t += 10_000;
	const realTurn = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'qq_private',
		isUserTurn: true,
		text: '好'
	});
	assert.equal(realTurn.windDownActive, false);
	db.close();
});

test('v19 #10: matchActiveRitual expires stale habits and anniversary capsule avoids declined loops & premature quota burn', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const hour = new Date(NOW).getHours();
	db.prepare(`
		INSERT INTO rituals (id, owner_id, pattern, day_of_week, hour_hint, count, last_seen_at, created_at)
		VALUES ('rit_old', 'user:master', '晨间闲聊', 1, ?, 10, ?, ?)
	`).run(hour, NOW - 45 * DAY, NOW - 90 * DAY);
	assert.equal(matchActiveRitual(db, { ownerId: 'user:master', now: NOW }), '');

	// Declined loop memory skipped, valid positive memory kept without committing quota on prepareTurn
	addOpenLoop(db, { ownerId: 'user:master', scope: 'private', groupId: '', topic: '蓝灯演唱会', detail: '', now: NOW - 10 * DAY });
	db.prepare("UPDATE open_loops SET status = 'resolved', updated_at = ?").run(NOW - 5 * DAY);
	addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'event',
		content: '上次聊过蓝灯演唱会很热闹',
		importance: 0.95,
		bypassGate: true,
		now: NOW - 30 * DAY
	});
	addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'event',
		content: '那天买到了一盆超可爱的多肉植物',
		importance: 0.72,
		bypassGate: true,
		now: NOW - 30 * DAY
	});
	const cap = findAnniversaryCapsule(db, { ownerId: 'user:master', now: NOW, commit: false });
	assert.match(cap, /多肉植物/);
	assert.equal(getKv(db, 'inner_life.last_anniversary_date', ''), '');

	const pipeline = makePipeline(db, nowRef);
	const t1 = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '今天心情不错呀' });
	assert.match(t1.dynamicContext, /多肉植物/);
	assert.equal(getKv(db, 'inner_life.last_anniversary_date', ''), '');

	pipeline.finishTurn({ turnId: t1.turnId, replyText: '对呀，多肉长得好不好' });
	assert.ok(getKv(db, 'inner_life.last_anniversary_date', ''));
	db.close();
});

test('v19 #11: hideFromBeforeTs resets on compactionAnchorHint so same-session atoms become recallable', async () => {
	const db = makeDb();
	const nowRef = { t: NOW };
	const pipeline = makePipeline(db, nowRef);

	await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'dsh', sessionId: 'long_s1', text: '开场聊聊今天' });
	nowRef.t += 60_000;
	const midAtom = addMemory(db, {
		ownerId: 'user:master',
		scope: 'private',
		kind: 'episode',
		content: '刚才约定好把海风明信片的收尾留给你写',
		keywords: '海风明信片',
		importance: 0.78,
		bypassGate: true,
		now: nowRef.t
	});
	nowRef.t += 60_000;

	const beforeCompact = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		sessionId: 'long_s1',
		text: '海风明信片接着来吧'
	});
	assert.equal(beforeCompact.recalled.items.some((m) => m.id === midAtom.id), false);

	const afterCompact = await pipeline.prepareTurn({
		ownerId: 'user:master',
		scope: 'private',
		channel: 'dsh',
		sessionId: 'long_s1',
		compactionAnchorHint: '[记忆衔接] 前情摘要',
		text: '海风明信片接着来吧'
	});
	assert.equal(afterCompact.recalled.items.some((m) => m.id === midAtom.id), true);
	db.close();
});

test('v19 #12: loadWeightedEventPool keeps rest when sleepPressure>=0.45 and avoids harsh hobby freshness penalty', () => {
	const db = makeDb();
	const dayKey = beijingDateParts(NOW).dayKey;
	for (const [topic, strength] of [['听歌', 0.9], ['梗图', 0.9], ['拼图', 0.9], ['追番', 0.9], ['冰饮', 0.9]]) {
		db.prepare(`
			INSERT INTO preference_ledger (id, topic, polarity, strength, reason, origin, updated_at)
			VALUES (?, ?, 'like', ?, '放松开心', 'manual', ?)
		`).run(`pref_${topic}`, topic, strength, NOW - 10 * DAY);
	}
	for (let d = 1; d <= 3; d += 1) {
		const pastTs = NOW - d * DAY;
		db.prepare(`
			INSERT INTO life_events (id, day_key, kind, title, slot, source, witnessed, created_at)
			VALUES (?, ?, 'routine', '戴上耳机随机播了首老歌', 'music', 'life_pool:routine:routine_music', 1, ?)
		`).run(`ev_music_${d}`, beijingDateParts(pastTs).dayKey, pastTs);
	}

	const pool8 = loadWeightedEventPool({
		db,
		dayKey,
		drives: { sleepPressure: 0.6 },
		moodPct: 62,
		now: NOW,
		limit: 8
	});
	assert.equal(pool8.some((c) => c.slot === 'rest'), true);
	const pool12 = loadWeightedEventPool({
		db,
		dayKey,
		drives: { sleepPressure: 0.6 },
		moodPct: 62,
		now: NOW,
		limit: 12
	});
	const music = pool12.find((c) => c.slot === 'music');
	assert.ok(music);
	assert.ok(music.fresh >= 0.90);
	db.close();
});
