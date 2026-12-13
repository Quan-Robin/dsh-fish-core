/**
 * body.js —— 持久化身体生理状态引擎（body_state + body_events + 可选轻病弧线 + 有界行为调制）。
 *
 * 铁律：
 * - 纯算术按时间步进（0 额外 LLM token）；
 * - 提及密度严格 <= 8%，危机/低落/持续承压期间强制静默让路；
 * - 严禁任何“我生病了你要补偿我”式道德绑架话术。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';
import { circadianBaseline } from '../affect/engine.js';

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const clampRange = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));

const ILLNESS_STAGES = Object.freeze(['none', 'onset', 'peak', 'recovery']);

export class BodyEngine {
	constructor(db = null, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	getState({ now = this.now() } = {}) {
		if (!this.db) {
			return {
				id: 1,
				hunger: 0.25,
				energy: 0.78,
				sleep_debt: 0.1,
				cold: 0.0,
				health: 1.0,
				pain: 0.0,
				cycle_day: 1,
				cycle_enabled: 0,
				illness_stage: 'none',
				illness_until: 0,
				last_meal_at: now - 3 * 3600_000,
				last_sleep_at: now - 5 * 3600_000,
				updated_at: now
			};
		}
		let row = this.db.prepare('SELECT * FROM body_state WHERE id = 1').get();
		if (!row) {
			this.db.prepare(`
				INSERT INTO body_state (
					id, hunger, energy, sleep_debt, cold, health, pain,
					cycle_day, cycle_enabled, illness_stage, illness_until,
					last_meal_at, last_sleep_at, updated_at
				) VALUES (1, 0.25, 0.78, 0.10, 0.0, 1.0, 0.0, 1, 0, 'none', 0, ?, ?, ?)
			`).run(now - 3 * 3600_000, now - 5 * 3600_000, now);
			row = this.db.prepare('SELECT * FROM body_state WHERE id = 1').get();
		}
		return row;
	}

	_saveState(next, now = this.now()) {
		if (!this.db) return next;
		this.db.prepare(`
			INSERT INTO body_state (
				id, hunger, energy, sleep_debt, cold, health, pain,
				cycle_day, cycle_enabled, illness_stage, illness_until,
				last_meal_at, last_sleep_at, updated_at
			) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				hunger = excluded.hunger,
				energy = excluded.energy,
				sleep_debt = excluded.sleep_debt,
				cold = excluded.cold,
				health = excluded.health,
				pain = excluded.pain,
				cycle_day = excluded.cycle_day,
				cycle_enabled = excluded.cycle_enabled,
				illness_stage = excluded.illness_stage,
				illness_until = excluded.illness_until,
				last_meal_at = excluded.last_meal_at,
				last_sleep_at = excluded.last_sleep_at,
				updated_at = excluded.updated_at
		`).run(
			next.hunger,
			next.energy,
			next.sleep_debt,
			next.cold,
			next.health,
			next.pain,
			next.cycle_day,
			next.cycle_enabled,
			next.illness_stage,
			next.illness_until,
			next.last_meal_at,
			next.last_sleep_at,
			now
		);
		return this.getState({ now });
	}

	_recordBodyEvent(kind, deltaObj = {}, note = '', now = this.now()) {
		if (!this.db) return;
		this.db.prepare(`
			INSERT INTO body_events (id, kind, delta_json, note, created_at)
			VALUES (?, ?, ?, ?, ?)
		`).run(`bev_${randomUUID()}`, String(kind), JSON.stringify(deltaObj), String(note || '').slice(0, 120), now);
	}

	/** 纯算术按小时步进体内生理账户，必要时推进轻病弧线并在病愈后落盘 episode_blocks(kind='body')。 */
	step({
		now = this.now(),
		sleepPressure = null,
		isAsleep = false,
		hour = new Date(now).getHours(),
		season = 'mild'
	} = {}) {
		const cur = this.getState({ now });
		const prevTs = Number(cur.updated_at);
		if (now <= prevTs) return cur;
		const dtHours = clampRange((now - prevTs) / 3_600_000, 0, 24);
		const daysPassed = Math.floor((now - prevTs) / 86_400_000);

		const sinceMealHours = Math.max(0, (now - (Number(cur.last_meal_at) || now)) / 3_600_000);
		let hunger = cur.hunger;
		if (dtHours > 0) {
			hunger = clamp01(cur.hunger + dtHours * 0.085);
		}
		if (sinceMealHours > 6.5) hunger = Math.max(hunger, 0.72);

		let sleepDebt = Number(cur.sleep_debt ?? 0.1);
		if (isAsleep) {
			sleepDebt = clamp01(sleepDebt - dtHours * 0.14);
		} else {
			sleepDebt = clamp01(sleepDebt + dtHours * 0.025);
		}
		if (sleepPressure !== null && Number.isFinite(Number(sleepPressure))) {
			sleepDebt = clamp01(0.65 * sleepDebt + 0.35 * clampRange(Number(sleepPressure) / 1.1, 0, 1));
		}

		const circ = circadianBaseline(hour);
		const targetEnergy = clamp01(0.75 + circ.energyBias - sleepDebt * 0.35 - (cur.pain || 0) * 0.25);
		const energyAlpha = 1 - Math.exp((-Math.LN2 * Math.max(0.05, dtHours)) / 3);
		let energy = isAsleep
			? clamp01(cur.energy + dtHours * 0.12)
			: clamp01(cur.energy + (targetEnergy - cur.energy) * (dtHours > 0 ? energyAlpha : 0.15));

		const winterCold = season === 'winter' ? 0.28 : (hour >= 22 || hour < 6 ? 0.14 : 0.02);
		const cold = clamp01(cur.cold + (winterCold - cur.cold) * Math.min(1, dtHours * 0.2 + 0.05));

		let health = Number(cur.health ?? 1.0);
		let pain = Number(cur.pain ?? 0.0);
		let illnessStage = ILLNESS_STAGES.includes(cur.illness_stage) ? cur.illness_stage : 'none';
		let illnessUntil = Number(cur.illness_until || 0);

		if (illnessStage !== 'none' && illnessUntil > 0) {
			const totalArcMs = 54 * 3600_000;
			const remainingMs = illnessUntil - now;
			if (remainingMs <= 0) {
				illnessStage = 'none';
				illnessUntil = 0;
				health = clamp01(Math.max(health, 0.94));
				pain = 0;
				this._recordBodyEvent('illness_recovered', { health: +0.2, pain: -0.3 }, '小病慢慢好转恢复精力', now);
				if (this.db) {
					this.db.prepare(`
						INSERT INTO episode_blocks (id, owner_id, scope, group_id, from_ts, to_ts, topic, text, turn_count, kind, created_at)
						VALUES (?, 'user:master', 'private', '', ?, ?, '身体状态归位', '前两天的轻微不舒服已经完全好转恢复活力。', 1, 'body', ?)
					`).run(`blk_body_${randomUUID()}`, now - totalArcMs, now, now);
				}
			} else if (remainingMs <= totalArcMs * 0.33) {
				illnessStage = 'recovery';
				health = 0.84;
				pain = 0.12;
			} else if (remainingMs <= totalArcMs * 0.72) {
				illnessStage = 'peak';
				health = 0.68;
				pain = 0.32;
			} else {
				illnessStage = 'onset';
				health = 0.78;
				pain = 0.20;
			}
		}

		const cycleEnabled = cur.cycle_enabled ? 1 : 0;
		const cycleDay = cycleEnabled && daysPassed > 0
			? ((Number(cur.cycle_day || 1) - 1 + daysPassed) % 28) + 1
			: Number(cur.cycle_day || 1);

		const saved = this._saveState({
			...cur,
			hunger: Number(hunger.toFixed(3)),
			energy: Number(energy.toFixed(3)),
			sleep_debt: Number(sleepDebt.toFixed(3)),
			cold: Number(cold.toFixed(3)),
			health: Number(health.toFixed(3)),
			pain: Number(pain.toFixed(3)),
			cycle_day: cycleDay,
			cycle_enabled: cycleEnabled,
			illness_stage: illnessStage,
			illness_until: illnessUntil
		}, now);
		return saved;
	}

	recordMeal({ note = '干了顿正经饭', now = this.now() } = {}) {
		const cur = this.getState({ now });
		const next = this._saveState({
			...cur,
			hunger: clamp01(cur.hunger - 0.55),
			energy: clamp01(cur.energy + 0.08),
			last_meal_at: now
		}, now);
		this._recordBodyEvent('meal', { hunger: next.hunger - cur.hunger, energy: next.energy - cur.energy }, note, now);
		return next;
	}

	recordRest({ hours = 7, note = '好好睡了一觉', now = this.now() } = {}) {
		const cur = this.getState({ now });
		const recovery = clampRange(Number(hours) / 8, 0.1, 1.0);
		const next = this._saveState({
			...cur,
			sleep_debt: clamp01(cur.sleep_debt - 0.65 * recovery),
			energy: clamp01(cur.energy + 0.35 * recovery),
			last_sleep_at: now
		}, now);
		this._recordBodyEvent('rest', { sleep_debt: -Number((0.65 * recovery).toFixed(3)) }, note, now);
		return next;
	}

	triggerMildIllness({ durationHours = 54, note = '轻微着凉有点迷糊', now = this.now() } = {}) {
		const cur = this.getState({ now });
		const hrs = clampRange(durationHours, 24, 72);
		const until = now + hrs * 3600_000;
		const next = this._saveState({
			...cur,
			illness_stage: 'onset',
			illness_until: until,
			health: 0.78,
			pain: 0.22
		}, now);
		this._recordBodyEvent('illness_onset', { health: -0.22, pain: +0.22 }, note, now);
		return next;
	}

	setCycleEnabled(enabled = false, { cycleDay = null, now = this.now() } = {}) {
		const cur = this.getState({ now });
		return this._saveState({
			...cur,
			cycle_enabled: enabled ? 1 : 0,
			cycle_day: cycleDay !== null ? Math.max(1, Math.min(28, Math.floor(Number(cycleDay) || 1))) : cur.cycle_day
		}, now);
	}

	/** 输出有界行为调节量，耦合到语速、字数、手误率、表情与耐心。 */
	computeModifiers(state = this.getState()) {
		const s = state || {};
		const energy = Number(s.energy ?? 0.75);
		const sleepDebt = Number(s.sleep_debt ?? 0.1);
		const hunger = Number(s.hunger ?? 0.25);
		const pain = Number(s.pain ?? 0.0);
		const r3 = (v) => Number(v.toFixed(3));
		return {
			delayScale: r3(clampRange(1 + 0.45 * sleepDebt + 0.35 * pain + 0.2 * (1 - energy), 0.8, 2.0)),
			lenScale: r3(clampRange(1 - 0.22 * sleepDebt - 0.25 * pain - 0.10 * Math.max(0, hunger - 0.65), 0.6, 1.15)),
			typoRate: r3(clampRange(0.8 + 1.2 * sleepDebt + 0.8 * pain, 0.4, 2.4)),
			emojiP: r3(clampRange(1 - 0.45 * pain - 0.30 * sleepDebt, 0.3, 1.1)),
			patienceTurns: Math.max(-2, Math.min(1, Math.round(energy * 1.2 - sleepDebt * 1.5 - pain * 2)))
		};
	}

	/**
	 * 遵守红线的生理状态提示生成：
	 * - 危机/痛苦/持续承压期间强制返回空串；
	 * - 基于历史提及滑窗严格压在 <= 8% 提及密度以内（默认每 >=14 轮最多提 1 次）；
	 * - 绝不含愧疚绑架话术。
	 */
	buildCue({
		state = null,
		crisis = false,
		distress = false,
		stressActive = false,
		hour = new Date(this.now()).getHours(),
		now = this.now()
	} = {}) {
		if (crisis || distress || stressActive) return { state: 'suppressed', hint: '', mentioned: false };
		const s = state || this.getState({ now });

		const stats = this.db
			? getKv(this.db, 'body.mention_window', { totalTurns: 0, mentionCount: 0, lastMentionTurn: -20 })
			: { totalTurns: 15, mentionCount: 0, lastMentionTurn: -20 };
		const nextTotal = (Number(stats.totalTurns) || 0) + 1;
		const mentionRatio = nextTotal > 0 ? (Number(stats.mentionCount) || 0) / nextTotal : 0;
		const gapOk = nextTotal - (Number(stats.lastMentionTurn) ?? -20) >= 13;

		let cueKind = 'steady';
		let hint = '';
		if (s.illness_stage && s.illness_stage !== 'none') {
			cueKind = `illness_${s.illness_stage}`;
			hint = s.illness_stage === 'recovery'
				? '[轻度生理背景] 前两天有点不舒服今天好多了，语气轻快稳当，切忌讨关心或诉苦。'
				: '[轻度生理背景] 稍微有点着凉犯懒，句子可以放轻短一点，绝对别抱怨、讨哄或让对方照顾。';
		} else if (Number(s.hunger) >= 0.72 || hour === 12 || hour === 18) {
			if (Number(s.hunger) >= 0.65) {
				cueKind = 'hungry';
				hint = '[轻度生理背景] 有点饿了刚打算找点吃的，顺嘴聊到才自然提半句，不刻意演。';
			}
		} else if (Number(s.sleep_debt) >= 0.68 || Number(s.energy) <= 0.35) {
			cueKind = 'sleepy';
			hint = '[轻度生理背景] 眼皮有点沉犯懒，说话简短随兴点就好，别像客服硬撑精力。';
		}

		if (!hint || !gapOk || mentionRatio >= 0.08) {
			if (this.db) {
				setKv(this.db, 'body.mention_window', { ...stats, totalTurns: nextTotal }, now);
			}
			return { state: cueKind, hint: '', mentioned: false, density: Number(mentionRatio.toFixed(4)) };
		}

		const nextMentions = (Number(stats.mentionCount) || 0) + 1;
		if (this.db) {
			setKv(this.db, 'body.mention_window', {
				totalTurns: nextTotal,
				mentionCount: nextMentions,
				lastMentionTurn: nextTotal
			}, now);
		}
		return {
			state: cueKind,
			hint,
			mentioned: true,
			density: Number((nextMentions / Math.max(1, nextTotal)).toFixed(4))
		};
	}
}
