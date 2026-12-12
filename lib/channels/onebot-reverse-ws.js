/**
 * onebot-reverse-ws.js —— 零依赖 OneBot v11 反向 WebSocket 服务端（RFC 6455 原生实现）。
 * 兼容 NapCatQQ / Lagrange / LLOneBot 等主动连入本地端口的场景，彻底消除外部连入方向限制。
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { OneBotError } from './onebot-forward-ws.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const CALL_TIMEOUT_MS = 15_000;
const FRIEND_REFRESH_MS = 10 * 60_000;

/** 编码 RFC 6455 服务端发送帧（服务端不加掩码）。 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
	const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload ?? ''), 'utf8');
	const len = buf.length;
	let header;
	if (len < 126) {
		header = Buffer.allocUnsafe(2);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = len;
	} else if (len <= 0xffff) {
		header = Buffer.allocUnsafe(4);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	} else {
		header = Buffer.allocUnsafe(10);
		header[0] = 0x80 | (opcode & 0x0f);
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	return Buffer.concat([header, buf]);
}

/** 解码 RFC 6455 WebSocket 字节流，返回已完整解码的帧与剩余半包缓冲。 */
export function decodeWsFrames(buffer) {
	const frames = [];
	let offset = 0;
	while (offset + 2 <= buffer.length) {
		const b0 = buffer[offset];
		const b1 = buffer[offset + 1];
		const fin = (b0 & 0x80) !== 0;
		const opcode = b0 & 0x0f;
		const masked = (b1 & 0x80) !== 0;
		let payloadLen = b1 & 0x7f;
		let cursor = offset + 2;

		if (payloadLen === 126) {
			if (cursor + 2 > buffer.length) break;
			payloadLen = buffer.readUInt16BE(cursor);
			cursor += 2;
		} else if (payloadLen === 127) {
			if (cursor + 8 > buffer.length) break;
			const big = buffer.readBigUInt64BE(cursor);
			if (big > BigInt(32 * 1024 * 1024)) {
				throw new Error('WebSocket frame too large');
			}
			payloadLen = Number(big);
			cursor += 8;
		}

		const maskBytes = masked ? 4 : 0;
		if (cursor + maskBytes + payloadLen > buffer.length) break;

		let payload;
		if (masked) {
			const mask = buffer.subarray(cursor, cursor + 4);
			cursor += 4;
			payload = Buffer.allocUnsafe(payloadLen);
			for (let i = 0; i < payloadLen; i++) {
				payload[i] = buffer[cursor + i] ^ mask[i & 3];
			}
		} else {
			payload = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
		}
		cursor += payloadLen;
		frames.push({ fin, opcode, payload });
		offset = cursor;
	}
	return { frames, rest: buffer.subarray(offset) };
}

export class OneBotReverseWsChannel {
	constructor({ getConfig, log = () => {}, onEvent = () => {}, onConnected = () => {} }) {
		this.getConfig = getConfig;
		this.log = log;
		this.onEvent = onEvent;
		this.onConnected = onConnected;

		this.server = null;
		this.socket = null;
		this.rxBuf = Buffer.alloc(0);
		this.fragChunks = [];
		this.connected = false;
		this.listening = false;
		this.boundPort = 0;
		this.selfId = '';
		this.nickname = '';
		this.lastError = null;
		this.connectedAt = null;
		this.stopped = true;
		this.friendTimer = null;
		this.seq = 0;
		this.pending = new Map();
		this.friends = new Set();
		this.friendsLoaded = false;
	}

	status() {
		const cfg = this.getConfig?.() ?? {};
		return {
			connected: this.connected,
			listening: this.listening,
			listenHost: String(cfg.reverseWsHost || '127.0.0.1'),
			listenPort: this.boundPort || Number(cfg.reverseWsPort || 3002),
			listenPath: String(cfg.reverseWsPath || '/onebot/v11/ws'),
			selfId: this.selfId,
			nickname: this.nickname,
			lastError: this.lastError,
			connectedAt: this.connectedAt,
			friendCount: this.friends.size,
			autoToken: false
		};
	}

	start() {
		this.stopped = false;
		this._startServer();
		if (this.friendTimer === null) {
			this.friendTimer = setInterval(() => {
				if (this.connected) void this.refreshFriends();
			}, FRIEND_REFRESH_MS);
			this.friendTimer.unref?.();
		}
	}

	stop() {
		this.stopped = true;
		if (this.friendTimer !== null) clearInterval(this.friendTimer);
		this.friendTimer = null;
		this.closeClientSocket('service_stopped');
		const srv = this.server;
		this.server = null;
		this.listening = false;
		this.boundPort = 0;
		if (srv) {
			try { srv.close(); } catch { /* ignore */ }
		}
	}

	restart() {
		this.stop();
		if (this.getConfig?.()?.enabled === true) this.start();
	}

	_expectedPath() {
		const raw = String(this.getConfig?.()?.reverseWsPath || '/onebot/v11/ws').trim() || '/';
		return raw.startsWith('/') ? raw : `/${raw}`;
	}

	_verifyToken(req, urlObj) {
		const expected = String(this.getConfig?.()?.accessToken ?? '').trim();
		if (!expected) return true;
		const auth = String(req.headers?.authorization ?? '');
		if (auth === `Bearer ${expected}` || auth === expected) return true;
		const qTok = String(urlObj.searchParams.get('access_token') ?? '');
		if (qTok && qTok === expected) return true;
		const secProto = String(req.headers?.['sec-websocket-protocol'] ?? '');
		if (secProto && secProto.split(',').map((s) => s.trim()).includes(expected)) return true;
		return false;
	}

	_startServer() {
		if (this.server || this.stopped) return;
		const cfg = this.getConfig?.() ?? {};
		const host = String(cfg.reverseWsHost || '127.0.0.1').trim() || '127.0.0.1';
		const rawPort = Number(cfg.reverseWsPort);
		const port = Number.isFinite(rawPort) && rawPort >= 0 ? Math.floor(rawPort) : 3002;

		const srv = createServer((_req, res) => {
			res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
			res.end('Upgrade Required: OneBot v11 Reverse WebSocket');
		});

		srv.on('upgrade', (req, socket) => {
			try {
				const urlObj = new URL(String(req.url || '/'), `http://${req.headers.host || '127.0.0.1'}`);
				const expectedPath = this._expectedPath();
				if (expectedPath !== '/' && urlObj.pathname !== expectedPath) {
					socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
					socket.destroy();
					return;
				}
				if (!this._verifyToken(req, urlObj)) {
					this.lastError = '反向 WS 客户端 access_token 校验失败';
					socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
					socket.destroy();
					return;
				}
				const wsKey = String(req.headers?.['sec-websocket-key'] ?? '').trim();
				if (!wsKey) {
					socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
					socket.destroy();
					return;
				}
				const accept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
				const headers = [
					'HTTP/1.1 101 Switching Protocols',
					'Upgrade: websocket',
					'Connection: Upgrade',
					`Sec-WebSocket-Accept: ${accept}`
				];
				const reqProto = String(req.headers?.['sec-websocket-protocol'] ?? '').split(',')[0]?.trim();
				if (reqProto) headers.push(`Sec-WebSocket-Protocol: ${reqProto}`);
				headers.push('\r\n');
				socket.write(headers.join('\r\n'));

				this.closeClientSocket('replaced_by_new_connection');
				this._attachClientSocket(socket);
			} catch (err) {
				this.lastError = `反向 WS 握手异常: ${err?.message ?? err}`;
				try { socket.destroy(); } catch { /* ignore */ }
			}
		});

		srv.on('error', (err) => {
			this.listening = false;
			this.lastError = `反向 WS 监听失败: ${err?.message ?? err}`;
			this.log('error', `[fish-core] QQ 反向 WS：${this.lastError}`);
		});

		srv.listen(port, host, () => {
			const addr = srv.address();
			this.boundPort = typeof addr === 'object' && addr ? addr.port : port;
			this.listening = true;
			this.lastError = null;
			this.log('info', `[fish-core] QQ 反向 WS 已就绪：ws://${host}:${this.boundPort}${this._expectedPath()}`);
		});
		srv.unref?.();
		this.server = srv;
	}

	_attachClientSocket(socket) {
		this.socket = socket;
		this.rxBuf = Buffer.alloc(0);
		this.fragChunks = [];
		this.connected = true;
		this.connectedAt = Date.now();
		this.lastError = null;

		socket.on('data', (chunk) => {
			if (this.socket !== socket) return;
			this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
			try {
				const { frames, rest } = decodeWsFrames(this.rxBuf);
				this.rxBuf = Buffer.from(rest);
				for (const f of frames) {
					if (f.opcode === 0x8) {
						try { socket.write(encodeWsFrame(0x8, f.payload.subarray(0, 2))); } catch { /* ignore */ }
						this.closeClientSocket('remote_closed');
						return;
					}
					if (f.opcode === 0x9) {
						try { socket.write(encodeWsFrame(0xA, f.payload)); } catch { /* ignore */ }
						continue;
					}
					if (f.opcode === 0xA) continue;
					if (f.opcode === 0x1 || f.opcode === 0x2 || f.opcode === 0x0) {
						if (!f.fin) {
							this.fragChunks.push(f.payload);
							continue;
						}
						const fullPayload = this.fragChunks.length > 0
							? Buffer.concat([...this.fragChunks, f.payload])
							: f.payload;
						this.fragChunks = [];
						this.handleFrame(fullPayload.toString('utf8'));
					}
				}
			} catch (err) {
				this.lastError = `反向 WS 帧解码失败: ${err?.message ?? err}`;
				this.closeClientSocket('frame_decode_error');
			}
		});

		socket.on('error', (err) => {
			if (this.socket !== socket) return;
			this.lastError = `反向 WS 会话异常: ${err?.message ?? err}`;
		});

		socket.on('close', () => {
			if (this.socket !== socket) return;
			this.closeClientSocket('socket_closed');
		});

		void this.afterOpen();
	}

	closeClientSocket(reason = 'closed') {
		const sock = this.socket;
		this.socket = null;
		this.connected = false;
		this.rxBuf = Buffer.alloc(0);
		this.fragChunks = [];
		for (const [, p] of this.pending) {
			clearTimeout(p.timer);
			p.reject(new Error(`QQ 反向 WS 连接已断开 (${reason})`));
		}
		this.pending.clear();
		if (sock) {
			try { sock.destroy(); } catch { /* ignore */ }
		}
	}

	async afterOpen() {
		try {
			const info = await this.call('get_login_info', {});
			this.selfId = String(info?.user_id ?? this.selfId ?? '');
			this.nickname = String(info?.nickname ?? '');
		} catch (err) {
			this.log('warn', `[fish-core] QQ 反向 WS：get_login_info 失败: ${err?.message ?? err}`);
		}
		await this.refreshFriends();
		try { await this.onConnected(); } catch (err) {
			this.log('warn', `[fish-core] QQ 反向 WS：重连补拉回调异常: ${err?.message ?? err}`);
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
			this.log('error', `[fish-core] QQ 反向 WS：入站事件处理异常: ${err?.message ?? err}`);
		}
	}

	call(action, params = {}, timeoutMs = CALL_TIMEOUT_MS) {
		const sock = this.socket;
		if (!sock || !this.connected || sock.destroyed) return Promise.reject(new Error('QQ 反向 WS 客户端未连入'));
		const echo = `fcr-${Date.now().toString(36)}-${++this.seq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(echo);
				reject(new Error(`${action} 调用超时`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(echo, { resolve, reject, timer, action });
			try {
				sock.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ action, params, echo }), 'utf8')));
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
			this.log('warn', `[fish-core] QQ 反向 WS：刷新好友列表失败: ${err?.message ?? err}`);
		}
	}

	isFriend(userId) {
		if (!this.friendsLoaded) return true;
		return this.friends.has(String(userId));
	}

	async getMessage(messageId) {
		try { return await this.call('get_msg', { message_id: Number(messageId) || messageId }); } catch { return null; }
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
		try { await this.call('set_input_status', { user_id: Number(userId) || userId, event_type: eventType }, 3000); return true; } catch { return false; }
	}

	async markPrivateRead(userId) {
		try { await this.call('mark_private_msg_as_read', { user_id: Number(userId) || userId }, 3000); return true; } catch { return false; }
	}

	async markGroupRead(groupId) {
		try { await this.call('mark_group_msg_as_read', { group_id: Number(groupId) || groupId }, 3000); return true; } catch { return false; }
	}

	async sendPoke(userId) {
		const uid = Number(userId) || userId;
		try { await this.call('friend_poke', { user_id: uid }, 5000); return true; } catch {
			try { await this.call('send_poke', { user_id: uid }, 5000); return true; } catch { return false; }
		}
	}

	async sendGroupPoke(groupId, userId) {
		try { await this.call('group_poke', { group_id: Number(groupId) || groupId, user_id: Number(userId) || userId }, 5000); return true; } catch { return false; }
	}

	async sendCustomFace(userId, emojiId, replyTo = undefined) {
		const params = { user_id: Number(userId) || userId, emoji_id: String(emojiId) };
		if (replyTo !== undefined && replyTo !== '') params.reply_to = Number(replyTo) || replyTo;
		const data = await this.call('send_custom_face', params);
		return String(data?.message_id ?? '');
	}

	async deleteMessage(messageId) {
		try { await this.call('delete_msg', { message_id: Number(messageId) || messageId }, 5000); return true; } catch { return false; }
	}

	async fetchFriendHistory(userId, count = 15) {
		try {
			const data = await this.call('get_friend_msg_history', { user_id: Number(userId) || userId, count }, 8000);
			const rows = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [];
			return rows.sort((a, b) => Number(a.time ?? 0) - Number(b.time ?? 0));
		} catch { return []; }
	}

	async fetchGroupHistory(groupId, count = 15) {
		try {
			const data = await this.call('get_group_msg_history', { group_id: Number(groupId) || groupId, count }, 8000);
			const rows = Array.isArray(data) ? data : Array.isArray(data?.messages) ? data.messages : [];
			return rows.sort((a, b) => Number(a.time ?? 0) - Number(b.time ?? 0));
		} catch { return []; }
	}

	async setOnlineStatus(status = 10, extStatus = 0, batteryStatus = 0) {
		try { await this.call('set_online_status', { status, ext_status: extStatus, battery_status: batteryStatus }, 3000); return true; } catch { return false; }
	}

	async setMsgEmojiLike(messageId, emojiId = '76') {
		try { await this.call('set_msg_emoji_like', { message_id: Number(messageId) || messageId, emoji_id: String(emojiId) }, 5000); return true; } catch { return false; }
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
