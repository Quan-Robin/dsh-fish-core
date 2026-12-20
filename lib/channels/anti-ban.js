/**
 * anti-ban.js —— QQ 私聊防封号与风控熔断守卫。
 *
 * 五层防线：
 * 1. 严格准入：默认仅允许主人与显式 privateAllowList 好友私聊，拒收陌生人/临时会话/未开启群聊；绝不冷启动陌生私聊。
 * 2. 滑窗限流：单用户每分钟消息数上限 + 全局每小时气泡数上限，防止模型异常或刷屏封号。
 * 3. 夜间静默期：默认 01:00-07:00 对非主人触发静默/慢速节流。
 * 4. 跨条复读守卫（stale = true 语义）：新输入只标 stale 不清空，拦截原样复读，放行换说法回答。
 * 5. 风控硬熔断（Risk Circuit Breaker）：捕获风控 retcode / 频控禁言文案 / 连续失败阈值后，
 *    立刻持久化全局熔断并冻结 Outbox，严禁顶风自动重试，等待用户人工排查后手动恢复。
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { getKv, setKv } from '../memory/db.js';
import { paragraphKey, repeatsParagraph } from '../expression/repetition.js';

const RISK_RETCODES = new Set([403, 1200, 1400, 1401, 10004, 20001, 20002]);
export const INVALID_REPLY = /reply(?: target| id| message)? (?:invalid|not found|expired)|invalid reply|引用(?:消息|目标)?(?:无效|不存在|已失效|已过期)/i;
const RISK_TEXT_RE = /(\[group_risk\]|\bresult=241\b|风控|频繁|操作过快|限制|冻结|异常|封号|敏感|安全验证|被拦截|rate\s*limit|risk|ban|spam|\b403\b)/i;
const PERMANENT_TEXT_RE = /(\[group_blocked\]|非好友|不是好友|陌生人|reject|invalid\s*user|message\s*too\s*long)/i;
const OUTBOUND_API_ERR_RE = /(\{"error"\s*:|insufficient_quota|insufficient_balance|rate_limit_exceeded|invalid_api_key|429\s+too\s+many\s+requests|50[234]\s+(?:bad\s+gateway|service\s+unavailable|gateway\s+timeout)|internal\s+server\s+error|api\s*(?:调用失败|请求失败|错误|报错|异常|error)|请求模型失败|模型调用(?:失败|出错)|^error:\s*(?:http|request|fetch|econn|etimedout|429|5\d\d))/i;
const OUTBOUND_RUN_ERR_RE = /(?:^|[\s\[【(（:：，,])运行出错(?:$|[\s\]】)）:：，,。.!！])/;
const OUTBOUND_QUOTA_ERR_RE = /(?:^|[\s\[【(（:：，,])(?:余额不足|配额不足)(?:$|[\s\]】)）:：，,。.!！])/;
const DAILY_SPEND_CTX_RE = /(买房|买车|外卖|超市|手机|钱包|卡里|银行卡|支付宝|微信|话费|饭卡|余额不够)/;

/** 群聊未带引用/@时清洗裸 `/` 开头命令与精确 `#sl`，防止误触群管 600s 命令禁言。 */
export function sanitizeGroupOutboundCommand(text, { hasReplyOrAt = false } = {}) {
	const s = String(text ?? '');
	if (!s || hasReplyOrAt) return s;
	if (/^\s*\//.test(s)) return s.replace(/^(\s*)\//, '$1／');
	if (s.trim().toLowerCase() === '#sl') return s.replace('#', '＃');
	return s;
}

/** 拦截模型/宿主异常把报错或欠费文案当普通群聊正文吐出（防 1h/10 次报错禁言 1 天）。 */
export function isOutboundErrorLeak(text) {
	const s = String(text ?? '').trim();
	if (!s) return false;
	if (OUTBOUND_API_ERR_RE.test(s)) return true;
	if (OUTBOUND_RUN_ERR_RE.test(s)) return true;
	if (OUTBOUND_QUOTA_ERR_RE.test(s) && !DAILY_SPEND_CTX_RE.test(s)) return true;
	if ([...s].length <= 45 && s.includes('余额不足') && !DAILY_SPEND_CTX_RE.test(s)) return true;
	return false;
}

/** 将最新群屏蔽名单原子写入共享 JSON 文件，供外部 OneBot 服务或兼容补丁热加载拦截。 */
export function syncGroupBlocklistFile(filePath, groupBlockList = []) {
	if (!filePath) return false;
	const list = [...new Set((Array.isArray(groupBlockList) ? groupBlockList : []).map((x) => String(x).trim()).filter(Boolean))];
	mkdirSync(dirname(filePath), { recursive: true });
	const tmp = `${filePath}.tmp`;
	writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), blockedGroups: list }, null, 2), 'utf8');
	renameSync(tmp, filePath);
	return true;
}

/** @deprecated 兼容别名，请改用 syncGroupBlocklistFile。 */
export const syncSnowlumaBlocklistFile = syncGroupBlocklistFile;

/**
 * 精准分级发送失败类型：
 * - group_muted：单群禁言拒绝 -> 仅静默该群，绝不连累私聊！
 * - risk_block：风控/封号/频控拒绝 -> 立刻触发全局熔断，绝不重发！
 * - permanent：屏蔽群/目标非好友/参数非法 -> 放弃，不重发
 * - retry：明确本地 WS 未连上/本地写入中断 -> 可进 outbox 退避重发
 * - unknown：超时或无回执 [delivery_unconfirmed]（可能已送到）-> 标记未知，绝不重发防止刷屏
 */
export function classifySendError(err) {
	const code = Number(err?.retcode);
	const msg = String(err instanceof Error ? err.message : err);
	if (/\[group_muted\]|全员禁言|被禁言|\bresult=120\b/.test(msg)) return 'group_muted';
	if (/\[delivery_unconfirmed\]|not confirmed|no message receipt|超时|中断|timed?\s*out/i.test(msg)) return 'unknown';
	if (RISK_TEXT_RE.test(msg)) return 'risk_block';
	// OneBot 的 1200 也包装普通动作失败。仅明确未投递的群引用/名单错误可局部处理；
	// 未知 1200、真正的账号风控和不确定回执均不能降级重发。
	if (code === 1200 && err?.action === 'send_group_msg' && (INVALID_REPLY.test(msg) || /\[group_blocked\]/.test(msg))) return 'permanent';
	if (RISK_RETCODES.has(code)) return 'risk_block';
	if (PERMANENT_TEXT_RE.test(msg)) return 'permanent';
	if (/未连接|ECONNREFUSED|ECONNRESET/.test(msg)) return 'retry';
	if (/retcode/.test(msg)) return 'permanent';
	return 'unknown';
}

export class AntiBanGuard {
	constructor({ db, getConfig, now = () => Date.now(), log = () => {} }) {
		this.db = db;
		this.getConfig = getConfig;
		this.now = now;
		this.log = log;

		this.userHistory = new Map(); // userId -> number[]
		this.groupHistory = new Map(); // groupId -> number[]
		this.globalHistory = []; // number[]
		this.lastGroupSentAt = 0;
		this.recentSent = new Map(); // channelId -> Array<{ at, norm, stale }>
		this.mutedGroups = new Map(); // groupId -> { until, startedAt, durationSec, operatorId, reason, manual, lastProbeAt, probeFailedCount }
		this.groupBotChains = new Map(); // groupId -> { events: Array<{ at, isHuman, userId, kind }>, awaitingHumanAfterMute: boolean }
		this.groupErrorLeaks = new Map(); // groupId -> number[]
		this.recentMuteSnapshots = [];
		this.interjectCooldowns = new Map(); // groupId -> lastInterjectAtMs
		this.consecutiveErrors = 0;

		const saved = getKv(db, 'qq.circuit_breaker', null);
		this.breaker = saved && typeof saved === 'object'
			? saved
			: { tripped: false, reason: '', trippedAt: 0, lastRetcode: null };
	}

	isTripped() {
		return Boolean(this.breaker?.tripped);
	}

	status() {
		const ts = this.now();
		this.pruneWindows(ts);
		return {
			tripped: this.isTripped(),
			breaker: { ...this.breaker },
			consecutiveErrors: this.consecutiveErrors,
			globalLastHourCount: this.globalHistory.length,
			mutedGroups: [...this.mutedGroups.entries()]
				.map(([groupId, entry]) => {
					const untilMs = typeof entry === 'number' ? entry : Number(entry?.until || 0);
					return {
						groupId,
						untilMs,
						reason: typeof entry === 'object' && entry ? String(entry.reason || 'group_muted') : 'group_muted',
						manual: typeof entry === 'object' && entry ? Boolean(entry.manual) : false
					};
				})
				.filter((item) => item.untilMs > ts),
			recentMutes: [...this.recentMuteSnapshots]
		};
	}

	isGroupBlocked(groupId) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return false;
		const list = this.getConfig?.()?.qq?.groupBlockList;
		return Array.isArray(list) && list.map(String).includes(gid);
	}

	isUserBlocked(userId) {
		const uid = String(userId ?? '').trim();
		if (!uid) return false;
		const list = this.getConfig?.()?.qq?.userBlockList;
		return Array.isArray(list) && list.map(String).includes(uid);
	}

	markGroupMuted(groupId, durationSec = 600, meta = {}) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return;
		const ts = this.now();
		const dur = durationSec > 0 ? Number(durationSec) : 1800;
		const until = ts + dur * 1000;
		this.mutedGroups.set(gid, {
			until,
			startedAt: ts,
			durationSec: dur,
			operatorId: String(meta.operatorId || ''),
			reason: String(meta.reason || 'group_muted'),
			manual: Boolean(meta.manual),
			lastProbeAt: 0,
			probeFailedCount: 0
		});
		this.log('warn', `[fish-core] QQ 群 ${gid} 处于禁言静默至 ${new Date(until).toLocaleTimeString()}（原因=${meta.reason || 'group_muted'}）`);
	}

	getGroupMuteInfo(groupId) {
		const gid = String(groupId ?? '').trim();
		const entry = this.mutedGroups.get(gid);
		if (!entry) return null;
		const obj = typeof entry === 'number'
			? { until: entry, startedAt: 0, durationSec: 0, operatorId: '', reason: 'group_muted', manual: false, lastProbeAt: 0, probeFailedCount: 0 }
			: entry;
		if (obj.until <= this.now()) {
			this.mutedGroups.delete(gid);
			return null;
		}
		return { ...obj };
	}

	markGroupMuteProbeResult(groupId, { unmuted = false, shutUpTimestamp = 0, now = this.now() } = {}) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return;
		if (unmuted) {
			this.clearGroupMute(gid);
			return;
		}
		const entry = this.mutedGroups.get(gid);
		if (!entry || typeof entry === 'number') return;
		entry.lastProbeAt = now;
		entry.probeFailedCount = (Number(entry.probeFailedCount) || 0) + 1;
		if (Number(shutUpTimestamp) > 0) {
			entry.until = Math.max(entry.until, Number(shutUpTimestamp) * 1000);
		}
		if (entry.probeFailedCount >= 2) entry.manual = true;
	}

	recordGroupMuteSnapshot(snapshot) {
		if (!snapshot || typeof snapshot !== 'object') return;
		this.recentMuteSnapshots.unshift({ ...snapshot });
		if (this.recentMuteSnapshots.length > 10) this.recentMuteSnapshots.length = 10;
	}

	clearGroupMute(groupId) {
		this.mutedGroups.delete(String(groupId ?? '').trim());
	}

	isGroupMuted(groupId) {
		const gid = String(groupId ?? '').trim();
		const entry = this.mutedGroups.get(gid);
		if (!entry) return false;
		const until = typeof entry === 'number' ? entry : Number(entry.until || 0);
		if (until <= this.now()) {
			this.mutedGroups.delete(gid);
			return false;
		}
		return true;
	}

	getGroupSentCountInWindow(groupId, windowMs = 10_000) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return 0;
		const cutoff = this.now() - Math.max(1000, Number(windowMs) || 10_000);
		return (this.groupHistory.get(gid) ?? []).filter((t) => t > cutoff).length;
	}

	_getOrCreateBotChain(groupId) {
		const gid = String(groupId ?? '').trim();
		let entry = this.groupBotChains.get(gid);
		if (!entry) {
			entry = { events: [], awaitingHumanAfterMute: false };
			this.groupBotChains.set(gid, entry);
		}
		return entry;
	}

	recordGroupChainEvent(groupId, { isHuman = false, userId = '', kind = 'human', at = this.now() } = {}) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return null;
		const entry = this._getOrCreateBotChain(gid);
		const cutoff = at - 20 * 60_000;
		entry.events = entry.events.filter((e) => e.at > cutoff);
		entry.events.push({ at, isHuman: Boolean(isHuman), userId: String(userId || ''), kind: String(kind || (isHuman ? 'human' : 'bot')) });
		if (entry.events.length > 20) entry.events = entry.events.slice(-20);
		if (isHuman) entry.awaitingHumanAfterMute = false;
		return this.getGroupBotChainStatus(gid, at);
	}

	markGroupAwaitingHumanAfterMute(groupId) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return;
		this._getOrCreateBotChain(gid).awaitingHumanAfterMute = true;
	}

	getGroupBotChainStatus(groupId, ts = this.now()) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return { consecutiveNonHuman: 0, totalWindow: 0, warn: false, brake: false, awaitingHumanAfterMute: false };
		const entry = this.groupBotChains.get(gid);
		if (!entry) return { consecutiveNonHuman: 0, totalWindow: 0, warn: false, brake: false, awaitingHumanAfterMute: false };
		const cutoff = ts - 20 * 60_000;
		entry.events = entry.events.filter((e) => e.at > cutoff).slice(-20);
		let consecutiveNonHuman = 0;
		for (let i = entry.events.length - 1; i >= 0; i--) {
			if (entry.events[i].isHuman) break;
			consecutiveNonHuman += 1;
		}
		const qq = this.getConfig?.()?.qq ?? {};
		const warnAt = Math.max(4, Number(qq.groupBotChainWarn ?? 12));
		const brakeAt = Math.max(warnAt + 1, Number(qq.groupBotChainBrake ?? 15));
		return {
			consecutiveNonHuman,
			totalWindow: entry.events.length,
			warn: consecutiveNonHuman >= warnAt,
			brake: consecutiveNonHuman >= brakeAt,
			awaitingHumanAfterMute: Boolean(entry.awaitingHumanAfterMute)
		};
	}

	recordGroupErrorLeak(groupId, sample = '') {
		const gid = String(groupId ?? '').trim();
		if (!gid) return { count: 0, silenced: false };
		const ts = this.now();
		const cutoff = ts - 3_600_000;
		const list = (this.groupErrorLeaks.get(gid) ?? []).filter((t) => t > cutoff);
		list.push(ts);
		this.groupErrorLeaks.set(gid, list);
		const silenced = list.length >= 3;
		if (silenced) {
			this.markGroupMuted(gid, 1800, { reason: 'error_leak_self_silence', manual: false });
			this.log('error', `[fish-core] QQ 群 ${gid} 1小时内已拦截 ${list.length} 次出站报错正文，已自动静默 30 分钟以防 1天禁言（样本：${String(sample || '').slice(0, 48)}）`);
		} else {
			this.log('warn', `[fish-core] QQ 群 ${gid} 拦截出站报错正文 (${list.length}/3)：${String(sample || '').slice(0, 48)}`);
		}
		return { count: list.length, silenced };
	}

	checkGroupInterjectAllowed(groupId) {
		const qq = this.getConfig?.()?.qq ?? {};
		const ij = qq.groupInterject ?? {};
		if (ij.enabled !== true) return false;
		const cooldown = Math.max(10_000, Number(ij.cooldownMs ?? 300_000));
		const lastAt = this.interjectCooldowns.get(String(groupId)) ?? 0;
		return this.now() - lastAt >= cooldown;
	}

	noteGroupInterject(groupId) {
		this.interjectCooldowns.set(String(groupId), this.now());
	}

	persistBreaker() {
		setKv(this.db, 'qq.circuit_breaker', this.breaker, this.now());
	}

	tripBreaker(reason, retcode = null) {
		this.breaker = {
			tripped: true,
			reason: String(reason || '触发风控熔断保护'),
			trippedAt: this.now(),
			lastRetcode: retcode
		};
		this.persistBreaker();
		this.log('error', `[fish-core] QQ 防封熔断已触发：${this.breaker.reason}（已冻结全部 QQ 发送，需手动恢复）`);
		return this.breaker;
	}

	resetCircuitBreaker() {
		this.consecutiveErrors = 0;
		this.breaker = { tripped: false, reason: '', trippedAt: 0, lastRetcode: null };
		this.persistBreaker();
		this.log('info', '[fish-core] QQ 防封熔断已手动解除');
		return { ok: true, tripped: false };
	}

	// 入站、打字结束与离线补发共用同一份群授权，不依赖入队时的配置快照。
	groupAccessBlockReason(groupId, qq = this.getConfig?.()?.qq ?? {}) {
		const gid = String(groupId ?? '').trim();
		if (qq.enabled !== true) return 'qq_disabled';
		if (!gid) return 'missing_group_id';
		if (this.isGroupBlocked(gid)) return 'group_blocked';
		if (qq.groupsEnabled !== true) return 'group_disabled';
		if (this.isGroupMuted(gid)) return 'group_muted';
		if (qq.allGroups !== true && !(Array.isArray(qq.groupAllowList) && qq.groupAllowList.some(id => String(id) === gid))) {
			return 'not_in_group_allowlist';
		}
		return '';
	}

	/** 1) 入站准入校验（群屏蔽名单 / 用户黑名单 > 群开关 > 好友私聊白名单）。 */
	checkInboundAllowed(msg, { isFriendFn = () => true } = {}) {
		const qq = this.getConfig?.()?.qq ?? {};
		if (qq.enabled !== true) return { allow: false, reason: 'qq_disabled' };
		if (!msg) return { allow: false, reason: 'empty' };

		const uid = String(msg.userId ?? '').trim();
		if (!uid) return { allow: false, reason: 'missing_uid' };
		if (this.isUserBlocked(uid)) return { allow: false, reason: 'user_blocked' };

		const master = String(qq.masterQqUin ?? '').trim();
		const isMaster = master !== '' && uid === master;

		if (msg.chatType === 'group') {
			const gid = String(msg.groupId ?? msg.targetId ?? '').trim();
			const reason = this.groupAccessBlockReason(gid, qq);
			if (reason) return { allow: false, reason };
			return { allow: true, isMaster, chatType: 'group', groupId: gid };
		}

		if (msg.chatType !== 'private') return { allow: false, reason: 'unsupported_chat_type' };

		const allowList = Array.isArray(qq.privateAllowList) ? qq.privateAllowList.map(String) : [];
		if (msg.subType && msg.subType !== 'friend' && !isMaster) {
			return { allow: false, reason: 'non_friend_sub_type' };
		}
		if (!isFriendFn(uid) && !isMaster) {
			return { allow: false, reason: 'not_friend' };
		}

		if (isMaster) return { allow: true, isMaster: true, chatType: 'private' };
		if (allowList.includes(uid) || qq.allFriends === true) {
			return { allow: true, isMaster: false, chatType: 'private' };
		}
		return { allow: false, reason: 'not_in_private_allowlist' };
	}

	// 入站、延时发送和离线重试都使用当前私聊授权，不沿用排队时的主人/好友标志。
	checkPrivateTarget(userId, channel) {
		return this.checkInboundAllowed({ chatType: 'private', userId }, {
			isFriendFn: uid => typeof channel?.isFriend !== 'function' || channel.isFriend(uid)
		});
	}

	/** 2) 静默时段判定（默认 01:00 - 07:00 仅主人可聊，陌生/好友延迟静默）。 */
	isQuietHours({ isMaster = false } = {}) {
		const qh = this.getConfig?.()?.qq?.quietHours ?? {};
		if (qh.enabled !== true) return false;
		if (isMaster && qh.allowMaster !== false) return false;
		const h = new Date(this.now()).getHours();
		const start = Number(qh.startHour ?? 1);
		const end = Number(qh.endHour ?? 7);
		if (start <= end) return h >= start && h < end;
		return h >= start || h < end;
	}

	pruneWindows(ts) {
		const minCutoff = ts - 60_000;
		const hourCutoff = ts - 3_600_000;
		for (const [uid, arr] of this.userHistory.entries()) {
			const kept = arr.filter((t) => t > minCutoff);
			if (kept.length > 0) this.userHistory.set(uid, kept);
			else this.userHistory.delete(uid);
		}
		for (const [gid, arr] of this.groupHistory.entries()) {
			const kept = arr.filter((t) => t > minCutoff);
			if (kept.length > 0) this.groupHistory.set(gid, kept);
			else this.groupHistory.delete(gid);
		}
		this.globalHistory = this.globalHistory.filter((t) => t > hourCutoff);
	}

	/** 3) 出站滑动窗口与屏蔽/禁言校验。 */
	checkOutboundAllowed({ chatType = 'private', targetId, bubbleCount = 1, isMaster = false } = {}) {
		if (this.isTripped()) {
			return { allow: false, reason: `circuit_breaker_tripped:${this.breaker.reason}` };
		}
		const tid = String(targetId ?? '');
		if (chatType === 'private' && this.isUserBlocked(tid)) return { allow: false, reason: 'user_blocked' };
		if (chatType === 'group') {
			if (this.isGroupBlocked(tid)) return { allow: false, reason: 'group_blocked' };
			if (this.isGroupMuted(tid)) return { allow: false, reason: 'group_muted' };
		}
		if (this.isQuietHours({ isMaster })) {
			return { allow: false, reason: 'quiet_hours' };
		}
		const ts = this.now();
		this.pruneWindows(ts);

		const qq = this.getConfig?.()?.qq ?? {};
		const globalLimit = Math.max(5, Number(qq.rateLimitGlobalPerHour ?? 300));
		if (chatType === 'group') {
			const groupLimit = Math.max(1, Number(qq.rateLimitPerGroupPerMin ?? 12));
			const groupArr = this.groupHistory.get(tid) ?? [];
			const groupCount = groupArr.length;
			if (groupCount + bubbleCount > groupLimit) {
				return { allow: false, reason: 'group_rate_limit' };
			}
			const raw10s = qq.rateLimitPerGroupPer10s;
			const burst10sLimit = raw10s === 0
				? 0
				: ((raw10s !== null && raw10s !== undefined && Number.isFinite(Number(raw10s)))
					? Math.max(1, Number(raw10s))
					: (groupLimit <= 20 ? 4 : Math.max(4, Math.floor(groupLimit / 2))));
			if (burst10sLimit > 0) {
				const count10s = groupArr.filter((t) => t > ts - 10_000).length;
				if (count10s + bubbleCount > burst10sLimit) {
					return { allow: false, reason: 'group_burst_10s_limit' };
				}
			}
		} else {
			const userLimit = Math.max(1, Number(qq.rateLimitPerUserPerMin ?? 10));
			const userCount = (this.userHistory.get(tid) ?? []).length;
			if (userCount + bubbleCount > userLimit) {
				return { allow: false, reason: 'user_rate_limit' };
			}
		}
		if (this.globalHistory.length + bubbleCount > globalLimit) {
			return { allow: false, reason: 'global_rate_limit' };
		}
		return { allow: true };
	}

	recordOutboundSent({ chatType = 'private', targetId, bubbleCount = 1, msgId = '' } = {}) {
		const ts = this.now();
		const tid = String(targetId ?? '');
		// 频率窗口也会被其他工具单独记账；只有带回执的群回复能点亮面板。
		if (chatType === 'group' && bubbleCount > 0 && String(msgId ?? '').trim()) this.lastGroupSentAt = ts;
		const map = chatType === 'group' ? this.groupHistory : this.userHistory;
		const arr = map.get(tid) ?? [];
		for (let i = 0; i < bubbleCount; i++) {
			arr.push(ts);
			this.globalHistory.push(ts);
		}
		map.set(tid, arr);
		if (chatType === 'group' && bubbleCount > 0) {
			const chainN = Math.min(bubbleCount, 5);
			for (let i = 0; i < chainN; i++) {
				this.recordGroupChainEvent(tid, { isHuman: false, userId: 'self', kind: 'self', at: ts });
			}
		}
		this.consecutiveErrors = 0;
	}

	/** 4) 记录发送失败并区分单群禁言 vs 全局风控熔断。 */
	recordSendFailure(err, { chatType = 'private', targetId = '' } = {}) {
		const kind = classifySendError(err);
		const msg = String(err instanceof Error ? err.message : err);
		if (kind === 'group_muted') {
			if (chatType === 'group' && targetId) this.markGroupMuted(targetId);
			return 'group_muted';
		}
		if (kind === 'risk_block') {
			this.tripBreaker(msg, err?.retcode ?? null);
			return 'risk_block';
		}
		if (kind === 'unknown' && /\[delivery_unconfirmed\]|no message receipt/i.test(msg)) {
			this.log('warn', `[fish-core] QQ 单次发送未获明确回执 (${chatType}:${targetId}): ${msg}`);
			return 'unknown';
		}
		// 协议端明确拦截的单群不计入账号级连续故障，也不入补发队列。
		if (kind === 'permanent' && chatType === 'group' && /\[group_blocked\]/.test(msg)) return kind;
		if (kind === 'permanent' || kind === 'unknown') {
			this.consecutiveErrors += 1;
			const threshold = Math.max(2, Number(this.getConfig?.()?.qq?.circuitBreakerConsecutiveErrors ?? 5));
			if (this.consecutiveErrors >= threshold) {
				this.tripBreaker(`连续 ${this.consecutiveErrors} 次发送异常: ${msg}`, err?.retcode ?? null);
				return 'risk_block';
			}
		}
		return kind;
	}

	/** 5) 跨条复读守卫（stale = true 语义）。 */
	markTopicStale(channelId) {
		const list = this.recentSent.get(channelId);
		if (!list) return;
		for (const item of list) item.stale = true;
	}

	filterCrossTurnRepeats(channelId, paragraphs = []) {
		const ts = this.now();
		const windowMs = 120_000;
		const hist = (this.recentSent.get(channelId) ?? []).filter((x) => ts - x.at <= windowMs);
		this.recentSent.set(channelId, hist);

		const kept = [];
		const dropped = [];
		for (const p of paragraphs) {
			const norm = paragraphKey(p);
			if (!norm || norm.length < 6) {
				kept.push(p);
				continue;
			}
			const isDup = hist.some((h) => h.stale
				? norm.length >= 10 && h.norm === norm
				: repeatsParagraph(h.norm, norm));
			if (isDup) dropped.push(p);
			else kept.push(p);
		}
		return { kept, dropped };
	}

	noteSentParagraphs(channelId, paragraphs = []) {
		const ts = this.now();
		const list = (this.recentSent.get(channelId) ?? []).filter((x) => ts - x.at <= 120_000);
		for (const p of paragraphs) {
			const norm = paragraphKey(p);
			if (norm) list.push({ at: ts, norm, stale: false });
		}
		this.recentSent.set(channelId, list.slice(-20));
	}
}
