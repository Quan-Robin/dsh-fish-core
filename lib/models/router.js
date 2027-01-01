/**
 * router.js —— S5 混合模型路由（默认）+ flash_only 可选模式 + 用量/缓存命中率/RMB 成本统计 + ROOMY_TOKENS。
 *
 * 严格遵照 DSH 0.2.x 契约：
 * - 模型与 reasoningEffort 必须通过 agent.model.select({ provider, model, reasoningEffort }) 在准备阶段切换；
 * - agent/request waterfall hook 内严禁改 model/provider/reasoningEffort，只可覆写 temperature 与 maxTokens。
 */

export const DEFAULT_MAX_TOKENS = 4000;
export const ROOMY_TOKENS = 8000;

// DeepSeek 人民币官方价目表（元 / 1M tokens）：[空闲谷价, 高峰峰价]
// 依据 DeepSeek 2026-09 官方说明：周一至周五（不含中国法定节假日）09:00-12:00 / 14:00-18:00 (UTC+8) 为峰价，其余含周末及法定节假日全天为谷价（5折）。
const FLASH_PRICE = Object.freeze({ hit: [0.02, 0.04], miss: [1.0, 2.0], out: [4.0, 8.0] });
const PRO_PRICE = Object.freeze({ hit: [0.15, 0.30], miss: [4.5, 9.0], out: [13.5, 27.0] });
const LEGACY_V3_PRICE = Object.freeze({ hit: [0.20, 0.20], miss: [2.0, 2.0], out: [3.0, 3.0] });

// 中国法定节假日放假日期表（全天按谷价；调休上班日落在周末本身即按周末谷价）
const CN_HOLIDAY_VALLEY_BY_YEAR = Object.freeze({
	2026: new Set([
		'2026-01-01', '2026-01-02', '2026-01-03',
		'2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
		'2026-04-04', '2026-04-05', '2026-04-06',
		'2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
		'2026-06-19', '2026-06-20', '2026-06-21',
		'2026-09-25', '2026-09-26', '2026-09-27',
		'2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07'
	]),
	2027: new Set([
		'2027-01-01', '2027-01-02', '2027-01-03',
		'2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12',
		'2027-04-03', '2027-04-04', '2027-04-05',
		'2027-05-01', '2027-05-02', '2027-05-03', '2027-05-04', '2027-05-05',
		'2027-06-09', '2027-06-10', '2027-06-11',
		'2027-09-15', '2027-09-16', '2027-09-17',
		'2027-10-01', '2027-10-02', '2027-10-03', '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07'
	])
});

function toOverrideSet(holidayOverrides) {
	if (!holidayOverrides) return null;
	if (holidayOverrides instanceof Set) return holidayOverrides;
	if (Array.isArray(holidayOverrides)) return new Set(holidayOverrides.map((x) => String(x || '').trim()).filter(Boolean));
	return null;
}

export function dateKeyOf(ts = Date.now()) {
	const d = new Date(ts);
	const p = (x) => String(x).padStart(2, '0');
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 检查指定时间戳所在年份是否已内置节假日表（或用户提供了对应年份覆盖）。 */
export function isHolidayTableCovered(ts = Date.now(), { holidayOverrides = null } = {}) {
	const n = Number(ts);
	if (!Number.isFinite(n)) return false;
	const bj = new Date(n + 8 * 3600_000);
	const year = bj.getUTCFullYear();
	if (CN_HOLIDAY_VALLEY_BY_YEAR[year]) return true;
	const ov = toOverrideSet(holidayOverrides);
	if (ov && ov.size > 0) {
		const prefix = `${year}-`;
		for (const item of ov) {
			if (item.startsWith(prefix)) return true;
		}
	}
	return false;
}

/** 判断指定时间戳（默认当前）是否处于北京时间 DeepSeek 高峰时段。 */
export function isPeakBeijing(ts = Date.now(), { holidayOverrides = null } = {}) {
	const n = Number(ts);
	if (!Number.isFinite(n)) return false;
	const bj = new Date(n + 8 * 3600_000);
	const dow = bj.getUTCDay();
	if (dow === 0 || dow === 6) return false;
	const p = (x) => String(x).padStart(2, '0');
	const year = bj.getUTCFullYear();
	const bjDay = `${year}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())}`;
	const ov = toOverrideSet(holidayOverrides);
	if (ov && ov.has(bjDay)) return false;
	if (CN_HOLIDAY_VALLEY_BY_YEAR[year]?.has(bjDay)) return false;
	const hour = bj.getUTCHours();
	return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

/** 按模型名、北京时间峰谷与可选 customPricing 解析单价（元 / 1M tokens）。 */
export function resolveModelPricing(model = 'deepseek-flash', { customPricing = null, holidayOverrides = null, ts = Date.now() } = {}) {
	const peak = isPeakBeijing(ts, { holidayOverrides });
	const idx = peak ? 1 : 0;
	const period = peak ? 'peak' : 'off_peak';
	const m = String(model || 'deepseek-flash').toLowerCase();

	if (customPricing && typeof customPricing === 'object') {
		const keys = Object.keys(customPricing).sort((a, b) => b.length - a.length);
		for (const key of keys) {
			if (!key || !m.includes(key.toLowerCase())) continue;
			const entry = customPricing[key];
			if (entry && typeof entry === 'object') {
				const miss = Number(entry.input ?? entry.miss ?? 0);
				const hit = Number(entry.cacheRead ?? entry.hit ?? miss * 0.1);
				const write = Number(entry.cacheWrite ?? miss);
				const out = Number(entry.output ?? entry.out ?? 0);
				return { input: miss, cacheRead: hit, cacheWrite: write, output: out, period, estimated: false, pricingSource: 'custom' };
			}
		}
	}

	const isKnownDeepSeek = /deepseek|v4-pro|v4-flash/i.test(m);
	const holidayCovered = isHolidayTableCovered(ts, { holidayOverrides });
	let tier = FLASH_PRICE;
	if (m.includes('v4-pro') || m.includes('pro')) tier = PRO_PRICE;
	else if (m.includes('deepseek-chat') || m.includes('deepseek-reasoner')) tier = LEGACY_V3_PRICE;

	const estimated = !isKnownDeepSeek || !holidayCovered;
	return {
		input: tier.miss[idx],
		cacheRead: tier.hit[idx],
		cacheWrite: tier.miss[idx],
		output: tier.out[idx],
		period,
		estimated,
		pricingSource: estimated ? 'estimated_fallback' : 'deepseek_official'
	};
}

/**
 * 统一规范化不同厂商 / DSH 宿主的 usage 字段：
 * - DSH 真实事件（inputExcludesCache=true）：usage.inputTokens 仅含未命中输入，总输入 = inputTokens + cacheRead + cacheWrite；
 * - OpenAI 原生 prompt_tokens / 'auto' 且 input >= cacheRead：input 本身已包含缓存命中，未命中 = max(0, input - cacheRead - cacheWrite)。
 */
export function normalizeUsageTokens(usage = {}, { inputExcludesCache = 'auto' } = {}) {
	const u = usage && typeof usage === 'object' ? usage : {};
	const hasOpenAiPrompt = u.prompt_tokens !== undefined || u.promptTokens !== undefined;
	const rawInput = Math.max(0, Number(
		u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? u.promptTokens ?? 0
	) || 0);
	const outputTokens = Math.max(0, Number(
		u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? u.completionTokens ?? 0
	) || 0);
	const cacheReadTokens = Math.max(0, Number(
		u.cacheReadTokens ??
		u.cache_read_input_tokens ??
		u.cachedInputTokens ??
		u.cached_tokens ??
		u.prompt_cache_hit_tokens ??
		u.promptCacheHitTokens ??
		u.prompt_tokens_details?.cached_tokens ??
		u.input_tokens_details?.cached_tokens ??
		0
	) || 0);
	const cacheWriteTokens = Math.max(0, Number(
		u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? u.cacheCreationInputTokens ?? 0
	) || 0);

	let separateMode;
	if (inputExcludesCache === true) {
		separateMode = true;
	} else if (inputExcludesCache === false || hasOpenAiPrompt) {
		separateMode = false;
	} else {
		// auto: DSH 真实轮次几乎必有 cacheRead > uncachedInput，而总输入口径则总有 rawInput >= cacheRead
		separateMode = cacheReadTokens > rawInput;
	}

	let totalInputTokens;
	let uncachedInputTokens;
	if (separateMode) {
		uncachedInputTokens = rawInput;
		totalInputTokens = rawInput + cacheReadTokens + cacheWriteTokens;
	} else {
		totalInputTokens = rawInput;
		uncachedInputTokens = Math.max(0, rawInput - cacheReadTokens - cacheWriteTokens);
	}

	return {
		totalInputTokens,
		uncachedInputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		outputTokens
	};
}

export function estimateCostCny({
	model = 'deepseek-flash',
	inputTokens = 0,
	outputTokens = 0,
	cacheReadTokens = 0,
	cacheWriteTokens = 0,
	inputExcludesCache = 'auto',
	ts = Date.now(),
	customPricing = null
}) {
	const p = resolveModelPricing(model, { customPricing, ts });
	const norm = normalizeUsageTokens(
		{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
		{ inputExcludesCache }
	);
	const total =
		(norm.uncachedInputTokens * p.input +
		norm.cacheReadTokens * p.cacheRead +
		norm.cacheWriteTokens * p.cacheWrite +
		norm.outputTokens * p.output) / 1_000_000;
	return Number(total.toFixed(6));
}

const VALID_REASONING_EFFORTS = ['max', 'high', 'medium', 'low', 'off'];

function isDeepSeekTarget(provider = '', model = '') {
	const p = String(provider || '');
	const m = String(model || '');
	if (/deepseek/i.test(p)) return true;
	return !p && /^deepseek/i.test(m);
}

export class ModelRouter {
	constructor(getConfig, { now = () => Date.now(), log = () => {} } = {}) {
		this.getConfig = getConfig;
		this.now = now;
		this.log = typeof log === 'function' ? log : () => {};
		this.cooldowns = new Map(); // model -> untilMs
		this._appliedSpecs = new WeakMap(); // agent -> { provider, model, reasoningEffort }
	}

	markFailure(model, cooldownMs) {
		const ms = Number(cooldownMs ?? this.getConfig?.()?.models?.cooldownMs ?? 60_000);
		this.cooldowns.set(String(model), this.now() + ms);
	}

	isCoolingDown(model) {
		const until = this.cooldowns.get(String(model)) ?? 0;
		if (until <= this.now()) {
			this.cooldowns.delete(String(model));
			return false;
		}
		return true;
	}

	/**
	 * S5 混合路由（默认全栈 deepseek-flash 1214 思考分层，兼容显式切回 V4 Pro）：
	 * - 私聊纯文本高情感/日常陪伴 → 默认 deepseek-flash（可显式设 privateModel 为 deepseek-v4-pro，默认 reasoningEffort='high'）
	 * - 收尾/低能量态 (windDown=true) → deepseek-flash (reasoningEffort='off')，双桶缓存稳定
	 * - 群聊、视觉图片、工具调用、两阶段Stage2 → deepseek-flash（同样走对话 reasoningEffort）
	 * - ChatDigester、Sleep-Time、压缩、偶发插话决策、改写 → deepseek-flash (reasoningEffort='off')
	 * - 日/周深度学习 (deep_learn) → 默认 deepseek-flash（显式设 deepLearning.usePro=true 时切 V4 Pro，8000+ token 预算）
	 * - flash_only 模式下全部走 deepseek-flash + 全量补偿标志
	 */
	selectRoute({
		taskType = 'chat', // 'chat' | 'digest' | 'compact' | 'sleep_compute' | 'interject_decide' | 'slop_rewrite' | 'stage1_plan' | 'stage2_express' | 'deep_learn'
		channel = 'dsh',   // 'dsh' | 'qq_private' | 'qq_group'
		hasImages = false,
		hasTools = false,
		forceStarvedExpand = false,
		scene = 'casual_chat',
		complexity = 'normal',
		windDown = false,
		evcAction = '',
		metaState = null
	} = {}) {
		const cfg = this.getConfig?.()?.models ?? {};
		const deepCfg = this.getConfig?.()?.learning?.deepLearning ?? {};
		const strategy = cfg.strategy === 'flash_only' ? 'flash_only' : 's5_hybrid';
		const provider = cfg.provider || 'deepseek';
		const privateModel = cfg.privateModel || 'deepseek-flash';
		const flashModel = cfg.flashModel || 'deepseek-flash';
		const chatEffort = VALID_REASONING_EFFORTS.includes(cfg.reasoningEffort)
			? cfg.reasoningEffort
			: 'high';
		const hasExplicitGroupEffort = VALID_REASONING_EFFORTS.includes(cfg.groupReasoningEffort);
		const isHighNeedGroupTurn = complexity === 'high' || ['emotional_support', 'practical_help', 'conflict_repair'].includes(scene);
		const routineGroupEffort = isDeepSeekTarget(provider, flashModel) ? 'low' : 'medium';
		const adaptiveGroupEffort = isHighNeedGroupTurn
			? 'high'
			: ((chatEffort === 'low' || chatEffort === 'off') ? chatEffort : routineGroupEffort);
		const groupEffort = hasExplicitGroupEffort
			? cfg.groupReasoningEffort
			: (cfg.useProInGroup === true ? chatEffort : adaptiveGroupEffort);
		const temps = cfg.temperature ?? {};

		let chosenModel = flashModel;
		let reasoningEffort = channel === 'qq_group' ? groupEffort : chatEffort;
		let temperature = temps.flash ?? 1.0;

		if (taskType === 'deep_learn') {
			const wantPro = deepCfg.usePro === true;
			const proTarget = privateModel !== flashModel ? privateModel : 'deepseek-v4-pro';
			chosenModel = wantPro && !this.isCoolingDown(proTarget) ? proTarget : flashModel;
			reasoningEffort = VALID_REASONING_EFFORTS.includes(deepCfg.effort) ? deepCfg.effort : 'high';
			temperature = temps.deepLearn ?? 0.35;
		} else if (taskType === 'stage1_plan') {
			chosenModel = flashModel;
			reasoningEffort = 'low';
			temperature = temps.extract ?? 0.2;
		} else if (
			taskType === 'digest' ||
			taskType === 'compact' ||
			taskType === 'sleep_compute' ||
			taskType === 'interject_decide' ||
			taskType === 'slop_rewrite'
		) {
			chosenModel = flashModel;
			reasoningEffort = 'off';
			temperature = temps.extract ?? 0.2;
		} else if (taskType === 'chat' && windDown === true) {
			chosenModel = flashModel;
			reasoningEffort = 'off';
			temperature = temps.flash ?? 1.0;
		} else if (
			taskType === 'chat' &&
			channel === 'qq_group' &&
			!windDown &&
			complexity === 'fast' &&
			!hasExplicitGroupEffort &&
			cfg.useProInGroup !== true &&
			cfg.groupFastBanter !== false
		) {
			chosenModel = flashModel;
			reasoningEffort = 'low';
			temperature = temps.flash ?? 1.0;
		} else if (strategy === 's5_hybrid') {
			const isProEligible = (
				channel === 'dsh' ||
				channel === 'qq_private' ||
				(channel === 'qq_group' && cfg.useProInGroup === true)
			) && !hasImages && !hasTools;
			if (isProEligible && !this.isCoolingDown(privateModel)) {
				chosenModel = privateModel;
				reasoningEffort = channel === 'qq_group' ? groupEffort : chatEffort;
				temperature = temps.private ?? 1.05;
			}
		}

		// 若选中模型处于冷却熔断期，回退到另一可用模型
		if (this.isCoolingDown(chosenModel)) {
			const alt = chosenModel === flashModel ? privateModel : flashModel;
			if (alt !== chosenModel && !this.isCoolingDown(alt)) chosenModel = alt;
		}
		// UMCL M1：由确定性 TurnMetaState + EVC 动作闭环调节思考深度
		let metaEffortAdjusted = 'unchanged';
		const allowMetaEffort = taskType === 'chat' && !windDown && (metaState || evcAction) && cfg.metacognitiveEffort !== false;
		if (allowMetaEffort) {
			const adj = metaState?.controls?.effortAdjustment || 'keep';
			const wantsBoost = adj === 'boost' || evcAction === 'deep_reflect';
			const wantsSave = adj === 'save'
				&& (evcAction === 'brief_ack' || evcAction === 'quiet_space')
				&& (channel === 'qq_group' || cfg.metacognitiveEffort === 'auto_save' || metaState?.controls?.skipNoiseMemories === true);
			const highStakesScene = ['emotional_support', 'practical_help', 'conflict_repair'].includes(scene);
			const groupExplicitLock = channel === 'qq_group' && hasExplicitGroupEffort;
			if (wantsBoost && !groupExplicitLock && reasoningEffort === 'low' && chatEffort !== 'off') {
				reasoningEffort = 'high';
				metaEffortAdjusted = 'boosted';
			} else if (wantsSave && !groupExplicitLock && !hasImages && !hasTools && !highStakesScene && (reasoningEffort === 'high' || reasoningEffort === 'max')) {
				reasoningEffort = 'low';
				metaEffortAdjusted = 'saved';
			}
		}
		// DSH 0.3 DeepSeek Messages 仅支持 off / low / high / max，不支持 medium
		if (reasoningEffort === 'medium' && isDeepSeekTarget(provider, chosenModel)) {
			reasoningEffort = 'low';
		}

		const baseMax = Number(cfg.defaultMaxTokens ?? DEFAULT_MAX_TOKENS);
		const roomyMax = Number(cfg.roomyMaxTokens ?? ROOMY_TOKENS);
		const maxTokens = (forceStarvedExpand || taskType === 'deep_learn')
			? Math.max(roomyMax, ROOMY_TOKENS)
			: Math.max(baseMax, DEFAULT_MAX_TOKENS);

		return {
			strategy,
			provider,
			model: chosenModel,
			reasoningEffort,
			temperature,
			maxTokens,
			forceStarvedExpand: Boolean(forceStarvedExpand),
			v41fCompensation: chosenModel === flashModel,
			metaEffortAdjusted
		};
	}

	/** 供宿主在步前调用：安全通过 agent.model.select 切换模型与思考深度。 */
	async applySelection(agent, route) {
		if (!agent?.model || typeof agent.model.select !== 'function') return false;
		let cur = null;
		try {
			cur = typeof agent.model.current === 'function' ? agent.model.current() : null;
		} catch { cur = null; }
		const lastApplied = typeof agent === 'object' && agent !== null ? this._appliedSpecs.get(agent) : null;
		const effortMatches = !route.reasoningEffort
			? true
			: (cur?.reasoningEffort
				? cur.reasoningEffort === route.reasoningEffort
				: Boolean(
					lastApplied &&
					lastApplied.provider === route.provider &&
					lastApplied.model === route.model &&
					lastApplied.reasoningEffort === route.reasoningEffort
				));
		if (cur && cur.provider === route.provider && cur.model === route.model && effortMatches) {
			return true;
		}
		try {
			await agent.model.select({
				provider: route.provider,
				model: route.model,
				reasoningEffort: route.reasoningEffort
			});
			if (typeof agent === 'object' && agent !== null) {
				this._appliedSpecs.set(agent, {
					provider: route.provider,
					model: route.model,
					reasoningEffort: route.reasoningEffort ?? ''
				});
			}
			return true;
		} catch (err) {
			this.log('warn', `[fish-core] agent.model.select(${route.provider}/${route.model}, effort=${route.reasoningEffort ?? 'default'}) 失败: ${err?.message ?? err}`);
			if (route.reasoningEffort === 'max') {
				try {
					await agent.model.select({
						provider: route.provider,
						model: route.model,
						reasoningEffort: 'high'
					});
					this.log('warn', `[fish-core] 已将 ${route.provider}/${route.model} 思考深度由 max 阶梯回退为 high`);
					if (typeof agent === 'object' && agent !== null) {
						this._appliedSpecs.set(agent, {
							provider: route.provider,
							model: route.model,
							reasoningEffort: 'high'
						});
					}
					return true;
				} catch (highErr) {
					this.log('warn', `[fish-core] 思考深度回退 high 仍失败: ${highErr?.message ?? highErr}`);
				}
			}
			if (route.reasoningEffort === 'medium') {
				try {
					await agent.model.select({
						provider: route.provider,
						model: route.model,
						reasoningEffort: 'low'
					});
					this.log('warn', `[fish-core] 已将 ${route.provider}/${route.model} 思考深度由 medium 阶梯回退为 low`);
					if (typeof agent === 'object' && agent !== null) {
						this._appliedSpecs.set(agent, {
							provider: route.provider,
							model: route.model,
							reasoningEffort: 'low'
						});
					}
					return true;
				} catch (lowErr) {
					this.log('warn', `[fish-core] 思考深度回退 low 仍失败: ${lowErr?.message ?? lowErr}`);
				}
			}
			if (route.reasoningEffort !== undefined) {
				try {
					await agent.model.select({
						provider: route.provider,
						model: route.model
					});
					this.log('warn', `[fish-core] 宿主拒绝 reasoningEffort=${route.reasoningEffort}，已退回不带思考参数切换 ${route.provider}/${route.model}`);
					if (typeof agent === 'object' && agent !== null) {
						this._appliedSpecs.delete(agent);
					}
					return true;
				} catch (bareErr) {
					this.log('warn', `[fish-core] 不带思考参数切换仍失败: ${bareErr?.message ?? bareErr}`);
					return false;
				}
			}
			return false;
		}
	}

	/** 生成挂载于 agent/request 的合法钩子：只改 temperature 与（必要时）maxTokens，绝不压小宿主原生 256K 输出预算，绝不碰 model/provider。 */
	createRequestHook(getCurrentRoute) {
		const resolveHookMaxTokens = (existing, route) => {
			const num = (existing === undefined || existing === null || existing === '') ? NaN : Number(existing);
			if (Number.isFinite(num) && num > 0) {
				return Math.max(num, Number(route.maxTokens) || 0);
			}
			if (route.forceStarvedExpand === true) {
				return Math.max(Number(route.maxTokens) || 0, ROOMY_TOKENS);
			}
			return undefined;
		};
		return async (reqCtx, next) => {
			const route = typeof getCurrentRoute === 'function' ? getCurrentRoute(reqCtx) : this.selectRoute();
			const baseReq = typeof next === 'function' ? await next() : reqCtx;
			if (!baseReq || typeof baseReq !== 'object') return baseReq;
			if (baseReq.config && typeof baseReq.config === 'object') {
				const nextMax = resolveHookMaxTokens(baseReq.config.maxTokens, route);
				return {
					...baseReq,
					config: {
						...baseReq.config,
						temperature: route.temperature,
						...(nextMax !== undefined ? { maxTokens: nextMax } : {})
					}
				};
			}
			if (baseReq.request && typeof baseReq.request === 'object') {
				const nextMax = resolveHookMaxTokens(baseReq.request.maxTokens, route);
				return {
					...baseReq,
					request: {
						...baseReq.request,
						temperature: route.temperature,
						...(nextMax !== undefined ? { maxTokens: nextMax } : {})
					}
				};
			}
			if ('temperature' in baseReq || 'maxTokens' in baseReq || 'model' in baseReq || 'messages' in baseReq) {
				const nextMax = resolveHookMaxTokens(baseReq.maxTokens, route);
				return {
					...baseReq,
					temperature: route.temperature,
					...(nextMax !== undefined ? { maxTokens: nextMax } : {})
				};
			}
			return baseReq;
		};
	}

	/** 判断是否发生了推理耗尽正文 (#239)，决定下次重试是否扩容到 ROOMY_TOKENS (8000)。 */
	static isReasoningStarved(response) {
		const text = String(response?.text ?? '').trim();
		const reasoning = String(response?.reasoning ?? response?.thinking ?? '').trim();
		return text.length === 0 && reasoning.length > 0;
	}
}

export class UsageTracker {
	constructor(db, { now = () => Date.now(), getConfig = null } = {}) {
		this.db = db;
		this.now = now;
		this.getConfig = getConfig;
	}

	record({ model = 'deepseek-flash', taskType = 'chat', usage = {}, inputExcludesCache = 'auto' } = {}) {
		const ts = this.now();
		const norm = normalizeUsageTokens(usage, { inputExcludesCache });
		const modelsCfg = this.getConfig?.()?.models ?? {};
		const customPricing = modelsCfg.customPricing ?? null;
		const holidayOverrides = modelsCfg.holidayOverrides ?? null;
		const p = resolveModelPricing(model, { customPricing, holidayOverrides, ts });
		const cost = Number((
			(norm.uncachedInputTokens * p.input +
			norm.cacheReadTokens * p.cacheRead +
			norm.cacheWriteTokens * p.cacheWrite +
			norm.outputTokens * p.output) / 1_000_000
		).toFixed(6));
		const dateKey = dateKeyOf(ts);

		this.db.prepare(`
			INSERT INTO usage_daily (
				date_key, model, task_type, calls, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cny
			) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)
			ON CONFLICT(date_key, model, task_type) DO UPDATE SET
				calls = calls + 1,
				input_tokens = input_tokens + excluded.input_tokens,
				output_tokens = output_tokens + excluded.output_tokens,
				cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
				cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
				cost_cny = cost_cny + excluded.cost_cny
		`).run(dateKey, model, taskType, norm.totalInputTokens, norm.outputTokens, norm.cacheReadTokens, norm.cacheWriteTokens, cost);
		return cost;
	}

	resetDay(dateKey = dateKeyOf(this.now())) {
		const res = this.db.prepare('DELETE FROM usage_daily WHERE date_key = ?').run(String(dateKey));
		return { ok: true, dateKey, clearedRows: res.changes };
	}

	monthSummary({ monthKey = dateKeyOf(this.now()).slice(0, 7) } = {}) {
		const row = this.db.prepare(`
			SELECT COALESCE(SUM(cost_cny), 0) AS total_cost, COALESCE(SUM(calls), 0) AS total_calls
			FROM usage_daily WHERE date_key LIKE ?
		`).get(`${monthKey}%`);
		return {
			monthKey,
			totalCalls: Number(row?.total_calls) || 0,
			totalCostCny: Number((Number(row?.total_cost) || 0).toFixed(6))
		};
	}

	checkBudget(budgetCfg = null, { now = this.now() } = {}) {
		const cfg = budgetCfg ?? this.getConfig?.()?.budget ?? {};
		const dailyCapRmb = Math.max(0, Number(cfg.dailyCapRmb) || 0);
		const monthlyCapRmb = Math.max(0, Number(cfg.monthlyCapRmb) || 0);
		const dayKey = dateKeyOf(now);
		const dayRow = this.db.prepare('SELECT COALESCE(SUM(cost_cny), 0) AS total_cost FROM usage_daily WHERE date_key = ?').get(dayKey);
		const spentToday = Number((Number(dayRow?.total_cost) || 0).toFixed(6));
		const spentMonth = this.monthSummary({ monthKey: dayKey.slice(0, 7) }).totalCostCny;
		const dailyExceeded = dailyCapRmb > 0 && spentToday >= dailyCapRmb;
		const monthlyExceeded = monthlyCapRmb > 0 && spentMonth >= monthlyCapRmb;
		const exceeded = dailyExceeded || monthlyExceeded;
		const scope = dailyExceeded ? 'daily' : (monthlyExceeded ? 'monthly' : '');
		const pauseBackground = Boolean(exceeded && cfg.pauseBackgroundOnCap !== false);
		return {
			ok: !exceeded,
			exceeded,
			scope,
			spentToday,
			spentMonth,
			dailyCapRmb,
			monthlyCapRmb,
			pauseBackground
		};
	}

	normalizeTaskCategory(taskType = '') {
		const t = String(taskType || '').toLowerCase();
		if (!t || t.includes('chat') || t.includes('reply') || t.includes('group') || t.includes('private')) return 'chat';
		if (t.includes('diary') || t.includes('journal')) return 'diary';
		if (t.includes('dream')) return 'dream';
		if (t.includes('consolidat') || t.includes('rollup') || t.includes('sleep') || t.includes('digest')) return 'consolidate';
		if (t.includes('learn') || t.includes('mentor') || t.includes('sparring') || t.includes('slang')) return 'learning';
		if (t.includes('social') || t.includes('video') || t.includes('surf') || t.includes('outing')) return 'social_feed';
		if (t.includes('vision') || t.includes('image') || t.includes('ocr')) return 'vision';
		return 'other';
	}

	taskBreakdown({ dateKey = dateKeyOf(this.now()), monthKey = '' } = {}) {
		const rows = monthKey
			? this.db.prepare('SELECT task_type, SUM(calls) AS calls, SUM(cost_cny) AS cost_cny FROM usage_daily WHERE date_key LIKE ? GROUP BY task_type').all(`${monthKey}%`)
			: this.db.prepare('SELECT task_type, SUM(calls) AS calls, SUM(cost_cny) AS cost_cny FROM usage_daily WHERE date_key = ? GROUP BY task_type').all(dateKey);
		const buckets = new Map();
		let totalCost = 0;
		for (const r of rows) {
			const cat = this.normalizeTaskCategory(r.task_type);
			const prev = buckets.get(cat) || { category: cat, calls: 0, costCny: 0 };
			prev.calls += Number(r.calls) || 0;
			prev.costCny += Number(r.cost_cny) || 0;
			totalCost += Number(r.cost_cny) || 0;
			buckets.set(cat, prev);
		}
		return [...buckets.values()]
			.map((b) => ({
				category: b.category,
				calls: b.calls,
				costCny: Number(b.costCny.toFixed(6)),
				sharePct: totalCost > 0 ? Number(((b.costCny / totalCost) * 100).toFixed(1)) : 0
			}))
			.sort((a, b) => b.costCny - a.costCny);
	}

	summary({ dateKey = dateKeyOf(this.now()) } = {}) {
		const rows = this.db.prepare('SELECT * FROM usage_daily WHERE date_key = ? ORDER BY cost_cny DESC').all(dateKey);
		let totalInput = 0;
		let totalCacheRead = 0;
		let totalCacheWrite = 0;
		let totalOutput = 0;
		let totalCalls = 0;
		let totalCost = 0;
		for (const r of rows) {
			totalInput += Number(r.input_tokens) || 0;
			totalCacheRead += Number(r.cache_read_tokens) || 0;
			totalCacheWrite += Number(r.cache_write_tokens) || 0;
			totalOutput += Number(r.output_tokens) || 0;
			totalCalls += Number(r.calls) || 0;
			totalCost += Number(r.cost_cny) || 0;
		}
		const uncachedInputTokens = Math.max(0, totalInput - totalCacheRead - totalCacheWrite);
		const cacheHitRate = totalInput > 0 ? Math.min(1, Number((totalCacheRead / totalInput).toFixed(4))) : 0;
		const nowTs = this.now();
		const holidayOverrides = this.getConfig?.()?.models?.holidayOverrides ?? null;
		const isPeakNow = isPeakBeijing(nowTs, { holidayOverrides });
		const monthKey = String(dateKey || dateKeyOf(nowTs)).slice(0, 7);
		const dayOfMonth = Math.max(1, Number(String(dateKey || dateKeyOf(nowTs)).slice(8, 10)) || 1);
		const mSum = this.monthSummary({ monthKey });
		const projectedMonthlyCny = Number(((mSum.totalCostCny / dayOfMonth) * 30).toFixed(4));
		return {
			dateKey,
			totalCalls,
			totalInputTokens: totalInput,
			uncachedInputTokens,
			totalCacheReadTokens: totalCacheRead,
			totalCacheWriteTokens: totalCacheWrite,
			totalOutputTokens: totalOutput,
			cacheHitRate,
			isPeakNow,
			pricingPeriod: isPeakNow ? 'peak' : 'off_peak',
			pricingEstimated: !isHolidayTableCovered(nowTs, { holidayOverrides }),
			budget: this.checkBudget(null, { now: nowTs }),
			taskBreakdown: this.taskBreakdown({ dateKey }),
			projectedMonthlyCny,
			totalCostCny: Number(totalCost.toFixed(6)),
			breakdown: rows
		};
	}
}
