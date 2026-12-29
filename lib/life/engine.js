/**
 * engine.js —— 统一仿生自主生活与私生活调度引擎（插件原生运行 + 独立 fishd.mjs 共用）。
 */
import { releasePendingTrials } from './card-edition.js';
import { getKv, setKv } from '../memory/db.js';
import { dateKeyOf } from '../models/router.js';
import { BodyEngine } from '../persona/body.js';
import { buildPreGenerationConstraint, collectDayFactTriples } from './audit.js';
import { extractPrivateLeak } from './private.js';
import { replayDay } from './replay.js';
import { defaultLifeState, LIFE_STATE_KV, runLifeTick } from './tick.js';

export class BiomimeticLifeEngine {
	constructor({
		db = null,
		affectEngine = null,
		getConfig = () => ({}),
		now = () => Date.now(),
		log = () => {}
	} = {}) {
		this.db = db;
		this.affectEngine = affectEngine;
		this.bodyEngine = new BodyEngine(db, { now });
		this.getConfig = getConfig;
		this.now = now;
		this.log = log;
		this.timer = null;
	}

	loadState() {
		const ts = this.now();
		if (!this.db) return defaultLifeState(ts);
		return getKv(this.db, LIFE_STATE_KV, null) || defaultLifeState(ts);
	}

	noteUserInteraction(now = this.now()) {
		if (!this.db) return;
		const st = this.loadState();
		st.lastChatAt = now;
		setKv(this.db, LIFE_STATE_KV, st, now);
	}

	tick({ dtMinutes = 15, seed = 42, now = this.now() } = {}) {
		// 只有实时入口按已提交的时钟推进；首步和独立模拟保留指定步长。
		const state = this.loadState();
		if (state.tickCount > 0) {
			dtMinutes = (now - state.lastTickAt) / 60_000;
			if (dtMinutes <= 0) {
				const { sleepPressure, isAsleep, sleepDebt } = state;
				return {
					state,
					sleepStep: { sleepPressure, isAsleep, sleepDebt, fellAsleep: false, wokeUp: false },
					dmn: { charge: state.dmnCharge, fired: false, reason: 'no_elapsed_time', thought: '' },
					abandoned: { abandoned: false, traceText: '' },
					competition: { acted: false, reason: 'no_elapsed_time' },
					recordedEvent: null,
					draftResult: null,
					consolidated: null
				};
			}
		}
		let moodPct = 60;
		let tension = 0;
		if (this.affectEngine) {
			try {
				const st = typeof this.affectEngine.peekStateAt === 'function'
					? this.affectEngine.peekStateAt('user:master', now)
					: this.affectEngine.loadState('user:master');
				moodPct = Number(st.moodPct ?? 60);
				tension = Number(st.tension ?? 0);
			} catch { /* ignore */ }
		}
		const config = this.getConfig?.();
		// 原有手动演练可继续运行，但关闭生活后不得采纳待试建议。
		if (config?.life?.enabled === false && this.db) releasePendingTrials(this.db, now);
		return runLifeTick({
			db: this.db,
			affectEngine: this.affectEngine,
			bodyEngine: this.bodyEngine,
			now,
			dtMinutes,
			seed,
			moodPct,
			tension,
			cognitionLoopConfig: config?.cognitionLoop || {}
		});
	}

	status() {
		const ts = this.now();
		const dk = dateKeyOf(ts);
		const st = this.loadState();
		const body = this.bodyEngine.getState({ now: ts });
		let eventsToday = [];
		let draftCounts = {};
		let privateCount = 0;
		if (this.db) {
			try {
				eventsToday = this.db.prepare('SELECT id, kind, title, witnessed, source, slot, created_at FROM life_events WHERE day_key = ? ORDER BY created_at DESC LIMIT 12').all(dk);
				for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM life_draftbox GROUP BY status').all()) {
					draftCounts[r.status] = Number(r.n);
				}
				privateCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM private_events WHERE day_key = ?').get(dk)?.n ?? 0);
			} catch { /* ignore */ }
		}
		return {
			dayKey: dk,
			isAsleep: Boolean(st.isAsleep),
			sleepPressure: Number(st.sleepPressure ?? 0.15),
			sleepDebt: Number(st.sleepDebt ?? 0),
			dmnCharge: Number(st.dmnCharge ?? 0),
			drives: st.drives ?? {},
			flow: st.flow ?? {},
			metabolism: st.metabolism ?? {},
			schedule: st.schedule ?? {},
			tickCount: Number(st.tickCount || 0),
			body,
			eventsToday,
			draftCounts,
			privateCount
		};
	}

	buildContextHint({ dayKey = dateKeyOf(this.now()), isGroup = false } = {}) {
		if (isGroup || !this.db) return '';
		const through = this.now();
		const triples = collectDayFactTriples(this.db, { dayKey, through });
		const factStr = buildPreGenerationConstraint(triples);
		const priv = extractPrivateLeak(this.db, { dayKey, limit: 1, through });
		const parts = [factStr, priv.hint].filter(Boolean);
		return parts.join('\n');
	}

	replay({ dayKey = dateKeyOf(this.now()), seed = 42, stepMin = 15 } = {}) {
		return replayDay({ db: this.db, dayKey, seed, stepMin });
	}

	startLoop(intervalMs = 15 * 60_000, allowed = () => true) {
		this.stopLoop();
		const ms = Math.max(10_000, Number(intervalMs) || 15 * 60_000);
		const timer = this.timer = setInterval(() => {
			if (timer !== this.timer || !allowed()) return;
			try { this.tick({ dtMinutes: ms / 60_000 }); } catch (err) {
				this.log('warn', `[fish-core] 仿生生活节律 tick 异常: ${err?.message ?? err}`);
			}
		}, ms);
		this.timer.unref?.();
	}

	stopLoop() {
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = null;
		if (this.db?.isOpen && this.getConfig?.()?.life?.enabled === false) releasePendingTrials(this.db, this.now());
	}
}
