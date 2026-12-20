import { getKv, setKv } from '../memory/db.js';
import { parseLlmJson } from '../models/llm-caller.js';

const KV_INTERJECT_STATE = 'qq.interject_state';
const MAX_ACTIVE_SESSION_MS = 25 * 60_000;
const MAX_CONSECUTIVE_ERRORS = 3;

export const INTERJECT_DECISION_STATIC_HEADER = [
	'你是 QQ 群聊中的陪伴角色后台评估器。现在到了群聊偶发插话观察窗口，请用直觉快速判断：此时主动加入这段群聊会带来什么效果？',
	'',
	'请按以下维度评估，并严格只输出一个 JSON 对象（不要 markdown 代码块或多余解释）：',
	'1. valueAdd：如果你此刻接话，能带来什么真实价值（例如接住话题、共情安抚、补充实用信息、活跃气氛、适当吐槽）；若强行插话会显突兀或打扰，请如实写出负面/无意义之处。',
	'2. joinProbability：0 到 1 之间的小数，表示此刻值得接话的概率（话题冷淡/两人私下严肃沟通/不知所云/纯刷屏时给 0~0.15；气氛融洽或能自然接梗时给 0.5~0.9）。',
	'3. suggestedTurns：整数（必须在下方要求区间内），表示若决定接话，整个群聊期间最多连续参与几句（针对群内所有人类群友，不是只对某一人）。',
	'4. strategy：切入策略，从 "接梗顺话|补具体信息|共鸣自曝|反问追问|单纯附和|转移话题|反对抬杠" 中选 1 项（禁止总选反对抬杠）。',
	'5. reason：简短一句话原因。',
	'',
	'输出 JSON Schema：{"valueAdd":"...","joinProbability":0.65,"suggestedTurns":8,"strategy":"接梗顺话","reason":"..."}'
].join('\n');

const VALID_INTERJECT_STRATEGIES = ['接梗顺话', '补具体信息', '共鸣自曝', '反问追问', '单纯附和', '转移话题', '反对抬杠'];

function clampNum(value, min, max, fallback) {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(max, Math.max(min, num));
}

function clampInt(value, min, max, fallback) {
	const num = Math.round(Number(value));
	if (!Number.isFinite(num)) return fallback;
	return Math.min(max, Math.max(min, num));
}

export function pickGroupReactionEmojiId(text = '') {
	const t = String(text || '');
	if (/(?:哈哈|笑死|草|艹|离谱|逆天|抽象|绷不住|典|hhh)/i.test(t)) return '182'; // 笑哭
	if (/(?:生日快乐|恭喜|好耶|新年快乐|干杯|太棒|牛逼|nb|666|稳了|上岸)/i.test(t)) return '144'; // 喝彩
	if (/(?:晚安|早安|可爱|贴贴|抱抱|谢谢|辛苦|感动|喜欢|暖)/.test(t)) return '66'; // 爱心
	return '76'; // 赞
}

/**
 * Normalize group interjection settings (supports migrating legacy probability/cooldownMs configs).
 * @param {object} raw
 */
export function normalizeInterjectConfig(raw = {}) {
	const src = raw && typeof raw === 'object' ? raw : {};
	const minIntervalMin = clampInt(src.minIntervalMin, 1, 1440, 15);
	const maxIntervalMin = clampInt(src.maxIntervalMin, minIntervalMin, 1440, Math.max(minIntervalMin, 60));
	const minBurstReplies = clampInt(src.minBurstReplies, 1, 50, 5);
	const maxBurstReplies = clampInt(src.maxBurstReplies, minBurstReplies, 50, Math.max(minBurstReplies, 20));
	const sessionIdleMin = clampInt(src.sessionIdleMin, 1, 120, 10);
	const minJoinProbability = clampNum(src.minJoinProbability, 0, 1, 0.2);
	const maxShareOfVoice = clampNum(src.maxShareOfVoice, 0.1, 1, 0.35);
	const zeroUptakeLimit = clampInt(src.zeroUptakeLimit, 1, 10, 3);
	const emojiLikeEnabled = src.emojiLikeEnabled !== false;
	const reactionGrayMinProb = clampNum(src.reactionGrayMinProb, 0, 1, 0.18);

	return {
		enabled: Boolean(src.enabled),
		minIntervalMin,
		maxIntervalMin,
		minBurstReplies,
		maxBurstReplies,
		sessionIdleMin,
		minJoinProbability,
		maxShareOfVoice,
		zeroUptakeLimit,
		emojiLikeEnabled,
		reactionGrayMinProb
	};
}

/**
 * Per-group opportunistic interjection controller:
 * 1) Schedules a randomized 15-60 minute window per group.
 * 2) When due and a non-shielded human speaks, invokes a non-thinking decision LLM once
 *    to evaluate value-add and probability of joining.
 * 3) If joined, keeps a group-wide active session for 5-20 total replies across all humans
 *    until the reply budget or idle timeout expires, then schedules the next window.
 */
export class GroupInterjectController {
	constructor({
		db,
		completeFn = null,
		router = null,
		getConfig = () => ({}),
		isConservativeMode = null,
		antiBan = null,
		log = () => {},
		now = () => Date.now(),
		random = Math.random
	}) {
		this.db = db;
		this.completeFn = completeFn;
		this.router = router;
		this.getConfig = getConfig;
		this.isConservativeMode = isConservativeMode;
		this.antiBan = antiBan;
		this.log = log;
		this.now = now;
		this.random = random;
		this.states = new Map();
		this._loadFromKv();
	}

	_loadFromKv() {
		if (!this.db) return;
		try {
			const saved = getKv(this.db, KV_INTERJECT_STATE, {});
			if (!saved || typeof saved !== 'object') return;
			for (const [groupId, entry] of Object.entries(saved)) {
				if (!entry || typeof entry !== 'object') continue;
				this.states.set(String(groupId), {
					nextWindowAt: Number(entry.nextWindowAt) || 0,
					lastDecisionAt: Number(entry.lastDecisionAt) || 0,
					lastDecision: entry.lastDecision && typeof entry.lastDecision === 'object' ? entry.lastDecision : null,
					lastReplyAt: Number(entry.lastReplyAt) || 0,
					lastError: String(entry.lastError || ''),
					lastErrorAt: Number(entry.lastErrorAt) || 0,
					consecutiveErrors: Math.max(0, Number(entry.consecutiveErrors) || 0),
					adaptiveBonus: clampNum(entry.adaptiveBonus, -0.25, 0.2, 0),
					uptakeStreak: Math.max(0, Number(entry.uptakeStreak) || 0),
					coldStreak: Math.max(0, Number(entry.coldStreak) || 0),
					active: entry.active && typeof entry.active === 'object'
						? {
							startedAt: Number(entry.active.startedAt) || this.now(),
							lastActivityAt: Number(entry.active.lastActivityAt) || this.now(),
							repliedCount: Math.max(0, Number(entry.active.repliedCount) || 0),
							maxReplies: Math.max(1, Number(entry.active.maxReplies) || 5),
							valueAdd: String(entry.active.valueAdd || ''),
							strategy: String(entry.active.strategy || ''),
							speakers: Array.isArray(entry.active.speakers) ? entry.active.speakers.slice(0, 12) : [],
							threadId: String(entry.active.threadId || ''),
							lastSpeaker: String(entry.active.lastSpeaker || ''),
							unansweredOthers: Math.max(0, Number(entry.active.unansweredOthers) || 0)
						}
						: null,
					lastStrategy: String(entry.lastStrategy || ''),
					deciding: false
				});
			}
		} catch {
			// Ignore malformed kv state on startup.
		}
	}

	persist() {
		if (!this.db) return;
		const payload = {};
		for (const [groupId, state] of this.states.entries()) {
			payload[groupId] = {
				nextWindowAt: state.nextWindowAt,
				lastDecisionAt: state.lastDecisionAt,
				lastDecision: state.lastDecision,
				lastReplyAt: state.lastReplyAt || 0,
				lastError: state.lastError || '',
				lastErrorAt: state.lastErrorAt || 0,
				consecutiveErrors: state.consecutiveErrors || 0,
				adaptiveBonus: Number((Number(state.adaptiveBonus) || 0).toFixed(4)),
				uptakeStreak: state.uptakeStreak || 0,
				coldStreak: state.coldStreak || 0,
				lastStrategy: state.lastStrategy || '',
				active: state.active
			};
		}
		try {
			setKv(this.db, KV_INTERJECT_STATE, payload, this.now());
		} catch {
			// Best-effort persistence.
		}
	}

	_pickWindowDelayMs(cfg) {
		const minMs = cfg.minIntervalMin * 60_000;
		const maxMs = Math.max(minMs, cfg.maxIntervalMin * 60_000);
		return minMs + Math.floor(this.random() * (maxMs - minMs + 1));
	}

	_scheduleNextWindow(state, cfg, ts = this.now()) {
		state.active = null;
		state.nextWindowAt = ts + this._pickWindowDelayMs(cfg);
		return state.nextWindowAt;
	}

	_getOrInitState(groupId, cfg) {
		const gid = String(groupId);
		let state = this.states.get(gid);
		if (!state) {
			state = {
				nextWindowAt: this.now() + this._pickWindowDelayMs(cfg),
				lastDecisionAt: 0,
				lastDecision: null,
				lastReplyAt: 0,
				lastError: '',
				lastErrorAt: 0,
				consecutiveErrors: 0,
				adaptiveBonus: 0,
				uptakeStreak: 0,
				coldStreak: 0,
				active: null,
				deciding: false
			};
			this.states.set(gid, state);
			this.persist();
		}
		return state;
	}

	_recentShareOfVoice(channelId, nowTs, maxShareOfVoice = 0.35) {
		if (!this.db || !channelId) return { throttled: false, total: 0, botCount: 0, sov: 0, last4Bot: 0 };
		try {
			const rows = this.db.prepare(
				`SELECT role FROM event_ledger
				 WHERE channel_id = ? AND content <> '[本轮不记忆]' AND created_at >= ?
				 ORDER BY created_at DESC, rowid DESC LIMIT 12`
			).all(channelId, nowTs - 30 * 60_000);
			if (!Array.isArray(rows) || rows.length < 10) {
				return { throttled: false, total: Array.isArray(rows) ? rows.length : 0, botCount: 0, sov: 0, last4Bot: 0 };
			}
			const botCount = rows.filter((r) => r.role === 'assistant').length;
			const sov = botCount / rows.length;
			const last4Bot = rows.slice(0, 4).filter((r) => r.role === 'assistant').length;
			return {
				throttled: sov >= maxShareOfVoice || last4Bot >= 2,
				total: rows.length,
				botCount,
				sov: Number(sov.toFixed(3)),
				last4Bot
			};
		} catch {
			return { throttled: false, total: 0, botCount: 0, sov: 0, last4Bot: 0 };
		}
	}

	noteSocialUptake(groupId, { positive = true, weight = 1 } = {}) {
		const gid = String(groupId || '');
		if (!gid) return null;
		const cfg = normalizeInterjectConfig(this.getConfig?.()?.qq?.groupInterject);
		const state = this._getOrInitState(gid, cfg);
		const w = Math.max(0.25, Math.min(2, Number(weight) || 1));
		if (positive) {
			state.uptakeStreak = Math.min(20, (Number(state.uptakeStreak) || 0) + 1);
			state.coldStreak = 0;
			state.adaptiveBonus = clampNum((Number(state.adaptiveBonus) || 0) + 0.03 * w, -0.25, 0.2, 0);
		} else {
			state.coldStreak = Math.min(20, (Number(state.coldStreak) || 0) + 1);
			state.uptakeStreak = 0;
			state.adaptiveBonus = clampNum((Number(state.adaptiveBonus) || 0) - 0.04 * w, -0.25, 0.2, 0);
		}
		this.persist();
		return {
			adaptiveBonus: Number(state.adaptiveBonus.toFixed(4)),
			uptakeStreak: state.uptakeStreak,
			coldStreak: state.coldStreak
		};
	}

	noteGroupMessageObserved(groupId, { isBot = false, repliesToBot = false, mentionsBot = false, threadId = '', speakerName = '' } = {}) {
		const gid = String(groupId || '');
		const state = this.states.get(gid);
		if (!state?.active) return null;
		const cfg = normalizeInterjectConfig(this.getConfig?.()?.qq?.groupInterject);
		const ts = this.now();
		if (isBot) {
			state.active.unansweredOthers = 0;
			this.persist();
			return { retreated: false, reset: true };
		}
		if (repliesToBot || mentionsBot) {
			state.active.unansweredOthers = 0;
			state.active.lastActivityAt = ts;
			if (speakerName) state.active.lastSpeaker = String(speakerName);
			if (threadId && !state.active.threadId) state.active.threadId = String(threadId);
			this.noteSocialUptake(gid, { positive: true, weight: 0.5 });
			return { retreated: false, uptake: true };
		}
		if (state.active.repliedCount > 0) {
			state.active.unansweredOthers = (Number(state.active.unansweredOthers) || 0) + 1;
			if (state.active.unansweredOthers >= cfg.zeroUptakeLimit) {
				this.noteSocialUptake(gid, { positive: false, weight: 1 });
				const cooloffMs = Math.round(this._pickWindowDelayMs(cfg) * 1.35);
				state.active = null;
				state.nextWindowAt = ts + cooloffMs;
				this.persist();
				this.log('info', `[Interject] 群 ${gid} 连续 ${cfg.zeroUptakeLimit} 条无人接茬，已主动收声退场 (冷却=${Math.round(cooloffMs / 60_000)}m)`);
				return { retreated: true, reason: 'zero_uptake_retreat', nextWindowAt: state.nextWindowAt };
			}
			this.persist();
		}
		return { retreated: false, unansweredOthers: state.active.unansweredOthers || 0 };
	}

	_getRecentGroupContext(channelId, limit = 16, currentEventId = '') {
		if (!this.db || !channelId) return [];
		try {
			const rows = this.db.prepare(
				`SELECT role, owner_id, content, created_at FROM event_ledger
				 WHERE channel_id = ? AND content <> '[本轮不记忆]' AND id <> ?
				 ORDER BY created_at DESC, rowid DESC LIMIT ?`
			).all(channelId, currentEventId, limit);
			if (!rows.length) return [];

			const names = new Map();
			const ownerIds = [...new Set(rows.map((r) => String(r.owner_id || '')).filter(Boolean))];
			const canonIds = [...new Set(ownerIds.map((o) => o.replace(/^user:/, '')).filter(Boolean))];
			if (canonIds.length > 0) {
				const qMarks = canonIds.map(() => '?').join(',');
				const people = this.db.prepare(
					`SELECT canonical_id, display_name, qq_uin FROM person WHERE canonical_id IN (${qMarks})`
				).all(...canonIds);
				for (const p of people) {
					const label = p.display_name || p.qq_uin || p.canonical_id;
					names.set(p.canonical_id, label);
					names.set(`user:${p.canonical_id}`, label);
				}
			}

			return rows
				.reverse()
				.map((r) => {
					const text = String(r.content || '').replace(/\s+/g, ' ').trim();
					if (!text) return '';
					const who = r.role === 'assistant'
						? '我(自己)'
						: (names.get(r.owner_id) || r.owner_id || '群友');
					return `${who}: ${text.slice(0, 140)}`;
				})
				.filter(Boolean);
		} catch {
			return [];
		}
	}

	_buildDecisionPrompt({ personaName, speakerName, msgText, recentLines, cfg }) {
		const transcript = recentLines.length > 0 ? recentLines.join('\n') : '（暂无前文）';
		const dynamicTail = [
			`【当前角色】${personaName}`,
			`【建议句数区间】${cfg.minBurstReplies} 到 ${cfg.maxBurstReplies} 句（默认可取 ${Math.round((cfg.minBurstReplies + cfg.maxBurstReplies) / 2)}）`,
			'',
			'【近期群聊记录】',
			transcript,
			'',
			'【刚刚收到的新消息】',
			`${speakerName}: ${String(msgText || '').slice(0, 200)}`
		].join('\n');
		return {
			systemPrompt: INTERJECT_DECISION_STATIC_HEADER,
			prompt: dynamicTail
		};
	}

	/**
	 * Evaluate whether an unaddressed group message should be answered via opportunistic interjection.
	 */
	async evaluateIncoming({ groupId, channelId, msg, person, threadId = '' }) {
		const gid = String(groupId || '');
		const incomingThreadId = String(threadId || msg?._threadId || '');
		const cfg = normalizeInterjectConfig(this.getConfig?.()?.qq?.groupInterject);
		if (!cfg.enabled || !gid) {
			return { allow: false, reason: 'interject_disabled' };
		}
		if (this.getConfig?.()?.life?.conservativeAutoDegrade !== false && typeof this.isConservativeMode === 'function' && this.isConservativeMode()) {
			return { allow: false, reason: 'conservative_mode_throttle' };
		}

		const ts = this.now();
		const chain = this.antiBan?.getGroupBotChainStatus?.(gid, ts) ?? null;
		if (chain?.awaitingHumanAfterMute) {
			return { allow: false, reason: 'awaiting_human_after_mute', botChain: chain };
		}
		if (chain?.brake) {
			return { allow: false, reason: 'bot_chain_brake', botChain: chain };
		}
		if (chain?.warn && msg?._chainKind && msg._chainKind !== 'human') {
			return { allow: false, reason: 'bot_chain_warn_ai_speaker', botChain: chain };
		}
		const state = this._getOrInitState(gid, cfg);
		const speakerName = String(person?.display_name || msg?.senderName || msg?.userId || '群友');

		// 1. Check existing active group-wide conversation window.
		if (state.active) {
			const idleMs = ts - state.active.lastActivityAt;
			const totalMs = ts - (state.active.startedAt || state.active.lastActivityAt);
			const exhausted = state.active.repliedCount >= state.active.maxReplies;
			const idleExpired = idleMs > cfg.sessionIdleMin * 60_000;
			const maxDurationExpired = totalMs > MAX_ACTIVE_SESSION_MS;
			if (!exhausted && !idleExpired && !maxDurationExpired) {
				const sovInfo = this._recentShareOfVoice(channelId, ts, cfg.maxShareOfVoice);
				if (sovInfo.throttled) {
					return { allow: false, reason: 'share_of_voice_brake', shareOfVoice: sovInfo };
				}
				if (state.active.threadId && incomingThreadId && state.active.threadId !== incomingThreadId && (Boolean(msg?.replyId) || msg?._explicitOffThread === true)) {
					return {
						allow: false,
						reason: 'off_thread_yield',
						...(cfg.emojiLikeEnabled ? { suggestReaction: true, emojiId: pickGroupReactionEmojiId(msg?.text) } : {})
					};
				}
				state.active.lastActivityAt = ts;
				state.active.lastSpeaker = speakerName;
				if (!state.active.speakers.includes(speakerName) && state.active.speakers.length < 12) {
					state.active.speakers.push(speakerName);
				}
				this.persist();
				return {
					allow: true,
					reason: 'active_session',
					active: { ...state.active },
					// 上次的切入理由只适用当时那条消息，不是整段会话的剧本。
					valueAdd: ''
				};
			}
			// Session completed or timed out -> schedule next 15-60m randomized window.
			state.consecutiveErrors = 0;
			this._scheduleNextWindow(state, cfg, ts);
			this.persist();
			return {
				allow: false,
				reason: exhausted ? 'session_budget_exhausted' : (maxDurationExpired ? 'session_max_duration_expired' : 'session_idle_expired'),
				nextWindowAt: state.nextWindowAt
			};
		}

		// 2. Wait for randomized window.
		if (ts < state.nextWindowAt) {
			return {
				allow: false,
				reason: 'window_waiting',
				nextWindowAt: state.nextWindowAt
			};
		}

		// 3. Concurrency lock prevents duplicate LLM calls if multiple group messages arrive together.
		if (state.deciding) {
			return { allow: false, reason: 'decision_in_flight' };
		}

		if (typeof this.completeFn !== 'function') {
			this._scheduleNextWindow(state, cfg, ts);
			this.persist();
			return { allow: false, reason: 'decision_model_unavailable', nextWindowAt: state.nextWindowAt };
		}

		state.deciding = true;
		try {
			const personaName = String(this.getConfig?.()?.persona?.name || '小鱼');
			const recentLines = this._getRecentGroupContext(channelId, 16, msg?._eventId || '');
			const { systemPrompt, prompt } = this._buildDecisionPrompt({
				personaName,
				speakerName,
				msgText: msg?.text || '',
				recentLines,
				cfg
			});

			const decideRoute = this.router?.selectRoute?.({ taskType: 'interject_decide', channel: 'qq_group' }) ?? {
				model: 'deepseek-flash',
				reasoningEffort: 'off',
				temperature: 0.3
			};
			const res = await this.completeFn({
				route: decideRoute,
				systemPrompt,
				prompt,
				taskType: 'interject_decide',
				maxTokens: 320,
				temperature: 0.3,
				timeoutMs: 15_000
			});

			// 撤回、点名优先或网关停止：不让过时的判断打开下一段会话。
			if (msg?._interjectCancelled) return { allow: false, reason: 'interject_superseded' };
			const parsed = res?.ok ? parseLlmJson(res.text) : null;
			if (!parsed || typeof parsed !== 'object') {
				this._scheduleNextWindow(state, cfg, ts);
				state.lastDecisionAt = ts;
				state.lastDecision = {
					joined: false,
					prob: 0,
					roll: 1,
					valueAdd: '',
					reason: res?.error ? `llm_error: ${String(res.error).slice(0, 80)}` : 'llm_parse_failed',
					model: res?.model || ''
				};
				this.persist();
				return {
					allow: false,
					reason: 'decision_model_failed',
					decision: state.lastDecision,
					nextWindowAt: state.nextWindowAt
				};
			}

			const rawProb = clampNum(parsed.joinProbability ?? parsed.probability ?? 0, 0, 1, 0);
			const adaptiveBonus = clampNum(state.adaptiveBonus, -0.25, 0.2, 0);
			const baseProb = clampNum(rawProb + adaptiveBonus, 0, 1, rawProb);
			const prob = chain?.warn ? clampNum(baseProb * 0.35, 0, 1, baseProb) : baseProb;
			const valueAdd = String(parsed.valueAdd || parsed.reason || '').replace(/\s+/g, ' ').trim().slice(0, 160);
			const reason = String(parsed.reason || '').replace(/\s+/g, ' ').trim().slice(0, 120);
			let strategy = VALID_INTERJECT_STRATEGIES.includes(String(parsed.strategy || '').trim())
				? String(parsed.strategy).trim()
				: '接梗顺话';
			if (strategy === state.lastStrategy || (strategy === '反对抬杠' && state.lastStrategy === '反对抬杠')) {
				strategy = state.lastStrategy === '接梗顺话' ? '共鸣自曝' : '接梗顺话';
			}
			const roll = this.random();
			const joined = prob >= cfg.minJoinProbability && roll < prob;

			state.lastDecisionAt = ts;
			state.lastDecision = {
				joined,
				prob: Number(prob.toFixed(3)),
				rawProb: Number(rawProb.toFixed(3)),
				adaptiveBonus: Number(adaptiveBonus.toFixed(3)),
				roll: Number(roll.toFixed(3)),
				strategy,
				valueAdd,
				reason,
				model: res?.model || ''
			};

			if (!joined) {
				this._scheduleNextWindow(state, cfg, ts);
				this.persist();
				this.log('info', `[Interject] 群 ${gid} 决策暂不插话 (prob=${state.lastDecision.prob}, roll=${state.lastDecision.roll}): ${valueAdd || reason}`);
				const suggestReaction = Boolean(cfg.emojiLikeEnabled && prob >= cfg.reactionGrayMinProb);
				return {
					allow: false,
					reason: 'decision_declined',
					decision: state.lastDecision,
					nextWindowAt: state.nextWindowAt,
					...(suggestReaction ? { suggestReaction: true, emojiId: pickGroupReactionEmojiId(msg?.text) } : {})
				};
			}

			const fallbackTurns = cfg.minBurstReplies + Math.floor(this.random() * (cfg.maxBurstReplies - cfg.minBurstReplies + 1));
			const maxReplies = clampInt(parsed.suggestedTurns, cfg.minBurstReplies, cfg.maxBurstReplies, fallbackTurns);
			const taggedValueAdd = valueAdd ? `[切入策略:${strategy}] ${valueAdd}` : `[切入策略:${strategy}]`;
			state.lastStrategy = strategy;
			state.active = {
				startedAt: ts,
				lastActivityAt: ts,
				repliedCount: 0,
				maxReplies,
				valueAdd: taggedValueAdd,
				strategy,
				speakers: [speakerName],
				threadId: incomingThreadId,
				lastSpeaker: speakerName,
				unansweredOthers: 0
			};
			this.persist();
			this.log('info', `[Interject] 群 ${gid} 决定插话 (prob=${state.lastDecision.prob}, 上限=${maxReplies}句, 策略=${strategy}): ${valueAdd || reason}`);
			return {
				allow: true,
				reason: 'decision_joined',
				decision: state.lastDecision,
				active: { ...state.active },
				valueAdd: taggedValueAdd
			};
		} finally {
			state.deciding = false;
		}
	}

	/**
	 * Count one sent reply inside an active group-wide interjection session.
	 * Replies to direct @mentions outside an active session do not open or charge a session.
	 */
	noteGroupReplySent(groupId, speakerName = '') {
		const gid = String(groupId || '');
		const state = this.states.get(gid);
		if (!state?.active) return null;

		const cfg = normalizeInterjectConfig(this.getConfig?.()?.qq?.groupInterject);
		const ts = this.now();
		state.active.repliedCount += 1;
		state.active.lastActivityAt = ts;
		state.active.unansweredOthers = 0;
		if (speakerName) state.active.lastSpeaker = speakerName;
		state.lastReplyAt = ts;
		state.lastError = '';
		state.consecutiveErrors = 0;
		if (speakerName && !state.active.speakers.includes(speakerName) && state.active.speakers.length < 12) {
			state.active.speakers.push(speakerName);
		}

		if (state.active.repliedCount >= state.active.maxReplies) {
			const finished = { ...state.active };
			const nextWindowAt = this._scheduleNextWindow(state, cfg, ts);
			this.persist();
			this.log('info', `[Interject] 群 ${gid} 本轮插话达到上限 (${finished.repliedCount}/${finished.maxReplies})，进入下一随机等待窗口`);
			return { closed: true, finished, nextWindowAt };
		}

		this.persist();
		return {
			closed: false,
			repliedCount: state.active.repliedCount,
			maxReplies: state.active.maxReplies
		};
	}

	recordFailure(groupId, errMsg = '') {
		const gid = String(groupId || '');
		const state = this.states.get(gid);
		if (!state) return null;
		const cfg = normalizeInterjectConfig(this.getConfig?.()?.qq?.groupInterject);
		const ts = this.now();
		state.consecutiveErrors = (Number(state.consecutiveErrors) || 0) + 1;
		state.lastError = String(errMsg || 'interject_reply_failed').slice(0, 180);
		state.lastErrorAt = ts;
		if (state.active && state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
			const nextWindowAt = this._scheduleNextWindow(state, cfg, ts);
			state.consecutiveErrors = 0;
			this.persist();
			this.log('warn', `[Interject] 群 ${gid} 连续回复失败 ${MAX_CONSECUTIVE_ERRORS} 次 (${state.lastError})，已提前收手并进入下一等待窗口`);
			return { closed: true, nextWindowAt, lastError: state.lastError };
		}
		this.persist();
		return { closed: false, consecutiveErrors: state.consecutiveErrors, lastError: state.lastError };
	}

	/**
	 * Make a group's waiting window immediately eligible on the next message (useful for testing/UI triggers).
	 */
	forceCheckWindowNow(groupId = '') {
		const cfg = normalizeInterjectConfig(this.getConfig?.()?.qq?.groupInterject);
		const ts = this.now();
		if (groupId) {
			const state = this._getOrInitState(String(groupId), cfg);
			state.active = null;
			state.consecutiveErrors = 0;
			state.lastError = '';
			state.nextWindowAt = ts - 1;
			this.persist();
			return 1;
		}
		let updated = 0;
		for (const state of this.states.values()) {
			state.active = null;
			state.consecutiveErrors = 0;
			state.lastError = '';
			state.nextWindowAt = ts - 1;
			updated += 1;
		}
		if (updated > 0) this.persist();
		return updated;
	}

	status() {
		const items = [];
		for (const [groupId, state] of this.states.entries()) {
			items.push({
				groupId,
				nextWindowAt: state.nextWindowAt,
				lastDecisionAt: state.lastDecisionAt,
				lastDecision: state.lastDecision,
				lastReplyAt: state.lastReplyAt || 0,
				lastError: state.lastError || '',
				lastErrorAt: state.lastErrorAt || 0,
				consecutiveErrors: state.consecutiveErrors || 0,
				active: state.active ? { ...state.active } : null,
				deciding: Boolean(state.deciding)
			});
		}
		items.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || b.lastDecisionAt - a.lastDecisionAt);
		return items;
	}
}
