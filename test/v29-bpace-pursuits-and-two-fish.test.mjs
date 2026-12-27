import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { runLifeTick } from '../lib/life/tick.js';
import {
	ensurePursuitForInterest,
	listPursuits,
	getPursuitWithSteps,
	applyUserInfluenceFork,
	upsertLatentTrait,
	surfaceLatentHint,
	acknowledgeTraitNoticed,
	evaluateInfluenceAdoption,
	buildRoomSnapshot,
	listGrowthMilestones
} from '../lib/life/pursuits.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';

function makeDb(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, Date.UTC(2026, 11, 1, 2, 0), { masterName: '阿晴', relationStartMode: 'stranger' });
	return db;
}

function simulateDays(db, startMs, days = 14) {
	let state = null;
	const events = [];
	const totalTicks = days * 4;
	for (let i = 0; i < totalTicks; i += 1) {
		const now = startMs + i * 6 * 3600_000;
		const res = runLifeTick({
			db,
			now,
			dtMinutes: 15,
			seed: 42,
			stateOverride: null,
			moodPct: 68
		});
		state = res.state;
		if (res.recordedEvent) events.push(res.recordedEvent);
	}
	return { state, events };
}

test('v29.1: 14-day puzzle pursuit progresses through real stages instead of looping straight edges', (t) => {
	const db = makeDb(t);
	const identity = new PersonaIdentityStore(db, { now: () => Date.UTC(2026, 11, 1, 0, 0) });
	identity.upsertPreference({ topic: '拼图', polarity: 'like', strength: 0.9, reason: '安静解压' });

	const { events } = simulateDays(db, Date.UTC(2026, 11, 1, 2, 0), 14);
	const arcs = listPursuits(db, { ownerId: 'user:master', includeFinished: true });
	assert.ok(arcs.length >= 1, 'should spawn a pursuit arc for puzzle');
	const puzzleArc = arcs.find((a) => a.topic === '拼图');
	assert.ok(puzzleArc, 'puzzle pursuit arc exists');
	const full = getPursuitWithSteps(db, puzzleArc.id);
	assert.ok(full.steps.length >= 3, `expected >= 3 progressed steps, got ${full.steps.length}`);
	const uniqueSummaries = new Set(full.steps.map((s) => s.summary));
	assert.equal(uniqueSummaries.size, full.steps.length, 'each pursuit step should be distinct');
	const straightEdgeSpam = events.filter((e) => e.title.includes('把拼图里带直边的几片挑了出来'));
	assert.ok(straightEdgeSpam.length <= 1, `legacy straight-edge loop must not repeat (got ${straightEdgeSpam.length})`);
});

test('v29.2: photography vs birdwatching diverge even after masking hobby names', (t) => {
	const dbPhoto = makeDb(t);
	const dbBird = makeDb(t);
	const t0 = Date.UTC(2026, 11, 1, 2, 0);
	new PersonaIdentityStore(dbPhoto, { now: () => t0 }).upsertPreference({ topic: '摄影', polarity: 'like', strength: 0.9 });
	new PersonaIdentityStore(dbBird, { now: () => t0 }).upsertPreference({ topic: '观鸟', polarity: 'like', strength: 0.9 });

	simulateDays(dbPhoto, t0, 14);
	simulateDays(dbBird, t0, 14);

	const pArc = listPursuits(dbPhoto).find((a) => a.topic === '摄影');
	const bArc = listPursuits(dbBird).find((a) => a.topic === '观鸟');
	assert.ok(pArc && bArc);
	const pText = getPursuitWithSteps(dbPhoto, pArc.id).steps.map((s) => s.summary).join('|').replaceAll('摄影', 'HOBBY');
	const bText = getPursuitWithSteps(dbBird, bArc.id).steps.map((s) => s.summary).join('|').replaceAll('观鸟', 'HOBBY');
	assert.notEqual(pText, bText, 'distinct hobbies must produce distinct lived narratives');
});

test('v29.3: Two-Fish 30-day divergence experiment (双鱼实验) + user fork + zero-LLM room snapshot', (t) => {
	const fishA = makeDb(t);
	const fishB = makeDb(t);
	const t0 = Date.UTC(2026, 11, 1, 2, 0);

	// 两条初始完全一样的小鱼，分别和不同偏好的用户共同生活
	const spaceA = new SharedSpaceStore(fishA, { now: () => t0 });
	const spaceB = new SharedSpaceStore(fishB, { now: () => t0 });

	ensurePursuitForInterest(fishA, { topic: '晚霞摄影', reason: '想记录光影', now: t0 });
	applyUserInfluenceFork(fishA, {
		topicHint: '晚霞摄影',
		userText: '我觉得那张有点糊的雨后街道更有生活感',
		giftTitle: '雨后晚霞照片',
		giftKind: 'photo',
		now: t0 + 86_400_000
	});
	const playA = spaceA.startCoplay({ gameType: 'story_relay', customTopic: '月亮的房客', now: t0 + 2 * 86_400_000 });
	spaceA.advanceCoplay({ id: playA.id, userText: '寄居蟹把月亮当成家，每个满月收到涨租信', now: t0 + 2 * 86_400_000 + 1000 });
	spaceA.endCoplay({ id: playA.id, now: t0 + 2 * 86_400_000 + 2000 });

	ensurePursuitForInterest(fishB, { topic: '蜂蜜柠檬气泡水', reason: '想调顺口饮品', now: t0 });
	applyUserInfluenceFork(fishB, {
		topicHint: '蜂蜜柠檬气泡水',
		userText: '加一点蜂蜜会没那么酸',
		giftTitle: '手工蜂蜜配方卡',
		giftKind: 'recipe_card',
		now: t0 + 86_400_000
	});

	simulateDays(fishA, t0 + 3 * 86_400_000, 12);
	simulateDays(fishB, t0 + 3 * 86_400_000, 12);

	const snapA = buildRoomSnapshot(fishA, { now: t0 + 16 * 86_400_000 });
	const snapB = buildRoomSnapshot(fishB, { now: t0 + 16 * 86_400_000 });

	assert.ok(snapA.deskObjects.some((o) => o.title.includes('雨后晚霞照片')));
	assert.ok(snapB.deskObjects.some((o) => o.title.includes('手工蜂蜜配方卡')));
	assert.ok(!snapA.deskObjects.some((o) => o.title.includes('蜂蜜')));
	assert.ok(!snapB.deskObjects.some((o) => o.title.includes('晚霞')));
	assert.ok(listGrowthMilestones(fishA).some((m) => m.kind === 'shared_story'));
	assert.ok(Array.isArray(snapA.actions) && snapA.actions.includes('陪她一会儿'));

	// 共同作品自然重访（满月寄居蟹）
	const revisit = spaceA.findRevisitArtifact({ text: '今晚又是满月了，寄居蟹该交租了吧' });
	assert.ok(revisit && revisit.detail.includes('寄居蟹'));
	assert.equal(spaceB.findRevisitArtifact({ text: '今晚又是满月了，寄居蟹该交租了吧' }), null);
});

test('v29.4: bidirectional latent trait discovery & anti-assimilation core anchor resistance', (t) => {
	const db = makeDb(t);
	const t0 = Date.UTC(2026, 11, 1, 2, 0);

	upsertLatentTrait(db, {
		topic: '怕辣',
		traitText: '天生不太能吃辣，吃重辣会冒汗嫌弃',
		clueText: '每次提到火锅红汤就会悄悄皱眉',
		coreAnchor: true,
		now: t0
	});
	const hinted = surfaceLatentHint(db, { now: t0 + 1000 });
	assert.equal(hinted.trait.visibility, 'hinted');
	const promoted = acknowledgeTraitNoticed(db, { userText: '我发现你好像挺怕辣的？', now: t0 + 2000 });
	assert.equal(promoted.length, 1);
	assert.equal(promoted[0].visibility, 'noticed_by_user');
	assert.ok(listGrowthMilestones(db).some((m) => m.kind === 'trait_discovered'));

	// 理解层允许听懂，但核心内化层绝不覆盖底色锚点
	const comp = evaluateInfluenceAdoption(db, { topic: '变态辣', proposedDirection: '爱上变态辣', layer: 'comprehension' });
	assert.equal(comp.adopted, true);
	assert.equal(comp.mode, 'comprehend_only');

	const core = evaluateInfluenceAdoption(db, { topic: '怕辣', proposedDirection: '改成天天爱上吃重辣', layer: 'core_adoption', repeatedDays: 30 });
	assert.equal(core.adopted, false);
	assert.equal(core.preservedAnchor, true);
	assert.equal(core.mode, 'nuanced_compromise');
});
