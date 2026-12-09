/**
 * snowluma.js —— SnowLuma OneBot 11 正向 WebSocket 客户端（零依赖内置全局 WebSocket）。
 */
import { findSnowlumaToken } from './snowluma-token.js';

const RECONNECT_STEPS_MS = [2000, 5000, 15_000, 30_000, 60_000];
const CALL_TIMEOUT_MS = 15_000;
const FRIEND_REFRESH_MS = 10 * 60_000;

export class OneBotError extends Error {
	constructor(message, { retcode = null, status = 'failed', action = '' } = {}) {
		super(message);
		this.name = 'OneBotError';
		this.retcode = retcode;
		this.status = status;
		this.action = action;
	}
}

export function closeReason(ev) {
	const code = Number(ev?.code);
	const reason = String(ev?.reason ?? '').trim();
	if (code === 1008 || code === 4001 || code === 403) {
		return `访问令牌被拒绝 (code ${code}${reason ? `: ${reason}` : ''})，已停止自动重连风暴`;
	}
	if (code === 1006) return '无法连接到 SnowLuma (请检查是否已运行及 3001 端口/令牌)';
	if (code === 1000) return '与 SnowLuma 的连接已正常关闭';
	return `连接断开 (code ${Number.isFinite(code) ? code : '?'}${reason ? `: ${reason}` : ''})`;
}

export class SnowLumaChannel {
	constructor({ getConfig, log = () => {}, onEvent = () => {}, onConnected = () => {}, WebSocketImpl = globalThis.WebSocket, findToken = findSnowlumaToken, random = Math.random }) {
		this.getConfig = getConfig;
		this.log = log;
		this.onEvent = onEvent;
		this.onConnected = onConnected;
		this.WebSocketImpl = WebSocketImpl;
		this.findToken = findToken;
		this.random = random;

		this.autoToken = '';
		this.authRefreshedOnce = false;
		this.ws = null;
		this.connected = false;
		this.selfId = '';
		this.nickname = '';
		this.lastError = null;
		this.connectedAt = null;
		this.stopped = true;
		this.attempt = 0;
		this.reconnectTimer = null;
		this.friendTimer = null;
		this.seq = 0;
		this.pending = new Map();
		this.friends = new Set();
		this.friendsLoaded = false;
	}

	status() {
		return {
			connected: this.connected,
			selfId: this.selfId,
			nickname: this.nickname,
			lastError: this.lastError,
			connectedAt: this.connectedAt,
			friendCount: this.friends.size,
			autoToken: this.autoToken !== ''
		};
	}

	start() {
		this.stopped = false;
		this.authRefreshedOnce = false;
		this.prefetchToken();
		this.connect();
		if (this.friendTimer === null) {
			this.friendTimer = setInterval(() => {
				if (this.connected) void this.refreshFriends();
			}, FRIEND_REFRESH_MS);
			this.friendTimer.unref?.();
		}
	}

	_configuredPort() {
		try {
			const u = new URL(String(this.getConfig?.()?.wsUrl || 'ws://127.0.0.1:3001'));
			return Number(u.port) || 3001;
		} catch {
			return 3001;
		}
	}

	prefetchToken() {
		const cfgTok = String(this.getConfig?.()?.accessToken ?? '');
		if (cfgTok) return;
		try {
			const res = this.findToken?.({ port: this._configuredPort() });
			if (res?.token) {
				this.autoToken = String(res.token);
				this.log('info', '[fish-core] QQ：已自动从 SnowLuma 只读加载访问令牌');
			}
		} catch { /* 忽略 */ }
	}

	stop() {
		this.stopped = true;
		if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		if (this.friendTimer !== null) clearInterval(this.friendTimer);
		this.friendTimer = null;
		this.closeSocket();
	}

	restart() {
		this.autoToken = '';
		this.stop();
		if (this.getConfig?.()?.enabled === true) this.start();
	}

	closeSocket() {
		const ws = this.ws;
		this.ws = null;
		this.connected = false;
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new Error('QQ 连接已断开'));
		}
		this.pending.clear();
		if (ws) {
			try { ws.close(); } catch { /* 忽略 */ }
		}
	}

	buildUrl() {
		const cfg = this.getConfig?.() ?? {};
		const url = new URL(String(cfg.wsUrl || 'ws://127.0.0.1:3001'));
		const tok = this.autoToken || String(cfg.accessToken ?? '');
		if (tok) url.searchParams.set('access_token', tok);
		return url.toString();
	}

	connect() {
		if (this.stopped) return;
		if (typeof this.WebSocketImpl !== 'function') {
			this.lastError = '当前 Node 环境缺少内置 WebSocket';
			this.log('error', `[fish-core] QQ：${this.lastError}`);
			return;
		}
		let ws;
		try {
			ws = new this.WebSocketImpl(this.buildUrl());
		} catch (err) {
			this.lastError = `WS 地址无效: ${err?.message ?? err}`;
			this.log('error', `[fish-core] QQ：${this.lastError}`);
			return;
		}

		this.ws = ws;
		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.connected = true;
			this.attempt = 0;
			this.authRefreshedOnce = false;
			this.lastError = null;
			this.connectedAt = Date.now();
			void this.afterOpen();
		};
		ws.onmessage = (ev) => {
			if (this.ws !== ws) return;
			this.handleFrame(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
		};
		ws.onerror = (ev) => {
			if (this.ws !== ws) return;
			this.lastError = String(ev?.message ?? 'SnowLuma WebSocket 连接异常');
		};
		ws.onclose = (ev) => {
			if (this.ws !== ws) return;
			const wasConnected = this.connected;
			this.closeSocket();
			this.lastError = closeReason(ev);

			const code = Number(ev?.code);
			const isAuthFail = code === 1008 || code === 4001 || code === 403;
			if (isAuthFail) {
				if (!this.authRefreshedOnce) {
					this.authRefreshedOnce = true;
					try {
						const found = String(this.findToken?.({ port: this._configuredPort() })?.token ?? '');
						if (found && found !== this.autoToken) {
							this.autoToken = found;
							this.scheduleReconnect();
							return;
						}
					} catch { /* 忽略 */ }
				}
				// 鉴权持续被拒：禁止无限重试风暴
				this.log('error', `[fish-core] QQ：${this.lastError}`);
				return;
			}

			if (wasConnected || this.attempt === 0) {
				this.log('warn', `[fish-core] QQ：${this.lastError}`);
			}
			this.scheduleReconnect();
		};
	}

	scheduleReconnect() {
		if (this.stopped || this.reconnectTimer !== null) return;
		const base = RECONNECT_STEPS_MS[Math.min(this.attempt, RECONNECT_STEPS_MS.length - 1)];
		const jitter = Math.floor(this.random() * 1000);
		this.attempt += 1;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			this.connect();
		}, base + jitter);
		this.reconnectTimer.unref?.();
	}

	async afterOpen() {
		try {
			const info = await this.call('get_login_info', {});
			this.selfId = String(info?.user_id ?? this.selfId ?? '');
			this.nickname = String(info?.nickname ?? '');
		} catch (err) {
			this.log('warn', `[fish-core] QQ：get_login_info 失败: ${err?.message ?? err}`);
		}
		await this.refreshFriends();
		try { await this.onConnected(); } catch (err) {
			this.log('warn', `[fish-core] QQ：重连补拉回调异常: ${err?.message ?? err}`);
		}
	}

	handleFrame(raw) {
		let msg;
		try { msg = JSON.parse(raw); } catch { return; }
		if (!msg || typeof msg !== 'object') return;

		if (msg.echo !== undefined && this.pending.has(String(msg.echo))) {
			const p = this.pending.get(String(msg.echo));
			this.pending.delete(String(msg.echo));
			clearTimeout(p.timer);
			if (msg.status === 'ok' || msg.status === 'async' || msg.retcode === 0) {
				p.resolve(msg.data ?? null);
			} else {
				const reason = msg.wording || msg.message || msg.msg || 'OneBot 接口返回失败';
				p.reject(new OneBotError(`${reason} (retcode ${msg.retcode ?? '?'})`, {
					retcode: msg.retcode ?? null,
					status: msg.status ?? 'failed',
					action: p.action
				}));
			}
			return;
		}

		if (msg.post_type === undefined) return;
		if (msg.post_type === 'meta_event') {
			if (msg.self_id !== undefined && !this.selfId) this.selfId = String(msg.self_id);
			return;
		}
		if (msg.post_type === 'notice' && msg.notice_type === 'friend_add') {
			this.friends.add(String(msg.user_id));
		}
		try { this.onEvent(msg); } catch (err) {
			this.log('error', `[fish-core] QQ：入站事件处理异常: ${err?.message ?? err}`);
		}
	}

	call(action, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
		const ws = this.ws;
		if (!ws || !this.connected) return Promise.reject(new Error('QQ 未连接'));
		const echo = `fc-${Date.now().toString(36)}-${++this.seq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(echo);
				reject(new Error(`${action} 调用超时`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(echo, { resolve, reject, timer, action });
			try {
				ws.send(JSON.stringify({ action, params, echo }));
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(echo);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	async refreshFriends() {
		try {
			const list = await this.call('get_friend_list', {});
			const rows = Array.isArray(list) ? list : Array.isArray(list?.friends) ? list.friends : [];
			this.friends = new Set(rows.map((f) => String(f?.user_id ?? f?.uin ?? '')).filter(Boolean));
			this.friendsLoaded = true;
		} catch (err) {
			this.log('warn', `[fish-core] QQ：刷新好友列表失败: ${err?.message ?? err}`);
		}
	}

	isFriend(userId) {
		if (!this.friendsLoaded) return true;
		return this.friends.has(String(userId));
	}

	async getMessage(messageId) {
		try {
			return await this.call('get_msg', { message_id: Number(messageId) || messageId });
		} catch {
			return null;
		}
	}

	async getForwardMessage(forwardId) {
		const fid = String(forwardId ?? '').trim();
		if (!fid) return null;
		try {
			const res = await this.call('get_forward_msg', { id: fid }, 8000);
			if (res) return res;
		} catch { /* try fallback param */ }
		try {
			return await this.call('get_forward_msg', { message_id: fid }, 8000);
		} catch {
			return null;
		}
	}

	async setTyping(userId, eventType = 1) {
		try {
			await this.call('set_input_status', { user_id: Number(userId) || userId, event_type: eventType }, 3000);
			return true;
		} catch {
			return false;
		}
	}

	async markPrivateRead(userId) {
		try {
			await this.call('mark_private_msg_as_read', { user_id: Number(userId) || userId }, 3000);
			return true;
		} catch {
			return false;
		}
	}

	async sendPoke(userId) {
		const uid = Number(userId) || userId;
		try {
			await this.call('friend_poke', { user_id: uid }, 5000);
			return true;
		} catch {
			try {
				await this.call('send_poke', { user_id: uid }, 5000);
				return true;
			} catch {
				return false;
			}
		}
	}

	async sendCustomFace(userId, emojiId, replyTo = undefined) {
		const params = { user_id: Number(userId) || userId, emoji_id: String(emojiId) };
		if (replyTo !== undefined && replyTo !== '') params.reply_to = Number(replyTo) || replyTo;
		const data = await this.call('send_custom_face', params);
		return String(data?.message_id ?? '');
	}

	async deleteMessage(messageId) {
		try {
			await this.call('delete_msg', { message_id: Number(messageId) || messageId }, 5000);
			return true;
		} catch {
			return false;
		}
	}

	async fetchFriendHistory(userId, count = 15) {
		try {
			const data = await this.call('get_friend_msg_history', { user_id: Number(userId) || userId, count }, 8000);
			const rows = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [];
			return rows.sort((a, b) => Number(a.time ?? 0) - Number(b.time ?? 0));
		} catch {
			return [];
		}
	}

	async setOnlineStatus(status = 10, extStatus = 0, batteryStatus = 0) {
		try {
			await this.call('set_online_status', { status, ext_status: extStatus, battery_status: batteryStatus }, 3000);
			return true;
		} catch {
			return false;
		}
	}

	async markGroupRead(groupId) {
		try {
			await this.call('mark_group_msg_as_read', { group_id: Number(groupId) || groupId }, 3000);
			return true;
		} catch {
			return false;
		}
	}

	async sendGroupPoke(groupId, userId) {
		try {
			await this.call('group_poke', { group_id: Number(groupId) || groupId, user_id: Number(userId) || userId }, 5000);
			return true;
		} catch {
			return false;
		}
	}

	async setMsgEmojiLike(messageId, emojiId = '76') {
		try {
			await this.call('set_msg_emoji_like', { message_id: Number(messageId) || messageId, emoji_id: String(emojiId) }, 5000);
			return true;
		} catch {
			return false;
		}
	}

	async fetchGroupHistory(groupId, count = 15) {
		try {
			const data = await this.call('get_group_msg_history', { group_id: Number(groupId) || groupId, count }, 8000);
			const rows = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [];
			return rows.sort((a, b) => Number(a.time ?? 0) - Number(b.time ?? 0));
		} catch {
			return [];
		}
	}

	async send(channelId, segments) {
		const rawCid = String(channelId ?? '').trim();
		const [kind, id] = /^\d{5,13}$/.test(rawCid) ? ['private', rawCid] : rawCid.split(':');
		if (!id) throw new Error(`发送目标无效: ${channelId}`);
		const hasMedia = Array.isArray(segments) && segments.some((s) => s && ['record', 'video', 'image'].includes(s.type));
		const timeoutMs = hasMedia ? 45_000 : CALL_TIMEOUT_MS;
		if (kind === 'group') {
			const data = await this.call('send_group_msg', { group_id: Number(id) || id, message: segments }, timeoutMs);
			return String(data?.message_id ?? '');
		}
		if (kind === 'private') {
			const data = await this.call('send_private_msg', { user_id: Number(id) || id, message: segments }, timeoutMs);
			return String(data?.message_id ?? '');
		}
		throw new OneBotError(`不支持的 QQ 发送通道: ${channelId}`, { retcode: -1, action: 'send' });
	}
}
