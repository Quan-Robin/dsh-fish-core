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
import { bigramDice, normalizeText } from '../memory/store.js';

const RISK_RETCODES = new Set([1200, 1400, 1401, 10004, 20001, 20002]);
const RISK_TEXT_RE = /(\[group_risk\]|风控|频繁|操作过快|限制|冻结|异常|封号|敏感|安全验证|被拦截|rate\s*limit|risk|ban|spam|403)/i;
const PERMANENT_TEXT_RE = /(\[group_blocked\]|非好友|不是好友|陌生人|reject|invalid\s*user|message\s*too\s*long)/i;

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
	if (/\[group_muted\]|全员禁言|被禁言|result=120/.test(msg)) return 'group_muted';
	if (/\[delivery_unconfirmed\]|not confirmed|超时|中断/.test(msg)) return 'unknown';
	if (Number.isFinite(code) && RISK_RETCODES.has(code)) return 'risk_block';
	if (RISK_TEXT_RE.test(msg)) return 'risk_block';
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
		this.recentSent = new Map(); // channelId -> Array<{ at, norm, stale }>
		this.mutedGroups = new Map(); // groupId -> untilMs (Infinity = unknown duration)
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
				.filter(([, until]) => until > ts)
				.map(([groupId, untilMs]) => ({ groupId, untilMs }))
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

	markGroupMuted(groupId, durationSec = 600) {
		const gid = String(groupId ?? '').trim();
		if (!gid) return;
		const until = durationSec > 0 ? this.now() + durationSec * 1000 : this.now() + 30 * 60_000;
		this.mutedGroups.set(gid, until);
		this.log('warn', `[fish-core] QQ 群 ${gid} 处于禁言静默至 ${new Date(until).toLocaleTimeString()}`);
	}

	clearGroupMute(groupId) {
		this.mutedGroups.delete(String(groupId ?? '').trim());
	}

	isGroupMuted(groupId) {
		const gid = String(groupId ?? '').trim();
		const until = this.mutedGroups.get(gid) ?? 0;
		if (until <= this.now()) {
			this.mutedGroups.delete(gid);
			return false;
		}
		return true;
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
			if (!gid) return { allow: false, reason: 'missing_group_id' };
			// 最高优先级：群屏蔽名单无视 allGroups / allowList / @bot
			if (this.isGroupBlocked(gid)) return { allow: false, reason: 'group_blocked' };
			if (qq.groupsEnabled !== true) return { allow: false, reason: 'group_disabled' };
			if (this.isGroupMuted(gid)) return { allow: false, reason: 'group_muted' };

			const gAllow = Array.isArray(qq.groupAllowList) ? qq.groupAllowList.map(String) : [];
			if (qq.allGroups !== true && !gAllow.includes(gid)) {
				return { allow: false, reason: 'not_in_group_allowlist' };
			}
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
			const groupCount = (this.groupHistory.get(tid) ?? []).length;
			if (groupCount + bubbleCount > groupLimit) {
				return { allow: false, reason: 'group_rate_limit' };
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

	recordOutboundSent({ chatType = 'private', targetId, bubbleCount = 1 } = {}) {
		const ts = this.now();
		const tid = String(targetId ?? '');
		const map = chatType === 'group' ? this.groupHistory : this.userHistory;
		const arr = map.get(tid) ?? [];
		for (let i = 0; i < bubbleCount; i++) {
			arr.push(ts);
			this.globalHistory.push(ts);
		}
		map.set(tid, arr);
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
			const norm = normalizeText(p);
			if (!norm || norm.length < 6) {
				kept.push(p);
				continue;
			}
			const isDup = hist.some((h) => {
				if (!h.stale && h.norm === norm) return true;
				if (h.stale && norm.length >= 10 && h.norm === norm) return true;
				if (!h.stale && norm.length >= 12 && h.norm.length >= 12) {
					return bigramDice(h.norm, norm) >= 0.78;
				}
				return false;
			});
			if (isDup) dropped.push(p);
			else kept.push(p);
		}
		return { kept, dropped };
	}

	noteSentParagraphs(channelId, paragraphs = []) {
		const ts = this.now();
		const list = (this.recentSent.get(channelId) ?? []).filter((x) => ts - x.at <= 120_000);
		for (const p of paragraphs) {
			const norm = normalizeText(p);
			if (norm) list.push({ at: ts, norm, stale: false });
		}
		this.recentSent.set(channelId, list.slice(-20));
	}
}
