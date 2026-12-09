/**
 * qq-bridge.js —— 原生融合型 B1 多协议 QQ 网关（替代单一 SnowLuma 客户端）。
 *
 * 统一汇聚四类后端（OneBot v11 正向 WS / OneBot v11 反向 WS / Milky MIT / 官方 QQ Bot API），
 * 提供按端防踢防封画像（standard / napcat_safe / protocol_strict / official_bot）与主备断流热切换。
 */
import { SnowLumaChannel } from './snowluma.js';
import { OneBotReverseWsChannel } from './onebot-reverse-ws.js';
import { MilkyChannel } from './milky.js';
import { OfficialQqBotChannel } from './official-qq-bot.js';
import { findSnowlumaToken } from './snowluma-token.js';

export const RISK_PROFILES = Object.freeze({
	standard: {
		label: '标准全能力',
		allowTyping: true,
		typingCooldownMs: 0,
		allowReadReceipt: true,
		allowPoke: true,
		allowCustomFace: true,
		allowOnlineStatus: true,
		allowEmojiLike: true,
		maxHistoryCount: 15
	},
	napcat_safe: {
		label: 'NapCat 抗踢稳健',
		allowTyping: true,
		typingCooldownMs: 20_000,
		allowReadReceipt: true,
		allowPoke: false,
		allowCustomFace: false,
		allowOnlineStatus: false,
		allowEmojiLike: true,
		maxHistoryCount: 8
	},
	protocol_strict: {
		label: '协议极简防封',
		allowTyping: false,
		typingCooldownMs: 60_000,
		allowReadReceipt: false,
		allowPoke: false,
		allowCustomFace: false,
		allowOnlineStatus: false,
		allowEmojiLike: false,
		maxHistoryCount: 0
	},
	official_bot: {
		label: '官方 Bot 合规',
		allowTyping: false,
		typingCooldownMs: 60_000,
		allowReadReceipt: false,
		allowPoke: false,
		allowCustomFace: false,
		allowOnlineStatus: false,
		allowEmojiLike: false,
		maxHistoryCount: 0
	}
});

export class QqBridgeChannel {
	constructor({
		getConfig,
		log = () => {},
		onEvent = () => {},
		onConnected = () => {},
		WebSocketImpl = globalThis.WebSocket,
		fetchImpl = globalThis.fetch,
		findToken = findSnowlumaToken,
		random = Math.random,
		now = () => Date.now()
	}) {
		this.getConfig = getConfig;
		this.log = log;
		this.onEvent = onEvent;
		this.onConnected = onConnected;
		this.WebSocketImpl = WebSocketImpl;
		this.fetchImpl = fetchImpl;
		this.findToken = findToken;
		this.random = random;
		this.now = now;

		this.primary = null;
		this.backup = null;
		this.primaryKind = '';
		this.backupKind = '';
		this.activeRole = 'primary'; // 'primary' | 'backup'
		this.stopped = true;
		this.primaryDisconnectedSince = 0;
		this.failoverCount = 0;
		this.monitorTimer = null;
		this.typingLastAt = new Map();

		this._buildAdapters();
	}

	_cfg() {
		return this.getConfig?.() ?? {};
	}

	_riskProfileName() {
		const raw = String(this._cfg().riskProfile || 'standard');
		if (RISK_PROFILES[raw]) return raw;
		return this._activeKind() === 'official_bot' ? 'official_bot' : 'standard';
	}

	_risk() {
		return RISK_PROFILES[this._riskProfileName()] ?? RISK_PROFILES.standard;
	}

	_createAdapter(kind, { isBackup = false } = {}) {
		const getAdapterConfig = () => {
			const base = this._cfg();
			if (!isBackup) return base;
			return {
				...base,
				wsUrl: base.backupWsUrl || base.wsUrl,
				accessToken: base.backupAccessToken !== undefined && base.backupAccessToken !== '' ? base.backupAccessToken : base.accessToken,
				milkyBaseUrl: base.backupMilkyBaseUrl || base.milkyBaseUrl
			};
		};
		const roleTag = isBackup ? 'backup' : 'primary';
		const emitConnected = () => {
			if (!isBackup && this.activeRole === 'backup') {
				this.switchToPrimary();
			}
			if (this.activeRole === roleTag) {
				return this.onConnected();
			}
		};
		const emitEvent = (ev) => {
			if (this.activeRole !== roleTag) return;
			return this.onEvent(ev);
		};

		if (kind === 'onebot_reverse_ws') {
			return new OneBotReverseWsChannel({
				getConfig: getAdapterConfig,
				log: this.log,
				onConnected: emitConnected,
				onEvent: emitEvent
			});
		}
		if (kind === 'milky') {
			return new MilkyChannel({
				getConfig: getAdapterConfig,
				log: this.log,
				onConnected: emitConnected,
				onEvent: emitEvent,
				WebSocketImpl: this.WebSocketImpl,
				fetchImpl: this.fetchImpl,
				random: this.random
			});
		}
		if (kind === 'official_bot') {
			return new OfficialQqBotChannel({
				getConfig: getAdapterConfig,
				log: this.log,
				onConnected: emitConnected,
				onEvent: emitEvent,
				WebSocketImpl: this.WebSocketImpl,
				fetchImpl: this.fetchImpl,
				random: this.random
			});
		}
		return new SnowLumaChannel({
			getConfig: getAdapterConfig,
			log: this.log,
			onConnected: emitConnected,
			onEvent: emitEvent,
			WebSocketImpl: this.WebSocketImpl,
			findToken: this.findToken,
			random: this.random
		});
	}

	_buildAdapters() {
		const cfg = this._cfg();
		this.primaryKind = String(cfg.backend || 'onebot_ws');
		this.primary = this._createAdapter(this.primaryKind, { isBackup: false });
		this.backupKind = cfg.backupEnabled === true ? String(cfg.backupBackend || 'official_bot') : '';
		this.backup = this.backupKind ? this._createAdapter(this.backupKind, { isBackup: true }) : null;
		this.activeRole = 'primary';
	}

	_activeKind() {
		return this.activeRole === 'backup' && this.backup ? this.backupKind : this.primaryKind;
	}

	_active() {
		return this.activeRole === 'backup' && this.backup ? this.backup : this.primary;
	}

	get connected() {
		return Boolean(this._active()?.connected);
	}

	get selfId() {
		return String(this._active()?.selfId ?? '');
	}

	set selfId(v) {
		const active = this._active();
		if (active) active.selfId = String(v ?? '');
	}

	get nickname() {
		return String(this._active()?.nickname ?? '');
	}

	get lastError() {
		return this._active()?.lastError ?? null;
	}

	get friendsLoaded() {
		return Boolean(this._active()?.friendsLoaded);
	}

	get friends() {
		return this._active()?.friends ?? new Set();
	}

	status() {
		const activeSt = this._active()?.status?.() ?? {};
		const primSt = this.primary?.status?.() ?? {};
		return {
			...activeSt,
			backend: this.primaryKind,
			activeBackend: this._activeKind(),
			activeRole: this.activeRole,
			riskProfile: this._riskProfileName(),
			failoverCount: this.failoverCount,
			backupEnabled: Boolean(this.backup),
			backupBackend: this.backupKind,
			reverseWsListening: Boolean(primSt.listening),
			listenPort: primSt.listenPort || 0
		};
	}

	start() {
		this.stopped = false;
		this.activeRole = 'primary';
		this.primaryDisconnectedSince = 0;
		this.primary?.start?.();
		if (this.backup && !this.monitorTimer) {
			this.monitorTimer = setInterval(() => this._checkFailover(), 5000);
			this.monitorTimer.unref?.();
		}
	}

	stop() {
		this.stopped = true;
		if (this.monitorTimer) clearInterval(this.monitorTimer);
		this.monitorTimer = null;
		this.primary?.stop?.();
		this.backup?.stop?.();
	}

	restart() {
		this.stop();
		this._buildAdapters();
		if (this._cfg().enabled === true) {
			this.start();
		}
	}

	switchToBackup() {
		if (!this.backup || this.activeRole === 'backup') return false;
		this.activeRole = 'backup';
		this.failoverCount += 1;
		this.backup.start?.();
		this.log('warn', `[fish-core] QQ 主通道 (${this.primaryKind}) 离线超时，已自动热切换至备用通道 (${this.backupKind})`);
		return true;
	}

	switchToPrimary() {
		if (this.activeRole === 'primary') return false;
		this.activeRole = 'primary';
		this.primaryDisconnectedSince = 0;
		this.backup?.stop?.();
		this.log('info', `[fish-core] QQ 主通道 (${this.primaryKind}) 已恢复在线，已自动切回主通道`);
		return true;
	}

	_checkFailover() {
		if (this.stopped || !this.backup) return;
		const ts = this.now();
		if (this.primary?.connected) {
			this.primaryDisconnectedSince = 0;
			if (this.activeRole === 'backup') {
				this.switchToPrimary();
			}
			return;
		}
		if (!this.primaryDisconnectedSince) {
			this.primaryDisconnectedSince = ts;
			return;
		}
		const threshold = Math.max(5000, Number(this._cfg().failoverDelayMs) || 15_000);
		if (this.activeRole === 'primary' && ts - this.primaryDisconnectedSince >= threshold) {
			this.switchToBackup();
		}
	}

	handleFrame(raw) {
		return this._active()?.handleFrame?.(raw);
	}

	call(action, params = {}, timeoutMs) {
		return this._active().call(action, params, timeoutMs);
	}

	send(channelId, segments) {
		return this._active().send(channelId, segments);
	}

	refreshFriends() {
		return this._active()?.refreshFriends?.();
	}

	isFriend(userId) {
		const a = this._active();
		return typeof a?.isFriend === 'function' ? a.isFriend(userId) : true;
	}

	getMessage(messageId) {
		return this._active()?.getMessage?.(messageId) ?? Promise.resolve(null);
	}

	getForwardMessage(forwardId) {
		return this._active()?.getForwardMessage?.(forwardId) ?? Promise.resolve(null);
	}

	deleteMessage(messageId) {
		return this._active()?.deleteMessage?.(messageId) ?? Promise.resolve(false);
	}

	async setTyping(userId, eventType = 1) {
		const r = this._risk();
		if (!r.allowTyping) return false;
		if (r.typingCooldownMs > 0) {
			const ts = this.now();
			const key = String(userId || '');
			if (ts - (this.typingLastAt.get(key) || 0) < r.typingCooldownMs) return false;
			this.typingLastAt.set(key, ts);
		}
		return (await this._active()?.setTyping?.(userId, eventType)) ?? false;
	}

	async markPrivateRead(userId) {
		if (!this._risk().allowReadReceipt) return false;
		return (await this._active()?.markPrivateRead?.(userId)) ?? false;
	}

	async markGroupRead(groupId) {
		if (!this._risk().allowReadReceipt) return false;
		return (await this._active()?.markGroupRead?.(groupId)) ?? false;
	}

	async sendPoke(userId) {
		if (!this._risk().allowPoke) return false;
		return (await this._active()?.sendPoke?.(userId)) ?? false;
	}

	async sendGroupPoke(groupId, userId) {
		if (!this._risk().allowPoke) return false;
		return (await this._active()?.sendGroupPoke?.(groupId, userId)) ?? false;
	}

	async sendCustomFace(userId, emojiId, replyTo = undefined) {
		if (!this._risk().allowCustomFace) return '';
		return (await this._active()?.sendCustomFace?.(userId, emojiId, replyTo)) ?? '';
	}

	async fetchFriendHistory(userId, count = 15) {
		const cap = this._risk().maxHistoryCount;
		if (cap <= 0) return [];
		return (await this._active()?.fetchFriendHistory?.(userId, Math.min(count, cap))) ?? [];
	}

	async fetchGroupHistory(groupId, count = 15) {
		const cap = this._risk().maxHistoryCount;
		if (cap <= 0) return [];
		return (await this._active()?.fetchGroupHistory?.(groupId, Math.min(count, cap))) ?? [];
	}

	async setOnlineStatus(status = 10, extStatus = 0, batteryStatus = 0) {
		if (!this._risk().allowOnlineStatus) return false;
		return (await this._active()?.setOnlineStatus?.(status, extStatus, batteryStatus)) ?? false;
	}

	async setMsgEmojiLike(messageId, emojiId = '76') {
		if (!this._risk().allowEmojiLike) return false;
		return (await this._active()?.setMsgEmojiLike?.(messageId, emojiId)) ?? false;
	}
}
