/**
 * tick.js —— 6 步确定性仿生生活 tick 编排器（生物钟 + 睡压 + DMN + 熵竞争 + 草稿箱 + 事实溯源 + 睡眠巩固）。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from '../memory/db.js';
import { BodyEngine } from '../persona/body.js';
import { beijingDateParts, computeCircadianWindow, dateSeed, mulberry32 } from './circadian.js';
import { stepSleepPressure } from './sleep.js';
import { evaluateProcrastinationOrAbandon, updateDrives } from './drives.js';
import { stepDmn } from './dmn.js';
import { competeAction } from './compete.js';
import { loadWeightedEventPool } from './pool.js';
import { stepFlowState } from './flow.js';
import { evaluateTokenMetabolism } from './metabolism.js';
import { enqueueShareDraft } from './draftbox.js';
import { recordPrivateEvent } from './private.js';
import { runSleepConsolidation } from './consolidate.js';
import { advancePursuitStep, ensurePursuitForInterest } from './pursuits.js';

export const LIFE_STATE_KV = 'life.state';
export const WAKE_HISTORY_KV = 'life.wake_history';

const fleetingThought = action => action?.kind === 'curiosity' && action.source?.startsWith('db:preference_ledger:');

export function defaultLifeState(now = Date.now(), { seed = 42, dayKey = '' } = {}) {
	const parts = beijingDateParts(now);
	const dk = dayKey || parts.dayKey;
	const schedule = computeCircadianWindow({ dayKey: dk, seed });
	const asleep = parts.minutes < schedule.wakeMinute || parts.minutes >= schedule.bedMinute;
	return {
		dayKey: dk,
		seed,
		isAsleep: asleep,
		sleepPressure: asleep ? 0.45 : 0.16,
		sleepDebt: 0.05,
		dmnCharge: 0,
		drives: {
			sleepPressure: asleep ? 0.45 : 0.16,
			social_hunger: 0.35,
			curiosity: 0.45,
			tension: 0.0
		},
		flow: stepFlowState(null),
		metabolism: { tier: 'abundant', remainingRatio: 1.0, forceSleep: false },
		schedule,
		lastChatAt: now - 180_000,
		lastTickAt: now,
		lastActionTitle: '',
		tickCount: 0
	};
}

export function runLifeTick(options = {}) {
	// 生活事件、进食账本、体征和时钟必须一起提交；任一步失败都可重试该刻。
	return options.db ? withTransaction(options.db, () => advanceLife(options)) : advanceLife(options);
}

function advanceLife({
	db = null,
	affectEngine = null,
	bodyEngine = null,
	now = Date.now(),
	dtMinutes = 15,
	seed = 42,
	stateOverride = null,
	dailyBudgetTokens = 1_200_000,
	spentTokens = null,
	moodPct = 60,
	tension = 0,
	cognitionLoopConfig = {}
} = {}) {
	const parts = beijingDateParts(now);
	const dk = parts.dayKey;
	const persisted = stateOverride || (db ? getKv(db, LIFE_STATE_KV, null) : null);
	let state = persisted && typeof persisted === 'object'
		? structuredClone(persisted)
		: defaultLifeState(now, { seed, dayKey: dk });

	if (state.dayKey !== dk || !state.schedule) {
		const wakeHist = db ? getKv(db, WAKE_HISTORY_KV, []) : [];
		state.schedule = computeCircadianWindow({ dayKey: dk, seed, wakeHistoryMin: wakeHist });
		state.dayKey = dk;
	}

	const tickSeed = dateSeed(dk, (Number(seed) || 42) + Number(state.tickCount || 0) * 13);
	const rng = mulberry32(tickSeed);

	// 1. Token 血糖代谢
	const metabolism = evaluateTokenMetabolism({ db, dayKey: dk, dailyBudgetTokens, spentTokens });

	// 2. 睡压与睡眠状态 + 持久生理耦合
	const sleepStep = stepSleepPressure(state, {
		dtMinutes,
		minutesOfDay: parts.minutes,
		schedule: state.schedule,
		overdraftSleep: metabolism.forceSleep
	});
	const body = bodyEngine || (db ? new BodyEngine(db, { now: () => now }) : new BodyEngine(null, { now: () => now }));
	let bodyState = body.step({
		now,
		sleepPressure: sleepStep.sleepPressure,
		isAsleep: sleepStep.isAsleep,
		hour: parts.hour
	});

	if (sleepStep.wokeUp && db) {
		const hist = getKv(db, WAKE_HISTORY_KV, []);
		const nextHist = [...(Array.isArray(hist) ? hist : []), parts.minutes].slice(-7);
		setKv(db, WAKE_HISTORY_KV, nextHist, now);
	}

	// 3. 疲劳与拖延中断 + 心流演化
	let abandoned = { abandoned: false, traceText: '' };
	let flow = state.flow || stepFlowState(null);
	if (sleepStep.isAsleep || fleetingThought(flow)) {
		flow = stepFlowState(null);
	} else {
		abandoned = evaluateProcrastinationOrAbandon({
			db,
			activeTask: flow.active ? flow : null,
			energy: bodyState.energy,
			sleepPressure: sleepStep.sleepPressure,
			now
		});
		flow = abandoned.abandoned
			? { ...stepFlowState(null), stoppedReason: 'abandoned_fatigue' }
			: stepFlowState(flow, { dtMinutes, sleepPressure: sleepStep.sleepPressure });
	}

	// 4. DMN 默认模式网络（严格只在 idle > 90s 且无活跃任务且未睡时蓄能）
	const idleMs = Math.max(0, now - Number(state.lastChatAt || (now - 180_000)));
	const dmnRes = stepDmn({
		db,
		prevCharge: state.dmnCharge,
		idleMs,
		hasActiveTask: Boolean(flow.active),
		isAsleep: sleepStep.isAsleep,
		dtMinutes,
		hour: parts.hour,
		now,
		config: cognitionLoopConfig
	});

	// 5. 若清醒且无活跃心流：加载加权事件池并在竞争网络中决出是否行动（40%-70% 空闲退出）
	let competition = { acted: false, reason: sleepStep.isAsleep ? 'sleeping' : (flow.active ? 'in_flow' : 'pending') };
	let draftResult = null;
	let consolidated = null;
	let recordedEvent = null;

	if (!sleepStep.isAsleep && !flow.active) {
		const drives = { ...state.drives, sleepPressure: sleepStep.sleepPressure };
		// 仅对已被记挂过至少一次（有 curiosity 记录）的喜好启动多阶段追求弧：先有念头，再真正动手推进
		if (db) {
			try {
				const pondered = db.prepare(`
					SELECT p.topic, p.reason FROM preference_ledger p
					WHERE p.polarity = 'like' AND p.updated_at <= ? AND p.origin <> 'memory_reflect'
					  AND NOT EXISTS (SELECT 1 FROM pursuit_arcs a WHERE a.owner_id = 'user:master' AND a.topic = p.topic
					    AND (a.stage IN ('spark','prepare','attempt','friction') OR p.origin = 'pursuit_complete'
					         OR a.last_step_at >= p.updated_at))
					  AND EXISTS (SELECT 1 FROM life_events e
					    WHERE e.witnessed = 1 AND e.created_at BETWEEN p.updated_at AND ? AND (
							(e.kind = 'curiosity' AND e.source = 'db:preference_ledger:' || p.id AND e.slot = 'pref:' || p.topic)
							OR (e.kind = 'routine' AND e.source = 'life_pool:routine:routine_puzzle' AND p.topic LIKE '%拼图%')
						))
					ORDER BY p.strength DESC, p.updated_at DESC LIMIT 3
				`).all(now, now);
				for (const p of pondered) {
					ensurePursuitForInterest(db, { ownerId: 'user:master', topic: p.topic, reason: p.reason || '', realityMode: 'room_imaginal', now });
				}
			} catch { /* ignore */ }
		}
		const candidates = loadWeightedEventPool({
			db,
			dayKey: dk,
			recentTopic: state.lastActionTitle || '',
			drives,
			moodPct,
			now,
			limit: 10,
			includePursuits: true
		});
		// 饭点只降低候选门槛，不触发定时喂食。手动进食与自动进食共用冷却。
		const mealTime = (parts.hour >= 7 && parts.hour < 10) || (parts.hour >= 11 && parts.hour < 14)
			|| (parts.hour >= 17 && parts.hour < 20);
		if (db && bodyState.hunger >= (mealTime ? 0.55 : 0.72)
			&& now - bodyState.last_meal_at >= 3 * 3600_000) {
			candidates.unshift({
				id: `meal_${dk}`, kind: 'routine', slot: 'meal', source: 'life:meal',
				title: '停下来吃了顿饭', score: bodyState.hunger
			});
		}
		competition = competeAction({
			candidates,
			drives,
			energy: bodyState.energy,
			metabolismTier: metabolism.tier,
			rand: rng
		});
		if (competition.acted && competition.winner) {
			const w = competition.winner;
			const meal = w.source === 'life:meal';
			// 想到爱好会留下记忆、消耗好奇心，但不占用下一次做事或吃饭的机会。
			const thought = fleetingThought(w);
			const settledPursuitGap = w.kind === 'pursuit' && dtMinutes >= 75;
			flow = meal || thought || settledPursuitGap
				? stepFlowState(null)
				: stepFlowState(null, { dtMinutes, sleepPressure: sleepStep.sleepPressure, newAction: w });
			state.lastActionTitle = w.title;
			if (db) {
				const evId = `lev_${randomUUID()}`;
				const beforeEnergy = bodyState.energy;
				let eventTitle = w.title;
				let eventDetail = w.detail || w.title;
				if (meal) bodyState = body.recordMeal({ note: w.title, now });
				if (w.kind === 'pursuit' && w.arcId) {
					const adv = advancePursuitStep(db, { arcId: w.arcId, dayKey: dk, now });
					if (adv?.step?.summary) {
						eventTitle = adv.step.summary;
						eventDetail = `【${adv.arc.title} · ${Math.round(adv.step.progress_after)}%】${adv.step.summary}`;
					}
				}
				db.prepare(`
					INSERT INTO life_events (id, day_key, kind, title, detail, witnessed, source, slot, duration_min, energy_delta, mood_delta, shared, seed, created_at)
					VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 0.02, 0, ?, ?)
				`).run(evId, dk, w.kind, eventTitle, eventDetail, w.source || 'tick', w.slot || '', thought ? 0 : dtMinutes,
					meal ? bodyState.energy - beforeEnergy : thought ? 0 : -0.03, tickSeed, now);
				recordedEvent = { id: evId, title: eventTitle, kind: w.kind, source: w.source, witnessed: true };

				if (w.kind === 'private_log') {
					recordPrivateEvent(db, {
						dayKey: dk,
						kind: 'private_log',
						content: w.detail || w.title,
						fragmentHint: w.title,
						moodTint: moodPct >= 65 ? '挺松弛' : '安静',
						now
					});
				} else if (w.kind === 'social') {
					draftResult = enqueueShareDraft(db, {
						dayKey: dk,
						sourceEventId: evId,
						topic: w.slot || w.title,
						draftText: w.title,
						now
					});
				}
			}
		}
	}

	if (sleepStep.fellAsleep && db) {
		db.prepare(`
			INSERT INTO life_events (id, day_key, kind, title, detail, witnessed, source, slot, duration_min, energy_delta, mood_delta, shared, seed, created_at)
			VALUES (?, ?, 'sleep', '犯困去睡了', '睡压达阈值自然入睡', 1, 'life:sleep', 'sleep', ?, 0.1, 0, 0, ?, ?)
		`).run(`lev_${randomUUID()}`, dk, dtMinutes, tickSeed, now);
		// 入睡事件按钟表落盘，过零点才睡时收的是昨天的尾，不能占掉今晚的日记。
		const reviewDay = parts.hour < 6 ? beijingDateParts(now - 86_400_000).dayKey : dk;
		if (reviewDay === dk || db.prepare('SELECT 1 FROM life_events WHERE day_key = ? LIMIT 1').get(reviewDay)) {
			consolidated = runSleepConsolidation({ db, affectEngine, dayKey: reviewDay, now });
		}
	}

	// 6. 更新驱动力账本与持久化
	const nextDrives = updateDrives(state.drives, {
		dtMinutes,
		sleepPressure: sleepStep.sleepPressure,
		isAsleep: sleepStep.isAsleep,
		tension,
		actedKind: competition.winner?.slot === 'meal' ? 'meal' : (competition.winner?.kind || 'idle')
	});

	const nextState = {
		...state,
		dayKey: dk,
		seed,
		isAsleep: sleepStep.isAsleep,
		sleepPressure: sleepStep.sleepPressure,
		sleepDebt: sleepStep.sleepDebt,
		dmnCharge: dmnRes.charge,
		drives: nextDrives,
		flow,
		metabolism,
		body: bodyState,
		lastTickAt: now,
		tickCount: Number(state.tickCount || 0) + 1
	};

	if (db && !stateOverride) {
		setKv(db, LIFE_STATE_KV, nextState, now);
	}

	return {
		state: nextState,
		sleepStep,
		dmn: dmnRes,
		abandoned,
		competition,
		recordedEvent,
		draftResult,
		consolidated
	};
}
