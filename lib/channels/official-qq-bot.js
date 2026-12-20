/**
 * official-qq-bot.js —— 腾讯官方 QQ 开放平台 Bot API v2 客户端（零依赖 OAuth2 + Gateway WS + Passive/Active Send）。
 * 100% 合规官方通道：零踢下线、零封号风险，支持 C2C 私聊、群 @ 机器人及自动主备热切换兜底。
 */
import { OneBotError } from './onebot-forward-ws.js';

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const PROD_API_BASE = 'https://api.sgroup.qq.com';
const SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com';
const INTENTS_GROUP_AND_C2C = (1 << 25) | (1 << 30);

/** 将官方 QQ Bot API v2 Dispatch 载荷转换为归一化 OneBot 事件格式。 */
export function officialDispatchToOneBotEvent(eventType, payload, { selfId = '' } = {}) {
	if (!payload || typeof payload !== 'object') return null;
	const botSelfId = String(selfId || 'official_bot');
	const text = String(payload.content ?? '').trim().replace(/^\/\s*(?!(?:鱼|夸))/, '').trim();
	const segs = [];
	if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
		segs.push({ type: 'at', data: { qq: botSelfId } });
	}
	if (text) segs.push({ type: 'text', data: { text } });
	if (Array.isArray(payload.attachments)) {
		for (const att of payload.attachments) {
			const ct = String(att?.content_type ?? '').toLowerCase();
			if (ct.startsWith('image/') && att?.url) {
				segs.push({ type: 'image', data: { url: String(att.url), file: String(att.url) } });
			} else if (ct === 'video' || ct.startsWith('video/')) {
				const url = String(att.url || '');
				segs.push({ type: 'video', data: { url: url.startsWith('//') ? `https:${url}` : url } });
			}
		}
	}

	const timeSec = payload.timestamp ? Math.floor(new Date(payload.timestamp).getTime() / 1000) : Math.floor(Date.now() / 1000);
	if (eventType === 'C2C_MESSAGE_CREATE') {
		const uid = String(payload.author?.user_openid || payload.author?.id || '');
		if (!uid) return null;
		return {
			post_type: 'message',
			message_type: 'private',
			sub_type: 'friend',
			self_id: botSelfId,
			user_id: uid,
			message_id: String(payload.id ?? ''),
			time: Number.isFinite(timeSec) ? timeSec : Math.floor(Date.now() / 1000),
			sender: { user_id: uid, nickname: String(payload.author?.username || `QQ用户_${uid.slice(0, 6)}`) },
			message: segs
		};
	}

	if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
		const gid = String(payload.group_openid || payload.group_id || '');
		const uid = String(payload.author?.member_openid || payload.author?.user_openid || payload.author?.id || '');
		if (!gid || !uid) return null;
		return {
			post_type: 'message',
			message_type: 'group',
			sub_type: 'normal',
			self_id: botSelfId,
			user_id: uid,
			group_id: gid,
			message_id: String(payload.id ?? ''),
			time: Number.isFinite(timeSec) ? timeSec : Math.floor(Date.now() / 1000),
			sender: { user_id: uid, nickname: String(payload.author?.username || `群友_${uid.slice(0, 6)}`) },
			message: segs
		};
	}

	return null;
}

export class OfficialQqBotChannel {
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
		this.friends = new Set();
		this.friendsLoaded = false;

		this.token = '';
		this.tokenExpiresAt = 0;
		this.sessionId = '';
		this.lastSeq = null;
		this.heartbeatTimer = null;
		this.reconnectTimer = null;
		this.attempt = 0;
		this.msgSeq = 0;
		this.replyMsgIdByChannel = new Map();
	}

	status() {
		return {
			connected: this.connected,
			selfId: this.selfId,
			nickname: this.nickname,
			lastError: this.lastError,
			connectedAt: this.connectedAt,
			friendCount: this.friends.size,
			autoToken: this.token !== ''
		};
	}

	_apiBase() {
		return this.getConfig?.()?.officialSandbox === true ? SANDBOX_API_BASE : PROD_API_BASE;
	}

	start() {
		this.stopped = false;
		void this._connectAsync();
	}

	stop() {
		this.stopped = true;
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = null;
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		this.closeSocket();
	}

	restart() {
		this.token = '';
		this.tokenExpiresAt = 0;
		this.stop();
		if (this.getConfig?.()?.enabled === true || this.getConfig?.()?.backupEnabled === true) {
			this.start();
		}
	}

	closeSocket() {
		const ws = this.ws;
		this.ws = null;
		this.connected = false;
		if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
		this.heartbeatTimer = null;
		if (ws) {
			try { ws.close(); } catch { /* ignore */ }
		}
	}

	async ensureAccessToken() {
		const cfg = this.getConfig?.() ?? {};
		const appId = String(cfg.officialAppId ?? '').trim();
		const clientSecret = String(cfg.officialClientSecret ?? '').trim();
		if (!appId || !clientSecret) {
			throw new Error('缺少官方 QQ Bot AppID 或 ClientSecret');
		}
		if (this.token && Date.now() < this.tokenExpiresAt - 60_000) {
			return this.token;
		}
		if (typeof this.fetchImpl !== 'function') throw new Error('缺少 fetch 实现');
		const resp = await this.fetchImpl(TOKEN_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ appId, clientSecret })
		});
		const data = await resp.json().catch(() => null);
		if (!resp.ok || !data?.access_token) {
			throw new Error(data?.message || `获取官方 QQ Bot AccessToken 失败 (HTTP ${resp.status})`);
		}
		this.token = String(data.access_token);
		this.tokenExpiresAt = Date.now() + (Number(data.expires_in) || 7200) * 1000;
		return this.token;
	}

	async _connectAsync() {
		if (this.stopped) return;
		try {
			const tok = await this.ensureAccessToken();
			const gwResp = await this.fetchImpl(`${this._apiBase()}/gateway`, {
				method: 'GET',
				headers: { Authorization: `QQBot ${tok}` }
			});
			const gwData = await gwResp.json().catch(() => null);
			const gwUrl = String(gwData?.url || '');
			if (!gwResp.ok || !gwUrl) {
				throw new Error(`获取官方 Gateway 失败 (HTTP ${gwResp.status})`);
			}
			if (this.stopped) return;
			const ws = new this.WebSocketImpl(gwUrl);
			this.ws = ws;
			ws.onmessage = (ev) => {
				if (this.ws !== ws) return;
				const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
				this._handleGatewayPayload(raw, tok);
			};
			ws.onerror = (ev) => {
				if (this.ws !== ws) return;
				this.lastError = String(ev?.message ?? '官方 QQ Bot Gateway 异常');
			};
			ws.onclose = () => {
				if (this.ws !== ws) return;
				this.closeSocket();
				if (!this.stopped) this.scheduleReconnect();
			};
		} catch (err) {
			this.lastError = String(err?.message ?? err);
			this.log('warn', `[fish-core] 官方 QQ Bot 连接失败: ${this.lastError}`);
			if (!this.stopped) this.scheduleReconnect();
		}
	}

	scheduleReconnect() {
		if (this.stopped || this.reconnectTimer) return;
		const delay = Math.min(60_000, 2000 * (2 ** Math.min(4, this.attempt))) + Math.floor(this.random() * 1000);
		this.attempt += 1;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this._connectAsync();
		}, delay);
		this.reconnectTimer.unref?.();
	}

	_handleGatewayPayload(raw, tok) {
		let pkt;
		try { pkt = JSON.parse(raw); } catch { return; }
		if (!pkt || typeof pkt !== 'object') return;
		if (pkt.s !== undefined && pkt.s !== null) this.lastSeq = pkt.s;

		if (pkt.op === 10) {
			const intervalMs = Math.max(5000, Number(pkt.d?.heartbeat_interval) || 30_000);
			if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = setInterval(() => {
				try { this.ws?.send(JSON.stringify({ op: 1, d: this.lastSeq })); } catch { /* ignore */ }
			}, intervalMs);
			this.heartbeatTimer.unref?.();

			const payload = this.sessionId && this.lastSeq !== null
				? { op: 6, d: { token: `QQBot ${tok}`, session_id: this.sessionId, seq: this.lastSeq } }
				: { op: 2, d: { token: `QQBot ${tok}`, intents: INTENTS_GROUP_AND_C2C, shard: [0, 1] } };
			try { this.ws?.send(JSON.stringify(payload)); } catch { /* ignore */ }
			return;
		}

		if (pkt.op === 7 || pkt.op === 9) {
			if (pkt.op === 9) {
				this.sessionId = '';
				this.lastSeq = null;
			}
			this.closeSocket();
			this.scheduleReconnect();
			return;
		}

		if (pkt.op === 0) {
			if (pkt.t === 'READY' || pkt.t === 'RESUMED') {
				this.connected = true;
				this.attempt = 0;
				this.connectedAt = Date.now();
				this.lastError = null;
				if (pkt.d?.session_id) this.sessionId = String(pkt.d.session_id);
				if (pkt.d?.user?.id) this.selfId = String(pkt.d.user.id);
				if (pkt.d?.user?.username) this.nickname = String(pkt.d.user.username);
				void Promise.resolve(this.onConnected()).catch(() => {});
				return;
			}
			const obEv = officialDispatchToOneBotEvent(pkt.t, pkt.d, { selfId: this.selfId });
			if (obEv) {
				const cid = obEv.message_type === 'group' ? `group:${obEv.group_id}` : `private:${obEv.user_id}`;
				if (obEv.message_id) this.replyMsgIdByChannel.set(cid, obEv.message_id);
				try { this.onEvent(obEv); } catch (err) {
					this.log('error', `[fish-core] 官方 QQ Bot 事件处理异常: ${err?.message ?? err}`);
				}
			}
		}
	}

	async call() {
		throw new OneBotError('官方 QQ Bot API 仅支持标准消息收发，不支持非官方 OneBot 扩展接口', { retcode: -1 });
	}

	async refreshFriends() { this.friendsLoaded = false; }
	isFriend() { return true; }
	async getMessage() { return null; }
	async getForwardMessage() { return null; }
	async setTyping() { return false; }
	async markPrivateRead() { return false; }
	async markGroupRead() { return false; }
	async sendPoke() { return false; }
	async sendGroupPoke() { return false; }
	async sendCustomFace() { return ''; }
	async deleteMessage() { return false; }
	async fetchFriendHistory() { return []; }
	async fetchGroupHistory() { return []; }
	async setOnlineStatus() { return false; }
	async setMsgEmojiLike() { return false; }

	async send(channelId, segments) {
		const rawCid = String(channelId ?? '').trim();
		const [kind, id] = rawCid.includes(':') ? rawCid.split(':') : ['private', rawCid];
		if (!id) throw new Error(`发送目标无效: ${channelId}`);
		// 这个适配器目前只实现 msg_type=0。不能把媒体丢掉后发送空格或半条消息。
		const parts = Array.isArray(segments) ? segments : [];
		const media = parts.find(s => !['text', 'reply', 'at'].includes(s?.type));
		if (media) throw new Error(`官方 QQ 文字通道不支持此消息段: unsupported ${media.type} segment`);
		const textParts = parts
			.filter((s) => s?.type === 'text' && s?.data?.text)
			.map((s) => String(s.data.text));
		const content = textParts.join('');
		if (!content.trim()) throw new Error('官方 QQ 文字通道不支持空消息');
		const tok = await this.ensureAccessToken();
		const replyRef = this.replyMsgIdByChannel.get(`${kind}:${id}`) || '';
		this.msgSeq = (this.msgSeq % 65535) + 1;

		const endpoint = kind === 'group'
			? `${this._apiBase()}/v2/groups/${encodeURIComponent(id)}/messages`
			: `${this._apiBase()}/v2/users/${encodeURIComponent(id)}/messages`;
		const body = {
			content,
			msg_type: 0,
			msg_seq: this.msgSeq,
			...(replyRef ? { msg_id: replyRef } : {})
		};
		const resp = await this.fetchImpl(endpoint, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Authorization: `QQBot ${tok}`
			},
			body: JSON.stringify(body)
		});
		const data = await resp.json().catch(() => null);
		if (!resp.ok) {
			throw new OneBotError(data?.message || `官方 QQ Bot 发送失败 (HTTP ${resp.status})`, {
				retcode: data?.code ?? resp.status,
				action: 'official_send'
			});
		}
		return String(data?.id ?? '');
	}
}
