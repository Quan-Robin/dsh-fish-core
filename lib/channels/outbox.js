/**
 * outbox.js —— 崩溃安全 + 风控熔断感知的 QQ 持久重发队列。
 *
 * 与通用版本的关键差异（防封号强化）：
 * 1. flush 前必须检查 antiBan.isTripped()，熔断期间立刻冻结，绝不尝试重发；
 * 2. 启动时把上次崩溃遗留的 sending 状态收回为 unknown，永不重发未知结果消息；
 * 3. 只把 'retry'（本地 WS 未连接）入队，'risk_block' / 'permanent' / 'unknown' 一律不入队。
 */
import { classifySendError } from './anti-ban.js';
import { scoreSlop } from '../expression/slop-gate.js';

const BACKOFF_MS = [3000, 12_000, 35_000, 90_000];
const MAX_QUEUE = 200;

export class Outbox {
	#flushing = false;

	constructor({ db, channel, antiBan, isPaused = () => false, windowMs = () => 15 * 60_000, log = () => {}, now = () => Date.now(), onSent = () => {} }) {
		this.db = db;
		this.channel = channel;
		this.antiBan = antiBan;
		this.isPaused = isPaused;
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
		this.#scheduleNext();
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
		this.#scheduleNext();
		return { queued: true, id: info.lastInsertRowid };
	}

	#scheduleNext(minDelay = 0) {
		if (this.stopped || this.#flushing) return;
		const { due } = this.db.prepare("SELECT MIN(next_at) AS due FROM outbox WHERE status = 'queued'").get();
		if (due !== null) this.schedule(Math.max(minDelay, due - this.now()));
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
		if (this.stopped || this.#flushing) return { flushed: 0, frozen: false };
		this.#flushing = true;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
		let result;
		try {
			result = await this.#flushBatch();
			return result;
		} finally {
			this.#flushing = false;
			// 离线、熔断或异常时不能按已过期的 next_at 零延迟空转。
			this.#scheduleNext(!result || result.offline || result.frozen ? 30_000 : 0);
		}
	}

	async #flushBatch() {
		if (this.antiBan?.isTripped?.()) {
			return { flushed: 0, frozen: true };
		}
		if (!this.channel?.connected) return { flushed: 0, offline: true };

		const ts = this.now();
		const maxAge = Math.max(60_000, Number(this.windowMs?.() ?? 15 * 60_000));
		const rows = this.db.prepare("SELECT * FROM outbox WHERE status = 'queued' AND next_at <= ? ORDER BY id LIMIT 20").all(ts);
		let sentCount = 0;

		for (const row of rows) {
			if (this.stopped) break;
			if (!this.channel?.connected) return { flushed: sentCount, offline: true };
			if (this.isPaused() || this.antiBan?.isTripped?.()) return { flushed: sentCount, frozen: true };
			const isGroup = String(row.channel_id || '').startsWith('group:');
			const chatType = isGroup ? 'group' : 'private';
			const targetId = row.channel_id.slice(isGroup ? 'group:'.length : 'private:'.length);
			let isMaster = false;
			if (isGroup) {
				// 按实际发送目的地复核；排队后撤回的群授权不因重连而复活。
				const denied = this.antiBan?.groupAccessBlockReason?.(targetId) ??
					(this.antiBan?.isGroupBlocked?.(targetId) || this.antiBan?.isGroupMuted?.(targetId));
				if (!targetId || (row.target_id && targetId !== row.target_id) || denied) {
					this.db.prepare("UPDATE outbox SET status = 'expired', last_error = '群目标不符或已无发送权限' WHERE id = ?").run(row.id);
					continue;
				}
			} else {
				const check = this.antiBan?.checkPrivateTarget?.(targetId, this.channel);
				const person = check && this.db.prepare('SELECT is_master FROM person WHERE qq_uin = ?').get(targetId);
				if (!targetId || row.channel_id !== `private:${targetId}` || (row.target_id && targetId !== row.target_id) ||
					(check && (!check.allow || !person || Boolean(person.is_master) !== check.isMaster))) {
					this.db.prepare("UPDATE outbox SET status = 'expired', last_error = '私聊目标不符或已无发送权限' WHERE id = ?").run(row.id);
					continue;
				}
				isMaster = check?.isMaster === true;
			}
			if (this.now() - row.created_at > maxAge) {
				this.db.prepare("UPDATE outbox SET status = 'expired', last_error = '超过补发时限' WHERE id = ?").run(row.id);
				continue;
			}
			const rateCheck = this.antiBan?.checkOutboundAllowed?.({ chatType, targetId, bubbleCount: 1, isMaster });
			if (rateCheck && !rateCheck.allow) {
				this.db.prepare('UPDATE outbox SET next_at = ? WHERE id = ?').run(ts + 30_000, row.id);
				continue;
			}

			if (!this.db.prepare("UPDATE outbox SET status = 'sending' WHERE id = ? AND status = 'queued' AND next_at <= ?").run(row.id, ts).changes) continue;
			let msgId;
			try {
				const segs = JSON.parse(row.segs_json);
				const body = segs.filter(s => s?.type === 'text').map(s => s.data?.text ?? '').join('') || row.text;
				if (scoreSlop(body).hits.some(hit => hit.code === 'S20')) {
					this.db.prepare("UPDATE outbox SET status = 'failed', last_error = 'S20' WHERE id = ?").run(row.id);
					continue;
				}
				msgId = await this.channel.send(row.channel_id, segs);
				if (!String(msgId ?? '').trim()) throw new Error('[delivery_unconfirmed] no message receipt');
			} catch (err) {
				if (this.stopped && !this.db.isOpen) break;
				const kind = this.antiBan?.recordSendFailure?.(err, { chatType, targetId }) ?? classifySendError(err);
				const msg = String(err instanceof Error ? err.message : err);
				if (kind === 'risk_block') {
					this.db.prepare("UPDATE outbox SET status = 'frozen_risk', last_error = ? WHERE id = ?").run(msg, row.id);
					return { flushed: sentCount, frozen: true };
				}
				if (kind !== 'retry') {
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
						.run(nextAttempts, this.now() + BACKOFF_MS[nextAttempts], msg, row.id);
				}
				continue;
			}
			// 发送已获回执。本地记账失败不应重新进入网络重试分支。
			if (this.stopped && !this.db.isOpen) break;
			sentCount += 1;
			// 请求发出后若联系人已删，不能把迟到的回执写入重建后的同号档案。
			if (!this.db.prepare("UPDATE outbox SET status = 'sent', last_error = '' WHERE id = ? AND status = 'sending'").run(row.id).changes) continue;
			try {
				this.antiBan?.recordOutboundSent?.({ chatType, targetId, bubbleCount: 1, msgId });
				await this.onSent({ row, msgId });
			} catch (err) {
				this.log('warn', `[fish-core] Outbox 已送达，回执处理失败: ${err?.message ?? err}`);
			}
		}
		return { flushed: sentCount, frozen: false };
	}
}
