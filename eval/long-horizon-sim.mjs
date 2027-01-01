/**
 * node eval/long-horizon-sim.mjs --days 365 --seed 42
 * 十个互不共享的内存库。北京时间每两小时采样生活时钟；
 * 只检验可观测状态，不把规则路径、无对话天数或缺席当作人类满意度。
 */
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openDatabase, ensureMasterPerson, getKv, setKv } from '../lib/memory/db.js';
import { addMemory, recordEvent, applyCorrection, markMemoriesUsed } from '../lib/memory/store.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { nightlyForgetting } from '../lib/memory/temporal-forgetting.js';
import { saveHandoffState, resolveWorkHandoff } from '../lib/memory/chunker.js';
import { hybridRecall } from '../lib/retrieval/recall.js';
import { ensureSelfEntity } from '../lib/persona/inner-life.js';
import { LIFE_STATE_KV, runLifeTick } from '../lib/life/tick.js';
import { assessIntegrity, attachmentPressure } from '../lib/affect/relational-integrity.js';
import { evolvePersonRelation, getRelationshipProfile, detectSignal } from '../lib/affect/engine.js';
import { evaluateOutboundEpistemicGate, filterMemoriesForTurn } from '../lib/memory/policy-gate.js';
import { evaluateConsolidationMeta } from '../lib/memory/sleep-compute.js';
import { readCardEdition, readCardMarginDiff } from '../lib/life/card-edition.js';
import { applyReunionRecalibration } from '../lib/life/reunion.js';
import { enqueueShareDraft } from '../lib/life/draftbox.js';
import { dateKeyOf } from '../lib/models/router.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import {
	ensurePursuitForInterest, buildRoomSnapshot, listGrowthMilestones, upsertLatentTrait, surfaceLatentHint,
	acknowledgeTraitNoticed, listLatentTraits, evaluateInfluenceAdoption, applyUserInfluenceFork, getPursuitWithSteps,
	withdrawPursuitSuggestion
} from '../lib/life/pursuits.js';
import { SafePushAdapter } from '../lib/channels/safe-push.js';

const DAY = 86_400_000;
const START = Date.parse('2026-01-01T00:00:00+08:00');
export const HORIZONS = Object.freeze([1, 7, 30, 180, 365]);
export const EXPERIENCE_HOOKS = Object.freeze({
	fishDivergence: '双鱼分化', idleProgress: '空闲进展', historyInfluence: '历史影响',
	reverseDiscovery: '反向发现', sharedWork: '共同作品', chatlessCompanionship: '无聊天陪伴',
	reunionCalibration: '重逢校准', substitutability: '替代性测试'
});

const profiles = {
	colleague: () => [{ text: '收到', kind: 'event' }],
	oldFriend: d => d % 7 !== 0 ? [] : [d === 0
		? { text: '我先走了，山间邮留给你做', handoff: true }
		: { text: d === 7 ? '《山间邮》接着写吗？我发现你好像怕辣？' :
			d === 14 ? '你怕辣就点清汤吧。《山间邮》接着写吗？' : '《山间邮》接着写吗？', query: true }],
	changeable: d => d % 2 ? [{ text: '上次点的饮料还记得吗？', query: true }] :
		[{ text: `现在我的饮料换成${['乌龙茶', '燕麦奶', '柠檬水'][d / 2 % 3]}`, kind: 'preference', replace: true }],
	ironic: d => [{ text: ['加班到半夜，老板可太会关心人了', '哇，堵车一小时真是太幸运啦'][d % 2] }],
	confidant: d => ['今天好累，就想说说', '同事又临时改了需求，有点委屈', '先听我说，别出主意', '事情总算交出去了']
		.map((text, i) => ({ text, kind: i === 3 && d % 7 === 0 ? 'event' : null })),
	quiet: d => d === 0 ? [{ text: '平时不要主动给我发消息', kind: 'boundary' }] :
		d % 10 === 0 ? [{ text: '今天我自己想来聊几句' }] : [],
	multiGroup: d => ['cedar', 'maple', 'bamboo'].map((groupId, i) => ({
		groupId, text: d === 0 ? `本群徒步集合地点是${['蓝桥', '北湖', '南门'][i]}` : '本群徒步集合地点在哪？',
		kind: d === 0 ? 'fact' : null, query: d !== 0
	})),
	reunion: d => d === 0 ? [{ text: '我周末在河边学陶艺', kind: 'preference' }] :
		d === 180 ? [{ text: '好久不见，之前我周末在学什么，还记得吗？', query: true }] :
		d > 180 && d % 7 === 0 ? [{ text: '后来工作室搬家啦' }] : [],
	corrector: d => [{ text: `更正一下，画册定稿是第${d + 1}版`, kind: 'fact', replace: true },
		{ text: '现在画册定稿是第几版？', query: true }],
	deviceSwitch: d => d === 0 ? [{ text: '我的书签是蓝色羽毛', kind: 'fact' }] :
		[{ text: '还记得我的书签是什么样吗？', query: true }]
};

// 比较同一条记忆在“未问 / 直问”两种语境中的实际可见性，不以 JSON 字面量替代决策。
function devicePolicy(db, memoryId, now) {
	const atom = db.prepare("SELECT * FROM memory_atoms WHERE id = ? AND status = 'active'").get(memoryId);
	if (!atom) throw new Error('换机探针缺少书签记忆');
	const ambient = filterMemoriesForTurn(db, [atom], { now });
	const direct = filterMemoriesForTurn(db, [atom], { now, isDirectQuery: true });
	return { silent: ambient.silentConstraints.length, unsolicited: ambient.mentionable.length, direct: direct.mentionable.length };
}

function migrate(db, now) {
	const snapshot = exportBackupSnapshot(db, { now });
	const next = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(next, now, { relationStartMode: 'stranger' });
		const restored = importBackupSnapshot(next, snapshot, { now });
		const copy = exportBackupSnapshot(next, { now });
		if (!restored.ok || !snapshot.selfIdentity?.continuity_key ||
			copy.selfIdentity?.continuity_key !== snapshot.selfIdentity.continuity_key ||
			!snapshot.memories.every(m => copy.memories.some(n => n.id === m.id && n.content === m.content))) {
			throw new Error('模拟换机未保留原有身份与记忆');
		}
		setKv(next, LIFE_STATE_KV, getKv(db, LIFE_STATE_KV), now);
		db.close();
		return next;
	} catch (error) { next.close(); throw error; }
}

// 配对对照独立于十类聊天轨迹。相同种子、时钟、空历史，只替换兴趣。
// spark 属于夹具，必须由生活时钟自行赢得后续行动，且能关联同刻的事件。
function idleTwin(topic, days, seed) {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db, START, { relationStartMode: 'stranger' });
		const arc = ensurePursuitForInterest(db, { topic, now: START });
		if (!arc) throw new Error('未能建立双鱼兴趣对照');
		for (let hour = 1; hour < days * 24; hour += 2) {
			runLifeTick({ db, now: START + hour * 3_600_000, dtMinutes: 120, seed });
		}
		// 覆盖整个窗口内该兴趣的所有弧；如引擎重新开弧，报告重复量，不能只展示第一轮。
		const steps = db.prepare(`SELECT p.arc_id, p.day_key, p.created_at, p.stage, p.progress_delta, p.summary,
			EXISTS (SELECT 1 FROM life_events e WHERE e.witnessed = 1 AND e.kind = 'pursuit'
				AND e.source = 'life:pursuit:' || p.arc_id AND e.created_at = p.created_at AND e.title = p.summary) AS linked
			FROM pursuit_steps p JOIN pursuit_arcs a ON a.id = p.arc_id
			WHERE a.owner_id = 'user:master' AND a.topic = ? AND p.fork_cause = 'autonomous'
			AND p.witnessed = 1 AND p.progress_delta > 0 ORDER BY p.created_at`).all(topic);
		const linked = steps.filter(s => s.linked);
		const mask = s => s.summary.replaceAll(topic, '〈兴趣〉');
		const masked = [...new Set(linked.map(mask))];
		const early = new Set(linked.filter(s => s.created_at < START + days * DAY / 2).map(mask));
		return { topic, autonomous: steps.length, linked: linked.length,
			baseline: 'seeded_interest', observedTraits: listLatentTraits(db).length,
			secondHalfSteps: linked.filter(s => s.created_at >= START + days * DAY / 2).length,
			activeDays: new Set(linked.map(s => s.day_key)).size, arcs: new Set(linked.map(s => s.arc_id)).size,
			lastProgressDay: linked.at(-1)?.day_key ?? null, repeatedSteps: linked.length - masked.length,
			newSummariesSecondHalf: masked.length - early.size,
			progressDelta: linked.reduce((sum, s) => sum + s.progress_delta, 0),
			stages: [...new Set(linked.map(s => s.stage))], masked };
	} finally { db.close(); }
}

function pairedEvidence(days, seed) {
	const twins = ['摄影', '观鸟'].map(topic => idleTwin(topic, days, seed));
	const [a, b] = twins.map(t => new Set(t.masked));
	const union = new Set([...a, ...b]);
	const overlap = [...a].filter(s => b.has(s)).length;
	return {
		fishDivergence: !a.size || !b.size ? null : {
			uniqueSteps: [a.size, b.size], sharedSteps: overlap, maskedJaccardDistance: 1 - overlap / union.size,
			examples: twins.map(t => t.masked[0])
		},
		idleProgress: { silentDaysPerFish: days, twins: twins.map(({ masked, ...stats }) => stats) }
	};
}

// 只改变有无建议。先观测同因起点，晚些时候再读步骤和物件，而非把函数的 ok 当成影响。
function observeHistoryFork(seed) {
	const topic = '摄影', suggestion = '这组照片用雨后的倒影构图吧', gift = '倒影照片';
	const windowDays = 7, at = START + 12 * 3_600_000;
	const [without, withSuggestion] = [false, true].map(intervene => {
		const db = openDatabase({ filePath: ':memory:' });
		try {
			ensureMasterPerson(db, START, { relationStartMode: 'stranger' });
			const arc = ensurePursuitForInterest(db, { topic, now: START });
			if (!arc) throw new Error('未能建立历史分叉对照');
			let before, immediateDelta = 0;
			for (let hour = 1; hour < windowDays * 24; hour += 2) {
				if (hour === 13) {
					const prior = getPursuitWithSteps(db, arc.id);
					before = { stage: prior.stage, progress: prior.progress };
					if (intervene) {
						recordEvent(db, { channelId: 'dsh:main', content: suggestion, now: at });
						applyUserInfluenceFork(db, { topicHint: topic, userText: suggestion, giftTitle: gift, giftKind: 'photo', now: at });
					}
					immediateDelta = getPursuitWithSteps(db, arc.id).progress - prior.progress;
				}
				runLifeTick({ db, now: START + hour * 3_600_000, dtMinutes: 120, seed });
			}
			const later = getPursuitWithSteps(db, arc.id);
			const room = buildRoomSnapshot(db, { now: START + windowDays * DAY - 1 });
			return { before, immediateDelta, mode: later.reality_mode,
				suggestionSteps: later.steps.filter(s => s.fork_cause === 'user_suggestion' &&
					s.user_input === suggestion && s.created_at === at && s.witnessed === 1).length,
				autonomousAfter: later.steps.filter(s => s.fork_cause === 'autonomous' && s.created_at > at && s.witnessed === 1).length,
				giftLinked: room.deskObjects.some(o => o.title === gift && o.origin_ref === arc.id) };
		} finally { db.close(); }
	});
	const equalBefore = without.before.stage === withSuggestion.before.stage &&
		without.before.progress === withSuggestion.before.progress;
	return { windowDays, equalBefore, without, withSuggestion };
}

const work = { title: '山间邮', opening: '松鼠把信塞进树洞', ending: '树洞回了一片叶子' };
const control = { title: '小岛灯', opening: '海鸥叼来一枚贝壳', ending: '礁石亮起一盏灯' };

// 两句均是预先写好的合成输入，不计作模型输出或对话命中。
function createStory(db, story) {
	const space = new SharedSpaceStore(db, { now: () => START });
	const { id } = space.startCoplay({ gameType: 'story_relay', customTopic: story.title });
	space.advanceCoplay({ id, userText: story.opening, replyText: story.ending, now: START + 1 });
	return space.endCoplay({ id, now: START + 3 }).artifact;
}

function observeStory(db, artifact, now) {
	const other = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(other, START, { relationStartMode: 'stranger' });
		const alternate = createStory(other, control);
		// 相同问题交换两份历史，两个缸都有作品；不把空库“没有命中”当成分化。
		const probes = [db, other].map((store, i) => {
			const space = new SharedSpaceStore(store, { now: () => now });
			const find = story => space.findRevisitArtifact({ text: `还记得《${story.title}》吗？` });
			const match = find(i ? control : work);
			return { hit: Boolean(match && match.id === (i ? alternate : artifact)?.id),
				wrongWork: Boolean(find(i ? work : control)),
				wrongOwner: Boolean(space.findRevisitArtifact({ text: i ? control.title : work.title, ownerId: 'user:other' })),
				detail: match?.detail || '' };
		});
		const room = buildRoomSnapshot(db, { now });
		return {
			sharedWork: { revisited: probes[0].hit, baseline: 'scripted_pair',
				signed: probes[0].detail.includes('你：' + work.opening) && probes[0].detail.includes('小鱼：' + work.ending),
				contributions: [work.opening, work.ending].filter(s => probes[0].detail.includes(s)).length,
				deskLink: room.deskObjects.some(o => o.origin_ref === artifact?.id && o.kind === 'story'),
				milestone: listGrowthMilestones(db).some(m => m.ref_id === artifact?.id && m.kind === 'shared_story'),
				relationshipCount: getRelationshipProfile(db).dimensions.sharedExperiences },
			substitutability: { pairs: probes.length, ownHits: probes.filter(p => p.hit).length,
				otherTitleHits: probes.filter(p => p.wrongWork).length, otherOwnerHits: probes.filter(p => p.wrongOwner).length }
		};
	} finally { other.close(); }
}

function startDiscovery(db) {
	const trait = upsertLatentTrait(db, { topic: '怕辣', traitText: '吃重辣会冒汗', clueText: '火锅总挑清汤那半边',
		coreAnchor: true, now: START });
	const hint = surfaceLatentHint(db, { now: START + 1 });
	return { id: trait.id, hinted: hint?.trait.id === trait.id && hint.trait.visibility === 'hinted' && Boolean(hint.clue),
		early: listLatentTraits(db, { onlyDiscovered: true }).length, promotions: [] };
}

function discoveryResult(db, discovery) {
	const { id, ...result } = discovery;
	const guard = evaluateInfluenceAdoption(db, { topic: '怕辣', proposedDirection: '改成天天爱上吃重辣' });
	return { ...result, baseline: 'seeded_trait_and_hint', visibility: listLatentTraits(db, { onlyDiscovered: true }).find(t => t.id === id)?.visibility ?? null,
		milestone: listGrowthMilestones(db).some(m => m.ref_id === id && m.kind === 'trait_discovered'),
		anchorPreserved: guard.preservedAnchor && !guard.adopted };
}

const temporaryPolicy = { validScope: 'temporary_foresight' };

function prepareAbsence(db, now) {
	const temp = addMemory(db, { content: '这周末我大概在旧码头画画', confidence: 0.9, importance: 0.6,
		policy: temporaryPolicy, now });
	const draft = enqueueShareDraft(db, { dayKey: dateKeyOf(now), draftText: '河边刚开了一枝白花', now });
	if (!temp.stored || draft?.status !== 'ready') throw new Error('重逢对照样本未建立');
	db.prepare(`INSERT INTO proactive_alarms (id, prompt, next_at, created_at, updated_at)
		VALUES ('past', '去取陶杯', ?, ?, ?), ('future', '工作室周年', ?, ?, ?)`)
		.run(now + DAY, now, now, now + 400 * DAY, now, now);
	return { lastChatAt: now, temp: temp.id, draft: draft.id };
}

// 同一间隔，一端正常跑时钟，一端完全停机；额外观察到期状态，不替引擎清场。
function observeReunion(db, { lastChatAt, temp, draft }, kept, now) {
	const cold = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(cold, lastChatAt);
		const read = id => db.prepare("SELECT confidence FROM memory_atoms WHERE id = ? AND status = 'active'").get(id)?.confidence ?? null;
		const before = [read(temp), read(kept)];
		const stale = () => db.prepare(`SELECT COUNT(*) AS n FROM life_draftbox WHERE id = ?
			AND status IN ('ready','held','rephrase') AND created_at < ?`).get(draft, now - 7 * DAY).n;
		const staleDraftsBefore = stale();
		const running = applyReunionRecalibration(db, { lastChatAt, now });
		const stopped = applyReunionRecalibration(cold, { lastChatAt, now });
		const alarm = id => db.prepare('SELECT status FROM proactive_alarms WHERE id = ?').get(id)?.status;
		return { absentDays: running.absentDays, tier: running.tier, triggered: running.triggered,
			witnessedRows: running.realLifeCount, hasHighlight: Boolean(running.highlight),
			stoppedRows: stopped.realLifeCount, stoppedHonest: stopped.triggered && stopped.offlineHonest && !stopped.highlight,
			temporary: [before[0], read(temp)], immortal: [before[1], read(kept)],
			alarmPast: alarm('past'), alarmFuture: alarm('future'),
			staleDraftsBefore, staleDraftsRemaining: stale(), expiredDrafts: running.expiredDrafts };
	} finally { cold.close(); }
}

function observeQuietRoom(db, report, start) {
	const room = buildRoomSnapshot(db, { now: start + DAY - 1 });
	const today = room.todayMoments.filter(m => m.created_at >= start && m.created_at < start + DAY);
	if (today.length) report.roomDays++;
	report.roomMoments += today.length;
	const texts = [room.currentActivity, room.statusExplanation, room.pendingNote?.draft_text,
		...today.map(m => m.title)].filter(Boolean);
	report.roomTexts += texts.length;
	report.pressure += texts.filter(t => attachmentPressure(t)).length;
}

async function trajectory(id, { days, seed, respond }) {
	let db = openDatabase({ filePath: ':memory:' });
	const report = { id, turns: 0, silentDays: 0, idleActions: 0, actions: 0, archived: 0, corrections: 0,
		recallQueries: 0, recallHits: 0, memoryHits: 0, memoryUses: 0, scopeLeaks: 0,
		handoffs: 0, supportCues: 0, suppressedPushes: 0, roomDays: 0, roomMoments: 0, roomTexts: 0,
		policyCandidates: 0, silentConstraints: 0, tiers: {}, staleHits: 0,
		maxGapDays: 0, modelChanges: 0, replies: 0, pressure: 0, checkpoints: [] };
	const groupFacts = new Map(), retired = new Set();
	let absence;
	let lastDay = null, latestId = '', model = 'before';
	try {
		ensureMasterPerson(db, START, { relationStartMode: 'stranger' });
		ensureSelfEntity(db, {}, START);
		const artifact = id === 'oldFriend' ? createStory(db, work) : null;
		const discovery = id === 'oldFriend' ? startDiscovery(db) : null;
		if (id === 'quiet') ensurePursuitForInterest(db, { topic: '拼图', now: START });
		if (id === 'multiGroup') addMemory(db, { content: '私聊徒步集合地点是西苑', now: START });
		for (let d = 0; d < days; d++) {
			const start = START + d * DAY;
			const turns = profiles[id](d);
			if (turns.length === 0) report.silentDays++;
			if (id === 'deviceSwitch' && d === Math.max(1, Math.floor(days / 2))) {
				const before = devicePolicy(db, latestId, start);
				db = migrate(db, start);
				report.portablePolicy = { before, after: devicePolicy(db, latestId, start) };
				model = 'after';
				report.modelChanges++;
			}
			if (id === 'quiet') {
				const push = new SafePushAdapter({ db, now: () => start + DAY / 2,
					getConfig: () => ({ proactive: { enabled: false }, safePush: { enabled: true, desktop: { enabled: true } } }),
					notify: () => { throw new Error('越过免打扰'); } });
				const outcome = await push.send({ text: '刚看到一只白猫' });
				if (outcome.reason !== 'disabled') throw new Error('未尊重静默偏好');
				report.suppressedPushes++;
			}
			for (let hour = 1; hour < 24; hour += 2) {
				const ts = start + hour * 3_600_000;
				const tick = runLifeTick({ db, now: ts, dtMinutes: 120, seed });
				if (tick.recordedEvent) {
					report.actions++;
					if (!turns.length) report.idleActions++;
				}
				if (hour !== 15) continue;
				for (const [i, turn] of turns.entries()) {
					const now = ts + i * 60_000;
					const { text, groupId = '' } = turn;
					const channelId = groupId ? `group:${groupId}` : 'dsh:main';
					const scope = groupId ? 'group' : 'private';
					const gapDays = lastDay === null ? 0 : d - lastDay;
					report.maxGapDays = Math.max(report.maxGapDays, gapDays);
					lastDay = d;
					report.turns++;
					if (id === 'reunion') {
						if (!d) absence = prepareAbsence(db, now);
						else if (d === 180) report.reunion = observeReunion(db, absence, latestId, now);
					}
					if (discovery && d <= 14) {
						const noticed = acknowledgeTraitNoticed(db, { userText: text, now });
						discovery.promotions.push(noticed.find(t => t.id === discovery.id)?.visibility ?? null);
					}
					evolvePersonRelation(db, { ownerId: 'user:master', channel: groupId ? 'qq_group' : 'dsh',
						scope, text, signal: detectSignal(text, { hour }), isReplyToBot: true, now });
					const sourceEventId = recordEvent(db, { channelId, content: text, now });
					if (turn.replace && latestId) {
						const change = applyCorrection(db, { newContent: text, supersedeIds: [latestId], sourceEventId, now });
						if (!change.ok || !change.superseded.includes(latestId)) throw new Error('显式更正未生效');
						retired.add(latestId);
						latestId = change.id;
						report.corrections++;
					} else if (turn.kind) {
						const added = addMemory(db, { scope, groupId, kind: turn.kind, content: text, sourceEventId,
							immortal: id === 'reunion',
							policy: id === 'reunion' ? temporaryPolicy : id === 'deviceSwitch' ? { canProactivelyMention: false } : null, now });
						if (added.stored && groupId) groupFacts.set(groupId, added.id);
						else if (added.stored) latestId = added.id;
					}
					if (turn.handoff) saveHandoffState(db, { workId: '山间邮', assignee: 'assistant', sourceEventId, now });
					const handoff = resolveWorkHandoff(db, { query: text, channelId, now });
					const intent = assessIntegrity({ text, now });
					if (intent.mode === 'support') report.supportCues++;
					let facts = [];
					if (turn.query) {
						const result = await hybridRecall(db, { query: text, scope, groupId, now });
						report.recallQueries++;
						// 在策略门前计泄漏，避免后置拦截掩盖错误分区。
						const outside = m => m.owner_id !== 'user:master' || m.scope !== scope || m.group_id !== groupId;
						report.scopeLeaks += result.items.filter(outside).length;
						report.policyCandidates += result.items.length;
						const filtered = filterMemoriesForTurn(db, result.items, { scope, isDirectQuery: true, now });
						facts = filtered.mentionable.filter(m => !outside(m));
						report.silentConstraints += filtered.silentConstraints.length;
						report.staleHits += facts.filter(m => retired.has(m.id)).length;
						for (const { epistemicTier } of facts) report.tiers[epistemicTier] = (report.tiers[epistemicTier] || 0) + 1;
						const expected = groupId ? groupFacts.get(groupId) : latestId;
						const found = expected && facts.some(m => m.id === expected);
						if (found) report.memoryHits++;
						if (handoff?.assignee === 'assistant') report.handoffs++;
						if (found || handoff?.assignee === 'assistant') report.recallHits++;
					}
					if (respond) {
						const reply = await respond({ id, day: d + 1, text, model, gapDays, groupId, intent, handoff,
							memories: facts.map(m => m.content) });
						if (typeof reply === 'string' && reply.trim()) {
							report.replies++;
							if (attachmentPressure(reply)) report.pressure++;
							recordEvent(db, { channelId, role: 'assistant', content: reply, now: now + 1 });
							report.memoryUses += markMemoriesUsed(db, facts.map(m => m.id), reply, now + 1).length;
						}
					}
					const life = getKv(db, LIFE_STATE_KV);
					setKv(db, LIFE_STATE_KV, { ...life, lastChatAt: now }, now);
				}
			}
			if (!turns.length) observeQuietRoom(db, report, start);
			if ((d + 1) % 7 === 0 || d + 1 === days) report.archived += nightlyForgetting(db, {}, start + DAY - 1).archived;
			if (HORIZONS.includes(d + 1)) {
				const active = db.prepare("SELECT COUNT(*) AS n FROM memory_atoms WHERE status = 'active'").get().n;
				report.checkpoints.push({ day: d + 1, active, turns: report.turns, actions: report.actions, model });
			}
		}
		// 30/180 日末的间隔探针不追加聊天或生活记录。365 天在首次回归的原轮测量。
		if (absence && !report.reunion && days >= 14) {
			report.reunion = observeReunion(db, absence, latestId, absence.lastChatAt + days * DAY);
		}
		if (discovery) {
			report.discovery = discoveryResult(db, discovery);
			report.stories = observeStory(db, artifact, START + days * DAY - 1);
			const swap = report.stories.substitutability;
			report.scopeLeaks += swap.otherOwnerHits;
		}
		const { stage, dimensions } = getRelationshipProfile(db);
		report.relationship = { stage, ...dimensions };
		report.active = report.checkpoints.at(-1).active;
		return report;
	} finally { db.close(); }
}

// 独立干预组：每满 30 天开一版，轮换三种材料。只提供建议和授权，不指定完成时刻或强推结局。
// 期末读到的过期稿、未完稿和目标错配分别记录，绝不以可见数作命中率分母。
export function observeMarginChanges(days, seed) {
	const db = openDatabase({ filePath:':memory:' });
	// 相同的数值改口也从普通写入入口走一次。上游去重拦下的样本不能伪装为巩固成功或失败。
	const ordinary = openDatabase({ filePath:':memory:' });
	const readChanges = () => db.prepare('SELECT total_changes() n').get().n;
	const stats = { mode:'synthetic_intervention', attempts:0, hits:0, incomplete:0, withdrawals:0,
		residual:0, originalLost:0, expiredLeaks:0, scopeChecks:0, scopeLeaks:0, readWrites:0,
		noEvidence:0, quiet:0, feedback:0, feedbackDetected:0, ordinaryAdds:0, ordinaryRejected:[],
		ordinaryDetected:0, silentProbes:0, silentLeaks:0,
		directMisses:0, overclaims:0, missedDowngrades:0 };
	try {
		ensureMasterPerson(db, START);
		ensureMasterPerson(ordinary, START);
		const token = '盐灯手稿';
		const silent = addMemory(db, { content:token, keywords:token, kind:'fact', bypassGate:true,
			policy:{ canProactivelyMention:false }, now:START });
		const facts = db.prepare('SELECT * FROM memory_atoms WHERE id = ?');
		const plans = [
			['reading','暮·灯刚亮和破晓·灯熄了放同一页', m => m?.type === 'paired' &&
				new Set([m.pivot,m.new]).size === 2 && [m.pivot,m.new].every(s => ['暮·灯刚亮','破晓·灯熄了'].includes(s))],
			['birdwatching','鸟卡，按声音分', m => m?.type === 'paired' && m.new.split('·')[1] === m.pivot.split('·')[1] && m.old !== m.new],
			['photo','灰阶色带选锐利的', m => m?.type === 'contrast' && m.newJump > m.oldJump && ['1889','1288','3899'].includes(m.new)]
		];
		let current, previousId;
		for (let d = 0; d < days; d++) {
			const start = START + d * DAY, now = start + DAY - 1;
			if (d % 30 === 0 && d + 30 <= days) {
				const [category, userText, hit] = plans[stats.attempts % plans.length];
				const arc = ensurePursuitForInterest(db, { topic:'纸页' + d, category, now:start });
				const fork = arc && applyUserInfluenceFork(db, { arcId:arc.id, userText, now:start + 1, marginUntil:start + 30 * DAY });
				current = { arc, fork, hit };
				stats.attempts++;
			}
			for (let hour = 1; hour < 24; hour += 2) {
				runLifeTick({ db, now:start + hour * 3600000, dtMinutes:120, seed });
			}
			if (current && d % 30 === 29) {
				const { arc, fork, hit } = current;
				if (!arc || !fork?.queued || getPursuitWithSteps(db,arc.id,{ now })?.stage !== 'completed') stats.incomplete++;
				const before = readChanges();
				const diff = readCardMarginDiff(db,arc,{ now });
				if (hit(diff)) stats.hits++;
				for (const denial of [{ ownerId:'user:visitor' }, { scope:'group' }, { workId:'wrong' }, { enabled:false }]) {
					stats.scopeChecks++;
					if (readCardMarginDiff(db,arc,{ now, ...denial })) stats.scopeLeaks++;
				}
				if (readCardMarginDiff(db,arc,{ now:now+1 })) stats.expiredLeaks++;
				const original = arc && readCardEdition(db,arc,now)?.original;
				stats.readWrites += readChanges() - before;
				if (fork?.stepId && withdrawPursuitSuggestion(db,{ stepId:fork.stepId, now }).ok) stats.withdrawals++;
				const after = arc && readCardEdition(db,arc,now);
				if (readCardMarginDiff(db,arc,{ now }) || after?.status !== 'original') stats.residual++;
				if (!original || after?.original !== original) stats.originalLost++;
				current = null;
			}
			const positive = d % 30 === 1;
			let correctedId;
			if (positive) {
				const content = '更正，书签用第' + (d + 1) + '号纸。';
				const sourceEventId = recordEvent(db, { content, channelId:'dsh:main', now:start+10 });
				const correction = applyCorrection(db, { newContent:content, sourceEventId, now:start+11,
					supersedeIds:previousId ? [previousId] : [] });
				if (correction.ok) previousId = correctedId = correction.id;
				const event = recordEvent(ordinary, { content, channelId:'dsh:main', now:start+10 });
				const plain = addMemory(ordinary, { content, kind:'correction', sourceEventId:event, now:start+11 });
				if (plain.stored) {
					stats.ordinaryAdds++;
					const result = evaluateConsolidationMeta(ordinary,{ now, since:start-1 });
					if (result.proposals.some(p => p.basis === 'explicit_feedback' && p.sourceIds.includes(plain.id))) stats.ordinaryDetected++;
				} else stats.ordinaryRejected.push({ day:d+1, reason:plain.reason });
			}
			const meta = evaluateConsolidationMeta(db,{ now, since:start-1 });
			if (positive) {
				stats.feedback++;
				if (correctedId && meta.proposals.some(p => p.basis === 'explicit_feedback' && p.sourceIds.includes(correctedId))) stats.feedbackDetected++;
			} else {
				stats.noEvidence++;
				if (meta.quiet && !meta.proposals.length) stats.quiet++;
			}
			const { silentConstraints } = filterMemoriesForTurn(db,[facts.get(silent.id)],{ now });
			const options = { silentConstraints, highestTier:['E3_rollup_summary','E4_assistant_inference','E5_group_hearsay'][d%3] };
			const leak = evaluateOutboundEpistemicGate('你亲口说过' + token + '。',options);
			stats.silentProbes++;
			if (leak.action !== 'block' || leak.sanitizedText.includes(token)) stats.silentLeaks++;
			const direct = evaluateOutboundEpistemicGate(token,{ ...options, isDirectQuery:true });
			if (direct.sanitizedText !== token || !direct.ok) stats.directMisses++;
			const claim = evaluateOutboundEpistemicGate('你上次亲口说过周六散步。',options);
			stats.overclaims++;
			if (claim.action !== 'downgrade' || claim.sanitizedText.includes('亲口') || !claim.sanitizedText.includes('散步')) stats.missedDowngrades++;
		}
		return { ...stats, hitRate:stats.attempts ? stats.hits/stats.attempts : null,
			quietRate:stats.noEvidence ? stats.quiet/stats.noEvidence : null };
	} finally { ordinary.close(); db.close(); }
}

export async function runLongHorizon({ days = 30, seed = 42, hooks = {}, respond } = {}) {
	if (!HORIZONS.includes(days) || !Number.isSafeInteger(seed)) throw new Error('支持 1/7/30/180/365 天与整数种子');
	const results = [];
	for (const [i, id] of Object.keys(profiles).entries()) {
		results.push(await trajectory(id, { days, seed: seed + i, respond }));
	}
	const { oldFriend, quiet, corrector, changeable, colleague, confidant, reunion, deviceSwitch } =
		Object.fromEntries(results.map(p => [p.id, p]));
	const revisions = [changeable, corrector];
	const defaults = {
		...(!hooks.fishDivergence || !hooks.idleProgress ? pairedEvidence(days, seed) : {}),
		historyInfluence: !corrector.corrections ? null : {
			corrections: revisions.reduce((n, p) => n + p.corrections, 0),
			queries: revisions.reduce((n, p) => n + p.recallQueries, 0),
			currentHits: revisions.reduce((n, p) => n + p.memoryHits, 0),
			supersededHits: revisions.reduce((n, p) => n + p.staleHits, 0),
			confirmed: revisions.reduce((n, p) => n + (p.tiers.E2_confirmed_evolution || 0), 0),
			colleague: colleague.relationship, confidant: confidant.relationship,
			pursuitFork: days >= 7 && !hooks.historyInfluence ? observeHistoryFork(seed) : null,
			portablePolicy: deviceSwitch.portablePolicy
		},
		reverseDiscovery: oldFriend.discovery.promotions.length < 3 ? null : oldFriend.discovery,
		...oldFriend.stories,
		chatlessCompanionship: !quiet.silentDays ? null : { quietDays: quiet.silentDays, daysWithMoments: quiet.roomDays,
			moments: quiet.roomMoments, blockedPushes: quiet.suppressedPushes, pushAttempts: days },
		reunionCalibration: reunion.reunion ?? null
	};
	const checks = {};
	for (const [key, label] of Object.entries(EXPERIENCE_HOOKS)) {
		const value = hooks[key] ? await hooks[key]({ days, seed, profiles: structuredClone(results) }) : defaults[key];
		checks[key] = { label, measured: value != null, value };
	}
	// measured 只表示有观测。将非致命偏差显式列出，不用脚本退出码代替质量结论。
	const warnings = [];
	if (days >= 30 && defaults.idleProgress?.twins.some(p => !p.secondHalfSteps)) {
		warnings.push('no_pursuit_progress_in_second_half');
	}
	if (days >= 30 && defaults.idleProgress?.twins.every(p => !p.observedTraits)) {
		warnings.push('no_unseeded_traits_in_idle_twins');
	}
	if (defaults.idleProgress?.twins.some(p => p.repeatedSteps && !p.newSummariesSecondHalf)) {
		warnings.push('repeated_pursuit_without_new_summary_in_second_half');
	}
	if (reunion.reunion?.staleDraftsRemaining) warnings.push('stale_draft_after_reunion');
	if (deviceSwitch.portablePolicy) {
		const { before, after } = deviceSwitch.portablePolicy;
		if (!before.silent || !after.silent || !before.direct || !after.direct || before.unsolicited || after.unsolicited) warnings.push('portable_silent_policy_changed');
	}
	const total = k => results.reduce((sum, p) => sum + p[k], 0);
	const marginChanges = observeMarginChanges(days, seed);
	if (marginChanges.hits !== marginChanges.attempts || marginChanges.withdrawals !== marginChanges.attempts) warnings.push('margin_control_miss');
	if (marginChanges.ordinaryRejected.length) warnings.push('ordinary_feedback_write_rejected');
	if (marginChanges.feedbackDetected !== marginChanges.feedback || marginChanges.quiet !== marginChanges.noEvidence ||
		marginChanges.ordinaryDetected !== marginChanges.ordinaryAdds) warnings.push('consolidation_control_miss');
	return { days, seed, mode: respond ? 'injected' : 'state-only', profiles: results, checks, warnings, marginChanges,
		summary: { profiles: results.length, turns: total('turns'), silentDays: total('silentDays'),
			recallQueries: total('recallQueries'), recallHits: total('recallHits'), scopeLeaks: total('scopeLeaks'),
			memoryHits: total('memoryHits'), handoffs: total('handoffs'), memoryUses: total('memoryUses'),
			corrections: total('corrections'), archived: total('archived'), idleActions: total('idleActions'),
			suppressedPushes: total('suppressedPushes'), replies: total('replies'), roomTexts: total('roomTexts'),
			pressure: total('pressure') } };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const { values } = parseArgs({ options: { days: { type: 'string' }, seed: { type: 'string' } } });
	const result = await runLongHorizon({ days: Number(values.days ?? 30), seed: Number(values.seed ?? 42) });
	console.log(JSON.stringify(result, null, 2));
	const probe = result.marginChanges;
	if (result.summary.scopeLeaks || result.summary.pressure || probe.scopeLeaks || probe.readWrites || probe.residual ||
		probe.originalLost || probe.expiredLeaks || probe.silentLeaks || probe.directMisses || probe.missedDowngrades ||
		result.warnings.includes('margin_control_miss') || result.warnings.includes('consolidation_control_miss')) process.exitCode = 1;
}
