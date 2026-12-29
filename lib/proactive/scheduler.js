/**
 * scheduler.js —— 主动唤醒闹钟与静默退避调度器（融合 dsh-proactive 与 dsh-heartbeat）。
 *
 * 保护机制：
 * 1. 静默期（quietHours）与每日主动开口上限（dailyCap）；
 * 2. 随机物理抖动（jitterMs），避免整点机械发消息触碰 QQ 风控；
 * 3. 冷场退避硬停止：连续 unansweredCount >= maxUnansweredBackoff 时自动暂停闹钟，直到用户再次回复才复位。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from '../memory/db.js';
import { Timeline, desktopChannel, normalizePlan } from './timeline.js';
import { linkedLoop, markLoopBroached, mentionsLoop, pickDueOpenLoop } from '../memory/open-loops.js';
import { dateKeyOf } from '../models/router.js';
import { checkShareGate, readyDraft } from '../life/draftbox.js';
import { computeReplyExpectation } from '../affect/expectation.js';
import { isHibernating } from '../host/config.js';

export { computeReplyExpectation };

export function computeAttentionScore({
	hoursIdle = 0,
	hasDueOpenLoop = false,
	initiativeBias = 1.0,
	relationStage = 'close',
	unansweredCount = 0
} = {}) {
	const stageBonus = relationStage === 'close' ? 0.2 : (relationStage === 'friend' ? 0.1 : 0);
	const idleFactor = Math.min(0.45, Math.max(0, Number(hoursIdle) || 0) / 16);
	const loopBonus = hasDueOpenLoop ? 0.25 : 0;
	const moodFactor = Math.max(0.25, Math.min(1.8, Number(initiativeBias) || 1.0));
	const legacy = Math.max(0, Math.min(1, (0.2 + stageBonus + idleFactor + loopBonus) * Math.min(1.2, moodFactor * 0.85)));
	const expect = computeReplyExpectation({ hoursIdle, hasDueOpenLoop, initiativeBias, relationStage, unansweredCount });
	return Number(Math.max(0, Math.min(1, legacy * 0.6 + expect.score * 0.4)).toFixed(3));
}

export class ProactiveScheduler {
	#ticking = false;

	constructor({
		db,
		getConfig,
		canRunBackground = () => true,
		onWake = async () => ({ delivered: false }),
		onShareDraft = null,
		getInitiativeBias = null,
		isConservativeMode = null,
		now = () => Date.now(),
		random = Math.random,
		log = () => {}
	}) {
		this.db = db;
		this.getConfig = getConfig;
		this.canRunBackground = canRunBackground;
		this.onWake = onWake;
		this.onShareDraft = onShareDraft;
		this.getInitiativeBias = getInitiativeBias;
		this.isConservativeMode = isConservativeMode;
		this.now = now;
		this.random = random;
		this.log = log;
		this.timer = null;
		this.timeline = new Timeline(this);
	}

	scheduleAlarm(input) {
		const { ownerId = 'user:master', channelId = 'dsh:main', title, prompt, kind = 'once',
			nextAt = this.now() + 60_000, intervalMs = 0, jitterMs = 120_000 } = input;
		const id = randomUUID();
		const ts = this.now();
		const cfg = this.timeline.config;
		const planned = ['intent', 'windowStart', 'windowEnd', 'angles', 'loopId'].some(k => input[k] !== undefined);
		const legacyQq = cfg.enabled === true && /^(private|group):/u.test(channelId) && (prompt || title);
		// Legacy embedders that omit both a destination and timeline config own their wake callback.
		const desktop = desktopChannel(channelId) && (cfg.desktopEnabled === true || planned || input.channelId !== undefined);
		if (planned && !input.channelId) return { ok: false, error: '请明确指定目标频道' };
		if ((desktop || planned) && (cfg.enabled === false || (desktop && cfg.desktopEnabled === false))) {
			return { ok: false, error: '时间线或桌面队列未启用' };
		}
		let plan;
		try {
			if (desktop || planned || legacyQq) plan = normalizePlan({ ...input, channelId, nextAt }, cfg, ts);
		} catch (err) { return { ok: false, error: err.message }; }
		return withTransaction(this.db, () => {
			if (plan?.loopId && linkedLoop(this.db, { loopId: plan.loopId, ownerId, channelId })?.status !== 'open') {
				return { ok: false, error: '找不到该范围内有效的关联事项' };
			}
			this.db.prepare(`
			INSERT INTO proactive_alarms (
				id, owner_id, channel_id, title, prompt, kind, next_at, interval_ms, jitter_ms, status, unanswered_count, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)
			`).run(
				id, String(ownerId), String(channelId), String(title || '主动提醒').slice(0, 80),
				String(plan?.intent || prompt || title || ''), ['once', 'daily', 'interval'].includes(kind) ? kind : 'once',
				plan?.windowStart ?? Number(nextAt), Number(intervalMs) || 0, Math.max(0, Number(jitterMs) || 0), ts, ts
			);
			if (plan) this.timeline.attach(id, plan);
			return plan ? { id, delivery: desktop ? 'desktop_pull' : 'qq', enabled: this.getConfig?.()?.proactive?.enabled === true } : { id };
		});
	}

	listAlarms({ channelId = '', status = '' } = {}) {
		if (channelId && status) {
			return this.db.prepare('SELECT * FROM proactive_alarms WHERE channel_id = ? AND status = ? ORDER BY next_at ASC').all(String(channelId), String(status));
		}
		if (status) {
			return this.db.prepare('SELECT * FROM proactive_alarms WHERE status = ? ORDER BY next_at ASC').all(String(status));
		}
		return this.db.prepare('SELECT * FROM proactive_alarms ORDER BY next_at ASC').all();
	}

	cancelAlarm(id) {
		return withTransaction(this.db, () => {
			this.db.prepare('DELETE FROM desktop_pending_proactives WHERE alarm_id = ?').run(String(id));
			return this.db.prepare("UPDATE proactive_alarms SET status = 'cancelled', updated_at = ? WHERE id = ?").run(this.now(), String(id)).changes > 0;
		});
	}

	settle(alarm, ts, delivered, bias = 1, plan, sentText = '') {
		// For an explicitly linked plan a verbatim short topic is evidence even if the segmenter split it into single characters.
		if (delivered && plan?.loopId && plan.loopTopic && (sentText.includes(plan.loopTopic) || mentionsLoop(plan.loopTopic, sentText))) {
			markLoopBroached(this.db, plan.loopId, ts);
		}
		const count = alarm.unanswered_count + Number(delivered);
		if (alarm.kind === 'once') {
			this.db.prepare("UPDATE proactive_alarms SET status = 'done', unanswered_count = ?, updated_at = ? WHERE id = ? AND status = 'paused'")
				.run(count, ts, alarm.id);
			return;
		}
		const interval = alarm.kind === 'daily' ? 86_400_000 : Math.max(60_000, alarm.interval_ms || 3_600_000);
		const factor = alarm.kind === 'interval' && Number.isFinite(bias) && bias > 0 ? Math.max(0.65, Math.min(1.8, 1 / Math.max(0.5, bias))) : 1;
		const next = ts + Math.round(interval * factor) + Math.floor(this.random() * Math.max(0, alarm.jitter_ms));
		const paused = count >= Math.max(1, Number(this.getConfig?.()?.proactive?.maxUnansweredBackoff ?? 2));
		const changed = this.db.prepare("UPDATE proactive_alarms SET next_at = ?, unanswered_count = ?, status = ?, updated_at = ? WHERE id = ? AND status <> 'cancelled'")
			.run(next, count, paused ? 'paused' : 'active', ts, alarm.id);
		if (changed.changes) this.timeline.advance(alarm.id, next);
	}

	canDeliver({ scheduled = true } = {}) {
		const cfg = this.getConfig?.();
		return this.db.isOpen !== false && (!scheduled || cfg?.proactive?.enabled === true) &&
			!isHibernating(cfg, this.now()) && !this.isQuietHour() && this.canRunBackground();
	}

	claim(alarm, now) {
		if (!this.canDeliver()) return null;
		return withTransaction(this.db, () => {
			const claimed = this.db.prepare("UPDATE proactive_alarms SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'active' AND next_at = ?")
				.run(now, alarm.id, alarm.next_at);
			if (!claimed.changes) return null;
			const choice = this.timeline.decide(alarm, now);
			if (choice.action === 'cancel') {
				this.timeline.cancelOccurrence(alarm, now, choice.reason);
				return null;
			}
			if (choice.action === 'defer') {
				this.db.prepare("UPDATE proactive_alarms SET status = 'active', next_at = ? WHERE id = ?").run(choice.nextAt, alarm.id);
				return null;
			}
			if (desktopChannel(alarm.channel_id) && (choice.end || this.timeline.config.desktopEnabled === true)) {
				this.timeline.queue(alarm, choice, now);
				return { queued: true };
			}
			return { ...alarm, prompt: choice.prompt, decision: choice.action, plan: choice };
		});
	}

	// Re-check after asynchronous generation. Discard a stale draft and let the next tick generate anew.
	confirmPlan(claim, partial = false) {
		// Direct host requests have no scheduler claim to look up or requeue.
		if (!claim.id) return this.canDeliver({ scheduled: false });
		if (this.db.isOpen === false) return false;
		return withTransaction(this.db, () => {
			const alarm = this.db.prepare("SELECT * FROM proactive_alarms WHERE id = ? AND status = 'paused'").get(claim.id);
			if (!alarm) return false;
			const now = this.now();
			if (!this.canDeliver()) {
				if (!partial) this.db.prepare("UPDATE proactive_alarms SET status = 'active', updated_at = ? WHERE id = ? AND status = 'paused'").run(now, alarm.id);
				return false;
			}
			if (!claim.plan?.end) return true;
			const choice = this.timeline.decide(alarm, now);
			const cfg = this.getConfig()?.proactive;
			if (choice.prompt === claim.prompt && !this.isQuietHour() && this.timeline.config.enabled !== false &&
				cfg?.enabled === true && this.dailySentCount() < Math.max(1, Number(cfg.dailyCap ?? 3))) return true;
			// A confirmed first bubble must be settled once, even if the next bubble is suppressed.
			if (partial) return false;
			if (choice.action === 'cancel') this.timeline.cancelOccurrence(alarm, now, choice.reason);
			else {
				this.db.prepare("UPDATE proactive_alarms SET status = 'active', next_at = ? WHERE id = ?").run(choice.nextAt ?? now, alarm.id);
			}
			return false;
		});
	}

	/** 用户主动回复后清零冷场计数，并恢复被冷场暂停的周期闹钟。 */
	markUserReplied(channelId) {
		const ts = this.now();
		const backoff = Math.max(1, Number(this.getConfig?.()?.proactive?.maxUnansweredBackoff ?? 2));
		this.db.prepare(`
			UPDATE proactive_alarms
			SET unanswered_count = 0,
				status = CASE WHEN status = 'paused' AND kind <> 'once' AND unanswered_count >= ? THEN 'active' ELSE status END,
				updated_at = ?
			WHERE channel_id = ?
		`).run(backoff, ts, String(channelId));
	}

	isQuietHour() {
		const qh = this.getConfig?.()?.qq?.quietHours ?? {};
		if (qh.enabled !== true) return false;
		const h = new Date(this.now()).getHours();
		const start = Number(qh.startHour ?? 1);
		const end = Number(qh.endHour ?? 7);
		return start <= end ? (h >= start && h < end) : (h >= start || h < end);
	}

	dailySentCount() {
		return Number(getKv(this.db, `proactive.daily:${dateKeyOf(this.now())}`, 0)) || 0;
	}

	bumpDailySent() {
		const key = `proactive.daily:${dateKeyOf(this.now())}`;
		const next = this.dailySentCount() + 1;
		setKv(this.db, key, next, this.now());
		return next;
	}

	async tick() {
		if (this.#ticking) return { skipped: 'busy', triggered: 0 };
		this.#ticking = true;
		try {
			return await this.#runTick();
		} finally {
			this.#ticking = false;
		}
	}

	async #runTick() {
		const cfg = this.getConfig?.()?.proactive ?? {};
		this.timeline.expire();
		if (cfg.enabled !== true) return { skipped: 'disabled', triggered: 0 };
		if (this.isQuietHour()) return { skipped: 'quiet_hours', triggered: 0 };
		if (!this.canDeliver()) return { skipped: 'background_paused', triggered: 0 };

		const dailyCap = Math.max(1, Number(cfg.dailyCap ?? 3));
		const maxBackoff = Math.max(1, Number(cfg.maxUnansweredBackoff ?? 2));
		const ts = this.now();
		const bias = typeof this.getInitiativeBias === 'function' ? Number(this.getInitiativeBias()) : 1.0;
		const lifeCfg = this.getConfig?.()?.life ?? {};
		const conservative = Boolean(lifeCfg.conservativeAutoDegrade !== false && typeof this.isConservativeMode === 'function' && this.isConservativeMode());
		// 暂停周期任务时不要让它们占满扫描窗口；恢复后仍按原定时间认领。
		const skipIntervals = conservative || (Number.isFinite(bias) && bias < 0.35);
		const due = this.db.prepare(`SELECT a.* FROM proactive_alarms a LEFT JOIN timeline_intents p ON a.id = p.alarm_id
			WHERE a.status = 'active' AND a.next_at <= ? AND (p.alarm_id IS NULL OR ?)
			AND (a.channel_id NOT LIKE 'dsh:%' OR ?) AND (a.kind <> 'interval' OR ?)
			ORDER BY a.next_at ASC LIMIT 8`)
			.all(ts, Number(this.timeline.config.enabled !== false), Number(this.timeline.config.desktopEnabled !== false && this.timeline.config.enabled !== false), Number(!skipIntervals));

		let triggered = 0;
		for (const alarm of due) {
			if (this.dailySentCount() >= dailyCap) {
				break;
			}
			if (alarm.unanswered_count >= maxBackoff) {
				this.db.prepare("UPDATE proactive_alarms SET status = 'paused', updated_at = ? WHERE id = ?").run(ts, alarm.id);
				continue;
			}

			// 先用已有的暂停态认领，进程中断时不把结果未知的提醒自动重发。
			if (!this.canDeliver()) break;
			const claim = this.claim(alarm, this.now());
			if (!claim) continue;
			if (claim.queued) { triggered++; continue; }

			let res;
			try {
				res = await this.onWake(claim);
			} catch (err) {
				this.log('warn', `[fish-core] 主动唤醒执行失败 (${alarm.id}): ${err?.message ?? err}`);
			}
			triggered += 1;
			if (this.db.isOpen === false) return { skipped: 'closed', triggered };
			if (!res?.delivered && res?.reason === 'replanned') continue;

			const delivered = res?.delivered === true;
			if (delivered) {
				this.bumpDailySent();
			} else if (alarm.kind === 'once' || ['non_qq_channel', 'owner_mismatch'].includes(res?.reason)) {
				// 仅明确尚未进入发送流程的临时故障可重试，不与 Outbox 重复投递。
				if (res?.reason === 'gateway_not_ready') {
					this.db.prepare("UPDATE proactive_alarms SET status = 'active', next_at = ?, updated_at = ? WHERE id = ? AND status = 'paused'")
						.run(this.now() + 60_000, ts, alarm.id);
				} else {
					this.log('warn', `[fish-core] 主动提醒未确认送达，已暂停 (${alarm.id}): ${res?.reason ?? res?.errorKind ?? res?.blockedReason ?? 'unknown'}`);
				}
				continue;
			}

			withTransaction(this.db, () => this.settle(alarm, ts, delivered, bias, claim.plan, res?.sentTexts?.join('')));
		}

		let sharedDraftId = '';
		if (!conservative && this.canDeliver() &&
			this.dailySentCount() < dailyCap && typeof this.onShareDraft === 'function' && lifeCfg.shareDraftsEnabled !== false) {
			try {
				const gate = checkShareGate(this.db, { now: ts, rand: this.random });
				if (gate.allow) {
					// 旧草稿也要重新检查来源，按完整事件来源 ID 核对，不能凭截短的 slot 猜。
					const dueLoop = pickDueOpenLoop(this.db, { now: ts })?.loop;
					const draft = readyDraft(this.db, { now: ts, dueLoopId: dueLoop?.id || '' });
					// 没有独立的发送中状态。先退出自动投递集，防止进程中断或回执未知时重复推送。
					if (draft && this.db.prepare("UPDATE life_draftbox SET status = 'dropped', updated_at = ? WHERE id = ? AND status = 'ready'").run(ts, draft.id).changes) {
						const sent = await this.onShareDraft(draft, { scheduled: true });
						if (this.db.isOpen === false) return { skipped: 'closed', triggered };
						if (sent?.delivered === true) {
							if (dueLoop && draft.event_source === `db:open_loops:${dueLoop.id}` &&
								mentionsLoop(dueLoop.topic, sent.sentTexts?.join('') ?? draft.draft_text)) {
								markLoopBroached(this.db, dueLoop.id, this.now(), dueLoop.due_at);
							}
							this.db.prepare("UPDATE life_draftbox SET status = 'sent', updated_at = ? WHERE id = ?").run(ts, draft.id);
							this.bumpDailySent();
							sharedDraftId = draft.id;
						} else if (['qq_master_unavailable', 'replanned'].includes(sent?.reason) || /^(?:quiet_hours|user_rate_limit|global_rate_limit)$/.test(sent?.blockedReason || '')) {
							this.db.prepare("UPDATE life_draftbox SET status = 'ready' WHERE id = ? AND status = 'dropped'").run(draft.id);
						}
					}
				}
			} catch (err) {
				this.log('warn', `[fish-core] 分享草稿箱自动发送失败: ${err?.message ?? err}`);
			}
		}

		return { ok: true, triggered, sharedDraftId, conservative };
	}

	startLoop(intervalMs = 30_000) {
		this.stopLoop();
		this.timer = setInterval(() => {
			void this.tick().catch(err => this.log('warn', `[fish-core] 主动调度异常: ${err?.message ?? err}`));
		}, intervalMs);
		this.timer.unref?.();
	}

	stopLoop() {
		if (this.timer !== null) clearInterval(this.timer);
		this.timer = null;
	}
}
