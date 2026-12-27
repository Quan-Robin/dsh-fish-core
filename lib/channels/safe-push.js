/**
 * 只供主动消息调用，绝不回退到 QQ。channel 只选路，凭据和收件人只来自宿主配置，
 * 不接受消息正文指定 URL。桌面端可注入 Electron 的 notify({title, body})。
 */
import { isHibernating, DEFAULT_CONFIG } from '../host/config.js';
import { getKv, setKv, withTransaction } from '../memory/db.js';
import { dateKeyOf, UsageTracker } from '../models/router.js';
import { attachmentPressure } from '../affect/relational-integrity.js';
import { redactSecretsAndPaths } from '../expression/slop-gate.js';

function quiet(q, now) {
	if (q?.enabled === false) return false;
	const start = Number(q?.startHour ?? 1), end = Number(q?.endHour ?? 7);
	if (![start, end].every(h => Number.isInteger(h) && h >= 0 && h < 24)) return true;
	const hour = new Date(now).getHours();
	return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

function webhook(base) {
	const url = new URL(base);
	const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if (url.username || url.password || url.search || url.hash ||
		!(url.protocol === 'https:' || (local && url.protocol === 'http:'))) throw new Error('无效推送地址');
	return url.href.replace(/\/+$/, '');
}

function desktopNotification({ title, body }) {
	const Native = globalThis.Notification;
	if (Native?.permission !== 'granted') return false;
	new Native(title, { body });
	return true;
}

function requestFor(channel, settings, title, text) {
	const headers = { 'Content-Type': 'application/json' };
	if (channel === 'telegram' && settings.botToken && settings.chatId) {
		if (!/^[A-Za-z0-9_:-]+$/.test(settings.botToken)) return null;
		return { url: `https://api.telegram.org/bot${settings.botToken}/sendMessage`, headers,
			body: { chat_id: settings.chatId, text: `${title}\n${text}`, link_preview_options: { is_disabled: true } } };
	}
	if (channel === 'bark' && settings.deviceKey) {
		return { url: webhook(settings.baseURL || 'https://api.day.app') + '/push', headers,
			body: { device_key: settings.deviceKey, title, body: text } };
	}
	// 主题本身不能证明收件人身份，禁止把缺少服务器地址的私聊默认发往公共实例。
	if (channel === 'ntfy' && settings.baseURL && /^[A-Za-z0-9_-]{1,64}$/.test(settings.topic || '')) {
		if (settings.token) headers.Authorization = `Bearer ${settings.token}`;
		return { url: webhook(settings.baseURL) + '/', headers,
			body: { topic: settings.topic, title, message: text } };
	}
	return null;
}

const skipped = reason => ({ ok: false, sent: false, reason });

export class SafePushAdapter {
	constructor({ db, getConfig, usage = new UsageTracker(db), now = Date.now,
		notify = desktopNotification, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
		if (!db || typeof getConfig !== 'function') throw new Error('安全触达需要当前鱼缸和配置');
		this.db = db;
		this.getConfig = getConfig;
		this.usage = usage;
		this.now = now;
		this.notify = notify;
		this.fetch = fetchImpl;
		this.timeoutMs = timeoutMs;
	}

	async send({ channel = 'desktop', title = '小鱼', text = '' } = {}) {
		if (!['desktop', 'telegram', 'bark', 'ntfy'].includes(channel)) return skipped('unsupported_channel');
		if (typeof text !== 'string' || !text.trim() || text.length > 3000 ||
			typeof title !== 'string' || !title.trim() || title.length > 100) return skipped('invalid_message');
		const content = `${title}\n${text}`;
		if (attachmentPressure(content) || redactSecretsAndPaths(content).redacted) return skipped('unsafe_message');
		let key, request;
		try {
			const cfg = this.getConfig();
			const push = cfg?.safePush;
			const now = this.now();
			if (cfg?.proactive?.enabled !== true || push?.enabled !== true ||
				push[channel]?.enabled !== true) return skipped('disabled');
			if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) return skipped('invalid_clock');
			if (isHibernating(cfg, now)) return skipped('hibernating');
			if (quiet(cfg.qq?.quietHours ?? DEFAULT_CONFIG.qq.quietHours, now) ||
				(push.quietHours && quiet(push.quietHours, now))) return skipped('quiet_hours');
			if (channel !== 'desktop') {
				request = requestFor(channel, push[channel], title, text);
				if (!request || typeof this.fetch !== 'function') return skipped('not_configured');
			}
			// 与 ProactiveScheduler 共用每日本地计数。在第一次 await 前认领，防止多通道同时越额。
			key = `proactive.daily:${dateKeyOf(now)}`;
			const reason = withTransaction(this.db, db => {
				const budget = this.usage.checkBudget(cfg.budget, { now });
				if (budget?.ok !== true || budget.exceeded || budget.pauseBackground) return 'budget';
				const cap = Number(cfg.proactive.dailyCap ?? DEFAULT_CONFIG.proactive.dailyCap);
				const sent = getKv(db, key, 0);
				if (!Number.isSafeInteger(cap) || !Number.isSafeInteger(sent) || sent < 0 || sent >= cap) return 'daily_cap';
				setKv(db, key, sent + 1, now);
				return '';
			});
			if (reason) return skipped(reason);
		} catch { return skipped('gate_unavailable'); }

		let delivered;
		try {
			if (channel === 'desktop') {
				delivered = (await this.notify({ title, body: text })) !== false;
			} else {
				const response = await this.fetch(request.url, {
					method: 'POST', headers: request.headers, body: JSON.stringify(request.body),
					redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs)
				});
				if (response.status >= 500 || response.status === 408) {
					await response.body?.cancel?.();
					return { ok: false, sent: null, reason: 'delivery_unknown' };
				}
				delivered = response.ok;
				if (delivered && channel === 'telegram') delivered = (await response.json()).ok === true;
				if (delivered && channel === 'bark') delivered = (await response.json()).code === 200;
				if (channel === 'ntfy' || !response.ok) await response.body?.cancel?.();
			}
		} catch {
			// 不回显含令牌的 URL；回执未知时保留额度，不重发或换平台。
			return { ok: false, sent: null, reason: 'delivery_unknown' };
		}
		if (delivered) return { ok: true, sent: true, channel };
		try {
			withTransaction(this.db, db => {
				const sent = getKv(db, key, 0);
				if (Number.isSafeInteger(sent) && sent > 0) setKv(db, key, sent - 1, this.now());
			});
		} catch { /* 已切缸时绝不能借新库退还额度。 */ }
		return skipped('rejected');
	}
}
