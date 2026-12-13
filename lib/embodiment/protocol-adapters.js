/**
 * protocol-adapters.js —— 外部开源桌宠/VTuber 生态事件协议转换与安全 Webhook 桥 (A14)：
 * - 适配 Open-LLM-VTuber 消息封包与 Project AIRI 事件模型；
 * - SSRF 护栏：默认仅允许指向环回地址 (127.0.0.1 / localhost / ::1)，除非配置显式允许远程；
 * - 非阻塞 fail-open 转发：1.5s 超时防拖慢主对话流程。
 */
import { EMOTION_TO_STICKER_ID } from './overlay-html.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isSafeWebhookUrl(rawUrl, allowRemote = false) {
	try {
		const u = new URL(String(rawUrl || '').trim());
		if (u.protocol !== 'http:' && u.protocol !== 'https:') {
			return { ok: false, reason: '仅支持 http/https 协议' };
		}
		if (allowRemote) return { ok: true, url: u.toString(), loopback: LOOPBACK_HOSTS.has(u.hostname.toLowerCase()) };
		if (LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
			return { ok: true, url: u.toString(), loopback: true };
		}
		return { ok: false, reason: '默认仅允许环回地址 Webhook（防止 SSRF 外泄）' };
	} catch {
		return { ok: false, reason: 'Webhook URL 格式无效' };
	}
}

export function toOpenLlmVtuberEvent(busEvent = {}) {
	const type = String(busEvent?.type || 'state');
	const state = busEvent?.state ?? {};
	const emotion = String(busEvent?.emotion || state.emotion || 'calm').toLowerCase();

	if (type === 'lipsync') {
		return {
			type: 'audio-lipsync',
			volumes: Array.isArray(busEvent.frames) ? busEvent.frames : [],
			hop_ms: Number(busEvent.hopMs) || 50
		};
	}
	if (type === 'reply' || busEvent?.bubbleText || busEvent?.text) {
		return {
			type: 'full-text',
			text: String(busEvent.text || busEvent.bubbleText || state.bubbleText || ''),
			actions: { expressions: [emotion] }
		};
	}
	return {
		type: 'control',
		text: String(busEvent.phase || state.phase || 'idle'),
		expression: emotion,
		sticker: EMOTION_TO_STICKER_ID[emotion] || 'whale-slacking'
	};
}

export function toAiriEvent(busEvent = {}) {
	const type = String(busEvent?.type || 'state');
	const state = busEvent?.state ?? {};
	const emotion = String(busEvent?.emotion || state.emotion || 'calm').toLowerCase();
	return {
		protocol: 'project-airi-bridge/v1',
		event: type,
		ts: Number(busEvent?.ts || Date.now()),
		state: {
			phase: String(busEvent?.phase || state.phase || 'idle'),
			emotion,
			moodPct: Number(busEvent?.moodPct ?? state.moodPct ?? 62),
			bubbleText: String(busEvent?.text || busEvent?.bubbleText || state.bubbleText || ''),
			stickerId: String(busEvent?.stickerId || state.stickerId || EMOTION_TO_STICKER_ID[emotion] || 'whale-slacking'),
			ambientTitle: String(busEvent?.ambientTitle || state.ambientTitle || '')
		},
		...(type === 'lipsync' ? { mouthFrames: Array.isArray(busEvent.frames) ? busEvent.frames : [], hopMs: Number(busEvent.hopMs) || 50 } : {})
	};
}

export class EmbodimentWebhookDispatcher {
	constructor({ getConfig = () => ({}), eventBus = null, fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {} } = {}) {
		this.getConfig = getConfig;
		this.eventBus = eventBus;
		this.fetchImpl = fetchImpl;
		this.now = now;
		this.log = log;

		this.sentCount = 0;
		this.failedCount = 0;
		this.lastSentAt = 0;
		this.lastError = '';
		this.busUnsub = typeof this.eventBus?.on === 'function'
			? this.eventBus.on((evt) => { void this._onEvent(evt); })
			: null;
	}

	_cfg() {
		const e = this.getConfig?.()?.embodiment ?? {};
		return {
			webhookEnabled: e.webhookEnabled === true,
			webhookUrl: String(e.webhookUrl || '').trim(),
			webhookFormat: e.webhookFormat === 'airi' ? 'airi' : 'open_llm_vtuber',
			allowRemoteWebhook: e.allowRemoteWebhook === true
		};
	}

	previewFormats(busEvent = {}) {
		const sample = busEvent && busEvent.type
			? busEvent
			: (this.eventBus?.recent?.(1)?.[0] ?? { type: 'reply', text: '嗨，在忙吗～', state: this.eventBus?.snapshot?.() ?? { phase: 'speaking', emotion: 'warm', moodPct: 68 } });
		return {
			open_llm_vtuber: toOpenLlmVtuberEvent(sample),
			airi: toAiriEvent(sample)
		};
	}

	async pushEvent(busEvent, { force = false } = {}) {
		const cfg = this._cfg();
		if (!force && !cfg.webhookEnabled) return { ok: true, skipped: true };
		if (!cfg.webhookUrl) return { ok: false, error: '未配置 webhookUrl' };
		const check = isSafeWebhookUrl(cfg.webhookUrl, cfg.allowRemoteWebhook);
		if (!check.ok) {
			this.lastError = check.reason;
			return { ok: false, error: check.reason };
		}
		if (typeof this.fetchImpl !== 'function') {
			return { ok: false, error: 'fetch 不可用' };
		}
		const payload = cfg.webhookFormat === 'airi' ? toAiriEvent(busEvent) : toOpenLlmVtuberEvent(busEvent);
		try {
			const res = await this.fetchImpl(check.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(1500)
			});
			if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
			this.sentCount += 1;
			this.lastSentAt = this.now();
			this.lastError = '';
			return { ok: true, format: cfg.webhookFormat, payload };
		} catch (err) {
			this.failedCount += 1;
			this.lastError = String(err?.message || err).slice(0, 120);
			this.log('warn', `[fish-core][webhook] 转发失败 (${this.lastError})`);
			return { ok: false, error: this.lastError };
		}
	}

	async _onEvent(evt) {
		const cfg = this._cfg();
		if (!cfg.webhookEnabled || !cfg.webhookUrl) return;
		await this.pushEvent(evt, { force: false });
	}

	status() {
		const cfg = this._cfg();
		return {
			ok: true,
			webhookEnabled: cfg.webhookEnabled,
			webhookUrl: cfg.webhookUrl,
			webhookFormat: cfg.webhookFormat,
			allowRemoteWebhook: cfg.allowRemoteWebhook,
			sentCount: this.sentCount,
			failedCount: this.failedCount,
			lastSentAt: this.lastSentAt,
			lastError: this.lastError
		};
	}

	dispose() {
		if (typeof this.busUnsub === 'function') {
			try { this.busUnsub(); } catch { /* ignore */ }
			this.busUnsub = null;
		}
	}
}
