/**
 * scheduler.js —— 主动唤醒闹钟与静默退避调度器（融合 dsh-proactive 与 dsh-heartbeat）。
 *
 * 保护机制：
 * 1. 静默期（quietHours）与每日主动开口上限（dailyCap）；
 * 2. 随机物理抖动（jitterMs），避免整点机械发消息触碰 QQ 风控；
 * 3. 冷场退避硬停止：连续 unansweredCount >= maxUnansweredBackoff 时自动暂停闹钟，直到用户再次回复才复位。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';
import { markLoopBroached, mentionsLoop, pickDueOpenLoop } from '../memory/open-loops.js';
import { dateKeyOf } from '../models/router.js';
import { checkShareGate } from '../life/draftbox.js';

export function computeAttentionScore({
	hoursIdle = 0,
	hasDueOpenLoop = false,
	initiativeBias = 1.0,
	relationStage = 'close'
} = {}) {
	const stageBonus = relationStage === 'close' ? 0.2 : (relationStage === 'friend' ? 0.1 : 0);
	const idleFactor = Math.min(0.45, Math.max(0, Number(hoursIdle) || 0) / 16);
	const loopBonus = hasDueOpenLoop ? 0.25 : 0;
	const moodFactor = Math.max(0.25, Math.min(1.8, Number(initiativeBias) || 1.0));
	return Number(Math.max(0, Math.min(1, (0.2 + stageBonus + idleFactor + loopBonus) * Math.min(1.2, moodFactor * 0.85))).toFixed(3));
}

export class ProactiveScheduler {
	#ticking = false;

	constructor({
		db,
		getConfig,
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
		this.onWake = onWake;
		this.onShareDraft = onShareDraft;
		this.getInitiativeBias = getInitiativeBias;
		this.isConservativeMode = isConservativeMode;
		this.now = now;
		this.random = random;
		this.log = log;
		this.timer = null;
	}

	scheduleAlarm({
		ownerId = 'user:master',
		channelId = 'dsh:main',
		title,
		prompt,
		kind = 'once', // 'once' | 'daily' | 'interval'
		nextAt = this.now() + 60_000,
		intervalMs = 0,
		jitterMs = 120_000
	}) {
		const id = randomUUID();
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO proactive_alarms (
				id, owner_id, channel_id, title, prompt, kind, next_at, interval_ms, jitter_ms, status, unanswered_count, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)
		`).run(
			id, String(ownerId), String(channelId), String(title || '主动提醒').slice(0, 80),
			String(prompt || title || ''), ['once', 'daily', 'interval'].includes(kind) ? kind : 'once',
			Number(nextAt), Number(intervalMs) || 0, Math.max(0, Number(jitterMs) || 0), ts, ts
		);
		return { id };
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
		return this.db.prepare("UPDATE proactive_alarms SET status = 'cancelled', updated_at = ? WHERE id = ?").run(this.now(), String(id)).changes > 0;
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
		if (cfg.enabled !== true) return { skipped: 'disabled', triggered: 0 };
		if (this.isQuietHour()) return { skipped: 'quiet_hours', triggered: 0 };

		const dailyCap = Math.max(1, Number(cfg.dailyCap ?? 3));
		const maxBackoff = Math.max(1, Number(cfg.maxUnansweredBackoff ?? 2));
		const ts = this.now();
		const due = this.db.prepare("SELECT * FROM proactive_alarms WHERE status = 'active' AND next_at <= ? ORDER BY next_at ASC LIMIT 8").all(ts);

		let triggered = 0;
		const bias = typeof this.getInitiativeBias === 'function' ? Number(this.getInitiativeBias()) : 1.0;
		const lifeCfg = this.getConfig?.()?.life ?? {};
		const conservative = Boolean(lifeCfg.conservativeAutoDegrade !== false && typeof this.isConservativeMode === 'function' && this.isConservativeMode());
		for (const alarm of due) {
			if (this.dailySentCount() >= dailyCap) {
				break;
			}
			if (conservative && alarm.kind === 'interval') {
				continue;
			}
			if (alarm.kind === 'interval' && Number.isFinite(bias) && bias < 0.35) {
				continue;
			}
			if (alarm.unanswered_count >= maxBackoff) {
				this.db.prepare("UPDATE proactive_alarms SET status = 'paused', updated_at = ? WHERE id = ?").run(ts, alarm.id);
				continue;
			}

			// 先用已有的暂停态认领，进程中断时不把结果未知的提醒自动重发。
			const claim = this.db.prepare("UPDATE proactive_alarms SET status = 'paused', updated_at = ? WHERE id = ? AND status = 'active' AND next_at = ?")
				.run(ts, alarm.id, alarm.next_at);
			if (!claim.changes) continue;

			let res;
			try {
				res = await this.onWake(alarm);
			} catch (err) {
				this.log('warn', `[fish-core] 主动唤醒执行失败 (${alarm.id}): ${err?.message ?? err}`);
			}
			triggered += 1;
			if (this.db.isOpen === false) return { skipped: 'closed', triggered };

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

			const nextUnanswered = delivered ? alarm.unanswered_count + 1 : alarm.unanswered_count;
			if (alarm.kind === 'once') {
				this.db.prepare("UPDATE proactive_alarms SET status = 'done', unanswered_count = ?, updated_at = ? WHERE id = ? AND status = 'paused'")
					.run(nextUnanswered, ts, alarm.id);
			} else {
				const baseInterval = alarm.kind === 'daily' ? 86_400_000 : Math.max(60_000, alarm.interval_ms || 3_600_000);
				const biasFactor = alarm.kind === 'interval' && Number.isFinite(bias) && bias > 0
					? Math.max(0.65, Math.min(1.8, 1 / Math.max(0.5, bias)))
					: 1.0;
				const baseStep = Math.round(baseInterval * biasFactor);
				const jitter = Math.floor(this.random() * Math.max(0, alarm.jitter_ms));
				const paused = nextUnanswered >= maxBackoff;
				this.db.prepare("UPDATE proactive_alarms SET next_at = ?, unanswered_count = ?, status = ?, updated_at = ? WHERE id = ? AND status <> 'cancelled'")
					.run(ts + baseStep + jitter, nextUnanswered, paused ? 'paused' : 'active', ts, alarm.id);
			}
		}

		let sharedDraftId = '';
		if (!conservative && this.dailySentCount() < dailyCap && typeof this.onShareDraft === 'function' && lifeCfg.shareDraftsEnabled !== false) {
			try {
				const gate = checkShareGate(this.db, { now: ts, rand: this.random });
				if (gate.allow) {
					// 旧草稿也要重新检查来源，按完整事件来源 ID 核对，不能凭截短的 slot 猜。
					const dueLoop = pickDueOpenLoop(this.db, { now: ts })?.loop;
					const draft = this.db.prepare(`
						SELECT d.*, e.source AS event_source FROM life_draftbox d
						LEFT JOIN life_events e ON e.id = d.source_event_id
						WHERE d.owner_id = 'user:master' AND d.status = 'ready'
						  AND ((d.topic NOT GLOB 'loop:*' AND COALESCE(e.source, '') NOT GLOB 'db:open_loops:*')
						       OR e.source = ?)
						ORDER BY d.created_at DESC LIMIT 1
					`).get(dueLoop ? `db:open_loops:${dueLoop.id}` : null);
					// 没有独立的发送中状态。先退出自动投递集，防止进程中断或回执未知时重复推送。
					if (draft && this.db.prepare("UPDATE life_draftbox SET status = 'dropped', updated_at = ? WHERE id = ? AND status = 'ready'").run(ts, draft.id).changes) {
						const sent = await this.onShareDraft(draft);
						if (this.db.isOpen === false) return { skipped: 'closed', triggered };
						if (sent?.delivered === true) {
							if (dueLoop && draft.event_source === `db:open_loops:${dueLoop.id}` &&
								mentionsLoop(dueLoop.topic, sent.sentTexts?.join('') ?? draft.draft_text)) {
								markLoopBroached(this.db, dueLoop.id, this.now(), dueLoop.due_at);
							}
							this.db.prepare("UPDATE life_draftbox SET status = 'sent', updated_at = ? WHERE id = ?").run(ts, draft.id);
							this.bumpDailySent();
							sharedDraftId = draft.id;
						} else if (sent?.reason === 'qq_master_unavailable' || /^(?:quiet_hours|user_rate_limit|global_rate_limit)$/.test(sent?.blockedReason || '')) {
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
