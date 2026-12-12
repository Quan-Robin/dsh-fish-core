import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, ensureMasterPerson, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { SidecarSupervisor } from '../lib/runtime/supervisor.js';
import { syncGroupBlocklistFile } from '../lib/channels/anti-ban.js';
import { OneBotForwardWsChannel } from '../lib/channels/onebot-forward-ws.js';
import { AffectEngine, computeAffectParams, evolvePersonRelation, selectRegulationStrategy } from '../lib/affect/engine.js';
import { appraiseEvent } from '../lib/affect/appraisal.js';
import { BodyEngine } from '../lib/persona/body.js';
import { applyWeeklyGrowth } from '../lib/persona/inner-life.js';
import { splitIntoBubbles } from '../lib/expression/splitter.js';
import { scoreSlop } from '../lib/expression/slop-gate.js';
import { injectControlledTypo } from '../lib/expression/typo.js';
import { ProactiveScheduler, computeAttentionScore } from '../lib/proactive/scheduler.js';
import { StickerPackStore } from '../lib/media/stickers.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { FishShield } from '../lib/channels/fish-shield.js';
import { listSlangBatches } from '../lib/dialogue/batch-learner.js';
import { enqueueShareDraft } from '../lib/life/draftbox.js';
import { recordPrivateEvent } from '../lib/life/private.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';

const NOW = new Date('2026-12-12T15:00:00+08:00').getTime();

test('v9.1: embedded SnowLuma is gone while pure native connection engine & patch checks work cleanly', () => {
	assert.equal(existsSync('lib/channels/embedded-snowluma.js'), false);
	assert.equal(existsSync('lib/channels/snowluma.js'), false);
	assert.equal(existsSync('lib/channels/snowluma-token.js'), false);
	assert.equal(existsSync('scripts/build-embedded-snowluma.mjs'), false);

	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-v9-'));
	try {
		const blkFile = join(tmpDir, 'qq-group-blocklist.json');
		syncGroupBlocklistFile(blkFile, ['123456', '654321']);
		const parsed = JSON.parse(readFileSync(blkFile, 'utf8'));
		assert.deepEqual(parsed.blockedGroups, ['123456', '654321']);

		const sup = new SidecarSupervisor({ getConfig: () => ({ qq: {}, sidecars: {} }), blocklistFilePath: blkFile });
		const st = sup.status();
		assert.equal(st.patches.standalone, true);
		assert.equal(st.patches.count, 8);

		const ch = new OneBotForwardWsChannel({ getConfig: () => ({ enabled: false }), url: 'ws://127.0.0.1:1', accessToken: 'tok' });
		assert.equal(ch.status().connected, false);
		assert.equal(ch.status().friendCount, 0);
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('v9.2: 5-layer AffectEngine (OCC, PAD dominance, episodes, regulation), attachment modifiers, activeDates gate & weekly growth consumption', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);
	const affect = new AffectEngine(db, { now: () => NOW });

	const occ = appraiseEvent({
		text: '今天终于加班搞定了大单，超级爽！不过你昨天好像也有点敷衍我',
		relationStage: 'friend',
		openLoops: [{ title: '周六一起去喝奶茶' }],
		tension: 0.2
	});
	assert.equal(typeof occ.deltas.valence, 'number');
	assert.equal(typeof occ.deltas.dominance, 'number');

	const epId = affect.openEpisode({ ownerId: 'user:master', appraisal: occ, regulationStrategy: 'reappraisal', feltLabel: 'anxious', shownLabel: 'calm', intensity: 0.78, now: NOW });
	assert.equal(affect.listOpenEpisodes('user:master').length, 1);
	assert.equal(affect.broachEpisode(epId, NOW + 1000), true);
	assert.equal(affect.resolveEpisode(epId, NOW + 2000), true);
	assert.equal(affect.listOpenEpisodes('user:master').length, 0);

	const reg = selectRegulationStrategy({ appraisal: occ, relationStage: 'friend', isGroup: false, attachmentStyle: 'secure' });
	assert.ok(['suppression', 'reappraisal', 'rumination', 'discharge'].includes(reg));

	// Attachment style modifiers & all 6 computeAffectParams outputs
	const pCling = computeAffectParams({ valence: 0.3, arousal: 0.5, dominance: 0.55, energy: 0.8, moodPct: 75 }, { attachmentStyle: 'warm_cling' });
	const pIndep = computeAffectParams({ valence: 0.3, arousal: 0.5, dominance: 0.55, energy: 0.8, moodPct: 75 }, { attachmentStyle: 'independent' });
	assert.ok(pCling.initiativeBias > pIndep.initiativeBias);
	for (const k of ['lenScale', 'bubbleScale', 'emojiP', 'initiativeBias', 'patienceTurns', 'punctDensity']) {
		assert.equal(typeof pCling[k], 'number');
	}

	// activeDates gate: 1 day must not promote past buddy
	const testPerson = resolveOrCreateQqPerson(db, { qqUin: '778899', nickname: '阿明', now: NOW });
	const gateOwnerId = `user:${testPerson.canonical_id}`;
	let rel = evolvePersonRelation(db, {
		ownerId: gateOwnerId,
		text: '谢谢你陪我聊，真贴心真厉害',
		now: NOW
	});
	assert.equal(rel.activeDaysCount, 1);
	assert.ok(['stranger', 'acquaintance', 'buddy'].includes(rel.relationStage));

	// Second day records 2nd active date
	rel = evolvePersonRelation(db, {
		ownerId: gateOwnerId,
		text: '今天也谢谢你呀好喜欢跟你聊',
		now: NOW + 24 * 3600_000
	});
	assert.ok(rel.activeDaysCount >= 2);

	// Weekly growth affects personality_base modifiers
	const wg = applyWeeklyGrowth(db, { ownerId: 'user:master', now: NOW });
	assert.ok(wg && typeof wg === 'object');
	const growthOff = affect._weeklyGrowthOffsets();
	assert.equal(typeof growthOff.warmthOffset, 'number');

	db.close();
});

test('v9.3: 6 affect params downstream wiring (bubbleScale, punctDensity, emojiP, initiativeBias) & persistent BodyEngine <=8% redline', () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db);

	const bubbles = splitIntoBubbles('第一句长一点测试切分，第二句也稍微长一点点，第三句再来一句收尾', {
		bubbleScale: 1.5,
		softenPunctuation: false
	});
	assert.ok(Array.isArray(bubbles) && bubbles.length >= 1);

	const slopLow = scoreSlop('行吧，那明天再看', { punctDensity: 0.3 });
	assert.equal(slopLow.pass, true);
	const typoLow = injectControlledTypo('好的明天去吃饭', { enabled: false, punctDensity: 0.4 });
	assert.equal(typoLow.mutated, false);

	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-v9-stk-'));
	try {
		const store = new StickerPackStore({
			bundledDir: join(process.cwd(), 'assets', 'stickers'),
			userDir: tmpDir,
			now: () => NOW
		});
		const noEmoji = store.pickAutoSticker({ db, channelId: 'c1', userText: '哈哈', replyText: '哈哈', emotion: 'happy', emojiP: 0, now: NOW + 999999, random: () => 0 });
		assert.equal(noEmoji, null);

		const scheduler = new ProactiveScheduler({
			db,
			getConfig: () => ({ proactive: { maxDailyGlobal: 4 } }),
			now: () => NOW
		});
		assert.ok(scheduler);
		assert.ok(computeAttentionScore({ hoursIdle: 4, initiativeBias: 1.6 }) > computeAttentionScore({ hoursIdle: 4, initiativeBias: 0.4 }));
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}

	const body = new BodyEngine(db, { now: () => NOW });
	body.step({ now: NOW + 120 * 60_000, sleepPressure: 0.72, isAsleep: false, hour: 16, season: 'winter' });
	const st = body.getState({ now: NOW });
	assert.ok(st.hunger > 0 && st.energy >= 0);

	body.triggerMildIllness({ stage: 'onset', durationMs: 6 * 3600_000, now: NOW });
	assert.equal(body.getState({ now: NOW }).illness_stage, 'onset');
	const suppressedCue = body.buildCue({ crisis: true, now: NOW });
	assert.equal(suppressedCue.mentioned, false);
	assert.equal(suppressedCue.hint, '');

	let mentions = 0;
	for (let i = 0; i < 100; i++) {
		if (body.buildCue({ hour: 16, now: NOW + i * 60_000 }).mentioned) mentions += 1;
	}
	assert.ok(mentions <= 8, `expected <=8 body cues out of 100, got ${mentions}`);
	db.close();
});

test('v9.4: DialoguePipeline wires private diary inquiry, held draft revival, open episodes, typoRate & GroupLearner sandwich distill', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, NOW);
	const affect = new AffectEngine(db, { now: () => NOW });
	const cfg = structuredClone(DEFAULT_CONFIG);
	const router = new ModelRouter(() => cfg, { now: () => NOW });
	const usage = new UsageTracker(db, { getConfig: () => cfg, now: () => NOW });
	const pipeline = new DialoguePipeline({
		db, affect, router, usage, getConfig: () => cfg, now: () => NOW
	});

	// Enqueue a held draft on matching topic & a private diary entry
	db.prepare(`
		INSERT INTO life_draftbox (id, day_key, source_event_id, topic, draft_text, repeat_rate, status, revived_count, owner_id, created_at, updated_at)
		VALUES ('drf_held', '2026-12-12', '', '乌龙茶', '今天泡了一壶热乌龙茶好香', 0.9, 'held', 0, 'user:master', ?, ?)
	`).run(NOW - 3600_000, NOW - 3600_000);
	const priv = recordPrivateEvent(db, {
		dayKey: '2026-12-12',
		content: '偷偷写进小本本的周末逛公园计划',
		fragmentHint: '周末小本本计划',
		moodTint: '美滋滋',
		now: NOW
	});
	affect.openEpisode({ ownerId: 'user:master', feltLabel: 'excited', shownLabel: 'cheerful', regulationStrategy: 'discharge', intensity: 0.7, now: NOW });

	let turn = await pipeline.prepareTurn({
		ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '快告诉我你私密日记写了啥，顺便聊聊乌龙茶'
	});
	assert.equal(typeof turn.affectParams.typoRate, 'number');
	assert.ok(turn.dynamicContext.includes('[私密日记追问回应提示]'));
	assert.ok(turn.dynamicContext.includes('[未完全散去的情绪余波]'));
	assert.equal(db.prepare("SELECT status FROM life_draftbox WHERE id = 'drf_held'").get().status, 'ready');

	// Two more inquiries reach 3rd-ask deflection
	await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '再告诉我私密日记写了啥' });
	turn = await pipeline.prepareTurn({ ownerId: 'user:master', scope: 'private', channel: 'dsh', text: '最后问一次私密日记写了啥' });
	assert.ok(turn.dynamicContext.includes('三次') || db.prepare('SELECT ask_count FROM private_events WHERE id = ?').get(priv.id).ask_count >= 3);

	// GroupLearner.distillScope invokes sandwich batch learner and records rollback stack
	const slangStore = new SlangStore(db, { now: () => NOW });
	const shield = new FishShield({ db, getConfig: () => cfg });
	const gl = new GroupLearner({ db, slangStore, fishShield: shield, getConfig: () => cfg, now: () => NOW });
	for (let i = 0; i < 8; i++) {
		gl.observe({
			groupId: '9911',
			userId: i % 2 === 0 ? '20001' : '20002',
			nickname: i % 2 === 0 ? '群友甲' : '群友乙',
			text: i === 3 || i === 4 ? '今天这把真是「赢麻了」笑死' : `正常水群消息第${i}句呀`,
			at: NOW + i * 10_000
		});
	}
	const dist = await gl.distillScope('group:9911', { clearAfter: true });
	assert.equal(dist.ok, true);
	assert.ok(dist.sandwichBatchId);
	assert.ok(listSlangBatches(db).length >= 1);
	const draft = enqueueShareDraft(db, { dayKey: '2026-12-12', topic: '新番', draftText: '刚刚随手翻了下新番预告还挺热闹', now: NOW });
	assert.ok(draft && draft.id);
	db.close();
});
