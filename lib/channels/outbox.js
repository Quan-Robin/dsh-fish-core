/**
 * outbox.js —— 崩溃安全 + 风控熔断感知的 QQ 持久重发队列。
 *
 * 与通用版本的关键差异（防封号强化）：
 * 1. flush 前必须检查 antiBan.isTripped()，熔断期间立刻冻结，绝不尝试重发；
 * 2. 启动时把上次崩溃遗留的 sending 状态收回为 unknown，永不重发未知结果消息；
 * 3. 只把 'retry'（本地 WS 未连接）入队，'risk_block' / 'permanent' / 'unknown' 一律不入队。
 */
import { classifySendError } from './anti-ban.js';

const BACKOFF_MS = [3000, 12_000, 35_000, 90_000];
const MAX_QUEUE = 200;

export class Outbox {
	constructor({ db, channel, antiBan, windowMs = () => 15 * 60_000, log = () => {}, now = () => Date.now(), onSent = () => {} }) {
		this.db = db;
		this.channel = channel;
		this.antiBan = antiBan;
		this.windowMs = windowMs;
		this.log = log;
		this.now = now;
		this.onSent = onSent;
		this.timer = null;
		this.stopped = false;

		// 恢复上次程序意外退出的 sending 条目 -> unknown（不可猜测是否送达）
		const res = db.prepare("UPDATE outbox SET status = 'unknown', last_error = ? WHERE status = 'sending'")
			.run('上次进程退出时处于发送中，结果未知，禁止自动重发');
		if (res.changes > 0) {
			this.log('warn', `[fish-core] Outbox 发现 ${res.changes} 条未确认发送记录，已标记 unknown 不重发`);
		}
	}

	size() {
		return Number(this.db.prepare("SELECT COUNT(*) AS n FROM outbox WHERE status = 'queued'").get().n);
	}

	enqueue({ channelId, targetId = '', segs, text = '', error = '' }) {
		if (this.antiBan?.isTripped?.()) {
			this.log('warn', '[fish-core] QQ 处于风控熔断状态，拒绝写入重发队列');
			return { queued: false, reason: 'circuit_breaker_tripped' };
		}
		const ts = this.now();
		const curSize = this.size();
		if (curSize >= MAX_QUEUE) {
			this.db.prepare("DELETE FROM outbox WHERE id IN (SELECT id FROM outbox WHERE status = 'queued' ORDER BY id LIMIT ?)")
				.run(curSize - MAX_QUEUE + 1);
		}
		const info = this.db.prepare(`
			INSERT INTO outbox (channel_id, target_id, segs_json, text, attempts, next_at, created_at, status, last_error)
			VALUES (?, ?, ?, ?, 0, ?, ?, 'queued', ?)
		`).run(String(channelId), String(targetId), JSON.stringify(segs), String(text), ts + BACKOFF_MS[0], ts, String(error));
		this.schedule(BACKOFF_MS[0]);
		return { queued: true, id: info.lastInsertRowid };
	}

	schedule(delayMs) {
		if (this.stopped) return;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.flush().catch((err) => this.log('warn', `[fish-core] Outbox flush 异常: ${err?.message ?? err}`));
		}, Math.max(0, delayMs));
		this.timer.unref?.();
	}

	stop() {
		this.stopped = true;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
	}

	async flush() {
		if (this.stopped) return { flushed: 0, frozen: false };
		if (this.antiBan?.isTripped?.()) {
			return { flushed: 0, frozen: true };
		}
		if (!this.channel?.connected) return { flushed: 0, offline: true };

		const ts = this.now();
		const maxAge = Math.max(60_000, Number(this.windowMs?.() ?? 15 * 60_000));
		const rows = this.db.prepare("SELECT * FROM outbox WHERE status = 'queued' AND next_at <= ? ORDER BY id LIMIT 20").all(ts);
		let sentCount = 0;

		for (const row of rows) {
			if (this.antiBan?.isTripped?.()) return { flushed: sentCount, frozen: true };
			const isGroup = String(row.channel_id || '').startsWith('group:');
			const chatType = isGroup ? 'group' : 'private';
			if (isGroup && (this.antiBan?.isGroupBlocked?.(row.target_id) || this.antiBan?.isGroupMuted?.(row.target_id))) {
				this.db.prepare("UPDATE outbox SET status = 'expired', last_error = '群已屏蔽或禁言' WHERE id = ?").run(row.id);
				continue;
			}
			if (ts - row.created_at > maxAge) {
				this.db.prepare("UPDATE outbox SET status = 'expired', last_error = '超过补发时限' WHERE id = ?").run(row.id);
				continue;
			}
			const rateCheck = this.antiBan?.checkOutboundAllowed?.({ chatType, targetId: row.target_id, bubbleCount: 1, isMaster: false });
			if (rateCheck && !rateCheck.allow) {
				this.db.prepare('UPDATE outbox SET next_at = ? WHERE id = ?').run(ts + 30_000, row.id);
				continue;
			}

			this.db.prepare("UPDATE outbox SET status = 'sending' WHERE id = ?").run(row.id);
			try {
				const segs = JSON.parse(row.segs_json);
				const msgId = await this.channel.send(row.channel_id, segs);
				this.db.prepare("UPDATE outbox SET status = 'sent', last_error = '' WHERE id = ?").run(row.id);
				this.antiBan?.recordOutboundSent?.({ chatType, targetId: row.target_id, bubbleCount: 1 });
				this.onSent({ row, msgId });
				sentCount += 1;
			} catch (err) {
				const kind = this.antiBan ? this.antiBan.recordSendFailure(err) : classifySendError(err);
				const msg = String(err instanceof Error ? err.message : err);
				if (kind === 'risk_block') {
					this.db.prepare("UPDATE outbox SET status = 'frozen_risk', last_error = ? WHERE id = ?").run(msg, row.id);
					return { flushed: sentCount, frozen: true };
				}
				if (kind === 'unknown' || kind === 'permanent') {
					this.db.prepare("UPDATE outbox SET status = ?, last_error = ? WHERE id = ?")
						.run(kind === 'unknown' ? 'unknown' : 'failed', msg, row.id);
					continue;
				}
				const nextAttempts = row.attempts + 1;
				if (nextAttempts >= BACKOFF_MS.length) {
					this.db.prepare("UPDATE outbox SET status = 'failed', attempts = ?, last_error = ? WHERE id = ?")
						.run(nextAttempts, msg, row.id);
				} else {
					this.db.prepare("UPDATE outbox SET status = 'queued', attempts = ?, next_at = ?, last_error = ? WHERE id = ?")
						.run(nextAttempts, ts + BACKOFF_MS[nextAttempts], msg, row.id);
				}
			}
		}
		return { flushed: sentCount, frozen: false };
	}
}
