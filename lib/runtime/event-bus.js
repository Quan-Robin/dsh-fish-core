/**
 * event-bus.js —— 实时灵魂事件总线（SSE /events/stream + 状态快照 + 桌面挂件/Live2D 桥接接口）。
 *
 * 对外广播小鱼实时生命周期状态：
 * { phase: 'idle|listening|thinking|typing|speaking|sleeping', emotion, valence, arousal, moodPct, bubbleText, stickerId, audioUrl, ambientTitle, ts }
 */

export class SoulEventBus {
	constructor({ maxHistory = 60, heartbeatMs = 25_000, now = () => Date.now() } = {}) {
		this.maxHistory = Math.max(10, Math.min(200, Number(maxHistory) || 60));
		this.heartbeatMs = Math.max(5000, Number(heartbeatMs) || 25_000);
		this.now = now;
		this.seq = 0;
		this.history = [];
		this.subscribers = new Set();
		this.listeners = new Set();
		this.currentState = {
			phase: 'idle',
			emotion: 'calm',
			valence: 0.15,
			arousal: 0.35,
			moodPct: 62,
			bubbleText: '',
			stickerId: '',
			audioUrl: '',
			ambientTitle: '',
			lastEnvironment: null,
			lastInteraction: null,
			lastLipSyncAt: 0,
			cognition: null,
			ts: this.now()
		};
	}

	_sanitizeCognition(raw) {
		if (!raw || typeof raw !== 'object') return null;
		const strip = (obj) => {
			if (!obj || typeof obj !== 'object') return null;
			const out = {};
			for (const [k, v] of Object.entries(obj)) {
				if (/^(?:text|content|thought|prompt|raw|reply|message|summary)$/i.test(k)) continue;
				if (v === null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') {
					out[k] = typeof v === 'string' ? v.slice(0, 64) : v;
				} else if (typeof v === 'object' && !Array.isArray(v)) {
					const inner = {};
					for (const [ik, iv] of Object.entries(v)) {
						if (/^(?:text|content|thought|prompt|raw|reply|message|summary)$/i.test(ik)) continue;
						if (iv === null || typeof iv === 'number' || typeof iv === 'boolean' || typeof iv === 'string') {
							inner[ik] = typeof iv === 'string' ? iv.slice(0, 48) : iv;
						}
					}
					out[k] = inner;
				}
			}
			return out;
		};
		return strip(raw);
	}

	emit(type = 'state', payload = {}) {
		const ts = Number(payload?.ts) || this.now();
		this.seq += 1;
		const cleanType = String(type || 'state').replace(/[^\w:-]/g, '_') || 'state';

		const patch = {};
		for (const k of ['phase', 'emotion', 'valence', 'arousal', 'moodPct', 'bubbleText', 'stickerId', 'audioUrl', 'ambientTitle']) {
			if (payload[k] !== undefined) patch[k] = payload[k];
		}
		if (cleanType === 'reply' && payload.text !== undefined) {
			patch.bubbleText = String(payload.text || '').slice(0, 140);
		}
		if (cleanType === 'environment') {
			patch.lastEnvironment = {
				city: payload.city || '',
				label: payload.label || '',
				ambiance: payload.ambiance || 'clear',
				tempC: payload.tempC ?? null,
				solarTerm: payload.solarTerm || '',
				dayPhase: payload.dayPhase || ''
			};
		}
		if (cleanType === 'interact') {
			patch.lastInteraction = { action: String(payload.action || 'poke'), at: ts };
		}
		if (cleanType === 'lipsync') {
			patch.lastLipSyncAt = ts;
		}
		if (cleanType === 'cognition' || payload.cognition !== undefined) {
			const cleanCog = this._sanitizeCognition(payload.cognition ?? payload);
			if (cleanCog) patch.cognition = cleanCog;
		}
		this.currentState = { ...this.currentState, ...patch, ts };

		const eventPayload = cleanType === 'cognition'
			? { cognition: patch.cognition || null }
			: payload;
		const event = {
			id: this.seq,
			type: cleanType,
			ts,
			...eventPayload,
			state: { ...this.currentState }
		};
		this.history.push(event);
		if (this.history.length > this.maxHistory) {
			this.history.splice(0, this.history.length - this.maxHistory);
		}

		for (const fn of [...this.listeners]) {
			try { fn(event); } catch { /* ignore */ }
		}
		const frame = `id: ${event.id}\nevent: ${cleanType}\ndata: ${JSON.stringify(event)}\n\n`;
		for (const sub of [...this.subscribers]) {
			try {
				sub.res.write(frame);
			} catch {
				this._removeSubscriber(sub);
			}
		}
		return event;
	}

	_removeSubscriber(sub) {
		if (!this.subscribers.has(sub)) return;
		this.subscribers.delete(sub);
		if (sub.hbTimer !== null) clearInterval(sub.hbTimer);
		try { sub.res.end?.(); } catch { /* ignore */ }
	}

	subscribe(req, res) {
		res.writeHead(200, {
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-cache, no-transform',
			connection: 'keep-alive',
			'x-accel-buffering': 'no'
		});
		const snap = {
			id: this.seq,
			type: 'snapshot',
			ts: this.now(),
			state: { ...this.currentState }
		};
		try {
			res.write(`id: ${snap.id}\nevent: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
		} catch {
			return () => {};
		}

		const sub = { res, hbTimer: null };
		sub.hbTimer = setInterval(() => {
			try {
				res.write(`: heartbeat ${this.now()}\n\n`);
			} catch {
				this._removeSubscriber(sub);
			}
		}, this.heartbeatMs);
		sub.hbTimer.unref?.();
		this.subscribers.add(sub);

		const cleanup = () => this._removeSubscriber(sub);
		req?.on?.('close', cleanup);
		req?.on?.('aborted', cleanup);
		return cleanup;
	}

	snapshot() {
		return { ...this.currentState };
	}

	recent(limit = 20) {
		const n = Math.max(1, Math.min(this.maxHistory, Number(limit) || 20));
		return this.history.slice(-n);
	}

	subscriberCount() {
		return this.subscribers.size;
	}

	on(fn) {
		if (typeof fn !== 'function') return () => {};
		this.listeners.add(fn);
		return () => { this.listeners.delete(fn); };
	}

	closeAll() {
		for (const sub of [...this.subscribers]) {
			this._removeSubscriber(sub);
		}
		this.listeners.clear();
	}
}
