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
		: { text: '《山间邮》接着写吗？', query: true }],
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

function migrate(db, now) {
	const snapshot = exportBackupSnapshot(db, { now });
	const next = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(next, now);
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

async function trajectory(id, { days, seed, respond }) {
	let db = openDatabase({ filePath: ':memory:' });
	const report = { id, turns: 0, silentDays: 0, idleActions: 0, actions: 0, archived: 0, corrections: 0,
		recallQueries: 0, recallHits: 0, memoryHits: 0, memoryUses: 0, scopeLeaks: 0,
		handoffs: 0, supportCues: 0, suppressedPushes: 0,
		maxGapDays: 0, modelChanges: 0, replies: 0, pressure: 0, checkpoints: [] };
	const groupFacts = new Map();
	let lastDay = null, latestId = '', model = 'before';
	try {
		ensureMasterPerson(db, START);
		ensureSelfEntity(db, {}, START);
		if (id === 'multiGroup') addMemory(db, { content: '私聊徒步集合地点是西苑', now: START });
		for (let d = 0; d < days; d++) {
			const start = START + d * DAY;
			const turns = profiles[id](d);
			if (turns.length === 0) report.silentDays++;
			if (id === 'deviceSwitch' && d === Math.max(1, Math.floor(days / 2))) {
				db = migrate(db, start);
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
					const sourceEventId = recordEvent(db, { channelId, content: text, now });
					if (turn.replace && latestId) {
						const change = applyCorrection(db, { newContent: text, supersedeIds: [latestId], sourceEventId, now });
						if (!change.ok || !change.superseded.includes(latestId)) throw new Error('显式更正未生效');
						latestId = change.id;
						report.corrections++;
					} else if (turn.kind) {
						const added = addMemory(db, { scope, groupId, kind: turn.kind, content: text, sourceEventId, now });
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
						facts = result.items;
						report.recallQueries++;
						report.scopeLeaks += facts.filter(m => m.owner_id !== 'user:master' || m.scope !== scope || m.group_id !== groupId).length;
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
			if ((d + 1) % 7 === 0 || d + 1 === days) report.archived += nightlyForgetting(db, {}, start + DAY - 1).archived;
			if (HORIZONS.includes(d + 1)) {
				const active = db.prepare("SELECT COUNT(*) AS n FROM memory_atoms WHERE status = 'active'").get().n;
				report.checkpoints.push({ day: d + 1, active, turns: report.turns, actions: report.actions, model });
			}
		}
		report.active = report.checkpoints.at(-1).active;
		return report;
	} finally { db.close(); }
}

export async function runLongHorizon({ days = 30, seed = 42, hooks = {}, respond } = {}) {
	if (!HORIZONS.includes(days) || !Number.isSafeInteger(seed)) throw new Error('支持 1/7/30/180/365 天与整数种子');
	const results = [];
	for (const [i, id] of Object.keys(profiles).entries()) {
		results.push(await trajectory(id, { days, seed: seed + i, respond }));
	}
	const checks = {};
	for (const [key, label] of Object.entries(EXPERIENCE_HOOKS)) {
		const value = hooks[key] ? await hooks[key]({ days, seed, profiles: structuredClone(results) }) : null;
		checks[key] = { label, measured: value != null, value };
	}
	const total = k => results.reduce((sum, p) => sum + p[k], 0);
	return { days, seed, mode: respond ? 'injected' : 'state-only', profiles: results, checks,
		summary: { profiles: results.length, turns: total('turns'), silentDays: total('silentDays'),
			recallQueries: total('recallQueries'), recallHits: total('recallHits'), scopeLeaks: total('scopeLeaks'),
			memoryHits: total('memoryHits'), handoffs: total('handoffs'), memoryUses: total('memoryUses'),
			corrections: total('corrections'), archived: total('archived'), idleActions: total('idleActions'),
			suppressedPushes: total('suppressedPushes'), replies: total('replies'), pressure: total('pressure') } };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const { values } = parseArgs({ options: { days: { type: 'string' }, seed: { type: 'string' } } });
	const result = await runLongHorizon({ days: Number(values.days ?? 30), seed: Number(values.seed ?? 42) });
	console.log(JSON.stringify(result, null, 2));
	if (result.summary.scopeLeaks || result.summary.pressure) process.exitCode = 1;
}
