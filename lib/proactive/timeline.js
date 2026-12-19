import { randomUUID } from 'node:crypto';
import { withTransaction } from '../memory/db.js';
import { followupBoundary, linkedLoop, mentionsLoop } from '../memory/open-loops.js';
import { declinesMemory } from '../memory/write-gate.js';

const HOUR = 3_600_000;
export const desktopChannel = id => typeof id === 'string' && /^dsh:[^:\s\0]{1,160}$/u.test(id);
const validChannel = id => desktopChannel(id) || typeof id === 'string' && /^(?:private|group):[^:\s\0]{1,160}$/u.test(id);
const validOwner = id => typeof id === 'string' && /^user:[^:\s\0]{1,160}$/u.test(id);
const instant = n => Number.isSafeInteger(n) && n >= 0;

export function normalizePlan(input, cfg, now) {
	const { channelId, ownerId = 'user:master', loopId = '', angles = [], windowStart = input.nextAt ?? now + 60_000,
		windowEnd = windowStart + (cfg.windowMs || HOUR) } = input;
	const raw = input.intent ?? input.prompt ?? input.title;
	const intent = typeof raw === 'string' ? raw.trim() : '';
	if (!validChannel(channelId) || !validOwner(ownerId)) throw new RangeError('请指定频道及对象');
	if (!intent || intent.length > 2000 || typeof loopId !== 'string' || loopId.length > 160 ||
		(input.title !== undefined && typeof input.title !== 'string')) throw new RangeError('无效意图或关联事项');
	if (!['once', 'daily', 'interval'].includes(input.kind ?? 'once') || !instant(input.jitterMs ?? 0) ||
		!instant(input.intervalMs ?? 0)) throw new RangeError('无效重复周期或抖动');
	if (!instant(windowStart) || !instant(windowEnd) || windowEnd <= windowStart || windowEnd <= now) throw new RangeError('无效时间窗');
	if (!Array.isArray(angles) || angles.length > 6 || !angles.every(a => typeof a === 'string' && a.trim() && a.length <= 160)) {
		throw new RangeError('备选角度须为不超过六个短句');
	}
	return { intent, angles, loopId, windowStart, windowEnd };
}

// No model or I/O here. A busy window must never turn into an out-of-window send.
export function replanTimeline(plan, { now, busyUntil = 0, closed = false, mood = 'neutral', recent = false }) {
	if (closed || now >= plan.windowEnd) return { action: 'cancel', reason: closed ? 'closed' : 'expired' };
	const nextAt = Math.max(plan.windowStart, busyUntil);
	if (nextAt >= plan.windowEnd) return { action: 'cancel', reason: 'no_window' };
	if (now < nextAt) return { action: 'defer', nextAt, reason: now < plan.windowStart ? 'early' : 'busy' };
	if ((mood !== 'neutral' || recent) && plan.angles?.length) {
		const angle = plan.angles[mood === 'distress' ? 0 : 1] || plan.angles[0];
		return { action: 'reframe', reason: mood === 'neutral' ? 'recent' : mood, prompt: `${plan.intent}\n切入角度：${angle}` };
	}
	return { action: 'deliver', reason: 'ready', prompt: plan.intent };
}

export class Timeline {
	#desktopTurns = new WeakMap();

	constructor(scheduler) {
		this.scheduler = scheduler;
		this.db = scheduler.db;
		this.now = scheduler.now;
	}

	get config() { return this.scheduler.getConfig?.()?.timeline ?? {}; }

	// rc.5 supplies the calling Agent to tool.execute. Keep only this turn's eligibility,
	// keyed by the actual Session object so a resumed agent cannot inherit an old turn.
	mountDesktop(ctx, sessions) {
		if (typeof ctx?.on !== 'function') return;
		const off = ctx.on('session/event', (session, event) => {
			if (!session?.id || typeof session !== 'object') return;
			if (event?.type === 'turn/start') { this.#desktopTurns.set(session, null); return; }
			if (event?.type === 'turn/end') { this.#desktopTurns.delete(session); return; }
			if (event?.type !== 'user/message' || !this.#desktopTurns.has(session)) return;
			const input = event.data?.message ?? event.data;
			if (input?.source?.kind !== 'user') return;
			const registered = sessions.get(session.id);
			const channelId = registered?.channel_id || `dsh:${session.id}`;
			if (!desktopChannel(channelId) || (registered && registered.owner_id !== 'user:master')) return;
			const text = Array.isArray(input.content) ? input.content.filter(p => p.type === 'text').map(p => p.text).join('\n') : input.content;
			if (typeof text !== 'string' || !text.trim()) return;
			const optOut = this.#desktopTurns.get(session)?.optOut || declinesMemory(text);
			this.#desktopTurns.set(session, { ownerId: 'user:master', scope: 'private', isMaster: true, channelId, optOut });
			this.scheduler.markUserReplied(channelId);
		});
		if (typeof off === 'function') ctx.effect?.(() => off, 'dsh-fish-core: desktop timeline');
	}

	desktopTurn(agent) {
		return agent?.session && agent.id === agent.session.id ? this.#desktopTurns.get(agent.session) : null;
	}

	attach(id, plan) {
		this.db.prepare(`INSERT INTO timeline_intents (alarm_id, intent, window_start, window_end, angles_json, loop_id)
			VALUES (?, ?, ?, ?, ?, ?)`).run(id, plan.intent, plan.windowStart, plan.windowEnd, JSON.stringify(plan.angles), plan.loopId);
	}

	cancel(id, ownerId = 'user:master') {
		return withTransaction(this.db, () => {
			const row = this.db.prepare(`SELECT a.* FROM proactive_alarms a JOIN timeline_intents p ON a.id = p.alarm_id
				WHERE a.id = ? AND a.owner_id = ? AND a.status IN ('active','paused')`).get(id, ownerId);
			if (!row) return false;
			this.cancelOccurrence(row, this.now(), 'cancelled');
			return true;
		});
	}

	list({ ownerId = 'user:master', channelId = '' } = {}) {
		return this.db.prepare(`SELECT a.id, a.channel_id AS channelId, a.title, a.status, a.next_at AS nextAt, p.intent,
			p.window_start AS windowStart, p.window_end AS windowEnd, p.angles_json, p.last_decision AS decision, p.reason,
			p.decided_at AS decidedAt, d.id IS NOT NULL AS pending
			FROM timeline_intents p JOIN proactive_alarms a ON a.id = p.alarm_id
			LEFT JOIN desktop_pending_proactives d ON d.alarm_id = a.id
			WHERE a.owner_id = ? AND (? = '' OR a.channel_id = ?) ORDER BY a.next_at LIMIT 200`)
			.all(ownerId, channelId, channelId).map(({ angles_json, ...row }) => ({ ...row, angles: JSON.parse(angles_json) }));
	}

	setSignal({ ownerId = 'user:master', channelId, busyUntil = 0, mood = 'neutral' }) {
		if (!validOwner(ownerId) || !validChannel(channelId) || !instant(busyUntil) || !['neutral', 'distress', 'celebrate'].includes(mood)) {
			throw new RangeError('无效时间线状态');
		}
		const now = this.now();
		withTransaction(this.db, () => {
			this.db.prepare(`INSERT INTO timeline_signals (owner_id, channel_id, busy_until, mood, updated_at) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(owner_id, channel_id) DO UPDATE SET busy_until=excluded.busy_until, mood=excluded.mood, updated_at=excluded.updated_at`)
				.run(ownerId, channelId, busyUntil, mood, now);
			// An earlier end of a busy period should wake the planner, not bypass the window or backoff.
			this.db.prepare(`UPDATE proactive_alarms SET next_at = ?, updated_at = ?
				WHERE owner_id = ? AND channel_id = ? AND status = 'active' AND next_at > ? AND id IN (
					SELECT alarm_id FROM timeline_intents WHERE last_decision = 'defer' AND reason = 'busy' AND window_start <= ?)`)
				.run(Math.max(now, busyUntil), now, ownerId, channelId, Math.max(now, busyUntil), now);
		});
	}

	decide(alarm, now) {
		const p = this.db.prepare('SELECT * FROM timeline_intents WHERE alarm_id = ?').get(alarm.id);
		if (!p) return { action: 'deliver', prompt: alarm.prompt };
		const cid = alarm.channel_id, owner = alarm.owner_id;
		const group = cid.startsWith('group:') ? cid.slice(6) : '';
		const loop = p.loop_id && linkedLoop(this.db, { loopId: p.loop_id, ownerId: owner, channelId: cid });
		const signal = this.db.prepare('SELECT * FROM timeline_signals WHERE owner_id = ? AND channel_id = ?').get(owner, cid);
		const events = this.db.prepare(`SELECT role, content, created_at FROM event_ledger WHERE owner_id = ? AND channel_id = ?
			AND role IN ('user','assistant') AND created_at BETWEEN ? AND ? ORDER BY created_at DESC, rowid DESC LIMIT 8`)
			.all(owner, cid, Math.max(alarm.created_at, now - HOUR), now);
		const last = events[0];
		const busyUntil = Math.max(signal?.busy_until || 0, last?.role === 'user' ? last.created_at + (this.config.idleMs ?? 90_000) : 0);
		const closed = Boolean(p.loop_id && (!loop || loop.status !== 'open' || loop.last_broached_at));
		const relevant = events.filter(e => e.role === 'user' && e.content !== '[本轮不记忆]' && !declinesMemory(e.content));
		const recent = relevant.some(e => mentionsLoop(p.intent, e.content));
		const declined = loop && relevant.some(e => {
			const boundary = followupBoundary(e.content);
			return boundary?.topic && mentionsLoop(loop.topic, boundary.topic);
		});
		const emotion = !group && this.db.prepare(`SELECT 1 FROM emotion_episodes
			WHERE owner_id = ? AND status IN ('open', 'broached')
				AND updated_at BETWEEN ? AND ?
				AND (
					(occ_emotion IN ('distress', 'fear', 'sadness', 'anger', 'crisis_calm') AND intensity >= 0.35)
					OR (felt_label IN ('protective', 'caring', 'empathetic', 'worried', 'crisis_calm') AND intensity >= 0.35)
				)
			LIMIT 1`)
			.get(owner, now - HOUR, now);
		const mood = signal && now - signal.updated_at < HOUR ? signal.mood : emotion ? 'distress' : 'neutral';
		const choice = replanTimeline({ intent: p.intent, windowStart: p.window_start, windowEnd: p.window_end,
			angles: JSON.parse(p.angles_json) }, { now, busyUntil, mood, recent, closed: closed || declined });
		this.db.prepare('UPDATE timeline_intents SET last_decision = ?, reason = ?, decided_at = ? WHERE alarm_id = ?')
			.run(choice.action, choice.reason, now, alarm.id);
		return { ...choice, end: p.window_end, loopId: p.loop_id, loopTopic: loop?.topic };
	}

	advance(id, nextAt) {
		this.db.prepare(`UPDATE timeline_intents SET window_end = ? + (window_end - window_start), window_start = ? WHERE alarm_id = ?`)
			.run(nextAt, nextAt, id);
	}

	// Paused while queued. Only a matched consume (not a poll) counts as a receipt.
	queue(alarm, choice, now) {
		const expires = Math.min(choice.end ?? Infinity, now + Math.max(1, Number(this.config.desktopTtlMs) || HOUR));
		this.db.prepare(`INSERT INTO desktop_pending_proactives (id, alarm_id, owner_id, channel_id, prompt, created_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), alarm.id, alarm.owner_id, alarm.channel_id, choice.prompt, now, expires);
	}

	expire(now = this.now(), desktopOnly = false) {
		return withTransaction(this.db, () => {
			const stale = this.db.prepare(`SELECT a.* FROM proactive_alarms a LEFT JOIN timeline_intents p ON a.id = p.alarm_id
				LEFT JOIN desktop_pending_proactives d ON a.id = d.alarm_id WHERE d.expires_at <= ? OR (? AND a.status = 'active' AND p.window_end <= ?)`)
				.all(now, Number(!desktopOnly), now);
			for (const alarm of stale) this.cancelOccurrence(alarm, now, 'expired');
			return stale.length;
		});
	}

	cancelOccurrence(alarm, now, reason) {
		this.db.prepare('DELETE FROM desktop_pending_proactives WHERE alarm_id = ?').run(alarm.id);
		this.db.prepare("UPDATE timeline_intents SET last_decision = 'cancel', reason = ?, decided_at = ? WHERE alarm_id = ?")
			.run(reason, now, alarm.id);
		if (alarm.kind !== 'once' && !['closed', 'cancelled'].includes(reason)) {
			this.scheduler.settle(alarm, now, false);
		} else this.scheduler.cancelAlarm(alarm.id);
	}

	// Recheck after polling as the user could have replied, cancelled, or become busy meanwhile.
	desktop({ ownerId = 'user:master', channelId, id = '', limit = 20 } = {}, consume = false) {
		if (!validOwner(ownerId) || !desktopChannel(channelId) || (consume && (typeof id !== 'string' || !id))) throw new RangeError('请指定桌面会话及有效回执');
		if (this.config.enabled === false || this.config.desktopEnabled === false) return [];
		const s = this.scheduler, now = this.now();
		return withTransaction(this.db, () => {
			this.expire(now, true);
			const cap = Math.max(1, Number(s.getConfig?.()?.proactive?.dailyCap ?? 3));
			const available = cap - s.dailySentCount();
			if (s.getConfig?.()?.proactive?.enabled !== true || s.isQuietHour() || available <= 0) return [];
			const rows = this.db.prepare(`SELECT a.*, d.id AS receipt, d.expires_at FROM desktop_pending_proactives d
				JOIN proactive_alarms a ON a.id = d.alarm_id AND a.status = 'paused'
				WHERE d.owner_id = ? AND d.channel_id = ? AND (? = '' OR d.id = ?) ORDER BY d.created_at, d.rowid LIMIT 100`)
				.all(ownerId, channelId, consume ? id : '', consume ? id : '');
			const items = [];
			for (const row of rows) {
				const choice = this.decide(row, now);
				if (choice.action === 'cancel') { this.cancelOccurrence(row, now, choice.reason); continue; }
				if (choice.action === 'defer') continue;
				if (consume) {
					if (!this.db.prepare('DELETE FROM desktop_pending_proactives WHERE id = ?').run(id).changes) continue;
					s.settle(row, now, true, 1, choice, choice.prompt);
					s.bumpDailySent();
				}
				items.push({ id: row.receipt, alarmId: row.id, channelId, title: row.title, prompt: choice.prompt,
					action: choice.action, expiresAt: row.expires_at });
				if (items.length >= Math.min(available, Math.max(1, Number(limit) || 20))) break;
			}
			return items;
		});
	}
}
