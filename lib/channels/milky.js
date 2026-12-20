/**
 * milky.js —— Milky Protocol (MIT) 客户端适配器（REST Action API + WebSocket 事件流）。
 * 支持对接任意实现 Milky 协议的 QQ 后端（如 Lagrange.Milky / Yoghourt / 社区 Milky 网关），
 * 并在内部无缝转换为标准 OneBot v11 归一化事件供 QqGateway 消费。
 */
import { OneBotError } from './onebot-forward-ws.js';

const RECONNECT_STEPS_MS = [2000, 5000, 15_000, 30_000, 60_000];
const CALL_TIMEOUT_MS = 15_000;
const FRIEND_REFRESH_MS = 10 * 60_000;

/** 将 Milky 入站事件对象转换为标准 OneBot v11 事件对象。 */
export function milkyMessageToOneBotEvent(evt, { selfId = '' } = {}) {
	if (!evt || typeof evt !== 'object') return null;
	const evType = String(evt.event_type ?? evt.type ?? '').trim();
	const d = evt.data && typeof evt.data === 'object' ? evt.data : evt;
	const botSelfId = String(evt.self_id ?? selfId ?? '');

	if (evType === 'message_receive') {
		const scene = String(d.message_scene ?? d.scene ?? 'friend');
		const isGroup = scene === 'group';
		const peerId = String(d.peer_id ?? d.group_id ?? d.user_id ?? '');
		const senderId = String(d.sender_id ?? d.user_id ?? peerId);
		const rawSegs = Array.isArray(d.segments) ? d.segments : (Array.isArray(d.message?.segments) ? d.message.segments : []);
		const obSegs = rawSegs.map((s) => {
			if (!s || typeof s !== 'object') return null;
			const sd = s.data ?? s;
			switch (s.type) {
				case 'text':
					return { type: 'text', data: { text: String(sd.text ?? '') } };
				case 'mention':
					return { type: 'at', data: { qq: String(sd.user_id ?? sd.qq ?? '') } };
				case 'mention_all':
					return { type: 'at', data: { qq: 'all' } };
				case 'reply':
					return { type: 'reply', data: { id: String(sd.message_seq ?? sd.id ?? '') } };
				case 'image':
					return {
						type: 'image',
						data: {
							url: String(sd.temp_url ?? sd.url ?? ''),
							file: String(sd.resource_id ?? sd.uri ?? sd.temp_url ?? sd.url ?? ''),
							sub_type: sd.sub_type === 'sticker' || sd.sub_type === 1 ? 1 : 0
						}
					};
				case 'video':
					return { type: 'video', data: {
						url: sd.temp_url || sd.url || sd.uri, resource_id: sd.resource_id, file: sd.file, base64: sd.base64
					} };
				case 'record':
					return {
						type: 'record',
						data: {
							url: String(sd.temp_url ?? sd.url ?? ''),
							file: String(sd.resource_id ?? sd.uri ?? sd.temp_url ?? '')
						}
					};
				case 'face':
					return { type: 'face', data: { id: String(sd.face_id ?? sd.id ?? '') } };
				default:
					return { type: String(s.type || 'text'), data: sd };
			}
		}).filter(Boolean);

		const nick = String(
			d.group_member?.card ||
			d.group_member?.nickname ||
			d.friend?.remark ||
			d.friend?.nickname ||
			d.sender?.nickname ||
			senderId
		);
		return {
			post_type: 'message',
			message_type: isGroup ? 'group' : 'private',
			sub_type: isGroup ? 'normal' : (scene === 'temp' ? 'group' : 'friend'),
			self_id: botSelfId,
			user_id: senderId,
			...(isGroup ? { group_id: peerId } : {}),
			message_id: String(d.message_seq ?? d.message_id ?? ''),
			time: Number(d.time ?? Math.floor(Date.now() / 1000)),
			sender: { user_id: senderId, nickname: nick, ...(d.group_member?.card ? { card: String(d.group_member.card) } : {}) },
			message: obSegs
		};
	}

	if (evType === 'message_recall') {
		const isGroup = String(d.message_scene || '') === 'group';
		return {
			post_type: 'notice',
			notice_type: isGroup ? 'group_recall' : 'friend_recall',
			self_id: botSelfId,
			user_id: String(d.sender_id ?? d.operator_id ?? ''),
			...(isGroup ? { group_id: String(d.peer_id ?? '') } : {}),
			message_id: String(d.message_seq ?? '')
		};
	}

	if (evType === 'friend_nudge' || evType === 'group_nudge') {
		const isGroup = evType === 'group_nudge';
		return {
			post_type: 'notice',
			notice_type: 'notify',
			sub_type: 'poke',
			self_id: botSelfId,
			user_id: String(d.sender_id ?? ''),
			target_id: String(d.receiver_id ?? botSelfId),
			...(isGroup ? { group_id: String(d.group_id ?? '') } : {})
		};
	}

	return null;
}

/** 将内部 OneBot 消息段数组转为 Milky OutgoingSegment 数组。 */
export function oneBotSegmentsToMilky(segments = []) {
	const out = [];
	for (const seg of Array.isArray(segments) ? segments : []) {
		if (!seg || typeof seg !== 'object') continue;
		const d = seg.data ?? {};
		if (seg.type === 'text') {
			out.push({ type: 'text', data: { text: String(d.text ?? '') } });
		} else if (seg.type === 'at') {
			const qq = String(d.qq ?? '').trim();
			if (qq === 'all') out.push({ type: 'mention_all', data: {} });
			else if (qq) out.push({ type: 'mention', data: { user_id: Number(qq) || qq } });
		} else if (seg.type === 'reply') {
			const id = String(d.id ?? '').trim();
			if (id) out.push({ type: 'reply', data: { message_seq: Number(id) || id } });
		} else if (seg.type === 'image') {
			const uri = String(d.file ?? d.url ?? '');
			if (uri) out.push({ type: 'image', data: { uri, sub_type: d.sub_type === 1 ? 'sticker' : 'normal' } });
		} else if (seg.type === 'record') {
			const uri = String(d.file ?? d.url ?? '');
			if (uri) out.push({ type: 'record', data: { uri } });
		}
	}
	return out;
}

export class MilkyChannel {
	constructor({ getConfig, log = () => {}, onEvent = () => {}, onConnected = () => {}, WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch, random = Math.random }) {
		this.getConfig = getConfig;
		this.log = log;
		this.onEvent = onEvent;
		this.onConnected = onConnected;
		this.WebSocketImpl = WebSocketImpl;
		this.fetchImpl = fetchImpl;
		this.random = random;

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
			autoToken: false
		};
	}

	_baseUrl() {
		return String(this.getConfig?.()?.milkyBaseUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
	}

	_eventWsUrl() {
		const cfg = this.getConfig?.() ?? {};
		const custom = String(cfg.milkyEventUrl ?? '').trim();
		const tok = String(cfg.accessToken ?? '').trim();
		const target = custom || `${this._baseUrl().replace(/^http/i, 'ws')}/event`;
		const url = new URL(target);
		if (tok && !url.searchParams.has('access_token')) url.searchParams.set('access_token', tok);
		return url.toString();
	}

	start() {
		this.stopped = false;
		this.connect();
		if (this.friendTimer === null) {
			this.friendTimer = setInterval(() => {
				if (this.connected) void this.refreshFriends();
			}, FRIEND_REFRESH_MS);
			this.friendTimer.unref?.();
		}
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
		this.stop();
		if (this.getConfig?.()?.enabled === true) this.start();
	}

	closeSocket() {
		const ws = this.ws;
		this.ws = null;
		this.connected = false;
		if (ws) {
			try { ws.close(); } catch { /* ignore */ }
		}
	}

	connect() {
		if (this.stopped) return;
		if (typeof this.WebSocketImpl !== 'function') {
			this.lastError = '当前 Node 环境缺少内置 WebSocket';
			return;
		}
		let ws;
		try {
			ws = new this.WebSocketImpl(this._eventWsUrl());
		} catch (err) {
			this.lastError = `Milky WS 地址无效: ${err?.message ?? err}`;
			return;
		}
		this.ws = ws;
		ws.onopen = () => {
			if (this.ws !== ws) return;
			this.connected = true;
			this.attempt = 0;
			this.lastError = null;
			this.connectedAt = Date.now();
			void this.afterOpen();
		};
		ws.onmessage = (ev) => {
			if (this.ws !== ws) return;
			const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
			let parsed;
			try { parsed = JSON.parse(raw); } catch { return; }
			const obEv = milkyMessageToOneBotEvent(parsed, { selfId: this.selfId });
			if (obEv) {
				try { this.onEvent(obEv); } catch (err) {
					this.log('error', `[fish-core] Milky 入站事件处理异常: ${err?.message ?? err}`);
				}
			}
		};
		ws.onerror = (ev) => {
			if (this.ws !== ws) return;
			this.lastError = String(ev?.message ?? 'Milky WebSocket 连接异常');
		};
		ws.onclose = (ev) => {
			if (this.ws !== ws) return;
			this.closeSocket();
			const code = Number(ev?.code);
			if (code === 1008 || code === 4001 || code === 403) {
				this.lastError = `Milky 访问令牌被拒绝 (code ${code})`;
				this.log('error', `[fish-core] ${this.lastError}`);
				return;
			}
			this.lastError = `Milky 连接断开 (code ${Number.isFinite(code) ? code : '?'})`;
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
			this.selfId = String(info?.uin ?? info?.user_id ?? this.selfId ?? '');
			this.nickname = String(info?.nickname ?? '');
		} catch (err) {
			this.log('warn', `[fish-core] Milky get_login_info 失败: ${err?.message ?? err}`);
		}
		await this.refreshFriends();
		try { await this.onConnected(); } catch (err) {
			this.log('warn', `[fish-core] Milky 重连回调异常: ${err?.message ?? err}`);
		}
	}

	async call(action, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
		if (typeof this.fetchImpl !== 'function') throw new Error('Milky 缺少 fetch 实现');
		const url = `${this._baseUrl()}/api/${String(action).replace(/^\/+/, '')}`;
		const tok = String(this.getConfig?.()?.accessToken ?? '').trim();
		const headers = { 'Content-Type': 'application/json' };
		if (tok) headers.Authorization = `Bearer ${tok}`;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		timer.unref?.();
		try {
			const resp = await this.fetchImpl(url, {
				method: 'POST',
				headers,
				body: JSON.stringify(params ?? {}),
				signal: controller.signal
			});
			const data = await resp.json().catch(() => null);
			if (!resp.ok || (data && data.status === 'failed') || (data && Number.isFinite(data.retcode) && data.retcode !== 0)) {
				const reason = data?.message || `Milky HTTP ${resp.status}`;
				throw new OneBotError(reason, { retcode: data?.retcode ?? resp.status, action });
			}
			return data?.data ?? data;
		} finally {
			clearTimeout(timer);
		}
	}

	async refreshFriends() {
		try {
			const data = await this.call('get_friend_list', {});
			const rows = Array.isArray(data?.friends) ? data.friends : Array.isArray(data) ? data : [];
			this.friends = new Set(rows.map((f) => String(f?.user_id ?? f?.uin ?? '')).filter(Boolean));
			this.friendsLoaded = true;
		} catch (err) {
			this.log('warn', `[fish-core] Milky 刷新好友列表失败: ${err?.message ?? err}`);
		}
	}

	isFriend(userId) {
		if (!this.friendsLoaded) return true;
		return this.friends.has(String(userId));
	}

	async getMessage() { return null; }
	async getForwardMessage() { return null; }
	async setTyping() { return false; }
	async markPrivateRead() { return false; }
	async markGroupRead() { return false; }
	async sendCustomFace() { return ''; }
	async setOnlineStatus() { return false; }
	async setMsgEmojiLike() { return false; }
	async fetchFriendHistory() { return []; }
	async fetchGroupHistory() { return []; }

	async sendPoke(userId) {
		try { await this.call('send_friend_nudge', { user_id: Number(userId) || userId }, 5000); return true; } catch { return false; }
	}

	async sendGroupPoke(groupId, userId) {
		try { await this.call('send_group_nudge', { group_id: Number(groupId) || groupId, user_id: Number(userId) || userId }, 5000); return true; } catch { return false; }
	}

	async deleteMessage() { return false; }

	async send(channelId, segments) {
		const rawCid = String(channelId ?? '').trim();
		const [kind, id] = /^\d{5,13}$/.test(rawCid) ? ['private', rawCid] : rawCid.split(':');
		if (!id) throw new Error(`发送目标无效: ${channelId}`);
		const milkySegs = oneBotSegmentsToMilky(segments);
		const hasMedia = Array.isArray(segments) && segments.some((s) => s && ['record', 'video', 'image'].includes(s.type));
		const timeoutMs = hasMedia ? 45_000 : CALL_TIMEOUT_MS;
		if (kind === 'group') {
			const res = await this.call('send_group_message', { group_id: Number(id) || id, message: milkySegs }, timeoutMs);
			return String(res?.message_seq ?? '');
		}
		if (kind === 'private') {
			const res = await this.call('send_private_message', { user_id: Number(id) || id, message: milkySegs }, timeoutMs);
			return String(res?.message_seq ?? '');
		}
		throw new OneBotError(`不支持的 Milky 发送通道: ${channelId}`, { retcode: -1, action: 'send' });
	}
}
