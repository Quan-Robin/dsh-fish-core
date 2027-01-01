/**
 * index.js —— dsh-fish-core 主插件入口 (兼容 DSH 0.3.0-rc.3 与 DSH Next 0.2.2-rc.5+)。
 */
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { desktopAdmission, retireDesktopSnapshots } from './host/desktop-admission.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { loadHostDeps } from './host/hostdeps.mjs';
import { mountApiGate } from './host/gate.js';
import { buildSchemasteryConfig, DEFAULT_CONFIG, deepMerge, readConfigFile, resolveDataDir, saveConfigFile } from './host/config.js';
import { backgroundPolicy } from './runtime/background-policy.js';
import {
	COMPANION_PRESET_ID,
	COMPANION_PRESET_NAME,
	COMPANION_PRESET_PLUGINS,
	MASTER_COMPANION_PRESET_ID,
	MASTER_COMPANION_PRESET_NAME,
	MASTER_COMPANION_PRESET_PLUGINS,
	formatCompanionSessionTitle,
	isAutoManagedCompanionTitle,
	isCompanionPresetId,
	isFishManagedQqSessionId,
	isInternalHostSessionId,
	isPtcPresetId,
	isSameDirectory,
	isSessionInDedicatedWorkspace,
	mountCompanionAgent,
	nextSessionTurnKey,
	resolveSessionSpeaker,
	selectSafePresetId,
	SessionRegistry
} from './host/adapter.js';
import { buildHandoff, COMPACTION_POST_ANCHOR_HINT, rewriteCompactionStreamOptions } from './host/compactor.js';
import { databasePath, ensureMasterPerson, getKv, openDatabase, setKv } from './memory/db.js';
import { groupRevision } from './memory/group-turns.js';
import { isLiveEvent, addMemory, addOpenLoop, applyCorrection, forgetMemory, isTentativePlan, recordEvent } from './memory/store.js';
import { followupBoundary, mentionsLoop } from './memory/open-loops.js';
import { declinesMemory } from './memory/write-gate.js';
import { checkRawLogIntegrity } from './memory/raw-log.js';
import { listActiveInsights } from './memory/insights.js';
import { EpisodeRollupStore } from './memory/rollups.js';
import { readNote, searchNoteCovers } from './memory/notes.js';
import { findRelatedByEntity } from './memory/entities.js';
import { getMemoryNeighbors } from './memory/graph.js';
import { WorkingMemoryStore } from './memory/runtime.js';
import { WorldbookStore } from './memory/worldbook.js';
import { searchArchives } from './memory/vault.js';
import { formatTrollGuidance, MEME_USAGE_RULE, MemeWikiStore } from './memory/memewiki.js';
import { ComfyImageClient } from './media/comfy-image.js';
import { VoiceManager, stripForSpeech } from './media/voice.js';
import { StickerPackStore } from './media/stickers.js';
import { EmbeddingClient, VectorWorker } from './retrieval/embedder.js';
import { KurolaceReranker } from './retrieval/kurolace-reranker.js';
import { hybridRecall } from './retrieval/recall.js';
import { PersonaIdentityStore } from './persona/identity.js';
import { applyWeeklyGrowth, detectAndCrystallizeRituals, ensureSelfEntity } from './persona/inner-life.js';
import { chunkEventLedgerToBlocks } from './memory/chunker.js';
import { MetricsAggregator } from './eval/metrics.js';
import { AffectEngine } from './affect/engine.js';
import { BiomimeticLifeEngine } from './life/engine.js';
import { buildStaticPersona, DialogueProjection, projectReply } from './scene/compiler.js';
import {
	DEFAULT_WHALE_GIRL_PERSONA,
	PERSONA_CREATOR_AGENT_PRESET_PROMPT,
	PERSONA_CREATOR_PRESET_ID,
	PERSONA_CREATOR_PRESET_NAME,
	PERSONA_CREATOR_SYSTEM_PROMPT,
	PERSONA_TEMPLATES,
	getPersonaTemplate
} from './persona/presets.js';
import { splitIntoBubbles } from './expression/splitter.js';
import { scoreSlop } from './expression/slop-gate.js';
import { replyScope } from './expression/repetition.js';
import { dateKeyOf, ModelRouter, UsageTracker } from './models/router.js';
import { createHostLlmCaller, estimateTokens } from './models/llm-caller.js';
import { ChatDigester, createStage1Planner, DialoguePipeline, SleepTimeConsolidator } from './dialogue/pipeline.js';
import { MentorSparringEngine } from './dialogue/mentor-sparring.js';
import { DeepLearner } from './dialogue/deep-learner.js';
import { SocialFeedLearner } from './dialogue/social-feed.js';
import { VideoOutings } from './dialogue/video-outings.js';
import { QqBridgeChannel } from './channels/qq-bridge.js';
import { formatForwardNodes, parseCqString, segmentsToText } from './channels/onebot.js';
import { downloadInboundMedia } from './channels/media-fetch.js';
import { AntiBanGuard, syncGroupBlocklistFile } from './channels/anti-ban.js';
import { FishShield } from './channels/fish-shield.js';
import { GroupInterjectController } from './channels/interject-controller.js';
import { QqCapabilityClient, QzoneGuard } from './channels/qq-capabilities.js';
import { DiaryWriter, GroupLearner } from './dialogue/life-loop.js';
import { Outbox } from './channels/outbox.js';
import { QqGateway } from './channels/qq-gateway.js';
import { ProactiveScheduler } from './proactive/scheduler.js';
import { SidecarSupervisor } from './runtime/supervisor.js';
import { SoulEventBus } from './runtime/event-bus.js';
import { AmbientPresenceEngine } from './presence/ambient.js';
import { EnvironmentSenseEngine } from './presence/environment.js';
import { CoWatchEngine } from './presence/co-watch.js';
import { VoiceCallController } from './media/voice-call.js';
import { VTubeStudioBridge } from './embodiment/vts-bridge.js';
import { EmbodimentWebhookDispatcher } from './embodiment/protocol-adapters.js';
import { SharedSpaceStore } from './social/shared-space.js';
import { CoplayRitualEngine } from './social/coplay-rituals.js';
import { SafePushAdapter } from './channels/safe-push.js';
import { createRoutesHandler } from './routes.js';

const hostDeps = await loadHostDeps();
const z = hostDeps.z;
const defineTool = hostDeps.defineTool;

export const name = 'dsh-fish-core';
export const inject = ['webServer', 'tools', 'systemPrompt', 'llm', 'agents', 'workspaceRegistry'];
export const Config = z ? buildSchemasteryConfig(z) : undefined;

const COMPANION_TOOL_NAMES = [
	'fish_remember', 'fish_recall', 'fish_forget', 'fish_open_loop',
	'fish_working_memory', 'fish_note_search', 'fish_related',
	'fish_schedule_alarm', 'fish_worldbook_add', 'fish_vault_search',
	'fish_shield_bot', 'fish_persona_studio', 'fish_qq_action', 'fish_qzone',
	'fish_read_forward', 'fish_social_surf', 'fish_life_state', 'fish_shared_space',
	'search_meme_wiki', 'comfy_generate_image', 'fish_speak_voice', 'fish_send_sticker'
];

const PLUGIN_ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

const MASTER_ONLY_WRITE_TOOLS = [
	'fish_remember', 'fish_forget', 'fish_open_loop', 'fish_working_memory',
	'fish_worldbook_add', 'fish_schedule_alarm', 'fish_shield_bot',
	'fish_persona_studio', 'fish_qq_action', 'fish_qzone', 'comfy_generate_image', 'fish_shared_space'
];

const STARTUP_STEPS = [
	'打开单库 SQLite 与初始化模式',
	'挂载本地 Vulkan 向量客户端与世代锁',
	'挂载梗维基词库、本地生图与语音显存协同',
	'初始化情绪动力学与 S5 模型路由器',
	'启动 QQ 防封守卫与原生多协议 QQ 网关',
	'注册伴侣专属工具与 DSH 会话缓存钩子'
];

const TEXT_TOOL_OUTPUT = {
	schema: { type: 'string' },
	render: (_args, value) => [{ type: 'text', text: String(value ?? '') }]
};

function formatToolResult(val) {
	return typeof val === 'string' ? val : JSON.stringify(val, null, 2);
}

function extractTextFromSessionContent(content) {
	const isThoughtKind = (k) => k === 'reasoning' || k === 'thinking' || k === 'thought';
	if (typeof content === 'string') return content.trim();
	if (!Array.isArray(content)) {
		if (isThoughtKind(content?.type) || isThoughtKind(content?.kind)) return '';
		return String(content?.text ?? '').trim();
	}
	return content
		.map((part) => {
			if (typeof part === 'string') return part;
			if (!part || typeof part !== 'object') return '';
			if (isThoughtKind(part.type) || isThoughtKind(part.kind)) return '';
			if (part.type === 'text' || (!part.type && typeof part.text === 'string')) {
				return String(part.text ?? '');
			}
			return '';
		})
		.filter((s) => s !== '')
		.join('\n')
		.trim();
}

// 复用 QQ 每轮最多三张图片的预算，混合消息至少给普通图片和视频各留一席。
function videoImageParts(video, stillCount) {
	const frames = video?.frames || [];
	if (!frames.length) return [];
	const selected = stillCount >= 2 ? [frames[Math.floor(frames.length / 2)]]
		: stillCount && frames.length > 2 ? [frames[0], frames.at(-1)] : frames.slice(0, 3);
	return selected.map((buf, i) => ({ type: 'image', data: buf.toString('base64'), mediaType: 'image/jpeg', name: `video-frame-${i + 1}.jpg` }));
}

function videoPrompt(text, video, n) {
	if (!video) return text;
	const clip = video.quoted ? '引用的视频' : '本轮主说话人最后一段视频';
	const detail = n ? `末尾 ${n} 张是按时间顺序抽取的画面，没有声音，不代表完整播放。`
		: '没有收到可见画面或声音，不要猜内容或把其他图片当成视频，可以请对方补截图。';
	return `${text}\n[${clip}：${detail}]`;
}

/** 只在交给宿主时标识真实可见的帧数，接收失败不得把成功抽帧当成模型已看到。 */
export async function prepareQqPromptContent({ text, images = [], video, canUseMedia, channel, networkCfg, attachments, log = () => {} }) {
	const asText = n => ({ type: 'text', text: videoPrompt(text, video, n) });
	const stills = [];
	const maxStills = video?.frames.length ? 2 : 3;
	for (const [idx, img] of images.slice(-maxStills).entries()) {
		if (canUseMedia && !canUseMedia()) return [asText(0)];
		try {
			const dl = await downloadInboundMedia(img, { channel, kind: 'image', networkCfg, timeoutMs: 12_000 });
			if (dl.ok && dl.bytes) {
				const ext = String(dl.mediaType || 'image/jpeg').split('/')[1] || 'jpg';
				stills.push({ type: 'image', data: dl.bytes.toString('base64'), mediaType: dl.mediaType, name: `qq-${img?.messageId || 'img'}-${idx + 1}.${ext}` });
			} else log('warn', `[fish-core] QQ 入站图片/表情下载失败 (${dl.reason || 'unknown'})`);
		} catch { log('warn', '[fish-core] QQ 入站图片/表情处理异常'); }
	}
	if (canUseMedia && !canUseMedia()) return [asText(0)];
	const frames = videoImageParts(video, stills.length);
	const raw = [asText(frames.length), ...stills, ...frames];
	if (raw.length === 1 || typeof attachments?.admitPromptContent !== 'function') return raw;
	try {
		const admitted = await attachments.admitPromptContent(raw);
		if (!frames.length || (admitted?.length === raw.length && admitted.slice(-frames.length).every(p => p.type === 'image'))) return admitted;
	} catch { /* 异常可能带有原始附件内容，不透出。 */ }
	log('warn', '[fish-core] 宿主未接收完整 QQ 附件，本轮仅保留文本');
	return [asText(0)];
}

/** 构造严格符合 DSH Next 0.2.2-rc.5 契约的 user followup 消息（必带 id 与 source.kind，防止 dsh-mnemon 与渲染器崩溃）。 */
export function buildQqFollowupMessage({
	contentParts = [],
	channelId = '',
	isGroup = false,
	groupId = '',
	person = null,
	createUserMessage = hostDeps.createUserMessage
} = {}) {
	const id = randomUUID();
	const parts = Array.isArray(contentParts) && contentParts.length > 0
		? contentParts
		: [{ type: 'text', text: '' }];
	const source = {
		kind: 'fish-core/qq',
		channelId: String(channelId || ''),
		chatType: isGroup ? 'group' : 'private',
		...(isGroup && groupId ? { groupId: String(groupId) } : {}),
		...(person?.qq_uin ? { userId: String(person.qq_uin) } : {}),
		...(person?.display_name ? { speaker: String(person.display_name) } : {})
	};
	let built = null;
	if (typeof createUserMessage === 'function') {
		try {
			built = createUserMessage({ id, content: parts, source });
		} catch { built = null; }
	}
	const msg = built && typeof built === 'object'
		? { ...built }
		: { id, role: 'user', content: parts, source };
	if (!msg.id) msg.id = id;
	msg.role = 'user';
	if (!Array.isArray(msg.content)) msg.content = parts;
	if (!msg.source || typeof msg.source !== 'object') {
		msg.source = source;
	} else if (typeof msg.source.kind !== 'string' || !msg.source.kind) {
		msg.source = { ...source, ...msg.source, kind: source.kind };
	}
	return msg;
}

/** 兼容 DSH 真实双参 (sessionObject/sessionId, event) 与测试单参 ({ sessionId, event }) 的 session/event 载荷解包。 */
export function parseSessionEventArgs(arg1, arg2) {
	if (arg2 && typeof arg2 === 'object') {
		const sessionId = typeof arg1 === 'string'
			? arg1
			: String(arg1?.id ?? arg1?.sessionId ?? '');
		return {
			sessionId,
			event: arg2,
			data: arg2.data ?? arg2.payload ?? {}
		};
	}
	const ev = arg1 && typeof arg1 === 'object' ? arg1 : {};
	const inner = ev.event && typeof ev.event === 'object' ? ev.event : ev;
	return {
		sessionId: String(ev.sessionId ?? ev.id ?? ''),
		event: inner,
		data: inner?.data ?? inner?.payload ?? {}
	};
}

function readLatestUserMessage(session) {
	try {
		if (!session) return '';
		const events = typeof session.snapshotEvents === 'function'
			? (session.snapshotEvents() || [])
			: (Array.isArray(session.events) ? session.events : []);
		for (let i = events.length - 1; i >= 0; i--) {
			const e = events[i];
			const kind = e && (e.type || e.kind);
			if (kind !== 'user/message') continue;
			const payload = e.payload !== undefined ? e.payload : e.data;
			const src = payload?.source?.kind ? String(payload.source.kind) : '';
			if (src && src !== 'user') continue;
			const txt = extractTextFromSessionContent(payload?.parts ?? payload?.content ?? payload?.message ?? payload);
			if (txt) return txt;
		}
	} catch { /* ignore */ }
	return '';
}

export async function apply(ctx, hostConfig = {}) {
	const log = (level, msg) => ctx?.logger?.[level]?.(msg);
	const gate = mountApiGate(ctx, log, hostDeps.notes);
	gate.setTotal(STARTUP_STEPS.length);

	try {
		await startup(ctx, hostConfig, { gate, log });
	} catch (err) {
		gate.fail(err);
		log('error', `[fish-core] 启动在「${gate.state.step}」失败: ${err?.stack ?? err}`);
	}
}

async function startup(ctx, hostConfig, { gate, log }) {
	const fileCfg = readConfigFile();
	if (!fileCfg.ok) {
		log('warn', `[fish-core] 配置文件读取异常 (${fileCfg.error})，暂按默认配置运行`);
	}
	let explicitConfig = deepMerge(hostConfig, fileCfg.ok ? fileCfg.value : {});
	let currentConfig = deepMerge(deepMerge(DEFAULT_CONFIG, hostConfig), fileCfg.ok ? fileCfg.value : {});
	const getConfig = () => currentConfig;
	let videoOutings;
	let usage;
	const { profile: runtimeProfile, allows: canRunBackground } = backgroundPolicy({
		getConfig, getExplicit: () => explicitConfig, getBudget: budget => usage?.checkBudget(budget)
	});
	const saveConfig = (patch) => {
		const saved = saveConfigFile(patch);
		const previousProfile = runtimeProfile();
		explicitConfig = deepMerge(hostConfig, saved);
		const previousLife = currentConfig.life;
		currentConfig = deepMerge(deepMerge(DEFAULT_CONFIG, hostConfig), saved);
		videoOutings?.syncPermissions();
		if (previousProfile.lifeClock !== runtimeProfile().lifeClock ||
			previousLife?.enabled !== currentConfig.life?.enabled ||
			previousLife?.tickIntervalMin !== currentConfig.life?.tickIntervalMin) syncLifeClock();
		if (previousProfile.ambientPresence !== runtimeProfile().ambientPresence || patch?.presence) syncPresence();
		return currentConfig;
	};

	// Step 1: SQLite
	gate.step(STARTUP_STEPS[0]);
	const db = openDatabase();
	ensureMasterPerson(db, Date.now(), {
		masterName: currentConfig.persona?.masterName,
		masterQqUin: currentConfig.qq?.masterQqUin,
		relationStartMode: currentConfig.persona?.relationStartMode || 'familiar'
	});
	ensureSelfEntity(db, currentConfig.persona, Date.now());
	const metricsAggregator = new MetricsAggregator(db);
	const sessions = new SessionRegistry(db);
	if (!getKv(db, 'sessions.followup_source_migrated_v2', false)) {
		const retired = sessions.retireQqSessions();
		setKv(db, 'sessions.followup_source_migrated_v2', true, Date.now());
		if (retired > 0) {
			log('info', `[fish-core] 已轮换 ${retired} 条旧版 QQ 会话映射（记忆与人物档案完好保留）`);
		}
	}
	if (!getKv(db, 'sessions.group_thinking_fix_v3', false)) {
		const retiredGrp = sessions.retireGroupSessions();
		setKv(db, 'sessions.group_thinking_fix_v3', true, Date.now());
		if (retiredGrp > 0) {
			log('info', `[fish-core] 已轮换 ${retiredGrp} 条旧群会话以恢复原生 256K 思考预算（记忆与群学习完好保留）`);
		}
	}
	const purgedDesktop = sessions.purgeInvalidDesktopSessions();
	if (purgedDesktop > 0) {
		log('info', `[fish-core] 已清理 ${purgedDesktop} 条误挂载的内部/已退役 QQ 历史会话映射`);
	}
	if (!getKv(db, 'sessions.companion_preset_migrated_v4', false)) {
		const retiredLegacy = sessions.retireLegacyPresetSessions();
		setKv(db, 'sessions.companion_preset_migrated_v4', true, Date.now());
		if (retiredLegacy > 0) {
			log('info', `[fish-core] 已轮换 ${retiredLegacy} 条非陪伴预设旧 QQ 会话以切入专属陪伴模式`);
		}
	}

	// Step 2: Embedding & VectorWorker (localhost:18082 Vulkan adapter)
	gate.step(STARTUP_STEPS[1]);
	const embedder = new EmbeddingClient(() => getConfig().embedding);
	const worker = new VectorWorker({ db, embedder, log });

	// Step 3: MemeWiki + Local ComfyUI 8188 + Local Voice 9881/9882
	gate.step(STARTUP_STEPS[2]);
	const dataDir = resolveDataDir();
	const resolveWorkspaceSpec = () => {
		const wsCfg = getConfig().workspace ?? {};
		const dir = String(wsCfg.dir || '').trim() || join(dataDir, 'workspace');
		const personaName = String(getConfig().persona?.name || '小鱼').trim() || '小鱼';
		const title = String(wsCfg.title || '').trim() || `${personaName}陪伴空间`;
		return {
			enabled: wsCfg.enabled !== false,
			dir,
			title,
			autoAttachDesktopSessions: wsCfg.autoAttachDesktopSessions !== false
		};
	};
	const workspaceDir = resolveWorkspaceSpec().dir;
	const generatedDir = join(workspaceDir, '_generated');
	try { mkdirSync(generatedDir, { recursive: true }); } catch { /* ignore */ }
	const groupNameCache = new Map();
	try {
		const savedNames = getKv(db, 'qq.group_names', {});
		if (savedNames && typeof savedNames === 'object') {
			for (const [k, v] of Object.entries(savedNames)) {
				if (k && typeof v === 'string' && v.trim()) groupNameCache.set(String(k), v.trim());
			}
		}
	} catch { /* ignore */ }
	const rememberGroupName = (groupId, groupName) => {
		const gid = String(groupId ?? '').trim();
		const gname = String(groupName ?? '').replace(/\s+/g, ' ').trim();
		if (!gid || !gname || gname === gid || groupNameCache.get(gid) === gname) return;
		groupNameCache.set(gid, gname);
		try { setKv(db, 'qq.group_names', Object.fromEntries(groupNameCache), Date.now()); } catch { /* ignore */ }
	};
	const compactionPostAnchorTurns = new Map();
	const groupNameFetchBackoff = new Map();
	const rewrittenCompactionCalls = new WeakSet();
	const armCompactionAnchor = (sessionId = '', channelId = '', turns = 2) => {
		const keys = [...new Set([String(sessionId || ''), String(channelId || '')].filter(Boolean))];
		if (keys.length === 0) return;
		for (const k of keys) {
			const existing = compactionPostAnchorTurns.get(k);
			if (existing && Array.isArray(existing.keys)) {
				for (const oldKey of existing.keys) compactionPostAnchorTurns.delete(oldKey);
			}
		}
		const state = { left: Math.max(0, Number(turns) || 0), keys };
		if (state.left <= 0) return;
		for (const k of keys) compactionPostAnchorTurns.set(k, state);
	};
	const takeCompactionAnchorHint = (sessionId = '', channelId = '', onAccept) => {
		for (const key of [String(sessionId || ''), String(channelId || '')]) {
			if (!key) continue;
			const state = compactionPostAnchorTurns.get(key);
			if (state && state.left > 0) {
				onAccept(() => {
					if (compactionPostAnchorTurns.get(key) !== state) return;
					state.left -= 1;
					if (state.left <= 0) {
						for (const k of state.keys || [key]) compactionPostAnchorTurns.delete(k);
					}
				});
				return COMPACTION_POST_ANCHOR_HINT;
			}
		}
		return '';
	};
	let dedicatedWorkspaceId = '';
	const getWorkspaceRegistry = () => ctx.get?.('workspaceRegistry') ?? ctx.get?.('workspaces') ?? ctx.workspaceRegistry;
	const ensureDedicatedWorkspace = async () => {
		const wsReg = getWorkspaceRegistry();
		if (!wsReg || (typeof wsReg.create !== 'function' && typeof wsReg.resolveByPath !== 'function')) return null;
		const spec = resolveWorkspaceSpec();
		if (!spec.enabled) return null;
		try { mkdirSync(spec.dir, { recursive: true }); } catch { /* ignore */ }
		try {
			let ws = typeof wsReg.resolveByPath === 'function'
				? await wsReg.resolveByPath(spec.dir).catch(() => null)
				: null;
			if (!ws && typeof wsReg.create === 'function') {
				ws = await wsReg.create(spec.dir, spec.title);
			}
			if (ws?.id) dedicatedWorkspaceId = String(ws.id);
			if (ws && typeof ws.setTitle === 'function' && (!ws.title || String(ws.title).trim().toLowerCase() === 'workspace')) {
				await ws.setTitle(spec.title);
			}
			return ws;
		} catch (err) {
			log('warn', `[fish-core] 专用工作区初始化跳过: ${err?.message ?? err}`);
			return null;
		}
	};
	const attachSessionToDedicatedWorkspace = async (ws, sid) => {
		if (!ws || !sid || typeof ws.attachSession !== 'function') return false;
		const wsReg = getWorkspaceRegistry();
		if (typeof wsReg?.resolveBySession === 'function') {
			try {
				const ownerWs = wsReg.resolveBySession(sid);
				if (ownerWs && String(ownerWs.id ?? '') !== String(ws.id ?? '')) {
					return false;
				}
			} catch { /* ignore */ }
		}
		try {
			await ws.attachSession(sid);
			return true;
		} catch {
			return false;
		}
	};
	const applyCompanionSessionTitle = (agent, title, { onlyIfUntitled = false, placeholderIds = [] } = {}) => {
		const cleanTitle = String(title ?? '').trim();
		if (!cleanTitle) return false;
		const titles = ctx.get?.('sessionTitle') ?? ctx.sessionTitle;
		const liveSession = agent?.session ?? (agent?.id ? ctx.get?.('sessions')?.get?.(agent.id) : null);
		if (!titles || typeof titles.rename !== 'function' || !liveSession) return false;
		try {
			const cur = typeof titles.get === 'function' ? titles.get(liveSession) : null;
			if (cur?.title) {
				if (cur.title === cleanTitle) return true;
				if (onlyIfUntitled) return false;
				const placeholderSet = new Set(placeholderIds.map((x) => String(x ?? '').trim()).filter(Boolean));
				const isPlaceholder = placeholderSet.has(cur.title) || isAutoManagedCompanionTitle(cur.title, {
					groupId: placeholderIds[0] || '',
					uin: placeholderIds[0] || ''
				});
				const nextIsAlsoPlaceholder = placeholderSet.has(cleanTitle);
				if (!isPlaceholder || nextIsAlsoPlaceholder) return false;
			}
			titles.rename(liveSession, cleanTitle);
			return true;
		} catch (err) {
			log('warn', `[fish-core] 会话重命名跳过 (${cleanTitle}): ${err?.message ?? err}`);
			return false;
		}
	};
	void ensureDedicatedWorkspace().catch(() => {});

	const memeWiki = new MemeWikiStore({ dbPath: currentConfig.memewiki?.dbPath || '', log });
	const stickerStore = new StickerPackStore({
		bundledDir: join(PLUGIN_ROOT_DIR, 'assets', 'stickers'),
		userDir: currentConfig.media?.stickers?.customDir || join(dataDir, 'stickers'),
		log
	});
	try { stickerStore.syncCatalogToDb(db); } catch { /* ignore */ }

	// Step 4: Affect, S5 Router, DialoguePipeline
	gate.step(STARTUP_STEPS[3]);
	const affect = new AffectEngine(db);
	const router = new ModelRouter(getConfig, { log });
	usage = new UsageTracker(db, { getConfig });
	const hasHostLlm = typeof (ctx?.get?.('llm') ?? ctx?.llm)?.stream === 'function';
	const llmComplete = hasHostLlm ? createHostLlmCaller({ ctx, router, usage, db, log }) : null;
	const kurolaceReranker = new KurolaceReranker({ getConfig: () => getConfig().reranker, dataDir, log });
	const identityStore = new PersonaIdentityStore(db);
	identityStore.seedIfEmpty(currentConfig.persona?.seedIdentity ?? DEFAULT_WHALE_GIRL_PERSONA.seedIdentity);
	const episodeRollups = new EpisodeRollupStore(db);
	const stage1Planner = createStage1Planner({ completeFn: llmComplete, router, usage, log });
	const lifeEngine = new BiomimeticLifeEngine({ db, affectEngine: affect, getConfig, log });
	const soulBus = new SoulEventBus({ heartbeatMs: (currentConfig.eventBus?.heartbeatSec || 25) * 1000 });
	const sharedSpace = new SharedSpaceStore(db);
	const coplayRituals = new CoplayRitualEngine({ db, sharedSpace });
	var ambientPresence = new AmbientPresenceEngine({ db, getConfig, sharedSpace, eventBus: soulBus, log });
	const environmentSense = new EnvironmentSenseEngine({ db, getConfig, eventBus: soulBus, log });
	const coWatch = new CoWatchEngine({ db, sharedSpace, eventBus: soulBus, getConfig, log });
	const vtsBridge = new VTubeStudioBridge({ db, getConfig, eventBus: soulBus, log });
	const webhookDispatcher = new EmbodimentWebhookDispatcher({ getConfig, eventBus: soulBus, log });
	const comfyImage = new ComfyImageClient({ getConfig, outputDir: generatedDir, log });
	const voiceManager = new VoiceManager({ db, getConfig, eventBus: soulBus, log });
	function syncLifeClock() {
		const life = getConfig().life;
		if (process.env.FISH_CORE_NO_AUTOSPAWN === '1' || !runtimeProfile().lifeClock) {
			lifeEngine.stopLoop();
			return;
		}
		const ms = Number(life?.tickIntervalMin) * 60_000;
		lifeEngine.startLoop(ms > 0 && ms <= 2_147_483_647 ? ms : 15 * 60_000, () => canRunBackground('lifeClock'));
	}
	function syncPresence() {
		if (runtimeProfile().ambientPresence) ambientPresence.startLoop(() => canRunBackground('ambientPresence'));
		else ambientPresence.stopLoop();
	}
	const pipeline = new DialoguePipeline({
		db,
		affect,
		router,
		usage,
		embedder,
		worker,
		memeWiki,
		reranker: kurolaceReranker,
		identityStore,
		lifeEngine,
		stage1Planner,
		rollupStore: episodeRollups,
		dataDir,
		getConfig,
		log
	});
	const trackATurns = new Map();
	const rawPrepareTurn = pipeline.prepareTurn.bind(pipeline);
	const rawFinishTurn = pipeline.finishTurn.bind(pipeline);
	pipeline.prepareTurn = async (args = {}) => {
		const cfgNow = getConfig();
		const onAccept = args.admission?.onAccept ?? (fn => fn());
		onAccept(() => {
			if (cfgNow.eventBus?.enabled !== false) {
				soulBus.emit('phase', {
					phase: 'thinking',
					channel: args.channel || 'dsh',
					ownerId: args.ownerId || 'user:master'
				});
			}
			if (args.isUserTurn !== false) {
				ambientPresence.recordWorkflowEvent({ kind: 'turn_start', app: args.channel || 'dsh' });
			}
		});
		const anchorCid = args.channelId || (args.groupId ? `group:${args.groupId}` : '');
		const injectedAnchor = args.compactionAnchorHint || takeCompactionAnchorHint(args.sessionId || '', anchorCid, onAccept);
		const turn = await rawPrepareTurn(injectedAnchor ? { ...args, compactionAnchorHint: injectedAnchor } : args);
		const isFocused = ['emotional_support', 'practical_help', 'conflict_repair'].includes(turn.sceneFrame?.scene) || turn.sceneFrame?.shape === 'brief_ack';
		onAccept(() => voiceManager.setCurrentAffectContext({ affectState: turn.affect?.state, scene: turn.sceneFrame?.scene }));
		const ambHint = cfgNow.presence?.enabled !== false
			? ambientPresence.renderContextHint({ scope: args.scope || 'private', ownerId: args.ownerId || 'user:master', isFocused })
			: '';
		const shCfg = cfgNow.sharedSpace ?? {};
		const rawInText = String(args.speakerText || args.text || '');
		const isGroupTurn = args.scope === 'group' || Boolean(args.groupId);
		const coplayChan = args.groupId ? `group:${args.groupId}` : 'dsh:main';
		const allowShared = args.isUserTurn !== false && shCfg.enabled !== false && !declinesMemory(rawInText);
		const shRes = allowShared
			? sharedSpace.renderContextHint({
				ownerId: args.ownerId || 'user:master',
				channelId: coplayChan,
				scope: isGroupTurn ? 'group' : 'private',
				text: shCfg.insideJokesEnabled !== false ? rawInText : '',
				isFocused,
				includeCoplay: shCfg.coplayEnabled !== false,
				includeInsideJokes: !isGroupTurn && shCfg.insideJokesEnabled !== false
			})
			: { hint: '', matchedJokeId: '', activeCoplayId: '' };
		const extra = [
			ambHint,
			environmentSense.renderContextHint({ scope: args.scope || 'private', ownerId: args.ownerId || 'user:master', isFocused }),
			coWatch.renderContextHint({ scope: args.scope || 'private', ownerId: args.ownerId || 'user:master', isFocused }),
			shRes.hint
		].filter(Boolean).join('\n\n');
		if (extra && turn.dynamicContext) {
			turn.dynamicContext = `${turn.dynamicContext}\n\n${extra}`;
		}
		onAccept(() => {
			if (cfgNow.eventBus?.enabled !== false && cfgNow.cognitionLoop?.telemetryEnabled !== false && turn.cognition) {
				soulBus.emit('cognition', { cognition: turn.cognition });
			}
			if (turn.turnId) {
				if (trackATurns.size > 200) trackATurns.delete(trackATurns.keys().next().value);
				trackATurns.set(turn.turnId, {
					ownerId: args.ownerId || 'user:master',
					channelId: coplayChan,
					matchedJokeId: shRes.matchedJokeId,
					activeCoplayId: shRes.activeCoplayId,
					allowSharedMutation: allowShared && args.allowSharedMutation !== false,
					userText: rawInText,
					turn
				});
			}
		});
		return turn;
	};
	pipeline.finishTurn = (args = {}) => {
		const out = rawFinishTurn(args);
		const meta = args?.turnId ? trackATurns.get(args.turnId) : null;
		if (args?.turnId) trackATurns.delete(args.turnId);
		const replyText = String(args?.replyText ?? '').trim();
		const allowMut = Boolean(replyText && meta?.allowSharedMutation && !args?.cancelled && args?.allowSharedMutation !== false);
		if (replyText && !args?.cancelled) {
			ambientPresence.recordWorkflowEvent({ kind: 'turn_end' });
			if (!args.voiceCall && getConfig().eventBus?.enabled !== false) {
				soulBus.emit('reply', {
					phase: 'speaking',
					text: replyText,
					emotion: meta?.turn?.affect?.state?.emotion || 'calm',
					moodPct: Number(meta?.turn?.affect?.state?.moodPct ?? 62),
					valence: Number(meta?.turn?.affect?.state?.valence ?? 0.15)
				});
			}
		}
		if (allowMut) {
			if (meta?.matchedJokeId) {
				try { sharedSpace.noteInsideJokeUsed(meta.matchedJokeId); } catch { /* ignore */ }
			}
			const shared = getConfig().sharedSpace;
			if (meta?.activeCoplayId && shared?.enabled !== false && shared?.coplayEnabled !== false) {
				try {
					sharedSpace.advanceCoplay({
						id: meta.activeCoplayId, userText: meta.userText,
						replyText: meta.channelId === 'dsh:main' ? replyText : ''
					});
				} catch { /* ignore */ }
			}
		}
		return out;
	};
	const digester = new ChatDigester({ db, router, usage, worker, getConfig, completeFn: llmComplete, log });
	const voiceCall = new VoiceCallController({
		voiceManager,
		soulBus,
		getConfig,
		log,
		replyHandler: llmComplete
			? async ({ promptText, ownerId, channelId, current }) => {
				const turn = await pipeline.prepareTurn({
					ownerId,
					speakerName: getConfig().persona?.masterName || '主人',
					scope: 'private',
					channel: 'dsh',
					channelLabel: '语音通话舱',
					channelId,
					text: promptText
				});
				let replyText = '';
				const finish = cancelled => pipeline.finishTurn({
					turnId: turn.turnId, voiceCall: true, cancelled,
					recalledIds: (turn.recalled?.items || []).map(m => m.id), replyText
				});
				if (!current()) { finish(true); return null; }
				try {
					const res = await llmComplete({
						route: turn.route,
						systemPrompt: buildStaticPersona(getConfig().persona || {}),
						prompt: `${turn.dynamicContext}\n\n对方刚说（语音通话）：${promptText}`,
						taskType: 'chat', maxTokens: 320, temperature: turn.route?.temperature ?? 1.0
					});
					replyText = String(res?.text ?? '').trim();
					if (replyText && typeof pipeline.evaluateOutboundReply === 'function') {
						try {
							const epistemicGate = pipeline.evaluateOutboundReply({ turnId: turn.turnId, replyText });
							if (epistemicGate && !epistemicGate.ok) {
								if (epistemicGate.action === 'block') {
									replyText = epistemicGate.sanitizedText || '嗯';
								} else if (epistemicGate.action === 'downgrade' && epistemicGate.sanitizedText) {
									replyText = epistemicGate.sanitizedText;
								}
							}
						} catch { /* ignore */ }
					}
				} catch (err) { finish(true); throw err; }
				return {
					replyText, finish,
					emotion: turn.affect?.state?.emotion || 'warm',
					moodPct: Number(turn.affect?.state?.moodPct ?? 68),
					scene: turn.sceneFrame?.scene || 'casual'
				};
			}
			: null
	});
	const consolidator = new SleepTimeConsolidator(db);
	const diaryWriter = new DiaryWriter(db, { completeFn: llmComplete, router, getConfig, log });
	const sparringReplyFn = llmComplete
		? async ({ topic = '', history = [], mentorText = '' } = {}) => {
			const turn = await pipeline.prepareTurn({
				ownerId: 'user:master',
				speakerName: getConfig().persona?.masterName || '陪练对象',
				scope: 'private',
				channel: 'qq_private',
				channelLabel: '拟人陪练',
				isUserTurn: false,
				text: String(mentorText || topic || '聊聊最近')
			});
			const recentLines = Array.isArray(history)
				? history.slice(-6).map((h) => `${h.speaker}: ${h.text}`).join('\n')
				: '';
			const prompt = [
				turn.dynamicContext,
				topic ? `[陪练主题] ${topic}` : '',
				recentLines ? `[近期几句]\n${recentLines}` : '',
				`对方刚发来：${mentorText}`
			].filter(Boolean).join('\n\n');
			const res = await llmComplete({
				route: turn.route,
				systemPrompt: buildStaticPersona(getConfig().persona || {}),
				prompt,
				taskType: 'mentor_sparring',
				maxTokens: 4000,
				temperature: turn.route?.temperature ?? 1.05
			});
			const outText = String(res?.text ?? '').trim();
			pipeline.finishTurn({
				turnId: turn.turnId,
				recalledIds: [],
				allowSharedMutation: false,
				replyText: outText
			});
			return outText;
		}
		: null;
	const mentorSparring = new MentorSparringEngine({
		db,
		pipeline,
		consolidator,
		router,
		completeFn: llmComplete,
		fishReplyFn: sparringReplyFn,
		getConfig,
		log
	});

	// Step 5: QQ Anti-Ban + Native Connection Engine + Outbox + Proactive + SidecarSupervisor + QqGateway
	gate.step(STARTUP_STEPS[4]);
	const blocklistFilePath = join(dataDir, 'qq-group-blocklist.json');
	syncGroupBlocklistFile(blocklistFilePath, currentConfig.qq?.groupBlockList ?? []);
	const supervisor = new SidecarSupervisor({ getConfig, blocklistFilePath, log });
	const antiBan = new AntiBanGuard({ db, getConfig, log });
	const fishShield = new FishShield({ db, getConfig, saveConfig, log });
	fishShield.syncFromConfig();
	const groupLearner = new GroupLearner({
		db,
		slangStore: pipeline.slang,
		fishShield,
		worker,
		completeFn: llmComplete,
		router,
		getConfig,
		log
	});
	const deepLearner = new DeepLearner({
		db,
		slangStore: pipeline.slang,
		fishShield,
		pipeline,
		groupLearner,
		completeFn: llmComplete,
		router,
		getConfig,
		log
	});
	const socialFeed = new SocialFeedLearner({
		db,
		slangStore: pipeline.slang,
		completeFn: llmComplete,
		router,
		getConfig,
		log
	});
	let qqGateway = null;
	const channel = new QqBridgeChannel({
		getConfig: () => getConfig().qq,
		log,
		onConnected: () => {
			void outbox.flush().catch(err => log('warn', `[fish-core] 恢复补发失败: ${err?.message ?? err}`));
			void qqGateway?.syncMissedHistory();
		},
		onEvent: (ev) => {
			void qqGateway?.handleRawEvent(ev).catch((err) => {
				log('error', `[fish-core] QQ 入站事件处理异常: ${err?.message ?? err}`);
			});
		}
	});
	const outbox = new Outbox({
		db,
		isPaused: () => Boolean(qqGateway?.paused),
		channel,
		antiBan,
		log,
		onSent: ({ row, msgId }) => {
			try {
				const segs = JSON.parse(row.segs_json || '[]');
				const txt = Array.isArray(segs)
					? segs.map((s) => (s?.type === 'text' ? String(s?.data?.text ?? '') : '')).filter(Boolean).join('')
					: '';
				if (!txt) return;
				const target = /^(private|group):([^:]+)$/.exec(String(row.channel_id || ''));
				if (!target || (row.target_id && String(row.target_id) !== target[2])) return;
				// 用实际会话的当前绑定；不把已删联系人复活，也不把未知对象归给主人。
				const person = target[1] === 'private'
					? db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ?').get(target[2]) : null;
				if (target[1] === 'private' && !person) return;
				const owner = person ? `user:${person.canonical_id}` : row.channel_id;
				qqGateway?.recordQuote?.({ channelId: row.channel_id, msgId, senderId: channel?.selfId ?? 'self', isSelf: 1, text: txt });
				const sentAt = Date.now();
				recordEvent(db, {
					dataDir, sessionId: row.channel_id, channelId: row.channel_id, ownerId: owner,
					role: 'assistant', content: txt, msgId: String(msgId || ''), now: sentAt
				});
			} catch { /* ignore */ }
		}
	});
	const qzoneGuard = new QzoneGuard({ db, getConfig });
	const capabilities = new QqCapabilityClient({ channel, antiBan, qzoneGuard, getConfig, log });

	const extractTextFromTurnPayload = (payload) => {
		if (!payload) return '';
		if (typeof payload === 'string') return payload.trim();
		if (typeof payload.text === 'string' && payload.text.trim()) return payload.text.trim();
		const content = payload.content ?? payload.message?.content ?? payload.parts;
		if (typeof content === 'string') return content.trim();
		if (Array.isArray(content)) {
			return content
				.map((p) => (typeof p === 'string' ? p : (p?.type === 'text' || !p?.type ? String(p?.text ?? '') : '')))
				.filter(Boolean)
				.join('\n')
				.trim();
		}
		return '';
	};

	// 轮次可交错结束，不能把全局上下文按栈恢复成已经结束的主人轮。
	const turnContextStorage = new AsyncLocalStorage();
	const liveTurns = new Set();
	const inactive = Object.freeze({ isMaster: false, optOut: true, scope: 'unavailable' });
	const activeContext = () => {
		const scoped = turnContextStorage.getStore();
		if (scoped) return liveTurns.has(scoped) ? scoped : inactive;
		if (liveTurns.size > 1) return inactive;
		return liveTurns.values().next().value ?? null;
	};
	let companionToolRegistry = null;
	const companionMounts = new Map(); // sessionId -> { meta, setTurn, updateMeta, dispose, onSessionEvent }
	const mountedAgentCtxs = new WeakMap();
	const ownedAgentHandles = new Map(); // sessionId -> AgentHandle
	const disposeOwnedAgent = (sid) => {
		const key = String(sid || '');
		if (!key) return;
		const handle = ownedAgentHandles.get(key);
		if (!handle) return;
		ownedAgentHandles.delete(key);
		try {
			const ret = handle.dispose?.();
			if (ret && typeof ret.catch === 'function') ret.catch(() => {});
		} catch { /* ignore */ }
	};
	const setupCompanionCtx = (agentCtx, { sessionId = '', channelId = '', ownerId = 'user:master', isGroupSession = false, groupId = '', isMaster = false, agentObj = null } = {}) => {
		const meta = {
			sessionId: String(sessionId || ''),
			channelId: String(channelId || ''),
			ownerId: String(ownerId || 'user:master'),
			isGroupSession: Boolean(isGroupSession),
			groupId: String(groupId || ''),
			isMaster: Boolean(isMaster)
		};
		meta.sessionChannel = meta.isGroupSession ? 'qq_group' : (meta.channelId.startsWith('private:') ? 'qq_private' : 'dsh');
		meta.isQqChannel = meta.sessionChannel === 'qq_group' || meta.sessionChannel === 'qq_private';

		if (agentCtx && typeof agentCtx === 'object' && mountedAgentCtxs.has(agentCtx)) {
			const existingEntry = mountedAgentCtxs.get(agentCtx);
			if (existingEntry.meta?.channelId !== meta.channelId && (meta.isQqChannel || existingEntry.meta?.isQqChannel)) return null;
			existingEntry.updateMeta?.(meta, agentObj);
			if (sessionId) companionMounts.set(sessionId, existingEntry);
			return existingEntry;
		}
		let currentTurn = null;
		let currentRoute = router.selectRoute({ channel: meta.sessionChannel });
		let currentUserText = '';
		let desktopContext = null;
		const releaseDesktop = () => {
			liveTurns.delete(desktopContext);
			desktopContext = null;
		};
		let desktopTurnPrepared = false;
		let desktopTurnProjection = null;
		let staged = null;
		let desktopSourceId = null;
		let claimedSession = null;
		const opening = '[当前情境] 对话刚建立，保持自然开场。';
		const discardStage = () => {
			staged?.discard();
			staged = null;
		};
		let boundAgent = agentObj;
		const toolScopeDisposers = [];
		const authorizeToolScope = (targetAgent, targetSid) => {
			const disp = companionToolRegistry?.authorize?.({
				agentObj: targetAgent,
				agentCtx,
				sessionId: targetSid
			});
			if (typeof disp === 'function') toolScopeDisposers.push(disp);
		};
		authorizeToolScope(agentObj, sessionId);

		const mounted = mountCompanionAgent(agentCtx, {
			staticPersonaText: () => buildStaticPersona(getConfig().persona),
			onAdmittedStep: (step, messages) => prepareDesktopBatch(step, messages),
			getDynamicBlock: () => staged?.turn?.dynamicContext ?? currentTurn?.dynamicContext ?? opening,
			allowedToolNames: COMPANION_TOOL_NAMES,
			masterOnlyWriteTools: MASTER_ONLY_WRITE_TOOLS,
			isMasterTurn: () => meta.isMaster,
			allowHostTools: () => Boolean(getConfig().tools?.allowHostToolsForMaster !== false && meta.isMaster && !meta.isGroupSession),
			blockCodingTools: true,
			blockThirdPartyPlugins: true,
			shadowDeploymentPersona: true,
			requestHook: router.createRequestHook(() => staged?.turn?.route ?? currentTurn?._effectiveRoute ?? currentTurn?.route ?? currentRoute),
			log
		});
		if (typeof agentCtx?.effect === 'function') {
			try {
				agentCtx.effect(() => () => mounted.dispose(), 'dsh-fish-core: companion-agent');
			} catch { /* ignore */ }
		}
		pipeline.mountToolProjection(agentCtx); // Track B: companion-scoped, not global tools.

		const turnArgs = (turnKey, text, admission = null) => {
			return {
				turnId: turnKey,
				admission,
				sessionId: meta.sessionId || 'default',
				ownerId: meta.ownerId,
				speakerName: meta.isGroupSession ? '群友' : '主人',
				scope: meta.isGroupSession ? 'group' : 'private',
				groupId: meta.groupId,
				channel: meta.sessionChannel,
				channelId: meta.channelId || (meta.sessionId ? `dsh:${meta.sessionId}` : ''),
				channelLabel: meta.isGroupSession ? `QQ群(${meta.groupId})` : 'DSH桌面端',
				text,
				canScheduleAlarm: Boolean(meta.isMaster && !meta.isGroupSession)
			};
		};
		const activateDesktop = () => {
			releaseDesktop();
			desktopContext = {
				ownerId: meta.ownerId,
				optOut: declinesMemory(currentUserText),
				boundary: followupBoundary(currentUserText),
				scope: meta.isGroupSession ? 'group' : 'private',
				groupId: meta.groupId,
				isMaster: meta.isMaster && !meta.isGroupSession,
				channelId: meta.channelId || `dsh:${meta.sessionId || 'main'}`
			};
			liveTurns.add(desktopContext);
		};
		const prepareHostTurn = async (turnInput, liveAgent = null) => {
			if (desktopTurnPrepared) return;
			desktopTurnPrepared = true;
			const targetAgent = liveAgent ?? boundAgent ?? agentCtx;
			const extractedInput = extractTextFromTurnPayload(turnInput);
			if (extractedInput) currentUserText = extractedInput;
			// QQ 正常由 AsyncLocalStorage 随请求传递。宿主单独拉起的群/私聊也要占用自己的槽，
			// 不能在桌面主人正在对话时借用唯一的活跃上下文。
			if (!meta.isQqChannel && extractedInput) proactive.markUserReplied(meta.channelId || `dsh:${meta.sessionId || 'main'}`);
			if (!meta.isQqChannel || !turnContextStorage.getStore()) {
				activateDesktop();
			}
			if (currentTurn && currentTurn._prePrepared) {
				currentTurn._prePrepared = false;
				const targetRoute = currentTurn._effectiveRoute ?? {
					...currentTurn.route,
					...resolveEffectiveModelOptions(currentTurn.route)
				};
				await router.applySelection(targetAgent, targetRoute);
				return;
			}
			const turnKey = nextSessionTurnKey(db, meta.sessionId || 'default');
			mounted.setTurnFreezeKey(turnKey);
			currentTurn = await pipeline.prepareTurn(turnArgs(turnKey, currentUserText));
			const targetRoute = {
				...currentTurn.route,
				...resolveEffectiveModelOptions(currentTurn.route)
			};
			currentTurn._effectiveRoute = targetRoute;
			currentRoute = targetRoute;
			await router.applySelection(targetAgent, targetRoute);
		};

		const handleTurnStart = async (input, liveAgent) => {
			const preparing = prepareHostTurn(input, liveAgent);
			const context = desktopContext;
			try { await preparing; }
			catch (err) {
				if (context === desktopContext) {
					releaseDesktop();
					desktopTurnPrepared = false;
				}
				throw err;
			}
		};

		const handleTurnEnd = async (turnOutput) => {
			if (!meta.isQqChannel && !desktopTurnPrepared) return;
			desktopTurnPrepared = false;
			const acceptedSourceId = desktopSourceId;
			desktopSourceId = null;
			// Track B: only the dialogue projection may reach the desktop ledger and style learners.
			const replyText = typeof turnOutput?.projectedText === 'string'
				? turnOutput.projectedText
				: projectReply(turnOutput);
			const uText = currentUserText || extractTextFromTurnPayload(turnOutput?.userText) || String(turnOutput?.userText ?? '');
			const optOut = declinesMemory(uText);
			releaseDesktop();
			// QQ 的 turn/end 仅表示生成结束；真实送达文本由网关在确认后提交。
			if (!meta.isQqChannel && currentTurn?.recalled?.items) {
				pipeline.finishTurn({
					turnId: currentTurn.turnId,
					recalledIds: currentTurn.recalled.items.map((m) => m.id),
					cancelled: optOut || !!turnOutput?.interrupted || !replyText.trim(),
					replyText
				});
			}
			if (turnOutput?.usage && currentTurn?.route) {
				usage.record({ model: currentTurn.route.model, taskType: 'chat', usage: turnOutput.usage, inputExcludesCache: true });
			}
			if (!meta.isQqChannel) {
				currentUserText = '';
				const dshCid = meta.channelId || `dsh:${meta.sessionId || 'main'}`;
				const dshTs = Date.now();
				let sourceEventId = acceptedSourceId || ''; // Track B: independent evidence for belief revision.
				if (acceptedSourceId === null && uText.trim()) {
					try {
						sourceEventId = recordEvent(db, {
							dataDir, sessionId: meta.sessionId || dshCid, channelId: dshCid, ownerId: meta.ownerId,
							role: 'user', content: uText.trim(), now: dshTs, optOut
						});
					} catch { /* ignore */ }
				}
				let assistantEventId = '';
				if (replyText.trim()) {
					try {
						assistantEventId = recordEvent(db, {
							dataDir, sessionId: meta.sessionId || dshCid, channelId: dshCid, ownerId: meta.ownerId,
							role: 'assistant', content: replyText.trim(), now: dshTs + 1, optOut
						});
					} catch { /* ignore */ }
					const sceneTag = currentTurn?.sceneFrame?.scene || 'casual_chat';
					const expressionKey = replyScope(meta.sessionChannel, meta.ownerId, meta.groupId);
					const slopRes = scoreSlop(replyText, { scene: sceneTag, userLength: [...uText].length });
					if (optOut) return;
					if (!slopRes.pass || slopRes.looped) {
						pipeline.noteRewriteOrLoop(expressionKey, slopRes.loopToken || '', {
							hits: slopRes.hits,
							originalText: replyText
						});
					}
					pipeline.noteSentReply(expressionKey, replyText, {
						userText: uText,
						ownerId: meta.ownerId,
						scene: sceneTag,
						consolidator
					});
				}
				if (!replyText.trim() || optOut || turnOutput?.interrupted) return;
				void digester.digestTurn({
					sourceEventId,
					assistantEventId,
					ownerId: meta.ownerId,
					scope: meta.isGroupSession ? 'group' : 'private',
					groupId: meta.groupId,
					userText: uText,
					replyText
				}).catch((err) => {
					log('warn', `[fish-core] 桌面端后台记忆消化异常: ${err?.message ?? err}`);
				});
			}
		};

		// DSH 0.3：认领时只读选路，pre-step 等过滤结果；refreshContext 会再次读取冻结键。
		// 不在 session/event 中修改宿主 surface，也不把原话真正提交之前的决定当成交互。
		const stopClaim = agentCtx.on?.('agent/inbox/claimed', ({ agent, message }) => {
			if (meta.isQqChannel || !agent || message?.source?.kind !== 'user' ||
				(meta.sessionId && agent.session?.id !== meta.sessionId)) return;
			claimedSession = agent.session;
			const text = extractTextFromSessionContent(message.parts ?? message.content ?? message);
			if (!text) return;
			const route = pipeline.previewDesktopRoute(text, meta.ownerId);
			void router.applySelection(agent, { ...route, ...resolveEffectiveModelOptions(route) });
		});
		const prepareDesktopBatch = async (step, messages) => {
			if (meta.isQqChannel || currentTurn?._prePrepared || (desktopTurnPrepared && desktopSourceId === null)) return;
			const batch = desktopAdmission(messages, extractTextFromSessionContent, step.modelSelection,
				() => log('warn', '[fish-core] 桌面输入有一项接纳动作未完成'));
			if (!batch) {
				// 无正文的首步也可能真的请求模型，不能让上一轮的分工借此回流。
				if (!desktopTurnPrepared && messages.length && messages.some(m => m.source?.kind === 'user' && m.id)) {
					try { retireDesktopSnapshots(claimedSession || boundAgent?.session, step, opening); }
					catch { log('warn', '[fish-core] 空步保留未知格式的历史快照'); }
				}
				return; // 工具续步、空消息或旧版宿主
			}
			discardStage();
			staged = batch;
			const turn = await pipeline.prepareTurn(turnArgs(randomUUID(), batch.text, batch));
			if (staged !== batch || step.signal?.aborted) {
				batch.discard();
				return;
			}
			batch.turn = turn;
			mounted.setTurnFreezeKey(turn.turnId);
			try {
				retireDesktopSnapshots(claimedSession || boundAgent?.session, step, turn.dynamicContext);
			} catch { log('warn', '[fish-core] 宿主不支持替换旧动态快照，保留原事件'); }
		};
		const endProjected = (data, interrupted = false) => {
			const projectedText = interrupted ? '' : desktopTurnProjection?.final(data) ?? projectReply(data);
			desktopTurnProjection = null;
			void handleTurnEnd({ projectedText, interrupted, usage: data?.usage, userText: currentUserText })
				.catch(() => log('warn', '[fish-core] 桌面会话归档异常'));
		};
		const acceptDesktopBatch = () => {
			// 同轮追加是另一份许可。前一段已经送达的答复只与前一条原话配对。
			if (desktopTurnPrepared) endProjected({});
			currentTurn = staged.turn;
			currentRoute = currentTurn.route;
			currentUserText = staged.text;
			staged = null;
			desktopTurnPrepared = true;
			desktopTurnProjection = new DialogueProjection();
			activateDesktop();
			const dshCid = desktopContext.channelId;
			desktopSourceId = '';
			try {
				desktopSourceId = recordEvent(db, {
					dataDir, sessionId: meta.sessionId || dshCid, channelId: dshCid, ownerId: meta.ownerId,
					role: 'user', content: currentUserText, optOut: desktopContext.optOut
				});
			} catch { log('warn', '[fish-core] 已接纳的桌面输入未能入账'); }
			proactive.markUserReplied(dshCid);
		};

		const entry = {
			meta,
			mounted,
			getRelationStage() {
				return currentTurn?.relation?.relationStage || 'close';
			},
			updateMeta(nextMeta, nextAgent) {
				Object.assign(meta, nextMeta);
				if (nextAgent) boundAgent = nextAgent;
				if (nextAgent || meta.sessionId) authorizeToolScope(boundAgent, meta.sessionId);
			},
			setTurn(turn, textForKey) {
				desktopTurnPrepared = false;
				currentTurn = turn;
				currentRoute = turn?._effectiveRoute ?? turn?.route ?? currentRoute;
				if (textForKey) currentUserText = String(textForKey);
				const turnKey = turn?.turnId ?? nextSessionTurnKey(db, meta.sessionId || 'default');
				mounted.setTurnFreezeKey(turnKey);
			},
			dispose() {
				discardStage();
				if (typeof stopClaim === 'function') stopClaim();
				releaseDesktop();
				for (const fn of toolScopeDisposers.splice(0)) {
					try { fn(); } catch { /* ignore */ }
				}
				mounted.dispose();
			},
			onSessionEvent(evt, data, liveAgent) {
				if (meta.isQqChannel) return;
				const evType = String(evt?.type ?? '');
				if (evType === 'turn/start') {
					discardStage();
					claimedSession = null;
					desktopSourceId = null;
					currentTurn = null;
					currentUserText = '';
					mounted.setTurnFreezeKey('desktop:opening');
					releaseDesktop();
					desktopTurnPrepared = false;
					desktopTurnProjection = new DialogueProjection();
					return;
				}
				if (evType === 'user/message') {
					const input = data?.message ?? data;
					const srcKind = String(input?.source?.kind ?? '');
					if (srcKind && srcKind !== 'user') return;
					const txt = extractTextFromSessionContent(input?.parts ?? input?.content ?? input);
					if (!txt) return;
					if (staged) {
						if (staged.turn && staged.match(input.id, txt)) acceptDesktopBatch();
						return;
					}
					if (!desktopTurnProjection) desktopTurnProjection = new DialogueProjection();
					void handleTurnStart({ text: txt }, liveAgent).catch((err) => {
						log('warn', `[fish-core] 桌面会话 turn/start 准备异常: ${err?.message ?? err}`);
					});
					return;
				}
				if (evType === 'text-delta' || evType === 'assistant/delta' || evType === 'assistant/text-delta') {
					const deltaKind = String(data?.type ?? data?.kind ?? data?.partType ?? '').toLowerCase();
					if (deltaKind === 'reasoning' || deltaKind === 'thinking' || deltaKind === 'thought') return;
					const delta = String(data?.text ?? data?.delta ?? '');
					if (delta && desktopTurnProjection) desktopTurnProjection.delta(delta);
					return;
				}
				if (evType === 'tool/call' || evType === 'tool/result') {
					desktopTurnProjection?.tool();
					return;
				}
				if (evType === 'assistant/message') {
					if (data?.interrupted === true) {
						desktopTurnProjection = new DialogueProjection();
						return;
					}
					desktopTurnProjection?.message(data);
					return;
				}
				if (evType === 'turn/end') {
					discardStage();
					const reason = data?.reason?.kind;
					endProjected(data, !!reason && !['completed', 'max-tokens'].includes(reason));
				}
			}
		};
		if (sessionId) companionMounts.set(sessionId, entry);
		if (agentCtx && typeof agentCtx === 'object') mountedAgentCtxs.set(agentCtx, entry);

		agentCtx.on?.('turn/start', async (turnInput) => {
			await handleTurnStart(turnInput, boundAgent ?? agentCtx);
		});

		agentCtx.on?.('turn/end', async (turnOutput) => {
			await handleTurnEnd(turnOutput);
		});

		return entry;
	};
	const channelTurnQueues = new Map();
	const channelQueueDepth = new Map();
	const runSerializedForChannel = (channelId, fn) => {
		const key = String(channelId || 'default');
		const depth = channelQueueDepth.get(key) ?? 0;
		channelQueueDepth.set(key, depth + 1);
		const prev = channelTurnQueues.get(key) ?? Promise.resolve();
		const next = prev.catch(() => {}).then(async () => {
			const curDepth = Math.max(0, (channelQueueDepth.get(key) ?? 1) - 1);
			channelQueueDepth.set(key, curDepth);
			if (curDepth >= 3 && key.startsWith('group:')) {
				log('warn', `[fish-core] 群会话队列积压 (${key}, waiting=${curDepth})，跳过过时排队轮次以防连锁超时`);
				return '';
			}
			return await fn();
		});
		const tracked = next.finally(() => {
			if (channelTurnQueues.get(key) === tracked) {
				channelTurnQueues.delete(key);
				channelQueueDepth.delete(key);
			}
		});
		channelTurnQueues.set(key, tracked);
		return next;
	};

	const resolveEffectiveModelOptions = (route) => {
		const fallback = { provider: route.provider, model: route.model };
		try {
			const llmSvc = ctx.get?.('llm') ?? ctx.llm;
			const providers = typeof llmSvc?.listProviders === 'function' ? llmSvc.listProviders() : null;
			if (!Array.isArray(providers) || providers.length === 0) return fallback;
			const hasTarget = providers.some((p) => String(p?.id ?? p?.name ?? '') === String(route.provider || ''));
			if (hasTarget) return fallback;
			const matchedProvider = providers.find((p) =>
				Array.isArray(p?.models) &&
				p.models.some((m) => String(typeof m === 'string' ? m : (m?.id ?? m?.name ?? '')) === String(route.model || ''))
			);
			if (matchedProvider) {
				return {
					provider: String(matchedProvider.id ?? matchedProvider.name ?? ''),
					model: route.model
				};
			}
			const dm = ctx.get?.('agentDefaultModel');
			const def = dm?.currentSelection?.();
			if (def?.provider && def?.model) {
				return { provider: String(def.provider), model: String(def.model) };
			}
			const first = providers[0];
			const firstProvider = String(first?.id ?? first?.name ?? '');
			const firstModel = String(first?.models?.[0]?.id ?? first?.models?.[0] ?? route.model ?? '');
			if (firstProvider && firstModel) return { provider: firstProvider, model: firstModel };
		} catch { /* ignore */ }
		return fallback;
	};

	const STICKY_SESSION_ERR_RE = /reading 'kind'|CONTEXT_WINDOW_EXCEEDED|MODEL_SWITCH_COMPACTION_FAILED|has no value|context|token|length|compaction|busy|disposed|closed|aborted|timeout/i;
	const groupSessionTurns = new Map();
	const GROUP_SESSION_MAX_TURNS = 24;
	// 不信任宿主把 get/resume 的结果始终绑定到请求的 session。检查必须早于改名、挂载、切模或发送。
	const bindingMatches = (sid, cid, agent, creating = false) => {
		if (!sid || [agent?.id, agent?.session?.id].some(id => id && String(id) !== sid)) return false;
		const reg = sessions.get(sid), meta = companionMounts.get(sid)?.meta;
		const group = cid.startsWith('group:');
		if (reg ? reg.channel_id !== cid || (group && reg.owner_id !== cid) : !creating) return false;
		if (meta && (meta.channelId !== cid || (group && meta.groupId !== cid.slice(6)))) return false;
		if (agent?.ctx && typeof agent.ctx === 'object') {
			const mounted = mountedAgentCtxs.get(agent.ctx);
			if (mounted && mounted.meta?.channelId !== cid) return false;
		}
		return true;
	};
	const currentGroupContext = (turn, cid) => {
		const info = turn.groupContext;
		if (!cid.startsWith('group:')) return !info;
		if (!info || `group:${info.groupId}` !== cid || info.revision !== groupRevision(db, cid)) return false;
		const read = db.prepare('SELECT * FROM event_ledger WHERE id = ? AND channel_id = ?');
		return info.lines.every(line => isLiveEvent(db, read.get(line.id, cid)));
	};
	const sessionFresh = (turn, cid, sid) => {
		if (!turn.groupContext?.revision) return true;
		const stamp = getKv(db, `group:session:${cid}`);
		return stamp?.sid === sid && stamp.revision === turn.groupContext.revision;
	};
	const stampSession = (turn, cid, sid) => {
		if (turn.groupContext?.revision) setKv(db, `group:session:${cid}`, { sid, revision: turn.groupContext.revision });
	};

	const withQqContext = async ({ turn, text, channelId, person }, run) => {
		const isGroupAttempt = String(channelId).startsWith('group:');
		const groupIdAttempt = isGroupAttempt ? String(channelId).slice('group:'.length) : '';
		const ownerAttempt = person?.canonical_id ? `user:${person.canonical_id}` : (isGroupAttempt ? String(channelId) : 'user:master');
		const scopedTurnCtx = {
			ownerId: ownerAttempt,
			optOut: declinesMemory(text),
			boundary: pipeline.pendingTraceMeta.get(turn.turnId)?.boundary,
			scope: isGroupAttempt ? 'group' : 'private',
			groupId: groupIdAttempt,
			isMaster: !isGroupAttempt && (person?.is_master === 1 || person?.canonical_id === 'master'),
			channelId: String(channelId || '')
		};
		liveTurns.add(scopedTurnCtx);
		try { return await turnContextStorage.run(scopedTurnCtx, run); }
		finally { liveTurns.delete(scopedTurnCtx); }
	};
	const runQqTurnAttempt = async ({ turn, text, channelId, person, images = [], video, canUseMedia, retried = false }) => {
		// 真实 DSH Next (0.2.2-rc.5): agents.create / agents.resume / agent.followup + session/event turn/end
		const isGroup = String(channelId).startsWith('group:');
		const groupId = isGroup ? String(channelId).slice('group:'.length) : '';
		const regOwnerId = isGroup ? String(channelId) : (person?.canonical_id ? `user:${person.canonical_id}` : 'user:master');
		const isMaster = !isGroup && (person?.is_master === 1 || person?.canonical_id === 'master');

		const presetsSvc = ctx.get?.('agentPresets');
		let safePresetId;
		try {
			const list = await presetsSvc?.list?.();
			safePresetId = selectSafePresetId(list ?? [], {
				preferMaster: Boolean(!isGroup && isMaster)
			});
		} catch { /* ignore */ }

		const effectiveModelOpts = resolveEffectiveModelOptions(turn.route);
		const effectiveRoute = { ...turn.route, ...effectiveModelOpts };
		const agentOptions = {
			...effectiveModelOpts,
			...(effectiveRoute.reasoningEffort ? { reasoningEffort: effectiveRoute.reasoningEffort } : {})
		};

		const existing = sessions.findByChannel(channelId);
		let sessionId = existing?.session_id || '';
		if (!currentGroupContext(turn, channelId)) return '';
		if (sessionId && !bindingMatches(sessionId, channelId)) {
			// 登记指向当前群但挂载冲突：仅脱开本群登记，不能修改另一群 Agent。
			sessions.remove(sessionId);
			sessionId = '';
		}
		if (sessionId && isCompanionPresetId(safePresetId) && String(existing?.preset_id || '') !== safePresetId) {
			log('info', `[fish-core] 会话 ${sessionId} 当前预设(${existing?.preset_id || 'legacy'})与目标陪伴预设(${safePresetId})不一致，自动重开专属陪伴会话`);
			sessions.remove(sessionId);
			companionMounts.get(sessionId)?.dispose?.();
			companionMounts.delete(sessionId);
			disposeOwnedAgent(sessionId);
			groupSessionTurns.delete(sessionId);
			sessionId = '';
		}
		if (sessionId && isGroup && (!sessionFresh(turn, channelId, sessionId) || (groupSessionTurns.get(sessionId) ?? 0) >= GROUP_SESSION_MAX_TURNS)) {
			log('info', `[fish-core] 群会话 ${sessionId} 到达轮换上限或来源已变化，按当前群重建`);
			sessions.remove(sessionId);
			companionMounts.get(sessionId)?.dispose?.();
			companionMounts.delete(sessionId);
			disposeOwnedAgent(sessionId);
			groupSessionTurns.delete(sessionId);
			sessionId = '';
		}
		let agent = sessionId ? ctx.agents.get?.(sessionId) : null;
		if (agent && !bindingMatches(sessionId, channelId, agent)) {
			log('warn', '[fish-core] QQ 会话与宿主对象不一致，拒绝复用');
			sessions.remove(sessionId);
			groupSessionTurns.delete(sessionId);
			sessionId = '';
			agent = null;
		}
		let resumedExisting = Boolean(agent);

		const setup = async (agentCtx, createdAgent) => {
			const prior = mountedAgentCtxs.get(agentCtx);
			if ((prior && prior.meta?.channelId !== channelId) || !bindingMatches(sessionId, channelId, createdAgent, true)) {
				throw new Error('qq_agent_binding_mismatch');
			}
			if (presetsSvc && typeof presetsSvc.mount === 'function') {
				try {
					await presetsSvc.mount(agentCtx, safePresetId);
				} catch {
					try { await presetsSvc.mount(agentCtx); } catch { /* ignore */ }
				}
			}
			if (!setupCompanionCtx(agentCtx, { sessionId, channelId, ownerId: regOwnerId, isGroupSession: isGroup, groupId, isMaster, agentObj: createdAgent })) {
				throw new Error('qq_agent_binding_mismatch');
			}
		};

		if (!agent && sessionId && typeof ctx.agents.resume === 'function') {
			try {
				let handle;
				try {
					handle = await ctx.agents.resume({
						resumeSessionId: sessionId,
						agentOptions,
						setup
					});
				} catch (firstErr) {
					if (agentOptions.reasoningEffort !== undefined) {
						const { reasoningEffort: _drop, ...fallbackOpts } = agentOptions;
						handle = await ctx.agents.resume({
							resumeSessionId: sessionId,
							agentOptions: fallbackOpts,
							setup
						});
					} else {
						throw firstErr;
					}
				}
				agent = handle?.agent ?? handle;
				if (!bindingMatches(sessionId, channelId, agent)) throw new Error('qq_resume_binding_mismatch');
				resumedExisting = Boolean(agent);
				const resumedSid = agent?.id ?? sessionId;
				if (handle && typeof handle.dispose === 'function' && resumedSid) {
					ownedAgentHandles.set(resumedSid, handle);
				}
			} catch (resumeErr) {
				const errName = String(resumeErr?.name ?? '');
				const errMsg = String(resumeErr?.message ?? resumeErr);
				const isNotFound = errName === 'SessionPersistenceNotFoundError' || /not\s*found|enoent|missing/i.test(errMsg);
				log('warn', `[fish-core] 恢复 QQ 会话 ${sessionId} 失败 (${isNotFound ? '持久化记录不存在，将重建' : `${errName || 'ERR'}: ${errMsg}`})`);
				agent = null;
				resumedExisting = false;
			}
		}

		if (!agent && typeof ctx.agents.create === 'function') {
			if (sessionId) sessions.remove(sessionId);
			sessionId = `fish-core-${channelId.replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
			const activeWsDir = resolveWorkspaceSpec().dir;
			try { mkdirSync(activeWsDir, { recursive: true }); } catch { /* ignore */ }
			let handle;
			try {
				handle = await ctx.agents.create({
					sessionId,
					meta: { cwd: activeWsDir, ...(safePresetId ? { agentPreset: safePresetId } : {}) },
					agentOptions,
					setup
				});
			} catch (firstErr) {
				if (agentOptions.reasoningEffort !== undefined) {
					log('warn', `[fish-core] agents.create 拒收 reasoningEffort (${firstErr?.message ?? firstErr})，降级重连`);
					const { reasoningEffort: _drop, ...fallbackOpts } = agentOptions;
					handle = await ctx.agents.create({
						sessionId,
						meta: { cwd: activeWsDir, ...(safePresetId ? { agentPreset: safePresetId } : {}) },
						agentOptions: fallbackOpts,
						setup
					});
				} else {
					throw firstErr;
				}
			}
			agent = handle?.agent ?? handle;
			resumedExisting = false;
			const createdSid = agent?.id ?? sessionId;
			if (!bindingMatches(createdSid, channelId, agent, true) || (createdSid !== sessionId && sessions.has(createdSid))) {
				throw new Error('qq_create_binding_mismatch');
			}
			if (handle && typeof handle.dispose === 'function' && createdSid) {
				ownedAgentHandles.set(createdSid, handle);
			}
			if (createdSid !== sessionId && companionMounts.has(sessionId) && !companionMounts.has(createdSid)) {
				companionMounts.set(createdSid, companionMounts.get(sessionId));
			}
			if (createdSid) {
				companionMounts.get(createdSid)?.updateMeta?.({ sessionId: createdSid }, agent);
			}
			sessions.register({ sessionId: createdSid, channelId, ownerId: regOwnerId, presetId: safePresetId || '' });
			stampSession(turn, channelId, createdSid);
			try {
				const ws = await ensureDedicatedWorkspace();
				await attachSessionToDedicatedWorkspace(ws, createdSid);
			} catch { /* 工作区挂载失败不阻塞对话 */ }
		}

		if (!agent || typeof agent.followup !== 'function') {
			return '嗯 我听着呢';
		}

		const realSid = agent.id || sessionId;
		if (!bindingMatches(realSid, channelId, agent) || !currentGroupContext(turn, channelId)) return '';
		let promptText = text;
		if (isGroup && !resumedExisting && turn.groupContext.lines.length) {
			// 新建、轮换、恢复失败和异常重试共用 prepareTurn 选定的同一组事件，不重读最近六条。
			const handoff = buildHandoff({ personName: groupNameCache.get(groupId) || `QQ群(${groupId})`, relationStage: 'group',
				recentSummary: turn.groupContext.lines.map(line => `${line.speaker}: ${line.text}`).join('\n') });
			promptText = `${handoff}\n\n[本轮新消息]\n${text}`;
		}
		if (isGroup && groupId) {
			const cachedGname = groupNameCache.get(groupId) || '';
			applyCompanionSessionTitle(agent, formatCompanionSessionTitle({
				isGroup: true,
				groupId,
				groupName: cachedGname,
				channelId
			}), { placeholderIds: [groupId] });
			if (!cachedGname && channel?.connected && typeof channel.call === 'function' && (groupNameFetchBackoff.get(groupId) ?? 0) <= Date.now()) {
				groupNameFetchBackoff.set(groupId, Date.now() + 10 * 60_000);
				void channel.call('get_group_info', { group_id: Number(groupId) || groupId }, 3500)
					.then((res) => {
						const gname = String(res?.group_name ?? res?.data?.group_name ?? '').trim();
						if (gname && gname !== groupId) {
							groupNameFetchBackoff.delete(groupId);
							rememberGroupName(groupId, gname);
							applyCompanionSessionTitle(agent, formatCompanionSessionTitle({
								isGroup: true,
								groupId,
								groupName: gname,
								channelId
							}), { placeholderIds: [groupId] });
						}
					})
					.catch(() => {});
			}
		} else {
			const privUin = String(channelId).startsWith('private:') ? String(channelId).slice('private:'.length).trim() : '';
			applyCompanionSessionTitle(agent, formatCompanionSessionTitle({
				isGroup: false,
				person,
				isMaster,
				masterName: getConfig().persona?.masterName || '主人',
				channelId
			}), { placeholderIds: privUin ? [privUin, `qq_${privUin}`] : [] });
		}

		if (realSid !== sessionId && companionMounts.has(sessionId) && !companionMounts.has(realSid)) {
			companionMounts.set(realSid, companionMounts.get(sessionId));
		}
		turn._effectiveRoute = effectiveRoute;
		const mountEntry = companionMounts.get(realSid) || companionMounts.get(sessionId);
		if (mountEntry) {
			turn._prePrepared = true;
			mountEntry.setTurn(turn, text);
		}
		try {
			await router.applySelection(agent, effectiveRoute);
		} catch (err) {
			log('warn', `[fish-core] QQ 会话切模跳过 (${realSid}): ${err?.message ?? err}`);
		}

		const contentParts = await prepareQqPromptContent({
			text: promptText, images, video, canUseMedia, channel, networkCfg: getConfig().network,
			attachments: (images?.length || video?.frames.length) ? ctx.get?.('attachments') : null, log
		});
		if (canUseMedia && !canUseMedia()) return '';

		const userMsg = buildQqFollowupMessage({ contentParts, channelId, isGroup, groupId, person });
		const projection = new DialogueProjection(); // Track B: keep execution steps out of QQ speech and retries.

		try {
			return await new Promise((resolveReply, rejectReply) => {
				let settled = false;
				let unsub = null;
				let reasoningChars = 0;
				let lastUsage = null;
				let recordedStepsCost = 0;
				const timer = setTimeout(() => {
					if (settled) return;
					settled = true;
					try { unsub?.(); } catch { /* ignore */ }
					const partial = projection.final();
					if (partial) {
						resolveReply(partial);
					} else {
						rejectReply(Object.assign(new Error('qq_turn_timeout'), { code: 'TIMEOUT' }));
					}
				}, 90_000);
				timer.unref?.();

				if (typeof ctx.on === 'function') {
					unsub = ctx.on('session/event', (arg1, arg2) => {
						if (settled) return;
						const { sessionId: evSid, event: evt, data } = parseSessionEventArgs(arg1, arg2);
						if (!evSid || String(evSid) !== String(realSid)) return;
						if (evt?.type === 'usage') {
							lastUsage = data?.usage ?? data;
						} else if (evt?.type === 'reasoning-delta' || evt?.type === 'assistant/reasoning-delta') {
							reasoningChars += String(data?.text ?? data?.delta ?? '').length;
						} else if (evt?.type === 'text-delta' || evt?.type === 'assistant/delta' || evt?.type === 'assistant/text-delta') {
							const deltaKind = String(data?.type ?? data?.kind ?? data?.partType ?? '').toLowerCase();
							if (deltaKind === 'reasoning' || deltaKind === 'thinking' || deltaKind === 'thought') {
								reasoningChars += String(data?.text ?? data?.delta ?? '').length;
								return;
							}
							const delta = String(data?.text ?? data?.delta ?? '');
							if (delta) projection.delta(delta);
						} else if (evt?.type === 'tool/call' || evt?.type === 'tool/result') {
							projection.tool();
						} else if (evt?.type === 'assistant/message') {
							if (data?.interrupted === true) return;
							const rawParts = data?.message?.content ?? data?.message?.parts ?? data?.content ?? data?.parts;
							if (Array.isArray(rawParts)) {
								for (const part of rawParts) {
									const pk = String(part?.type ?? part?.kind ?? '').toLowerCase();
									if (pk === 'reasoning' || pk === 'thinking' || pk === 'thought') {
										reasoningChars += String(part?.text ?? part?.thinking ?? '').length;
									}
								}
							}
							projection.message(data);
							if (data?.usage) {
								lastUsage = data.usage;
								recordedStepsCost += 1;
							}
						} else if (evt?.type === 'turn/end') {
							settled = true;
							clearTimeout(timer);
							try { unsub?.(); } catch { /* ignore */ }
							const reasonKind = String(data?.reason?.kind ?? '');
							if (reasonKind && reasonKind !== 'completed') {
								const errMsg = String(data?.reason?.error?.message || data?.reason?.error?.code || reasonKind);
								log('warn', `[fish-core] QQ 会话回合异常结束 (${realSid}): ${errMsg}`);
								rejectReply(Object.assign(new Error(errMsg), {
									reasonKind,
									code: String(data?.reason?.error?.code ?? '')
								}));
								return;
							}
							const endParts = data?.message?.content ?? data?.message?.parts ?? data?.content ?? data?.parts;
							if (Array.isArray(endParts)) {
								for (const part of endParts) {
									const pk = String(part?.type ?? part?.kind ?? '').toLowerCase();
									if (pk === 'reasoning' || pk === 'thinking' || pk === 'thought') {
										reasoningChars += String(part?.text ?? part?.thinking ?? '').length;
									}
								}
							}
							const xray = pipeline.getXray({ turnId: turn.turnId, groupId });
							if (xray) {
								xray.sessionId = realSid;
								xray.turnReasoning = {
									hadReasoning: reasoningChars > 0,
									reasoningChars,
									requestedEffort: effectiveRoute.reasoningEffort,
									model: effectiveRoute.model
								};
							}
							if (isGroup && ['max', 'high'].includes(effectiveRoute.reasoningEffort) && reasoningChars === 0) {
								log('warn', `[fish-core] 群会话 ${realSid} 本轮未返回思考块 (model=${effectiveRoute.model}, effort=${effectiveRoute.reasoningEffort})`);
							}
							const finalText = projection.final(data);
							const endUsage = data?.usage ?? lastUsage;
							const hasDirectGlobal = typeof ctx?.on === 'function' && recordedStepsCost > 0;
							if (!hasDirectGlobal) {
								const turnUsage = endUsage ?? {
									inputTokens: estimateTokens(turn.dynamicContext) + estimateTokens(text),
									outputTokens: estimateTokens(finalText)
								};
								usage.record({
									model: data?.message?.source?.model ?? effectiveRoute.model,
									taskType: 'chat',
									usage: turnUsage,
									inputExcludesCache: Boolean(endUsage)
								});
							}
							resolveReply(finalText);
						}
					});
				}

				Promise.resolve()
					.then(() => {
						if (!bindingMatches(realSid, channelId, agent) || !currentGroupContext(turn, channelId)) {
							throw new Error('qq_stale_input');
						}
						return agent.followup(userMsg);
					})
					.catch((err) => {
						if (settled) return;
						settled = true;
						clearTimeout(timer);
						try { unsub?.(); } catch { /* ignore */ }
						rejectReply(err);
					});
			}).then(async (replyText) => {
				if (!String(replyText ?? '').trim() && !retried && !projection.usedTools) {
					log('warn', `[fish-core] QQ 会话 ${realSid} 思考后返回空正文，切换 low 思考并扩容 8000 重试本轮`);
					const retryTurn = {
						...turn,
						route: {
							...turn.route,
							reasoningEffort: 'low',
							maxTokens: Math.max(Number(turn.route?.maxTokens) || 0, 8000)
						}
					};
					return await runQqTurnAttempt({ turn: retryTurn, text, channelId, person, images, video, canUseMedia, retried: true });
				}
				if (isGroup && realSid) {
					groupSessionTurns.set(realSid, (groupSessionTurns.get(realSid) ?? 0) + 1);
				}
				return replyText;
			});
		} catch (err) {
			const errMsg = String(err?.message ?? err);
			if (errMsg === 'qq_stale_input' || !bindingMatches(realSid, channelId, agent)) return '';
			if (!retried && !projection.usedTools && (resumedExisting || STICKY_SESSION_ERR_RE.test(errMsg))) {
				log('warn', `[fish-core] QQ 会话 ${realSid} 发生异常 (${errMsg})，自动轮换新会话并重试本轮`);
				sessions.remove(realSid);
				companionMounts.get(realSid)?.dispose?.();
				companionMounts.delete(realSid);
				disposeOwnedAgent(realSid);
				groupSessionTurns.delete(realSid);
				if (sessionId && sessionId !== realSid) {
					companionMounts.get(sessionId)?.dispose?.();
					companionMounts.delete(sessionId);
					disposeOwnedAgent(sessionId);
				}
				return await runQqTurnAttempt({ turn, text, channelId, person, images, video, canUseMedia, retried: true });
			}
			if (retried && err?.code === 'TIMEOUT') {
				return '稍等，刚才话头卡了一下';
			}
			throw err;
		}
	};

	const runQqTurnViaHostAgent = args => withQqContext(args, async () => {
		const { turn, text, channelId, person, images = [], video, canUseMedia } = args;
		if (!ctx?.agents) return '嗯 我听着呢';

		// 兼容测试 Mock 路径 (ctx.agents.run)
		if (typeof ctx.agents.run === 'function') {
			const existing = sessions.findByChannel(channelId);
			let sessionId = existing?.session_id;
			if (!currentGroupContext(turn, channelId)) return '';
			if (sessionId && (!bindingMatches(sessionId, channelId, ctx.agents.get?.(sessionId)) || !sessionFresh(turn, channelId, sessionId))) {
				sessions.remove(sessionId);
				sessionId = '';
			}
			if (!sessionId && typeof ctx.agents.create === 'function') {
				const presets = await ctx.agents.presets?.() ?? [];
				const presetId = selectSafePresetId(presets);
				const created = await ctx.agents.create({ presetId, title: `QQ·${channelId}` });
				sessionId = created?.id ?? created?.sessionId;
				if (sessionId) {
					const regOwnerId = String(channelId).startsWith('group:')
						? String(channelId)
						: (person?.canonical_id ? `user:${person.canonical_id}` : 'user:master');
					if (!bindingMatches(sessionId, channelId, created, true)) return '';
					sessions.register({ sessionId, channelId, ownerId: regOwnerId, presetId });
					stampSession(turn, channelId, sessionId);
				}
			}
			if (canUseMedia && !canUseMedia()) return '';
			const frames = videoImageParts(video, images.length);
			const stills = frames.length ? images.slice(-2) : images;
			if (!currentGroupContext(turn, channelId) || (sessionId && !bindingMatches(sessionId, channelId))) return '';
			const agentRes = await ctx.agents.run({
				sessionId,
				route: turn.route,
				systemContext: turn.dynamicContext,
				prompt: videoPrompt(text, video, frames.length),
				images: [...stills, ...frames.map(img => ({ base64: img.data, mediaType: img.mediaType }))]
			});
			if (agentRes?.usage) {
				usage.record({ model: turn.route.model, taskType: 'chat', usage: agentRes.usage });
			}
			return projectReply(agentRes);
		}

		return await runSerializedForChannel(channelId, () =>
			runQqTurnAttempt({ turn, text, channelId, person, images, video, canUseMedia, retried: false })
		);
	});

	const proactive = new ProactiveScheduler({
		db,
		getConfig,
		canRunBackground,
		log,
		isConservativeMode: () => metricsAggregator.isConservativeMode(),
		getInitiativeBias: () => {
			try {
				const st = affect.loadState('user:master');
				return affect.toParams(st).initiativeBias;
			} catch { return 1.0; }
		},
		onShareDraft: async (draft, { scheduled = false } = {}) => {
			const cfgNow = getConfig();
			const masterUin = String(cfgNow.qq?.masterQqUin ?? '').trim();
			if (!qqGateway || cfgNow.qq?.enabled !== true || !masterUin || !channel?.connected) {
				return { delivered: false, reason: 'qq_master_unavailable' };
			}
			const cid = `private:${masterUin}`;
			if (antiBan.isUserBlocked(masterUin)) return { delivered: false, reason: 'user_blocked' };
			const bubbles = splitIntoBubbles(String(draft?.draft_text || ''), { maxBubbles: 2 });
			if (bubbles.length === 0) return { delivered: false, reason: 'empty_draft' };
			const res = await qqGateway.sendBubbles(cid, masterUin, bubbles, {
				chatType: 'private', isMaster: true, draftSource: draft.event_source,
				sharedDraft: { draftId: draft.id, receipts: new Set(), rated: false },
				confirmTimeline: () => proactive.canDeliver({ scheduled }) && getConfig().life?.shareDraftsEnabled !== false
			});
			return { delivered: res.sentCount > 0, ...res };
		},
		onWake: async (alarm) => {
			const cid = String(alarm.channel_id || '');
			const isGroup = cid.startsWith('group:');
			const isPrivate = cid.startsWith('private:');
			if (!isGroup && !isPrivate) return { delivered: false, reason: 'non_qq_channel' };
			if (!qqGateway || getConfig().qq?.enabled !== true || !channel.connected) {
				return { delivered: false, reason: 'gateway_not_ready' };
			}
			const targetId = isGroup ? cid.slice('group:'.length) : cid.slice('private:'.length);
			const person = isPrivate ? db.prepare('SELECT * FROM person WHERE qq_uin = ?').get(targetId) : null;
			if (isPrivate && (!person || `user:${person.canonical_id}` !== (alarm.owner_id || 'user:master'))) {
				return { delivered: false, reason: 'owner_mismatch' };
			}
			if (isGroup && antiBan.isGroupBlocked(targetId)) return { delivered: false, reason: 'group_blocked' };
			if (isPrivate && antiBan.isUserBlocked(targetId)) return { delivered: false, reason: 'user_blocked' };

			const turn = await pipeline.prepareTurn({
				ownerId: alarm.owner_id || 'user:master',
				scope: isGroup ? 'group' : 'private',
				groupId: isGroup ? targetId : '',
				channel: isGroup ? 'qq_group' : 'qq_private',
				channelLabel: isGroup ? `QQ群(${targetId})` : 'QQ私聊主动唤醒',
				isUserTurn: false,
				text: `[主动提醒闹钟: ${alarm.title}] ${alarm.prompt}`
			});
			if (!proactive.confirmPlan(alarm)) return { delivered: false, reason: 'replanned' };
			const rawReply = await qqGateway.generateReplyFn({ turn, text: alarm.prompt, channelId: cid, person });
			// Track B: another turn may have changed the window during generation.
			if (!proactive.confirmPlan(alarm)) return { delivered: false, reason: 'replanned' };
			if (!rawReply) return { delivered: false, reason: 'empty_reply' };
			const bubbles = splitIntoBubbles(rawReply, { maxBubbles: isGroup ? 2 : 3 });
			if (bubbles.length === 0) return { delivered: false, reason: 'empty_bubbles' };
			const res = await qqGateway.sendBubbles(cid, targetId, bubbles, {
				chatType: isGroup ? 'group' : 'private',
				confirmTimeline: partial => proactive.confirmPlan(alarm, partial)
			});
			if (res.sentCount > 0) pipeline.finishTurn({
				turnId: turn.turnId, recalledIds: turn.recalled.items.map(m => m.id), replyText: res.sentTexts.join('\n\n')
			});
			return { delivered: res.sentCount > 0, ...res };
		}
	});
	proactive.timeline.mountDesktop(ctx, sessions); // Track B: native rc.5 session/event and tool.execute(args, exec).
	proactive.startLoop(30_000);

	const interjectController = new GroupInterjectController({
		db,
		completeFn: llmComplete,
		router,
		getConfig,
		isConservativeMode: () => metricsAggregator.isConservativeMode(),
		antiBan,
		log
	});
	const regenerateQqReplyFn = llmComplete
		? async ({ originalText, feedback, antiEvasionHint, userText = '', recentContext = '', scene = 'casual_chat' }) => {
			const p = getConfig().persona ?? {};
			const prompt = [
				`你是「${p.name || '小鱼'}」(${String(p.corePrompt || '').slice(0, 140)})，当前场景=${scene}。`,
				`下面这句拟发出的回复命中了去人机味门控（原因：${feedback}）。`,
				antiEvasionHint || '请彻底换掉套话、客套或记账点评腔，只保留松弛直白的日常大白话，紧扣对方说的话重新说。',
				recentContext ? `近期上下文：\n${String(recentContext).slice(0, 280)}` : '',
				userText ? `对方刚发来：${String(userText).slice(0, 240)}` : '',
				`待重写原句：${originalText}`,
				'只输出改写后的最终聊天内容，不要加任何解释：'
			].filter(Boolean).join('\n');
			const res = await llmComplete({
				route: router.selectRoute({ taskType: 'slop_rewrite' }),
				prompt,
				taskType: 'slop_rewrite',
				maxTokens: 280,
				temperature: 0.65,
				timeoutMs: 8000
			});
			return res?.ok ? res.text : '';
		}
		: null;
	qqGateway = new QqGateway({
		db,
		channel,
		antiBan,
		outbox,
		pipeline,
		digester,
		consolidator,
		proactive,
		fishShield,
		groupLearner,
		interjectController,
		capabilities,
		voiceManager,
		stickerStore,
		lifeEngine,
		dataDir,
		isConservativeMode: () => metricsAggregator.isConservativeMode(),
		getConfig,
		saveConfig,
		onGroupName: rememberGroupName,
		blocklistFilePath,
		log,
		generateReplyFn: runQqTurnViaHostAgent,
		regenerateFn: regenerateQqReplyFn
	});

	if (currentConfig.sidecars?.embedAutoStart === true && process.env.FISH_CORE_NO_AUTOSPAWN !== '1') {
		void supervisor.ensureEmbedServer().then((r) => {
			if (r.ok) void embedder.probe();
			else log('warn', `[fish-core] 自动启动向量服务失败: ${r.error}`);
		}).catch((err) => log('warn', `[fish-core] 自动启动向量服务异常: ${err?.message ?? err}`));
	}

	if (currentConfig.qq?.enabled === true) {
		channel.start();
	}
	syncLifeClock();
	syncPresence();

	const vecTimer = setInterval(() => {
		if (!canRunBackground()) return;
		void worker.processBatch({ limit: 16, includeBackfill: true });
	}, 15_000);
	vecTimer.unref?.();

	videoOutings = new VideoOutings({
		db, getConfig, completeFn: llmComplete,
		getAttachments: () => ctx.get?.('attachments'),
		getRoute: () => resolveEffectiveModelOptions(router.selectRoute({ taskType: 'chat', channel: 'dsh', hasImages: true })),
		life: () => ({ ...lifeEngine.loadState(), chatting: liveTurns.size > 0 })
	});
	const learnTimer = setInterval(() => {
		if (!canRunBackground()) return;
		void videoOutings.tick().catch(() => log('warn', '[fish-core] 自主视频本轮已停止'));
		void groupLearner.tickDue().catch((err) => {
			log('warn', `[fish-core] 群聊自动学习周期异常: ${err?.message ?? err}`);
		});
	}, 30_000);
	learnTimer.unref?.();

	const runDailyShieldRescanIfDue = () => {
		try {
			const res = fishShield.runDailyReevaluation({ limit: 1500 });
			if (res && !res.skipped) {
				for (const uid of res.shieldedIds || []) {
					groupLearner?.purgeUser?.(uid);
				}
			}
		} catch (err) {
			log('warn', `[fish-core] 每日防污染历史重扫异常: ${err?.message ?? err}`);
		}
	};

	const maintenanceTimer = setInterval(async () => {
		try {
			if (!canRunBackground()) return;
			groupLearner.flush();
			runDailyShieldRescanIfDue();
			if (canRunBackground('diaryAutoCatchup')) {
				await diaryWriter.ensureDailyDiaries({ ownerId: 'user:master', lookbackDays: 7, dailyHour: 22 });
			}
			if (!canRunBackground()) return;
			const nowTs = Date.now();
			const hour = new Date(nowTs).getHours();
			const today = dateKeyOf(nowTs);
			try { checkRawLogIntegrity(db, { dataDir, dateKey: today }); } catch { /* ignore */ }
			try { affect.expireOldEpisodes({ now: nowTs }); } catch { /* ignore */ }
			if (hour >= 22 && getKv(db, 'maintenance.lastNightlyDate', '') !== today) {
				consolidator.consolidate({ ownerId: 'user:master', includeGroups: true });
				chunkEventLedgerToBlocks(db, { ownerId: 'user:master', scope: 'private', now: nowTs });
				detectAndCrystallizeRituals(db, { ownerId: 'user:master', now: nowTs });
				applyWeeklyGrowth(db, { ownerId: 'user:master', now: nowTs });
				await episodeRollups.rollupDayFromLedger({ ownerId: 'user:master', dateKey: today, completeFn: llmComplete, router });
				if (!canRunBackground()) return;
				episodeRollups.compactHierarchy({ ownerId: 'user:master' });
				metricsAggregator.persistDaily({
					dateKey: today,
					rerankerStatus: kurolaceReranker.status(),
					vectorCoverage: worker.coverage?.()
				});
				setKv(db, 'maintenance.lastNightlyDate', today, nowTs);
			}
			// Track B: reuse the existing idle maintenance clock.
			pipeline.groupSocial.sweep(nowTs, getConfig().groupSocial);
			try { episodeRollups.maintainForgetting(getConfig().forgetting); }
			catch (err) { log('warn', `[fish-core] 选择性归档未完成: ${err.message}`); }
			await pipeline.computeDueBriefs().catch(err => log('warn', `[fish-core] 简报整理失败: ${err.message}`));
			if (canRunBackground('deepLearningAuto')) {
				await deepLearner.tickIfDue({ now: nowTs });
			}
			if (canRunBackground('socialFeedAuto')) {
				await socialFeed.tickIfDue({ now: nowTs });
			}
		} catch (err) {
			log('warn', `[fish-core] 后台周期整理异常: ${err?.message ?? err}`);
		}
	}, 15 * 60_000);
	maintenanceTimer.unref?.();

	const dailyRescanBootTimer = process.env.FISH_CORE_NO_AUTOSPAWN === '1'
		? null
		: setTimeout(() => { if (canRunBackground()) runDailyShieldRescanIfDue(); }, 8_000);
	dailyRescanBootTimer?.unref?.();

	const diaryCatchupBootTimer = process.env.FISH_CORE_NO_AUTOSPAWN === '1'
		? null
		: setTimeout(() => {
			if (canRunBackground('diaryAutoCatchup')) {
				void diaryWriter.ensureDailyDiaries({ ownerId: 'user:master', lookbackDays: 7, dailyHour: 22 }).catch((err) => {
					log('warn', `[fish-core] 开机叙事日记补齐异常: ${err?.message ?? err}`);
				});
			}
			if (canRunBackground('deepLearningAuto')) {
				void deepLearner.catchUpMissedNightly().catch((err) => {
					log('warn', `[fish-core] 开机深度学习补跑异常: ${err?.message ?? err}`);
				});
			}
		}, 12_000);
	diaryCatchupBootTimer?.unref?.();

	// Step 6: Companion Tools & DSH Session Hooks (含全桌面 memewiki 预查兼容 + 伴侣真实 usage 自动入账 + 原生人格创作预设兜底)
	gate.step(STARTUP_STEPS[5]);
	companionToolRegistry = registerCompanionTools(ctx, {
		db, worker, embedder, defineTool, sessions, companionMounts, getConfig, saveConfig,
		proactive, fishShield, groupLearner, capabilities,
		memeWiki, comfyImage, voiceManager, channel, antiBan, socialFeed, videoOutings,
		stickerStore, qqGateway, lifeEngine, affect, sharedSpace, ambientPresence, environmentSense, coplayRituals, coWatch,
		getActiveQqChannelId: () => {
			const id = activeContext()?.channelId;
			return /^(private|group):/.test(id) ? id : '';
		},
		getActiveTurnContext: activeContext
	});

	let unloaded = false;
	let presetUnregister = null;
	let companionPresetUnregister = null;
	let masterPresetUnregister = null;
	const creatorAgentDisposers = new Set();
	void (async () => {
		try {
			const presetsSvc = ctx?.get?.('agentPresets');
			if (presetsSvc && typeof presetsSvc.register === 'function') {
				const existing = await presetsSvc.list?.().catch(() => []);
				const hasMasterCompanion = Array.isArray(existing) && existing.some((p) => (p?.id ?? p?.name) === MASTER_COMPANION_PRESET_ID);
				if (!hasMasterCompanion) {
					const dispMaster = await presetsSvc.register({
						id: MASTER_COMPANION_PRESET_ID,
						name: MASTER_COMPANION_PRESET_NAME,
						description: '主人专属日常陪伴预设：屏蔽编程/终端工具与 coding-agent 提示词，开放联网、只读/读图、日程、文档、展示、待办与提问等基础工具。',
						order: 9,
						plugins: MASTER_COMPANION_PRESET_PLUGINS
					});
					const cleanupMaster = typeof dispMaster === 'function'
						? dispMaster
						: (typeof dispMaster?.dispose === 'function' ? () => dispMaster.dispose() : null);
					if (cleanupMaster) {
						if (unloaded) {
							try { void Promise.resolve(cleanupMaster()).catch(() => {}); } catch { /* ignore */ }
						} else {
							masterPresetUnregister = cleanupMaster;
						}
					}
				}
				const hasCompanion = Array.isArray(existing) && existing.some((p) => (p?.id ?? p?.name) === COMPANION_PRESET_ID);
				if (!hasCompanion) {
					const dispComp = await presetsSvc.register({
						id: COMPANION_PRESET_ID,
						name: COMPANION_PRESET_NAME,
						description: '专属日常陪伴对话预设：屏蔽 DSH 默认编程助手身份提示词，挂载小鱼静态人格与中文关系压缩。',
						order: 10,
						plugins: COMPANION_PRESET_PLUGINS
					});
					const cleanupComp = typeof dispComp === 'function'
						? dispComp
						: (typeof dispComp?.dispose === 'function' ? () => dispComp.dispose() : null);
					if (cleanupComp) {
						if (unloaded) {
							try { void Promise.resolve(cleanupComp()).catch(() => {}); } catch { /* ignore */ }
						} else {
							companionPresetUnregister = cleanupComp;
						}
					}
				}
				const hasCreator = Array.isArray(existing) && existing.some((p) => (p?.id ?? p?.name) === PERSONA_CREATOR_PRESET_ID);
				if (!hasCreator) {
					const disp = await presetsSvc.register({
						id: PERSONA_CREATOR_PRESET_ID,
						name: PERSONA_CREATOR_PRESET_NAME,
						description: '在 DSH 对话中通过互动访谈定制属于你的专属小鱼人格，定稿后直接调用 fish_persona_studio 一键保存并同步。',
						order: 20,
						plugins: [
							{
								id: 'persona',
								name: '@deepseek-ai/dsh-persona',
								config: {
									prefix: PERSONA_CREATOR_AGENT_PRESET_PROMPT,
									complete: true,
									includeRuntimeContext: false
								}
							},
							{
								id: 'optional-working-directory-context',
								name: '@deepseek-ai/dsh-working-directory-context',
								config: { required: false }
							}
						]
					});
					const cleanupFn = typeof disp === 'function'
						? disp
						: (typeof disp?.dispose === 'function' ? () => disp.dispose() : null);
					if (cleanupFn) {
						if (unloaded) {
							try { void Promise.resolve(cleanupFn()).catch(() => {}); } catch { /* ignore */ }
						} else {
							presetUnregister = cleanupFn;
						}
					}
				}
			}
		} catch { /* cordis.patch.yml 已声明为主路径，此处仅做运行时兜底 */ }
	})();

	if (typeof ctx?.on === 'function') {
		const seenUsageKeys = new Set();
		const unsubCompactionStream = ctx.on('llm/stream', (options, next) => {
			try {
				if (options?.purpose === 'compaction' && !rewrittenCompactionCalls.has(options)) {
					const sid = String(options.sessionId ?? '');
					const mount = sid ? companionMounts.get(sid) : null;
					const reg = (!mount && sid) ? sessions.get(sid) : null;
					if (mount || reg) {
						const isGroup = Boolean(mount?.meta?.isGroupSession || String(reg?.channel_id ?? '').startsWith('group:'));
						const cfgNow = getConfig();
						const personaName = String(cfgNow.persona?.name || '小鱼').trim() || '小鱼';
						const speakerName = isGroup ? '群友' : (String(cfgNow.persona?.masterName || '主人').trim() || '主人');
						const relationStage = mount?.getRelationStage?.() || 'close';
						const rewritten = rewriteCompactionStreamOptions(options, { personaName, speakerName, relationStage, isGroup });
						if (rewritten.rewritten && typeof ctx?.llm?.stream === 'function') {
							rewrittenCompactionCalls.add(rewritten.options);
							log('info', `[fish-core] 已将伴侣会话 ${sid} 的宿主压缩切换为中文关系双轨压缩`);
							return ctx.llm.stream(rewritten.options);
						}
					}
				}
			} catch (err) {
				log('warn', `[fish-core] 中文压缩拦截降级放行: ${err?.message ?? err}`);
			}
			return typeof next === 'function' ? next() : undefined;
		}, { global: true, prepend: true });
		if (typeof ctx.effect === 'function' && typeof unsubCompactionStream === 'function') {
			ctx.effect(() => unsubCompactionStream, 'dsh-fish-core: companion-compaction-interceptor');
		}
		const unsubSessionEvent = ctx.on('session/event', (arg1, arg2) => {
			try {
				const { sessionId: evSid, event: evt, data } = parseSessionEventArgs(arg1, arg2);
				if (!evSid) return;
				const mountEntry = companionMounts.get(evSid);
				const regEntry = (!mountEntry && sessions.has(evSid)) ? sessions.get(evSid) : null;
				const isCompactCheckpoint = evt?.type === 'user/message' && (
					data?.source?.kind === 'compact-checkpoint' ||
					data?.message?.source?.kind === 'compact-checkpoint'
				);
				if ((evt?.type === 'compaction/summary' || isCompactCheckpoint) && (mountEntry || regEntry)) {
					const cid = String(mountEntry?.meta?.channelId || regEntry?.channel_id || '');
					armCompactionAnchor(evSid, cid, 2);
					log('info', `[fish-core] 会话 ${evSid} 压缩完成，已启用 2 轮中文语境衔接锚点`);
				}
				if (mountEntry) {
					mountEntry.onSessionEvent?.(evt, data, ctx?.agents?.get?.(evSid) ?? null);
				}
				if (!sessions.has(evSid) && !mountEntry) return;
				if (evt?.type !== 'assistant/message' || !data?.usage || typeof data.usage !== 'object') return;
				const msgKey = `${evSid}:${data.message?.id ?? data.seq ?? evt.seq ?? `${data.turn ?? ''}:${data.usage.inputTokens ?? ''}:${data.usage.outputTokens ?? ''}`}`;
				if (seenUsageKeys.has(msgKey)) return;
				if (seenUsageKeys.size >= 400) {
					seenUsageKeys.delete(seenUsageKeys.values().next().value);
				}
				seenUsageKeys.add(msgKey);
				const model = String(data.message?.source?.model ?? router.selectRoute({ taskType: 'chat' }).model);
				usage.record({ model, taskType: 'chat', usage: data.usage, inputExcludesCache: true });
			} catch { /* ignore */ }
		});
		if (typeof ctx.effect === 'function' && typeof unsubSessionEvent === 'function') {
			ctx.effect(() => unsubSessionEvent, 'dsh-fish-core: session-usage-tracker');
		}
	}

	const attachAgentIfNeeded = (agentCtx, sessionMeta = {}, agentObj = null) => {
		if (!agentCtx) return;
		const sessionId = String(sessionMeta.id ?? sessionMeta.sessionId ?? agentObj?.id ?? agentObj?.session?.id ?? '');
		const presetId = String(
			sessionMeta.agentPreset ??
			sessionMeta.presetId ??
			(agentObj?.session ? ctx.get?.('agentPresets')?.presetForSession?.(agentObj.session) : '') ??
			(agentObj?.ctx ? ctx.get?.('agentPresets')?.composedPreset?.(agentObj.ctx) : '') ??
			agentObj?.session?.header?.meta?.agentPreset ??
			''
		);
		if (presetId === PERSONA_CREATOR_PRESET_ID) {
			if (mountedAgentCtxs.has(agentCtx)) return;
			mountedAgentCtxs.set(agentCtx, { dispose() {} });
			const localDisposers = [];
			const track = (d) => {
				if (typeof d === 'function') localDisposers.push(d);
				else if (typeof d?.dispose === 'function') localDisposers.push(() => d.dispose());
			};
			try {
				track(agentCtx.systemPrompt?.context?.({
					name: 'fish-core:persona-creator-live',
					order: 910,
					interpolate: false,
					text: () => {
						const p = getConfig().persona ?? {};
						return `[当前已启用人格快照] 名称=${p.name || '小鱼'} | 称呼主人=${p.masterName || '主人'} | 模式=${p.styleMode || 'natural'} | 模板=${p.presetId || 'whale_girl'}\n提示：随时可调用 fish_persona_studio 保存或切换模板。`;
					}
				}));
				if (companionToolRegistry?.mode === 'scoped_include') {
					track(companionToolRegistry.authorize({
						agentObj,
						agentCtx,
						sessionId,
						toolNames: ['fish_persona_studio']
					}));
				} else if (typeof agentCtx.tools?.register === 'function') {
					try {
						track(agentCtx.tools.register(createPersonaStudioToolDef({ defineTool, getConfig, saveConfig })));
					} catch { /* 若根作用域已自动继承同名工具则忽略 */ }
				}
			} catch { /* ignore */ }
			const disposeCreator = () => {
				for (const fn of localDisposers.splice(0)) {
					try { fn(); } catch { /* ignore */ }
				}
				creatorAgentDisposers.delete(disposeCreator);
			};
			creatorAgentDisposers.add(disposeCreator);
			if (typeof agentCtx.effect === 'function') {
				try { agentCtx.effect(() => disposeCreator, 'dsh-fish-core: persona-creator-agent'); } catch { /* ignore */ }
			}
			return;
		}

		if (isInternalHostSessionId(sessionId)) return;
		if (isPtcPresetId(presetId)) return;
		let reg = sessionId ? sessions.get(sessionId) : null;
		if (!reg && isFishManagedQqSessionId(sessionId)) return;
		const sessionCwd = String(sessionMeta.cwd ?? agentObj?.session?.header?.cwd ?? agentObj?.session?.header?.meta?.cwd ?? '').trim();
		const wsSpec = resolveWorkspaceSpec();
		const wsRegForAttach = getWorkspaceRegistry();
		const inDedicatedWorkspace = Boolean(
			wsSpec.enabled && wsSpec.autoAttachDesktopSessions &&
			isSessionInDedicatedWorkspace({
				wsReg: wsRegForAttach,
				sessionId,
				sessionCwd,
				dedicatedWorkspaceId,
				dedicatedDir: wsSpec.dir
			})
		);
		const isCompanionPreset = presetId === COMPANION_PRESET_ID || presetId === MASTER_COMPANION_PRESET_ID;
		if (!reg && !sessionMeta.isCompanion && !isCompanionPreset && !inDedicatedWorkspace) return;
		if (!reg && sessionId && (isCompanionPreset || inDedicatedWorkspace)) {
			sessions.register({ sessionId, channelId: `dsh:${sessionId}`, ownerId: 'user:master', presetId: presetId || '' });
			reg = sessions.get(sessionId);
		}

		const speaker = resolveSessionSpeaker(db, {
			sessionId,
			channel: sessionMeta.channel || 'dsh',
			sourceUserId: sessionMeta.userId || '',
			isRegisteredSession: Boolean(reg),
			registeredChannelId: reg?.channel_id ?? '',
			registeredOwnerId: reg?.owner_id ?? ''
		});
		const isGroupSession = speaker.scope === 'group' || String(reg?.channel_id ?? '').startsWith('group:');
		const groupId = speaker.groupId || (isGroupSession ? String(reg?.channel_id ?? '').slice('group:'.length) : '');
		setupCompanionCtx(agentCtx, {
			sessionId,
			channelId: reg?.channel_id ?? '',
			ownerId: speaker.ownerId,
			isGroupSession,
			groupId,
			isMaster: speaker.isMaster,
			agentObj
		});
		if (inDedicatedWorkspace && sessionId) {
			void ensureDedicatedWorkspace().then((ws) => attachSessionToDedicatedWorkspace(ws, sessionId)).catch(() => {});
		}
		if (!isGroupSession && !String(reg?.channel_id ?? '').startsWith('private:') && agentObj?.session) {
			applyCompanionSessionTitle(agentObj, formatCompanionSessionTitle({
				isGroup: false,
				personaName: getConfig().persona?.name || '小鱼'
			}), { onlyIfUntitled: true });
		}
	};

	if (ctx?.agents && typeof ctx.agents.onSessionStart === 'function') {
		ctx.agents.onSessionStart((agentCtx, sessionMeta = {}) => {
			attachAgentIfNeeded(agentCtx, sessionMeta, null);
		});
	}

	if (typeof ctx?.on === 'function') {
		const unsubAgentCreated = ctx.on('agent/created', ({ agent } = {}) => {
			if (!agent?.ctx) return;
			attachAgentIfNeeded(agent.ctx, {
				id: agent.id ?? agent.session?.id ?? '',
				agentPreset: agent.session?.header?.meta?.agentPreset ?? '',
				cwd: agent.session?.header?.cwd ?? agent.session?.header?.meta?.cwd ?? ''
			}, agent);
		});
		const unsubAgentDisposed = ctx.on('agent/disposed', ({ agent } = {}) => {
			const sid = String(agent?.id ?? agent?.session?.id ?? '');
			if (!sid) return;
			companionMounts.get(sid)?.dispose?.();
			companionMounts.delete(sid);
			disposeOwnedAgent(sid);
		});
		if (typeof ctx.effect === 'function') {
			if (typeof unsubAgentCreated === 'function') ctx.effect(() => unsubAgentCreated, 'dsh-fish-core: agent-created');
			if (typeof unsubAgentDisposed === 'function') ctx.effect(() => unsubAgentDisposed, 'dsh-fish-core: agent-disposed');
		}
	}

	if (ctx?.agents && typeof ctx.agents.list === 'function') {
		try {
			for (const liveAgent of ctx.agents.list() || []) {
				if (liveAgent?.ctx) {
					attachAgentIfNeeded(liveAgent.ctx, {
						id: liveAgent.id ?? liveAgent.session?.id ?? '',
						agentPreset: liveAgent.session?.header?.meta?.agentPreset ?? '',
						cwd: liveAgent.session?.header?.cwd ?? liveAgent.session?.header?.meta?.cwd ?? ''
					}, liveAgent);
				}
			}
		} catch { /* ignore */ }
	}

	// 普通桌面会话若未启用完整伴侣上下文，仍提供集成版梗维基秒查注入（替代独立 dsh-memewiki 插件）
	if (ctx?.systemPrompt && typeof ctx.systemPrompt.context === 'function') {
		const registerMemeCtx = () => {
			try {
				return ctx.systemPrompt.context({
					name: 'fish-core:memewiki',
					order: 950,
					interpolate: false,
					text: (context) => {
						try {
							const cfgMw = getConfig().memewiki ?? {};
							if (cfgMw.enabled === false || cfgMw.autoInject === false) return '';
							const session = context?.agent?.session;
							const sid = String(session?.id ?? context?.agent?.id ?? '');
							if (isInternalHostSessionId(sid)) return '';
							const sessionPresetId = String(
								session?.header?.meta?.agentPreset ??
								(session ? ctx.get?.('agentPresets')?.presetForSession?.(session) : '') ??
								(context?.agent?.ctx ? ctx.get?.('agentPresets')?.composedPreset?.(context.agent.ctx) : '') ??
								''
							);
							if (isPtcPresetId(sessionPresetId)) return '';
							if (sid && (companionMounts.has(sid) || sessions.has(sid))) return '';
							const msgText = readLatestUserMessage(session);
							if (!msgText) return '';
							const hit = memeWiki.matchForMessage(msgText, cfgMw);
							return hit.hit ? hit.text : '';
						} catch {
							return '';
						}
					}
				});
			} catch (err) {
				log('warn', `[fish-core] memewiki context 注册跳过: ${err?.message ?? err}`);
				return undefined;
			}
		};
		if (typeof ctx.effect === 'function') {
			ctx.effect(() => {
				const d = registerMemeCtx();
				return typeof d === 'function' ? d : (typeof d?.dispose === 'function' ? () => d.dispose() : undefined);
			}, 'dsh-fish-core: memewiki-context');
		} else {
			registerMemeCtx();
		}
	}

	const safePush = new SafePushAdapter({ db, getConfig, usage });
	const routesHandler = createRoutesHandler({
		db,
		gate,
		getConfig,
		runtimeProfile,
		saveConfig,
		pipeline,
		usage,
		safePush,
		embedder,
		reranker: kurolaceReranker,
		identityStore,
		metrics: metricsAggregator,
		worker,
		channel,
		antiBan,
		outbox,
		qqGateway,
		proactive,
		supervisor,
		fishShield,
		groupLearner,
		interjectController,
		capabilities,
		memeWiki,
		stickerStore,
		comfyImage,
		voiceManager,
		diaryWriter,
		mentorSparring,
		deepLearner,
		socialFeed,
		videoOutings,
		llmComplete,
		lifeEngine,
		affect,
		ambientPresence,
		environmentSense,
		vtsBridge,
		coplayRituals,
		voiceCall,
		coWatch,
		webhookDispatcher,
		soulBus,
		sharedSpace,
		dataDir,
		dbFilePath: databasePath(),
		blocklistFilePath
	});
	gate.ready(routesHandler);
	log('info', `[fish-core] 插件启动就绪：数据库=${dataDir} | 梗百科=${memeWiki.stats().total}条 | QQ=${currentConfig.qq?.enabled ? currentConfig.qq.wsUrl : '未启用'}`);

	ctx?.effect?.(() => () => {
		unloaded = true;
		if (presetUnregister) {
			const fn = presetUnregister;
			presetUnregister = null;
			try { void Promise.resolve(fn()).catch(() => {}); } catch { /* ignore */ }
		}
		if (companionPresetUnregister) {
			const fn = companionPresetUnregister;
			companionPresetUnregister = null;
			try { void Promise.resolve(fn()).catch(() => {}); } catch { /* ignore */ }
		}
		if (masterPresetUnregister) {
			const fn = masterPresetUnregister;
			masterPresetUnregister = null;
			try { void Promise.resolve(fn()).catch(() => {}); } catch { /* ignore */ }
		}
		for (const fn of [...creatorAgentDisposers]) {
			try { fn(); } catch { /* ignore */ }
		}
		for (const [, entry] of companionMounts) {
			try { entry?.dispose?.(); } catch { /* ignore */ }
		}
		companionMounts.clear();
		for (const sid of [...ownedAgentHandles.keys()]) {
			disposeOwnedAgent(sid);
		}
		clearInterval(vecTimer);
		clearInterval(learnTimer);
		videoOutings.dispose();
		clearInterval(maintenanceTimer);
		if (dailyRescanBootTimer) clearTimeout(dailyRescanBootTimer);
		if (diaryCatchupBootTimer) clearTimeout(diaryCatchupBootTimer);
		worker?.stop?.();
		void kurolaceReranker?.dispose?.();
		groupLearner?.flush?.();
		fishShield?.flush?.();
		mentorSparring?.stop?.();
		interjectController?.persist?.();
		ambientPresence?.stopLoop?.();
		webhookDispatcher?.dispose?.();
		vtsBridge?.dispose?.();
		soulBus?.closeAll?.();
		lifeEngine?.stopLoop?.();
		proactive?.stopLoop();
		qqGateway?.stop();
		channel?.stop();
		supervisor?.stopAll();
		memeWiki?.close();
		try { db.close(); } catch { /* 已关闭 */ }
	}, 'dsh-fish-core: teardown');

	return {
		db,
		embedder,
		worker,
		kurolaceReranker,
		identityStore,
		affect,
		router,
		usage,
		pipeline,
		digester,
		consolidator,
		episodeRollups,
		diaryWriter,
		mentorSparring,
		deepLearner,
		socialFeed,
		videoOutings,
		antiBan,
		channel,
		outbox,
		qqGateway,
		proactive,
		supervisor,
		fishShield,
		groupLearner,
		interjectController,
		capabilities,
		qzoneGuard,
		memeWiki,
		stickerStore,
		comfyImage,
		voiceManager,
		lifeEngine,
		ambientPresence,
		environmentSense,
		vtsBridge,
		coplayRituals,
		voiceCall,
		coWatch,
		webhookDispatcher,
		soulBus,
		sharedSpace,
		sessions
	};
}

function createScopedCompanionToolRegistry(defs, { companionMounts = null, sessions = null } = {}) {
	const defMap = new Map(defs.map((d) => [d.name, d]));
	const allDefs = [...defMap.values()];
	const allowedAgentRefs = new WeakMap();
	const allowedSessionIds = new Map();
	const CREATOR_ONLY_SET = new Set(['fish_persona_studio']);

	const resolveAllowed = (scope) => {
		// Unscoped view must expose every definition so DSH conflict checks and tools.restrict({ allow }) know all names.
		if (scope === undefined || scope === null) return 'ALL';
		const scopePreset = String(scope?.session?.header?.meta?.agentPreset ?? '');
		if (isPtcPresetId(scopePreset)) return null;
		const directRef = (typeof scope === 'object' ? allowedAgentRefs.get(scope) : undefined)
			?? (scope?.ctx && typeof scope.ctx === 'object' ? allowedAgentRefs.get(scope.ctx) : undefined);
		if (directRef) return directRef;
		const sid = String(scope?.id ?? scope?.session?.id ?? '');
		if (sid && isInternalHostSessionId(sid)) return null;
		if (sid && allowedSessionIds.has(sid)) return allowedSessionIds.get(sid);
		if (sid && (companionMounts?.has?.(sid) || sessions?.has?.(sid))) return 'ALL';
		if (isCompanionPresetId(scopePreset)) return 'ALL';
		if (scopePreset === PERSONA_CREATOR_PRESET_ID) return CREATOR_ONLY_SET;
		return null;
	};

	const registry = {
		mode: 'scoped_include',
		get(name, scope) {
			const allowed = resolveAllowed(scope);
			if (!allowed) return undefined;
			if (allowed !== 'ALL' && !allowed.has(name)) return undefined;
			return defMap.get(name);
		},
		getAll(scope) {
			const allowed = resolveAllowed(scope);
			if (!allowed) return [];
			if (allowed === 'ALL') return allDefs;
			return allDefs.filter((d) => allowed.has(d.name));
		},
		authorize({ agentObj = null, agentCtx = null, sessionId = '', toolNames = 'ALL' } = {}) {
			const granted = toolNames === 'ALL' ? 'ALL' : new Set(toolNames);
			const sid = String(sessionId || '');
			let disposed = false;
			if (agentObj && typeof agentObj === 'object') allowedAgentRefs.set(agentObj, granted);
			if (agentCtx && typeof agentCtx === 'object') allowedAgentRefs.set(agentCtx, granted);
			if (sid) allowedSessionIds.set(sid, granted);
			return () => {
				if (disposed) return;
				disposed = true;
				if (agentObj && typeof agentObj === 'object' && allowedAgentRefs.get(agentObj) === granted) {
					allowedAgentRefs.delete(agentObj);
				}
				if (agentCtx && typeof agentCtx === 'object' && allowedAgentRefs.get(agentCtx) === granted) {
					allowedAgentRefs.delete(agentCtx);
				}
				if (sid && allowedSessionIds.get(sid) === granted) {
					allowedSessionIds.delete(sid);
				}
			};
		}
	};
	return registry;
}

function registerCompanionTools(ctx, {
	db, worker, embedder, defineTool, sessions = null, companionMounts = null, getConfig, saveConfig,
	proactive, fishShield, groupLearner, capabilities,
	memeWiki, comfyImage, voiceManager, channel, antiBan = null, socialFeed = null, videoOutings = null,
	stickerStore = null, qqGateway = null, lifeEngine = null, affect = null,
	sharedSpace = null, ambientPresence = null, environmentSense = null, coplayRituals = null, coWatch = null,
	getActiveQqChannelId = () => '',
	getActiveTurnContext = () => null
}) {
	if (!ctx?.tools || (typeof ctx.tools.include !== 'function' && typeof ctx.tools.register !== 'function')) return null;

	const canReadTurn = turn => turn?.ownerId && !turn.optOut && (turn.scope === 'private' || (turn.scope === 'group' && turn.groupId));
	const hasMasterContext = turn => turn?.scope === 'private' && turn.ownerId === 'user:master' &&
		turn.isMaster === true && !turn.groupId && !turn.optOut;
	const defs = [
		defineTool({
			name: 'fish_remember',
			description: '记录需要长期记住的事实、偏好、约定或边界；遇到明确纠正旧记忆时传 supersedeTopic。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['content'],
				properties: {
					ownerId: { type: 'string' },
					kind: { type: 'string' },
					content: { type: 'string' },
					keywords: { type: 'string' },
					supersedeTopic: { type: 'string' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const turnCtx = getActiveTurnContext();
				if (turnCtx?.optOut) return formatToolResult({ ok: false, error: '本轮已拒绝记忆写入' });
				const isGroupTurn = turnCtx?.scope === 'group' && turnCtx?.groupId;
				const ownerId = isGroupTurn ? turnCtx.ownerId : String(args?.ownerId || 'user:master');
				const scope = isGroupTurn ? 'group' : 'private';
				const groupId = isGroupTurn ? turnCtx.groupId : '';
				if (turnCtx?.boundary && (mentionsLoop(turnCtx.boundary.topic, args?.content) || isTentativePlan(args?.content, args?.kind))) {
					return formatToolResult({ ok: false, error: '本轮不再跟进这一话题' });
				}
				if (args?.supersedeTopic) {
					const corr = applyCorrection(db, {
						ownerId,
						scope,
						groupId,
						newContent: args.content,
						keywords: args.keywords ?? '',
						supersedeTopic: args.supersedeTopic
					});
					if (corr.ok) worker.enqueueRealtime(corr.id);
					return formatToolResult(corr);
				}
				const res = addMemory(db, {
					ownerId,
					scope,
					groupId,
					kind: args?.kind || 'fact',
					content: args.content,
					keywords: args?.keywords ?? ''
				});
				if (res.id) worker.enqueueRealtime(res.id);
				return formatToolResult(res);
			}
		}),
		defineTool({
			name: 'fish_recall',
			description: '按问题关键词检索当前聊天对象的相关长期记忆。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['query'],
				properties: {
					ownerId: { type: 'string' },
					scope: { type: 'string' },
					groupId: { type: 'string' },
					query: { type: 'string' },
					topK: { type: 'number' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const turnCtx = getActiveTurnContext();
				if (!canReadTurn(turnCtx)) return formatToolResult({ ok: false, error: '缺少可用的对话范围' });
				return formatToolResult(await hybridRecall(db, {
					ownerId: turnCtx.ownerId, scope: turnCtx.scope, groupId: turnCtx.groupId,
					query: args.query,
					embedder,
					topK: Number(args?.topK) || 6
				}));
			}
		}),
		defineTool({
			name: 'fish_forget',
			description: '删除一条指定 ID 的记忆及其向量与线索索引。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['memoryId'],
				properties: { memoryId: { type: 'string' } }
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => formatToolResult(forgetMemory(db, args.memoryId))
		}),
		defineTool({
			name: 'fish_open_loop',
			description: '记一条以后还要跟进的未完结小事或日程提醒。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['topic'],
				properties: {
					ownerId: { type: 'string' },
					topic: { type: 'string' },
					detail: { type: 'string' },
					dueAt: { type: 'number' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const turnCtx = getActiveTurnContext();
				if (turnCtx?.optOut) return formatToolResult({ ok: false, error: '本轮已拒绝记忆写入' });
				if (turnCtx?.boundary) return formatToolResult({ ok: false, error: '本轮不再跟进这一话题' });
				return formatToolResult(addOpenLoop(db, {
					ownerId: args?.ownerId || 'user:master',
					scope: 'private',
					topic: args.topic,
					detail: args?.detail ?? '',
					dueAt: Number(args?.dueAt) || 0
				}));
			}
		}),
		defineTool({
			name: 'fish_working_memory',
			description: '读写常驻工作记忆（Tier 1），用于维护对方稳定偏好（user）或当下关键待办（memory）。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action', 'target'],
				properties: {
					ownerId: { type: 'string' },
					action: { type: 'string' },
					target: { type: 'string' },
					content: { type: 'string' },
					oldText: { type: 'string' },
					importance: { type: 'string' },
					pinned: { type: 'boolean' },
					expectedRevision: { type: 'number' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => formatToolResult(getActiveTurnContext()?.optOut && args?.action !== 'remove'
				? { ok: false, error: '本轮已拒绝记忆写入' }
				: new WorkingMemoryStore(db).mutate(args?.ownerId || 'user:master', args))
		}),
		defineTool({
			name: 'fish_note_search',
			description: '按 Search-Then-Read 搜索 Tier 2 叙事长笔记封面，传 noteId 时可读取指定笔记正文。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				properties: {
					ownerId: { type: 'string' },
					query: { type: 'string' },
					noteId: { type: 'string' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const turnCtx = getActiveTurnContext();
				if (!canReadTurn(turnCtx) || turnCtx.scope !== 'private') {
					return formatToolResult({ ok: false, error: '当前对话不读取私聊笔记或归档' });
				}
				if (args?.noteId) {
					return formatToolResult(readNote(db, { id: args.noteId, ownerId: turnCtx.ownerId, scope: 'private' }));
				}
				return formatToolResult(searchNoteCovers(db, { ownerId: turnCtx.ownerId, scope: 'private', query: args?.query || '' }));
			}
		}),
		defineTool({
			name: 'fish_related',
			description: '按实体名称或 memoryId（四图边：temporal/entity/causal/semantic）做 1-hop 关联记忆查询。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				properties: {
					ownerId: { type: 'string' },
					scope: { type: 'string' },
					groupId: { type: 'string' },
					entity: { type: 'string' },
					memoryId: { type: 'string' },
					edgeType: { type: 'string' },
					limit: { type: 'number' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const turnCtx = getActiveTurnContext();
				if (!canReadTurn(turnCtx)) return formatToolResult({ ok: false, error: '缺少可用的对话范围' });
				const { ownerId, scope, groupId } = turnCtx;
				if (args?.memoryId) {
					return formatToolResult(getMemoryNeighbors(db, {
						memoryId: args.memoryId,
						ownerId,
						scope,
						groupId,
						edgeType: args?.edgeType || '',
						limit: Number(args?.limit) || 8
					}));
				}
				return formatToolResult(findRelatedByEntity(db, {
					ownerId,
					scope,
					groupId,
					entity: args?.entity || '',
					limit: Number(args?.limit) || 8
				}));
			}
		}),
		createTrackBAlarmTool(defineTool, proactive, getActiveTurnContext),
		defineTool({
			name: 'fish_worldbook_add',
			description: '新增一条世界书设定条目（按关键词或常驻触发，支持群/私聊作用域隔离）。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['name', 'content'],
				properties: {
					scope: { type: 'string' },
					name: { type: 'string' },
					keys: { type: 'string' },
					constant: { type: 'boolean' },
					content: { type: 'string' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => formatToolResult(new WorldbookStore(db).addEntry({
				scope: args?.scope || 'global',
				name: args.name,
				keys: args?.keys || '',
				constant: Boolean(args?.constant),
				content: args.content
			}))
		}),
		defineTool({
			name: 'fish_vault_search',
			description: '检索历史归档会话（Vault），按标题或摘要查找曾封存的对话。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				properties: {
					ownerId: { type: 'string' },
					query: { type: 'string' },
					limit: { type: 'number' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const turnCtx = getActiveTurnContext();
				if (!canReadTurn(turnCtx) || turnCtx.scope !== 'private') {
					return formatToolResult({ ok: false, error: '当前对话不读取私聊笔记或归档' });
				}
				return formatToolResult(searchArchives(db, {
					ownerId: turnCtx.ownerId,
					query: args?.query || '',
					limit: Number(args?.limit) || 10
				}));
			}
		}),
		defineTool({
			name: 'fish_shield_bot',
			description: '屏蔽或放行群聊里的其他 AI/QQ 机器人（防止语料污染与双鱼对聊死循环），也支持主人私聊直接管理与查看名单。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action'],
				properties: {
					action: { type: 'string' },
					userId: { type: 'string' },
					groupId: { type: 'string' },
					reason: { type: 'string' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const act = String(args?.action || 'list');
				if (act === 'list') return formatToolResult({ entries: fishShield.listEntries(), stats: fishShield.stats() });
				if (act === 'shield') {
					const out = fishShield.shieldManual(args?.userId, { groupId: args?.groupId || '', reason: args?.reason || '主人通过对话手动屏蔽' });
					if (out.ok) groupLearner?.purgeUser?.(args?.userId);
					return formatToolResult(out);
				}
				if (act === 'whitelist') return formatToolResult(fishShield.whitelistHuman(args?.userId, { reason: args?.reason || '主人通过对话确认为真人' }));
				return formatToolResult(fishShield.unshield(args?.userId, { whitelist: false, reason: args?.reason || '主人解除屏蔽' }));
			}
		}),
		createPersonaStudioToolDef({ defineTool, getConfig, saveConfig }),
		defineTool({
			name: 'fish_qq_action',
			description: '统一调用已适配的 QQ 9.9.19 全量能力（含群打卡、群待办、文件闪传、群相册、个人收藏、语音、表情反应、好友/加群审批与资料状态等）。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action'],
				properties: {
					action: { type: 'string' },
					params: { type: 'object', additionalProperties: true }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				if (args?.action === 'list_capabilities') return formatToolResult(capabilities.listCapabilities());
				return formatToolResult(await capabilities.invoke(args.action, args?.params ?? {}, { isMaster: true }));
			}
		}),
		defineTool({
			name: 'fish_qzone',
			description: '安全操作 QQ 空间（看动态/发说说/点赞/评论），内置每日限额与同动态去重守卫，仅限主人会话触发。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['mode'],
				properties: {
					mode: { type: 'string' },
					content: { type: 'string' },
					params: { type: 'object', additionalProperties: true }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const mode = String(args?.mode || 'list');
				if (mode === 'post') return formatToolResult(await capabilities.qzone.postShuoShuo(args?.content ?? '', args?.params ?? {}, { isMaster: true }));
				if (mode === 'like') return formatToolResult(await capabilities.qzone.likeFeed(args?.params ?? {}, { isMaster: true }));
				if (mode === 'comment') return formatToolResult(await capabilities.qzone.commentFeed(args?.params ?? {}, { isMaster: true }));
				return formatToolResult(await capabilities.qzone.listFeeds(args?.params ?? {}, { isMaster: true }));
			}
		}),
		defineTool({
			name: 'search_meme_wiki',
			description: '查网络梗、缩写、黑话的意思。内置 7,142 条本地词库毫秒级返回。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['query'],
				properties: {
					query: { type: 'string', description: '要查的词（梗名、缩写、黑话）' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const q = String(args?.query ?? '').trim();
				if (!q) return '要查什么？给我一个词。';
				const row = memeWiki?.lookup(q);
				if (!row) return `词库里没收录「${q}」。别硬解释——直接说不知道，或反问一句这什么梗。`;
				const cfgMw = getConfig?.()?.memewiki ?? {};
				const troll = formatTrollGuidance({ trollSwitch: cfgMw.trollSwitch !== false, trollLevel: cfgMw.trollLevel ?? 80 });
				return `${MEME_USAGE_RULE}\n${troll}\n[梗百科]「${row.title}」\n怎么接：${row.usage || ''}\n含义与出处：${row.summary || row.origin || ''}`;
			}
		}),
		defineTool({
			name: 'fish_send_sticker',
			description: '查询、打标签或发送「鲸鱼娘」原创表情包（支持按情绪/场景/标签匹配，并在提供 sendToQqChannelId 时作为 QQ 独立表情气泡发送）。也可检索 QQ 系统表情标签。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action'],
				properties: {
					action: { type: 'string', description: 'list | search | send | tag' },
					id: { type: 'string', description: '表情包 ID（如 whale-happy）' },
					query: { type: 'string', description: '匹配词/情绪/场景标签' },
					tags: { type: 'array', items: { type: 'string' }, description: '标签列表（tag 模式写入用）' },
					emotions: { type: 'array', items: { type: 'string' }, description: '情绪标签列表（tag 模式写入用）' },
					title: { type: 'string', description: '表情标题' },
					sendToQqChannelId: { type: 'string', description: '可选：发送到 QQ 会话（private:UIN 或 group:GID）' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const act = String(args?.action || 'search').toLowerCase();
				if (act === 'list' || act === 'search') {
					const items = act === 'list'
						? stickerStore.list({ query: args?.query || '' })
						: stickerStore.match({ query: args?.query || '', tags: args?.tags || [], limit: 8 }).map((h) => ({ ...h.sticker, score: h.score }));
					const faces = stickerStore.searchQqFaces(args?.query || '', 12);
					return formatToolResult({ ok: true, stats: stickerStore.getStats(), stickers: items, qqFaces: faces });
				}
				if (act === 'tag') {
					if (!args?.id) return formatToolResult({ ok: false, error: 'tag 模式需要提供表情包 id' });
					const updated = stickerStore.updateTags(args.id, {
						title: args.title,
						tags: args.tags,
						emotions: args.emotions
					});
					return formatToolResult({ ok: true, sticker: updated });
				}
				const targetSticker = args?.id
					? stickerStore.getById(args.id)
					: (stickerStore.match({ query: args?.query || '', tags: args?.tags || [], limit: 1 })[0]?.sticker ?? stickerStore.list({ enabledOnly: true })[0] ?? null);
				if (!targetSticker) return formatToolResult({ ok: false, error: '未找到匹配的鲸鱼娘表情包' });
				const img = stickerStore.readImage(targetSticker.id);
				let sentQqMsgId = '';
				if (args?.sendToQqChannelId && img.ok && img.base64) {
					const reason = qqGateway.mediaBlockReason(String(args.sendToQqChannelId), getActiveTurnContext());
					if (reason) return formatToolResult({ ok: false, error: `QQ 暂不可发送：${reason}` });
					const sent = await qqGateway.sendStickerBubble(String(args.sendToQqChannelId), String(args.sendToQqChannelId).replace(/^(?:private:|group:)/, ''), targetSticker, {
						chatType: String(args.sendToQqChannelId).startsWith('group:') ? 'group' : 'private',
						isMaster: true
					});
					sentQqMsgId = sent.msgId || '';
				}
				const slashPath = String(img.filePath || '').replace(/\\/g, '/');
				const md = slashPath ? `![${targetSticker.title}](${slashPath})` : '';
				return `${md}\nid=${targetSticker.id}, title=${targetSticker.title}, tags=${targetSticker.tags.join(',')}${sentQqMsgId ? `, sentQqMsgId=${sentQqMsgId}` : ''}`.trim();
			}
		}),
		defineTool({
			name: 'comfy_generate_image',
			description: '调用本地 ComfyUI (8188, 自动先卸 9881 TTS 显存) 生成图片。小鱼正比/自拍/全身照默认走 krea2；仅 Q 版/表情包/sticker 时走 chibi；特写请省略 whale tail。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['prompt'],
				properties: {
					prompt: { type: 'string' },
					variant: { type: 'string' },
					use_xiaoyu_lora: { type: 'boolean' },
					style: { type: 'string' },
					width: { type: 'number' },
					height: { type: 'number' },
					steps: { type: 'number' },
					seed: { type: 'number' },
					char_lora_weight: { type: 'number' },
					style_lora_weight: { type: 'number' },
					filename_prefix: { type: 'string' },
					sendToQqChannelId: { type: 'string' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const turn = getActiveTurnContext();
				const out = await comfyImage.generate(args ?? {});
				if (!out.ok) return formatToolResult(out);
				const slashPath = String(out.filePath || '').replace(/\\/g, '/');
				let sentQqMsgId = '';
				if (args?.sendToQqChannelId && channel?.send && out.base64) {
					const cid = String(args.sendToQqChannelId);
					const reason = qqGateway.mediaBlockReason(cid, turn);
					if (reason || turn !== getActiveTurnContext()) return formatToolResult({ ok: false, error: `QQ 暂不可发送：${reason || '会话已变化'}` });
					sentQqMsgId = String(await channel.send(cid, [{ type: 'image', data: { file: `base64://${out.base64}` } }]) || '');
					if (!sentQqMsgId.trim()) return formatToolResult({ ok: false, error: 'QQ 未确认送达，请先核对原会话' });
					const [chatType, targetId] = cid.split(':');
					antiBan.recordOutboundSent({ chatType, targetId, bubbleCount: 1, msgId: sentQqMsgId });
				}
				const md = slashPath ? `![小鱼](${slashPath})` : '';
				return `${md}\nvariant=${out.variant}, style=${out.style}, seed=${out.seed}, size=${out.width}x${out.height}${sentQqMsgId ? `, sentQqMsgId=${sentQqMsgId}` : ''}`.trim();
			}
		}),
		defineTool({
			name: 'fish_speak_voice',
			description: '使用本地 Qwen3-TTS (9881) 把简短口语合成为语音（调用前自动尝试释放 8188 显存），可选直接发到指定 QQ 频道（缺省时使用当前活跃 QQ 通道）。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['text'],
				properties: {
					text: { type: 'string' },
					sendToQqChannelId: { type: 'string' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				if (scoreSlop(stripForSpeech(args?.text ?? '').text).hits.some(hit => hit.code === 'S20')) {
					return formatToolResult({ ok: false, error: 'S20：不发送内疚诱导语音' });
				}
				const turn = getActiveTurnContext();
				const rawCid = String(args?.sendToQqChannelId || getActiveQqChannelId() || '').trim();
				const bytes = await voiceManager.synthesize(args?.text ?? '', { truncate: true });
				if (!bytes) return formatToolResult({ ok: false, error: voiceManager.lastError || '语音合成失败' });
				const targetCid = /^\d{5,13}$/.test(rawCid) ? `private:${rawCid}` : rawCid;
				if (targetCid && channel?.send) {
					if (!channel.connected) {
						return formatToolResult({ ok: false, error: 'QQ 未连接（协议通道未就绪）', bytesLength: bytes.length });
					}
					if (antiBan?.isTripped?.()) {
						return formatToolResult({ ok: false, error: 'QQ 防封熔断已触发，已跳过发送语音', bytesLength: bytes.length });
					}
					try {
						const reason = qqGateway.mediaBlockReason(targetCid, turn);
						if (reason || turn !== getActiveTurnContext()) return formatToolResult({ ok: false, error: `QQ 暂不可发送：${reason || '会话已变化'}` });
						const msgId = await channel.send(targetCid, [{ type: 'record', data: { file: `base64://${bytes.toString('base64')}` } }]);
						if (!String(msgId ?? '').trim()) return formatToolResult({ ok: false, error: 'QQ 未确认送达，请先核对原会话' });
						const [kind, tid] = targetCid.split(':');
						antiBan?.recordOutboundSent?.({ chatType: kind === 'group' ? 'group' : 'private', targetId: tid || '', bubbleCount: 1, msgId });
						return formatToolResult({ ok: true, bytesLength: bytes.length, channelId: targetCid, sentQqMsgId: msgId });
					} catch (err) {
						return formatToolResult({ ok: false, error: `QQ 语音发送失败: ${err?.message ?? err}`, bytesLength: bytes.length, channelId: targetCid });
					}
				}
				return formatToolResult({ ok: true, bytesLength: bytes.length });
			}
		}),
		defineTool({
			name: 'fish_read_forward',
			description: '查看 QQ 群聊或私聊里的合并转发聊天记录详情（传 forwardId，或传原消息的 messageId 自动提取内部转发并展开多层对话节点）。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				properties: {
					forwardId: { type: 'string', description: '合并转发段的 id / resid' },
					messageId: { type: 'string', description: '包含合并转发的消息 message_id' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				if (!channel?.connected && typeof channel?.getForwardMessage !== 'function') {
					return formatToolResult({ ok: false, error: 'QQ 通道未连接' });
				}
				let forwardId = String(args?.forwardId ?? '').trim();
				let inlineNodes = null;
				if (!forwardId && args?.messageId) {
					const rawMsg = await channel?.getMessage?.(String(args.messageId).trim());
					if (rawMsg?.message || rawMsg?.raw_message) {
						const segs = Array.isArray(rawMsg.message) ? rawMsg.message : parseCqString(rawMsg.raw_message ?? '');
						const parsed = segmentsToText(segs, { selfId: String(channel?.selfId ?? '') });
						if (parsed.forwards.length > 0) {
							forwardId = parsed.forwards[0].id || '';
							inlineNodes = parsed.forwards[0].content || null;
						}
					}
				}
				if (!forwardId && !inlineNodes) {
					return formatToolResult({ ok: false, error: '未提供有效的 forwardId 或未在该消息中找到合并转发记录' });
				}
				const rawData = inlineNodes || await channel?.getForwardMessage?.(forwardId);
				if (!rawData) {
					return formatToolResult({ ok: false, forwardId, error: '未能从 QQ 客户端拉取到该合并转发记录内容' });
				}
				const formatted = formatForwardNodes(rawData, { selfId: String(channel?.selfId ?? ''), maxNodes: 30, maxChars: 2400 });
				return formatToolResult({
					ok: Boolean(formatted.text),
					forwardId,
					count: formatted.count,
					totalCount: formatted.totalCount,
					content: formatted.text,
					nestedForwardIds: formatted.nestedForwardIds
				});
			}
		}),
		defineTool({
			name: 'fish_social_surf',
			description: '浏览 B 站或抖音。仅 watched_video 可读取主人已授权的近期无声画面观察，限主人私聊。其余结果只有页面文字，不能据此声称看过画面或听过声音。此工具不能发评。action 支持 bili_hot(热门)、bili_search(关键词搜)、bili_watch(指定BV号或链接详情/弹幕/热评)、douyin_hot(抖音热榜)、chrome_browse(读写Chrome标签页，chromeAction 支持 read/navigate/next_video/scroll_comments)、recent_feed(查看刚刷到的热梗)。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action'],
				properties: {
					action: { type: 'string' },
					keyword: { type: 'string' },
					bvid: { type: 'string' },
					url: { type: 'string' },
					category: { type: 'string' },
					order: { type: 'string' },
					page: { type: 'number' },
					limit: { type: 'number' },
					platform: { type: 'string' },
					chromeAction: { type: 'string' },
					absorb: { type: 'boolean', description: '是否在看完后顺便吸收高赞弹幕/热评进网感库（仅主人私聊生效）' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				if (!socialFeed) {
					return formatToolResult({ ok: false, error: 'B 站/抖音冲浪模块未挂载' });
				}
				const turnCtx = getActiveTurnContext();
				const allowAbsorb = hasMasterContext(turnCtx);
				const action = String(args?.action || '').trim();
				if (action === 'watched_video' || action === 'chrome_browse') {
					if (!allowAbsorb) return formatToolResult({ ok: false, error: '只在主人允许记忆的私聊中访问本机视频' });
					if (action === 'watched_video') return formatToolResult(videoOutings?.recent(args.platform) ?? { ok: false });
					if (videoOutings?.sessions.size || videoOutings?.pending.size) return formatToolResult({ ok: false, error: '网页视频已由面板接管，请使用 watched_video 查看最近的观察。' });
				}
				return formatToolResult(await socialFeed.browseForModel(args ?? {}, { allowAbsorb, allowBrowser: allowAbsorb }));
			}
		}),
		defineTool({
			name: 'fish_life_state',
			description: '查询/更新小鱼的仿生生活节律、身体状态（吃饭/休息）、活跃洞察与未散去的情绪余波。action 支持 status | meal | rest | insights | drafts | episodes。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action'],
				properties: {
					action: { type: 'string', description: 'status | meal | rest | insights | drafts | episodes' },
					note: { type: 'string', description: '记录原因/备注（可选）' },
					hours: { type: 'number', description: '休息时长（小时）' },
					ownerId: { type: 'string', description: '对象ID，默认 user:master' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const act = String(args?.action || 'status').toLowerCase();
				const turn = getActiveTurnContext();
				if (['insights', 'episodes', 'drafts'].includes(act) && (!canReadTurn(turn) || turn.scope !== 'private')) {
					return formatToolResult({ ok: true, restricted: true, [act]: [] });
				}
				const ownerId = turn?.ownerId;
				if (act === 'status') {
					return formatToolResult({
						ok: true,
						life: lifeEngine?.status?.() ?? null,
						body: lifeEngine?.bodyEngine?.getState?.() ?? null
					});
				}
				if (act === 'meal') {
					const st = lifeEngine?.bodyEngine?.recordMeal?.({ note: args?.note || '好好吃了一顿' });
					return formatToolResult({ ok: Boolean(st), body: st });
				}
				if (act === 'rest') {
					const st = lifeEngine?.bodyEngine?.recordRest?.({ hours: Number(args?.hours || 7), note: args?.note || '踏实睡了一觉' });
					return formatToolResult({ ok: Boolean(st), body: st });
				}
				if (act === 'insights') {
					return formatToolResult({ ok: true, insights: listActiveInsights(db, { ownerId, scope: 'private', limit: 6 }) });
				}
				if (act === 'drafts') {
					const rows = db.prepare('SELECT id, topic, draft_text, repeat_rate, status, created_at FROM life_draftbox WHERE owner_id = ? ORDER BY created_at DESC LIMIT 8').all(ownerId);
					return formatToolResult({ ok: true, drafts: rows });
				}
				if (act === 'episodes') {
					const eps = affect?.listOpenEpisodes?.(ownerId, 6) ?? [];
					return formatToolResult({ ok: true, episodes: eps });
				}
				return formatToolResult({ ok: false, error: `不支持的 action: ${act}` });
			}
		}),
		defineTool({
			name: 'fish_shared_space',
			description: '管理两人专属内部梗词典、共享手账物件时间线、轻共玩（海龟汤/接龙/选餐）与实时共处感知状态。',
			parameters: {
				type: 'object',
				additionalProperties: false,
				required: ['action'],
				properties: {
					action: { type: 'string', description: 'add_joke | list_jokes | add_artifact | timeline | start_coplay | end_coplay | ambient_status | daily_fortune | deep_talk | turtle_soup_draw | turtle_soup_hint | weather_status | cowatch_status | cowatch_beat' },
					phrase: { type: 'string', description: '内部暗号或梗词条' },
					meaning: { type: 'string', description: '含义说明' },
					title: { type: 'string', description: '共享物件标题' },
					detail: { type: 'string', description: '共享物件详情或共玩总结' },
					kind: { type: 'string', description: 'moment | music | milestone | coplay' },
					gameType: { type: 'string', description: 'turtle_soup | story_relay | pick_helper' },
					ownerId: { type: 'string', description: '对象ID，默认 user:master' }
				}
			},
			output: TEXT_TOOL_OUTPUT,
			execute: async (args) => {
				const act = String(args?.action || 'timeline').toLowerCase();
				const turn = getActiveTurnContext();
				const cfg = getConfig()?.sharedSpace ?? {};
				if (!hasMasterContext(turn) || (args?.ownerId && args.ownerId !== turn.ownerId) || cfg.enabled === false) {
					// 宿主在没有会话时也会探测时间线；返回明确标记的空视图，不读取私域。
					if (act === 'timeline') return formatToolResult({ ok: true, restricted: true, artifacts: [], jokes: [] });
					return formatToolResult({ ok: false, error: '只在允许记忆的主人私聊中使用专属空间' });
				}
				const ownerId = turn.ownerId;
				if (cfg.insideJokesEnabled === false && ['add_joke', 'list_jokes'].includes(act)) return formatToolResult({ ok: false, error: '暗号已关闭' });
				if (cfg.coplayEnabled === false && ['start_coplay', 'end_coplay', 'turtle_soup_draw', 'turtle_soup_hint', 'deep_talk', 'daily_fortune'].includes(act)) return formatToolResult({ ok: false, error: '共玩已关闭' });
				if (act === 'ambient_status') {
					return formatToolResult(ambientPresence?.status?.() ?? { ok: true, enabled: false });
				}
				if (act === 'weather_status') {
					return formatToolResult(environmentSense?.status?.() ?? { ok: true, enabled: false });
				}
				if (act === 'daily_fortune') {
					return formatToolResult(coplayRituals?.drawDailyFortune({ ownerId, saveToArtifacts: true }) ?? { ok: false, error: '每日签未挂载' });
				}
				if (act === 'deep_talk') {
					return formatToolResult(coplayRituals?.drawDeepTalk({ ownerId }) ?? { ok: false, error: '问答卡未挂载' });
				}
				if (act === 'turtle_soup_draw') {
					return formatToolResult(coplayRituals?.drawTurtleSoup({ ownerId }) ?? { ok: false, error: '海龟汤题库未挂载' });
				}
				if (act === 'turtle_soup_hint') {
					return formatToolResult(coplayRituals?.revealTurtleSoupHint({ ownerId }) ?? { ok: false, error: '海龟汤题库未挂载' });
				}
				if (act === 'cowatch_status') {
					return formatToolResult(coWatch?.status?.() ?? { ok: true, active: null });
				}
				if (act === 'cowatch_beat') {
					return formatToolResult(coWatch?.addReactionBeat({ note: args?.detail || args?.title || '', ownerId }) ?? { ok: false, error: '共赏引擎未挂载' });
				}
				if (!sharedSpace) return formatToolResult({ ok: false, error: '共享空间模块未挂载' });
				if (act === 'add_joke') return formatToolResult(sharedSpace.addInsideJoke({ ownerId, phrase: args?.phrase, meaning: args?.meaning }));
				if (act === 'list_jokes') return formatToolResult({ ok: true, jokes: sharedSpace.listInsideJokes({ ownerId }) });
				if (act === 'add_artifact') return formatToolResult(sharedSpace.addArtifact({ ownerId, kind: args?.kind || 'moment', title: args?.title, detail: args?.detail }));
				if (act === 'timeline') return formatToolResult({ ok: true, artifacts: sharedSpace.listArtifacts({ ownerId }), jokes: cfg.insideJokesEnabled === false ? [] : sharedSpace.listInsideJokes({ ownerId, limit: 8 }) });
				if (act === 'start_coplay') return formatToolResult(sharedSpace.startCoplay({ ownerId, gameType: args?.gameType || 'turtle_soup', customTopic: args?.title || '' }));
				if (act === 'end_coplay') return formatToolResult(sharedSpace.endCoplay({ ownerId, channelId: 'dsh:main', summary: args?.detail || '' }));
				return formatToolResult({ ok: false, error: `不支持的 action: ${act}` });
			}
		})
	];

	if (typeof ctx.tools.include === 'function') {
		const scopedRegistry = createScopedCompanionToolRegistry(defs, { companionMounts, sessions });
		if (typeof ctx.effect === 'function') {
			ctx.effect(() => {
				const unreg = ctx.tools.include(scopedRegistry);
				return typeof unreg === 'function' ? unreg : (typeof unreg?.dispose === 'function' ? () => unreg.dispose() : undefined);
			}, 'dsh-fish-core: scoped-companion-tools');
		} else {
			ctx.tools.include(scopedRegistry);
		}
		return scopedRegistry;
	}

	for (const def of defs) {
		if (typeof ctx.effect === 'function') {
			ctx.effect(() => {
				const unreg = ctx.tools.register(def);
				return typeof unreg === 'function' ? unreg : (typeof unreg?.dispose === 'function' ? () => unreg.dispose() : undefined);
			}, `dsh-fish-core: tool:${def.name}`);
		} else {
			ctx.tools.register(def);
		}
	}
	return null;
}

function createPersonaStudioToolDef({ defineTool, getConfig, saveConfig }) {
	return defineTool({
		name: 'fish_persona_studio',
		description: '查看或切换伴侣人格模板（内置默认鲸鱼娘/文言/元气搭子），或开关「人格模式」来和主人一起创作属于自己的鱼。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['action'],
			properties: {
				action: { type: 'string' },
				templateId: { type: 'string' },
				creatorMode: { type: 'boolean' },
				creatorPrompt: { type: 'string' },
				name: { type: 'string' },
				masterName: { type: 'string' },
				styleMode: { type: 'string' },
				corePrompt: { type: 'string' },
				voiceRules: { type: 'string' },
				forbiddenTopics: { type: 'string' }
			}
		},
		output: TEXT_TOOL_OUTPUT,
		execute: async (args) => {
			const act = String(args?.action || 'status');
			const cur = getConfig().persona ?? {};
			if (act === 'status') {
				return formatToolResult({ ok: true, persona: cur, templateCount: PERSONA_TEMPLATES.length });
			}
			if (act === 'list_templates') {
				return formatToolResult({
					ok: true,
					templates: PERSONA_TEMPLATES.map((t) => ({ id: t.id, title: t.title, badge: t.badge, species: t.species, tagline: t.tagline }))
				});
			}
			if (act === 'get_creator_prompt') {
				return formatToolResult({ ok: true, creatorPrompt: PERSONA_CREATOR_SYSTEM_PROMPT });
			}
			if (act === 'toggle_creator_mode') {
				const enabled = args?.creatorMode !== undefined ? Boolean(args.creatorMode) : !Boolean(cur.creatorMode);
				const next = saveConfig({ persona: { creatorMode: enabled, creatorPrompt: args?.creatorPrompt ?? cur.creatorPrompt ?? '' } });
				return formatToolResult({ ok: true, creatorMode: next.persona.creatorMode });
			}
			if (act === 'reset_default') {
				const next = saveConfig({ persona: { ...DEFAULT_WHALE_GIRL_PERSONA } });
				return formatToolResult({ ok: true, persona: next.persona });
			}
			if (act === 'apply_template') {
				const tpl = getPersonaTemplate(args?.templateId);
				if (!tpl) return formatToolResult({ ok: false, error: `未知模板: ${args?.templateId}` });
				const next = saveConfig({ persona: { ...tpl.persona, creatorMode: false } });
				return formatToolResult({ ok: true, applied: tpl.id, persona: next.persona });
			}
			if (act === 'apply_custom') {
				const patch = { creatorMode: false, presetId: 'custom_forged' };
				if (args?.name) patch.name = String(args.name).trim().slice(0, 24);
				if (args?.masterName) patch.masterName = String(args.masterName).trim().slice(0, 16);
				if (['natural', 'wenyan', 'cat_fewshot'].includes(args?.styleMode)) patch.styleMode = args.styleMode;
				if (args?.corePrompt) patch.corePrompt = String(args.corePrompt).trim().slice(0, 950);
				if (args?.voiceRules) patch.voiceRules = String(args.voiceRules).trim().slice(0, 240);
				if (args?.forbiddenTopics !== undefined) patch.forbiddenTopics = String(args.forbiddenTopics).trim().slice(0, 200);
				const next = saveConfig({ persona: patch });
				return formatToolResult({ ok: true, persona: next.persona });
			}
			return formatToolResult({ ok: false, error: `不支持的 action: ${act}` });
		}
	});
}

// Track B: the existing tool name and QQ arguments remain valid.
function createTrackBAlarmTool(defineTool, proactive, getTurn) {
	return defineTool({
		name: 'fish_schedule_alarm',
		description: '预约提醒，传 intent 或 prompt。明确选择 private:号码、group:群号 或 dsh:current（当前桌面会话）。时间窗用毫秒时间戳，角度依次为低落、轻快。桌面要由客户端拉取，enabled=false 时调度关闭，不能承诺送达。',
		parameters: {
			type: 'object', additionalProperties: false, required: ['title', 'channelId'],
			properties: {
				ownerId: { type: 'string' }, channelId: { type: 'string' }, title: { type: 'string' },
				intent: { type: 'string' }, prompt: { type: 'string' }, loopId: { type: 'string' },
				angles: { type: 'array', items: { type: 'string' } }, kind: { type: 'string', enum: ['once', 'daily', 'interval'] },
				windowStart: { type: 'integer' }, windowEnd: { type: 'integer' }, delaySeconds: { type: 'number' },
				intervalMs: { type: 'integer' }, jitterMs: { type: 'integer' }
			}
		},
		output: TEXT_TOOL_OUTPUT,
		execute: async (args = {}, exec) => {
			const desktop = String(args.channelId).startsWith('dsh:');
			const ctx = desktop && exec?.agent ? proactive.timeline.desktopTurn(exec.agent) : getTurn();
			if (!args.channelId || !(args.intent || args.prompt) || ctx?.optOut || ctx?.isMaster === false || ctx?.scope === 'group') {
				return formatToolResult({ ok: false, error: '请在可记录的主人私聊中明确指定提醒内容与目标频道' });
			}
			const channelId = args.channelId === 'dsh:current' ? ctx?.channelId : args.channelId;
			if (desktop && (!ctx?.isMaster || !ctx.channelId?.startsWith('dsh:') ||
				channelId !== ctx.channelId || (args.ownerId ?? ctx.ownerId) !== ctx.ownerId)) {
				return formatToolResult({ ok: false, error: '桌面提醒仅限主人当前会话，使用 dsh:current' });
			}
			const result = proactive.scheduleAlarm({ ...args, channelId, intent: args.intent ?? args.prompt,
				nextAt: proactive.now() + Math.round(Math.max(5, Number(args.delaySeconds) || 60) * 1000), jitterMs: args.jitterMs ?? 30_000 });
			return formatToolResult({ ok: Boolean(result.id), ...result });
		}
	});
}
