/**
 * config.js —— 插件配置模型、安全深合并、持久化与可选 Schemastery Schema。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { DEFAULT_WHALE_GIRL_PERSONA } from '../persona/presets.js';

export function resolveDataDir(env = process.env) {
	const custom = String(env.FISH_CORE_DATA_DIR ?? '').trim();
	if (custom) return custom;
	const dshHome = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
	return join(dshHome, 'fish-core');
}

export function configFilePath(env = process.env) {
	return join(resolveDataDir(env), 'config.json');
}

export const DEFAULT_CONFIG = Object.freeze({
	runtime: {
		profile: 'core' // 'core' | 'living' | 'lab'
	},
	budget: {
		dailyCapRmb: 0,
		monthlyCapRmb: 0,
		pauseBackgroundOnCap: true
	},
	hibernation: {
		enabled: false,
		until: 0,
		reason: ''
	},
	persona: {
		...DEFAULT_WHALE_GIRL_PERSONA,
		firstPersonStatic: true,
		presenceMode: 'candid', // 'candid' | 'playful' | 'poetic'
		relationStartMode: 'familiar', // 'stranger' | 'familiar'
		knowledgeBounds: {
			knowsWell: [],
			knowsLittle: [],
			neverClaims: []
		}
	},
	workspace: {
		enabled: true,
		dir: '', // 为空时默认 <dataDir>/workspace
		title: '', // 为空时默认「<人格名>陪伴空间」
		autoAttachDesktopSessions: true
	},
	tools: {
		allowHostToolsForMaster: true
	},
	models: {
		strategy: 's5_hybrid', // 's5_hybrid' | 'flash_only'
		provider: 'deepseek',
		privateModel: 'deepseek-flash',
		flashModel: 'deepseek-flash',
		useProInGroup: false,
		reasoningEffort: 'high', // 对话默认 high 思考避免思考草稿外泄；后台提取/防抖决策强制 off
		groupReasoningEffort: '', // 为空时继承 reasoningEffort；可单独设为 max / high / medium / low / off
		groupFastBanter: true, // 群聊短接茬/闲聊自动走 flash low 桶，复杂话题仍升 high
		defaultMaxTokens: 4000,
		roomyMaxTokens: 8000,
		temperature: {
			private: 1.05,
			flash: 1.0,
			extract: 0.2,
			deepLearn: 0.35
		},
		cooldownMs: 60_000,
		customPricing: {},
		holidayOverrides: []
	},
	embedding: {
		enabled: true,
		mode: 'auto', // 'auto' | 'local_llama' | 'ollama' | 'remote_api' | 'disabled'
		baseURL: 'http://127.0.0.1:18082/v1',
		apiKey: '',
		model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
		preset: 'qwen3', // 'qwen3' | 'bge-m3' | 'raw'
		timeoutMs: 800,
		writeTimeoutMs: 10_000,
		rebuildRatePerMin: 32
	},
	reranker: {
		enabled: true,
		backend: 'auto', // 'auto' | 'onnx' | 'http' | 'disabled'
		modelDir: '',
		baseURL: '',
		apiKey: '',
		model: 'kurolace-reranker-tiny-zh-v1',
		topN: 15,
		fpGateThreshold: -2.0,
		marginTop1: 0.78,
		marginGap: 0.14,
		idleUnloadMs: 120_000,
		timeoutMs: 1500
	},
	qq: {
		enabled: false,
		backend: 'onebot_ws', // 'onebot_ws' | 'onebot_reverse_ws' | 'milky' | 'official_bot'
		riskProfile: 'standard', // 'standard' | 'napcat_safe' | 'protocol_strict' | 'official_bot'
		wsUrl: 'ws://127.0.0.1:3001',
		reverseWsHost: '127.0.0.1',
		reverseWsPort: 3002,
		reverseWsPath: '/onebot/v11/ws',
		milkyBaseUrl: 'http://127.0.0.1:3000',
		milkyEventUrl: '',
		officialAppId: '',
		officialClientSecret: '',
		officialSandbox: false,
		backupEnabled: false,
		backupBackend: 'official_bot',
		backupWsUrl: '',
		backupAccessToken: '',
		backupMilkyBaseUrl: '',
		failoverDelayMs: 15_000,
		accessToken: '',
		masterQqUin: '',
		privateAllowList: [],
		allFriends: false,
		groupsEnabled: false,
		groupAllowList: [],
		groupBlockList: [],
		userBlockList: [],
		allGroups: false,
		groupMentionOnly: true,
		groupEmojiLike: true, // 一阶轻响应：灰区/纯收尾/温和接梗优先贴表情而非强行发字
		maxBubblesPrivate: 5,
		maxBubblesGroup: 3,
		rateLimitPerUserPerMin: 10,
		rateLimitPerGroupPerMin: 12,
		rateLimitPerGroupPer10s: null, // null=自动（<=20/min 时强制 4/10s 防撞 5条/10s 禁言线）
		groupBotChainWarn: 12,
		groupBotChainBrake: 15,
		muteProbeDelayMs: 1500,
		rateLimitGlobalPerHour: 300,
		groupInterject: {
			enabled: false,
			minIntervalMin: 15,
			maxIntervalMin: 60,
			minBurstReplies: 5,
			maxBurstReplies: 20,
			sessionIdleMin: 10,
			minJoinProbability: 0.2,
			maxShareOfVoice: 0.35,
			zeroUptakeLimit: 3,
			emojiLikeEnabled: true,
			reactionGrayMinProb: 0.18
		},
		typingExtendMs: 2200,
		maxTypingDebounceMs: 8000,
		quietHours: {
			enabled: true,
			startHour: 1,
			endHour: 7,
			allowMaster: true
		},
		typingIndicator: true,
		markReadOnReply: true,
		offlineSyncOnConnect: true,
		pokeCooldownMs: 30_000,
		replyQuoteOnOldMsg: true,
		circuitBreakerConsecutiveErrors: 5
	},
	memory: {
		workingMemoryMaxBytes: 1800,
		recallPolicy: 'balanced', // 'strict' | 'balanced' | 'exhaustive'
		sessionDedupeTurns: 6
	},
	worldbook: {
		budgetChars: 900,
		maxEntries: 5
	},
	proactive: {
		enabled: false,
		dailyCap: 3,
		maxUnansweredBackoff: 2
	},
	timeline: { enabled: true, desktopEnabled: true, windowMs: 3_600_000, desktopTtlMs: 3_600_000, idleMs: 90_000 },
	sleepCompute: { enabled: true, idleMinutes: 45, refreshMinutes: 360, maxChars: 180 },
	cerebellum: { enabled: false, baseURL: 'http://127.0.0.1:18083/v1', model: 'local-1b', timeoutMs: 900, minConfidence: 0.82 },
	antislopRadar: { enabled: true, minSamples: 24, minShare: 0.2, minLift: 0.15 },
	relationalIntegrity: { enabled: true, minStanceStrength: 0.6 },
	forgetting: { enabled: true, minAgeDays: 90, idleDays: 60, batchSize: 100 },
	groupSocial: { enabled: true, ttlMinutes: 15, pileOnSpeakers: 3 },
	cognitionLoop: {
		enabled: true,
		prpThreshold: 0.62,
		tagTtlHours: 6,
		maxCaptureBoost: 0.32,
		dmnImportanceBoost: 0.45,
		dmnFlashPolishDailyCap: 0,
		evcEnabled: true,
		evcCreditEta: 0.04,
		telemetryEnabled: true,
		assumptionReopenEnabled: true,
		rawBackreadEnabled: true,
		peripheralProbeEnabled: true,
		peripheralCooldownTurns: 6,
		peripheralMinCompat: 0.58
	},
	life: {
		enabled: true,
		tickIntervalMin: 15,
		shareDraftsEnabled: true,
		bodyCycleEnabled: false,
		conservativeAutoDegrade: true
	},
	sidecars: {
		embedAutoStart: false,
		llamaServerBin: '',
		embedModelPath: '',
		embedGpuLayers: 99,
		patchTargetDir: ''
	},
	qzone: {
		enabled: true,
		dailyPostCap: 3,
		dailyInteractCap: 20
	},
	learning: {
		enabled: true,
		groupPrimary: true,
		syncGroupStyleToPrivate: true,
		learnInPrivate: false,
		extractGroupMemories: true,
		autoShieldBots: true,
		ignoreBotReplies: true,
		autoBlockSoftShieldReplies: false,
		autoShieldThreshold: 75,
		allowHighHumanlikeAi: true,
		humanlikePassThreshold: 75,
		adaptiveHumanlikeRules: true,
		dailyRescanEnabled: true,
		dailyRescanWindowDays: 7,
		afengDetector: {
			enabled: true,
			assistantUins: [],
			assistantNames: [],
			minHumanSamples: 50,
			autoLearnVerifiedHuman: true,
			groupRules: {}
		},
		batchTriggerLines: 15,
		idleFlushSec: 90,
		minIntervalSec: 45,
		maxLinesPerBatch: 50,
		manualBotBlockList: [],
		botWhitelist: [],
		socialFeed: {
			enabled: true,
			autoRefreshHours: 6,
			enableBilibili: true,
			enableDouyinHot: true,
			enableChromeTabRead: false,
			biliCategories: [],
			maxVideosPerRun: 6,
			injectIntoChat: true,
			injectTrendsOnMatch: true
		},
		deepLearning: {
			enabled: true,
			usePro: false,
			effort: 'high',
			dailyEnabled: true,
			weeklyEnabled: true,
			dailyHour: 22,
			weeklyDay: 0,
			preferOffPeak: true,
			minMessagesDaily: 15,
			minMessagesWeekly: 40,
			injectIntoChat: true
		}
	},
	expression: {
		frictionEnabled: true,
		softenPunctuation: false,
		readability: 'standard', // 'standard' | 'clear' | 'voice_friendly'
		probeShieldEnabled: true,
		groupIdentityMode: 'playful_deflect', // 'playful_deflect' | 'honest_in_character' | 'owner_only_rp'
		cadenceMirrorEnabled: true,
		salienceBiasEnabled: true,
		peelLeadReaction: true,
		multimodalPragmatics: true,
		typo: {
			enabled: true,
			ratePer100: 0.8,
			retractProb: 0.3
		}
	},
	mentor: {
		mode: 'gemini_api', // 'gemini_api' | 'claude_api' | 'openai_compat' | 'chrome_cdp'
		geminiApiKey: '',
		geminiModel: 'gemini-2.5-flash',
		geminiBaseUrl: 'https://generativelanguage.googleapis.com',
		claudeApiKey: '',
		claudeModel: 'claude-sonnet-4-5',
		claudeBaseUrl: 'https://api.anthropic.com',
		openaiApiKey: '',
		openaiModel: '',
		openaiBaseUrl: '',
		chromeHost: '127.0.0.1',
		chromePort: 9222,
		defaultTurns: 5,
		chromeMaxTurns: 4,
		chromeDelayMinSec: 15,
		chromeDelayMaxSec: 28,
		guideMode: 'first_n', // 'first_n' | 'always' | 'off'
		guideFirstSessions: 3,
		includePersonaInWebGuide: false,
		customGuidePrompt: '',
		injectIntoChat: true,
		saveCleanExemplars: true
	},
	memewiki: {
		enabled: true,
		autoInject: true,
		trollSwitch: false,
		trollLevel: 30,
		dbPath: ''
	},
	network: {
		proxyMode: 'auto', // 'auto' | 'direct' | 'custom'
		proxyUrl: '',
		bypassQqMediaProxy: true,
		allowFakeIpForQqMedia: true,
		noProxyHosts: ['127.0.0.1', 'localhost', '::1', '.qpic.cn', '.qq.com', '.qq.com.cn', '.gtimg.cn']
	},
	media: {
		comfy: {
			enabled: false,
			baseURL: 'http://127.0.0.1:8188',
			autoStart: false,
			comfyDir: '',
			pythonExe: '',
			rocmBin: '',
			sharedModelsYaml: '',
			unet: ''
		},
		voice: {
			enabled: false,
			ttsBaseURL: 'http://127.0.0.1:9881',
			sttBaseURL: 'http://127.0.0.1:9882',
			ttsApiKey: 'local',
			sttApiKey: 'local',
			ttsEngine: 'auto', // 'auto' | 'openai' | 'cosyvoice3' | 'indextts2'
			ttsModel: 'qwen3-tts-0.6b',
			ttsVoice: 'default',
			sttModel: 'SenseVoiceSmall',
			paralinguisticEnabled: true,
			speak: 'sometimes',
			maxChars: 80,
			ttsPerDay: 60,
			sttPerDay: 200,
			timeoutSec: 120
		},
		stickers: {
			enabled: true,
			autoSend: true,
			autoSendProb: 0.38,
			groupAutoSendProb: 0.24,
			cooldownMinutes: 2,
			maxPerHour: 20,
			collectInbound: true,
			customDir: ''
		}
	},
	presence: {
		enabled: true,
		smtcEnabled: false,
		workflowEnabled: true,
		pollIntervalSec: 45,
		autoRecordMusic: true,
		appAllowlist: ['cloudmusic', 'qqmusic', 'spotify', 'bilibili', 'chrome', 'msedge', 'foobar2000', 'musicbee', 'potplayer', 'vlc'],
		weatherEnabled: false,
		weatherCity: '',
		weatherLat: null,
		weatherLon: null,
		weatherCacheMin: 30,
		solarTermsEnabled: true
	},
	embodiment: {
		vtsEnabled: false,
		vtsUrl: 'ws://127.0.0.1:8001',
		vtsPluginName: 'dsh-fish-core',
		vtsHotkeys: {},
		lipsyncEnabled: true,
		webhookEnabled: false,
		webhookUrl: '',
		webhookFormat: 'open_llm_vtuber',
		allowRemoteWebhook: false
	},
	voiceCall: {
		enabled: true,
		vadThreshold: 0.035,
		bargeInEnabled: true,
		autoSpeakReply: true
	},
	coWatch: {
		enabled: true,
		allowBilibiliFetch: true
	},
	sharedSpace: {
		enabled: true,
		insideJokesEnabled: true,
		coplayEnabled: true
	},
	eventBus: {
		enabled: true,
		heartbeatSec: 25
	},
	ui: {
		mode: 'life', // 'life' | 'lab'
		onboardingCompleted: false
	},
	safePush: {
		enabled: false,
		maxPerDay: 6,
		quietHours: { enabled: true, startHour: 1, endHour: 7 },
		desktop: { enabled: true },
		telegram: { enabled: false, botToken: '', chatId: '' },
		bark: { enabled: false, baseURL: 'https://api.day.app', deviceKey: '' },
		ntfy: { enabled: false, baseURL: '', topic: '', token: '' }
	},
	syncWebdav: {
		enabled: false,
		url: '',
		username: '',
		password: ''
	}
});

function isPlainObject(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 递归深合并，数组整体覆盖，undefined 不覆盖。 */
export function deepMerge(base, over) {
	if (!isPlainObject(base)) return isPlainObject(over) ? deepMerge({}, over) : (over === undefined ? base : over);
	const out = {};
	for (const [k, v] of Object.entries(base)) {
		out[k] = isPlainObject(v) ? deepMerge(v, {}) : (Array.isArray(v) ? [...v] : v);
	}
	if (!isPlainObject(over)) return out;
	for (const [k, v] of Object.entries(over)) {
		if (v === undefined) continue;
		if (isPlainObject(v) && isPlainObject(out[k])) {
			out[k] = deepMerge(out[k], v);
		} else if (Array.isArray(v)) {
			out[k] = [...v];
		} else {
			out[k] = v;
		}
	}
	return out;
}

export function readConfigFile(env = process.env) {
	const file = configFilePath(env);
	if (!existsSync(file)) return { ok: true, value: {}, exists: false };
	try {
		const raw = readFileSync(file, 'utf8');
		const parsed = JSON.parse(raw);
		if (!isPlainObject(parsed)) return { ok: false, error: '配置文件根节点必须是 JSON 对象', value: {} };
		return { ok: true, value: parsed, exists: true };
	} catch (err) {
		return { ok: false, error: String(err instanceof Error ? err.message : err), value: {} };
	}
}

export class ConfigConflictError extends Error {
	constructor(expectedRevision, actualRevision) {
		super(`配置版本冲突: expected=${expectedRevision}, actual=${actualRevision}`);
		this.name = 'ConfigConflictError';
		this.code = 'CONFIG_REVISION_CONFLICT';
		this.expectedRevision = expectedRevision;
		this.actualRevision = actualRevision;
	}
}

export function saveConfigFile(patch, env = process.env, { expectedRevision = null } = {}) {
	const file = configFilePath(env);
	const current = readConfigFile(env);
	if (!current.ok) {
		throw new Error(`现有配置文件损坏 (${current.error})，拒绝覆盖以保护原数据`);
	}
	const actualRev = Number(current.value?._revision) || 0;
	if (expectedRevision !== null && expectedRevision !== undefined && Number(expectedRevision) !== actualRev) {
		throw new ConfigConflictError(Number(expectedRevision), actualRev);
	}
	const cleanPatch = isPlainObject(patch) ? { ...patch } : {};
	delete cleanPatch._revision;
	const merged = deepMerge(current.value, cleanPatch);
	merged._revision = actualRev + 1;
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
	writeFileSync(tmp, JSON.stringify(merged, null, 2), { encoding: 'utf8', mode: 0o600 });
	renameSync(tmp, file);
	try { chmodSync(file, 0o600); } catch { /* Windows NTFS may ignore POSIX mode */ }
	return merged;
}

export function isHibernating(cfg = null, now = Date.now()) {
	const h = cfg?.hibernation;
	if (!h || h.enabled !== true) return false;
	const until = Number(h.until) || 0;
	return until <= 0 || until > now;
}

export function resolveRuntimeProfileFlags(cfg = null, { explicitConfig = null } = {}) {
	const raw = String(cfg?.runtime?.profile ?? 'core').trim().toLowerCase();
	const profile = ['core', 'living', 'lab'].includes(raw) ? raw : 'core';
	const exp = explicitConfig && typeof explicitConfig === 'object' ? explicitConfig : null;
	const expLife = exp?.life?.enabled === true;
	const expPresence = exp?.presence?.smtcEnabled === true || exp?.presence?.workflowEnabled === true;
	const expDeep = exp?.learning?.deepLearning?.enabled === true;
	const expSocial = exp?.learning?.socialFeed?.enabled === true;
	const expChrome = exp?.learning?.socialFeed?.enableChromeTabRead === true;
	if (profile === 'lab') {
		return {
			profile,
			lifeClock: cfg?.life?.enabled !== false,
			ambientPresence: cfg?.presence?.enabled !== false,
			diaryAutoCatchup: true,
			deepLearningAuto: cfg?.learning?.deepLearning?.enabled !== false,
			socialFeedAuto: cfg?.learning?.socialFeed?.enabled !== false,
			chromeTabRead: cfg?.learning?.socialFeed?.enableChromeTabRead === true
		};
	}
	if (profile === 'living') {
		return {
			profile,
			lifeClock: cfg?.life?.enabled !== false,
			ambientPresence: cfg?.presence?.enabled !== false,
			diaryAutoCatchup: true,
			deepLearningAuto: cfg?.learning?.deepLearning?.enabled !== false,
			socialFeedAuto: expSocial && cfg?.learning?.socialFeed?.enabled !== false,
			chromeTabRead: expChrome && cfg?.learning?.socialFeed?.enableChromeTabRead === true
		};
	}
	return {
		profile: 'core',
		lifeClock: expLife && cfg?.life?.enabled !== false,
		ambientPresence: expPresence && cfg?.presence?.enabled !== false,
		diaryAutoCatchup: false,
		deepLearningAuto: expDeep && cfg?.learning?.deepLearning?.enabled !== false,
		socialFeedAuto: expSocial && cfg?.learning?.socialFeed?.enabled !== false,
		chromeTabRead: expChrome && cfg?.learning?.socialFeed?.enableChromeTabRead === true
	};
}

/** 可选 Schemastery Schema，拿不到时 index.js 可安全省略 Config 导出。 */
export function buildSchemasteryConfig(z) {
	if (!z || typeof z.object !== 'function') return undefined;
	try {
		return z.object({
			timeline: z.object({
				enabled: z.boolean().default(true), desktopEnabled: z.boolean().default(true),
				windowMs: z.number().default(3_600_000), desktopTtlMs: z.number().default(3_600_000), idleMs: z.number().default(90_000)
			}).default({}),
			sleepCompute: z.object({
				enabled: z.boolean().default(true), idleMinutes: z.number().default(45), refreshMinutes: z.number().default(360), maxChars: z.number().default(180)
			}).default({}),
			cerebellum: z.object({
				enabled: z.boolean().default(false), baseURL: z.string().default('http://127.0.0.1:18083/v1'),
				model: z.string().default('local-1b'), timeoutMs: z.number().default(900), minConfidence: z.number().default(0.82)
			}).default({}),
			antislopRadar: z.object({
				enabled: z.boolean().default(true), minSamples: z.number().default(24), minShare: z.number().default(0.2), minLift: z.number().default(0.15)
			}).default({}),
			relationalIntegrity: z.object({
				enabled: z.boolean().default(true), minStanceStrength: z.number().default(0.6)
			}).default({}),
			forgetting: z.object({
				enabled: z.boolean().default(true), minAgeDays: z.number().default(90), idleDays: z.number().default(60), batchSize: z.number().default(100)
			}).default({}),
			groupSocial: z.object({
				enabled: z.boolean().default(true), ttlMinutes: z.number().default(15), pileOnSpeakers: z.number().default(3)
			}).default({}),
			cognitionLoop: z.object({
				enabled: z.boolean().default(true),
				prpThreshold: z.number().default(0.62),
				tagTtlHours: z.number().default(6),
				maxCaptureBoost: z.number().default(0.32),
				dmnImportanceBoost: z.number().default(0.45),
				dmnFlashPolishDailyCap: z.number().default(0),
				evcEnabled: z.boolean().default(true),
				evcCreditEta: z.number().default(0.04),
				telemetryEnabled: z.boolean().default(true),
				assumptionReopenEnabled: z.boolean().default(true),
				rawBackreadEnabled: z.boolean().default(true),
				peripheralProbeEnabled: z.boolean().default(true),
				peripheralCooldownTurns: z.number().default(6),
				peripheralMinCompat: z.number().default(0.58)
			}).default({}),
			models: z.object({
				strategy: z.union(['s5_hybrid', 'flash_only']).default('s5_hybrid').description('默认 S5 混合路由（全栈 Flash-1214 思考分层，可选切 V4 Pro）'),
				privateModel: z.string().default('deepseek-flash'),
				flashModel: z.string().default('deepseek-flash'),
				useProInGroup: z.boolean().default(false).description('群聊也使用高情商主模型（更高拟人度，费用略增）'),
				reasoningEffort: z.union(['max', 'high', 'medium', 'low', 'off']).default('high').description('对话默认思考深度（推荐 high 或 max，避免把草稿发进 QQ）'),
				groupReasoningEffort: z.union(['', 'max', 'high', 'medium', 'low', 'off']).default('').description('群聊独立思考深度（留空继承主设置）'),
				groupFastBanter: z.boolean().default(true).description('群聊轻量闲聊自动走 flash low 桶')
			}).default({}),
			workspace: z.object({
				enabled: z.boolean().default(true),
				dir: z.string().default(''),
				title: z.string().default(''),
				autoAttachDesktopSessions: z.boolean().default(true)
			}).default({}),
			embedding: z.object({
				enabled: z.boolean().default(true),
				baseURL: z.string().default('http://127.0.0.1:18082/v1'),
				model: z.string().default('Qwen3-Embedding-0.6B-Q8_0.gguf'),
				preset: z.union(['qwen3', 'bge-m3', 'raw']).default('qwen3'),
				rebuildRatePerMin: z.number().default(32)
			}).default({}),
			qq: z.object({
				enabled: z.boolean().default(false),
				wsUrl: z.string().default('ws://127.0.0.1:3001'),
				masterQqUin: z.string().default(''),
				allFriends: z.boolean().default(false),
				groupEmojiLike: z.boolean().default(true)
			}).default({}),
			life: z.object({
				// Apply the default in DEFAULT_CONFIG, after detecting explicit opt-ins.
				enabled: z.boolean(),
				tickIntervalMin: z.number().default(15),
				shareDraftsEnabled: z.boolean().default(true),
				bodyCycleEnabled: z.boolean().default(false),
				conservativeAutoDegrade: z.boolean().default(true)
			}).default({}),
			presence: z.object({
				enabled: z.boolean().default(true),
				smtcEnabled: z.boolean().default(false),
				workflowEnabled: z.boolean(),
				pollIntervalSec: z.number().default(45),
				autoRecordMusic: z.boolean().default(true),
				weatherEnabled: z.boolean().default(false),
				weatherCity: z.string().default(''),
				solarTermsEnabled: z.boolean().default(true)
			}).default({}),
			embodiment: z.object({
				vtsEnabled: z.boolean().default(false),
				vtsUrl: z.string().default('ws://127.0.0.1:8001'),
				lipsyncEnabled: z.boolean().default(true),
				webhookEnabled: z.boolean().default(false),
				webhookUrl: z.string().default(''),
				webhookFormat: z.union(['open_llm_vtuber', 'airi']).default('open_llm_vtuber')
			}).default({}),
			voiceCall: z.object({
				enabled: z.boolean().default(true),
				vadThreshold: z.number().default(0.035),
				bargeInEnabled: z.boolean().default(true),
				autoSpeakReply: z.boolean().default(true)
			}).default({}),
			coWatch: z.object({
				enabled: z.boolean().default(true),
				allowBilibiliFetch: z.boolean().default(true)
			}).default({}),
			sharedSpace: z.object({
				enabled: z.boolean().default(true),
				insideJokesEnabled: z.boolean().default(true),
				coplayEnabled: z.boolean().default(true)
			}).default({})
		});
	} catch {
		return undefined;
	}
}
