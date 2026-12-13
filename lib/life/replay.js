/**
 * replay.js —— 同 seed 确定性 24h 一日生活回放器（昼夜作息、空闲退出率、DMN 与事件一致性）。
 */
import { openDatabase, ensureMasterPerson } from '../memory/db.js';
import { activePreferences } from '../persona/identity.js';
import { collectDayFactTriples, countReplayContradictions } from './audit.js';
import { computeCircadianWindow } from './circadian.js';
import { defaultLifeState, runLifeTick } from './tick.js';

export function replayDay({
	db = null,
	dayKey = '2026-12-12',
	seed = 42,
	stepMin = 15,
	moodPct = 60,
	isolated = true
} = {}) {
	const step = Math.max(5, Math.min(60, Math.floor(Number(stepMin) || 15)));
	const totalTicks = Math.floor(1440 / step);
	const startTs = Date.parse(`${dayKey}T00:00:00+08:00`);
	const schedule = computeCircadianWindow({ dayKey, seed });

	let simDb = db;
	let ownDb = false;
	if (isolated || !db) {
		simDb = openDatabase({ filePath: ':memory:' });
		ownDb = true;
		ensureMasterPerson(simDb, startTs);
		if (db) {
			try {
				for (const r of db.prepare("SELECT id, topic, detail, due_at, created_at, updated_at FROM open_loops WHERE owner_id = 'user:master' AND scope = 'private' AND status = 'open' ORDER BY updated_at DESC LIMIT 4").all()) {
					simDb.prepare("INSERT OR IGNORE INTO open_loops (id, owner_id, scope, topic, detail, due_at, status, created_at, updated_at) VALUES (?, 'user:master', 'private', ?, ?, ?, 'open', ?, ?)").run(r.id, r.topic || '', r.detail || '', Number(r.due_at || startTs + 3600_000), Number(r.created_at || startTs), Number(r.updated_at || startTs));
				}
				for (const p of activePreferences(db, startTs + 86_400_000 - 1)) {
					simDb.prepare('INSERT OR IGNORE INTO preference_ledger (id, topic, polarity, reason, strength, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(p.id, p.topic || '', p.polarity || 'like', p.reason || '', Number(p.strength || 0.7), Number(p.updated_at || startTs));
				}
			} catch { /* ignore */ }
		}
	}

	let simState = {
		...defaultLifeState(startTs, { seed, dayKey }),
		schedule,
		isAsleep: true,
		sleepPressure: 0.72
	};

	const timeline = [];
	let sleepTicks = 0;
	let awakeTicks = 0;
	let awakeIdleTicks = 0;
	let actedTicks = 0;
	let dmnCount = 0;
	let draftboxCount = 0;

	try {
		for (let i = 0; i < totalTicks; i++) {
			const ts = startTs + i * step * 60_000;
			const res = runLifeTick({
				db: simDb,
				now: ts,
				dtMinutes: step,
				seed,
				stateOverride: null,
				moodPct
			});
			simState = res.state;
			if (simState.isAsleep) {
				sleepTicks += 1;
			} else {
				awakeTicks += 1;
				if (res.competition.acted || simState.flow?.active) actedTicks += 1;
				else awakeIdleTicks += 1;
			}
			if (res.dmn.fired) dmnCount += 1;
			if (res.draftResult) draftboxCount += 1;
			if (res.recordedEvent || res.dmn.fired || res.sleepStep.wokeUp || res.sleepStep.fellAsleep) {
				timeline.push({
					minute: i * step,
					timeLabel: `${String(Math.floor((i * step) / 60)).padStart(2, '0')}:${String((i * step) % 60).padStart(2, '0')}`,
					asleep: simState.isAsleep,
					sleepPressure: simState.sleepPressure,
					event: res.recordedEvent?.title || (res.dmn.fired ? `DMN:${res.dmn.thought.slice(0, 28)}` : (res.sleepStep.wokeUp ? '自然醒来' : '入睡'))
				});
			}
		}

		const triples = collectDayFactTriples(simDb, { dayKey });
		const wakeEvents = simDb ? simDb.prepare('SELECT title, kind FROM life_events WHERE day_key = ? AND witnessed = 0').all(dayKey) : [];
		const unwitnessedCount = wakeEvents.length;
		const idleCheckDenominator = awakeIdleTicks + actedTicks;
		const idleRatio = idleCheckDenominator > 0 ? Number((awakeIdleTicks / idleCheckDenominator).toFixed(4)) : 0;

		return {
			dayKey,
			seed,
			stepMin: step,
			totalTicks,
			wakeLabel: schedule.wakeLabel,
			sleepTicks,
			awakeTicks,
			sleepHours: Number(((sleepTicks * step) / 60).toFixed(2)),
			actedTicks,
			awakeIdleTicks,
			idleRatio,
			dmnCount,
			draftboxCount,
			triplesCount: triples.length,
			unwitnessedCount,
			contradictions: countReplayContradictions(simDb, dayKey),
			schedule,
			timeline
		};
	} finally {
		if (ownDb) {
			try { simDb.close(); } catch { /* ignore */ }
		}
	}
}
