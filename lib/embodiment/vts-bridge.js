/**
 * vts-bridge.js —— VTubeStudioPublicAPI (v1.0 WebSocket) 原生轻桥接器。
 *
 * 特点：
 * 1. 基于 Node 24 原生 globalThis.WebSocket，零新增外部依赖，支持注入 wsFactory 离线单测；
 * 2. 令牌持久化在 kv_store ('embodiment.vts.token')，首次鉴权后自动免弹窗重连；
 * 3. 监听 SoulEventBus 的情绪变化与 lipsync 包络帧，实时驱动 MouthOpenY、FaceSmile 与 VTS 热键。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';

export const VTS_EMOTION_PRESETS = Object.freeze({
	happy: { smile: 0.9, angleZ: 4, defaultHotkey: 'Happy' },
	warm: { smile: 0.65, angleZ: 2, defaultHotkey: 'Warm' },
	affectionate: { smile: 0.85, angleZ: 6, defaultHotkey: 'Heart' },
	shy: { smile: 0.45, angleZ: -5, defaultHotkey: 'Shy' },
	pouty: { smile: -0.35, angleZ: -7, defaultHotkey: 'Pout' },
	sad: { smile: -0.55, angleZ: -8, defaultHotkey: 'Sad' },
	teasing: { smile: 0.78, angleZ: 7, defaultHotkey: 'Smug' },
	surprised: { smile: 0.25, angleZ: 5, defaultHotkey: 'Shock' },
	calm: { smile: 0.2, angleZ: 0, defaultHotkey: '' },
	alert: { smile: 0.1, angleZ: 3, defaultHotkey: 'Stare' }
});

export function buildVtsRequest(messageType, data = {}, requestID = '') {
	return {
		apiName: 'VTubeStudioPublicAPI',
		apiVersion: '1.0',
		requestID: String(requestID || `vts_${randomUUID().slice(0, 12)}`).slice(0, 64),
		messageType: String(messageType),
		data: data && typeof data === 'object' ? data : {}
	};
}

const VTS_TOKEN_KV_KEY = 'embodiment.vts.token';

export class VTubeStudioBridge {
	constructor({ db = null, getConfig = () => ({}), eventBus = null, wsFactory = null, now = () => Date.now(), log = () => {} } = {}) {
		this.db = db;
		this.getConfig = getConfig;
		this.eventBus = eventBus;
		this.wsFactory = wsFactory || ((url) => new globalThis.WebSocket(url));
		this.now = now;
		this.log = log;

		this.ws = null;
		this.connected = false;
		this.authenticated = false;
		this.connecting = false;
		this.token = this.db ? String(getKv(this.db, VTS_TOKEN_KV_KEY, '') || '') : '';
		this.lastError = '';
		this.lastConnectedAt = 0;
		this.lastEventAt = 0;
		this.lipsyncTimer = null;
		this.busUnsub = typeof this.eventBus?.on === 'function'
			? this.eventBus.on((evt) => { this._handleBusEvent(evt); })
			: null;
	}

	_cfg() {
		const e = this.getConfig?.()?.embodiment ?? {};
		return {
			vtsEnabled: e.vtsEnabled === true,
			vtsUrl: String(e.vtsUrl || 'ws://127.0.0.1:8001').trim(),
			vtsPluginName: String(e.vtsPluginName || 'dsh-fish-core').slice(0, 32),
			vtsDeveloper: 'dsh-fish-core',
			vtsHotkeys: e.vtsHotkeys && typeof e.vtsHotkeys === 'object' ? e.vtsHotkeys : {},
			lipsyncEnabled: e.lipsyncEnabled !== false
		};
	}

	_send(messageType, data = {}, requestID = '') {
		if (!this.ws || this.ws.readyState !== 1) return false;
		try {
			this.ws.send(JSON.stringify(buildVtsRequest(messageType, data, requestID)));
			return true;
		} catch (err) {
			this.lastError = String(err?.message || err).slice(0, 120);
			return false;
		}
	}

	_handleMessage(rawData) {
		let msg = null;
		try {
			msg = JSON.parse(String(rawData ?? ''));
		} catch {
			return;
		}
		const type = msg?.messageType;
		const data = msg?.data ?? {};
		const cfg = this._cfg();

		if (type === 'AuthenticationTokenResponse') {
			const tok = String(data.authenticationToken || '').trim();
			if (tok) {
				this.token = tok;
				if (this.db) {
					try { setKv(this.db, VTS_TOKEN_KV_KEY, tok, this.now()); } catch { /* ignore */ }
				}
				this._send('AuthenticationRequest', {
					pluginName: cfg.vtsPluginName,
					pluginDeveloper: cfg.vtsDeveloper,
					authenticationToken: tok
				});
			} else {
				this.lastError = String(data.reason || 'VTS 拒绝授权令牌').slice(0, 120);
			}
			return;
		}

		if (type === 'AuthenticationResponse') {
			if (data.authenticated === true) {
				this.authenticated = true;
				this.lastError = '';
				this.lastConnectedAt = this.now();
			} else {
				this.authenticated = false;
				this.lastError = String(data.reason || 'VTS 认证失败').slice(0, 120);
				if (this.token) {
					this.token = '';
					if (this.db) {
						try { setKv(this.db, VTS_TOKEN_KV_KEY, '', this.now()); } catch { /* ignore */ }
					}
					this._send('AuthenticationTokenRequest', {
						pluginName: cfg.vtsPluginName,
						pluginDeveloper: cfg.vtsDeveloper
					});
				}
			}
			return;
		}

		if (type === 'APIError') {
			this.lastError = `${data.errorID ?? 'err'}: ${String(data.message || 'VTS API error')}`.slice(0, 120);
		}
	}

	connect() {
		const cfg = this._cfg();
		if (!/^wss?:\/\/\S+$/i.test(cfg.vtsUrl)) {
			this.lastError = '无效 VTS WebSocket 地址';
			return { ok: false, error: this.lastError, status: this.status() };
		}
		if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) {
			return { ok: true, alreadyConnected: true, status: this.status() };
		}
		if (typeof globalThis.WebSocket !== 'function' && !this.wsFactory) {
			this.lastError = '当前运行时缺少 WebSocket';
			return { ok: false, error: this.lastError, status: this.status() };
		}
		try {
			this.connecting = true;
			this.lastError = '';
			const ws = this.wsFactory(cfg.vtsUrl);
			this.ws = ws;

			const onOpen = () => {
				this.connecting = false;
				this.connected = true;
				this.authenticated = false;
				if (this.token) {
					this._send('AuthenticationRequest', {
						pluginName: cfg.vtsPluginName,
						pluginDeveloper: cfg.vtsDeveloper,
						authenticationToken: this.token
					});
				} else {
					this._send('AuthenticationTokenRequest', {
						pluginName: cfg.vtsPluginName,
						pluginDeveloper: cfg.vtsDeveloper
					});
				}
			};
			const onMessage = (ev) => this._handleMessage(ev?.data ?? ev);
			const onError = (err) => {
				this.connecting = false;
				this.lastError = String(err?.message || err?.error?.message || 'VTS 连接失败').slice(0, 120);
			};
			const onClose = () => {
				this.connecting = false;
				this.connected = false;
				this.authenticated = false;
				this.ws = null;
			};

			if (typeof ws.addEventListener === 'function') {
				ws.addEventListener('open', onOpen);
				ws.addEventListener('message', onMessage);
				ws.addEventListener('error', onError);
				ws.addEventListener('close', onClose);
			} else if (typeof ws.on === 'function') {
				ws.on('open', onOpen);
				ws.on('message', onMessage);
				ws.on('error', onError);
				ws.on('close', onClose);
			} else {
				ws.onopen = onOpen;
				ws.onmessage = onMessage;
				ws.onerror = onError;
				ws.onclose = onClose;
			}
			return { ok: true, connecting: true, status: this.status() };
		} catch (err) {
			this.connecting = false;
			this.lastError = String(err?.message || err).slice(0, 120);
			return { ok: false, error: this.lastError, status: this.status() };
		}
	}

	disconnect() {
		this._clearLipsyncTimer();
		const ws = this.ws;
		this.ws = null;
		this.connecting = false;
		this.connected = false;
		this.authenticated = false;
		try { ws?.close?.(); } catch { /* ignore */ }
		return { ok: true, status: this.status() };
	}

	dispose() {
		if (typeof this.busUnsub === 'function') {
			try { this.busUnsub(); } catch { /* ignore */ }
			this.busUnsub = null;
		}
		this.disconnect();
	}

	_clearLipsyncTimer() {
		if (this.lipsyncTimer !== null) {
			clearInterval(this.lipsyncTimer);
			this.lipsyncTimer = null;
		}
	}

	injectParams(parameterValues = [], { faceFound = true, mode = 'set' } = {}) {
		if (!this.authenticated) return { ok: false, error: 'VTS 未完成连接鉴权' };
		const clean = (Array.isArray(parameterValues) ? parameterValues : [])
			.filter((p) => p && p.id && Number.isFinite(Number(p.value)))
			.map((p) => ({
				id: String(p.id).slice(0, 64),
				value: Number(p.value),
				...(p.weight !== undefined ? { weight: Number(p.weight) } : {})
			}));
		if (clean.length === 0) return { ok: false, error: '无有效参数' };
		const sent = this._send('InjectParameterDataRequest', {
			faceFound: Boolean(faceFound),
			mode: mode === 'add' ? 'add' : 'set',
			parameterValues: clean
		});
		return { ok: sent };
	}

	triggerHotkey(hotkeyID, itemInstanceID = '') {
		const id = String(hotkeyID || '').trim();
		if (!id) return { ok: false, error: 'hotkeyID 不能为空' };
		if (!this.authenticated) return { ok: false, error: 'VTS 未完成连接鉴权' };
		const sent = this._send('HotkeyTriggerRequest', {
			hotkeyID: id,
			...(itemInstanceID ? { itemInstanceID: String(itemInstanceID) } : {})
		});
		return { ok: sent, hotkeyID: id };
	}

	_playLipsync(frames = [], hopMs = 50) {
		this._clearLipsyncTimer();
		if (!this.authenticated || !Array.isArray(frames) || frames.length === 0) return;
		let idx = 0;
		const step = Math.max(25, Math.min(200, Number(hopMs) || 50));
		this.lipsyncTimer = setInterval(() => {
			if (!this.authenticated || idx >= frames.length) {
				this._clearLipsyncTimer();
				if (this.authenticated) this.injectParams([{ id: 'MouthOpenY', value: 0 }]);
				return;
			}
			const v = Math.max(0, Math.min(1, Number(frames[idx++]) || 0));
			this.injectParams([{ id: 'MouthOpenY', value: v }]);
		}, step);
		this.lipsyncTimer.unref?.();
	}

	_handleBusEvent(evt) {
		if (!evt || !this.authenticated) return;
		this.lastEventAt = this.now();
		const cfg = this._cfg();
		if (evt.type === 'lipsync' && cfg.lipsyncEnabled) {
			this._playLipsync(evt.frames, evt.hopMs);
			return;
		}
		if (evt.type === 'state' || evt.type === 'phase' || evt.type === 'interact') {
			const emotion = String(evt.emotion || evt.state?.emotion || 'calm').toLowerCase();
			const preset = VTS_EMOTION_PRESETS[emotion] || VTS_EMOTION_PRESETS.calm;
			this.injectParams([
				{ id: 'FaceSmile', value: preset.smile },
				{ id: 'FaceAngleZ', value: preset.angleZ }
			]);
			const mappedHotkey = cfg.vtsHotkeys[emotion];
			if (mappedHotkey) {
				this.triggerHotkey(mappedHotkey);
			}
		}
	}

	status() {
		const cfg = this._cfg();
		return {
			ok: true,
			vtsEnabled: cfg.vtsEnabled,
			vtsUrl: cfg.vtsUrl,
			lipsyncEnabled: cfg.lipsyncEnabled,
			connecting: this.connecting,
			connected: this.connected,
			authenticated: this.authenticated,
			hasToken: Boolean(this.token),
			lastConnectedAt: this.lastConnectedAt,
			lastEventAt: this.lastEventAt,
			lastError: this.lastError
		};
	}
}
