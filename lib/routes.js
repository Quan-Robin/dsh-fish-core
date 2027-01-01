/**
 * routes.js —— /api/plugins/fish-core/* 本地观测与控制接口。
 *
 * 安全不变量：
 * - 绝不通过任何 API 吐出 SnowLuma accessToken 明文；
 * - 保存 /qq/config 时验证 QQ 号格式，且未传入的 privateAllowList / allFriends 字段必须保留原值不清空；
 * - 删除/纠错记忆必须走 store.js 事务级联接口。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
	MEMORY_TIERS,
	addMemory,
	addOpenLoop,
	applyCorrection,
	buildInspectorFilterSql,
	bulkMemories,
	countInspectorTiers,
	defaultImportanceFor,
	editMemory,
	forgetMemory,
	forgetPerson,
	listOpenLoops,
	listScopedMemories,
	rebalanceMemoryTiers,
	resolveOpenLoop,
	restoreMemory,
	tierToImportance
} from './memory/store.js';
import { bumpVecGeneration, ensureMasterPerson, getKv, readVecMeta, withTransaction } from './memory/db.js';
import { cancelPersonDigests } from './memory/open-loops.js';
import { replyScope } from './expression/repetition.js';
import { debugHybridRecall } from './retrieval/recall.js';
import { resolvePreset } from './retrieval/embedder.js';
import { WorkingMemoryStore } from './memory/runtime.js';
import { getSynapticStats, purgeCognitionForOwner, revokeCognitionForAtomIds } from './cognition/synaptic-tag.js';
import { getEvcTelemetry } from './cognition/evc-governor.js';
import { applyDreamProposal, generateDreamProposals, listDreamProposals, rejectDreamProposal, undoDreamProposal } from './memory/dream-proposals.js';
import { addNote, archiveNote, readNote, searchNoteCovers } from './memory/notes.js';
import { findRelatedByEntity, listTopEntities } from './memory/entities.js';
import { backfillGraphEdges, getMemoryNeighbors, graphStats } from './memory/graph.js';
import { captureToMemory, TurnReceiptStore } from './memory/receipts.js';
import { exportBackupSnapshot, importBackupSnapshot } from './memory/backup.js';
import { exportFullBackup, importFullBackup, inspectFullBackup } from './memory/full-backup.js';
import { evaluateConsolidationMeta, readMemoryTOC } from './memory/sleep-compute.js';
import { readCardMarginDiff } from './life/card-edition.js';
import { WorldbookStore } from './memory/worldbook.js';
import { SlangStore } from './dialogue/life-loop.js';
import { listSlangBatches, rollbackSlangBatch } from './dialogue/batch-learner.js';
import { checkRawLogIntegrity, rebuildLedgerFromRawLogs } from './memory/raw-log.js';
import { listActiveInsights, distillInsights, refuteInsight } from './memory/insights.js';
import { replayDay } from './life/replay.js';
import { handlePrivateDiaryInquiry } from './life/private.js';
import { SHARE_FEEDBACK_KV, recordShareFeedback } from './life/draftbox.js';
import { BodyEngine } from './persona/body.js';
import { isLoopbackHost } from './dialogue/mentor-sparring.js';
import { archiveSession, purgeArchive, restoreArchive, searchArchives } from './memory/vault.js';
import { syncGroupBlocklistFile } from './channels/anti-ban.js';
import { detectSystemProxy } from './channels/media-fetch.js';
import { normalizeInterjectConfig } from './channels/interject-controller.js';
import { importFishSoulData } from './memory/import-fish-soul.js';
import { detectPlatform } from './host/platform.js';
import { buildInstallPrompts, recommendMultimodalModels, scanSystemHardware } from './host/hardware.js';
import { DEFAULT_CONFIG, isHibernating, resolveDataDir, resolveRuntimeProfileFlags } from './host/config.js';
import { computeMoodPct, listPersonEdges, moodTierOf, reconcilePersonRelation, setPersonMood, upsertPersonEdge } from './affect/engine.js';
import {
	ATTACHMENT_STYLES,
	PERSON_EDGE_KINDS,
	RELATION_ROLES,
	RELATION_STAGES,
	VALID_RELATION_STAGES,
	getStageMeta,
	normalizeAttachmentStyle,
	normalizeRelationRole
} from './affect/relations.js';
import { EntrainmentEngine, PersonDialectStore } from './expression/entrainment.js';
import { runLegacyDataUpgrade } from './memory/legacy-upgrade.js';
import { PersonaIdentityStore } from './persona/identity.js';
import { ensureSelfEntity } from './persona/inner-life.js';
import { MetricsAggregator } from './eval/metrics.js';
import { buildStaticPersona } from './scene/compiler.js';
import { parseLlmJson } from './models/llm-caller.js';
import { parseSenseVoiceTags } from './media/paralinguistic.js';
import { renderPetOverlayHtml } from './embodiment/overlay-html.js';
import { renderVoiceCallHtml } from './embodiment/voice-call-html.js';
import { exportSoulCapsule, importSoulCapsule, inspectSoulCapsule } from './social/soul-capsule.js';
import {
	applyUserInfluenceFork,
	buildRoomSnapshot,
	getPursuitWithSteps,
	listGrowthMilestones,
	listLatentTraits,
	listPursuits,
	recordGrowthMilestone
} from './life/pursuits.js';
import {
	applyReplyGovernanceAction,
	explainTurnReply,
	setMemoryPolicy
} from './memory/policy-gate.js';
import {
	listUpcomingFadeMemories,
	setMemoryImmortal
} from './memory/temporal-forgetting.js';
import {
	COMPANION_ARCHETYPES,
	getRelationshipProfile,
	setCompanionArchetype
} from './affect/engine.js';
import { GENTLE_MODE_KV, isGentleModeActive } from './dialogue/natural-tuning.js';
import { setKv } from './memory/db.js';
import { FishSlotManager } from './persona/fish-slots.js';
import { applyLifecycle, lifecycleSnapshots, planLifecycle } from './persona/lifecycle.js';
import { loadCheckupBaseline, runPersonaCheckup } from './models/persona-checkup.js';
import { buildRelationshipChronicle, renderKeepsakeCardHtml, renderKeepsakeCardSvg } from './social/keepsake.js';
import { applyCcv3Import, exportPersonaToCcv3, exportPersonaToCcv3Png, parseCcv3Payload } from './persona/ccv3-codec.js';
import {
	DEFAULT_WHALE_GIRL_PERSONA,
	PERSONA_CREATOR_SYSTEM_PROMPT,
	PERSONA_TEMPLATES,
	buildPersonaForgePrompt,
	forgePersonaFallback,
	parsePersonaForgeResult
} from './persona/presets.js';

function readJsonBody(req, maxBytes = 256 * 1024) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > maxBytes) {
				reject(new Error('请求体过大'));
				req.destroy?.();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			const raw = Buffer.concat(chunks).toString('utf8').trim();
			if (!raw) return resolve({});
			try {
				resolve(JSON.parse(raw));
			} catch {
				reject(new Error('JSON 格式错误'));
			}
		});
		req.on('error', reject);
	});
}

function sendJson(res, statusCode, body) {
	res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
	res.end(JSON.stringify(body));
}

// 挂载点要求宿主认证。旧版宿主没有转交 Peer 时，进一步限定为本机同源的主人面板，
// 不把 URL、正文的 isMaster 或代理转发的地址当身份凭证。
function privateRoomPanel(req, gate, db) {
	const h = req.headers || {};
	const address = String(req.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
	if (gate?.state?.phase !== 'ready' || !address || !isLoopbackHost(address) ||
		h['x-fish-room-panel'] !== '1' || h['sec-fetch-site'] !== 'same-origin' ||
		Object.keys(h).some(k => /^(?:forwarded|x-forwarded-.+|x-real-ip)$/iu.test(k))) return false;
	try {
		const host = new URL((req.socket.encrypted ? 'https://' : 'http://') + h.host);
		if (host.host !== h.host || !isLoopbackHost(host.hostname) ||
			(h.origin && h.origin !== host.origin) || (req.socket.localPort && Number(host.port || (req.socket.encrypted ? 443 : 80)) !== req.socket.localPort)) return false;
	} catch { return false; }
	for (const identity of [req.peer, req.auth]) {
		if (identity != null && (identity.isMaster !== true || (identity.ownerId && identity.ownerId !== 'user:master') ||
			(identity.scope && identity.scope !== 'private') || identity.groupId)) return false;
	}
	return Boolean(db?.prepare("SELECT 1 FROM person WHERE canonical_id = 'master' AND is_master = 1").get());
}

function roomReview(db, cfg, now) {
	const lastAt = db.prepare("SELECT updated_at FROM cognitive_briefs WHERE owner_id = 'user:master' AND updated_at <= ?").get(now)?.updated_at;
	if (cfg.sleepCompute?.enabled === false) return { enabled:false };
	const meta = evaluateConsolidationMeta(db, { now });
	const count = action => meta.proposals.filter(p => p.action === action).length;
	return { enabled:true, lastAt:lastAt || null, quiet:meta.quiet,
		feedback:count('keep_verbatim'), impressions:count('abstract_revisable'),
		pending:meta.decisions.filter(d => d.action === 'reopen').length,
		archive:meta.decisions.filter(d => d.action === 'archive_low_utility').length,
		directory:readMemoryTOC(db, { now, limit:4 }) };
}

const COGNITIVE_SECTIONS = ['relationalIntegrity', 'forgetting', 'groupSocial'];
const SAFE_CONFIG_SECTIONS = [
	...COGNITIVE_SECTIONS,
	'persona', 'tools', 'models', 'embedding', 'reranker', 'memory', 'worldbook',
	'learning', 'proactive', 'timeline', 'sleepCompute', 'cerebellum', 'antislopRadar', 'expression', 'mentor', 'qzone', 'sidecars', 'memewiki', 'network', 'media', 'life',
	'presence', 'sharedSpace', 'eventBus', 'embodiment', 'voiceCall', 'coWatch', 'cognitionLoop',
	'ui', 'safePush', 'syncWebdav', 'runtime', 'budget', 'hibernation'
];
const MIME_BY_EXT = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp'
};

function stripKeys(obj, keys) {
	const out = { ...(obj && typeof obj === 'object' ? obj : {}) };
	for (const k of keys) delete out[k];
	return out;
}

function sanitizeConfigForClient(cfg) {
	const src = cfg && typeof cfg === 'object' ? cfg : {};
	const qq = stripKeys(src.qq, ['accessToken', 'officialClientSecret', 'backupAccessToken']);
	qq.hasOfficialSecret = Boolean(src.qq?.officialClientSecret);
	qq.hasBackupToken = Boolean(src.qq?.backupAccessToken);
	qq.hasAccessToken = Boolean(src.qq?.accessToken);
	const embedding = stripKeys(src.embedding, ['apiKey']);
	embedding.hasApiKey = Boolean(src.embedding?.apiKey);
	const rerankerCfg = stripKeys(src.reranker, ['apiKey']);
	rerankerCfg.hasApiKey = Boolean(src.reranker?.apiKey);
	const rawMedia = src.media && typeof src.media === 'object' ? src.media : {};
	const voice = stripKeys(rawMedia.voice, ['ttsApiKey', 'sttApiKey']);
	voice.hasTtsApiKey = Boolean(rawMedia.voice?.ttsApiKey);
	voice.hasSttApiKey = Boolean(rawMedia.voice?.sttApiKey);
	const mentor = stripKeys(src.mentor, ['geminiApiKey', 'claudeApiKey', 'openaiApiKey']);
	mentor.hasGeminiApiKey = Boolean(src.mentor?.geminiApiKey);
	mentor.hasClaudeApiKey = Boolean(src.mentor?.claudeApiKey);
	mentor.hasOpenaiApiKey = Boolean(src.mentor?.openaiApiKey);
	const rawSafePush = src.safePush && typeof src.safePush === 'object' ? src.safePush : {};
	const tgPush = stripKeys(rawSafePush.telegram, ['botToken']);
	tgPush.hasBotToken = Boolean(rawSafePush.telegram?.botToken);
	const barkPush = stripKeys(rawSafePush.bark, ['deviceKey']);
	barkPush.hasDeviceKey = Boolean(rawSafePush.bark?.deviceKey);
	const ntfyPush = stripKeys(rawSafePush.ntfy, ['token']);
	ntfyPush.hasToken = Boolean(rawSafePush.ntfy?.token);
	const safePush = {
		...rawSafePush,
		desktop: { ...(rawSafePush.desktop || {}) },
		telegram: tgPush,
		bark: barkPush,
		ntfy: ntfyPush
	};
	const syncWebdav = stripKeys(src.syncWebdav, ['password']);
	syncWebdav.hasPassword = Boolean(src.syncWebdav?.password);
	return {
		persona: { ...(src.persona || {}) },
		tools: { ...(src.tools || {}) },
		models: { ...(src.models || {}) },
		embedding,
		reranker: rerankerCfg,
		memory: { ...(src.memory || {}) },
		worldbook: { ...(src.worldbook || {}) },
		qq,
		learning: { ...(src.learning || {}) },
		proactive: { ...(src.proactive || {}) },
		timeline: { ...(src.timeline || {}) },
		sleepCompute: { ...(src.sleepCompute || {}) },
		cerebellum: { ...(src.cerebellum || {}) },
		antislopRadar: { ...(src.antislopRadar || {}) },
		expression: { ...(src.expression || {}) },
		mentor,
		qzone: { ...(src.qzone || {}) },
		sidecars: { ...(src.sidecars || {}) },
		memewiki: { ...(src.memewiki || {}) },
		network: { ...(src.network || {}) },
		life: { ...(src.life || {}) },
		presence: { ...(src.presence || {}) },
		sharedSpace: { ...(src.sharedSpace || {}) },
		eventBus: { ...(src.eventBus || {}) },
		embodiment: { ...(src.embodiment || {}) },
		voiceCall: { ...(src.voiceCall || {}) },
		coWatch: { ...(src.coWatch || {}) },
		runtime: { ...(src.runtime || {}) },
		budget: { ...(src.budget || {}) },
		hibernation: { ...(src.hibernation || {}) },
		ui: { ...(src.ui || {}) },
		safePush,
		syncWebdav,
		cognitionLoop: { ...(src.cognitionLoop || {}) },
		...Object.fromEntries(COGNITIVE_SECTIONS.map(section => [section, Object.fromEntries(
			Object.keys(DEFAULT_CONFIG[section]).map(key => [key, src[section]?.[key] ?? DEFAULT_CONFIG[section][key]])
		)])),
		media: {
			...rawMedia,
			comfy: { ...(rawMedia.comfy || {}) },
			voice,
			stickers: { ...(rawMedia.stickers || {}) }
		}
	};
}

function normalizeQqList(list) {
	const out = [];
	for (const item of list) {
		const cleaned = String(item ?? '').trim().replace(/^(?:private:|group:|user:)/, '');
		if (!/^\d{5,13}$/.test(cleaned)) {
			return { ok: false, error: `非法 QQ 号: ${item}` };
		}
		if (!out.includes(cleaned)) out.push(cleaned);
	}
	return { ok: true, value: out };
}

// Legacy installations may have a complete history but no wizard flag.
function establishedIdentity(db, cfg) {
	if (cfg?.ui?.onboardingCompleted) return true;
	const persona = cfg?.persona ?? {};
	if (['presetId','name','masterName','voiceRules','corePrompt','creatorPrompt'].some(
		key => persona[key] && persona[key] !== DEFAULT_CONFIG.persona[key])) return true;
	if (!db) return false;
	return Boolean(db.prepare(`SELECT 1 WHERE
		EXISTS (SELECT 1 FROM event_ledger WHERE owner_id='user:master')
		OR EXISTS (SELECT 1 FROM memory_atoms WHERE owner_id='user:master')
		OR EXISTS (SELECT 1 FROM relation_events WHERE owner_id='user:master')
		OR EXISTS (SELECT 1 FROM growth_milestones WHERE owner_id='user:master' AND kind='first_meet')
		OR EXISTS (SELECT 1 FROM relation_ledger WHERE owner_id='user:master'
			AND NOT ((stage='close' AND affinity=0.85 AND trust=0.9)
				OR (stage='stranger' AND affinity=0.15 AND trust=0.2)))`).get());
}

/** 创建挂载于 apiGate.ready() 下游的路由分发器。 */
export function createRoutesHandler({
	db,
	gate,
	getConfig,
	runtimeProfile = () => resolveRuntimeProfileFlags(getConfig()),
	saveConfig,
	pipeline,
	usage,
	embedder,
	reranker = null,
	identityStore = null,
	metrics = null,
	worker,
	channel,
	antiBan,
	outbox,
	qqGateway,
	proactive = null,
	supervisor = null,
	fishShield = null,
	groupLearner = null,
	interjectController = null,
	capabilities = null,
	memeWiki = null,
	stickerStore = null,
	comfyImage = null,
	voiceManager = null,
	diaryWriter = null,
	mentorSparring = null,
	deepLearner = null,
	socialFeed = null,
	videoOutings = null,
	llmComplete = null,
	lifeEngine = null,
	affect = null,
	ambientPresence = null,
	environmentSense = null,
	vtsBridge = null,
	coplayRituals = null,
	voiceCall = null,
	coWatch = null,
	webhookDispatcher = null,
	soulBus = null,
	sharedSpace = null,
	safePush = null,
	worldbook = null,
	dataDir = '',
	dbFilePath = '',
	blocklistFilePath = ''
}) {
	const quarantineDir = dataDir ? join(dataDir, 'quarantine') : undefined;
	return async (req, res, subPath) => {
		const method = String(req?.method ?? 'GET').toUpperCase();
		const urlObj = new URL(String(req?.url ?? '/'), 'http://127.0.0.1');
		const cleanPath = subPath || '/';

		if (method === 'GET' && cleanPath === '/ui/panel.css') {
			const cssUrl = new URL('./panel.css', import.meta.url);
			if (!existsSync(cssUrl)) {
				return sendJson(res, 404, { ok: false, error: 'panel.css 未找到' });
			}
			res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-cache' });
			res.end(readFileSync(cssUrl, 'utf8'));
			return;
		}

		if (method === 'GET' && cleanPath === '/config') {
			const cfg = getConfig();
			return sendJson(res, 200, { ok: true, config: sanitizeConfigForClient(cfg), identityEstablished: establishedIdentity(db, cfg) });
		}

		if (method === 'POST' && cleanPath === '/config') {
			const body = await readJsonBody(req);
			const cur = getConfig() || {};
			const patch = {};
			for (const sec of SAFE_CONFIG_SECTIONS) {
				const incoming = body?.[sec];
				if (COGNITIVE_SECTIONS.includes(sec) && Object.hasOwn(body ?? {}, sec)) {
					const defaults = DEFAULT_CONFIG[sec];
					if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming) ||
						Object.entries(incoming).some(([k, v]) => !Object.hasOwn(defaults, k) || typeof v !== typeof defaults[k])) {
						return sendJson(res, 400, { ok: false, error: `${sec} 配置字段或类型不正确` });
					}
				}
				if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) continue;
				if (sec === 'media') {
					const curMedia = cur.media || {};
					const nextMedia = { ...curMedia };
					if (incoming.comfy && typeof incoming.comfy === 'object') {
						nextMedia.comfy = { ...(curMedia.comfy || {}), ...incoming.comfy };
					}
					if (incoming.voice && typeof incoming.voice === 'object') {
						const cleanVoice = stripKeys(incoming.voice, ['ttsApiKey', 'sttApiKey', 'hasTtsApiKey', 'hasSttApiKey']);
						nextMedia.voice = { ...(curMedia.voice || {}), ...cleanVoice };
					}
					if (incoming.stickers && typeof incoming.stickers === 'object') {
						nextMedia.stickers = { ...(curMedia.stickers || {}), ...incoming.stickers };
					}
					patch.media = nextMedia;
				} else if (sec === 'embedding') {
					const cleanEmb = stripKeys(incoming, ['apiKey', 'hasApiKey', 'clearApiKey']);
					if (incoming.clearApiKey === true) {
						cleanEmb.apiKey = '';
					} else if (typeof incoming.apiKey === 'string' && incoming.apiKey.trim()) {
						cleanEmb.apiKey = incoming.apiKey.trim();
					}
					patch.embedding = { ...(cur.embedding || {}), ...cleanEmb };
				} else if (sec === 'reranker') {
					const cleanRr = stripKeys(incoming, ['apiKey', 'hasApiKey', 'clearApiKey']);
					if (incoming.clearApiKey === true) {
						cleanRr.apiKey = '';
					} else if (typeof incoming.apiKey === 'string' && incoming.apiKey.trim()) {
						cleanRr.apiKey = incoming.apiKey.trim();
					}
					patch.reranker = { ...(cur.reranker || {}), ...cleanRr };
				} else if (sec === 'mentor') {
					const cleanMentor = stripKeys(incoming, [
						'geminiApiKey', 'claudeApiKey', 'openaiApiKey',
						'hasGeminiApiKey', 'hasClaudeApiKey', 'hasOpenaiApiKey'
					]);
					patch.mentor = { ...(cur.mentor || {}), ...cleanMentor };
				} else if (sec === 'learning') {
					const curLearn = cur.learning || {};
					// Only persist explicit choices. Saving an unrelated setting must not
					// opt Core into automatic learning or external feeds through defaults.
					const nextLearn = { ...incoming };
					if (incoming.afengDetector && typeof incoming.afengDetector === 'object' && !Array.isArray(incoming.afengDetector)) {
						const rawDet = incoming.afengDetector;
						const normUins = (arr) => (Array.isArray(arr)
							? arr.map((x) => String(x ?? '').trim()).filter((x) => /^\d{5,13}$/.test(x))
							: []);
						const normNames = (arr) => (Array.isArray(arr)
							? arr.map((x) => String(x ?? '').trim()).filter(Boolean)
							: []);
						const nextDet = {
							...(curLearn.afengDetector || {}),
							...rawDet,
							...(Array.isArray(rawDet.assistantUins) ? { assistantUins: normUins(rawDet.assistantUins) } : {}),
							...(Array.isArray(rawDet.assistantNames) ? { assistantNames: normNames(rawDet.assistantNames) } : {})
						};
						if (rawDet.groupRules && typeof rawDet.groupRules === 'object' && !Array.isArray(rawDet.groupRules)) {
							const cleanRules = {};
							for (const [gk, rule] of Object.entries(rawDet.groupRules)) {
								const cleanGid = String(gk ?? '').trim();
								if (!/^\d{5,13}$/.test(cleanGid) || !rule || typeof rule !== 'object' || Array.isArray(rule)) continue;
								cleanRules[cleanGid] = {
									enabled: rule.enabled !== false,
									assistantUins: normUins(rule.assistantUins),
									assistantNames: normNames(rule.assistantNames),
									minHumanSamples: Math.max(1, Math.min(500, Math.floor(Number(rule.minHumanSamples) || 50))),
									autoLearnVerifiedHuman: rule.autoLearnVerifiedHuman !== false
								};
							}
							nextDet.groupRules = cleanRules;
						}
						nextLearn.afengDetector = nextDet;
					}
					patch.learning = nextLearn;
				} else if (sec === 'life' || sec === 'presence') {
					patch[sec] = { ...incoming };
				} else {
					patch[sec] = { ...(cur[sec] || {}), ...incoming };
				}
			}
			if (Object.keys(patch).length > 0) {
				if (!saveConfig) return sendJson(res, 503, { ok: false, error: '当前宿主不支持保存配置' });
				await saveConfig(patch);
			}
			return sendJson(res, 200, { ok: true, config: sanitizeConfigForClient(getConfig()) });
		}

		if (method === 'GET' && cleanPath === '/media/image/file') {
			const name = String(urlObj.searchParams.get('name') ?? '').trim();
			if (!/^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/i.test(name) || !comfyImage?.outputDir) {
				return sendJson(res, 404, { ok: false, error: '图片参数无效或目录未挂载' });
			}
			const filePath = join(comfyImage.outputDir, name);
			if (!existsSync(filePath)) {
				return sendJson(res, 404, { ok: false, error: '图片不存在' });
			}
			const mime = MIME_BY_EXT[extname(name).toLowerCase()] || 'image/png';
			res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-cache' });
			res.end(readFileSync(filePath));
			return;
		}

		if (method === 'GET' && cleanPath === '/status') {
			const cfg = getConfig();
			const vecMeta = readVecMeta(db);
			const activeAtoms = Number(db.prepare("SELECT COUNT(*) AS n FROM memory_atoms WHERE status = 'active'").get()?.n ?? 0);
			const vecIndexed = Number(db.prepare('SELECT COUNT(*) AS n FROM vec v JOIN memory_atoms m ON m.id = v.memory_id WHERE m.status = \'active\' AND v.generation_id = ?').get(vecMeta?.generation_id ?? 1)?.n ?? 0);
			const coverage = worker?.coverage?.() ?? {
				activeAtoms,
				vecIndexed,
				generationId: vecMeta?.generation_id ?? 1,
				pendingRealtime: 0
			};
			const graph = graphStats(db);
			return sendJson(res, 200, {
				ok: true,
				gate: gate.state,
				platform: detectPlatform(),
				models: {
					strategy: cfg.models?.strategy ?? 's5_hybrid',
					provider: cfg.models?.provider ?? 'deepseek',
					privateModel: cfg.models?.privateModel ?? 'deepseek-flash',
					flashModel: cfg.models?.flashModel ?? 'deepseek-flash',
					reasoningEffort: cfg.models?.reasoningEffort ?? 'high'
				},
				usage: usage.summary(),
				embedding: {
					enabled: cfg.embedding?.enabled !== false,
					mode: cfg.embedding?.mode ?? 'auto',
					baseURL: cfg.embedding?.baseURL ?? '',
					model: cfg.embedding?.model ?? '',
					preset: resolvePreset(cfg.embedding),
					meta: vecMeta,
					lastProbe: embedder?.lastProbe ?? null,
					coverage
				},
				reranker: reranker?.status?.() ?? null,
				memory: {
					activeAtoms,
					vecIndexed,
					graphEdges: graph.total ?? 0
				},
				qq: {
					enabled: Boolean(cfg.qq?.enabled),
					groupsEnabled: Boolean(cfg.qq?.groupsEnabled),
					allGroups: Boolean(cfg.qq?.allGroups),
					groupAllowCount: Array.isArray(cfg.qq?.groupAllowList) ? cfg.qq.groupAllowList.length : 0,
					groupBlockCount: Array.isArray(cfg.qq?.groupBlockList) ? cfg.qq.groupBlockList.length : 0,
					userBlockCount: Array.isArray(cfg.qq?.userBlockList) ? cfg.qq.userBlockList.length : 0,
					paused: Boolean(qqGateway?.paused),
					connection: channel?.status?.() ?? { connected: false },
					antiBan: antiBan?.status?.() ?? { tripped: false },
					outboxQueued: outbox?.size?.() ?? 0,
					groupReply: qqGateway?.groupReplyState?.() ?? null,
					diagnostics: qqGateway?.diagnostics?.() ?? null
				},
				proactive: proactive ? {
					activeAlarms: proactive.listAlarms({ status: 'active' }).length,
					pausedAlarms: proactive.listAlarms({ status: 'paused' }).length,
					dailySent: proactive.dailySentCount()
				} : null,
				learning: {
					groupPrimary: cfg.learning?.groupPrimary !== false,
					...(fishShield?.stats?.() ?? {}),
					...(groupLearner?.detailedStats?.() ?? groupLearner?.stats?.() ?? {})
				},
				qqCapabilities: capabilities ? (() => {
					const cap = capabilities.listCapabilities();
					return {
						targetQqVersion: cap.targetQqVersion,
						totalActions: cap.totalActions,
						domainCount: cap.domainCount,
						qq9919Features: cap.qq9919Features
					};
				})() : null,
				sidecars: supervisor?.status?.() ?? null,
				memewiki: {
					...(memeWiki?.stats?.() ?? { available: false, total: 0 }),
					autoInject: cfg.memewiki?.autoInject !== false,
					trollSwitch: cfg.memewiki?.trollSwitch !== false,
					trollLevel: Number(cfg.memewiki?.trollLevel ?? 80)
				},
				graph,
				media: {
					comfy: comfyImage?.state?.() ?? null,
					voice: voiceManager?.state?.() ?? null
				},
				life: lifeEngine?.status?.() ?? null,
				alertsCount: (metrics ?? new MetricsAggregator(db)).listAlerts({ includeResolved: false }).length,
				conservativeMode: (metrics ?? new MetricsAggregator(db)).isConservativeMode()
			});
		}

		if (method === 'GET' && cleanPath === '/xray') {
			const groupId = urlObj.searchParams.get('groupId'), turnId = urlObj.searchParams.get('turnId');
			const xray = groupId === null && turnId === null ? pipeline?.lastXray
				: (groupId === '' || turnId === '') ? null : pipeline?.getXray?.({ groupId, turnId });
			return sendJson(res, 200, { ok: true, xray: xray ?? null });
		}

		if (method === 'GET' && cleanPath === '/usage') {
			const dateKey = urlObj.searchParams.get('date') || undefined;
			return sendJson(res, 200, { ok: true, ...usage.summary({ dateKey }) });
		}

		if (method === 'POST' && cleanPath === '/usage/reset') {
			const body = await readJsonBody(req);
			return sendJson(res, 200, usage.resetDay(body?.dateKey || undefined));
		}

		if (method === 'GET' && cleanPath === '/persona/presets') {
			return sendJson(res, 200, {
				ok: true,
				defaultPersona: DEFAULT_WHALE_GIRL_PERSONA,
				templates: PERSONA_TEMPLATES,
				creatorPrompt: PERSONA_CREATOR_SYSTEM_PROMPT
			});
		}

		if (method === 'POST' && cleanPath === '/persona/forge') {
			const body = await readJsonBody(req);
			let forged = null;
			let usedLlm = false;
			if (typeof llmComplete === 'function') {
				try {
					const prompt = buildPersonaForgePrompt(body ?? {});
					const out = await llmComplete({ prompt, taskType: 'persona_forge', maxTokens: 1200, temperature: 0.7 });
					const parsed = out?.ok ? parseLlmJson(out.text) : null;
					if (parsed) {
						forged = parsePersonaForgeResult(parsed, body ?? {});
						usedLlm = true;
					}
				} catch { /* fallback below */ }
			}
			if (!forged) forged = forgePersonaFallback(body ?? {});
			const staticPreview = buildStaticPersona(forged);
			return sendJson(res, 200, {
				ok: true,
				usedLlm,
				draft: forged,
				staticPreview,
				charCount: staticPreview.length
			});
		}

		if (method === 'POST' && cleanPath === '/persona/reset-default') {
			const updated = saveConfig({ persona: { ...DEFAULT_WHALE_GIRL_PERSONA } });
			return sendJson(res, 200, { ok: true, persona: updated.persona });
		}

		if (method === 'GET' && cleanPath === '/memories') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const scope = urlObj.searchParams.get('scope') || 'private';
			const groupId = urlObj.searchParams.get('groupId') || '';
			const limit = Math.min(200, Number(urlObj.searchParams.get('limit') || 60));
			const rows = listScopedMemories(db, { ownerId, scope, groupId, limit });
			return sendJson(res, 200, { ok: true, items: rows });
		}

		if (method === 'POST' && cleanPath === '/memories/correct') {
			const body = await readJsonBody(req);
			if (!body.newContent) return sendJson(res, 400, { ok: false, error: '缺少 newContent' });
			const resCorr = applyCorrection(db, {
				ownerId: body.ownerId || 'user:master',
				scope: body.scope || 'private',
				groupId: body.groupId || '',
				newContent: body.newContent,
				keywords: body.keywords || '',
				supersedeIds: Array.isArray(body.supersedeIds) ? body.supersedeIds : [],
				supersedeTopic: body.supersedeTopic || ''
			});
			if (resCorr.ok) worker?.enqueueRealtime(resCorr.id);
			return sendJson(res, 200, resCorr);
		}

		if (method === 'DELETE' && cleanPath.startsWith('/memories/')) {
			const id = decodeURIComponent(cleanPath.slice('/memories/'.length));
			if (!id) return sendJson(res, 400, { ok: false, error: '缺少记忆 ID' });
			const out = forgetMemory(db, id);
			const cognitionRevoked = revokeCognitionForAtomIds(db, [id]);
			return sendJson(res, 200, { ok: true, ...out, cognitionRevoked });
		}

		if (method === 'GET' && cleanPath === '/working-memory') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const wm = pipeline?.workingMemory ?? new WorkingMemoryStore(db);
			return sendJson(res, 200, { ok: true, ...wm.snapshot(ownerId) });
		}

		if (method === 'POST' && cleanPath === '/working-memory') {
			const body = await readJsonBody(req);
			const wm = pipeline?.workingMemory ?? new WorkingMemoryStore(db);
			try {
				const out = wm.mutate(body.ownerId || 'user:master', body);
				return sendJson(res, 200, out);
			} catch (err) {
				const code = err?.code === 'revision-conflict' ? 409 : 400;
				return sendJson(res, code, { ok: false, code: err?.code ?? 'ERR', error: String(err?.message ?? err) });
			}
		}

		if (method === 'GET' && cleanPath === '/notes') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const scope = urlObj.searchParams.get('scope') || 'private';
			const groupId = urlObj.searchParams.get('groupId') || '';
			const query = urlObj.searchParams.get('query') || '';
			const covers = searchNoteCovers(db, { ownerId, scope, groupId, query, limit: 20 });
			return sendJson(res, 200, { ok: true, covers });
		}

		if (method === 'GET' && cleanPath.startsWith('/notes/')) {
			const id = decodeURIComponent(cleanPath.slice('/notes/'.length));
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const scope = urlObj.searchParams.get('scope') || 'private';
			const groupId = urlObj.searchParams.get('groupId') || '';
			const note = readNote(db, { id, ownerId, scope, groupId });
			return note ? sendJson(res, 200, { ok: true, note }) : sendJson(res, 404, { ok: false, error: '笔记不存在或无权读取' });
		}

		if (method === 'POST' && cleanPath === '/notes') {
			const body = await readJsonBody(req);
			const created = addNote(db, body);
			return sendJson(res, 200, { ok: true, ...created });
		}

		if (method === 'DELETE' && cleanPath.startsWith('/notes/')) {
			const id = decodeURIComponent(cleanPath.slice('/notes/'.length));
			return sendJson(res, 200, { ok: true, archived: archiveNote(db, id) });
		}

		if (method === 'GET' && cleanPath === '/entities') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const scope = urlObj.searchParams.get('scope') || 'private';
			const entity = urlObj.searchParams.get('entity') || '';
			if (entity) {
				return sendJson(res, 200, { ok: true, entity, related: findRelatedByEntity(db, { ownerId, scope, entity }) });
			}
			return sendJson(res, 200, { ok: true, entities: listTopEntities(db, { ownerId, scope }) });
		}

		if (method === 'GET' && cleanPath === '/receipts') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const sessionId = urlObj.searchParams.get('sessionId') || '';
			const store = pipeline?.receipts ?? new TurnReceiptStore(db);
			return sendJson(res, 200, { ok: true, receipts: store.listRecent({ ownerId, sessionId }) });
		}

		if (method === 'GET' && cleanPath.startsWith('/turns/') && cleanPath.endsWith('/receipt')) {
			const turnId = decodeURIComponent(cleanPath.slice('/turns/'.length, -'/receipt'.length));
			const store = pipeline?.receipts ?? new TurnReceiptStore(db);
			const receipt = store.get(turnId);
			return receipt ? sendJson(res, 200, { ok: true, receipt }) : sendJson(res, 404, { ok: false, error: '未找到回合回执' });
		}

		if (method === 'POST' && cleanPath === '/capture') {
			const body = await readJsonBody(req);
			const resCap = captureToMemory(db, { ...body, worker });
			return sendJson(res, 200, resCap);
		}

		if (method === 'GET' && cleanPath === '/backup') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			return sendJson(res, 200, { ok: true, snapshot: exportBackupSnapshot(db, { ownerId }) });
		}

		if (method === 'POST' && cleanPath === '/restore') {
			const body = await readJsonBody(req, 16 * 1024 * 1024);
			const out = importBackupSnapshot(db, body.snapshot ?? body, { overwrite: Boolean(body?.overwrite), quarantineDir, legacyStyles:false });
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/backup/full/export') {
			const body = await readJsonBody(req);
			const backup = exportFullBackup(db, {
				config: getConfig?.() ?? null,
				passphrase: String(body?.passphrase || '')
			});
			return sendJson(res, 200, { ok: true, backup });
		}

		if (method === 'POST' && cleanPath === '/backup/full/import') {
			const body = await readJsonBody(req, 32 * 1024 * 1024);
			// 失败留档只收备份本体，不收请求中的口令与本地恢复路径。
			const { passphrase: _pwd, targetDbPath: _target, inspectOnly: _inspect, dryRun: _dry, ...envelope } = body || {};
			const rawBackup = body?.backup ?? envelope;
			const passphrase = String(body?.passphrase || '');
			if (body?.inspectOnly) {
				const check = inspectFullBackup(rawBackup, { passphrase, quarantineDir });
				return sendJson(res, check.ok ? 200 : 400, check);
			}
			const out = importFullBackup(rawBackup, {
				quarantineDir: quarantineDir || '',
				targetDbPath: String(body?.targetDbPath || dbFilePath || ''),
				passphrase,
				dryRun: body?.dryRun !== false,
				saveConfig
			});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'GET' && cleanPath === '/system/runtime') {
			const cfg = getConfig?.() ?? {};
			return sendJson(res, 200, {
				ok: true,
				profile: runtimeProfile(),
				hibernating: isHibernating(cfg),
				hibernation: cfg.hibernation || { enabled: false, until: 0, reason: '' },
				budget: usage?.checkBudget?.() ?? null
			});
		}

		if (method === 'POST' && cleanPath === '/system/hibernation') {
			if (!saveConfig) return sendJson(res, 503, { ok: false, error: '当前宿主不支持保存配置' });
			const body = await readJsonBody(req);
			const hib = {
				enabled: Boolean(body?.enabled),
				until: Math.max(0, Number(body?.until) || 0),
				reason: String(body?.reason || '').trim().slice(0, 120)
			};
			await saveConfig({ hibernation: hib });
			return sendJson(res, 200, {
				ok: true,
				hibernating: isHibernating(getConfig?.()),
				hibernation: hib
			});
		}

		if (method === 'GET' && cleanPath === '/qq/state') {
			const cfg = getConfig().qq ?? {};
			return sendJson(res, 200, {
				ok: true,
				qq: {
					enabled: Boolean(cfg.enabled),
					backend: String(cfg.backend || 'onebot_ws'),
					riskProfile: String(cfg.riskProfile || 'standard'),
					wsUrl: cfg.wsUrl ?? 'ws://127.0.0.1:3001',
					reverseWsHost: String(cfg.reverseWsHost || '127.0.0.1'),
					reverseWsPort: Number(cfg.reverseWsPort || 3002),
					reverseWsPath: String(cfg.reverseWsPath || '/onebot/v11/ws'),
					milkyBaseUrl: String(cfg.milkyBaseUrl || 'http://127.0.0.1:3000'),
					milkyEventUrl: String(cfg.milkyEventUrl || ''),
					officialAppId: String(cfg.officialAppId || ''),
					hasOfficialSecret: Boolean(cfg.officialClientSecret),
					officialSandbox: Boolean(cfg.officialSandbox),
					backupEnabled: Boolean(cfg.backupEnabled),
					backupBackend: String(cfg.backupBackend || 'official_bot'),
					backupWsUrl: String(cfg.backupWsUrl || ''),
					hasBackupToken: Boolean(cfg.backupAccessToken),
					backupMilkyBaseUrl: String(cfg.backupMilkyBaseUrl || ''),
					failoverDelayMs: Number(cfg.failoverDelayMs || 15_000),
					hasAccessToken: Boolean(cfg.accessToken),
					masterQqUin: cfg.masterQqUin ?? '',
					privateAllowList: Array.isArray(cfg.privateAllowList) ? cfg.privateAllowList : [],
					allFriends: Boolean(cfg.allFriends),
					groupsEnabled: Boolean(cfg.groupsEnabled),
					allGroups: Boolean(cfg.allGroups),
					groupAllowList: Array.isArray(cfg.groupAllowList) ? cfg.groupAllowList : [],
					groupBlockList: Array.isArray(cfg.groupBlockList) ? cfg.groupBlockList : [],
					userBlockList: Array.isArray(cfg.userBlockList) ? cfg.userBlockList : [],
					groupMentionOnly: cfg.groupMentionOnly !== false,
					groupInterject: normalizeInterjectConfig(cfg.groupInterject),
					quietHours: cfg.quietHours ?? { enabled: true, startHour: 1, endHour: 7, allowMaster: true },
					blocklistFilePath,
					paused: Boolean(qqGateway?.paused)
				},
				connection: channel?.status?.() ?? { connected: false },
				antiBan: antiBan?.status?.() ?? { tripped: false },
				groupReply: qqGateway?.groupReplyState?.() ?? null,
				interjectStates: interjectController?.status?.() ?? [],
				outboxQueued: outbox?.size?.() ?? 0
			});
		}

		if (method === 'POST' && cleanPath === '/qq/config') {
			const body = await readJsonBody(req);
			const curQq = getConfig().qq ?? {};
			const patch = {};
			if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
			if (['onebot_ws', 'onebot_reverse_ws', 'milky', 'official_bot'].includes(body.backend)) patch.backend = body.backend;
			if (['standard', 'napcat_safe', 'protocol_strict', 'official_bot'].includes(body.riskProfile)) patch.riskProfile = body.riskProfile;
			if (typeof body.wsUrl === 'string' && body.wsUrl.trim()) patch.wsUrl = body.wsUrl.trim();
			if (typeof body.reverseWsHost === 'string' && body.reverseWsHost.trim()) patch.reverseWsHost = body.reverseWsHost.trim();
			if (Number.isFinite(Number(body.reverseWsPort))) {
				patch.reverseWsPort = Math.max(1, Math.min(65535, Math.floor(Number(body.reverseWsPort))));
			}
			if (typeof body.reverseWsPath === 'string' && body.reverseWsPath.trim()) {
				patch.reverseWsPath = body.reverseWsPath.trim().startsWith('/') ? body.reverseWsPath.trim() : `/${body.reverseWsPath.trim()}`;
			}
			if (typeof body.milkyBaseUrl === 'string' && body.milkyBaseUrl.trim()) patch.milkyBaseUrl = body.milkyBaseUrl.trim();
			if (typeof body.milkyEventUrl === 'string') patch.milkyEventUrl = body.milkyEventUrl.trim();
			if (typeof body.officialAppId === 'string') patch.officialAppId = body.officialAppId.trim();
			if (typeof body.officialClientSecret === 'string' && body.officialClientSecret.trim()) {
				patch.officialClientSecret = body.officialClientSecret.trim();
			}
			if (typeof body.officialSandbox === 'boolean') patch.officialSandbox = body.officialSandbox;
			if (typeof body.backupEnabled === 'boolean') patch.backupEnabled = body.backupEnabled;
			if (['onebot_ws', 'onebot_reverse_ws', 'milky', 'official_bot'].includes(body.backupBackend)) patch.backupBackend = body.backupBackend;
			if (typeof body.backupWsUrl === 'string') patch.backupWsUrl = body.backupWsUrl.trim();
			if (typeof body.backupAccessToken === 'string' && body.backupAccessToken.trim()) {
				patch.backupAccessToken = body.backupAccessToken.trim();
			}
			if (typeof body.backupMilkyBaseUrl === 'string') patch.backupMilkyBaseUrl = body.backupMilkyBaseUrl.trim();
			if (Number.isFinite(Number(body.failoverDelayMs))) {
				patch.failoverDelayMs = Math.max(5000, Math.min(120_000, Math.floor(Number(body.failoverDelayMs))));
			}
			if (typeof body.accessToken === 'string') patch.accessToken = body.accessToken;
			if (typeof body.allFriends === 'boolean') patch.allFriends = body.allFriends;
			if (typeof body.groupsEnabled === 'boolean') patch.groupsEnabled = body.groupsEnabled;
			if (typeof body.allGroups === 'boolean') patch.allGroups = body.allGroups;
			if (typeof body.groupMentionOnly === 'boolean') patch.groupMentionOnly = body.groupMentionOnly;
			if (typeof body.groupInterject === 'boolean') {
				patch.groupInterject = normalizeInterjectConfig({
					...(curQq.groupInterject ?? {}),
					enabled: body.groupInterject
				});
			} else if (body.groupInterject && typeof body.groupInterject === 'object') {
				patch.groupInterject = normalizeInterjectConfig({
					...(curQq.groupInterject ?? {}),
					...body.groupInterject
				});
			}
			if (body.quietHours && typeof body.quietHours === 'object') {
				const curQh = curQq.quietHours ?? { enabled: true, startHour: 1, endHour: 7, allowMaster: true };
				const nextQh = { ...curQh };
				if (typeof body.quietHours.enabled === 'boolean') nextQh.enabled = body.quietHours.enabled;
				if (typeof body.quietHours.allowMaster === 'boolean') nextQh.allowMaster = body.quietHours.allowMaster;
				if (Number.isFinite(Number(body.quietHours.startHour))) {
					nextQh.startHour = Math.min(23, Math.max(0, Math.floor(Number(body.quietHours.startHour))));
				}
				if (Number.isFinite(Number(body.quietHours.endHour))) {
					nextQh.endHour = Math.min(23, Math.max(0, Math.floor(Number(body.quietHours.endHour))));
				}
				patch.quietHours = nextQh;
			}
			if (typeof body.masterQqUin === 'string') {
				const trimmed = body.masterQqUin.trim();
				if (trimmed && !/^\d{5,13}$/.test(trimmed)) {
					return sendJson(res, 400, { ok: false, error: 'masterQqUin 格式非法' });
				}
				patch.masterQqUin = trimmed;
			}
			// 仅当显式传入列表字段时校验并更新；面板未带该字段时绝不覆盖原名单
			for (const listKey of ['privateAllowList', 'groupAllowList', 'groupBlockList', 'userBlockList']) {
				if (Array.isArray(body[listKey])) {
					const norm = normalizeQqList(body[listKey]);
					if (!norm.ok) return sendJson(res, 400, { ok: false, error: `${listKey}: ${norm.error}` });
					patch[listKey] = norm.value;
				} else if (Array.isArray(curQq[listKey])) {
					patch[listKey] = curQq[listKey];
				}
			}

			saveConfig({ qq: patch });
			if (blocklistFilePath && Array.isArray(patch.groupBlockList)) {
				syncGroupBlocklistFile(blocklistFilePath, patch.groupBlockList);
			}
			channel?.restart?.();
			return sendJson(res, 200, { ok: true });
		}

		if (method === 'GET' && cleanPath === '/network/proxy') {
			const refresh = urlObj.searchParams.get('refresh') === '1';
			const detected = await detectSystemProxy({ force: refresh, probePorts: true });
			return sendJson(res, 200, {
				ok: true,
				network: { ...(getConfig().network ?? {}) },
				detected
			});
		}

		if (method === 'GET' && cleanPath === '/qq/group-blocklist') {
			const curQq = getConfig().qq ?? {};
			return sendJson(res, 200, {
				ok: true,
				groupBlockList: Array.isArray(curQq.groupBlockList) ? curQq.groupBlockList : [],
				userBlockList: Array.isArray(curQq.userBlockList) ? curQq.userBlockList : [],
				blocklistFilePath
			});
		}

		if (method === 'POST' && cleanPath === '/qq/group-blocklist') {
			const body = await readJsonBody(req);
			const action = ['add', 'remove', 'replace'].includes(body.action) ? body.action : 'add';
			const curQq = getConfig().qq ?? {};
			const curGroups = Array.isArray(curQq.groupBlockList) ? curQq.groupBlockList.map(String) : [];
			const curUsers = Array.isArray(curQq.userBlockList) ? curQq.userBlockList.map(String) : [];

			const rawGroups = Array.isArray(body.groupIds) ? body.groupIds : (body.groupId ? [body.groupId] : null);
			const rawUsers = Array.isArray(body.userIds) ? body.userIds : (body.userId ? [body.userId] : null);
			let nextGroups = curGroups;
			let nextUsers = curUsers;

			if (rawGroups) {
				const normG = normalizeQqList(rawGroups);
				if (!normG.ok) return sendJson(res, 400, { ok: false, error: normG.error });
				if (action === 'replace') nextGroups = normG.value;
				else if (action === 'remove') nextGroups = curGroups.filter((id) => !normG.value.includes(id));
				else nextGroups = [...new Set([...curGroups, ...normG.value])];
			}
			if (rawUsers) {
				const normU = normalizeQqList(rawUsers);
				if (!normU.ok) return sendJson(res, 400, { ok: false, error: normU.error });
				if (action === 'replace') nextUsers = normU.value;
				else if (action === 'remove') nextUsers = curUsers.filter((id) => !normU.value.includes(id));
				else nextUsers = [...new Set([...curUsers, ...normU.value])];
			}

			saveConfig({ qq: { groupBlockList: nextGroups, userBlockList: nextUsers } });
			if (blocklistFilePath) syncGroupBlocklistFile(blocklistFilePath, nextGroups);
			return sendJson(res, 200, { ok: true, groupBlockList: nextGroups, userBlockList: nextUsers });
		}

		if (method === 'DELETE' && cleanPath.startsWith('/qq/group-blocklist/')) {
			const gid = decodeURIComponent(cleanPath.slice('/qq/group-blocklist/'.length)).trim();
			if (!/^\d{5,13}$/.test(gid)) return sendJson(res, 400, { ok: false, error: `非法群号: ${gid}` });
			const curGroups = Array.isArray(getConfig().qq?.groupBlockList) ? getConfig().qq.groupBlockList.map(String) : [];
			const nextGroups = curGroups.filter((id) => id !== gid);
			saveConfig({ qq: { groupBlockList: nextGroups } });
			if (blocklistFilePath) syncGroupBlocklistFile(blocklistFilePath, nextGroups);
			return sendJson(res, 200, { ok: true, groupBlockList: nextGroups });
		}

		if (method === 'POST' && cleanPath === '/qq/reset-breaker') {
			const resReset = antiBan.resetCircuitBreaker();
			return sendJson(res, 200, resReset);
		}

		if (method === 'POST' && cleanPath === '/qq/pause') {
			const body = await readJsonBody(req);
			if (!qqGateway) return sendJson(res, 503, { ok: false, error: 'QQ 网关未挂载' });
			if (qqGateway.setPaused) qqGateway.setPaused(body.paused);
			else qqGateway.paused = Boolean(body.paused);
			return sendJson(res, 200, { ok: true, paused: qqGateway.paused });
		}

		if (method === 'POST' && cleanPath === '/embedding/probe') {
			const body = await readJsonBody(req);
			let ensured = null;
			if (body?.autoStart && supervisor) {
				ensured = await supervisor.ensureEmbedServer();
			}
			const probeRes = await embedder.probe();
			return sendJson(res, probeRes.ok ? 200 : 502, ensured ? { ...probeRes, ensured } : probeRes);
		}

		if (method === 'POST' && cleanPath === '/embedding/rebuild') {
			const cfg = getConfig().embedding ?? {};
			const gen = bumpVecGeneration(db, {
				baseUrl: cfg.baseURL ?? '',
				model: cfg.model ?? '',
				preset: resolvePreset(cfg),
				dim: 0
			});
			const batch = await worker.processBatch({ limit: 32, includeBackfill: true });
			return sendJson(res, 200, { ok: true, generationId: gen, batch });
		}

		if (method === 'POST' && cleanPath === '/embedding/backfill') {
			const body = await readJsonBody(req);
			const limit = Math.min(128, Math.max(1, Number(body?.limit) || 64));
			const batch = await worker.processBatch({ limit, includeBackfill: true });
			return sendJson(res, 200, { ok: true, batch, coverage: worker?.coverage?.() ?? null });
		}

		if (method === 'GET' && cleanPath === '/worldbook') {
			const scope = urlObj.searchParams.get('scope') || '';
			const wb = pipeline?.worldbook ?? new WorldbookStore(db);
			return sendJson(res, 200, { ok: true, entries: wb.listEntries({ scope }) });
		}

		if (method === 'POST' && cleanPath === '/worldbook') {
			const body = await readJsonBody(req);
			if (!String(body.content ?? '').trim()) return sendJson(res, 400, { ok: false, error: '缺少世界书 content' });
			const wb = pipeline?.worldbook ?? new WorldbookStore(db);
			const created = wb.addEntry(body);
			return sendJson(res, 200, { ok: true, ...created });
		}

		if (method === 'DELETE' && cleanPath.startsWith('/worldbook/')) {
			const id = decodeURIComponent(cleanPath.slice('/worldbook/'.length));
			const wb = pipeline?.worldbook ?? new WorldbookStore(db);
			return sendJson(res, 200, { ok: true, deleted: wb.removeEntry(id) });
		}

		if (method === 'GET' && cleanPath === '/slang') {
			const scope = urlObj.searchParams.get('scope') || 'global';
			const limit = Math.min(50, Number(urlObj.searchParams.get('limit') || 20));
			const slang = pipeline?.slang ?? new SlangStore(db);
			const styleData = groupLearner?.getScopeStyleData?.(scope) ?? { scope, style: '', expressions: [] };
			return sendJson(res, 200, {
				ok: true,
				entries: slang.listScoped({ scope, limit }),
				scopes: slang.listAllScopes(),
				styleData
			});
		}

		if (method === 'POST' && cleanPath === '/slang') {
			const body = await readJsonBody(req);
			const slang = pipeline?.slang ?? new SlangStore(db);
			return sendJson(res, 200, slang.learn(body));
		}

		if (method === 'DELETE' && cleanPath.startsWith('/slang/')) {
			const id = decodeURIComponent(cleanPath.slice('/slang/'.length)).trim();
			const slang = pipeline?.slang ?? new SlangStore(db);
			return sendJson(res, 200, { ok: true, deleted: slang.removeById(id) });
		}

		if (method === 'GET' && cleanPath === '/proactive/alarms') {
			if (!proactive) return sendJson(res, 503, { ok: false, error: '主动调度器未挂载' });
			const channelId = urlObj.searchParams.get('channelId') || '';
			const status = urlObj.searchParams.get('status') || '';
			return sendJson(res, 200, { ok: true, alarms: proactive.listAlarms({ channelId, status }) });
		}

		if (method === 'POST' && cleanPath === '/proactive/alarms') {
			if (!proactive) return sendJson(res, 503, { ok: false, error: '主动调度器未挂载' });
			const body = await readJsonBody(req);
			if (!String(body.prompt || body.title || '').trim()) {
				return sendJson(res, 400, { ok: false, error: '缺少 prompt 或 title' });
			}
			const created = proactive.scheduleAlarm(body);
			return sendJson(res, 200, { ok: true, ...created });
		}

		if (method === 'DELETE' && cleanPath.startsWith('/proactive/alarms/')) {
			if (!proactive) return sendJson(res, 503, { ok: false, error: '主动调度器未挂载' });
			const id = decodeURIComponent(cleanPath.slice('/proactive/alarms/'.length));
			return sendJson(res, 200, { ok: true, cancelled: proactive.cancelAlarm(id) });
		}

		if (method === 'GET' && cleanPath === '/vault/sessions') {
			const ownerId = urlObj.searchParams.get('ownerId') || '';
			const query = urlObj.searchParams.get('query') || '';
			const limit = Math.min(100, Number(urlObj.searchParams.get('limit') || 30));
			const archives = searchArchives(db, { ownerId, query, limit });
			const activeSessions = db.prepare('SELECT session_id, channel_id, owner_id, last_active_at FROM her_sessions ORDER BY last_active_at DESC LIMIT 30').all();
			return sendJson(res, 200, { ok: true, archives, activeSessions });
		}

		if (method === 'POST' && cleanPath === '/vault/archive') {
			const body = await readJsonBody(req);
			try {
				return sendJson(res, 200, archiveSession(db, body));
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
			}
		}

		if (method === 'POST' && cleanPath === '/vault/restore') {
			const body = await readJsonBody(req);
			try {
				return sendJson(res, 200, restoreArchive(db, body.sessionId));
			} catch (err) {
				return sendJson(res, 404, { ok: false, error: String(err?.message ?? err) });
			}
		}

		if (method === 'DELETE' && cleanPath.startsWith('/vault/archives/')) {
			const sid = decodeURIComponent(cleanPath.slice('/vault/archives/'.length));
			return sendJson(res, 200, { ok: true, deleted: purgeArchive(db, sid) });
		}

		if (method === 'GET' && cleanPath === '/sidecars/status') {
			return sendJson(res, 200, { ok: true, ...(supervisor?.status?.() ?? {}) });
		}

		if (method === 'GET' && cleanPath === '/sidecars/patches/check') {
			if (!supervisor) return sendJson(res, 503, { ok: false, error: '边车管家未挂载' });
			const dir = urlObj.searchParams.get('dir') || '';
			return sendJson(res, 200, supervisor.checkPatches(dir));
		}

		if (method === 'POST' && (cleanPath === '/sidecars/check-patches' || cleanPath === '/sidecars/patches/apply')) {
			if (!supervisor) return sendJson(res, 503, { ok: false, error: '边车管家未挂载' });
			const body = await readJsonBody(req);
			if (cleanPath === '/sidecars/patches/apply') {
				return sendJson(res, 200, supervisor.applyPatches(body.targetDir || '', { dryRun: body.dryRun !== false, revert: body.revert === true }));
			}
			return sendJson(res, 200, supervisor.checkPatches(body.targetDir || ''));
		}

		if (method === 'POST' && cleanPath === '/sidecars/start') {
			if (!supervisor) return sendJson(res, 503, { ok: false, error: '边车管家未挂载' });
			const body = await readJsonBody(req);
			const target = body.target || 'embed';
			const out = {};
			if (target === 'embed' || target === 'all') {
				out.embed = await supervisor.ensureEmbedServer();
				if (out.embed?.ok) await embedder.probe();
			}
			return sendJson(res, 200, { ok: true, ...out });
		}

		if (method === 'POST' && cleanPath === '/sidecars/stop') {
			if (!supervisor) return sendJson(res, 503, { ok: false, error: '边车管家未挂载' });
			supervisor.stopAll();
			return sendJson(res, 200, { ok: true });
		}

		if (method === 'GET' && cleanPath === '/learning/shield') {
			if (!fishShield) return sendJson(res, 503, { ok: false, error: '防污染屏蔽模块未挂载' });
			const cur = getConfig().learning ?? {};
			const entries = fishShield.listEntries().map((e) => {
				const evStr = String(e.evidence_json || '');
				const isHighHumanlike = evStr.includes('high_humanlike_ai');
				const isAfengVerified = evStr.includes('afeng_human');
				return {
					...e,
					isHighHumanlike,
					isAfengVerified,
					category: e.status === 'shielded' ? 'shielded' : (isHighHumanlike ? 'humanlike_ai' : 'whitelist')
				};
			});
			return sendJson(res, 200, {
				ok: true,
				entries,
				suspected: fishShield.listSuspected?.() ?? [],
				humanlikeProfiles: fishShield.listHumanlikeProfiles?.({ limit: 300 }) ?? [],
				adaptiveRules: fishShield.getAdaptiveRulesSummary?.() ?? null,
				afengVerdicts: fishShield.listAfengVerdicts?.() ?? [],
				dailyRescan: fishShield.getDailyRescanSummary?.() ?? null,
				dailyRescanEnabled: cur.dailyRescanEnabled !== false,
				dailyRescanWindowDays: Number(cur.dailyRescanWindowDays) || 7,
				afengConfig: cur.afengDetector ?? {
					enabled: true,
					assistantUins: [],
					assistantNames: [],
					minHumanSamples: 50,
					autoLearnVerifiedHuman: true,
					groupRules: {}
				},
				stats: fishShield.stats(),
				manualBotBlockList: Array.isArray(cur.manualBotBlockList) ? cur.manualBotBlockList : [],
				botWhitelist: Array.isArray(cur.botWhitelist) ? cur.botWhitelist : []
			});
		}

		if (method === 'POST' && cleanPath === '/learning/shield/scan') {
			if (!fishShield) return sendJson(res, 503, { ok: false, error: '防污染屏蔽模块未挂载' });
			const body = await readJsonBody(req);
			const winDays = Number(body.windowDays) || Number(getConfig().learning?.dailyRescanWindowDays) || 7;
			const scanRes = body.forceDaily
				? fishShield.runDailyReevaluation({
					force: true,
					limit: Number(body.limit) || 2500,
					windowDays: winDays
				})
				: fishShield.scanEventLedger({
					groupId: body.groupId || '',
					limit: Number(body.limit) || 2500,
					windowDays: winDays,
					reevaluateAuto: body.reevaluateAuto !== false,
					reevaluateWhitelisted: body.reevaluateWhitelisted !== false,
					reevaluateShielded: body.reevaluateShielded !== false,
					reevaluateManual: body.reevaluateManual !== false,
					recordSummary: true,
					trigger: 'manual'
				});
			for (const uid of scanRes.shieldedIds || []) {
				groupLearner?.purgeUser?.(uid);
			}
			return sendJson(res, 200, {
				ok: true,
				...scanRes,
				suspected: fishShield.listSuspected?.() ?? [],
				humanlikeProfiles: fishShield.listHumanlikeProfiles?.({ limit: 300 }) ?? [],
				adaptiveRules: fishShield.getAdaptiveRulesSummary?.() ?? null,
				afengVerdicts: fishShield.listAfengVerdicts?.() ?? [],
				dailyRescan: fishShield.getDailyRescanSummary?.() ?? null,
				stats: fishShield.stats()
			});
		}

		if (method === 'POST' && cleanPath === '/learning/shield') {
			if (!fishShield) return sendJson(res, 503, { ok: false, error: '防污染屏蔽模块未挂载' });
			const body = await readJsonBody(req);
			const action = ['shield', 'unshield', 'whitelist', 'allow_humanlike'].includes(body.action) ? body.action : 'shield';
			const rawUsers = Array.isArray(body.userIds) ? body.userIds : (body.userId ? [body.userId] : []);
			const normU = normalizeQqList(rawUsers);
			if (!normU.ok || normU.value.length === 0) {
				return sendJson(res, 400, { ok: false, error: normU.error || '缺少有效的 userId/userIds' });
			}
			const results = normU.value.map((uid) => {
				if (action === 'allow_humanlike') {
					return fishShield.allowHighHumanlike(uid, {
						groupId: body.groupId || '',
						nickname: body.nickname || '',
						reason: body.reason || '面板放行高拟人AI模型'
					});
				}
				if (action === 'whitelist') return fishShield.whitelistHuman(uid, { nickname: body.nickname || '', groupId: body.groupId || '', reason: body.reason || '面板认人为真人' });
				if (action === 'unshield') return fishShield.unshield(uid, { whitelist: Boolean(body.whitelist), nickname: body.nickname || '', groupId: body.groupId || '', reason: body.reason || '面板解除屏蔽' });
				const out = fishShield.shieldManual(uid, { groupId: body.groupId || '', nickname: body.nickname || '', reason: body.reason || '面板手动屏蔽其他鱼' });
				if (out.ok) groupLearner?.purgeUser?.(uid);
				return out;
			});
			const firstErr = results.find((r) => !r.ok);
			if (firstErr) return sendJson(res, 400, { ok: false, error: firstErr.error, results });
			return sendJson(res, 200, { ok: true, results, stats: fishShield.stats() });
		}

		if (method === 'DELETE' && cleanPath.startsWith('/learning/shield/')) {
			if (!fishShield) return sendJson(res, 503, { ok: false, error: '防污染屏蔽模块未挂载' });
			const uid = decodeURIComponent(cleanPath.slice('/learning/shield/'.length)).trim();
			const wl = urlObj.searchParams.get('whitelist') === '1';
			const resOut = fishShield.unshield(uid, { whitelist: wl });
			if (!resOut.ok) return sendJson(res, 400, { ok: false, error: resOut.error });
			return sendJson(res, 200, resOut);
		}

		if (method === 'GET' && cleanPath === '/learning/stats') {
			return sendJson(res, 200, {
				ok: true,
				shield: fishShield?.stats?.() ?? null,
				learner: groupLearner?.detailedStats?.() ?? groupLearner?.stats?.() ?? null,
				deep: deepLearner?.getStatus?.() ?? null,
				social: socialFeed?.getStatus?.() ?? null
			});
		}

		// 本地面板专用，宿主 required 鉴权之外还需回环来源，绝不在聊天工具中开放授权/发布。
		if (cleanPath === '/learning/social/video' && (method === 'GET' || method === 'POST')) {
			const address = String(req.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
			if (!address || !isLoopbackHost(address) || (method === 'POST' && req.headers?.['x-fish-video-panel'] !== '1')) {
				return sendJson(res, 403, { ok: false, error: '请使用本机 DSH 面板操作网页视频' });
			}
			if (!videoOutings) return sendJson(res, 503, { ok: false, error: '网页视频未挂载' });
			res.setHeader?.('Cache-Control', 'no-store');
			if (method === 'GET') return sendJson(res, 200, { ok: true, ...videoOutings.status() });
			const result = await videoOutings.request(await readJsonBody(req, 4096));
			return sendJson(res, result.ok ? 200 : 409, result);
		}

		if (method === 'GET' && cleanPath === '/learning/social/status') {
			if (!socialFeed) return sendJson(res, 503, { ok: false, error: 'B站/抖音刷网学习模块未挂载' });
			return sendJson(res, 200, { ok: true, ...socialFeed.getStatus() });
		}

		if (method === 'POST' && cleanPath === '/learning/social/config') {
			if (!socialFeed) return sendJson(res, 503, { ok: false, error: 'B站/抖音刷网学习模块未挂载' });
			const body = await readJsonBody(req);
			const patch = {};
			if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
			if (body.enableBilibili !== undefined) patch.enableBilibili = Boolean(body.enableBilibili);
			if (body.enableDouyinHot !== undefined) patch.enableDouyinHot = Boolean(body.enableDouyinHot);
			if (body.enableChromeTabRead !== undefined) patch.enableChromeTabRead = Boolean(body.enableChromeTabRead);
			if (body.injectIntoChat !== undefined) patch.injectIntoChat = Boolean(body.injectIntoChat);
			if (body.injectTrendsOnMatch !== undefined) patch.injectTrendsOnMatch = Boolean(body.injectTrendsOnMatch);
			if (body.autoRefreshHours !== undefined) patch.autoRefreshHours = Math.max(1, Math.min(72, Math.floor(Number(body.autoRefreshHours) || 6)));
			if (body.maxVideosPerRun !== undefined) patch.maxVideosPerRun = Math.max(1, Math.min(12, Math.floor(Number(body.maxVideosPerRun) || 6)));
			if (body.biliCategories !== undefined) {
				const arr = Array.isArray(body.biliCategories)
					? body.biliCategories
					: String(body.biliCategories ?? '').split(/[,，\s]+/);
				patch.biliCategories = arr.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 12);
			}
			saveConfig({ learning: { socialFeed: patch } });
			return sendJson(res, 200, { ok: true, ...socialFeed.getStatus() });
		}

		if (method === 'POST' && cleanPath === '/learning/social/surf') {
			if (!socialFeed) return sendJson(res, 503, { ok: false, error: 'B站/抖音刷网学习模块未挂载' });
			const body = await readJsonBody(req);
			const out = await socialFeed.surf({
				source: body.source || 'all',
				bvid: String(body.bvid || '').trim(),
				chromePort: body.chromePort ? Number(body.chromePort) : null,
				trigger: 'manual'
			});
			return sendJson(res, out?.ok === false && out?.status !== 'human_intervention_required' ? 400 : 200, {
				...out,
				status: out.status === 'human_intervention_required' ? 'human_intervention_required' : socialFeed.getStatus()
			});
		}

		if (method === 'POST' && cleanPath === '/learning/social/ingest') {
			if (!socialFeed) return sendJson(res, 503, { ok: false, error: 'B站/抖音刷网学习模块未挂载' });
			const body = await readJsonBody(req);
			const out = await socialFeed.ingestManual({
				platform: body.platform || 'bilibili',
				title: body.title || '',
				text: body.text || ''
			});
			return sendJson(res, out?.ok === false ? 400 : 200, out);
		}

		if (method === 'POST' && cleanPath === '/learning/social/samples/delete') {
			if (!socialFeed) return sendJson(res, 503, { ok: false, error: 'B站/抖音刷网学习模块未挂载' });
			const body = await readJsonBody(req);
			const out = socialFeed.deleteSample({ index: body.index, clearAll: body.clearAll === true });
			return sendJson(res, out?.ok === false ? 400 : 200, out);
		}

		if (method === 'GET' && cleanPath === '/learning/deep/status') {
			if (!deepLearner) return sendJson(res, 503, { ok: false, error: '深度学习模块未挂载' });
			return sendJson(res, 200, { ok: true, ...deepLearner.getStatus() });
		}

		if (method === 'POST' && cleanPath === '/learning/deep/config') {
			if (!deepLearner) return sendJson(res, 503, { ok: false, error: '深度学习模块未挂载' });
			const body = await readJsonBody(req);
			const patch = {};
			if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
			if (body.usePro !== undefined) patch.usePro = Boolean(body.usePro);
			if (typeof body.effort === 'string' && ['max', 'high', 'medium', 'low', 'off'].includes(body.effort)) {
				patch.effort = body.effort;
			}
			if (body.dailyEnabled !== undefined) patch.dailyEnabled = Boolean(body.dailyEnabled);
			if (body.weeklyEnabled !== undefined) patch.weeklyEnabled = Boolean(body.weeklyEnabled);
			if (body.preferOffPeak !== undefined) patch.preferOffPeak = Boolean(body.preferOffPeak);
			if (body.injectIntoChat !== undefined) patch.injectIntoChat = Boolean(body.injectIntoChat);
			if (body.dailyHour !== undefined && Number.isFinite(Number(body.dailyHour))) {
				patch.dailyHour = Math.max(0, Math.min(23, Math.floor(Number(body.dailyHour))));
			}
			if (body.weeklyDay !== undefined && Number.isFinite(Number(body.weeklyDay))) {
				patch.weeklyDay = Math.max(0, Math.min(6, Math.floor(Number(body.weeklyDay))));
			}
			if (body.minMessagesDaily !== undefined) patch.minMessagesDaily = Math.max(3, Math.min(500, Math.floor(Number(body.minMessagesDaily) || 15)));
			if (body.minMessagesWeekly !== undefined) patch.minMessagesWeekly = Math.max(5, Math.min(2000, Math.floor(Number(body.minMessagesWeekly) || 40)));
			saveConfig({ learning: { deepLearning: patch } });
			return sendJson(res, 200, { ok: true, ...deepLearner.getStatus() });
		}

		if (method === 'POST' && cleanPath === '/learning/deep/run') {
			if (!deepLearner) return sendJson(res, 503, { ok: false, error: '深度学习模块未挂载' });
			const body = await readJsonBody(req);
			const period = body.period === 'weekly' ? 'weekly' : 'daily';
			const groupId = String(body.groupId || '').trim();
			const force = body.force !== false;
			const out = await deepLearner.runDeepLearn({ period, groupId, force, trigger: 'manual' });
			return sendJson(res, out?.ok === false ? 400 : 200, {
				ok: out?.ok !== false,
				...out,
				status: deepLearner.getStatus()
			});
		}

		if (method === 'POST' && cleanPath === '/learning/learn-speaker') {
			if (!groupLearner) return sendJson(res, 503, { ok: false, error: '群学习模块未挂载' });
			const body = await readJsonBody(req);
			const out = await groupLearner.learnFromVerifiedSpeaker({
				groupId: body.groupId || '',
				userId: body.userId || '',
				nickname: body.nickname || '',
				force: Boolean(body.force)
			});
			return sendJson(res, out?.ok === false ? 400 : 200, out ?? { ok: false, error: '学习执行失败' });
		}

		if (method === 'POST' && cleanPath === '/learning/distill') {
			if (!groupLearner) return sendJson(res, 503, { ok: false, error: '群学习模块未挂载' });
			const body = await readJsonBody(req);
			const clearAfter = body.clearAfter !== false;
			if (body.scope) {
				const single = await groupLearner.distillScope(String(body.scope), { clearAfter });
				return sendJson(res, 200, { ok: single.ok !== false, results: [{ scope: String(body.scope), ...single }] });
			}
			const scopes = groupLearner.listActiveScopes();
			const results = [];
			for (const s of scopes) {
				const out = await groupLearner.distillScope(s.scope, { clearAfter });
				results.push({ scope: s.scope, ...out });
			}
			return sendJson(res, 200, { ok: results.every((r) => r.ok !== false), results });
		}

		if (method === 'POST' && cleanPath === '/learning/backfill') {
			if (!groupLearner) return sendJson(res, 503, { ok: false, error: '群学习模块未挂载' });
			const body = await readJsonBody(req);
			const results = await groupLearner.backfillFromEventLedger({
				groupId: body.groupId || '',
				batchSize: Number(body.batchSize) || 50,
				maxBatches: Math.min(20, Math.max(1, Math.floor(Number(body.maxBatches) || 1)))
			});
			return sendJson(res, 200, { ok: results.every((r) => r.ok !== false), results });
		}

		if (method === 'POST' && cleanPath === '/learning/expression/delete') {
			if (!groupLearner) return sendJson(res, 503, { ok: false, error: '群学习模块未挂载' });
			const body = await readJsonBody(req);
			const out = groupLearner.removeExpression(body.scope || 'global', body.id || '');
			return sendJson(res, 200, { ok: true, ...out });
		}

		if (method === 'GET' && cleanPath === '/qq/capabilities') {
			if (!capabilities) return sendJson(res, 503, { ok: false, error: 'QQ 能力目录未挂载' });
			return sendJson(res, 200, { ok: true, ...capabilities.listCapabilities() });
		}

		if (method === 'POST' && cleanPath === '/qq/action') {
			if (!capabilities) return sendJson(res, 503, { ok: false, error: 'QQ 能力目录未挂载' });
			const body = await readJsonBody(req);
			if (!body.action) return sendJson(res, 400, { ok: false, error: '缺少 action' });
			try {
				const data = await capabilities.invoke(body.action, body.params ?? {}, { isMaster: true });
				return sendJson(res, 200, { ok: true, action: body.action, data });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
			}
		}

		if (method === 'GET' && cleanPath === '/qq/requests') {
			const pending = qqGateway?.pendingRequests ? [...qqGateway.pendingRequests.values()] : [];
			return sendJson(res, 200, { ok: true, pending });
		}

		if (method === 'POST' && cleanPath === '/qq/requests/handle') {
			if (!capabilities) return sendJson(res, 503, { ok: false, error: 'QQ 能力目录未挂载' });
			const body = await readJsonBody(req);
			const flag = String(body.flag ?? '').trim();
			if (!flag) return sendJson(res, 400, { ok: false, error: '缺少 flag' });
			const pending = qqGateway?.pendingRequests?.get?.(flag);
			const approve = body.approve !== false;
			const reqType = body.type || (pending?.kind === 'request_group' ? 'group' : 'friend');
			try {
				const data = reqType === 'group'
					? await capabilities.requests.handleGroupRequest(flag, body.subType || pending?.subType || 'add', approve, body.reason || '', { isMaster: true })
					: await capabilities.requests.handleFriendRequest(flag, approve, body.remark || '', { isMaster: true });
				qqGateway?.pendingRequests?.delete?.(flag);
				return sendJson(res, 200, { ok: true, flag, approve, data });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
			}
		}

		if (method === 'POST' && cleanPath === '/qq/qzone/post') {
			if (!capabilities) return sendJson(res, 503, { ok: false, error: 'QQ 能力目录未挂载' });
			const body = await readJsonBody(req);
			if (!String(body.content ?? '').trim()) return sendJson(res, 400, { ok: false, error: '缺少说说 content' });
			try {
				const data = await capabilities.qzone.postShuoShuo(body.content, body.extra ?? {}, { isMaster: true });
				return sendJson(res, 200, { ok: true, data });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
			}
		}

		if (method === 'POST' && cleanPath === '/qq/qzone/interact') {
			if (!capabilities) return sendJson(res, 503, { ok: false, error: 'QQ 能力目录未挂载' });
			const body = await readJsonBody(req);
			try {
				const data = body.mode === 'comment'
					? await capabilities.qzone.commentFeed(body.params ?? {}, { isMaster: true })
					: await capabilities.qzone.likeFeed(body.params ?? {}, { isMaster: true });
				return sendJson(res, 200, { ok: true, data });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
			}
		}

		if (method === 'POST' && cleanPath === '/qq/flash/send') {
			if (!capabilities) return sendJson(res, 503, { ok: false, error: 'QQ 能力目录未挂载' });
			const body = await readJsonBody(req);
			try {
				const data = await capabilities.flashTransfer.sendFlashMsg(body, { isMaster: true });
				return sendJson(res, 200, { ok: true, data });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
			}
		}

		// ---- 集成梗维基 (dsh-memewiki) 路由 ----
		if (method === 'GET' && cleanPath === '/memewiki/state') {
			const cfgMw = getConfig().memewiki ?? {};
			return sendJson(res, 200, {
				ok: true,
				...(memeWiki?.stats?.() ?? { available: false, total: 0 }),
				sync: memeWiki?.syncState?.() ?? null,
				enabled: cfgMw.enabled !== false,
				autoInject: cfgMw.autoInject !== false,
				trollSwitch: cfgMw.trollSwitch !== false,
				trollLevel: Number(cfgMw.trollLevel ?? 80)
			});
		}

		if (method === 'GET' && cleanPath === '/memewiki/get') {
			if (!memeWiki) return sendJson(res, 503, { ok: false, error: '梗百科未挂载' });
			const title = (urlObj.searchParams.get('title') || '').trim();
			if (!title) return sendJson(res, 400, { ok: false, error: '缺少 title' });
			const item = memeWiki.get(title);
			return item ? sendJson(res, 200, { ok: true, item }) : sendJson(res, 404, { ok: false, error: `未找到词条: ${title}` });
		}

		if (method === 'GET' && cleanPath === '/memewiki/sync') {
			if (!memeWiki) return sendJson(res, 503, { ok: false, error: '梗百科未挂载' });
			return sendJson(res, 200, { ok: true, ...memeWiki.syncState() });
		}

		if (method === 'POST' && cleanPath === '/memewiki/sync') {
			if (!memeWiki) return sendJson(res, 503, { ok: false, error: '梗百科未挂载' });
			const body = await readJsonBody(req);
			const resSync = memeWiki.startSync({
				mode: body?.mode === 'incremental' ? 'incremental' : 'new_only',
				dryRun: Boolean(body?.dryRun)
			});
			return sendJson(res, resSync.ok ? 200 : 400, resSync);
		}

		if (method === 'POST' && cleanPath === '/memewiki/sync/stop') {
			if (!memeWiki) return sendJson(res, 503, { ok: false, error: '梗百科未挂载' });
			return sendJson(res, 200, memeWiki.stopSync());
		}

		if (method === 'GET' && cleanPath === '/memewiki/search') {
			if (!memeWiki) return sendJson(res, 503, { ok: false, error: '梗百科未挂载' });
			const q = (urlObj.searchParams.get('q') || '').trim();
			const exact = q ? memeWiki.lookup(q) : null;
			const listRes = memeWiki.list({
				q,
				limit: Number(urlObj.searchParams.get('limit') || 24),
				offset: Number(urlObj.searchParams.get('offset') || 0)
			});
			return sendJson(res, 200, { ok: true, query: q, exactMatch: exact, ...listRes });
		}

		if (method === 'POST' && cleanPath === '/memewiki/save') {
			if (!memeWiki) return sendJson(res, 503, { ok: false, error: '梗百科未挂载' });
			const body = await readJsonBody(req);
			const resSave = memeWiki.save(body);
			return sendJson(res, resSave.ok ? 200 : 400, resSave);
		}

		if (method === 'POST' && cleanPath === '/memewiki/delete') {
			if (!memeWiki) return sendJson(res, 503, { ok: false, error: '梗百科未挂载' });
			const body = await readJsonBody(req);
			const resDel = memeWiki.remove(body?.title);
			return sendJson(res, resDel.ok ? 200 : 400, resDel);
		}

		if (method === 'POST' && cleanPath === '/memewiki/config') {
			const body = await readJsonBody(req);
			const patch = {};
			if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
			if (typeof body.autoInject === 'boolean') patch.autoInject = body.autoInject;
			if (typeof body.trollSwitch === 'boolean') patch.trollSwitch = body.trollSwitch;
			if (Number.isFinite(Number(body.trollLevel))) {
				patch.trollLevel = Math.max(0, Math.min(100, Math.round(Number(body.trollLevel))));
			}
			const nextCfg = saveConfig({ memewiki: patch });
			return sendJson(res, 200, { ok: true, memewiki: nextCfg.memewiki });
		}

		// ---- 鲸鱼娘表情包与 QQ 系统表情标签库 ----
		if (method === 'GET' && cleanPath === '/stickers') {
			if (!stickerStore) return sendJson(res, 503, { ok: false, error: '表情包仓库未挂载' });
			const q = (urlObj.searchParams.get('q') || '').trim();
			const tag = (urlObj.searchParams.get('tag') || '').trim();
			const emotion = (urlObj.searchParams.get('emotion') || '').trim();
			const scene = (urlObj.searchParams.get('scene') || '').trim();
			const filter = (urlObj.searchParams.get('filter') || 'all').trim();
			const offset = Math.max(0, Number(urlObj.searchParams.get('offset') || 0));
			const limit = Math.max(0, Number(urlObj.searchParams.get('limit') || 0));
			const matchedAll = stickerStore.list({ query: q, tag, emotion, scene, filter });
			const paged = limit > 0 ? matchedAll.slice(offset, offset + limit) : (offset > 0 ? matchedAll.slice(offset) : matchedAll);
			const items = paged.map((s) => ({
				id: s.id,
				file: s.file,
				source: s.source,
				character: s.character,
				style: s.style,
				title: s.title,
				caption: s.caption,
				tags: s.tags,
				emotions: s.emotions,
				tones: s.tones,
				scenes: s.scenes,
				safeInDistress: s.safeInDistress,
				enabled: s.enabled,
				imageExists: s.imageExists
			}));
			return sendJson(res, 200, {
				ok: true,
				totalMatched: matchedAll.length,
				offset,
				limit,
				stickers: items,
				stats: stickerStore.getStats(),
				qqFaces: stickerStore.searchQqFaces(q, 24),
				config: getConfig()?.media?.stickers ?? {}
			});
		}

		if (method === 'GET' && cleanPath.startsWith('/stickers/image/')) {
			if (!stickerStore) return sendJson(res, 503, { ok: false, error: '表情包仓库未挂载' });
			const sid = decodeURIComponent(cleanPath.slice('/stickers/image/'.length)).trim();
			const img = stickerStore.readImage(sid);
			if (!img.ok || !img.bytes) {
				return sendJson(res, 404, { ok: false, error: img.error || '表情包图片不存在' });
			}
			res.writeHead(200, {
				'content-type': img.mimeType || 'image/png',
				'cache-control': 'public, max-age=3600'
			});
			res.end(img.bytes);
			return;
		}

		if (method === 'POST' && cleanPath === '/stickers/tags') {
			if (!stickerStore) return sendJson(res, 503, { ok: false, error: '表情包仓库未挂载' });
			const body = await readJsonBody(req);
			const id = String(body?.id || '').trim();
			if (!id) return sendJson(res, 400, { ok: false, error: '缺少表情包 id' });
			try {
				const updated = stickerStore.updateTags(id, body);
				return sendJson(res, 200, { ok: true, sticker: updated, stats: stickerStore.getStats() });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: err?.message ?? '更新标签失败' });
			}
		}

		if (method === 'POST' && cleanPath === '/stickers/config') {
			const body = await readJsonBody(req);
			const patch = {};
			if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
			if (typeof body.autoSend === 'boolean') patch.autoSend = body.autoSend;
			if (typeof body.collectInbound === 'boolean') patch.collectInbound = body.collectInbound;
			if (Number.isFinite(Number(body.autoSendProb))) {
				patch.autoSendProb = Math.max(0, Math.min(1, Number(body.autoSendProb)));
			}
			if (Number.isFinite(Number(body.groupAutoSendProb))) {
				patch.groupAutoSendProb = Math.max(0, Math.min(1, Number(body.groupAutoSendProb)));
			}
			if (Number.isFinite(Number(body.cooldownMinutes))) {
				patch.cooldownMinutes = Math.max(0, Math.min(240, Math.round(Number(body.cooldownMinutes))));
			}
			if (Number.isFinite(Number(body.maxPerHour))) {
				patch.maxPerHour = Math.max(1, Math.min(120, Math.round(Number(body.maxPerHour))));
			}
			const nextCfg = saveConfig({ media: { stickers: patch } });
			return sendJson(res, 200, { ok: true, stickers: nextCfg.media?.stickers ?? {} });
		}

		if (method === 'POST' && cleanPath === '/stickers/import-fish-soul') {
			if (!stickerStore) return sendJson(res, 503, { ok: false, error: '表情包仓库未挂载' });
			const body = await readJsonBody(req);
			const dshHome = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh');
			const defaultSrc = join(dshHome, 'fish-soul', 'workspace', '_stickers');
			const srcDir = String(body?.sourceDir || '').trim() || defaultSrc;
			const out = stickerStore.importFromDirectory(srcDir, {
				copyFiles: body?.copyFiles !== false,
				tagMap: (body?.tagMap && typeof body.tagMap === 'object') ? body.tagMap : null
			});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/stickers/auto-tag') {
			if (!stickerStore) return sendJson(res, 503, { ok: false, error: '表情包仓库未挂载' });
			if (typeof llmComplete !== 'function') {
				return sendJson(res, 503, { ok: false, error: '当前未检测到可用视觉模型，请通过脚本或手写标签补全' });
			}
			const body = await readJsonBody(req);
			const limit = Math.max(1, Math.min(50, Number(body?.limit || 16)));
			const out = await stickerStore.tagUntaggedWithVision(async (prompt, images) => {
				const resLlm = await llmComplete({
					feature: 'vision',
					prompt,
					images,
					maxTokens: 80,
					temperature: 0.2,
					timeoutMs: 25_000
				});
				return resLlm?.ok ? resLlm.text : '';
			}, { limit });
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/stickers/match') {
			if (!stickerStore) return sendJson(res, 503, { ok: false, error: '表情包仓库未挂载' });
			const body = await readJsonBody(req);
			const hits = stickerStore.match({
				query: body?.query || '',
				text: body?.text || '',
				emotion: body?.emotion || '',
				tone: body?.tone || '',
				scene: body?.scene || '',
				tags: body?.tags || [],
				allowDistressOnly: body?.distress === true,
				limit: Number(body?.limit || 5)
			});
			return sendJson(res, 200, {
				ok: true,
				matches: hits.map((h) => ({ score: h.score, id: h.sticker.id, title: h.sticker.title, tags: h.sticker.tags, emotions: h.sticker.emotions }))
			});
		}

		// ---- 集成本地生图 (ComfyUI 8188) 与本地语音 (9881/9882) + 显存协同 ----
		if (method === 'GET' && cleanPath === '/media/hardware') {
			const force = urlObj.searchParams.get('refresh') === '1';
			const selectedImageId = urlObj.searchParams.get('imageId') || '';
			const selectedTtsId = urlObj.searchParams.get('ttsId') || '';
			const selectedSttId = urlObj.searchParams.get('sttId') || '';
			const comfyProbe = await (comfyImage?.probe?.() ?? Promise.resolve(null)).catch(() => null);
			const hardware = await scanSystemHardware({ comfyProbe, force });
			const recommendations = recommendMultimodalModels(hardware);
			const prompts = buildInstallPrompts(hardware, recommendations, {
				config: getConfig(),
				dataDir: resolveDataDir(),
				selectedImageId,
				selectedTtsId,
				selectedSttId
			});
			return sendJson(res, 200, { ok: true, hardware, recommendations, prompts });
		}

		if (method === 'GET' && cleanPath === '/media/status') {
			const [comfyProbe, voiceHealth] = await Promise.all([
				comfyImage?.probe?.() ?? Promise.resolve({ ok: false, error: 'not_mounted' }),
				voiceManager?.probeHealth?.() ?? Promise.resolve({ tts: { ok: false }, stt: { ok: false } })
			]);
			return sendJson(res, 200, {
				ok: true,
				comfy: { ...(comfyImage?.state?.() ?? {}), probe: comfyProbe },
				voice: { ...(voiceManager?.state?.() ?? {}), health: voiceHealth }
			});
		}

		if (method === 'POST' && cleanPath === '/media/image/generate') {
			if (!comfyImage) return sendJson(res, 503, { ok: false, error: '本地生图未挂载' });
			const body = await readJsonBody(req);
			try {
				const out = await comfyImage.generate(body ?? {});
				const { base64, ...rest } = out;
				const savedFileName = rest.filePath ? basename(rest.filePath) : '';
				return sendJson(res, out.ok ? 200 : 400, { ...rest, savedFileName, hasBase64: Boolean(base64) });
			} catch (err) {
				return sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
			}
		}

		if (method === 'POST' && cleanPath === '/media/voice/speak') {
			if (!voiceManager) return sendJson(res, 503, { ok: false, error: '本地语音未挂载' });
			const body = await readJsonBody(req);
			const text = String(body?.text ?? '').trim();
			if (!text) return sendJson(res, 400, { ok: false, error: '缺少朗读 text' });
			const bytes = await voiceManager.synthesize(text);
			if (!bytes) return sendJson(res, 502, { ok: false, error: voiceManager.lastError || '合成失败' });
			if (body.sendToQqChannelId) {
				if (!channel?.connected) return sendJson(res, 502, { ok: false, error: 'QQ 未连接（协议通道未就绪）' });
				try {
					const rawTarget = String(body.sendToQqChannelId).trim();
					const targetCid = /^\d{5,13}$/.test(rawTarget) ? `private:${rawTarget}` : rawTarget;
					const denied = qqGateway?.mediaBlockReason?.(targetCid);
					if (denied) return sendJson(res, 429, { ok: false, bytesLength: bytes.length, error: `QQ 暂不可发送：${denied}` });
					const [cKind, tid] = targetCid.split(':');
					const chatType = cKind === 'group' ? 'group' : 'private';
					if (antiBan?.isTripped?.()) {
						return sendJson(res, 429, { ok: false, bytesLength: bytes.length, error: 'QQ 防封熔断已触发，已拦截语音发送' });
					}
					if (chatType === 'group' && (antiBan?.isGroupBlocked?.(tid) || antiBan?.isGroupMuted?.(tid))) {
						return sendJson(res, 429, { ok: false, bytesLength: bytes.length, error: '目标群已屏蔽或禁言，已拦截语音发送' });
					}
					const rate = antiBan?.checkOutboundAllowed?.({ chatType, targetId: tid || '', bubbleCount: 1, isMaster: true });
					if (rate && !rate.allow) {
						return sendJson(res, 429, { ok: false, bytesLength: bytes.length, error: `QQ 频率/风控拦截: ${rate.reason}` });
					}
					const sentMsgId = await channel.send(targetCid, [{ type: 'record', data: { file: `base64://${bytes.toString('base64')}` } }]);
					if (!String(sentMsgId ?? '').trim()) return sendJson(res, 502, { ok: false, error: 'QQ 未确认送达，请先核对原会话' });
					antiBan?.recordOutboundSent?.({ chatType, targetId: tid || '', bubbleCount: 1, msgId: sentMsgId });
					return sendJson(res, 200, { ok: true, bytesLength: bytes.length, sentMsgId });
				} catch (err) {
					return sendJson(res, 502, { ok: false, bytesLength: bytes.length, error: `QQ 语音发送失败: ${err?.message ?? err}` });
				}
			}
			return sendJson(res, 200, { ok: true, bytesLength: bytes.length });
		}

		if (method === 'POST' && cleanPath === '/media/vram/unload-tts') {
			if (!comfyImage) return sendJson(res, 503, { ok: false, error: '显存协同未挂载' });
			return sendJson(res, 200, await comfyImage.unloadTtsVram());
		}

		if (method === 'POST' && cleanPath === '/media/vram/free-comfy') {
			if (!comfyImage) return sendJson(res, 503, { ok: false, error: '显存协同未挂载' });
			return sendJson(res, 200, await comfyImage.freeComfyVram());
		}

		// ---- 原 dsh-fish-soul 精选无损导入 ----
		if (method === 'POST' && cleanPath === '/import/fish-soul') {
			const body = await readJsonBody(req);
			try {
				const report = importFishSoulData({
					targetDb: db,
					sourceSoulDbPath: body.sourceSoulDbPath || '',
					sourcePersonaPath: body.sourcePersonaPath || '',
					sourceConfigPath: body.sourceConfigPath || '',
					sourceMemewikiPath: body.sourceMemewikiPath || '',
					saveConfig: body.dryRun ? null : saveConfig,
					fishShield,
					dryRun: Boolean(body.dryRun)
				});
				return sendJson(res, 200, report);
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
			}
		}

		// ---- 记忆检视 / 人物关系 / 召回诊断 / 未完结事项（对标 dsh-fish-soul） ----
		if (method === 'GET' && cleanPath === '/inspector/persons') {
			const cfg = getConfig();
			const privateAllowUins = new Set((Array.isArray(cfg.qq?.privateAllowList) ? cfg.qq.privateAllowList : []).map((u) => String(u).trim()).filter(Boolean));
			const shieldedUins = new Set();
			try {
				for (const r of db.prepare("SELECT user_id FROM shielded_bots WHERE status = 'shielded'").all()) {
					if (r.user_id) shieldedUins.add(String(r.user_id).trim());
				}
			} catch { /* ignore if table unavailable */ }
			const privateSessionUins = new Set();
			try {
				for (const r of db.prepare("SELECT DISTINCT session_id FROM her_sessions WHERE session_id LIKE '%private:%'").all()) {
					const uin = String(r.session_id || '').split(':').pop()?.trim();
					if (uin) privateSessionUins.add(uin);
				}
			} catch { /* ignore if table unavailable */ }

			const persons = db.prepare('SELECT * FROM person ORDER BY is_master DESC, updated_at DESC').all();
			const ledgers = new Map(db.prepare('SELECT * FROM relation_ledger').all().map((r) => [r.owner_id, r]));
			const wmCounts = new Map();
			try {
				for (const r of db.prepare('SELECT owner_id, COUNT(*) AS n FROM working_memory GROUP BY owner_id').all()) {
					wmCounts.set(r.owner_id, Number(r.n) || 0);
				}
			} catch { /* ignore */ }
			const counts = new Map();
			for (const r of db.prepare('SELECT owner_id, scope, status, COUNT(*) AS n FROM memory_atoms GROUP BY owner_id, scope, status').all()) {
				const cur = counts.get(r.owner_id) || { active: 0, outdated: 0, privateActive: 0, groupActive: 0, privateOutdated: 0, groupOutdated: 0 };
				const n = Number(r.n) || 0;
				const isGroup = r.scope === 'group';
				if (r.status === 'active') {
					cur.active += n;
					if (isGroup) cur.groupActive += n;
					else cur.privateActive += n;
				} else {
					cur.outdated += n;
					if (isGroup) cur.groupOutdated += n;
					else cur.privateOutdated += n;
				}
				counts.set(r.owner_id, cur);
			}

			const ownerGroupMap = new Map();
			for (const r of db.prepare("SELECT owner_id, group_id, COUNT(*) AS n FROM memory_atoms WHERE scope = 'group' AND group_id <> '' AND status = 'active' GROUP BY owner_id, group_id").all()) {
				const gid = String(r.group_id || '').trim();
				if (!gid) continue;
				const listG = ownerGroupMap.get(r.owner_id) || [];
				listG.push(gid);
				ownerGroupMap.set(r.owner_id, listG);
			}

			const list = persons.map((p) => {
				const ownerId = `user:${p.canonical_id}`;
				const rel = ledgers.get(ownerId) || {};
				const moodSnap = getKv(db, `affect.person.${ownerId}`, null);
				const moodPct = Number.isFinite(Number(moodSnap?.moodPct))
					? Number(moodSnap.moodPct)
					: computeMoodPct({ valence: p.is_master === 1 ? 0.35 : 0.16, tension: rel.tension ?? 0 });
				const c = counts.get(ownerId) || { active: 0, outdated: 0, privateActive: 0, groupActive: 0, privateOutdated: 0, groupOutdated: 0 };
				const uin = String(p.qq_uin || '').trim();
				const hasPrivate = p.is_master === 1 || c.privateActive > 0 || c.privateOutdated > 0 || (uin && (privateAllowUins.has(uin) || privateSessionUins.has(uin)));
				return {
					ownerId,
					canonicalId: p.canonical_id,
					displayName: p.display_name,
					qqUin: p.qq_uin || '',
					bio: p.bio || '',
					aliases: p.aliases || '',
					isMaster: p.is_master === 1,
					relationStage: rel.stage || p.relation_stage || 'acquaintance',
					affinity: rel.affinity ?? p.intimacy_score ?? 0.35,
					trustScore: rel.trust ?? p.trust_score ?? 0.5,
					intimacyScore: p.intimacy_score ?? 0.35,
					tension: rel.tension ?? 0,
					mood: moodSnap?.emotion || '',
					moodPct,
					moodTier: moodTierOf(moodPct).label,
					moodUpdatedAt: Number(moodSnap?.updatedAt || 0),
					wmCount: wmCounts.get(ownerId) || 0,
					activeCount: c.active,
					outdatedCount: c.outdated,
					privateCount: c.privateActive,
					groupCount: c.groupActive,
					groupIds: ownerGroupMap.get(ownerId) || [],
					category: hasPrivate ? 'private' : 'group_only',
					isShieldedBot: Boolean(uin && shieldedUins.has(uin)),
					createdAt: p.created_at,
					updatedAt: p.updated_at
				};
			});
			list.sort((a, b) => Number(b.isMaster) - Number(a.isMaster) || b.privateCount - a.privateCount || b.activeCount - a.activeCount || b.updatedAt - a.updatedAt);

			const personByOwner = new Map(list.map((item) => [item.ownerId, item]));
			const privatePersons = list.filter((p) => p.category === 'private');
			const groupMembers = list.filter((p) => p.category === 'group_only');

			const groupBuckets = new Map();
			for (const r of db.prepare("SELECT group_id, owner_id, status, COUNT(*) AS n, MAX(updated_at) AS last_at FROM memory_atoms WHERE scope = 'group' AND group_id <> '' GROUP BY group_id, owner_id, status").all()) {
				const gid = String(r.group_id || '').trim();
				if (!gid) continue;
				const g = groupBuckets.get(gid) || {
					groupId: gid,
					ownerId: `group:${gid}`,
					displayName: `群 ${gid}`,
					activeCount: 0,
					outdatedCount: 0,
					sharedCount: 0,
					updatedAt: 0,
					speakerMap: new Map()
				};
				const n = Number(r.n) || 0;
				g.updatedAt = Math.max(g.updatedAt, Number(r.last_at) || 0);
				if (r.status === 'active') {
					g.activeCount += n;
					if (r.owner_id === `group:${gid}`) {
						g.sharedCount += n;
					} else if (String(r.owner_id || '').startsWith('user:')) {
						const pInfo = personByOwner.get(r.owner_id);
						const prev = g.speakerMap.get(r.owner_id) || {
							ownerId: r.owner_id,
							displayName: pInfo?.displayName || r.owner_id.replace(/^user:/, ''),
							qqUin: pInfo?.qqUin || '',
							isMaster: Boolean(pInfo?.isMaster),
							count: 0
						};
						prev.count += n;
						g.speakerMap.set(r.owner_id, prev);
					}
				} else {
					g.outdatedCount += n;
				}
				groupBuckets.set(gid, g);
			}
			const groups = Array.from(groupBuckets.values())
				.map((g) => ({
					groupId: g.groupId,
					ownerId: g.ownerId,
					displayName: g.displayName,
					activeCount: g.activeCount,
					outdatedCount: g.outdatedCount,
					sharedCount: g.sharedCount,
					speakers: Array.from(g.speakerMap.values()).sort((a, b) => Number(b.isMaster) - Number(a.isMaster) || b.count - a.count),
					updatedAt: g.updatedAt
				}))
				.sort((a, b) => b.activeCount - a.activeCount || b.updatedAt - a.updatedAt);

			return sendJson(res, 200, { ok: true, persons: list, privatePersons, groupMembers, groups });
		}

		if (method === 'GET' && cleanPath === '/inspector/person') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master').trim();
			const canonicalId = ownerId.replace(/^user:/, '');
			const p = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(canonicalId);
			if (!p) return sendJson(res, 404, { ok: false, error: `人物不存在: ${ownerId}` });
			const rel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(ownerId) || null;
			const kindCounts = Object.fromEntries(
				db.prepare("SELECT kind, COUNT(*) AS n FROM memory_atoms WHERE owner_id = ? AND status = 'active' GROUP BY kind")
					.all(ownerId)
					.map((r) => [r.kind, Number(r.n) || 0])
			);
			const recent = db.prepare("SELECT * FROM memory_atoms WHERE owner_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 12").all(ownerId);
			const outdated = db.prepare("SELECT * FROM memory_atoms WHERE owner_id = ? AND status IN ('superseded', 'deleted') ORDER BY updated_at DESC LIMIT 30").all(ownerId);
			const openLoops = listOpenLoops(db, { ownerId, scope: 'private', limit: 10 });
			const entities = listTopEntities(db, { ownerId, scope: 'private', limit: 15 });
			const affectSnap = getKv(db, `affect.person.${ownerId}`, null);
			const moodPct = Number.isFinite(Number(affectSnap?.moodPct))
				? Number(affectSnap.moodPct)
				: computeMoodPct({ valence: p.is_master === 1 ? 0.35 : 0.16, tension: rel?.tension ?? 0 });
			const relationEvents = db.prepare(
				'SELECT id, delta_affinity, delta_trust, delta_tension, reason, created_at FROM relation_events WHERE owner_id = ? ORDER BY created_at DESC LIMIT 12'
			).all(ownerId);
			let params = {};
			try {
				const parsed = JSON.parse(String(rel?.behavior_params_json || '{}'));
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed;
			} catch { /* ignore */ }
			const dialect = new PersonDialectStore(db).get(ownerId);
			const styleProfile = new EntrainmentEngine(db).getProfile(ownerId);
			const personEdges = listPersonEdges(db, ownerId, 20);
			const stageId = rel?.stage || p.relation_stage || (p.is_master === 1 ? 'close' : 'acquaintance');
			const stMeta = getStageMeta(stageId);
			return sendJson(res, 200, {
				ok: true,
				person: {
					ownerId,
					canonicalId: p.canonical_id,
					displayName: p.display_name,
					qqUin: p.qq_uin || '',
					bio: p.bio || '',
					aliases: p.aliases || '',
					isMaster: p.is_master === 1,
					relationStage: stageId,
					relationRole: normalizeRelationRole(params.relationRole, { isMaster: p.is_master === 1 }),
					attachmentStyle: normalizeAttachmentStyle(params.attachmentStyle),
					customRelationNote: String(params.customRelationNote || ''),
					affinity: rel?.affinity ?? p.intimacy_score ?? stMeta.defaults.aff,
					trustScore: rel?.trust ?? p.trust_score ?? stMeta.defaults.trust,
					intimacyScore: p.intimacy_score ?? stMeta.defaults.aff,
					dependence: rel?.dependence ?? stMeta.defaults.dep,
					respect: rel?.respect ?? stMeta.defaults.resp,
					tension: rel?.tension ?? 0,
					mood: affectSnap?.emotion || '',
					moodPct,
					moodTier: moodTierOf(moodPct).label,
					moodUpdatedAt: Number(affectSnap?.updatedAt || 0),
					createdAt: p.created_at,
					updatedAt: p.updated_at
				},
				affect: affectSnap,
				relationEvents,
				dialect,
				styleProfile,
				personEdges,
				relationMeta: {
					stages: RELATION_STAGES,
					roles: RELATION_ROLES,
					attachments: ATTACHMENT_STYLES,
					edgeKinds: PERSON_EDGE_KINDS
				},
				kindCounts,
				recent,
				outdated,
				openLoops,
				entities
			});
		}

		if (method === 'POST' && cleanPath === '/inspector/person') {
			const body = await readJsonBody(req);
			const ownerId = String(body.ownerId || '').trim();
			const canonicalId = ownerId.replace(/^user:/, '');
			const p = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(canonicalId);
			if (!p) return sendJson(res, 404, { ok: false, error: `人物不存在: ${ownerId}` });
			const nowTs = Date.now();
			const validStages = VALID_RELATION_STAGES;
			const nextName = typeof body.displayName === 'string' && body.displayName.trim()
				? body.displayName.trim().slice(0, 32)
				: p.display_name;
			let nextQq = p.qq_uin ?? null;
			if (body.qqUin !== undefined) {
				const rawQq = String(body.qqUin ?? '').trim();
				if (rawQq === '') {
					nextQq = null;
				} else if (!/^\d{5,13}$/.test(rawQq)) {
					return sendJson(res, 400, { ok: false, error: 'QQ 号格式无效（需 5-13 位数字或留空）' });
				} else {
					const conflict = db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ? AND canonical_id <> ?').get(rawQq, canonicalId);
					if (conflict) {
						return sendJson(res, 400, { ok: false, error: `QQ 号 ${rawQq} 已被其他人物档案占用` });
					}
					nextQq = rawQq;
				}
			}
			const nextBio = body.bio !== undefined ? String(body.bio ?? '').trim().slice(0, 200) : (p.bio ?? '');
			const nextAliases = body.aliases !== undefined ? String(body.aliases ?? '').trim().slice(0, 100) : (p.aliases ?? '');
			const nextStage = validStages.has(body.relationStage) ? body.relationStage : p.relation_stage;
			const clamp01 = (v, fb) => (v !== undefined && Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : fb);
			const nextTrust = clamp01(body.trustScore, p.trust_score);
			const nextIntimacy = clamp01(body.intimacyScore, p.intimacy_score);
			const curRel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(ownerId);
			const stDefaults = getStageMeta(nextStage).defaults;
			const nextAff = clamp01(body.affinity, curRel?.affinity ?? nextIntimacy);
			const nextDep = clamp01(body.dependence, curRel?.dependence ?? stDefaults.dep);
			const nextResp = clamp01(body.respect, curRel?.respect ?? stDefaults.resp);
			const nextTension = clamp01(body.tension, curRel?.tension ?? 0);
			const syncedIntimacy = body.affinity !== undefined && body.intimacyScore === undefined ? nextAff : nextIntimacy;

			let params = {};
			try {
				const parsed = JSON.parse(String(curRel?.behavior_params_json || '{}'));
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed;
			} catch { /* ignore */ }
			const nextRole = body.relationRole !== undefined
				? normalizeRelationRole(body.relationRole, { isMaster: p.is_master === 1 })
				: normalizeRelationRole(params.relationRole, { isMaster: p.is_master === 1 });
			const nextAttachment = body.attachmentStyle !== undefined
				? normalizeAttachmentStyle(body.attachmentStyle)
				: normalizeAttachmentStyle(params.attachmentStyle);
			const nextCustomNote = body.customRelationNote !== undefined
				? String(body.customRelationNote ?? '').trim().slice(0, 80)
				: String(params.customRelationNote || '');
			params.relationRole = nextRole;
			params.attachmentStyle = nextAttachment;
			params.customRelationNote = nextCustomNote;

			db.prepare('UPDATE person SET display_name = ?, qq_uin = ?, bio = ?, aliases = ?, relation_stage = ?, trust_score = ?, intimacy_score = ?, updated_at = ? WHERE canonical_id = ?')
				.run(nextName, nextQq, nextBio, nextAliases, nextStage, nextTrust, syncedIntimacy, nowTs, canonicalId);
			db.prepare(`
				INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(owner_id) DO UPDATE SET
					stage = excluded.stage,
					affinity = excluded.affinity,
					trust = excluded.trust,
					dependence = excluded.dependence,
					respect = excluded.respect,
					tension = excluded.tension,
					behavior_params_json = excluded.behavior_params_json,
					updated_at = excluded.updated_at
			`).run(ownerId, nextStage, nextAff, nextTrust, nextDep, nextResp, nextTension, JSON.stringify(params), nowTs);
			if (body.moodPct !== undefined && Number.isFinite(Number(body.moodPct))) {
				setPersonMood(db, ownerId, { moodPct: Number(body.moodPct), now: nowTs });
			}
			const prevAff = Number(curRel?.affinity ?? p.intimacy_score ?? 0.35);
			const prevTrust = Number(curRel?.trust ?? p.trust_score ?? 0.5);
			const prevTension = Number(curRel?.tension ?? 0);
			if (nextStage !== p.relation_stage || Math.abs(nextAff - prevAff) >= 0.005 || Math.abs(nextTrust - prevTrust) >= 0.005 || Math.abs(nextTension - prevTension) >= 0.01) {
				db.prepare(`
					INSERT INTO relation_events (id, owner_id, delta_affinity, delta_trust, delta_tension, reason, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)
				`).run(randomUUID(), ownerId, Number((nextAff - prevAff).toFixed(4)), Number((nextTrust - prevTrust).toFixed(4)), Number((nextTension - prevTension).toFixed(4)), '手动调整关系设定', nowTs);
			}
			return sendJson(res, 200, {
				ok: true,
				ownerId,
				displayName: nextName,
				qqUin: nextQq || '',
				bio: nextBio,
				aliases: nextAliases,
				relationStage: nextStage,
				relationRole: nextRole,
				attachmentStyle: nextAttachment,
				customRelationNote: nextCustomNote,
				dependence: nextDep,
				respect: nextResp
			});
		}

		if (method === 'POST' && cleanPath === '/inspector/person/reconcile') {
			const body = await readJsonBody(req);
			const out = reconcilePersonRelation(db, body?.ownerId, { note: body?.note });
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/inspector/person/dialect') {
			const body = await readJsonBody(req);
			const ownerId = String(body?.ownerId || '').trim();
			if (!ownerId.startsWith('user:')) return sendJson(res, 400, { ok: false, error: '无效 ownerId' });
			const toList = (val) => (Array.isArray(val) ? val : String(val ?? '').split(/[,，、\n]/).map((s) => s.trim()).filter(Boolean));
			const dialect = new PersonDialectStore(db).upsert(ownerId, {
				nickname: body?.nickname,
				lengthPref: body?.lengthPref,
				catchphrases: body?.catchphrases !== undefined ? toList(body.catchphrases) : undefined,
				insideJokes: body?.insideJokes !== undefined ? toList(body.insideJokes) : undefined
			});
			return sendJson(res, dialect ? 200 : 400, dialect ? { ok: true, dialect } : { ok: false, error: '保存口癖失败' });
		}

		if (method === 'POST' && cleanPath === '/inspector/person/edge') {
			const body = await readJsonBody(req);
			const saved = upsertPersonEdge(db, body ?? {});
			return sendJson(res, saved ? 200 : 400, saved ? { ok: true, edges: listPersonEdges(db, body?.a, 20) } : { ok: false, error: '需要两方不相同的人物 ID (a/b)' });
		}

		if (method === 'POST' && cleanPath === '/inspector/person/edge/delete') {
			const body = await readJsonBody(req);
			const a = String(body?.a || '').trim();
			const b = String(body?.b || '').trim();
			const kind = String(body?.kind || 'knows').trim();
			if (!a || !b) return sendJson(res, 400, { ok: false, error: '缺少 a/b' });
			const resDel = db.prepare('DELETE FROM person_edges WHERE a = ? AND b = ? AND kind = ?').run(a, b, kind);
			return sendJson(res, 200, { ok: true, deleted: resDel.changes > 0 });
		}

		if (method === 'POST' && cleanPath === '/inspector/person/create') {
			const body = await readJsonBody(req);
			const displayName = String(body.displayName ?? '').trim().slice(0, 32);
			if (!displayName) return sendJson(res, 400, { ok: false, error: '请输入人物称呼 (displayName)' });
			const rawQq = String(body.qqUin ?? '').trim();
			if (rawQq && !/^\d{5,13}$/.test(rawQq)) {
				return sendJson(res, 400, { ok: false, error: 'QQ 号格式无效（需 5-13 位数字）' });
			}
			const nowTs = Date.now();
			const validStages = VALID_RELATION_STAGES;
			const stage = validStages.has(body.relationStage) ? body.relationStage : 'acquaintance';
			const stMeta = getStageMeta(stage);
			const role = normalizeRelationRole(body.relationRole, { isMaster: false });
			const bio = String(body.bio ?? '').trim().slice(0, 200);
			const aliases = String(body.aliases ?? '').trim().slice(0, 100);
			let canonicalId = rawQq ? `qq_${rawQq}` : `p_${nowTs.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
			if (rawQq) {
				const existing = db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ? OR canonical_id = ?').get(rawQq, canonicalId);
				if (existing) {
					return sendJson(res, 400, { ok: false, error: `QQ ${rawQq} 对应的人物档案已存在 (user:${existing.canonical_id})` });
				}
			}
			db.prepare(`
				INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, trust_score, intimacy_score, bio, aliases, created_at, updated_at)
				VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
			`).run(canonicalId, displayName, rawQq || null, stage, stMeta.defaults.trust, stMeta.defaults.aff, bio, aliases, nowTs, nowTs);
			const ownerId = `user:${canonicalId}`;
			db.prepare(`
				INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
				ON CONFLICT(owner_id) DO NOTHING
			`).run(ownerId, stage, stMeta.defaults.aff, stMeta.defaults.trust, stMeta.defaults.dep, stMeta.defaults.resp, JSON.stringify({ relationRole: role, attachmentStyle: 'secure' }), nowTs);
			return sendJson(res, 200, { ok: true, ownerId, displayName, qqUin: rawQq, relationStage: stage, relationRole: role, bio, aliases });
		}

		if (method === 'POST' && cleanPath === '/inspector/person/delete') {
			const body = await readJsonBody(req);
			const canonicalId = String(body.ownerId || '').trim().replace(/^user:/, '');
			if (!/^[^:\s\0]+$/u.test(canonicalId) || canonicalId === 'master' ||
				db.prepare('SELECT is_master FROM person WHERE canonical_id=?').get(canonicalId)?.is_master) {
				return sendJson(res, 400, { ok: false, error: '禁止删除主人档案' });
			}
			const ownerId = `user:${canonicalId}`;
			const uin = db.prepare('SELECT qq_uin FROM person WHERE canonical_id = ?').get(canonicalId)?.qq_uin;
			const stats = withTransaction(db, () => {
				const cleared = forgetPerson(db, ownerId);
				const cogPurged = purgeCognitionForOwner(db, ownerId);
				db.prepare('DELETE FROM relation_ledger WHERE owner_id = ?').run(ownerId);
				const deletedPerson = db.prepare('DELETE FROM person WHERE canonical_id = ?').run(canonicalId).changes > 0;
				return { deletedPerson, ...cleared, cognitionPurged: cogPurged };
			});
			if (uin) qqGateway?.forgetPrivateContact?.(uin);
			cancelPersonDigests(db, ownerId);
			for (const [id, meta] of pipeline?.pendingTraceMeta ?? []) {
				if (meta.ownerId === ownerId) pipeline.pendingTraceMeta.delete(id);
			}
			for (const channel of ['dsh', 'qq_private']) {
				const key = replyScope(channel, ownerId, '');
				pipeline?.replyHistory?.delete(key);
				pipeline?.recentOwnReplies?.delete(key);
				pipeline?.pendingLoopNudge?.delete(key);
			}
			pipeline?.clearXrays?.({ ownerId });
			if (pipeline?.lastXray?.ownerId === ownerId) pipeline.lastXray = null;
			return sendJson(res, 200, { ok: true, ...stats });
		}

		if (method === 'GET' && cleanPath === '/inspector/memories') {
			const filter = {
				ownerId: urlObj.searchParams.get('ownerId') || 'all',
				scope: urlObj.searchParams.get('scope') || 'all',
				groupId: urlObj.searchParams.get('groupId') || '',
				kind: urlObj.searchParams.get('kind') || '',
				tier: urlObj.searchParams.get('tier') || '',
				status: urlObj.searchParams.get('status') || 'active',
				q: urlObj.searchParams.get('q') || '',
				from: urlObj.searchParams.get('from') || '',
				to: urlObj.searchParams.get('to') || ''
			};
			const sortMode = String(urlObj.searchParams.get('sort') || 'recent');
			const orderBy = sortMode === 'importance_desc'
				? 'm.importance DESC, m.updated_at DESC'
				: (sortMode === 'importance_asc' ? 'm.importance ASC, m.updated_at DESC' : 'm.updated_at DESC');
			const limit = Math.min(100, Math.max(1, Number(urlObj.searchParams.get('limit') || 60)));
			const offset = Math.max(0, Number(urlObj.searchParams.get('offset') || 0));
			const meta = readVecMeta(db);
			const curGen = meta?.generation_id ?? 0;
			const w = buildInspectorFilterSql(filter);
			const tierDist = countInspectorTiers(db, filter);
			const total = db.prepare(`SELECT COUNT(*) AS n FROM memory_atoms m WHERE ${w.sql}`).get(...w.params)?.n ?? 0;
			const items = db.prepare(`
				SELECT m.*, v.generation_id AS vecGenerationId,
					COALESCE(p.display_name, CASE WHEN m.owner_id LIKE 'group:%' THEN ('群 ' || substr(m.owner_id, 7)) ELSE m.owner_id END) AS ownerName
				FROM memory_atoms m
				LEFT JOIN vec v ON v.memory_id = m.id
				LEFT JOIN person p ON m.owner_id LIKE 'user:%' AND p.canonical_id = substr(m.owner_id, 6)
				WHERE ${w.sql}
				ORDER BY ${orderBy}
				LIMIT ? OFFSET ?
			`).all(...w.params, limit, offset);
			return sendJson(res, 200, {
				ok: true,
				items,
				total,
				limit,
				offset,
				currentGenerationId: curGen,
				tierCounts: tierDist.counts,
				unfilteredTotal: tierDist.total,
				tiers: MEMORY_TIERS
			});
		}

		if (method === 'POST' && cleanPath === '/inspector/rebalance-tiers') {
			const body = await readJsonBody(req);
			let whereSql = "m.status = 'active'";
			let whereParams = [];
			if (body?.filter && typeof body.filter === 'object') {
				const w = buildInspectorFilterSql({ ...body.filter, status: 'active' });
				whereSql = w.sql;
				whereParams = w.params;
			}
			const out = rebalanceMemoryTiers(db, {
				whereSql,
				whereParams,
				dryRun: Boolean(body?.dryRun)
			});
			return sendJson(res, 200, out);
		}

		if (method === 'POST' && cleanPath === '/inspector/memory-add') {
			const body = await readJsonBody(req);
			if (!String(body.content ?? '').trim()) return sendJson(res, 400, { ok: false, error: '记忆内容不能为空' });
			const ownerId = body.ownerId || 'user:master';
			const scope = body.scope || 'private';
			const kind = body.kind || 'fact';
			const rawImp = body.importance !== undefined && body.importance !== null && body.importance !== ''
				? Number(body.importance)
				: NaN;
			const resolvedImp = Number.isFinite(rawImp) && rawImp > 0
				? rawImp
				: (body.tier !== undefined && body.tier !== null && body.tier !== ''
					? tierToImportance(body.tier)
					: defaultImportanceFor({ kind, scope, ownerId }));
			const out = addMemory(db, {
				ownerId,
				scope,
				groupId: body.groupId || '',
				kind,
				content: body.content,
				keywords: body.keywords || '',
				importance: resolvedImp,
				bypassGate: body.bypassGate !== false
			});
			if (out.stored && out.id) worker?.enqueueRealtime(out.id);
			return sendJson(res, out.stored ? 200 : 400, { ok: out.stored, ...out });
		}

		if (method === 'POST' && cleanPath === '/inspector/memory-edit') {
			const body = await readJsonBody(req);
			const out = editMemory(db, body ?? {});
			if (out.ok && out.id) worker?.enqueueRealtime(out.id);
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/inspector/memory-restore') {
			const body = await readJsonBody(req);
			const out = restoreMemory(db, body?.id);
			if (out.ok && out.id) worker?.enqueueRealtime(out.id);
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/inspector/bulk') {
			const body = await readJsonBody(req);
			const out = bulkMemories(db, body ?? {});
			if (out.ok && body?.action === 'restore' && Array.isArray(out.affectedIds)) {
				for (const id of out.affectedIds) worker?.enqueueRealtime(id);
			}
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/memory/debug') {
			const body = await readJsonBody(req);
			const queryText = String(body.query ?? body.text ?? '').trim();
			if (!queryText) return sendJson(res, 400, { ok: false, error: '请输入要测试的查询语句' });
			const ownerId = String(body.ownerId || 'user:master');
			const inGroup = Boolean(body.inGroup) || body.scope === 'group';
			const scope = inGroup ? 'group' : 'private';
			const groupId = String(body.groupId || '');
			const dbg = await debugHybridRecall(db, {
				ownerId,
				scope,
				groupId,
				query: queryText,
				embedder,
				reranker,
				topK: Math.min(20, Math.max(1, Number(body.topK) || 8)),
				qualityPolicy: getConfig().memory?.recallPolicy || 'balanced'
			});
			const wbScope = scope === 'group' ? `group:${groupId}` : `private:${ownerId}`;
			const wbMatches = (pipeline?.worldbook ?? new WorldbookStore(db)).match({
				scope: wbScope,
				messages: [queryText]
			});
			const memeMatch = memeWiki ? memeWiki.matchForMessage(queryText, getConfig().memewiki ?? {}) : { hit: false };
			return sendJson(res, 200, {
				...dbg,
				worldbookHits: wbMatches.map((w) => ({ id: w.id, name: w.name, scope: w.scope })),
				memewikiHit: memeMatch.hit ? { kind: memeMatch.kind, title: memeMatch.title } : null
			});
		}

		if (method === 'GET' && cleanPath === '/open-loops') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const scope = urlObj.searchParams.get('scope') || 'private';
			const groupId = urlObj.searchParams.get('groupId') || '';
			return sendJson(res, 200, { ok: true, items: listOpenLoops(db, { ownerId, scope, groupId, limit: 30 }) });
		}

		if (method === 'POST' && cleanPath === '/open-loops') {
			const body = await readJsonBody(req);
			if (!String(body.topic ?? '').trim()) return sendJson(res, 400, { ok: false, error: '缺少 topic' });
			const out = addOpenLoop(db, body ?? {});
			return sendJson(res, 200, { ok: true, ...out });
		}

		if (method === 'POST' && cleanPath.startsWith('/open-loops/') && cleanPath.endsWith('/resolve')) {
			const id = decodeURIComponent(cleanPath.slice('/open-loops/'.length, -'/resolve'.length));
			return sendJson(res, 200, { ok: true, resolved: resolveOpenLoop(db, id) });
		}

		if (method === 'POST' && cleanPath === '/notes/daily-diary') {
			if (!diaryWriter) return sendJson(res, 503, { ok: false, error: '日记提炼器未挂载' });
			const body = await readJsonBody(req);
			if (body?.backfill === true) {
				const out = await diaryWriter.ensureDailyDiaries({
					ownerId: body.ownerId || 'user:master',
					lookbackDays: Math.min(14, Math.max(1, Number(body.lookbackDays) || 7))
				});
				return sendJson(res, 200, out);
			}
			const resDiary = await diaryWriter.writeDailyDiaryAsync({
				ownerId: body?.ownerId || 'user:master',
				dateKey: body?.dateKey || undefined,
				force: body?.force !== false,
				allowQuietDay: body?.allowQuietDay !== false
			});
			return sendJson(res, 200, { ok: true, ...resDiary });
		}

		// ---- 四图显式边（temporal / entity / causal / semantic）观测与构建 ----
		if (method === 'GET' && cleanPath === '/graph/stats') {
			return sendJson(res, 200, { ok: true, ...graphStats(db) });
		}

		if (method === 'GET' && cleanPath === '/graph/neighbors') {
			const memoryId = String(urlObj.searchParams.get('memoryId') || '').trim();
			if (!memoryId) return sendJson(res, 400, { ok: false, error: '缺少 memoryId' });
			const neighbors = getMemoryNeighbors(db, {
				memoryId,
				ownerId: urlObj.searchParams.get('ownerId') || 'user:master',
				scope: urlObj.searchParams.get('scope') || 'private',
				groupId: urlObj.searchParams.get('groupId') || '',
				edgeType: urlObj.searchParams.get('edgeType') || '',
				limit: Math.min(20, Math.max(1, Number(urlObj.searchParams.get('limit') || 8)))
			});
			return sendJson(res, 200, { ok: true, memoryId, neighbors });
		}

		if (method === 'POST' && cleanPath === '/graph/rebuild') {
			const report = backfillGraphEdges(db);
			return sendJson(res, 200, { ok: true, ...report, stats: graphStats(db) });
		}

		// ---- 高拟人模型语感陪练工坊 (Gemini / Claude 官方 API + 本机 Chrome 慢速 CDP) ----
		if (method === 'GET' && cleanPath === '/mentor/state') {
			if (!mentorSparring) return sendJson(res, 503, { ok: false, error: '语感陪练引擎未挂载' });
			return sendJson(res, 200, { ok: true, ...mentorSparring.getState() });
		}

		if (method === 'POST' && cleanPath === '/mentor/config') {
			const body = await readJsonBody(req);
			const cur = getConfig()?.mentor || {};
			const next = { ...cur };
			const allowedModes = ['gemini_api', 'claude_api', 'openai_compat', 'chrome_cdp'];
			if (body?.mode !== undefined) {
				if (!allowedModes.includes(String(body.mode))) {
					return sendJson(res, 400, { ok: false, error: '不支持的陪练模式' });
				}
				next.mode = String(body.mode);
			}
			for (const strKey of ['geminiModel', 'geminiBaseUrl', 'claudeModel', 'claudeBaseUrl', 'openaiModel', 'openaiBaseUrl']) {
				if (body?.[strKey] !== undefined) next[strKey] = String(body[strKey] ?? '').trim();
			}
			if (body?.guideMode !== undefined) {
				const allowedGuideModes = ['first_n', 'always', 'off'];
				if (!allowedGuideModes.includes(String(body.guideMode))) {
					return sendJson(res, 400, { ok: false, error: '不支持的引导模式' });
				}
				next.guideMode = String(body.guideMode);
			}
			if (body?.guideFirstSessions !== undefined) {
				next.guideFirstSessions = Math.max(1, Math.min(20, Math.floor(Number(body.guideFirstSessions) || 3)));
			}
			if (body?.includePersonaInWebGuide !== undefined) {
				next.includePersonaInWebGuide = Boolean(body.includePersonaInWebGuide);
			}
			if (body?.customGuidePrompt !== undefined) {
				next.customGuidePrompt = String(body.customGuidePrompt ?? '').trim().slice(0, 2000);
			}
			if (body?.chromeHost !== undefined) {
				const h = String(body.chromeHost ?? '').trim() || '127.0.0.1';
				if (!isLoopbackHost(h)) {
					return sendJson(res, 400, { ok: false, error: 'Chrome CDP 仅允许本机回环地址 (127.0.0.1 / localhost)' });
				}
				next.chromeHost = h;
			}
			if (body?.chromePort !== undefined) {
				next.chromePort = Math.max(1024, Math.min(65535, Math.floor(Number(body.chromePort) || 9222)));
			}
			if (body?.defaultTurns !== undefined) {
				next.defaultTurns = Math.max(2, Math.min(8, Math.floor(Number(body.defaultTurns) || 5)));
			}
			if (body?.chromeMaxTurns !== undefined) {
				next.chromeMaxTurns = Math.max(2, Math.min(6, Math.floor(Number(body.chromeMaxTurns) || 4)));
			}
			if (body?.chromeDelayMinSec !== undefined) {
				next.chromeDelayMinSec = Math.max(8, Math.min(120, Math.floor(Number(body.chromeDelayMinSec) || 15)));
			}
			if (body?.chromeDelayMaxSec !== undefined) {
				next.chromeDelayMaxSec = Math.max(next.chromeDelayMinSec || 15, Math.min(180, Math.floor(Number(body.chromeDelayMaxSec) || 28)));
			}
			if (body?.injectIntoChat !== undefined) next.injectIntoChat = Boolean(body.injectIntoChat);
			if (body?.saveCleanExemplars !== undefined) next.saveCleanExemplars = Boolean(body.saveCleanExemplars);

			if (body?.clearGeminiApiKey === true) next.geminiApiKey = '';
			else if (typeof body?.geminiApiKey === 'string' && body.geminiApiKey.trim()) next.geminiApiKey = body.geminiApiKey.trim();

			if (body?.clearClaudeApiKey === true) next.claudeApiKey = '';
			else if (typeof body?.claudeApiKey === 'string' && body.claudeApiKey.trim()) next.claudeApiKey = body.claudeApiKey.trim();

			if (body?.clearOpenaiApiKey === true) next.openaiApiKey = '';
			else if (typeof body?.openaiApiKey === 'string' && body.openaiApiKey.trim()) next.openaiApiKey = body.openaiApiKey.trim();

			saveConfig?.({ mentor: next });
			return sendJson(res, 200, { ok: true, config: sanitizeConfigForClient(getConfig()) });
		}

		if (method === 'POST' && cleanPath === '/mentor/probe-chrome') {
			if (!mentorSparring) return sendJson(res, 503, { ok: false, error: '语感陪练引擎未挂载' });
			const body = await readJsonBody(req);
			const out = await mentorSparring.probeChrome(body?.chromePort);
			return sendJson(res, 200, out);
		}

		if (method === 'POST' && cleanPath === '/mentor/run') {
			if (!mentorSparring) return sendJson(res, 503, { ok: false, error: '语感陪练引擎未挂载' });
			const body = await readJsonBody(req);
			const out = await mentorSparring.runSession(body ?? {});
			return sendJson(res, out?.ok === false && !out?.status ? 400 : 200, out);
		}

		if (method === 'POST' && cleanPath === '/mentor/stop') {
			if (!mentorSparring) return sendJson(res, 503, { ok: false, error: '语感陪练引擎未挂载' });
			return sendJson(res, 200, mentorSparring.stop());
		}

		if (method === 'POST' && cleanPath === '/mentor/send-guide') {
			if (!mentorSparring) return sendJson(res, 503, { ok: false, error: '语感陪练引擎未挂载' });
			const body = await readJsonBody(req);
			const out = await mentorSparring.sendGuideOnly(body ?? {});
			return sendJson(res, out?.ok === false && !out?.status ? 400 : 200, out);
		}

		if (method === 'POST' && cleanPath === '/mentor/reset-guide') {
			if (!mentorSparring) return sendJson(res, 503, { ok: false, error: '语感陪练引擎未挂载' });
			return sendJson(res, 200, mentorSparring.resetGuideStats());
		}

		if (method === 'POST' && cleanPath === '/mentor/samples/delete') {
			if (!mentorSparring) return sendJson(res, 503, { ok: false, error: '语感陪练引擎未挂载' });
			const body = await readJsonBody(req);
			const out = mentorSparring.deleteSample(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		// ---- Kurolace 本地 INT8 ONNX 精排状态与实机测试 / 每日健康灯 / 自我身份账本 ----
		if (method === 'GET' && cleanPath === '/reranker/status') {
			const st = reranker?.status?.() ?? { enabled: false, backend: 'disabled', vocabReady: false, onnxReady: false, sessionLoaded: false };
			return sendJson(res, 200, {
				ok: true,
				status: st,
				modelReady: Boolean(st.vocabReady && st.onnxReady)
			});
		}

		if (method === 'POST' && cleanPath === '/reranker/test') {
			if (!reranker) return sendJson(res, 503, { ok: false, error: 'Kurolace 精排器未挂载' });
			const body = await readJsonBody(req);
			const query = String(body?.query || '我养的猫叫什么名字，喜欢吃啥？').trim();
			const rawDocs = Array.isArray(body?.documents) && body.documents.length > 0
				? body.documents
				: [
					'昨天晚上十点在楼下超市买了两瓶气泡水',
					'主人养了一只橘猫叫芒果，最爱吃冻干鸡肉',
					'上次聊过周末打算去公园骑车'
				];
			const cands = rawDocs.map((doc, idx) => ({
				mem: { id: `test_${idx}`, kind: 'fact', content: String(doc) },
				finalScore: Number((0.62 - idx * 0.03).toFixed(4)),
				normalizedScore: Number((0.60 - idx * 0.04).toFixed(4))
			}));
			const resRr = await reranker.rerank(query, cands, { allowFpGate: body?.allowFpGate !== false });
			return sendJson(res, 200, {
				ok: resRr.ok !== false,
				skipped: Boolean(resRr.skipped),
				reason: resRr.reason || '',
				backend: resRr.backend || reranker.lastStatus?.backend || 'unknown',
				fpGated: Boolean(resRr.fpGated),
				gate: resRr.gate || 'pass',
				maxLogit: resRr.maxLogit ?? null,
				latencyMs: resRr.latencyMs ?? reranker.lastStatus?.latencyMs ?? null,
				items: (resRr.items || []).map((x) => ({
					id: x.mem?.id,
					content: x.mem?.content,
					rerankLogit: x.rerankLogit ?? null,
					rerankProb: x.rerankProb ?? null,
					finalScore: x.finalScore
				}))
			});
		}

		if (method === 'GET' && cleanPath === '/metrics/health') {
			const agg = metrics ?? new MetricsAggregator(db);
			const todaySnap = agg.persistDaily({
				rerankerStatus: reranker?.status?.() ?? null,
				vectorCoverage: worker?.coverage?.() ?? null
			});
			return sendJson(res, 200, {
				ok: true,
				...todaySnap,
				recent: agg.listRecentDaily(7)
			});
		}

		if (method === 'GET' && cleanPath === '/identity') {
			const store = identityStore ?? pipeline?.identityStore ?? new PersonaIdentityStore(db);
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const selfEntity = ensureSelfEntity(db, getConfig()?.persona || {});
			const rituals = db.prepare('SELECT * FROM rituals ORDER BY count DESC LIMIT 12').all();
			return sendJson(res, 200, {
				ok: true,
				selfIdentity: selfEntity,
				stances: store.listStances(30),
				preferences: store.listPreferences(30),
				quirks: store.listQuirks(20),
				values: store.listValues(12),
				personEdges: listPersonEdges(db, ownerId, 20),
				rituals
			});
		}

		if (method === 'POST' && cleanPath === '/identity') {
			const store = identityStore ?? pipeline?.identityStore ?? new PersonaIdentityStore(db);
			const body = await readJsonBody(req);
			const kind = String(body?.kind || '').trim();
			if (kind === 'stance') {
				const saved = store.upsertStance(body ?? {});
				return sendJson(res, saved ? 200 : 400, saved ? { ok: true, item: saved } : { ok: false, error: '缺少 topic/stance' });
			}
			if (kind === 'preference') {
				const saved = store.upsertPreference(body ?? {});
				return sendJson(res, saved ? 200 : 400, saved ? { ok: true, item: saved } : { ok: false, error: '缺少 topic' });
			}
			if (kind === 'quirk') {
				const saved = store.upsertQuirk(body ?? {});
				return sendJson(res, saved ? 200 : 400, saved ? { ok: true, item: saved } : { ok: false, error: '缺少 description' });
			}
			if (kind === 'value') {
				const saved = store.upsertValue(body ?? {});
				return sendJson(res, saved ? 200 : 400, saved ? { ok: true, item: saved } : { ok: false, error: '缺少 name' });
			}
			if (kind === 'person_edge') {
				const saved = upsertPersonEdge(db, body ?? {});
				return sendJson(res, saved ? 200 : 400, saved ? { ok: true, item: saved } : { ok: false, error: '缺少 a/b' });
			}
			return sendJson(res, 400, { ok: false, error: 'kind 须为 stance | preference | quirk | value | person_edge' });
		}

		if (method === 'POST' && cleanPath === '/debug/counterfactual') {
			if (!pipeline || typeof pipeline.simulateCounterfactual !== 'function') {
				return sendJson(res, 503, { ok: false, error: '反事实沙盘推演未挂载' });
			}
			const body = await readJsonBody(req);
			const simulation = await pipeline.simulateCounterfactual(body ?? {});
			return sendJson(res, 200, { ok: true, simulation });
		}

		if (method === 'POST' && cleanPath === '/system/upgrade-legacy') {
			const body = await readJsonBody(req);
			const out = await runLegacyDataUpgrade(db, {
				config: getConfig(),
				reranker,
				dryRun: body?.dryRun === true,
				rebalanceTiers: body?.rebalanceTiers === true
			});
			return sendJson(res, 200, out);
		}

		if (method === 'GET' && cleanPath === '/life/status') {
			if (!lifeEngine) return sendJson(res, 503, { ok: false, error: '仿生自主生活引擎未挂载' });
			return sendJson(res, 200, { ok: true, ...lifeEngine.status() });
		}

		if (method === 'POST' && cleanPath === '/life/tick') {
			if (!lifeEngine) return sendJson(res, 503, { ok: false, error: '仿生自主生活引擎未挂载' });
			const body = await readJsonBody(req);
			const tickOut = lifeEngine.tick({
				dtMinutes: Math.max(1, Math.min(240, Number(body?.dtMinutes || 15))),
				seed: Number(body?.seed ?? 42)
			});
			return sendJson(res, 200, { ok: true, tick: tickOut, status: lifeEngine.status() });
		}

		if (method === 'POST' && cleanPath === '/life/replay') {
			const body = await readJsonBody(req);
			const replay = lifeEngine
				? lifeEngine.replay({
					dayKey: body?.dayKey || undefined,
					seed: Number(body?.seed ?? 42),
					stepMin: Number(body?.stepMin || 15)
				})
				: replayDay({
					db,
					dayKey: body?.dayKey || undefined,
					seed: Number(body?.seed ?? 42),
					stepMin: Number(body?.stepMin || 15),
					moodPct: Number(body?.moodPct ?? 60)
				});
			return sendJson(res, 200, { ok: true, replay });
		}

		if (method === 'GET' && cleanPath === '/slang/batches') {
			return sendJson(res, 200, { ok: true, batches: listSlangBatches(db) });
		}

		if (method === 'POST' && cleanPath === '/slang/rollback') {
			const body = await readJsonBody(req);
			const out = rollbackSlangBatch(db, String(body?.batchId || '').trim());
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'GET' && cleanPath === '/insights') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const scope = urlObj.searchParams.get('scope') || 'private';
			const limit = Math.min(20, Math.max(1, Number(urlObj.searchParams.get('limit') || 6)));
			return sendJson(res, 200, { ok: true, insights: listActiveInsights(db, { ownerId, scope, limit }) });
		}

		if (method === 'POST' && cleanPath === '/insights/refute') {
			const body = await readJsonBody(req);
			const id = String(body?.id || '').trim();
			if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' });
			const refuted = refuteInsight(db, id);
			return sendJson(res, 200, { ok: true, refuted: Boolean(refuted), id });
		}

		if (method === 'GET' && cleanPath === '/alerts') {
			const agg = metrics ?? new MetricsAggregator(db);
			const limit = Math.min(100, Math.max(1, Number(urlObj.searchParams.get('limit') || 30)));
			const includeResolved = urlObj.searchParams.get('includeResolved') === '1';
			return sendJson(res, 200, {
				ok: true,
				conservativeMode: agg.isConservativeMode(),
				alerts: agg.listAlerts({ limit, includeResolved })
			});
		}

		if (method === 'POST' && cleanPath === '/alerts/resolve') {
			const body = await readJsonBody(req);
			const id = String(body?.id || '').trim();
			if (id) {
				db.prepare('UPDATE alert_log SET resolved = 1 WHERE id = ?').run(id);
			} else {
				db.prepare('UPDATE alert_log SET resolved = 1 WHERE resolved = 0').run();
			}
			return sendJson(res, 200, { ok: true, resolvedId: id || '*' });
		}

		if (method === 'POST' && cleanPath === '/memory/rebuild-raw') {
			const body = await readJsonBody(req);
			const dir = dataDir || resolveDataDir();
			const dateKey = String(body?.dateKey || '').trim();
			if (body?.dryRun === true) {
				const check = checkRawLogIntegrity(db, { dataDir: dir, dateKey });
				return sendJson(res, 200, { ok: true, dryRun: true, check });
			}
			const rebuilt = rebuildLedgerFromRawLogs(db, { dataDir: dir, dateKey });
			return sendJson(res, rebuilt.ok ? 200 : 400, rebuilt);
		}

		if (method === 'POST' && cleanPath === '/stickers/clear-group') {
			if (!stickerStore) return sendJson(res, 503, { ok: false, error: '表情包仓库未挂载' });
			const body = await readJsonBody(req);
			const gid = String(body?.groupId || '').trim();
			if (!gid) return sendJson(res, 400, { ok: false, error: '缺少 groupId' });
			return sendJson(res, 200, { ok: true, removed: Number(stickerStore.clearByGroup(db, gid) || 0) });
		}

		if (method === 'GET' && cleanPath === '/life/draftbox') {
			const limit = Math.min(30, Math.max(1, Number(urlObj.searchParams.get('limit') || 12)));
			const drafts = db.prepare('SELECT * FROM life_draftbox WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
				.all(String(urlObj.searchParams.get('ownerId') || 'user:master'), limit);
			const shareGate = getKv(db, SHARE_FEEDBACK_KV, { quietUntil: 0, capHalvedUntil: 0 });
			return sendJson(res, 200, { ok: true, drafts, shareGate });
		}

		if (method === 'POST' && cleanPath === '/life/draftbox/feedback') {
			const body = await readJsonBody(req);
			const next = recordShareFeedback(db, { negative: body?.negative !== false });
			return sendJson(res, 200, { ok: true, shareGate: next });
		}

		if (method === 'GET' && cleanPath === '/life/private') {
			const limit = Math.min(30, Math.max(1, Number(urlObj.searchParams.get('limit') || 10)));
			const entries = db.prepare('SELECT id, day_key, kind, fragment_hint, mood_tint, share_policy, ask_count, created_at FROM private_events ORDER BY created_at DESC LIMIT ?').all(limit);
			return sendJson(res, 200, { ok: true, entries });
		}

		if (method === 'POST' && cleanPath === '/life/private/inquire') {
			const body = await readJsonBody(req);
			const out = handlePrivateDiaryInquiry(db, String(body?.id || ''));
			return sendJson(res, 200, { ok: true, ...out });
		}

		if (method === 'GET' && cleanPath === '/body/state') {
			const engine = lifeEngine?.bodyEngine ?? new BodyEngine(db);
			const state = engine.getState();
			const modifiers = engine.computeModifiers(state);
			const recentEvents = db.prepare('SELECT id, kind, delta_json, note, created_at FROM body_events ORDER BY created_at DESC LIMIT 10').all();
			return sendJson(res, 200, { ok: true, state, modifiers, recentEvents });
		}

		if (method === 'POST' && cleanPath === '/body/action') {
			const body = await readJsonBody(req);
			const engine = lifeEngine?.bodyEngine ?? new BodyEngine(db);
			const act = String(body?.action || '').trim().toLowerCase();
			let nextState = null;
			if (act === 'meal') nextState = engine.recordMeal({ note: String(body?.note || '干了顿正经饭') });
			else if (act === 'rest') nextState = engine.recordRest({ hours: Number(body?.hours || 7), note: String(body?.note || '好好睡了一觉') });
			else if (act === 'illness') nextState = engine.triggerMildIllness({ durationHours: Number(body?.durationHours || 54), note: String(body?.note || '轻微着凉') });
			else if (act === 'cycle') {
				const cur = engine.getState();
				const enabled = typeof body?.enabled === 'boolean' ? body.enabled : !Boolean(cur.cycle_enabled);
				nextState = engine.setCycleEnabled(enabled, { cycleDay: body?.cycleDay ?? null });
			} else {
				return sendJson(res, 400, { ok: false, error: 'action 须为 meal | rest | illness | cycle' });
			}
			return sendJson(res, 200, { ok: true, state: nextState, modifiers: engine.computeModifiers(nextState) });
		}

		if (method === 'GET' && cleanPath === '/affect/episodes') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const aff = affect ?? pipeline?.affect ?? null;
			const openEpisodes = aff?.listOpenEpisodes?.(ownerId, 10) ?? db.prepare("SELECT * FROM emotion_episodes WHERE owner_id = ? AND status IN ('open','broached','suppressed') ORDER BY updated_at DESC LIMIT 10").all(ownerId);
			const recentEpisodes = db.prepare('SELECT * FROM emotion_episodes WHERE owner_id = ? ORDER BY updated_at DESC LIMIT 10').all(ownerId);
			return sendJson(res, 200, { ok: true, ownerId, openEpisodes, recentEpisodes });
		}

		if (method === 'POST' && cleanPath === '/affect/episodes/resolve') {
			const body = await readJsonBody(req);
			const aff = affect ?? pipeline?.affect ?? null;
			const id = String(body?.id || '').trim();
			const ownerId = String(body?.ownerId || 'user:master').trim();
			if (id) {
				const resolved = aff ? aff.resolveEpisode(id) : (db.prepare("UPDATE emotion_episodes SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE id = ?").run(Date.now(), Date.now(), id).changes > 0);
				return sendJson(res, 200, { ok: true, resolved: Boolean(resolved), id });
			}
			const nowTs = Date.now();
			const r = db.prepare("UPDATE emotion_episodes SET status = 'resolved', resolved_at = ?, updated_at = ? WHERE owner_id = ? AND status IN ('open','broached','suppressed')").run(nowTs, nowTs, ownerId);
			return sendJson(res, 200, { ok: true, resolvedCount: r.changes });
		}

		if (method === 'POST' && cleanPath === '/slang/sandwich-distill') {
			if (!groupLearner) return sendJson(res, 503, { ok: false, error: '群学习模块未挂载' });
			const body = await readJsonBody(req);
			const scope = String(body?.scope || '').trim();
			const scopes = scope ? [scope] : groupLearner.listActiveScopes().map((s) => s.scope).slice(0, 6);
			const results = [];
			for (const sc of scopes) {
				const lines = Array.isArray(body?.lines) && body.lines.length > 0
					? body.lines
					: (groupLearner.getBufferedLines?.(sc) ?? []).map((l, i) => ({
						id: l?.msgId || l?.id || `sw_${i}`,
						userId: String(l?.userId || ''),
						nickname: String(l?.nickname || ''),
						text: String(l?.text || ''),
						ts: Number(l?.at || l?.ts) || Date.now()
					}));
				const out = await groupLearner.distillWithSandwich(sc, lines);
				results.push({ scope: sc, ...out });
			}
			return sendJson(res, 200, { ok: true, results });
		}

		if (method === 'POST' && cleanPath === '/insights/distill') {
			const body = await readJsonBody(req);
			const ownerId = String(body?.ownerId || 'user:master');
			const scope = String(body?.scope || 'private');
			const distilled = distillInsights(db, { ownerId, scope });
			return sendJson(res, 200, {
				ok: true,
				distilledCount: distilled.length,
				insights: listActiveInsights(db, { ownerId, scope, limit: 12 })
			});
		}
		// Track B: keep this dispatch independent of the panel and the other track.
		if (/^\/(?:timeline|cognitive|eval|proactive\/desktop)\//u.test(cleanPath)) {
			return handleTrackB({ req, res, method, cleanPath, urlObj, db, pipeline, proactive, getConfig });
		}

		// ---- Track A: 共处感知 / 实时灵魂事件总线 / 共享手账内部梗共玩 / 副语言解析 ----
		if (method === 'GET' && cleanPath === '/presence/status') {
			if (!ambientPresence) return sendJson(res, 503, { ok: false, error: '共处感知引擎未挂载' });
			return sendJson(res, 200, ambientPresence.status());
		}

		if (method === 'POST' && cleanPath === '/presence/probe') {
			if (!ambientPresence) return sendJson(res, 503, { ok: false, error: '共处感知引擎未挂载' });
			const out = await ambientPresence.probeMedia({ force: true });
			return sendJson(res, 200, { ...out, status: ambientPresence.status() });
		}

		if (method === 'POST' && cleanPath === '/presence/workflow') {
			if (!ambientPresence) return sendJson(res, 503, { ok: false, error: '共处感知引擎未挂载' });
			const body = await readJsonBody(req);
			const resWf = ambientPresence.recordWorkflowEvent({
				kind: body?.kind || 'turn_end',
				detail: body?.detail || '',
				app: body?.app || 'dsh'
			});
			return sendJson(res, 200, { ok: true, workflow: resWf });
		}

		if (method === 'GET' && cleanPath === '/events/stream') {
			if (!soulBus) return sendJson(res, 503, { ok: false, error: '灵魂事件总线未挂载' });
			soulBus.subscribe(req, res);
			return;
		}

		if (method === 'GET' && cleanPath === '/events/latest') {
			if (!soulBus) return sendJson(res, 503, { ok: false, error: '灵魂事件总线未挂载' });
			const limit = Number(urlObj.searchParams.get('limit') || 20);
			return sendJson(res, 200, {
				ok: true,
				snapshot: soulBus.snapshot(),
				subscribers: soulBus.subscriberCount(),
				events: soulBus.recent(limit)
			});
		}

		if (method === 'GET' && cleanPath === '/cognition/telemetry') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const scope = urlObj.searchParams.get('scope') === 'group' ? 'group' : 'private';
			const groupId = scope === 'group' ? (urlObj.searchParams.get('groupId') || '') : '';
			const cfgNow = getConfig?.() ?? {};
			const syn = getSynapticStats(db, { ownerId, scope, groupId });
			const evc = getEvcTelemetry(db, { ownerId, scope, groupId });
			const lifeSt = getKv(db, 'life.state', {}) || {};
			const busCog = soulBus?.snapshot?.()?.cognition || null;
			const v2Kv = getKv(db, 'cognition.v2.telemetry', {}) || {};
			let reopenedInsights = 0;
			try {
				reopenedInsights = Number(db.prepare(`
					SELECT COUNT(*) AS n FROM insight_nodes
					WHERE owner_id = ? AND scope = ? AND (scope <> 'group' OR group_id = ?)
						AND refuted = 0 AND state = 'reopened'
				`).get(ownerId, scope, groupId)?.n) || 0;
			} catch { /* old table */ }
			return sendJson(res, 200, {
				ok: true,
				config: cfgNow.cognitionLoop || {},
				v2: {
					reopenedInsights,
					rawBackreads: Number(v2Kv.rawBackreads) || 0,
					peripheralTrials: Number(v2Kv.peripheralTrials) || 0,
					peripheralHits: Number(v2Kv.peripheralHits) || 0
				},
				regions: {
					hippocampus: syn,
					amygdala: busCog?.amygdala || { salience: syn.peakSalience || 0, prpTriggered: false, dominantAxis: 'neutral', occEmotion: 'calm' },
					dmn: {
						charge: Number(Number(lifeSt.dmnCharge || 0).toFixed(3)),
						polishMode: (Number(cfgNow.cognitionLoop?.dmnFlashPolishDailyCap) || 0) >= 1 ? 'flash_cap_1' : 'zero_llm',
						hasThought: Boolean(busCog?.dmn?.hasThought)
					},
					pfc: {
						action: evc.lastDecision?.action || busCog?.pfc?.action || 'idle',
						evcScore: Number(evc.lastDecision?.evc_score ?? busCog?.pfc?.evcScore ?? 0),
						lastCredit: Number(evc.lastCredit?.credit_reward ?? busCog?.pfc?.lastCredit ?? 0),
						trackedBuckets: evc.trackedBuckets || 0
					},
					model: busCog?.model || { tier: String(cfgNow.models?.reasoningEffort || 'high'), fallback: false }
				}
			});
		}

		if (method === 'GET' && cleanPath === '/cognition/dreams') {
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const status = urlObj.searchParams.get('status') || 'pending';
			const limit = Number(urlObj.searchParams.get('limit')) || 20;
			return sendJson(res, 200, { ok: true, proposals: listDreamProposals(db, { ownerId, status, limit }) });
		}

		if (method === 'POST' && cleanPath === '/cognition/dreams/generate') {
			const body = await readJsonBody(req);
			const proposals = generateDreamProposals(db, {
				ownerId: body?.ownerId || 'user:master',
				scope: body?.scope === 'group' ? 'group' : 'private',
				maxProposals: Number(body?.maxProposals) || 4
			});
			return sendJson(res, 200, { ok: true, created: proposals.length, proposals });
		}

		if (method === 'POST' && cleanPath === '/cognition/dreams/review') {
			const body = await readJsonBody(req);
			const id = String(body?.id || '').trim();
			const action = String(body?.action || '').trim();
			if (!id || !['apply', 'reject', 'undo'].includes(action)) {
				return sendJson(res, 400, { ok: false, error: '需要合法的 id 和 action (apply|reject|undo)' });
			}
			const out = action === 'apply'
				? applyDreamProposal(db, id)
				: (action === 'undo' ? undoDreamProposal(db, id) : rejectDreamProposal(db, id));
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/events/emit') {
			if (!soulBus) return sendJson(res, 503, { ok: false, error: '灵魂事件总线未挂载' });
			const body = await readJsonBody(req);
			const evt = soulBus.emit(body?.type || 'state', body?.payload ?? body ?? {});
			return sendJson(res, 200, { ok: true, event: evt, subscribers: soulBus.subscriberCount() });
		}

		if (method === 'GET' && cleanPath === '/shared/overview') {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const channelId = urlObj.searchParams.get('channelId') || '';
			return sendJson(res, 200, {
				ok: true,
				ownerId,
				insideJokes: sharedSpace.listInsideJokes({ ownerId, limit: 40 }),
				artifacts: sharedSpace.listArtifacts({ ownerId, limit: 40 }),
				activeCoplay: sharedSpace.getActiveCoplay({ ownerId, channelId })
			});
		}

		if (method === 'POST' && cleanPath === '/shared/inside-jokes') {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const body = await readJsonBody(req);
			const out = sharedSpace.addInsideJoke(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'DELETE' && cleanPath.startsWith('/shared/inside-jokes/')) {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const id = decodeURIComponent(cleanPath.slice('/shared/inside-jokes/'.length));
			return sendJson(res, 200, { ok: true, deleted: sharedSpace.deleteInsideJoke(id) });
		}

		if (method === 'POST' && cleanPath === '/shared/artifacts') {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const body = await readJsonBody(req);
			const out = sharedSpace.addArtifact(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath.startsWith('/shared/artifacts/') && cleanPath.endsWith('/pin')) {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const id = decodeURIComponent(cleanPath.slice('/shared/artifacts/'.length, -'/pin'.length));
			const out = sharedSpace.toggleArtifactPin(id);
			return sendJson(res, out ? 200 : 404, out || { ok: false, error: '未找到该物件' });
		}

		if (method === 'DELETE' && cleanPath.startsWith('/shared/artifacts/')) {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const id = decodeURIComponent(cleanPath.slice('/shared/artifacts/'.length));
			return sendJson(res, 200, { ok: true, deleted: sharedSpace.deleteArtifact(id) });
		}

		if (method === 'GET' && cleanPath === '/shared/coplay') {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const channelId = urlObj.searchParams.get('channelId') || '';
			return sendJson(res, 200, { ok: true, active: sharedSpace.getActiveCoplay({ ownerId, channelId }) });
		}

		if (method === 'POST' && cleanPath === '/shared/coplay/start') {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const body = await readJsonBody(req);
			return sendJson(res, 200, sharedSpace.startCoplay(body ?? {}));
		}

		if (method === 'POST' && cleanPath === '/shared/coplay/end') {
			if (!sharedSpace) return sendJson(res, 503, { ok: false, error: '共享空间模块未挂载' });
			const body = await readJsonBody(req);
			const out = sharedSpace.endCoplay(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/media/paralinguistic/analyze') {
			const body = await readJsonBody(req);
			const parsed = parseSenseVoiceTags(String(body?.rawText ?? body?.text ?? ''));
			return sendJson(res, 200, { ok: true, ...parsed });
		}

		// ---- Track A Wave 2: 气象节气 / 桌面挂件 / VTube Studio / 共玩题库 / 关系明信片 / CCv3 互通 ----
		if (method === 'GET' && cleanPath === '/presence/environment') {
			if (!environmentSense) return sendJson(res, 503, { ok: false, error: '气象节气引擎未挂载' });
			return sendJson(res, 200, environmentSense.status());
		}

		if (method === 'POST' && cleanPath === '/presence/environment/refresh') {
			if (!environmentSense) return sendJson(res, 503, { ok: false, error: '气象节气引擎未挂载' });
			const body = await readJsonBody(req);
			const out = await environmentSense.refreshWeather({
				force: true,
				city: body?.city || '',
				lat: body?.lat ?? null,
				lon: body?.lon ?? null
			});
			return sendJson(res, 200, { ...out, status: environmentSense.status() });
		}

		if (method === 'GET' && cleanPath === '/overlay/pet') {
			const fullPath = String(urlObj.pathname || cleanPath);
			const apiBase = fullPath.endsWith(cleanPath) && cleanPath !== '/'
				? (fullPath.slice(0, fullPath.length - cleanPath.length) || '/api/plugins/fish-core')
				: '/api/plugins/fish-core';
			const html = renderPetOverlayHtml({
				apiBase,
				personaName: getConfig()?.persona?.name || '小鱼',
				transparent: urlObj.searchParams.get('transparent') === '1',
				compact: urlObj.searchParams.get('compact') === '1',
				initialSnapshot: soulBus?.snapshot?.() ?? {}
			});
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
			res.end(html);
			return;
		}

		if (method === 'POST' && cleanPath === '/overlay/interact') {
			const body = await readJsonBody(req);
			const action = String(body?.action || 'poke').trim().toLowerCase();
			const react = action === 'headpat'
				? { emotion: 'affectionate', stickerId: 'whale-love', bubbleText: '嘿嘿，被摸摸头了好舒服～' }
				: { emotion: 'shy', stickerId: 'whale-shy', bubbleText: '呜哇干嘛突然戳人家啦！' };
			const evt = soulBus?.emit?.('interact', { action, ...react, phase: 'idle' }) ?? null;
			return sendJson(res, 200, { ok: true, action, ...react, event: evt, state: evt?.state ?? react });
		}

		if (method === 'GET' && cleanPath === '/embodiment/vts/status') {
			if (!vtsBridge) return sendJson(res, 503, { ok: false, error: 'VTS 桥接未挂载' });
			return sendJson(res, 200, vtsBridge.status());
		}

		if (method === 'POST' && cleanPath === '/embodiment/vts/connect') {
			if (!vtsBridge) return sendJson(res, 503, { ok: false, error: 'VTS 桥接未挂载' });
			return sendJson(res, 200, vtsBridge.connect());
		}

		if (method === 'POST' && cleanPath === '/embodiment/vts/disconnect') {
			if (!vtsBridge) return sendJson(res, 503, { ok: false, error: 'VTS 桥接未挂载' });
			return sendJson(res, 200, vtsBridge.disconnect());
		}

		if (method === 'POST' && cleanPath === '/embodiment/vts/test-hotkey') {
			if (!vtsBridge) return sendJson(res, 503, { ok: false, error: 'VTS 桥接未挂载' });
			const body = await readJsonBody(req);
			const out = vtsBridge.triggerHotkey(String(body?.hotkeyID || body?.hotkey || ''));
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'GET' && cleanPath === '/shared/rituals/turtle-soup') {
			if (!coplayRituals) return sendJson(res, 503, { ok: false, error: '轻共玩题库未挂载' });
			return sendJson(res, 200, { ok: true, bank: coplayRituals.listTurtleSoupBank() });
		}

		if (method === 'POST' && cleanPath === '/shared/rituals/turtle-soup/draw') {
			if (!coplayRituals) return sendJson(res, 503, { ok: false, error: '轻共玩题库未挂载' });
			const body = await readJsonBody(req);
			return sendJson(res, 200, coplayRituals.drawTurtleSoup(body ?? {}));
		}

		if (method === 'POST' && cleanPath === '/shared/rituals/turtle-soup/hint') {
			if (!coplayRituals) return sendJson(res, 503, { ok: false, error: '轻共玩题库未挂载' });
			const body = await readJsonBody(req);
			const out = coplayRituals.revealTurtleSoupHint(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/shared/rituals/fortune') {
			if (!coplayRituals) return sendJson(res, 503, { ok: false, error: '每日鲸鱼签未挂载' });
			const body = await readJsonBody(req);
			return sendJson(res, 200, coplayRituals.drawDailyFortune(body ?? {}));
		}

		if (method === 'POST' && cleanPath === '/shared/rituals/deep-talk') {
			if (!coplayRituals) return sendJson(res, 503, { ok: false, error: '深度问答卡未挂载' });
			const body = await readJsonBody(req);
			return sendJson(res, 200, coplayRituals.drawDeepTalk(body ?? {}));
		}

		if (method === 'GET' && cleanPath === '/shared/chronicle') {
			if (!db) return sendJson(res, 503, { ok: false, error: '数据库未挂载' });
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const days = Number(urlObj.searchParams.get('days') || 7);
			const chronicle = buildRelationshipChronicle(db, sharedSpace, {
				ownerId,
				days,
				personaName: getConfig()?.persona?.name || '小鱼',
				masterName: getConfig()?.persona?.masterName || '你'
			});
			return sendJson(res, 200, { ok: true, chronicle });
		}

		if (method === 'GET' && cleanPath === '/shared/chronicle/card') {
			if (!db) return sendJson(res, 503, { ok: false, error: '数据库未挂载' });
			const ownerId = urlObj.searchParams.get('ownerId') || 'user:master';
			const days = Number(urlObj.searchParams.get('days') || 7);
			const fmt = String(urlObj.searchParams.get('format') || 'html').toLowerCase();
			const fullPath = String(urlObj.pathname || cleanPath);
			const apiBase = fullPath.endsWith(cleanPath) && cleanPath !== '/'
				? (fullPath.slice(0, fullPath.length - cleanPath.length) || '/api/plugins/fish-core')
				: '/api/plugins/fish-core';
			const chronicle = buildRelationshipChronicle(db, sharedSpace, {
				ownerId,
				days,
				personaName: getConfig()?.persona?.name || '小鱼',
				masterName: getConfig()?.persona?.masterName || '你'
			});
			if (fmt === 'svg') {
				res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8' });
				res.end(renderKeepsakeCardSvg(chronicle));
				return;
			}
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
			res.end(renderKeepsakeCardHtml(chronicle, { apiBase }));
			return;
		}

		if (method === 'GET' && cleanPath === '/persona/ccv3/export') {
			const wb = worldbook || (db ? new WorldbookStore(db) : null);
			const card = exportPersonaToCcv3({
				config: getConfig?.() ?? {},
				identityStore,
				worldbookStore: wb,
				sharedSpace
			});
			const fmt = String(urlObj.searchParams.get('format') || 'json').toLowerCase();
			if (fmt === 'png') {
				const png = exportPersonaToCcv3Png({ card });
				res.writeHead(200, {
					'content-type': 'image/png',
					'content-disposition': 'attachment; filename="fish-core-ccv3.png"'
				});
				res.end(png);
				return;
			}
			return sendJson(res, 200, { ok: true, card });
		}

		if (method === 'POST' && cleanPath === '/persona/ccv3/import') {
			const body = await readJsonBody(req, 4 * 1024 * 1024);
			const payload = body?.card ?? body?.pngBase64 ?? body?.raw ?? body;
			const parsed = parseCcv3Payload(payload);
			if (!parsed.ok) return sendJson(res, 400, { ok: false, error: parsed.error || '角色卡解析失败' });
			const wb = worldbook || (db ? new WorldbookStore(db) : null);
			const applied = applyCcv3Import({
				parsed,
				saveConfig,
				worldbookStore: wb,
				identityStore,
				scope: String(body?.scope || 'global'),
				dryRun: Boolean(body?.dryRun)
			});
			return sendJson(res, applied.ok ? 200 : 400, applied);
		}

		// ---- Track A Wave 3: 实时语音通话舱 / 显式共赏 / 便携加密灵魂胶囊 / 外部协议适配器 ----
		if (method === 'GET' && cleanPath === '/overlay/voice-call') {
			const fullPath = String(urlObj.pathname || cleanPath);
			const apiBase = fullPath.endsWith(cleanPath) && cleanPath !== '/'
				? (fullPath.slice(0, fullPath.length - cleanPath.length) || '/api/plugins/fish-core')
				: '/api/plugins/fish-core';
			const html = renderVoiceCallHtml({
				apiBase,
				personaName: getConfig()?.persona?.name || '小鱼',
				initialSnapshot: soulBus?.snapshot?.() ?? {},
				vadThreshold: getConfig()?.voiceCall?.vadThreshold ?? 0.035,
				bargeInEnabled: getConfig()?.voiceCall?.bargeInEnabled !== false
			});
			res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
			res.end(html);
			return;
		}

		if (method === 'GET' && cleanPath === '/media/voice/call-status') {
			if (!voiceCall) return sendJson(res, 503, { ok: false, error: '语音通话舱未挂载' });
			return sendJson(res, 200, voiceCall.status());
		}

		if (method === 'POST' && cleanPath === '/media/voice/call-turn') {
			if (!voiceCall) return sendJson(res, 503, { ok: false, error: '语音通话舱未挂载' });
			const body = await readJsonBody(req, 8 * 1024 * 1024);
			const out = await voiceCall.handleCallTurn(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/media/voice/call-barge-in') {
			if (!voiceCall) return sendJson(res, 503, { ok: false, error: '语音通话舱未挂载' });
			const body = await readJsonBody(req);
			return sendJson(res, 200, voiceCall.recordBargeIn(body ?? {}));
		}

		if (method === 'GET' && cleanPath === '/presence/cowatch') {
			if (!coWatch) return sendJson(res, 503, { ok: false, error: '共赏引擎未挂载' });
			return sendJson(res, 200, coWatch.status());
		}

		if (method === 'POST' && cleanPath === '/presence/cowatch/video') {
			if (!coWatch) return sendJson(res, 503, { ok: false, error: '共赏引擎未挂载' });
			const body = await readJsonBody(req);
			const out = await coWatch.startVideoSession(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/presence/cowatch/lyrics') {
			if (!coWatch) return sendJson(res, 503, { ok: false, error: '共赏引擎未挂载' });
			const body = await readJsonBody(req);
			const out = coWatch.startLyricSession(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/presence/cowatch/beat') {
			if (!coWatch) return sendJson(res, 503, { ok: false, error: '共赏引擎未挂载' });
			const body = await readJsonBody(req);
			const out = coWatch.addReactionBeat(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/presence/cowatch/end') {
			if (!coWatch) return sendJson(res, 503, { ok: false, error: '共赏引擎未挂载' });
			const body = await readJsonBody(req);
			const out = coWatch.endSession(body ?? {});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/shared/capsule/export') {
			const body = await readJsonBody(req);
			const wb = worldbook || (db ? new WorldbookStore(db) : null);
			const capsule = exportSoulCapsule({
				db,
				config: getConfig?.() ?? {},
				identityStore,
				worldbookStore: wb,
				sharedSpace,
				passphrase: String(body?.passphrase || '')
			});
			return sendJson(res, 200, { ok: true, capsule });
		}

		if (method === 'POST' && cleanPath === '/shared/capsule/import') {
			const body = await readJsonBody(req, 4 * 1024 * 1024);
			const rawCapsule = body?.capsule ?? body;
			const passphrase = String(body?.passphrase || '');
			const wb = worldbook || (db ? new WorldbookStore(db) : null);
			if (body?.inspectOnly) {
				const check = inspectSoulCapsule(rawCapsule, { passphrase });
				return sendJson(res, check.ok ? 200 : 400, check);
			}
			const out = importSoulCapsule({
				capsule: rawCapsule,
				passphrase,
				dryRun: body?.dryRun !== false,
				db,
				restoreRelation: body?.restoreRelation !== false,
				saveConfig,
				worldbookStore: wb,
				identityStore,
				sharedSpace
			});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'GET' && cleanPath === '/embodiment/adapters/status') {
			if (!webhookDispatcher) return sendJson(res, 503, { ok: false, error: '外部协议适配器未挂载' });
			return sendJson(res, 200, webhookDispatcher.status());
		}

		if (method === 'GET' && cleanPath === '/embodiment/adapters/preview') {
			if (!webhookDispatcher) return sendJson(res, 503, { ok: false, error: '外部协议适配器未挂载' });
			return sendJson(res, 200, { ok: true, formats: webhookDispatcher.previewFormats() });
		}

		if (method === 'POST' && cleanPath === '/embodiment/adapters/test-webhook') {
			if (!webhookDispatcher) return sendJson(res, 503, { ok: false, error: '外部协议适配器未挂载' });
			const body = await readJsonBody(req);
			const evt = soulBus?.emit?.('bubble', {
				emotion: body?.emotion || 'warm',
				text: String(body?.text || '协议适配器测试消息～')
			}) ?? { type: 'reply', text: '协议适配器测试消息～' };
			const out = await webhookDispatcher.pushEvent(evt, { force: true });
			return sendJson(res, out.ok ? 200 : 400, { ...out, status: webhookDispatcher.status() });
		}

		// ==== Wave 3 (v0.4.0): 鱼缸生活模式、B-PACE、EP-CIG、多鱼缸、性格体检与领养向导 ====
		if (cleanPath === '/room/margin' || cleanPath === '/room/consolidation') {
			res.setHeader?.('Cache-Control', 'private, no-store');
			if (method !== 'GET') return sendJson(res, 405, { ok:false });
			const params = urlObj.searchParams;
			const margin = cleanPath === '/room/margin';
			if (!privateRoomPanel(req, gate, db) || [...params].some(([k]) => !margin || k !== 'arcId')) {
				return sendJson(res, 403, { ok:false, error:'仅限本机主人在房间查看' });
			}
			const now = Date.now();
			const cfg = getConfig?.() || {};
			if (!margin) return sendJson(res, 200, { ok:true, review:roomReview(db, cfg, now) });
			const arcId = params.get('arcId');
			if (params.getAll('arcId').length !== 1 || !/^arc_[0-9a-f-]{36}$/u.test(arcId)) return sendJson(res, 400, { ok:false });
			const arc = db.prepare("SELECT * FROM pursuit_arcs WHERE id = ? AND owner_id = 'user:master'").get(arcId);
			const diff = arc && readCardMarginDiff(db, arc, { now, enabled:runtimeProfile().lifeClock });
			return sendJson(res, 200, { ok:true, margin:diff || null });
		}
		if (method === 'GET' && cleanPath === '/room/snapshot') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			const cfg = getConfig?.() ?? {};
			const now = Date.now();
			const snapshot = buildRoomSnapshot(db, { ownerId, now });
			const privatePanel = ownerId === 'user:master' && !urlObj.search && privateRoomPanel(req, gate, db);
			if (privatePanel) {
				res.setHeader?.('Cache-Control', 'private, no-store');
				if (runtimeProfile().lifeClock) {
					const find = db.prepare("SELECT * FROM pursuit_arcs WHERE room_object_id = ? AND owner_id = 'user:master' AND id = ?");
					for (const item of snapshot.deskObjects) {
						const arc = find.get(item.id, item.origin_ref);
						if (arc && readCardMarginDiff(db, arc, { now })) item.hasMargin = true;
					}
				}
			}
			const fading = db ? listUpcomingFadeMemories(db, { ownerId, scope: 'private', lookaheadDays: 14, config: cfg.forgetting || {}, now, limit: 20 }) : [];
			const usageSummary = usage?.summary ? usage.summary() : null;
			return sendJson(res, 200, {
				ok: true,
				personaName: cfg.persona?.name || '小鱼',
				snapshot,
				privatePanel,
				gentleModeActive: isGentleModeActive(db, now),
				fadingCount: fading.length,
				usageSummary,
				runtimeProfile: runtimeProfile(),
				hibernation: {
					active: isHibernating(cfg, now),
					enabled: Boolean(cfg.hibernation?.enabled),
					until: Number(cfg.hibernation?.until) || 0,
					note: String(cfg.hibernation?.reason || cfg.hibernation?.note || '')
				},
				onboardingCompleted: Boolean(cfg.ui?.onboardingCompleted)
			});
		}

		if (method === 'POST' && cleanPath === '/room/keep-company') {
			const now = Date.now();
			if (db) setKv(db, 'room.last_accompanied_at', now, now);
			const snapshot = buildRoomSnapshot(db, { now });
			const desk = snapshot.deskObjects.find(o => o.detail?.startsWith('房间纸样'));
			const message = snapshot.asleep ? '她睡着了。把灯调暗一点，安静坐会儿吧。'
				: desk ? `一起翻翻「${desk.title}」。${desk.detail}`
				: snapshot.activePursuits.length ? `她在忙「${snapshot.activePursuits[0].title}」，旁边给你留了位置。`
				: '在旁边坐一会儿吧，不说话也好。';
			return sendJson(res, 200, { ok: true, at: now, message });
		}

		if (method === 'GET' && cleanPath === '/pursuits') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			const includeFinished = urlObj.searchParams.get('includeFinished') !== 'false';
			const arcs = listPursuits(db, { ownerId, includeFinished, limit: 30 }).map((a) => getPursuitWithSteps(db, a.id, { limit: 12 }) || a);
			return sendJson(res, 200, { ok: true, items: arcs });
		}

		if (method === 'POST' && cleanPath === '/pursuits/fork') {
			const body = await readJsonBody(req);
			const now = Date.now();
			if (body?.showMargin === true && (!privateRoomPanel(req, gate, db) || urlObj.search || !runtimeProfile().lifeClock ||
				(body.ownerId ?? 'user:master') !== 'user:master' || (body.scope ?? 'private') !== 'private' || body.groupId)) {
				return sendJson(res, 403, { ok:false, error:'页边对照只在本机主人的房间里可用' });
			}
			const out = applyUserInfluenceFork(db, {
				marginUntil: body?.showMargin === true ? now + 30 * 86400000 : 0,
				enabled: getConfig()?.life?.enabled !== false,
				ownerId: String(body?.ownerId || 'user:master'),
				topicHint: String(body?.topicHint || ''),
				arcId: String(body?.arcId || ''),
				stepId: String(body?.stepId || ''),
				scope: String(body?.scope || 'private'),
				until: Number(body?.until || 0),
				userText: String(body?.userText || ''),
				forkCause: String(body?.forkCause || 'user_suggestion'),
				giftTitle: String(body?.giftTitle || ''),
				giftKind: String(body?.giftKind || 'gift'),
				now
			});
			return sendJson(res, out?.ok ? 200 : 400, out || { ok: false, error: '无法参与当前追求' });
		}

		if (method === 'GET' && cleanPath === '/milestones') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			const limit = Math.max(1, Math.min(100, Number(urlObj.searchParams.get('limit')) || 40));
			return sendJson(res, 200, { ok: true, items: listGrowthMilestones(db, { ownerId, limit }) });
		}

		if (method === 'GET' && cleanPath === '/traits/latent') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			const onlyDiscovered = urlObj.searchParams.get('onlyDiscovered') === 'true';
			return sendJson(res, 200, { ok: true, items: listLatentTraits(db, { ownerId, onlyDiscovered }) });
		}

		if (method === 'POST' && cleanPath === '/memory/policy') {
			const body = await readJsonBody(req);
			const out = setMemoryPolicy(db, {
				memoryId: String(body?.memoryId || ''),
				ownerId: String(body?.ownerId || 'user:master'),
				scope: String(body?.scope || ''),
				groupId: String(body?.groupId || ''),
				patch: body?.patch && typeof body.patch === 'object' ? body.patch : {},
				now: Date.now()
			});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/memory/immortal') {
			const body = await readJsonBody(req);
			const memoryId = String(body?.memoryId || '');
			const immortal = Boolean(body?.immortal);
			try {
				const ok = setMemoryImmortal(db, {
					memoryId,
					immortal,
					ownerId: String(body?.ownerId || 'user:master'),
					scope: String(body?.scope || 'private'),
					groupId: String(body?.groupId || ''),
					now: Date.now()
				});
				return sendJson(res, ok ? 200 : 404, ok ? { ok: true, memoryId, immortal } : { ok: false, error: '记忆不存在或不可更新' });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: err?.message || '参数无效' });
			}
		}

		if (method === 'GET' && cleanPath === '/memory/fading') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			const scope = String(urlObj.searchParams.get('scope') || 'private');
			const groupId = String(urlObj.searchParams.get('groupId') || '');
			const lookaheadDays = Math.max(1, Math.min(60, Number(urlObj.searchParams.get('lookaheadDays')) || 14));
			const items = listUpcomingFadeMemories(db, { ownerId, scope, groupId, lookaheadDays, config: getConfig?.()?.forgetting || {}, now: Date.now(), limit: 30 });
			return sendJson(res, 200, { ok: true, items });
		}

		if (method === 'GET' && cleanPath === '/turn/recent') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			const limit = Math.max(1, Math.min(30, Number(urlObj.searchParams.get('limit')) || 12));
			const store = db ? new TurnReceiptStore(db) : null;
			const rows = store ? store.listRecent({ ownerId, limit }) : [];
			return sendJson(res, 200, {
				ok: true,
				items: rows.map((r) => ({
					turnId: r.turnId,
					sessionId: r.sessionId,
					replyExcerpt: r.replyExcerpt || '',
					injectedCount: Array.isArray(r.injected) ? r.injected.length : (Array.isArray(r.reads) ? r.reads.filter((x) => x?.tier === 'atoms').length : 0),
					suppressedCount: Array.isArray(r.suppressed) ? r.suppressed.length : 0,
					createdAt: r.createdAt
				}))
			});
		}

		if (method === 'GET' && cleanPath === '/turn/explain') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			let turnId = String(urlObj.searchParams.get('turnId') || '').trim();
			if (!turnId && db) {
				const latest = db.prepare('SELECT turn_id FROM turn_memory_receipts WHERE owner_id = ? ORDER BY created_at DESC LIMIT 1').get(ownerId);
				turnId = latest?.turn_id || '';
			}
			const out = explainTurnReply(db, { turnId, ownerId, now: Date.now() });
			return sendJson(res, out.ok ? 200 : 404, out);
		}

		if (method === 'POST' && cleanPath === '/turn/govern') {
			const body = await readJsonBody(req);
			const out = applyReplyGovernanceAction(db, {
				memoryId: String(body?.memoryId || ''),
				ownerId: String(body?.ownerId || 'user:master'),
				scope: String(body?.scope || 'private'),
				groupId: String(body?.groupId || ''),
				action: String(body?.action || ''),
				newContent: String(body?.newContent || ''),
				now: Date.now()
			});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'GET' && cleanPath === '/relation/profile') {
			const ownerId = String(urlObj.searchParams.get('ownerId') || 'user:master');
			return sendJson(res, 200, {
				ok: true,
				profile: getRelationshipProfile(db, ownerId),
				archetypes: Object.values(COMPANION_ARCHETYPES)
			});
		}

		if (method === 'POST' && cleanPath === '/relation/archetype') {
			const body = await readJsonBody(req);
			const out = setCompanionArchetype(db, String(body?.ownerId || 'user:master'), String(body?.archetype || ''), Date.now());
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'POST' && cleanPath === '/tuning/gentle') {
			const body = await readJsonBody(req);
			const now = Date.now();
			const enabled = Boolean(body?.enabled);
			const hours = Math.max(1, Math.min(48, Number(body?.hours) || 12));
			const until = enabled ? now + hours * 3600_000 : 0;
			if (db) setKv(db, GENTLE_MODE_KV, until, now);
			return sendJson(res, 200, { ok: true, gentleModeActive: enabled, until });
		}

		if (method === 'GET' && cleanPath === '/usage/breakdown') {
			const dateKey = String(urlObj.searchParams.get('dateKey') || '').trim() || undefined;
			const summary = usage?.summary ? usage.summary(dateKey ? { dateKey } : undefined) : { ok: false, taskBreakdown: [], projectedMonthlyCny: 0 };
			return sendJson(res, 200, { ok: true, summary });
		}

		if (method === 'POST' && cleanPath === '/shield/block-learning') {
			const body = await readJsonBody(req);
			const qqUin = String(body?.qqUin || '').trim();
			const groupId = String(body?.groupId || '').trim();
			if (!qqUin && !groupId) return sendJson(res, 400, { ok: false, error: '请填写要停止学习的 QQ 号或群号' });
			if (qqUin) {
				if (!/^\d{5,13}$/.test(qqUin)) return sendJson(res, 400, { ok: false, error: 'QQ 号格式不正确' });
				if (fishShield?.setManualStatus) {
					fishShield.setManualStatus(qqUin, 'shielded', { reason: String(body?.reason || '快捷操作：别学这个人'), manual: true });
				}
				return sendJson(res, 200, { ok: true, kind: 'person', qqUin, blocked: true });
			}
			if (!/^\d{5,13}$/.test(groupId)) return sendJson(res, 400, { ok: false, error: '群号格式不正确' });
			const curLearning = getConfig?.()?.learning || {};
			const prevBlocked = Array.isArray(curLearning.blockedGroups) ? curLearning.blockedGroups.map(String) : [];
			const nextBlocked = prevBlocked.includes(groupId) ? prevBlocked : [...prevBlocked, groupId];
			if (saveConfig) await saveConfig({ learning: { ...curLearning, blockedGroups: nextBlocked } });
			return sendJson(res, 200, { ok: true, kind: 'group', groupId, blockedGroups: nextBlocked });
		}

		if (cleanPath.startsWith('/slots/') || cleanPath.startsWith('/lifecycle/')) {
			const slotDataDir = join(dataDir || resolveDataDir(), 'data');
			let mgr = null;
			try {
				mgr = new FishSlotManager({ dataDir: slotDataDir });
				try { mgr.resume(); } catch { /* 尚无已选槽位时跳过 */ }
				if (method === 'GET' && cleanPath === '/slots/list') {
					return sendJson(res, 200, { ok: true, activeId: mgr.active?.id || null, items: mgr.list() });
				}
				if (method === 'POST' && cleanPath === '/slots/create') {
					const body = await readJsonBody(req);
					const created = mgr.create(String(body?.id || '').trim(), { name: String(body?.name || '').trim() || undefined, persona: body?.persona });
					return sendJson(res, 200, { ok: true, slot: created });
				}
				if (method === 'POST' && cleanPath === '/slots/switch') {
					const body = await readJsonBody(req);
					const switched = mgr.switch(String(body?.id || '').trim());
					return sendJson(res, 200, { ok: true, activeId: switched.id, name: switched.name, revision: switched.revision });
				}
				if (method === 'POST' && cleanPath === '/slots/delete') {
					const body = await readJsonBody(req);
					return sendJson(res, 200, { ok: true, ...mgr.delete(String(body?.id || '').trim()) });
				}
				if (method === 'GET' && cleanPath === '/lifecycle/snapshots') {
					if (!mgr.active) return sendJson(res, 200, { ok: true, items: [] });
					return sendJson(res, 200, { ok: true, items: lifecycleSnapshots(mgr) });
				}
				if (method === 'POST' && cleanPath === '/lifecycle/plan') {
					const body = await readJsonBody(req);
					return sendJson(res, 200, { ok: true, plan: planLifecycle(mgr, body || {}) });
				}
				if (method === 'POST' && cleanPath === '/lifecycle/apply') {
					const body = await readJsonBody(req);
					const rawPlan = body?.plan || body || {};
					const applyPlan = { ...rawPlan, lease: mgr.active?.lease };
					return sendJson(res, 200, { ok: true, result: applyLifecycle(mgr, applyPlan) });
				}
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: err?.message || '鱼缸槽位操作失败' });
			} finally {
				try { mgr?.close(); } catch { /* ignore */ }
			}
		}

		if (method === 'POST' && cleanPath === '/push/test') {
			if (!safePush) return sendJson(res, 503, { ok: false, error: '无 QQ 安全推送适配器未挂载' });
			const body = await readJsonBody(req);
			const out = await safePush.send({
				channel: String(body?.channel || 'desktop'),
				title: String(body?.title || '小鱼打了个招呼'),
				text: String(body?.text || '测试一条温和的小通知～')
			});
			return sendJson(res, out.ok ? 200 : 400, out);
		}

		if (method === 'GET' && cleanPath === '/models/checkup/baseline') {
			const persona = getConfig?.()?.persona || {};
			try {
				return sendJson(res, 200, { ok: true, baseline: loadCheckupBaseline(db, { persona }) });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: err?.message || '读取基线失败' });
			}
		}

		if (method === 'POST' && cleanPath === '/models/checkup/run') {
			const body = await readJsonBody(req);
			const cfg = getConfig?.() ?? {};
			const persona = cfg.persona || {};
			const model = String(body?.model || cfg.models?.chatModel || 'current-model');
			const saveBaseline = Boolean(body?.saveBaseline);
			const complete = typeof body?.mockReply === 'string'
				? async () => body.mockReply
				: (llmComplete ? async ({ messages }) => llmComplete({ prompt: messages.map((m) => m.content).join('\n\n'), taskType: 'checkup' }) : null);
			if (!complete) return sendJson(res, 503, { ok: false, error: '当前未连接可用模型，请在 DSH 会话中配置模型后再运行体检' });
			try {
				const out = await runPersonaCheckup(db, { persona, model, complete, saveBaseline });
				return sendJson(res, 200, { ok: true, ...out });
			} catch (err) {
				return sendJson(res, 400, { ok: false, error: err?.message || '性格体检失败' });
			}
		}

		if (method === 'POST' && cleanPath === '/onboarding/complete') {
			const body = await readJsonBody(req);
			if (!saveConfig || !db) return sendJson(res, 503, { ok: false, error: '暂时无法保存领养设置' });
			const curCfg = getConfig?.() ?? {};
			const preservedIdentity = establishedIdentity(db, curCfg);
			const now = Date.now();
			const fishName = String(body?.fishName || '').trim().slice(0, 24) || '小鱼';
			const masterName = String(body?.masterName || '').trim().slice(0, 24) || '你';
			const templateId = String(body?.templateId || 'daily_buddy').trim();
			const tpl = PERSONA_TEMPLATES.find(t => t.id === templateId)?.persona;
			if (!tpl && !preservedIdentity) return sendJson(res, 400, {ok:false, error:'未找到所选人格模板'});
			const startMode = body?.relationStartMode === 'familiar' ? 'familiar' : 'stranger';
			const profile = ['core', 'living', 'lab'].includes(body?.runtimeProfile) ? body.runtimeProfile : (curCfg.runtime?.profile || 'core');
			const dailyCapRmb = Math.max(0, Number(body?.dailyCapRmb ?? (preservedIdentity ? curCfg.budget?.dailyCapRmb : 2)) || 0);
			const patch = {
				runtime: { ...(curCfg.runtime || {}), profile },
				budget: { ...(curCfg.budget || {}), dailyCapRmb },
				ui: { ...(curCfg.ui || {}), mode: 'life', onboardingCompleted: true }
			};
			if (!preservedIdentity) {
				patch.persona = {
					presetId: templateId, name: fishName, masterName, relationStartMode: startMode,
					styleMode: tpl.styleMode, presenceMode: tpl.presenceMode, firstPersonStatic: tpl.firstPersonStatic,
					voiceRules: tpl.voiceRules,
					corePrompt: tpl.corePrompt.replaceAll('「' + tpl.name + '」', () => '「' + fishName + '」')
				};
				if (body?.enableDesktopProactive === true) {
					patch.proactive = { enabled: true };
					patch.safePush = { enabled: true, desktop: { enabled: true } };
				}
				// The production config writer is synchronous. Run it last so failed
				// identity writes cannot lock the user out of retrying the wizard.
				await withTransaction(db, () => {
					const [stage, affinity, trust] = startMode === 'stranger' ? ['stranger', 0.15, 0.2] : ['close', 0.85, 0.9];
					ensureMasterPerson(db, now, { masterName, relationStartMode: startMode });
					db.prepare("UPDATE person SET display_name=?, relation_stage=?, intimacy_score=?, trust_score=?, updated_at=? WHERE canonical_id='master'")
						.run(masterName, stage, affinity, trust, now);
					db.prepare("UPDATE relation_ledger SET stage=?, affinity=?, trust=?, updated_at=? WHERE owner_id='user:master'")
						.run(stage, affinity, trust, now);
					ensureSelfEntity(db, { ...curCfg.persona, ...patch.persona }, now);
					recordGrowthMilestone(db, {
						ownerId: 'user:master',
						kind: 'first_meet',
						title: startMode === 'stranger' ? `和「${fishName}」初次相遇` : `和「${fishName}」作为老朋友重聚`,
						detail: `称呼：「${masterName}」· 模式：${profile}`,
						refId: 'onboarding:first_meet',
						now
					});
					return saveConfig(patch);
				});
			} else {
				await saveConfig(patch);
			}
			const applied = getConfig().persona;
			return sendJson(res, 200, { ok: true, preservedIdentity, fishName: applied.name, masterName: applied.masterName,
				templateId: applied.presetId, relationStartMode: applied.relationStartMode, runtimeProfile: profile, dailyCapRmb,
				enableDesktopProactive: Boolean(getConfig().proactive?.enabled && getConfig().safePush?.enabled && getConfig().safePush?.desktop?.enabled) });
		}

		return sendJson(res, 404, { ok: false, error: `未知路由: ${method} ${cleanPath}` });
	};
}

async function handleTrackB({ req, res, method, cleanPath, urlObj, db, pipeline, proactive, getConfig }) {
	const reply = data => sendJson(res, 200, { ok: true, ...data });
	const query = Object.fromEntries(urlObj.searchParams);
	const timeline = proactive?.timeline;
	const route = `${method} ${cleanPath}`;
	if (cleanPath.startsWith('/timeline/') || cleanPath.startsWith('/proactive/desktop/')) {
		if (!timeline) return sendJson(res, 503, { ok: false, error: '主动时间线未挂载' });
	} else if (!pipeline) return sendJson(res, 503, { ok: false, error: '认知内核未挂载' });
	try {
		const body = method === 'POST' ? await readJsonBody(req) : {};
		if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RangeError('需要 JSON 对象');
		if (route === 'GET /timeline/intents') return reply({ items: timeline.list(query) });
		if (route === 'POST /timeline/intents') {
			if (!body.intent || !body.channelId) throw new RangeError('请指定意图和频道');
			const result = proactive.scheduleAlarm(body);
			return result.id ? reply(result) : sendJson(res, 400, result);
		}
		if (route === 'POST /timeline/signal') {
			timeline.setSignal(body);
			return reply({});
		}
		if (method === 'DELETE' && /^\/timeline\/intents\/[^/]+$/u.test(cleanPath)) {
			const id = cleanPath.split('/').pop();
			return reply({ cancelled: timeline.cancel(id, query.ownerId) });
		}
		if (route === 'GET /proactive/desktop/pending') return reply({ items: timeline.desktop(query) });
		if (route === 'POST /proactive/desktop/consume') {
			const [item] = timeline.desktop(body, true);
			return reply({ consumed: Boolean(item), item: item ?? null });
		}
		if (route === 'POST /proactive/desktop/cleanup') return reply({ expired: timeline.expire(proactive.now(), true) });
		if (route === 'POST /cognitive/sleep') {
			// 保持原维护接口的返回面；新增证据 ID 只在本进程使用。
			const { consolidation, ...status } = await pipeline.computeBrief({ ownerId: body.ownerId, force: body.force === true });
			return reply(status);
		}
		if (route === 'GET /cognitive/status') {
			const cfg = getConfig();
			const owner = query.ownerId || 'user:master';
			return reply({ cerebellum: cfg.cerebellum?.enabled ? pipeline.cerebellum.status : 'disabled',
				briefAt: db.prepare('SELECT updated_at FROM cognitive_briefs WHERE owner_id = ?').get(owner)?.updated_at ?? null,
				deferred: db.prepare('SELECT count(*) AS n FROM belief_candidates WHERE owner_id = ?').get(owner).n });
		}
		if (route === 'GET /cognitive/radar') return reply({ radar: pipeline.readRadar(query) });
		if (route === 'POST /cognitive/integrity') {
			if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) throw new RangeError('请提供待判断的对话');
			const { assessIntegrity, attachmentPressure } = await import('./affect/relational-integrity.js');
			const integrity = assessIntegrity({ text: body.text, relationStage: body.relationStage,
				stances: pipeline.identityStore.listStances(24), config: getConfig().relationalIntegrity });
			return reply({ integrity, pressure: attachmentPressure(body.text) });
		}
		if (route === 'GET /cognitive/group-social') {
			const cfg = getConfig().groupSocial;
			const graph = pipeline.groupSocial.snapshot(query.groupId, pipeline.now(), cfg);
			return reply({ ...graph, pileOn: pipeline.groupSocial.pressure(query.groupId, pipeline.now(), cfg).pileOn });
		}
		if (route === 'GET /cognitive/evolution') return reply({ items: pipeline.rollupStore.getFactEvolutionChain(query) });
		if (cleanPath.startsWith('/cognitive/forgetting/')) {
			const memory = await import('./memory/temporal-forgetting.js');
			const { ownerId, scope, groupId, memoryId } = body;
			const target = { ownerId, scope, groupId, memoryId, now: pipeline.now() };
			if (route === 'POST /cognitive/forgetting/run') {
				if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') throw new RangeError('dryRun 必须是布尔值');
				return reply(memory.runSelectiveForgetting(db, { ...target, config: getConfig().forgetting, dryRun: body.dryRun !== false }));
			}
			if (route === 'GET /cognitive/forgetting/ledger') return reply({ items: memory.listForgettingLedger(db, query) });
			if (route === 'POST /cognitive/forgetting/restore') {
				const result = memory.restoreForgottenMemory(db, target);
				return result.ok ? reply(result) : sendJson(res, 404, result);
			}
			if (route === 'POST /cognitive/forgetting/favorite') {
				return memory.setMemoryFavorite(db, { ...target, favorite: body.favorite }) ? reply({ favorite: body.favorite })
					: sendJson(res, 404, { ok: false, error: '无此有效记忆' });
			}
		}
		if (route === 'GET /eval/relational') {
			// Installed packages need not include eval/. A route cannot dispatch a paid benchmark.
			const { relationalIntegrity, forgetting, groupSocial } = getConfig();
			return reply({ command: 'node eval/relational-bench.mjs', defaultMode: 'offline',
				relationalIntegrity, forgetting, groupSocial });
		}
		if (route === 'GET /eval/metrics') {
			const { samples, phrases, shapes } = pipeline.readRadar(query);
			return reply({ samples, phraseAlerts: phrases.length, shapeAlerts: shapes.length, blindEvaluation: 'node eval/llm-ab.mjs' });
		}
		return sendJson(res, 404, { ok: false, error: '未知路由' });
	} catch (err) {
		if (err.message === 'JSON 格式错误' || err.message === '请求体过大') return sendJson(res, 400, { ok: false, error: err.message });
		if (!(err instanceof RangeError || err instanceof SyntaxError)) throw err;
		return sendJson(res, 400, { ok: false, error: err instanceof SyntaxError ? '无效 JSON' : err.message });
	}
}
