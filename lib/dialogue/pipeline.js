/**
 * pipeline.js —— 快/慢双通路对话编排、单次 Flash 后置记忆提取（ChatDigester）与夜间风格/记忆整理（SleepTimeConsolidator）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { groupName, groupRevision, selectGroupContext } from '../memory/group-turns.js';
import { awaitMethodReceipt, bindMethodPolicy, verifiedMethodHint } from '../memory/work-methods.js';
import { isLiveAtom, isLiveEvent, addMemory, addOpenLoop, recordExtractedCorrection, reviseBelief, bigramDice, defaultImportanceFor, isTentativePlan, listScopedMemories, markMemoriesUsed, normalizeText } from '../memory/store.js';
import { pruneExemplarsFairly, readSleepBrief, sleepCompute } from '../memory/sleep-compute.js';
import { Cerebellum } from '../models/cerebellum.js';
import { radarFor } from '../expression/antislop-radar.js';
import { assessIntegrity } from '../affect/relational-integrity.js';
import { groupSocialFor, socialHint } from './group-social.js';
import { WorkingMemoryStore } from '../memory/runtime.js';
import { TurnReceiptStore } from '../memory/receipts.js';
import { EpisodeRollupStore } from '../memory/rollups.js';
import { closeFollowup, detectUserOpenLoop, followupBoundary, markLoopBroached, mentionsLoop, confirmLoopResponse, pickDueOpenLoop, staleFollowupCue, trackDigest } from '../memory/open-loops.js';
import { declinesMemory } from '../memory/write-gate.js';
import { decayMemoryEdges, decayCueWeights, reinforceCueWeight } from '../memory/graph.js';
import { detectInsightRefutation, distillInsights, listActiveInsights, renderInsightContext } from '../memory/insights.js';
import { countReopenedInsights, pickReopenedInsightHint } from '../cognition/assumption-reopen.js';
import { probePeripheralCandidate } from '../cognition/peripheral-probe.js';
import { detectMemoryConflict, resolveEvidenceBackread, DISPUTE_OR_QUOTE_RE } from '../retrieval/evidence-backread.js';
import { computeTurnMetaState, readLocalFokBoost } from '../cognition/metacognition.js';
import { reviveHeldDrafts } from '../life/draftbox.js';
import { recentInterest } from '../life/pool.js';
import { handlePrivateDiaryInquiry } from '../life/private.js';
import { namedCardHint } from '../life/card-edition.js';
import { acknowledgeTraitNoticed } from '../life/pursuits.js';
import { applyReunionRecalibration, recordReunionMilestone } from '../life/reunion.js';
import { namedFact, mayProjectEvent } from '../memory/projection.js';
import * as policyGateNs from '../memory/policy-gate.js';
import { checkSilentPolicyLeak, filterMemoriesForTurn } from '../memory/policy-gate.js';
import { detectAndApplyNaturalTuning, isGentleModeActive } from './natural-tuning.js';
import { PersonaIdentityStore } from '../persona/identity.js';
import { PERSONA_CREATOR_SYSTEM_PROMPT } from '../persona/presets.js';
import {
	buildKnowledgeBoundaryDirective,
	buildPresenceDirective,
	commitAnniversaryQuota,
	computeBodyState,
	detectSustainedStress,
	findAnniversaryCapsule,
	matchActiveRitual,
	pickGentlePrivateThought,
	recordNocturnalThought
} from '../persona/inner-life.js';
import { EntrainmentEngine, PersonDialectStore } from '../expression/entrainment.js';
import { buildMultimodalPragmaticHint, buildReadabilityDirective, buildSalienceBiasHint, computeToneState, detectLanguageProfile } from '../expression/pragmatics.js';
import { classifyTuringProbe } from '../expression/probe-shield.js';
import { loadSessionCheckpoint, saveSessionCheckpoint, resolveWorkHandoff, exitHandoffFrom } from '../memory/chunker.js';
import { formatMemeEntryText, formatTrollGuidance, MEME_USAGE_RULE, recordUserTaughtMeme } from '../memory/memewiki.js';
import { buildCognitionFrame, findIntrusiveMemoryCue } from '../cognition/frame.js';
import { computeOccSalience, getSynapticStats, recordSynapticTag, runReverseCapture } from '../cognition/synaptic-tag.js';
import { applyTurnOutcomeCredit, evaluateCompanionEvc, recordTurnDecision } from '../cognition/evc-governor.js';
import { buildSceneFrame, buildStaticPersona, compileDynamicContext, compileDynamicContextParts, declinesPlayfulReply, dialogueOnly, isConversationClose, isFocusedReply, requestsListening, sampleContextualRules, toolObservation, updateWindDownState } from '../scene/compiler.js';
import { replyScope } from '../expression/repetition.js';
import { analyzeLengthCadence, REPLY_STRATEGIES, readRhythm, rememberRhythm, rhythmKey } from '../expression/reply-rhythm.js';
import { dateKeyOf } from '../models/router.js';
import { WorldbookStore } from '../memory/worldbook.js';
import { SlangStore } from './life-loop.js';
import { hybridRecall } from '../retrieval/recall.js';
import { reportedTermQuestion, TERM_QUESTION_RE, tokenizeForBm25, withoutReportedSpeech } from '../retrieval/segment.js';
import { buildFrictionHint } from '../expression/friction.js';
import { extractSlopArchetypes, scoreSlop } from '../expression/slop-gate.js';
import { scoreFishStyle, scoreHumanlikeness } from '../channels/fish-shield.js';
import { getKv, setKv } from '../memory/db.js';
import { computeMemoryClarity } from '../memory/tiers.js';
import { parseLlmJson } from '../models/llm-caller.js';
import { episodeToneHint, evolvePersonRelation, previewConflictTension, upsertPersonEdge } from '../affect/engine.js';
import { isNegativeStage, isWarmStage, renderRelationSummary } from '../affect/relations.js';
import { MENTOR_SAMPLES_KV_KEY } from './mentor-sparring.js';
import { exemplarScope, insertExemplar, learnExemplar, pickExemplars, sampleKey } from './style-exemplars.js';
import { blockedGroupIds, blockedGroupKeys } from './learning-sources.js';
import { localReview, DEEP_SAMPLES_KV_KEY, DEEP_STYLE_KV_KEY } from './deep-learner.js';
import { SOCIAL_SAMPLES_KV_KEY, readRecentSocialTrends } from './social-feed.js';

const CORRECTION_CUE_RE = /(不是|记错了|其实我|更正一下|早就换成|早就不|改掉)/;
const COMPLEX_EMOTION_RE = /(难过|委屈|吵架|分手|崩溃|焦头烂额|不知所措|怎么跟.*说)/;
const SELF_CLICHE_KV_KEY = 'expression.self_cliches';
// 群友直接教的释义可能含原话，不能当成可同步到私聊的普通群语料。
const GROUP_TEACH_BATCH = 'dialogue:group-teach';

// 单个“今天”或“视频”不能说明在聊同一个梗。中文叠词常被分为单字，按不同相邻字对补足证据。
function topicScore(text, title) {
	if (!text || !title) return 0;
	const a = normalizeText(text);
	const b = normalizeText(title);
	if (b.length < 2) return 0;
	const pairs = new Set();
	for (let i = 0; i < b.length - 1; i++) {
		const pair = b.slice(i, i + 2);
		if (!/^(?:今天|明天|昨天|这个|那个|怎么|什么|视频|看到|真的|就是)$/.test(pair) && a.includes(pair)) pairs.add(pair);
	}
	if (!pairs.size) return 0;
	if (a.includes(b)) return 10;
	return pairs.size >= 2 ? pairs.size + bigramDice(a, b) : 0;
}

function interestScore(text, topic) {
	const score = topicScore(text, topic);
	if (score) return score;
	// 组合偏好（如夜宵热汤与冰饮）可单提一项。分词器有时把这些名词全部拆成单字。
	const terms = topic.split(/[、与和及]/u);
	if (terms.length < 2) return 0;
	return terms.some(term => {
		const parts = /^\p{Script=Han}{4}$/u.test(term) ? [term.slice(0, 2), term.slice(2)] : [term];
		return parts.some(part => topicScore(text, part) === 10);
	}) ? 1 : 0;
}

function recentlyDiscussed(db, { topic, latest }, now) {
	// 以回复为界。当前消息通常已经落盘，不能当作上一次聊过的证据。
	// 对方说的是“热汤”，我回的是“光是想想就馋了”，换个窗口仍是同一个话头。
	const rows = db.prepare(`SELECT role, session_id, channel_id, content FROM event_ledger
		WHERE owner_id = 'user:master' AND channel_id NOT LIKE 'group:%' AND role IN ('user','assistant')
		  AND created_at BETWEEN ? AND ? ORDER BY created_at DESC, rowid DESC LIMIT 12`).all(Math.max(latest.at, now - 2 * 3600_000), now);
	let reply = null, count = 0;
	for (const row of rows) {
		if (row.role === 'assistant') {
			if (++count > 2) break;
			reply = row.content && row.content !== '[本轮不记忆]' ? row : null;
		}
		if (!reply || row.session_id !== reply.session_id || row.channel_id !== reply.channel_id) continue;
		const text = withoutReportedSpeech(row.content);
		if ((latest.tags || [topic]).some(term => interestScore(text, term))) return true;
		if (row.role === 'user') reply = null;
	}
	return false;
}

function declinesDiary(text) {
	return /(?:(?<![特分识区])别|不要|不用|不想|不许|禁止)[^，,。！？!?；;\n]{0,8}(?:日记|小本本|秘密)|(?:日记|小本本|秘密)[^，,。！？!?；;\n]{0,4}(?:别|不要|不用|不想|不许)/u.test(text);
}

function requestsDiary(text) {
	// “给你看看我自己的日记”和“给我看看你的日记”方向相反。只在同一分句里找请求。
	return text.split(/[，,。！？!?；;\n]/u).some(clause => {
		if (/(?:给你|让你|拿给你)(?:看|读|翻)|(?:我|他|她|朋友|同事|同学)(?:自己)?的(?:私密)?(?:日记|小本本|秘密)/u.test(clause)) return false;
		return /(?:偷看|看看|看下|看一下|想看|翻翻|读读|告诉我|写了啥|写了什么).{0,10}(?:日记|小本本|秘密)|(?:日记|小本本).{0,6}(?:写了(?:啥|什么)|记了(?:啥|什么)|给我看|看看)/u.test(clause);
	});
}

function personalAside(db, text, now) {
	// 对方递来话头，或者谈到一种共鸣，才有接到自己身上的余地。只撞到名词不够。
	const invited = /你(?:呢|呀|啊|有|会|还|在|想|说|也|最|站|平时|这|那|为啥|怎么|觉得|喜欢|爱|看|听|是不是)/u.test(text);
	const resonance = /喜欢|偏爱|怀念|想念|惦记|想起|想听|突然想|忍不住|[听看闻尝]起来|有点馋/u.test(text);
	if ((!invited && !resonance) || requestsListening(text) || isConversationClose(text) ||
		/不是问你|没问你|只想你听|先别聊|别提|先不聊|别出主意/u.test(text)) return null;
	const hit = recentInterest(db, now, topic => interestScore(text, topic));
	if (!hit || staleFollowupCue(db, hit.topic, hit.latest.at) || recentlyDiscussed(db, hit, now)) return null;
	const { latest, days, topic, strength } = hit;
	if (!invited && (strength < 0.5 || now - latest.at > 2 * 86_400_000)) return null;
	const detail = latest.action ? `模拟日常里${latest.action}，${latest.limit || '没有外部播放或浏览凭据'}` : `想到「${topic}」，只是一闪念，别说成做过`;
	const hint = `[自己的近况] ${latest.day} ${detail}。${days > 1 ? '这几天不止一次碰到这个话头。' : ''}`;
	// 只限定这条线索能表达的程度，保留本轮已经选好的节奏和语气。
	const angle = !invited ? '让对方接着讲。' : strength < 0.5 ? '这点兴趣还很淡。'
		: latest.action ? '可以带过那次的小细节。' : days > 1 ? '最近有点惦记。' : '只是一时兴起。';
	return { hint, angle };
}

function recentMemePicks(db, ts) {
	const items = getKv(db, 'memewiki.recent_picks', []);
	return Array.isArray(items) ? items.filter(p => p?.title && p.at <= ts && ts - p.at <= 7 * 86_400_000) : [];
}

const PERIOD_LABELS = Object.freeze({
	late_night: '深夜',
	morning: '上午',
	day: '白天',
	evening: '晚上'
});

export const CHAT_DIGEST_STATIC_HEADER = [
	'你是对话记忆后置整理器。请从提供的一轮真实对话里抽取高价值持久化信息，严格只输出一个 JSON 对象：',
	'{ "corrections": [{"topic":"","content":"","keywords":""}], "facts": [{"kind":"fact|preference|promise|boundary","content":"","keywords":"","personaNote":"","importance":0.44}], "openLoops": [{"topic":"","detail":""}] }',
	'规则：',
	'对纠正、偏好和称呼另标 confidence（0到1）、tentative（是否试探或假设）、reported（是否转述他人）。只对本人明确改口标 explicit=true。',
	'1. 没有明确持久化信息就留空数组，普通寒暄与水聊不要硬抽；',
	'2. 如果是“我打算/准备……”归入 openLoops 而不是 facts；',
	'3. facts.personaNote 为一句话第一人称当时印象/态度（无明显感受就留空）；',
	'4. facts.importance 按 5 档严格区分：1★ 轻印象 0.22、2★ 日常动态 0.44、3★ 稳定事实/偏好 0.64、4★ 重要约定/节点 0.80、5★ 称呼/底线硬边界 0.92。'
].join('\n');

export function parseJsonLoose(raw) {
	return parseLlmJson(raw);
}

/** 根据轮次复杂度决定走快通路（单次非思考直出）或慢通路（Stage1 Flash 低思考规划 + Stage2 非思考自然表达）。 */
export function chooseDialoguePath({ text = '', affectState = {}, strategy = 's5_hybrid' } = {}) {
	if (affectState.crisis || COMPLEX_EMOTION_RE.test(withoutReportedSpeech(text))) {
		return 'slow_two_stage';
	}
	if (strategy === 'flash_only' && String(text).length > 80) {
		return 'slow_two_stage';
	}
	return 'fast_single_pass';
}

function availableSamples(raw, excluded) {
	const seen = new Set(excluded);
	const texts = [];
	for (const item of Array.isArray(raw) ? raw : []) {
		const text = typeof item === 'string' ? item : item?.text;
		if (typeof text !== 'string') continue;
		const key = sampleKey(text);
		if (!key || seen.has(key)) continue;
		seen.add(key);
		texts.push(text);
	}
	return texts;
}

function selectSamples(texts, limit, cursor, excluded) {
	const picked = pickDiverseLengthSamples(texts, limit, cursor);
	for (const text of picked) excluded?.add(sampleKey(text));
	return picked;
}

export function pickDiverseLengthSamples(validSamples = [], limit = 3, cursor = 0) {
	const arr = Array.isArray(validSamples) ? validSamples.filter(Boolean) : [];
	if (arr.length === 0 || limit <= 0) return [];
	if (arr.length <= limit) return [...arr];

	const medLong = arr.filter((s) => [...String(s)].length >= 30);
	const short = arr.filter((s) => [...String(s)].length < 30);
	if (medLong.length === 0 || short.length === 0 || limit < 2) {
		const out = [];
		const len = arr.length;
		const start = Math.abs(Math.floor(cursor)) % len;
		for (let i = 0; i < Math.min(limit, len); i++) {
			out.push(arr[(start + i) % len]);
		}
		return out;
	}

	const picked = [];
	const seen = new Set();
	const c = Math.abs(Math.floor(cursor));
	const pushOne = (pool, stepOffset = 0) => {
		for (let i = 0; i < pool.length; i++) {
			const cand = pool[(c + stepOffset + i) % pool.length];
			if (!seen.has(cand)) {
				seen.add(cand);
				picked.push(cand);
				return true;
			}
		}
		return false;
	};
	// 先各保证至少 1 条中长（>=30字）与 1 条短句（<30字），确保提示词体现长短错落
	pushOne(medLong, 0);
	pushOne(short, 0);
	let toggle = 0;
	while (picked.length < limit && picked.length < arr.length) {
		const added = toggle % 2 === 0
			? (pushOne(medLong, 1) || pushOne(short, 1))
			: (pushOne(short, 1) || pushOne(medLong, 1));
		if (!added) break;
		toggle += 1;
	}
	return picked;
}

export { REPLY_STRATEGIES };

const STAGE1_PLAN_HEADER = [
	'你是对话前瞻表达规划器。根据当前发言与召回线索，快速确定本轮内在立场与接话策略，严格只输出一个 JSON 对象：',
	'{"stance":"一句话内部立场","strategy":"接梗顺话|补具体信息|共鸣自曝|反问追问|单纯附和|转移话题|反对抬杠|收短轻回","intent":"这轮真正想回应的具体点","avoid":"最该避开的套话/误区"}'
].join('\n');

export function createStage1Planner({ completeFn = null, router = null, usage = null, log = () => {} } = {}) {
	return async function stage1Plan({ text = '', channel = 'dsh', sceneFrame = null, memories = [], lastStrategy = '', route = null } = {}) {
		if (typeof completeFn !== 'function') return null;
		const resolvedRoute = route ?? router?.selectRoute?.({ taskType: 'stage1_plan', channel });
		const memHint = Array.isArray(memories) && memories.length > 0
			? memories.slice(0, 3).map((m) => String(m.content || '').slice(0, 48)).join('；')
			: '无';
		const prompt = [
			`场景=${sceneFrame?.scene || 'casual_chat'} | 建议形状=${sceneFrame?.shape || 'medium_ramble'}`,
			sceneFrame?.shapeInstruction || '',
			lastStrategy ? `上轮策略=${lastStrategy}。仅供参考，以这次需要为准，不必刻意换策略。` : '',
			`相关记忆线索：${memHint}`,
			`对方刚说：${String(text || '').slice(0, 260)}`
		].filter(Boolean).join('\n');
		try {
			const res = await completeFn({
				route: resolvedRoute,
				systemPrompt: STAGE1_PLAN_HEADER,
				prompt,
				taskType: 'stage1_plan',
				maxTokens: 180,
				temperature: 0.4,
				timeoutMs: 4500
			});
			if (res?.usage) {
				usage?.record?.({ model: resolvedRoute?.model || res.model || 'deepseek-flash', taskType: 'stage1_plan', usage: res.usage });
			}
			const parsed = parseLlmJson(res?.text ?? res);
			if (!parsed || typeof parsed !== 'object') return null;
			const proposed = String(parsed.strategy || '').trim();
			const fallback = ['practical_help', 'conflict_repair'].includes(sceneFrame?.scene)
				? '补具体信息' : isFocusedReply(sceneFrame) ? '收短轻回' : '接梗顺话';
			const strategy = REPLY_STRATEGIES.includes(proposed) ? proposed : fallback;
			return {
				stance: String(parsed.stance || '').trim().slice(0, 80),
				strategy,
				intent: String(parsed.intent || '').trim().slice(0, 120),
				avoid: String(parsed.avoid || '').trim().slice(0, 100),
				usage: res?.usage || null
			};
		} catch (err) {
			log('warn', `[fish-core] Stage1 planner 异常，自动回退: ${err?.message ?? err}`);
			return null;
		}
	};
}

export class DialoguePipeline {
	constructor({ db, affect, router, usage, embedder, worker, memeWiki = null, reranker = null, identityStore = null, stage1Planner = null, rollupStore = null, entrainment = null, dialectStore = null, lifeEngine = null, dataDir = '', getConfig, log = () => {}, now = () => Date.now() }) {
		this.db = db;
		this.affect = affect;
		this.router = router;
		this.usage = usage;
		this.embedder = embedder;
		this.worker = worker;
		this.memeWiki = memeWiki;
		this.reranker = reranker;
		this.identityStore = identityStore || new PersonaIdentityStore(db, { now });
		this.entrainment = entrainment || new EntrainmentEngine(db, { now });
		this.dialectStore = dialectStore || new PersonDialectStore(db, { now });
		this.stage1Planner = stage1Planner;
		this.rollupStore = rollupStore || new EpisodeRollupStore(db, { now });
		this.lifeEngine = lifeEngine;
		this.dataDir = String(dataDir || '');
		this.getConfig = getConfig;
		if (db && getConfig) bindMethodPolicy(db, getConfig);
		this.log = log;
		this.now = now;
		this.replyHistory = new Map(); // 不具备持久归属的旧调用只在内存里降温
		this.sessionStartTimes = new Map(); // sessionId -> timestamp
		this.sessionTurnSeq = new Map(); // sessionId -> monotonic user turn index
		this.sessionInjectedMemTurns = new Map(); // sessionId -> Map<memoryId, lastInjectedTurnSeq>
		this._resumedSessions = new Set(); // sessionIds that already received checkpoint resume hint
		this.pendingTraceMeta = new Map(); // turnId -> trace metadata
		this.cerebellum = new Cerebellum({ now });
		this.radar = radarFor(db);
		this.groupSocial = groupSocialFor(db);
		this.lastXray = null;
		this.xrays = new Map();
		this.pendingLoopNudge = new Map(); // channel -> one-shot nudge string
		this.recentOwnReplies = new Map(); // channel -> Array<string>
		this.windDownStates = new Map(); // channelKey -> { lowEnergyStreak, active }
		this.reminderBoundaryTtl = new Map(); // channelKey -> remaining turns
		this.selfCliches = this._loadSelfCliches();
		this.workingMemory = new WorkingMemoryStore(db, {
			maxBytes: getConfig?.()?.memory?.workingMemoryMaxBytes ?? 1800,
			now
		});
		this.receipts = new TurnReceiptStore(db, { now });
		this.worldbook = new WorldbookStore(db, { now });
		this.slang = new SlangStore(db, { now });
	}

	// Scope this waterfall to the companion alone. Never replace a downstream policy or a typed tool value.
	mountToolProjection(agentCtx) {
		return agentCtx.on?.('tools/post-execute', async (call, result, next) => {
			const decision = await next();
			if (decision.kind !== 'accept' || 'content' in decision || 'value' in decision || result.isError ||
				!String(call.name).startsWith('fish_') || result.content?.some(p => p.type !== 'text')) return decision;
			const fact = toolObservation(result.value);
			return fact ? { ...decision, content: [{ type: 'text', text: fact }] } : decision;
		});
	}

	computeBrief(options = {}) {
		return sleepCompute(this.db, { now: this.now(), ...options, config: this.getConfig?.()?.sleepCompute });
	}

	async computeDueBriefs() {
		const cfg = this.getConfig?.()?.sleepCompute;
		if (cfg?.enabled === false) return;
		const now = this.now();
		const owners = this.db.prepare(`SELECT DISTINCT e.owner_id FROM event_ledger e
			LEFT JOIN cognitive_briefs b ON e.owner_id = b.owner_id
			WHERE e.role = 'user' AND (e.channel_id LIKE 'private:%' OR e.channel_id LIKE 'dsh:%')
			AND e.created_at BETWEEN ? AND ? AND (b.updated_at IS NULL OR b.updated_at <= ?)
			ORDER BY b.updated_at LIMIT 16`).all(now - 7 * 86_400_000, now, now - (cfg?.refreshMinutes ?? 360) * 60_000);
		for (const ownerId of new Set(['user:master', ...owners.map(row => row.owner_id)])) {
			if (this.db.isOpen === false) break;
			await this.computeBrief({ ownerId });
		}
	}

	readRadar({ channel = 'dsh', ownerId = 'user:master', groupId = '' } = {}) {
		const key = rhythmKey(this.db, channel, ownerId, groupId, groupId ? 'group' : 'private');
		return this.radar.read(key, this.getConfig()?.antislopRadar);
	}

	_dailyCursor(seedKey) {
		const h = createHash('sha256').update(`${seedKey}:${dateKeyOf(this.now())}`, 'utf8').digest();
		return h.readUInt32BE(0);
	}

	/**
	 * 跨频道共享纯语感（群学习 -> 私聊同步）：
	 * 只读取去人名化的群内真实人类说话片段、干净自然表达模板与高频群黑话；
	 * 严格绝不读取任意群聊记忆原子（memory_atoms）、世界书或群内具体人物隐私！
	 */
	_loadSyncedGroupTexture(text = '', excluded) {
		const blocked = blockedGroupIds(this.getConfig?.());
		const outSamples = [];
		const samplePool = [];
		try {
			const sampleRows = this.db.prepare(`SELECT value FROM kv WHERE key LIKE 'learning.samples.group:%'
				AND key NOT IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC LIMIT 8`)
				.all(blockedGroupKeys(blocked, 'learning.samples.'));
			for (const r of sampleRows) {
				let arr = null;
				try { arr = JSON.parse(String(r.value || '[]')); } catch { arr = null; }
				if (!Array.isArray(arr)) continue;
				for (const item of arr) {
					const txt = typeof item === 'string' ? item : String(item?.text || '');
					if (!txt) continue;
					samplePool.push({
						text: txt,
						verified: Boolean(typeof item === 'object' && item?.verified),
						at: Number(typeof item === 'object' ? item?.at : 0) || 0
					});
				}
			}
			samplePool.sort((a, b) => Number(b.verified) - Number(a.verified) || b.at - a.at);
			const uniqueTexts = availableSamples(samplePool, excluded);
			if (uniqueTexts.length > 0) {
				const cursor = this._dailyCursor('priv_sync');
				outSamples.push(...selectSamples(uniqueTexts, 3, cursor, excluded));
			}
		} catch { /* ignore */ }

		const queryTokens = new Set(tokenizeForBm25(text).map((t) => t.term));
		const exprCandidates = [];
		try {
			const exprRows = this.db.prepare(`SELECT value FROM kv WHERE key LIKE 'learning.expr.group:%'
				AND key NOT IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC LIMIT 8`)
				.all(blockedGroupKeys(blocked, 'learning.expr.'));
			for (const r of exprRows) {
				let arr = null;
				try { arr = JSON.parse(String(r.value || '[]')); } catch { arr = null; }
				if (!Array.isArray(arr)) continue;
				for (const e of arr) {
					if (!e?.situation || !e?.style || e.source === 'v4p_deep') continue;
					if (scoreSlop(e.style, { scene: 'casual_chat' }).score > 0) continue;
					const sitTokens = tokenizeForBm25(e.situation).map((t) => t.term);
					const overlap = sitTokens.filter((t) => queryTokens.has(t)).length;
					const dice = text ? bigramDice(text, e.situation) : 0;
					const rel = overlap + (dice >= 0.25 ? 1 : 0);
					const cnt = Number(e.count) || 1;
					if (rel > 0 || cnt >= 2) {
						exprCandidates.push({ item: e, score: rel * 10 + cnt });
					}
				}
			}
		} catch { /* ignore */ }
		const outExprs = exprCandidates
			.sort((a, b) => b.score - a.score)
			.slice(0, 2)
			.map((x) => x.item);

		const outSlang = [];
		try {
			const slangRows = this.db.prepare(`
				SELECT * FROM slang_entries
				WHERE scope LIKE 'group:%' AND confidence >= 0.65 AND use_count >= 2
				AND learned_batch <> ?
				AND scope NOT IN (SELECT value FROM json_each(?))
				ORDER BY use_count DESC, updated_at DESC
				LIMIT 10
			`).all(GROUP_TEACH_BATCH, blockedGroupKeys(blocked));
			for (const s of slangRows) {
				if (!s?.term || !s?.meaning) continue;
				const hit = text && text.includes(s.term) ? 1 : 0;
				outSlang.push({ item: s, score: hit * 10 + (Number(s.use_count) || 1) });
			}
		} catch { /* ignore */ }

		return {
			samples: outSamples,
			expressions: outExprs,
			slang: outSlang.sort((a, b) => b.score - a.score).slice(0, 2).map((x) => x.item)
		};
	}

	_loadMentorSamples(limit = 2, excluded) {
		try {
			const raw = getKv(this.db, MENTOR_SAMPLES_KV_KEY, []);
			const valid = availableSamples(raw, excluded);
			if (valid.length === 0) return [];
			const cursor = (this._mentorSampleCursor = (this._mentorSampleCursor ?? -1) + 1);
			return selectSamples(valid, limit, cursor, excluded);
		} catch {
			return [];
		}
	}

	_loadDeepLearning(text = '', { sampleLimit = 2, excluded, groupId = '', ownerId, channel } = {}) {
		try {
			const cfg = this.getConfig?.();
			const allowed = groupId ? !blockedGroupIds(cfg).has(groupId) : channel === 'dsh' || cfg?.learning?.learnInPrivate === true;
			const review = allowed ? localReview(this.db, groupId, { ownerId, channel }) : null;
			// 跨域只借用不可还原原句的长度分布，旧版无来源的成品也不例外。
			const raw = getKv(this.db, DEEP_SAMPLES_KV_KEY, []);
			const lengths = new Set((Array.isArray(raw) ? raw : []).map(s => String(s?.text || '').length)
				.filter(Boolean).map(n => n <= 12 ? '短句' : n <= 32 ? '中句' : '长句'));
			const rhythm = lengths.size ? `最近常用${[...lengths].join('、')}，按话题自然调整。` : '';
			const styleGuide = review?.styleGuide || (getKv(this.db, DEEP_STYLE_KV_KEY) ? rhythm : '');
			const rawSamples = review?.samples || (rhythm ? [rhythm] : []);
			const validSamples = availableSamples(rawSamples, excluded);
			let samples = [];
			if (validSamples.length > 0 && sampleLimit > 0) {
				const cursor = (this._deepSampleCursor = (this._deepSampleCursor ?? -1) + 1);
				samples = selectSamples(validSamples, sampleLimit, cursor, excluded);
			}
			const queryTokens = new Set(tokenizeForBm25(text).map((t) => t.term));
			const rawExprs = review?.expressions || [];
			const expressions = Array.isArray(rawExprs)
				? rawExprs
					.filter((e) => e?.situation && e?.style && scoreSlop(e.style, { scene: 'casual_chat' }).score === 0)
					.map((e) => {
						const sitTokens = tokenizeForBm25(e.situation).map((t) => t.term);
						const overlap = sitTokens.filter((t) => queryTokens.has(t)).length;
						const dice = text ? bigramDice(text, e.situation) : 0;
						const rel = overlap + (dice >= 0.25 ? 1 : 0);
						const cnt = Number(e.count) || 1;
						return { item: e, rel, score: rel * 10 + cnt };
					})
					.filter(x => x.rel > 0)
					.sort((a, b) => b.score - a.score)
					.slice(0, 1)
					.map((x) => x.item)
				: [];
			return { styleGuide, samples, expressions };
		} catch {
			return { styleGuide: '', samples: [], expressions: [] };
		}
	}

	_loadSocialFeed(text = '', { sampleLimit = 2, matchTrends = true, excluded } = {}) {
		try {
			const rawSamples = getKv(this.db, SOCIAL_SAMPLES_KV_KEY, []);
			const rows = Array.isArray(rawSamples) ? rawSamples : [];
			// 单视频样本有标题时优先借同一话题的语气；无匹配时保留通用节奏参考。
			const relevant = rows.filter(x => x?.text && topicScore(text, x.title) > 0);
			const validSamples = availableSamples(relevant.length ? relevant : rows, excluded);
			let samples = [];
			if (validSamples.length > 0 && sampleLimit > 0) {
				const cursor = (this._socialSampleCursor = (this._socialSampleCursor ?? -1) + 1);
				samples = selectSamples(validSamples, sampleLimit, cursor, excluded);
			}
			let trends = [];
			if (matchTrends && text) {
				trends = readRecentSocialTrends(this.db, this.now())
					.map(item => ({ item, score: topicScore(text, item.title) }))
					.filter(x => x.score > 0)
					.sort((a, b) => b.score - a.score)
					.slice(0, 1)
					.map(x => x.item);
			}
			return { samples, trends, titleHit: relevant.length > 0 || trends.length > 0 };
		} catch {
			return { samples: [], trends: [] };
		}
	}

	_loadSelfCliches() {
		try {
			const saved = getKv(this.db, SELF_CLICHE_KV_KEY, []);
			const ts = this.now();
			const list = Array.isArray(saved)
				? saved.filter((c) => c && (!Number(c.expiresAt) || Number(c.expiresAt) > ts)).slice(0, 20)
				: [];
			return list;
		} catch {
			return [];
		}
	}

	_loadRecentGroupTranscript(groupId, { currentText = '', currentEventIds = [], pinned = [], limit = 10, windowMs = 30 * 60_000 } = {}) {
		if (!groupId) return [];
		try {
			const ts = this.now();
			const since = ts - windowMs;
			const channelId = `group:${groupId}`;
			const current = new Set(currentEventIds);
			const rows = this.db.prepare(`
				SELECT e.id, e.channel_id, e.role, e.owner_id, e.content, e.created_at, e.msg_id,
					p.display_name, p.is_master, p.aliases, p.relation_stage,
					rl.stage AS ledger_stage, rl.tension AS ledger_tension, rl.behavior_params_json
				FROM event_ledger e
				LEFT JOIN person p ON e.owner_id LIKE 'user:%' AND p.canonical_id = substr(e.owner_id, 6)
				LEFT JOIN relation_ledger rl ON rl.owner_id = e.owner_id
				WHERE e.channel_id = ? AND e.id IN (
					SELECT id FROM (SELECT id FROM event_ledger WHERE channel_id = ? AND created_at BETWEEN ? AND ?
						AND role IN ('user','assistant') AND content <> '[本轮不记忆]'
						ORDER BY created_at DESC, rowid DESC LIMIT ?)
					UNION SELECT value FROM json_each(?)
				) ORDER BY e.created_at DESC, e.rowid DESC
			`).all(channelId, channelId, since, ts, Math.max(4, limit + 2 + current.size), JSON.stringify(pinned));
			if (!Array.isArray(rows) || rows.length === 0) return [];
			const sanitizeName = (raw) => String(raw || '').replace(/[:：\r\n]+/g, ' ').trim();
			const ordered = rows.filter(r => !current.has(r.id) && isLiveEvent(this.db, r, ts) && mayProjectEvent(this.db, r.id, { now: ts, group: true, learning: false })).reverse().map((r) => {
				const meta = r.msg_id ? this.groupSocial?.getThreadInfo?.(groupId, r.msg_id) : null;
				const rawSpeaker = r.role === 'assistant' ? '我' : sanitizeName(groupName(this.db, groupId, r.owner_id, meta?.senderName || (!r.msg_id && r.display_name)));
				const replyToName = r.role !== 'assistant' && meta?.replyToName ? sanitizeName(meta.replyToName) : '';
				const speaker = (replyToName && replyToName !== rawSpeaker)
					? `${rawSpeaker}(回→${replyToName})`
					: rawSpeaker;
				let relationRole = r.is_master === 1 ? 'master' : 'unspecified';
				try {
					const parsed = JSON.parse(String(r.behavior_params_json || '{}'));
					if (parsed && typeof parsed === 'object' && parsed.relationRole) {
						relationRole = String(parsed.relationRole);
					}
				} catch { /* ignore */ }
				return {
					id: r.id,
					msgId: r.msg_id,
					pinned: pinned.includes(r.id),
					speaker,
					rawSpeaker,
					text: (dialogueOnly([r])[0]?.content || '').replace(/\s+/g, ' ').trim().slice(0, 140),
					isSelf: r.role === 'assistant',
					at: Number(r.created_at) || 0,
					thread: meta?.thread || '',
					isMaster: r.is_master === 1,
					relationStage: r.ledger_stage || r.relation_stage || (r.is_master === 1 ? 'close' : 'acquaintance'),
					relationRole,
					aliases: String(r.aliases || '').replace(/\s+/g, ' ').trim().slice(0, 24),
					tension: Number(r.ledger_tension) || 0
				};
			}).filter((item) => item.text.length > 0);
			const normCur = normalizeText(currentText);
			if (!current.size && normCur && ordered.length > 0) {
				const last = ordered[ordered.length - 1];
				if (!last.isSelf && normalizeText(last.text) === normCur) {
					ordered.pop();
				}
			}
			return pinned.length ? ordered : ordered.slice(-limit);
		} catch {
			return [];
		}
	}

	_buildGroupContextView(groupId, { selected = { ids: [] }, currentText = '', currentEventIds = [], limit = 10, activeThreadId = '', coSpeakers = [], nowTs = this.now(), cfg = {} } = {}) {
		const rawLines = this._loadRecentGroupTranscript(groupId, { currentText, currentEventIds, pinned: selected.ids, limit: Math.max(limit, 16) });
		const groupEcology = this.groupSocial?.getEcologicalProfile?.(groupId, nowTs, cfg.groupSocial) || { mode: 'normal', activeSpeakers: 0, msgCount5m: 0, msgPerMin: 0, hint: '' };
		let visible = rawLines;
		let sideThreadSummary = '';
		if (activeThreadId && rawLines.length > 4) {
			const older = rawLines.slice(0, -3);
			const latestTail = rawLines.slice(-3);
			const offThread = older.filter((l) => !l.pinned && l.thread && l.thread !== activeThreadId && !l.isSelf);
			if (offThread.length >= 3) {
				const keptOlder = older.filter((l) => !offThread.includes(l));
				visible = [...keptOlder, ...latestTail];
				sideThreadSummary = `另有${offThread.length}条旁线聊天已折叠`;
			}
		}
		// 先留出问答的席位，再用最近现场补齐，按事件原始顺序呈现。
		const budget = Math.max(0, limit - visible.filter(l => l.pinned).length);
		const recent = new Set(budget ? visible.filter(l => !l.pinned).slice(-budget) : []);
		const recentGroupTranscript = visible.filter(l => l.pinned || recent.has(l)).slice(-limit);
		const hintParts = [];
		if (selected.clarify) hintParts.push('刚才不止一个话题，先随口确认对方指哪件事');
		if (selected.stop) hintParts.push('对方已经收尾或换题，只接眼前这句');
		const lastBotIdx = rawLines.findLastIndex((l) => l.isSelf);
		if (lastBotIdx >= 0) {
			const elapsedMin = Math.max(0, Math.round((nowTs - rawLines[lastBotIdx].at) / 60_000));
			const skippedCount = rawLines.slice(lastBotIdx + 1).filter((l) => !l.isSelf).length;
			if (elapsedMin >= 2 || skippedCount >= 3) {
				hintParts.push(`距我上次发言${elapsedMin}分钟，期间群里过了${skippedCount}条`);
			}
		}
		if (sideThreadSummary) hintParts.push(sideThreadSummary);
		const otherNames = [...new Set([
			...(Array.isArray(coSpeakers) ? coSpeakers : []).map((n) => String(n || '').replace(/[:：\r\n]+/g, ' ').trim()),
			...rawLines.filter((l) => !l.isSelf && l.rawSpeaker && l.rawSpeaker !== '群友').map((l) => l.rawSpeaker)
		].filter(Boolean))].slice(0, 4);
		if (otherNames.length >= 2) {
			hintParts.push(`同场群友：${otherNames.join('、')}`);
		}
		const familiarMap = new Map();
		let hasMasterInFamiliar = false;
		for (const l of rawLines) {
			if (l.isSelf || !l.rawSpeaker || l.rawSpeaker === '群友') continue;
			const st = String(l.relationStage || 'acquaintance');
			const isNotable = l.isMaster || isWarmStage(st) || isNegativeStage(st) || Number(l.tension) >= 0.35;
			if (!isNotable || familiarMap.has(l.rawSpeaker)) continue;
			if (l.isMaster) hasMasterInFamiliar = true;
			const relTag = renderRelationSummary({ relationStage: st, relationRole: l.relationRole || 'unspecified' });
			const aliasSuffix = l.aliases ? `/私下称${l.aliases}` : '';
			familiarMap.set(l.rawSpeaker, `${l.rawSpeaker}(${relTag}${aliasSuffix})`);
			if (familiarMap.size >= 3) break;
		}
		if (familiarMap.size > 0) {
			hintParts.push(`同场私交：${[...familiarMap.values()].join('、')}（把熟络态度与分寸带进群里，私聊隐私绝不在群里提起）`);
		}
		if (hasMasterInFamiliar || rawLines.some((l) => !l.isSelf && l.isMaster)) {
			hintParts.push('主人在场，私聊隐私绝不在群里提起');
		}
		if (groupEcology?.hint) hintParts.push(groupEcology.hint);
		const hour = new Date(nowTs).getHours();
		if (hour >= 1 && hour <= 5) hintParts.push('深夜群里偏安静，语气轻一点');
		else if (hour >= 6 && hour <= 8) hintParts.push('刚早起时段');
		return {
			recentGroupTranscript,
			groupEcology,
			groupContextHint: hintParts.join('；')
		};
	}

	_readCognitionV2Counters() {
		try {
			const v = getKv(this.db, 'cognition.v2.telemetry', {}) || {};
			return {
				rawBackreads: Number(v.rawBackreads) || 0,
				peripheralTrials: Number(v.peripheralTrials) || 0,
				peripheralHits: Number(v.peripheralHits) || 0
			};
		} catch {
			return { rawBackreads: 0, peripheralTrials: 0, peripheralHits: 0 };
		}
	}

	_bumpCognitionV2Counter(field, delta = 1, nowTs = this.now()) {
		try {
			const cur = this._readCognitionV2Counters();
			cur[field] = (Number(cur[field]) || 0) + delta;
			setKv(this.db, 'cognition.v2.telemetry', cur, nowTs);
		} catch { /* ignore */ }
	}

	_recordSelfCliche(tag, sample = '', { ttlMs = 0 } = {}) {
		const cleanTag = String(tag || '').trim();
		if (!cleanTag) return;
		const cleanSample = String(sample || '').trim().slice(0, 24);
		const ts = this.now();
		this.selfCliches = this.selfCliches.filter((c) => !Number(c.expiresAt) || Number(c.expiresAt) > ts);
		const nextExpires = Number(ttlMs) > 0 ? ts + Number(ttlMs) : 0;
		const hit = this.selfCliches.find((c) => c.tag === cleanTag);
		if (hit) {
			hit.count = Math.min(99, (Number(hit.count) || 1) + 1);
			if (cleanSample) hit.sample = cleanSample;
			if (nextExpires > 0) hit.expiresAt = nextExpires;
			hit.updatedAt = ts;
		} else {
			this.selfCliches.unshift({
				tag: cleanTag,
				sample: cleanSample || cleanTag,
				count: 1,
				updatedAt: ts,
				...(nextExpires > 0 ? { expiresAt: nextExpires } : {})
			});
		}
		this.selfCliches = this.selfCliches
			.sort((a, b) => (Number(b.count) || 1) - (Number(a.count) || 1) || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
			.slice(0, 20);
		try {
			setKv(this.db, SELF_CLICHE_KV_KEY, this.selfCliches, ts);
		} catch { /* ignore */ }
	}

	noteRewriteOrLoop(channel = 'dsh', token = '', { hits = [], originalText = '' } = {}) {
		const key = String(channel || 'dsh');
		const { archetypes, snippets } = extractSlopArchetypes(originalText);
		archetypes.forEach((tag, idx) => {
			this._recordSelfCliche(tag, snippets[idx] || token || tag);
		});
		const hasFishSlop = archetypes.length > 0 || (Array.isArray(hits) && hits.some((h) => ['S11', 'S12', 'S13'].includes(h.code)));
		let msg;
		if (hasFishSlop) {
			const caughtSnippets = [...new Set(snippets)].filter(Boolean).slice(0, 3).join('、');
			msg = caughtSnippets
				? `上轮检测到套话表达（${caughtSnippets}），本轮请换个全新切入角度，直接顺着对方刚才说的具体事平实接茬，做真实的口语互动。`
				: '上轮表达略显端着或偏套话，本轮放轻松，直接顺着对方提到的具体事随口接茬。';
		} else if (token) {
			msg = `上一轮检测到尾词重复（${token}），本轮换用最直白松弛的日常短句自然收尾。`;
		} else {
			msg = '上一轮触发过表达打磨，本轮直接从对方说的具体细节自然切入，松弛口语对话。';
		}
		this.pendingLoopNudge.set(key, msg);
	}

	/** 记录已发出的自发回复：检测跨轮起手式/自复读并沉淀高质量正向样例。 */
	noteSentReply(channel = 'dsh', replyText = '', {
		userText = '',
		ownerId = '',
		scene = 'casual_chat',
		consolidator = null,
		isPraised = false
	} = {}) {
		const key = String(channel || 'dsh');
		const clean = dialogueOnly([{ role: 'assistant', content: replyText }])[0]?.content || '';
		if ([...clean].length < 4 || declinesMemory(userText)) return { tracked: false };

		const hist = this.recentOwnReplies.get(key) ?? [];
		const stem = normalizeText(clean).slice(0, 3);
		const sameStemCount = stem.length === 3
			? hist.slice(-6).filter((prev) => normalizeText(prev).slice(0, 3) === stem).length
			: 0;
		const nearEcho = !isPraised && hist.slice(-6).some((prev) => bigramDice(prev, clean) >= 0.62);

		// 用户事后夸奖是对旧消息的反馈，不是又发了一遍。
		if (!isPraised) {
			if ((sameStemCount >= 2 || nearEcho) && !this.pendingLoopNudge.has(key)) {
				this.pendingLoopNudge.set(key, '最近几轮起手或句式有些重复。可以省掉惯用的开场，直接接对方说的事。');
			}
			hist.push(clean);
			if (hist.length > 12) hist.shift();
			this.recentOwnReplies.set(key, hist);
		}

		// 正向样例自进化收割：干净高拟人且长度恰当时写入 style_exemplars
		let exemplarSaved = false;
		if (consolidator && typeof consolidator.savePraisedExemplar === 'function' && !followupBoundary(userText)?.declined) {
			const charLen = [...clean].length;
			const slop = scoreSlop(clean, { scene, userLength: 16 });
			const fs = scoreFishStyle(clean);
			const hl = scoreHumanlikeness(clean);
			const eligible = isPraised
				? (slop.score === 0 && fs.score === 0)
				: (charLen >= 8 && charLen <= 150 && slop.score === 0 && fs.score === 0 && hl.score >= 76);
			if (eligible) {
				try {
					exemplarSaved = learnExemplar(this.db, consolidator, exemplarScope(key, ownerId), {
						sceneTag: scene,
						userCue: userText,
						replyText: clean,
						score: isPraised ? 1.5 : 1.0,
						source: isPraised ? 'praise' : 'distill'
					});
				} catch { /* ignore */ }
			}
		}
		return { tracked: true, sameStemCount, nearEcho, exemplarSaved };
	}

	getXray({ turnId = '', groupId = '' } = {}) {
		if (turnId) {
			const record = this.xrays.get(turnId);
			return record && (!groupId || record.groupId === groupId) ? record : null;
		}
		return groupId ? [...this.xrays.values()].findLast(x => x.groupId === groupId) ?? null : this.lastXray;
	}

	clearXrays({ ownerId, groupId }) {
		for (const [id, x] of this.xrays) {
			if (groupId ? x.groupId === groupId : x.ownerId === ownerId || x.groupId) {
				this.xrays.delete(id);
				if (this.lastXray === x) this.lastXray = null;
			}
		}
	}

	// DSH 在 pre-step 之前锁模型。认领时只读已有收尾状态，不计次数、不触发规划或检索。
	previewDesktopRoute(text, ownerId = 'user:master') {
		const frame = buildSceneFrame({ channel: 'dsh', text });
		const next = updateWindDownState(this.windDownStates.get('dsh:' + ownerId), text, { now: this.now() });
		return this.router.selectRoute({
			channel: 'dsh', scene: frame.scene,
			windDown: next.active && !['emotional_support', 'practical_help', 'conflict_repair'].includes(frame.scene)
		});
	}

	/** 构造单轮动态提示词及观测 X-Ray，不触碰静态前缀段。 */
	async prepareTurn({
		turnId = randomUUID(),
		admission = null,
		sessionId = '',
		ownerId: suppliedOwnerId,
		speakerName = '主人',
		scope = 'private',
		groupId = '',
		channel = 'dsh',
		channelId = '',
		channelLabel = 'DSH对话',
		text = '',
		speakerText = '',
		currentEventIds = [],
		quoteMessageId = '',
		quoteText = '',
		interjectHint = '',
		hasImages = false,
		hasTools = false,
		canScheduleAlarm = null,
		isUserTurn = true,
		stage1Planner = null,
		compactionAnchorHint = '',
		activeThreadId = '',
		coSpeakers = [],
		isMaster = null,
		mediaMeta = null,
		timingExcuseHint = ''
	}) {
		const cfg = this.getConfig?.() ?? {};
		// 桌面准入先编译、后接纳；QQ/直接调用的输入此时已经提交。没有事务跨越 await。
		const onAccept = admission?.onAccept ?? (fn => fn());
		const ownerId = suppliedOwnerId ?? 'user:master';
		const signalText = String(speakerText || text || '');
		const unquoted = withoutReportedSpeech(signalText);
		const hasReport = unquoted !== signalText;
		const ownTopic = hasReport ? unquoted.replace(/^[，,。；;\s]+/u, '').trimEnd() : signalText;
		const quotedOnly = hasReport && !/[\p{L}\p{N}]/u.test(ownTopic);
		const effectiveIsMaster = isMaster !== null ? Boolean(isMaster) : (ownerId === 'user:master');
		const creatorMode = cfg.persona?.creatorMode === true && effectiveIsMaster && scope === 'private' && !groupId && channel !== 'qq_group';
		const probe = (isUserTurn && cfg.expression?.probeShieldEnabled !== false)
			? classifyTuringProbe({
				text: signalText,
				scope,
				channel,
				isMaster: effectiveIsMaster,
				groupIdentityMode: cfg.expression?.groupIdentityMode || 'playful_deflect'
			})
			: { matched: false, kind: '', suppressPracticalHelp: false, blockLearning: false, hint: '' };
		const allowLearning = isUserTurn && !quotedOnly && !probe.blockLearning && !declinesMemory(text) && !declinesMemory(signalText);
		const boundary = isUserTurn ? followupBoundary(scope === 'group' ? signalText : text || signalText) : null;
		const allowFollowup = allowLearning && !boundary;
		const nowTurn = this.now();
		let naturalTuning = { matched: false, actions: [], confirmHint: '' };
		let reunionHint = '';
		let reunion = null;
		const privateContact = allowLearning && effectiveIsMaster && scope === 'private' && !groupId;
		const contactKey = `companion:${JSON.stringify(ownerId)}:lastDeliveredAt`;
		// 升级时冻结旧时钟。此后 life.state 仅表示鱼缸活跃，并不代表与主人私聊成功。
		const masterClock = 'companion:"user:master":lastDeliveredAt';
		const masterLast = getKv(this.db, masterClock, null);
		const legacyLast = masterLast ?? (Number(getKv(this.db, 'life.state', null)?.lastChatAt) || 0);
		if (isUserTurn && masterLast === null) onAccept(() => {
			if (getKv(this.db, masterClock, null) === null) setKv(this.db, masterClock, legacyLast, nowTurn);
		});
		if (isUserTurn && effectiveIsMaster && scope === 'private' && !quotedOnly && !probe.blockLearning) {
			if (allowLearning) naturalTuning = detectAndApplyNaturalTuning(this.db, {
				onAccept,
				ownerId,
				scope,
				isMaster: effectiveIsMaster,
				text: ownTopic,
				now: nowTurn
			});
			try {
				const prevLastChat = Number(contactKey === masterClock ? legacyLast : getKv(this.db, contactKey, 0));
				const hibEnded = Boolean(getKv(this.db, 'system.hibernation_ended', false));
				if (hibEnded || (prevLastChat > 0 && nowTurn - prevLastChat >= 14 * 86_400_000)) {
					reunion = { ownerId, lastChatAt: prevLastChat, now: nowTurn, hibernationEnded: hibEnded };
					const re = applyReunionRecalibration(this.db, { ...reunion, record: false });
					reunion = { ...re, hibernationEnded: hibEnded };
					if (re?.directive) reunionHint = re.directive;
				}
			} catch { /* ignore */ }
		}
		if (isUserTurn) onAccept(() => this.lifeEngine?.noteUserInteraction?.(nowTurn));
		onAccept(() => {
			try {
				if (isUserTurn && !quotedOnly && !probe.blockLearning && ownerId.startsWith('user:') && signalText) {
					if (allowLearning && !boundary?.declined) confirmLoopResponse(this.db, ownerId, signalText, nowTurn, { scope, groupId });
					if (boundary) closeFollowup(this.db, { ownerId, scope, groupId, now: nowTurn }, boundary);
					if (allowLearning) detectInsightRefutation(this.db, {
						ownerId,
						scope,
						groupId,
						userText: ownTopic,
						now: nowTurn,
						assumptionReopenEnabled: cfg.cognitionLoop?.enabled !== false && cfg.cognitionLoop?.assumptionReopenEnabled !== false
					});
				}
				if (scope === 'group' && groupId && ownerId.startsWith('user:')) {
					upsertPersonEdge(this.db, {
						a: ownerId.slice('user:'.length),
						b: `group:${groupId}`,
						kind: 'group_mate',
						weight: 0.45,
						evidence: '同群发言共现',
						now: nowTurn
					});
				}
			} catch { /* ignore */ }
		});
		// 当前安慰和拒问即时生效。双边关系只由完成的往返写入。
		const exchange = allowLearning && ownerId.startsWith('user:')
			? { ownerId, channel, scope, text: ownTopic, isReplyToBot: true, now: nowTurn } : null;
		let relationStage = '';
		let relationRole = 'unspecified';
		let attachmentStyle = 'secure';
		let customRelationNote = '';
		let affinity = null;
		let trust = 0.5;
		let tension = 0;
		let lastRelationUpdate = 0;
		let speakerAliases = '';
		let speakerBio = '';
		let isMasterSpeaker = Boolean(effectiveIsMaster);
		if (ownerId.startsWith('user:')) {
			const canonicalId = ownerId.replace(/^user:/, '');
			const person = this.db.prepare('SELECT display_name, aliases, bio, is_master, relation_stage, intimacy_score, trust_score FROM person WHERE canonical_id = ?').get(canonicalId);
			speakerAliases = String(person?.aliases || '').replace(/\s+/g, ' ').trim().slice(0, 40);
			speakerBio = String(person?.bio || '').replace(/\s+/g, ' ').trim().slice(0, 80);
			isMasterSpeaker = Boolean(effectiveIsMaster || person?.is_master === 1 || canonicalId === 'master');
			if ((!speakerName || speakerName === '群友' || speakerName === '主人') && person?.display_name) {
				speakerName = scope === 'group' && groupId ? groupName(this.db, groupId, ownerId,
					currentEventIds.length ? '群友' : person.display_name) : String(person.display_name).trim();
			}
			if (!relationStage) {
				const ledger = this.db.prepare('SELECT stage, affinity, trust, tension, behavior_params_json FROM relation_ledger WHERE owner_id = ?').get(ownerId);
				relationStage = ledger?.stage || person?.relation_stage || (person?.is_master === 1 ? 'close' : 'acquaintance');
				affinity = Number.isFinite(Number(ledger?.affinity)) ? Number(ledger.affinity) : (person?.intimacy_score ?? 0.35);
				trust = Number.isFinite(Number(ledger?.trust)) ? Number(ledger.trust) : (person?.trust_score ?? 0.5);
				tension = Number.isFinite(Number(ledger?.tension)) ? Number(ledger.tension) : 0;
				try {
					const parsed = JSON.parse(String(ledger?.behavior_params_json || '{}'));
					if (parsed && typeof parsed === 'object') {
						lastRelationUpdate = Number(parsed.lastAutoUpdateAt) || 0;
						relationRole = parsed.relationRole || (person?.is_master === 1 ? 'master' : 'unspecified');
						attachmentStyle = parsed.attachmentStyle || 'secure';
						customRelationNote = String(parsed.customRelationNote || '');
					}
				} catch { /* ignore */ }
			}
		} else if (!relationStage) {
			relationStage = 'acquaintance';
			affinity = 0.35;
		}

		const rename = naturalTuning.actions.find(a => a.kind === 'rename_call' || a.kind === 'no_master_call');
		if (rename) speakerName = rename.value || '你';
		const affectInput = {
			text: signalText,
			relationStage,
			relationRole,
			attachmentStyle,
			customRelationNote,
			ownerId,
			affinity,
			tension,
			isGroup: scope === 'group',
			dryRun: !allowLearning || !!admission,
			isUserTurn,
			allowEpisodeResolve: allowLearning
		};
		const affectResult = this.affect.step(affectInput);
		if (admission && allowLearning) onAccept(() => this.affect.step({ ...affectInput, dryRun: false }));
		if (exchange && affectResult.state.hostile) {
			tension = previewConflictTension(tension, isMasterSpeaker, lastRelationUpdate, nowTurn);
		}
		const targetScope = scope === 'group' && groupId ? `group:${groupId}` : `private:${ownerId}`;
		const worldbookEntries = cfg.worldbook?.enabled !== false
			? this.worldbook.match({
				scope: targetScope,
				messages: [text],
				budgetChars: cfg.worldbook?.budgetChars ?? 900,
				maxEntries: cfg.worldbook?.maxEntries ?? 5
			})
			: [];
		const timeLabel = PERIOD_LABELS[affectResult.state.period] || '';
		const nowPreTs = this.now();
		let hideFromBeforeTs = 0;
		if (sessionId) {
			if (compactionAnchorHint) {
				onAccept(() => this.sessionStartTimes.set(sessionId, nowPreTs));
				hideFromBeforeTs = 0;
			} else if (!this.sessionStartTimes.has(sessionId)) {
				onAccept(() => this.sessionStartTimes.set(sessionId, nowPreTs));
			} else {
				const startedAt = this.sessionStartTimes.get(sessionId);
				if (nowPreTs - startedAt >= 6 * 3_600_000) {
					onAccept(() => this.sessionStartTimes.set(sessionId, nowPreTs));
					hideFromBeforeTs = 0;
				} else if (nowPreTs - startedAt >= 1000) {
					hideFromBeforeTs = startedAt;
				}
			}
		}
		const recalled = await hybridRecall(this.db, {
			ownerId,
			scope,
			groupId,
			query: text,
			embedder: this.embedder,
			reranker: this.reranker,
			activeSpeakerOwnerId: ownerId,
			topK: 6,
			qualityPolicy: cfg.memory?.recallPolicy ?? 'balanced',
			hideFromBeforeTs,
			currentValence: affectResult.state.valence,
			now: nowPreTs
		});

		const loopKey = replyScope(channel, ownerId, groupId);
		const rhythm = rhythmKey(this.db, channel, channel === 'dsh' ? ownerId : suppliedOwnerId, groupId, scope);
		const history = readRhythm(this.db, this.replyHistory, loopKey, rhythm, nowTurn);
		const classification = allowFollowup && !hasTools && !hasImages && !affectResult.state.crisis && cfg.cerebellum?.enabled === true
			? await this.cerebellum.classify(signalText, cfg.cerebellum) : null;
		const cadence = cfg.expression?.cadenceMirrorEnabled !== false
			? analyzeLengthCadence(history?.recentLens)
			: { count: 0, mean: 0, std: 0, cv: 1, shortStreak: 0, longStreak: 0, mode: 'balanced', hint: '' };
		const sceneFrame = buildSceneFrame({
			channel,
			localScene: classification?.scene,
			text: scope === 'group' ? signalText : text || signalText,
			affectState: affectResult.state,
			affectParams: affectResult.params,
			recalledCount: recalled.items.length,
			recentShapes: history?.shapes,
			suppressPracticalHelp: probe.suppressPracticalHelp,
			cadenceBias: !probe.matched ? cadence.mode : 'balanced'
		});
		// 先做权限分流再交给判断、规划和原话核对。异步规划期间可发生撤回，回来只重验原集合。
		const candidates = recalled.items;
		const readCurrent = this.db.prepare("SELECT * FROM memory_atoms WHERE id = ? AND status = 'active' AND valid_from <= ? AND (valid_to = 0 OR valid_to > ?)");
		const currentGate = () => {
			const now = this.now();
			const rows = candidates.flatMap(m => {
				const r = readCurrent.get(m.id, now, now);
				if (!isLiveAtom(this.db, r, { now }) || (r.scope === 'private' && exitHandoffFrom(r.content)) ||
					r.owner_id !== m.owner_id || r.scope !== m.scope || r.group_id !== m.group_id) return [];
				return [{ ...m, ...r }];
			});
			const directId = isUserTurn && !hasReport ? namedFact(rows.filter(r => r.owner_id === ownerId), ownTopic)?.id : '';
			const queryLike = /[?？]|记得|记不记得|什么|多少|哪[个种天]|谁|怎么|如何|告诉我|[吗呢]$/u.test(ownTopic) || DISPUTE_OR_QUOTE_RE.test(ownTopic);
			return { ...filterMemoriesForTurn(this.db, rows, { scope, directId, queryLike, now }), directId, queryLike };
		};
		let gate = currentGate();
		recalled.items = gate.mentionable;
		const integrity = assessIntegrity({ text: isUserTurn ? ownTopic : '', relationStage, scene: sceneFrame.scene,
			affect: affectResult.state, stances: this.identityStore?.listStances?.(24) ?? [], now: nowTurn,
			facts: recalled.items.filter(m => m.owner_id === ownerId && m.scope === scope && m.group_id === groupId),
			config: cfg.relationalIntegrity });
		const groupAnchor = scope === 'group' && groupId && isUserTurn && cfg.groupSocial?.enabled !== false
			? socialHint(ownTopic, this.groupSocial.pressure(groupId, nowTurn, cfg.groupSocial), integrity) : '';
		if (integrity.mode === 'release') {
			if (!isFocusedReply(sceneFrame)) {
				sceneFrame.shape = 'brief_ack';
				sceneFrame.shapeInstruction = '顺势道别，不再另开话题。';
			} else {
				sceneFrame.shapeInstruction = `${sceneFrame.shapeInstruction || ''}；回应完这一句就爽快收住放行，别追问、别留任务、别另开话题。`;
			}
		} else if (integrity.mode === 'pushback' && !isFocusedReply(sceneFrame)) {
			sceneFrame.shape = 'single_short';
			sceneFrame.shapeInstruction = '就事说半句自己的想法，不展开说教。';
		}
		const skipDiary = scope === 'private' && declinesDiary(ownTopic);
		if ((boundary?.declined || skipDiary) && !isFocusedReply(sceneFrame)) {
			sceneFrame.shape = 'brief_ack';
			sceneFrame.shapeInstruction = '别展开刚被拒绝的话题。如果对方换了话头，直接接新的内容。';
		}
		const noMemes = declinesPlayfulReply(signalText);
		const freeChat = !isFocusedReply(sceneFrame) && !integrity.hint;
		const askingMeme = TERM_QUESTION_RE.test(ownTopic);
		const quotedTerm = askingMeme ? reportedTermQuestion(signalText) : '';
		const slangQuery = quotedTerm || ownTopic;
		const recent = this.recentOwnReplies.get(loopKey) ?? [];
		const excluded = new Set(recent.slice(-2).map(sampleKey));
		const groupPool = freeChat && scope === 'group' && groupId
			? availableSamples(getKv(this.db, `learning.samples.group:${groupId}`, []), excluded) : [];
		const support = sceneFrame.scene === 'emotional_support' && sceneFrame.shape !== 'brief_ack' && !noMemes && !affectResult.state.crisis;
		const personal = allowLearning && ownerId && (scope === 'group'
			? channel === 'qq_group' && Boolean(groupId)
			: scope === 'private' && !groupId && (channel === 'qq_private' || channel === 'dsh'));
		const exemplars = pickExemplars(this.db, {
			scope: personal ? exemplarScope(loopKey, ownerId) : '',
			scene: sceneFrame.scene,
			limit: freeChat ? (scope === 'group' ? 1 : 2) : support ? 1 : 0,
			history: recent, supportText: ownTopic,
			relevance: cue => topicScore(ownTopic, withoutReportedSpeech(cue)), relevantOnly: groupPool.length >= 2
		});
		for (const row of exemplars) excluded.add(sampleKey(row.reply_text));
		const syncedTexture = (freeChat && scope === 'private' && cfg.learning?.syncGroupStyleToPrivate !== false)
			? this._loadSyncedGroupTexture(ownTopic, excluded)
			: { samples: [], expressions: [], slang: [] };
		// 先看当事人这句话和词条的使用情境。高频群用语仍可作语感参考，不拿陌生新词凑数。
		const selectedSlang = [];
		if (!noMemes && !quotedOnly && (freeChat || askingMeme)) {
			const since = nowTurn - 30 * 86_400_000;
			const rawSlang = this.slang._turnCandidates(targetScope, slangQuery, since);
			const recentIds = new Set(history?.slangTurns?.flat());
			const choices = [...rawSlang, ...syncedTexture.slang].map(item => ({
				item, direct: quotedTerm ? quotedTerm === item.term : ownTopic.includes(item.term), relevance: topicScore(ownTopic, item.situation),
				priority: item.scope === targetScope ? 2 : item.scope === 'global' ? 1 : 0
			})).filter(({ item, direct, relevance }) => direct || (freeChat && !askingMeme && !recentIds.has(item.id) &&
				item.updated_at >= since && item.updated_at <= nowTurn &&
				(relevance || (!item.situation && item.use_count >= 2 && item.register === 'casual'))))
				.sort((a, b) => Number(b.direct) - Number(a.direct) || b.priority - a.priority ||
					b.relevance - a.relevance || b.item.use_count - a.item.use_count);
			for (const { item } of choices) {
				if (!selectedSlang.some(s => s.term === item.term)) selectedSlang.push(item);
				if (selectedSlang.length === 2) break;
			}
		}
		// 只给真实来源计分。跨群同步的语感不因私聊使用而反向修改群词库。
		const slangUsage = allowLearning && !quotedTerm ? selectedSlang.map(s => ({
			id: s.id, term: s.term, scope: s.scope === targetScope || s.scope === 'global' ? s.scope : '',
			direct: ownTopic.includes(s.term)
		})) : [];
		if (allowLearning) {
			try {
				for (const s of slangUsage) {
					if (s.scope && s.direct) onAccept(() => this.slang.recordHit?.({ scope: s.scope, term: s.term, positive: true }));
				}
			} catch { /* 词条计分失败不应中断本轮对话 */ }
		}

		let groupSamples = syncedTexture.samples;
		if (groupPool.length) {
			const cursor = this._dailyCursor(groupId ? `group:${groupId}` : `private:${ownerId}`);
			const limit = groupPool.length >= 2 ? Math.min(4, groupPool.length) - exemplars.length : 1;
			groupSamples = selectSamples(groupPool.filter(s => !excluded.has(sampleKey(s))), limit, cursor, excluded);
		}
		const mentorSamples = freeChat && cfg.mentor?.injectIntoChat !== false ? this._loadMentorSamples(2, excluded) : [];
		const deepLearn = freeChat && cfg.learning?.deepLearning?.injectIntoChat !== false
			? this._loadDeepLearning(ownTopic, { sampleLimit: 2, excluded, groupId: scope === 'group' ? groupId : '',
				ownerId: scope === 'private' && !groupId ? ownerId : '', channel })
			: { styleGuide: '', samples: [], expressions: [] };
		const socialFeedData = freeChat && cfg.learning?.socialFeed?.injectIntoChat !== false
			? this._loadSocialFeed(ownTopic, { sampleLimit: 2, excluded, matchTrends: cfg.learning?.socialFeed?.injectTrendsOnMatch !== false })
			: { samples: [], trends: [] };

		const wdKey = scope === 'group' && groupId ? `group:${groupId}` : `${channel}:${ownerId}`;
		const wdNowTs = this.now();
		const bypassWindDown = Boolean(
			affectResult.state.crisis ||
			affectResult.state.distress ||
			['emotional_support', 'practical_help', 'conflict_repair'].includes(sceneFrame.scene) ||
			hasTools ||
			hasImages
		);
		let windDownActive = false;
		if (scope !== 'group' && isUserTurn) {
			if (bypassWindDown) {
				onAccept(() => this.windDownStates.set(wdKey, { lowEnergyStreak: 0, active: false, updatedAt: wdNowTs }));
			} else {
				const nextWd = updateWindDownState(this.windDownStates.get(wdKey), ownTopic, { hasPendingTask: false, now: wdNowTs });
				onAccept(() => this.windDownStates.set(wdKey, nextWd));
				windDownActive = Boolean(nextWd.active);
				if (windDownActive && !isFocusedReply(sceneFrame)) {
					sceneFrame.shape = 'brief_ack';
					sceneFrame.shapeInstruction = '顺着对方简短收尾就停，不追问、不开新话题。';
				}
			}
		}

		const alarmToolAvailable = canScheduleAlarm === null ? Boolean(hasTools) : Boolean(canScheduleAlarm);
		const asksTimedReminder = !alarmToolAvailable && /(?:(?:明早|明天|明天早上|过会|等会|一会儿|半小时后|一小时后|\d+\s*(?:点|分钟|小时))[^。\n]{0,12}(?:叫我|喊我|提醒我)|(?:提醒我|定个?闹钟|帮我设个?闹钟|到点(?:叫|喊|提醒)我))/.test(ownTopic);
		let reminderBoundaryHint = '';
		const remTtl = alarmToolAvailable ? 0 : asksTimedReminder ? 3 : Number(this.reminderBoundaryTtl.get(wdKey) || 0);
		if (alarmToolAvailable) onAccept(() => this.reminderBoundaryTtl.delete(wdKey));
		if (remTtl > 0) {
			reminderBoundaryHint = '[能力边界] 当前通道没有定时闹钟工具，不要答应“到点我喊你/明早叫你”；直说设不了定时提醒，建议对方顺手定个手机闹钟，后续几轮也保持一致别反悔。';
			onAccept(() => {
				if (remTtl > 1) this.reminderBoundaryTtl.set(wdKey, remTtl - 1);
				else this.reminderBoundaryTtl.delete(wdKey);
			});
		}

		const focusedNow = isFocusedReply(sceneFrame);
		const sampledRules = (windDownActive || (!focusedNow && recalled.items.length === 0))
			? []
			: sampleContextualRules(sceneFrame, {
				maxRules: scope === 'group' ? 2 : 3,
				recentRuleIds: history?.ruleIds
			});

		const frictionHint = freeChat && cfg.expression?.frictionEnabled !== false
			? buildFrictionHint({ relationStage, crisis: affectResult.state.crisis, distress: affectResult.state.distress, emotion: affectResult.state.emotion })
			: '';

		const groupComplex = classification ? isFocusedReply(sceneFrame) : (
			[...signalText].length >= 70 ||
			/(?:为什么|怎么回事|怎么办|分析|比较|区别|推荐|帮我|到底|纠结|吵架|难受|崩溃|怎么看|啥意思)/.test(signalText) ||
			affectResult.state.distress >= 0.45 ||
			affectResult.state.tension >= 0.35
		);
		const groupFastBanter = scope === 'group' &&
			!hasImages &&
			!hasTools &&
			!affectResult.state.crisis &&
			!affectResult.state.distress &&
			!groupComplex &&
			sceneFrame.scene === 'casual_chat' &&
			[...signalText].length <= 28 &&
			!isFocusedReply(sceneFrame) &&
			cfg.models?.groupFastBanter !== false;
		const route = this.router.selectRoute({
			taskType: 'chat',
			channel,
			hasImages,
			hasTools,
			scene: sceneFrame.scene,
			complexity: groupComplex ? 'high' : (groupFastBanter ? 'fast' : 'normal'),
			windDown: windDownActive
		});
		// 即使其他插件改写本条文字，也不把“希望选择”的模型当成实际请求模型。
		const locked = admission?.selection;
		if (locked?.model && locked.provider) {
			route.model = locked.model;
			route.provider = locked.provider;
			route.reasoningEffort = locked.reasoningEffort ?? route.reasoningEffort;
		}
		const pathMode = chooseDialoguePath({ text, affectState: affectResult.state, strategy: route.strategy });

		let speechPlan = null;
		const activePlanner = stage1Planner ?? this.stage1Planner;
		const lastStrategy = history?.strategy || '';
		if (pathMode === 'slow_two_stage' && integrity.mode !== 'release' && typeof activePlanner === 'function') {
			const planRoute = this.router.selectRoute({ taskType: 'stage1_plan', channel });
			try {
				const rawPlan = await activePlanner({ text, channel, sceneFrame, memories: recalled.items, lastStrategy, route: planRoute });
				const isDirectPlanObj = rawPlan && typeof rawPlan === 'object' && !Array.isArray(rawPlan) && typeof rawPlan.text !== 'string' && ('strategy' in rawPlan || 'stance' in rawPlan || 'intent' in rawPlan);
				const parsedPlan = isDirectPlanObj ? rawPlan : parseJsonLoose(rawPlan?.text ?? rawPlan);
				speechPlan = parsedPlan && typeof parsedPlan === 'object' ? parsedPlan : null;
				if (rawPlan?.usage) this.usage?.record({ model: planRoute.model, taskType: 'stage1_plan', usage: rawPlan.usage });
			} catch (err) {
				this.log('warn', `[fish-core] Stage1 规划失败，直接回退单步表达: ${err?.message ?? err}`);
			}
		}

		const canNudge = freeChat && allowFollowup;
		const radar = canNudge && rhythm ? this.radar.read(rhythm, cfg.antislopRadar) : null;
		let antiLoopNudge = canNudge ? this.pendingLoopNudge.get(loopKey) || '' : '';
		if (canNudge && antiLoopNudge) {
			const consumed = antiLoopNudge;
			onAccept(() => { if (this.pendingLoopNudge.get(loopKey) === consumed) this.pendingLoopNudge.delete(loopKey); });
		}
		const nowTs = this.now();
		this.selfCliches = this.selfCliches.filter((c) => !Number(c.expiresAt) || Number(c.expiresAt) > nowTs);
		// 旧版全局样本可能含其他私聊的原文；只借鉴重复信号，不跨会话转述。
		if (canNudge && !antiLoopNudge && this.selfCliches.some(c => c.count >= 2 && !/^(repeat_stem|loop):/.test(c.tag))) {
			antiLoopNudge = '少用习惯性的开场、打分和总结，直接回应眼前的事情。';
		}

		const selected = scope === 'group' && groupId
			? selectGroupContext(this.db, { groupId, ownerId, text: ownTopic, replyId: quoteMessageId, currentEventIds, now: nowTs })
			: { ids: [] };
		const groupCtxView = (scope === 'group' && groupId)
			? this._buildGroupContextView(groupId, { selected, currentText: text, currentEventIds, limit: 10, activeThreadId: selected.thread || activeThreadId, coSpeakers, nowTs, cfg })
			: { recentGroupTranscript: [], groupEcology: { mode: 'normal', activeSpeakers: 0, msgCount5m: 0, msgPerMin: 0, hint: '' }, groupContextHint: '' };
		const { recentGroupTranscript, groupEcology, groupContextHint } = groupCtxView;
		const planned = gate.mentionable;
		gate = currentGate();
		recalled.items = gate.mentionable;
		if (recalled.noteCovers.length) {
			const cover = this.db.prepare('SELECT revision FROM memory_notes WHERE id = ? AND archived = 0');
			recalled.noteCovers = recalled.noteCovers.filter(n => cover.get(n.id)?.revision === n.revision);
		}
		if (planned.some(m => !gate.mentionable.some(r => r.id === m.id && r.content === m.content))) {
			if (integrity.reason === 'fact') integrity.hint = '';
			speechPlan = null; // 在途计划本身也可能复述刚被撤回的事实。
		}
		const wmSnap = scope === 'private' ? this.workingMemory.snapshot(ownerId) : { projectionText: '', revision: 0 };
		const clarityAnnotatedMemories = (recalled.items || []).map((m) => ({
			...m,
			clarity: m?.clarity || computeMemoryClarity(m, nowTs)
		}));

		if (allowLearning && ownerId.startsWith('user:') && signalText) {
			try {
				onAccept(() => this.entrainment.observeUserMessage({ ownerId, text: ownTopic, intimacy: affinity ?? 0.35 }));
			} catch { /* ignore */ }
		}
		const toneState = computeToneState({
			affectState: affectResult.state,
			relationStage,
			scene: sceneFrame.scene,
			noPlay: noMemes,
			tension
		});
		const langProfile = detectLanguageProfile(ownTopic);
		const readabilityDirective = buildReadabilityDirective(cfg.expression?.readability || 'standard');
		const dialectHint = ownerId.startsWith('user:') ? this.dialectStore.renderDialectHint(ownerId) : '';
		const knowledgeBoundaryHint = buildKnowledgeBoundaryDirective(cfg.persona?.knowledgeBounds || {});
		const presenceDirective = buildPresenceDirective(cfg.persona?.presenceMode || 'candid');
		const entrainmentHint = ownerId.startsWith('user:') ? this.entrainment.buildEntrainmentHint(ownerId) : '';
		let checkpointHint = '';
		let checkpointRestored = false;
		const cpChannel = groupId ? `group:${groupId}` : (channel === 'qq_private' ? `private:${ownerId}` : channel);
		try {
			const cpKey = sessionId ? JSON.stringify([cpChannel, ownerId, sessionId]) : '';
			if (freeChat && allowFollowup && !selected.stop && !selected.clarify && !quoteMessageId && !selected.ids.length && (!cpKey || !this._resumedSessions.has(cpKey))) {
				let cpRes = loadSessionCheckpoint(this.db, cpChannel, { ownerId, currentSessionId: sessionId, now: nowTs });
				if (channel === 'qq_private' && !cpRes?.checkpoint) {
					cpRes = loadSessionCheckpoint(this.db, 'qq_private', { ownerId, currentSessionId: sessionId, now: nowTs });
				}
				const cp = cpRes?.checkpoint;
				const cue = cp?.unresolved_cue || cp?.last_topic || cp?.last_user_text;
				if (cpRes?.resumeHint && cp.owner_id === ownerId && !isConversationClose(cue) && !declinesDiary(cue) &&
					!staleFollowupCue(this.db, cue, cp.updated_at, { ownerId, scope, groupId })) {
					checkpointHint = cpRes.resumeHint;
					checkpointRestored = true;
				}
				if (cpKey) onAccept(() => this._resumedSessions.add(cpKey));
			}
		} catch { /* ignore */ }
		const handoffChannel = channelId || (channel === 'dsh' ? 'dsh:main' : cpChannel);
		const handoffRequest = { channelId: handoffChannel, ownerId, query: ownTopic };
		const handoff = allowFollowup && scope === 'private' && !groupId && !quoteMessageId &&
			resolveWorkHandoff(this.db, { ...handoffRequest, now: nowTs, touch: false });
		if (handoff) {
			// 这条动态与人的提问可能合并为同一条 user 消息。用角色消歧，不在这里转写成“我/你”。
			const duty = handoff.assignee === 'user' ? '对方负责（用户自己负责，不是小鱼）' : '小鱼负责（小鱼接的，不是用户）';
			checkpointHint = `[对方点名的交接] 《${handoff.workId}》${handoff.part || ''}由${duty}。进度未知，除非另有明确进展。像回短信，一句直接答分工，不复述旧答；问到进度才另答一句，未知不能说没动手。`;
			checkpointRestored = false;
		}
		const cardHint = !handoff && allowFollowup && !groupId && scope === 'private' && !hasReport &&
			!quoteMessageId && cfg.life?.enabled !== false && namedCardHint(this.db, ownerId, ownTopic, nowTs);
		const methodChannel = allowFollowup && cfg.learning?.enabled !== false && !groupId && scope === 'private' && !hasReport && !quoteMessageId &&
			!affectResult.state.crisis && !affectResult.state.distress && integrity.mode === 'neutral' &&
			(channel === 'dsh' || (channel === 'qq_private' && cfg.learning?.learnInPrivate === true)) ? handoffChannel : '';
		const methodHint = methodChannel && !handoff && verifiedMethodHint(this.db, {
			ownerId, channelId: methodChannel, text: ownTopic, now: nowTs
		});
		if (cardHint || methodHint) {
			checkpointHint = [cardHint, methodHint].filter(Boolean).join('\n');
			checkpointRestored = false;
		}
		const antiHallucinationHint = scope === 'group' && !recalled.items.length && !worldbookEntries.length &&
			!recentGroupTranscript.length && !checkpointHint && !quoteText && !selected.clarify
			? '本轮未命中相关群记忆，翻不到就说翻不到，绝不硬装懂。' : '';
		const stressRes = scope === 'private'
			? detectSustainedStress(this.db, { ownerId, affectState: affectResult.state, now: nowTs })
			: { active: false, hits: 0, score: 0, directive: '' };
		// 在取用前分流：部分生活提示一旦取出，就会记次数或开始冷却。
		const allowAside = scope === 'private' && freeChat && allowFollowup && !stressRes.active;
		const ritualHint = allowAside ? matchActiveRitual(this.db, { ownerId, now: nowTs }) : '';
		const anniversaryHint = allowAside
			? findAnniversaryCapsule(this.db, { ownerId, now: nowTs, commit: false })
			: '';
		// 开关只控制身体感的主动提及和次数，不改变生活时钟、进食或语速修饰。
		const allowBodyCue = allowAside && cfg.life?.enabled !== false && cfg.life?.bodyCycleEnabled === true;
		const bodyStateRes = scope === 'private'
			? computeBodyState({ db: this.db, now: nowTs, affectState: affectResult.state, stressActive: !allowBodyCue, seed: Math.floor(nowTs / 60_000) })
			: { state: 'steady', hint: '', modifiers: { delayScale: 1, lenScale: 1, typoRate: 0.8, emojiP: 1, patienceTurns: 0 } };
		const bMod = bodyStateRes.modifiers || {};
		const effectiveParams = {
			...affectResult.params,
			delayScale: Number(Math.max(0.75, Math.min(2.2, (affectResult.params.delayScale || 1) * (bMod.delayScale || 1))).toFixed(3)),
			lenScale: Number(Math.max(0.55, Math.min(1.45, (affectResult.params.lenScale || 1) * (bMod.lenScale || 1))).toFixed(3)),
			typoRate: Number(bMod.typoRate ?? 0.8),
			emojiP: Number(Math.max(0, Math.min(0.35, (affectResult.params.emojiP || 0) * (bMod.emojiP ?? 1))).toFixed(3)),
			patienceTurns: Math.max(1, Math.min(8, (affectResult.params.patienceTurns || 3) + (Number(bMod.patienceTurns) || 0)))
		};
		// 无 owner 的生活账本仅属于主人私聊；其他私聊不能消费这些碎片。
		const masterPrivate = scope === 'private' && ownerId === 'user:master';
		const cogCfg = cfg.cognitionLoop ?? {};
		const cogEnabled = cogCfg.enabled !== false;
		const allowCogLearn = cogEnabled && isUserTurn && allowFollowup && !declinesMemory(signalText);
		const salienceRes = cogEnabled
			? computeOccSalience(affectResult.state.appraisal, { prpThreshold: cogCfg.prpThreshold })
			: { salience: 0, prpTriggered: false, dominantAxis: 'neutral', occEmotion: 'calm' };
		const allowBoundaryCredit = cogEnabled && isUserTurn && !declinesMemory(signalText) && Boolean(boundary?.declined);
		const creditRes = (allowCogLearn || allowBoundaryCredit) && cogCfg.evcEnabled !== false
			? applyTurnOutcomeCredit(this.db, {
				onAccept: admission?.onAccept,
				ownerId,
				scope,
				groupId,
				sessionId,
				boundaryDeclined: Boolean(boundary?.declined),
				userText: ownTopic,
				affectState: affectResult.state,
				eta: cogCfg.evcCreditEta ?? 0.04,
				now: nowTs
			})
			: { credited: false, reason: 'disabled_or_optout' };
		const hasPendingThought = masterPrivate && allowAside && (() => {
			try {
				return Boolean(this.db.prepare("SELECT 1 FROM private_thoughts WHERE status = 'active' AND owner_id = 'user:master' AND scope = 'private' LIMIT 1").get());
			} catch {
				return false;
			}
		})();
		const evcDecision = cogEnabled && cogCfg.evcEnabled !== false
			? evaluateCompanionEvc(this.db, {
				ownerId,
				scope,
				groupId,
				scene: sceneFrame.scene,
				shape: sceneFrame.shape,
				affectState: affectResult.state,
				salience: salienceRes.salience,
				hasDmnThought: hasPendingThought,
				stressActive: stressRes.active,
				windDownActive,
				userText: ownTopic,
				now: nowTs
			})
			: null;
		const privateThoughtHint = (masterPrivate && allowAside && (!evcDecision || evcDecision.allowDmnMention))
			? pickGentlePrivateThought(this.db, { onAccept, ownerId, affectState: affectResult.state, scene: sceneFrame.scene, now: nowTs })
			: '';
		const synStats = cogEnabled ? getSynapticStats(this.db, { ownerId, scope, groupId, now: nowTs }) : { activeTags: 0, activeCaptures: 0, revokedCaptures: 0, peakSalience: 0 };
		const lifeDmnCharge = (() => {
			try { return Number(getKv(this.db, 'life.state', {})?.dmnCharge ?? 0); } catch { return 0; }
		})();
		// FBC-Loop 2.0：外围试接（绕过主 fpGate）→ 待核实旧印象 → 冲突灰区原话回读
		let peripheralCueHint = '';
		let reopenedInsightHint = '';
		let evidenceBackreadHint = '';
		let activeReopenedInsight = null;
		const canRunV2 = cogEnabled && isUserTurn && !affectResult.state.crisis && !declinesMemory(text) && !declinesMemory(signalText);
		const safeToBroach = canRunV2 && !reunion && allowFollowup && !boundary?.declined && !focusedNow && integrity.mode !== 'release' && !stressRes.active;
		if (safeToBroach && cogCfg.peripheralProbeEnabled !== false && scope === 'private' && !groupId) {
			try {
				const activeIns = listActiveInsights(this.db, { ownerId, scope, groupId, limit: 6, now: nowTs });
				const openLps = recalled.openLoops || [];
				const periphRes = probePeripheralCandidate(this.db, {
					onAccept: admission?.onAccept,
					ownerId,
					scope,
					groupId,
					userText: ownTopic,
					recalledIds: clarityAnnotatedMemories.map((m) => m.id),
					activeInsights: activeIns,
					openLoops: openLps,
					allowTrial: freeChat && allowAside,
					minCompat: cogCfg.peripheralMinCompat ?? 0.58,
					cooldownTurns: cogCfg.peripheralCooldownTurns ?? 6,
					tagTtlHours: cogCfg.tagTtlHours ?? 6,
					now: nowTs
				});
				if (periphRes.tried) onAccept(() => this._bumpCognitionV2Counter('peripheralTrials', 1, nowTs));
				if (periphRes.hit) onAccept(() => this._bumpCognitionV2Counter('peripheralHits', 1, nowTs));
				if (periphRes.action === 'trial_cue' && periphRes.hint) {
					peripheralCueHint = periphRes.hint;
				}
			} catch { /* ignore */ }
		}
		if (safeToBroach && cogCfg.assumptionReopenEnabled !== false) {
			try {
				const reopenRes = pickReopenedInsightHint(this.db, {
					onAccept,
					ownerId,
					scope,
					groupId,
					maxChars: 90,
					now: nowTs
				});
				if (reopenRes.hint) {
					reopenedInsightHint = reopenRes.hint;
					activeReopenedInsight = reopenRes.insight;
				}
			} catch { /* ignore */ }
		}
		const localFokBoost = cogEnabled ? readLocalFokBoost(this.db, { ownerId, scope, groupId, now: nowTs }) : 0;
		const metaConflict = canRunV2 ? detectMemoryConflict(clarityAnnotatedMemories, ownTopic) : { conflict: false, kind: '', atoms: [] };
		const turnMetaState = computeTurnMetaState({
			userText: ownTopic,
			scope,
			scene: sceneFrame.scene,
			shape: sceneFrame.shape,
			memories: clarityAnnotatedMemories,
			conflict: metaConflict,
			reopenedInsight: activeReopenedInsight,
			affectState: affectResult.state,
			integrity,
			groupEcology,
			directId: gate.directId,
			queryLike: Boolean(gate.queryLike),
			localFokBoost,
			now: nowTs
		});
		if (canRunV2 && cogCfg.rawBackreadEnabled !== false) {
			try {
				const brRes = resolveEvidenceBackread(this.db, {
					ownerId,
					scope,
					groupId,
					userText: ownTopic,
					memories: clarityAnnotatedMemories,
					reopenedInsight: activeReopenedInsight,
					dataDir: this.dataDir,
					maxChars: 160,
					fokTriggered: Boolean(cogEnabled && turnMetaState.controls.triggerSilentBackread),
					now: nowTs
				});
				if (brRes.triggered && brRes.hint) {
					evidenceBackreadHint = brRes.hint;
					onAccept(() => this._bumpCognitionV2Counter('rawBackreads', 1, nowTs));
				}
			} catch { /* ignore */ }
		}
		if (!(locked?.model && locked.provider) && cogEnabled && cfg.cognitionLoop?.metacognitiveRouting !== false) {
			const metaRoute = this.router.selectRoute({
				taskType: 'chat',
				channel,
				hasImages,
				hasTools,
				scene: sceneFrame.scene,
				complexity: groupComplex ? 'high' : (groupFastBanter ? 'fast' : 'normal'),
				windDown: windDownActive,
				evcAction: evcDecision?.chosenAction || '',
				metaState: turnMetaState
			});
			route.reasoningEffort = metaRoute.reasoningEffort;
			route.metaEffortAdjusted = metaRoute.metaEffortAdjusted;
		}
		// 合计新增注入硬预算 <= 240 字（优先级：原话核对 > 待核实旧印象 > 余光闪念）
		{
			let rem = 240;
			if (evidenceBackreadHint) {
				evidenceBackreadHint = evidenceBackreadHint.slice(0, Math.min(160, rem));
				rem -= evidenceBackreadHint.length;
			}
			if (reopenedInsightHint) {
				if (rem >= 24) {
					reopenedInsightHint = reopenedInsightHint.slice(0, Math.min(90, rem));
					rem -= reopenedInsightHint.length;
				} else {
					reopenedInsightHint = '';
				}
			}
			if (peripheralCueHint) {
				if (rem >= 16) {
					peripheralCueHint = peripheralCueHint.slice(0, Math.min(72, rem));
				} else {
					peripheralCueHint = '';
				}
			}
		}
		const liveReopenedCount = cogEnabled ? countReopenedInsights(this.db, { ownerId, scope, groupId }) : 0;
		const freshV2Counters = this._readCognitionV2Counters();
		const cognitionTelemetry = cogEnabled ? {
			hippocampus: {
				activeTags: synStats.activeTags,
				activeCaptures: synStats.activeCaptures,
				revokedCaptures: synStats.revokedCaptures
			},
			amygdala: {
				salience: salienceRes.salience,
				prpTriggered: salienceRes.prpTriggered,
				dominantAxis: salienceRes.dominantAxis,
				occEmotion: salienceRes.occEmotion
			},
			dmn: {
				charge: Number(lifeDmnCharge.toFixed(3)),
				hasThought: Boolean(privateThoughtHint),
				polishMode: (Number(cogCfg.dmnFlashPolishDailyCap) || 0) >= 1 ? 'flash_cap_1' : 'zero_llm'
			},
			pfc: evcDecision ? {
				action: evcDecision.chosenAction,
				evcScore: evcDecision.evcScore,
				components: evcDecision.components,
				lastCredit: creditRes.credited ? creditRes.reward : 0
			} : { action: 'disabled', evcScore: 0, lastCredit: 0 },
			model: {
				tier: String(route.reasoningEffort || route.tier || 'auto'),
				fallback: false
			},
			v2: {
				reopenedInsights: liveReopenedCount,
				rawBackreads: freshV2Counters.rawBackreads,
				peripheralTrials: freshV2Counters.peripheralTrials,
				peripheralHits: freshV2Counters.peripheralHits,
				dedupedMemoryCount: 0
			},
			meta: {
				fokScore: turnMetaState.fokScore,
				conflictScore: turnMetaState.conflictScore,
				epistemicRisk: turnMetaState.epistemicRisk,
				socialVigilance: turnMetaState.socialVigilance,
				highestTier: turnMetaState.highestTier,
				effortAdjusted: route.metaEffortAdjusted || 'unchanged',
				fokSkippedNoiseCount: 0,
				fokBackreadTriggered: Boolean(turnMetaState.controls.triggerSilentBackread && evidenceBackreadHint),
				lastAttribution: creditRes?.attribution || ''
			}
		} : null;

		if (admission && cognitionTelemetry) onAccept(() => {
			cognitionTelemetry.pfc.lastCredit = creditRes.credited ? creditRes.reward : 0;
			Object.assign(cognitionTelemetry.v2, this._readCognitionV2Counters());
		});

		// 旧教梗记录只有人物归属，不能证明它属于任何群。群聊只查公开词典和本群词条。
		const privateOwner = isUserTurn && scope === 'private' && !groupId &&
			(channel === 'dsh' || (channel === 'qq_private' && suppliedOwnerId)) && /^user:[^:\s]+$/u.test(ownerId);
		// 日记只能由本人明确翻阅。泛词命中的封面也会进入提示和回执，两边一起过滤。
		const askingDiary = masterPrivate && allowFollowup && !skipDiary && requestsDiary(ownTopic);
		const readingDiary = privateOwner && askingDiary && /日记|小本本/u.test(ownTopic);
		recalled.noteCovers = recalled.noteCovers.filter(n => !/^diary(?:,|$)/u.test(n.tags) ||
			(readingDiary && n.scope === 'private' && n.owner_id === ownerId));
		let memeMatch = this.memeWiki && !noMemes && !quotedOnly && (freeChat || askingMeme)
			? this.memeWiki.matchForMessage(signalText, cfg.memewiki ?? {}, privateOwner ? { mainDb: this.db, ownerId } : {})
			: { hit: false, text: '' };
		if (memeMatch.kind === 'lookup' && !memeMatch.row?.fromOverlay &&
			selectedSlang.some(s => s.scope === targetScope && s.term === memeMatch.title)) {
			// 通用百科只补缺，不覆盖当前会话已经学到的同名用法。
			memeMatch = { hit: false, text: '' };
		}
		if (askingMeme && memeMatch.kind === 'lookup' && memeMatch.row) {
			const { title, summary, origin, usage } = memeMatch.row;
			const entry = formatMemeEntryText({ title, summary: summary || origin || usage, usage: ownTopic.includes('怎么接') ? usage : '' });
			memeMatch = { ...memeMatch, text: `${entry}\n对方在问这个词。用一两句家常话说明，没把握的细节别猜。` };
		}
		if (allowLearning && memeMatch.hit && memeMatch.kind === 'teach' && memeMatch.details) {
			onAccept(() => {
				try {
					const { title, summary } = memeMatch.details;
					if (scope === 'group' && groupId && channel === 'qq_group') {
						this.slang.learn({ scope: targetScope, term: title, meaning: summary, register: 'meme', learnedBatch: GROUP_TEACH_BATCH });
					} else if (privateOwner) {
						recordUserTaughtMeme(this.db, { ...memeMatch.details, ownerId, now: nowTs });
					}
				} catch { /* ignore */ }
			});
		} else if (allowLearning && !quotedTerm && memeMatch.hit && memeMatch.kind === 'lookup' && memeMatch.row && !memeMatch.row.fromOverlay && memeMatch.title) {
			onAccept(() => {
				try {
					this.slang.learn({
						scope: targetScope,
						scopeKind: scope === 'group' ? 'group' : 'dm',
						term: memeMatch.title,
						meaning: String(memeMatch.row.summary || memeMatch.row.usage || memeMatch.title).slice(0, 120),
						exampleReply: String(memeMatch.row.usage || '').slice(0, 80),
						confidence: 0.72
					});
				} catch { /* ignore */ }
			});
		} else if (
			!memeMatch.hit && freeChat && allowFollowup && !askingMeme &&
			scope === 'private' &&
			!stressRes.active &&
			['损', '兴奋'].includes(toneState.tone) &&
			cfg.memewiki?.enabled !== false &&
			cfg.memewiki?.autoInject !== false &&
			typeof this.memeWiki?.pickForTone === 'function'
		) {
			try {
				const validPicks = recentMemePicks(this.db, nowTs);
				const lastTonePickAt = Number(validPicks[0]?.at) || 0;
				const picked = (!lastTonePickAt || nowTs - lastTonePickAt >= 30 * 60_000)
					? this.memeWiki.pickForTone({
						tone: toneState.tone,
						scene: sceneFrame.scene,
						crisis: Boolean(affectResult.state.crisis),
						distress: affectResult.state.distress === true ? 0.8 : Number(affectResult.state.distress || 0),
						relationStage,
						recentTitles: validPicks.map((p) => p.title)
					})
					: null;
				if (picked?.title) {
					const trollLine = formatTrollGuidance({ trollSwitch: cfg.memewiki?.trollSwitch !== false, trollLevel: cfg.memewiki?.trollLevel ?? 80 });
					memeMatch = {
						hit: true,
						kind: 'tone_pick',
						title: picked.title,
						query: picked.title,
						row: picked,
						text: [MEME_USAGE_RULE, trollLine, `[顺嘴可搭的梗参考]「${picked.title}」：${String(picked.usage || picked.summary || '').slice(0, 140)}`].filter(Boolean).join('\n')
					};
				}
			} catch { /* ignore */ }
		}
		const groupStyle = freeChat && scope === 'group' && groupId ? String(getKv(this.db, `learning.style.group:${groupId}`, '') || '') : '';
		const rawExprs = freeChat && scope === 'group' && groupId ? getKv(this.db, `learning.expr.group:${groupId}`, []) : [];
		const queryTokens = new Set(tokenizeForBm25(ownTopic).map((t) => t.term));
		const baseExpressions = scope === 'group' && Array.isArray(rawExprs)
			? rawExprs
				.filter((e) => e?.source !== 'v4p_deep' && e?.situation && e?.style && scoreSlop(e.style, { scene: 'casual_chat' }).score === 0)
				.map((e) => {
					const sitTokens = tokenizeForBm25(e.situation).map((t) => t.term);
					const overlap = sitTokens.filter((t) => queryTokens.has(t)).length;
					const subHit = ownTopic && e.situation.length >= 2 && ownTopic.includes(e.situation.slice(0, 3)) ? 1 : 0;
					const dice = ownTopic ? bigramDice(ownTopic, e.situation) : 0;
					const rel = overlap + subHit + (dice >= 0.25 ? 1 : 0);
					const cnt = Number(e.count) || 1;
					return { item: e, rel, cnt };
				})
				.filter((x) => x.rel > 0)
				.sort((a, b) => b.rel - a.rel || b.cnt - a.cnt)
				.slice(0, 2)
				.map((x) => x.item)
			: syncedTexture.expressions;
		const learnedExpressions = [...baseExpressions];
		const seenExprKeys = new Set(learnedExpressions.map((e) => `${e?.situation || ''}::${e?.style || ''}`));
		for (const de of deepLearn.expressions) {
			const k = `${de?.situation || ''}::${de?.style || ''}`;
			if (!k || seenExprKeys.has(k) || learnedExpressions.length >= 3) continue;
			seenExprKeys.add(k);
			learnedExpressions.push(de);
		}

		const episodeSkeleton = this.rollupStore?.renderSkeleton({ ownerId, scope, groupId }) || '';
		const identityContext = this.identityStore?.renderIdentitySummary({ maxChars: 260, includeReflected: privateOwner && masterPrivate }) || '';
		const intrusiveHit = freeChat && allowFollowup && !stressRes.active && findIntrusiveMemoryCue(this.db, {
			ownerId,
			scope,
			groupId,
			text,
			alreadyRecalledIds: clarityAnnotatedMemories.map((m) => m.id),
			now: nowTs
		});
		// 久别后的第一句先接眼前的话。不消费或结题原挂念，不影响对方点名查交接。
		const dueLoop = !reunion && freeChat && allowFollowup && pickDueOpenLoop(this.db, {
			ownerId,
			scope,
			groupId,
			now: nowTs,
			affectState: affectResult.state
		});
		// 普通记忆召回的可见范围宽于主动追问；只通过认知帧提示一次。
		recalled.openLoops = dueLoop ? [dueLoop.loop] : [];
		const sleepBrief = privateOwner && allowFollowup && cfg.sleepCompute?.enabled !== false
			? readSleepBrief(this.db, ownerId, nowTs) : '';
		let insightHint = '';
		if (!sleepBrief) try {
			insightHint = renderInsightContext(this.db, { ownerId, scope, groupId, maxChars: 120, now: nowTs });
		} catch { insightHint = ''; }
		if (masterPrivate && freeChat && allowFollowup && ownTopic) {
			try { onAccept(() => reviveHeldDrafts(this.db, ownTopic, nowTs, ownerId)); } catch { /* ignore */ }
		}
		let lifeHint = '';
		let episodeId = '';
		if (allowAside) {
			try {
				const canUseLife = masterPrivate && privateOwner && cfg.life?.enabled !== false && this.lifeEngine;
				if (canUseLife) lifeHint = this.lifeEngine.buildContextHint?.() || '';
				let inquiryHint = '';
				if (askingDiary) {
					const latestPriv = this.db.prepare('SELECT id FROM private_events WHERE created_at <= ? ORDER BY created_at DESC LIMIT 1').get(nowTs);
					const inq = handlePrivateDiaryInquiry(this.db, latestPriv?.id || '', nowTs, onAccept);
					if (inq?.replyHint) inquiryHint = `[私密日记追问回应提示] ${inq.replyHint}`;
				}
				const ep = this.affect?.listOpenEpisodes?.(ownerId, 1)?.[0];
				let episodeHint = episodeToneHint(ep, nowTs);
				if (episodeHint) {
					// 生成与发送可以重叠。沿用在途轮次占位，取消/空回执自然释放。
					let reserved = ep.broached_count;
					for (const meta of this.pendingTraceMeta.values()) {
						if (meta.allowLearning && meta.episodeId === ep.id) reserved++;
					}
					if (reserved < 2) episodeId = ep.id;
					else episodeHint = '';
				}
				const otherThread = readingDiary || inquiryHint || episodeHint || dueLoop || intrusiveHit;
				const discussingMedia = hasImages || hasTools || askingMeme || memeMatch.hit || socialFeedData.titleHit ||
					/(?:视频|片子|标题|评论区|刷到|那条|点开)/u.test(ownTopic);
				const aside = canUseLife && !otherThread && !discussingMedia && !creatorMode
					? personalAside(this.db, ownTopic, nowTs) : null;
				if (aside && !speechPlan) sceneFrame.shapeInstruction += aside.angle;
				lifeHint = [lifeHint, aside?.hint, inquiryHint, episodeHint].filter(Boolean).join('\n');
			} catch { episodeId = ''; }
		}
		const suppressGoodNewsFollowup = Boolean(requestsListening(ownTopic) || boundary?.declined || integrity.mode === 'release' || isConversationClose(ownTopic) || windDownActive);
		if (affectResult.state.userGoodNews && suppressGoodNewsFollowup) {
			affectResult.directives = this.affect.renderBehavioralConstraints(affectResult.state, {
				ownerId,
				relationStage,
				relationRole,
				attachmentStyle,
				customRelationNote,
				isGroup: scope === 'group',
				tension: affectResult.state.tension,
				suppressGoodNewsFollowup: true
			});
		}
		const cognitionFrame = buildCognitionFrame({
			speakerName,
			relationStage,
			relationRole,
			channelLabel,
			affectState: affectResult.state,
			userGoodNews: Boolean(affectResult.state.userGoodNews),
			suppressGoodNewsFollowup,
			intrusiveCue: intrusiveHit?.snippet || '',
			dueOpenLoopHint: dueLoop?.hint || ''
		});

		const multimodalHint = cfg.expression?.multimodalPragmatics !== false
			? buildMultimodalPragmaticHint({
				hasImages,
				imageKinds: mediaMeta?.imageKinds || [],
				hasForwards: Boolean(Number(mediaMeta?.forwardNodes) > 0),
				forwardNodes: Number(mediaMeta?.forwardNodes) || 0,
				hasVoiceIn: Boolean(Number(mediaMeta?.voiceSeconds) > 0),
				preferVoiceOut: Boolean(mediaMeta?.preferVoiceOut)
			})
			: '';
		const salienceHint = (cfg.expression?.salienceBiasEnabled !== false && freeChat && !probe.matched && !windDownActive)
			? buildSalienceBiasHint({ text: ownTopic, scene: sceneFrame.scene, affectState: affectResult.state })
			: '';

		// UMCL M1：普通闲聊且召回全噪声（低 FOK）时跳过记忆注入，省 Token 且防强行凑梗
		let activeMemories = clarityAnnotatedMemories;
		let fokSkippedNoiseCount = 0;
		if (cogEnabled && cfg.cognitionLoop?.fokNoiseSkip !== false && turnMetaState.controls.skipNoiseMemories && !evidenceBackreadHint && !DISPUTE_OR_QUOTE_RE.test(ownTopic)) {
			fokSkippedNoiseCount = activeMemories.length;
			activeMemories = [];
		}
		if (cognitionTelemetry?.meta) cognitionTelemetry.meta.fokSkippedNoiseCount = fokSkippedNoiseCount;

		// 同会话跨轮按记忆 ID 去重注入（保留 correction/boundary/promise 与灰区原话核对轮；仅在 finishTurn 确认送达后记账）
		const dedupeTurns = Math.max(0, Number(cfg.memory?.sessionDedupeTurns ?? 6));
		let sessionMemories = activeMemories;
		let dedupedMemoryCount = 0;
		let pendingDedupeIds = [];
		if (dedupeTurns > 0 && sessionId && isUserTurn && !evidenceBackreadHint && !DISPUTE_OR_QUOTE_RE.test(ownTopic)) {
			const nextSeq = (this.sessionTurnSeq.get(sessionId) || 0) + 1;
			const seenMap = this.sessionInjectedMemTurns.get(sessionId);
			sessionMemories = activeMemories.filter((m) => {
				if (!m?.id || m.id === gate.directId) return true;
				if (['correction', 'boundary', 'promise'].includes(m.kind)) return true;
				const lastSeq = seenMap?.get(m.id);
				if (lastSeq !== undefined && nextSeq - lastSeq <= dedupeTurns) {
					dedupedMemoryCount += 1;
					return false;
				}
				return true;
			});
			pendingDedupeIds = sessionMemories
				.filter((m) => m?.id && !['correction', 'boundary', 'promise'].includes(m.kind))
				.map((m) => m.id);
		}
		if (cognitionTelemetry?.v2) cognitionTelemetry.v2.dedupedMemoryCount = dedupedMemoryCount;

		// EP-CIG 六维记忆使用策略过滤：区分可主动提起、静默背景约束与被策略拦截的记录
		const epcig = { ...gate, mentionable: sessionMemories };
		const gentleHint = (scope === 'private' && effectiveIsMaster && isGentleModeActive(this.db, nowTs) && !naturalTuning.confirmHint)
			? '[温和陪伴模式生效中] 说话温和踏实、少打趣不嘴硬，不用刻意追问。'
			: '';
		const combinedTuningHint = [naturalTuning.confirmHint, gentleHint].filter(Boolean).join(' ');

		const { fullText: rawDynamicContext, l1Text, l2Text } = compileDynamicContextParts({
			speakerName,
			speakerAliases,
			speakerBio,
			customRelationNote,
			isMasterSpeaker,
			channelLabel,
			relationStage,
			relationRole,
			attachmentStyle,
			timeLabel,
			sceneFrame,
			affectDirectives: affectResult.directives,
			sampledRules,
			workingMemoryText: wmSnap.projectionText,
			episodeSkeleton,
			identityContext,
			cognitionFrame,
			dayStamp: episodeSkeleton ? dateKeyOf(nowTs) : '',
			noteCovers: recalled.noteCovers,
			worldbookEntries,
			slangEntries: selectedSlang,
			groupStyle,
			groupSamples,
			mentorSamples,
			deepStyleGuide: deepLearn.styleGuide,
			deepSamples: deepLearn.samples,
			socialSamples: socialFeedData.samples,
			socialTrends: socialFeedData.trends,
			learnedExpressions,
			memories: epcig.mentionable,
			silentMemoryConstraints: epcig.silentConstraints,
			recentGroupTranscript,
			groupContextHint,
			exemplars,
			quoteText,
			interjectHint: freeChat && scope === 'group' ? interjectHint : '',
			frictionHint,
			antiHallucinationHint,
			antiLoopNudge,
			tension,
			isGroup: scope === 'group',
			speechPlan,
			memeContext: memeMatch.hit ? memeMatch.text : '',
			knowledgeBoundaryHint,
			presenceDirective,
			readabilityDirective,
			dialectHint,
			toneDirective: toneState.directive,
			entrainmentHint,
			languageDirective: langProfile.directive,
			checkpointHint,
			ritualHint,
			privateThoughtHint,
			anniversaryHint,
			stressBufferHint: stressRes.directive,
			bodyStateHint: bodyStateRes.hint,
			sleepBrief,
			integrityHint: integrity.hint,
			groupAnchor,
			radarHint: radar?.hint,
			insightHint,
			reopenedInsightHint,
			evidenceBackreadHint,
			peripheralCueHint,
			lifeHint,
			reminderBoundaryHint,
			compactionAnchorHint,
			probeHint: probe.hint,
			multimodalHint,
			cadenceHint: (!windDownActive && freeChat && !focusedNow) ? cadence.hint : '',
			salienceHint,
			timingExcuseHint,
			reunionHint,
			naturalTuningHint: combinedTuningHint,
			voiceHint: (() => {
				const v = cfg.media?.voice;
				if (!v?.enabled || v.speak === 'never') return '';
				if (channel !== 'qq_private' && channel !== 'qq_group') return '';
				const cap = Math.max(10, Math.min(240, Math.floor(Number(v.maxChars) || 80)));
				const mirrorTip = v.speak === 'mirror' ? '对方发语音时优先用语音回一条，' : '';
				return `[语音能力] ${mirrorTip}想发真实语音时，可直接单独输出一行 "[语音] 口语短句"（不超过${cap}字、不带括号动作）或调用 fish_speak_voice。`;
			})()
		});
		const prefixHash = createHash('sha256').update(l1Text, 'utf8').digest('hex').slice(0, 16);
		// 正常送达后用空线索结束上一段，不能只跳过保存而遗留更早的待续话头。
		const keepCue = !methodHint && !cardHint && !handoff && allowFollowup && !skipDiary && integrity.mode !== 'release' && !isConversationClose(ownTopic);
		const trace = {
			sessionId,
			channel,
			exchange,
			methodChannel,
			contactKey: privateContact ? contactKey : '',
			reunion,
			handoff: handoff ? { ...handoffRequest, expectedEventId: handoff.sourceEventId, expectedAt: handoff.createdAt } : null,
			isUserTurn,
			allowLearning: allowFollowup,
			radar,
			rhythmKey: rhythm,
			episodeId,
			boundary: allowLearning ? boundary : null,
			followupScope: { ownerId, scope, groupId },
			dueLoop: dueLoop?.loop ? { id: dueLoop.loop.id, topic: dueLoop.loop.topic, dueAt: dueLoop.loop.due_at } : null,
			checkpointChannel: cpChannel,
			isRelease: integrity.mode === 'release',
			anniversaryTriggered: Boolean(anniversaryHint),
			ownerId,
			scene: sceneFrame.scene,
			shape: sceneFrame.shape,
			ruleIds: sampledRules.map(r => r.id),
			strategy: speechPlan?.strategy || '',
			tone: toneState.tone,
			topic: keepCue ? String(clarityAnnotatedMemories[0]?.keywords || ownTopic || '').replace(/\s+/g, ' ').trim().slice(0, 48) : '',
			lastUserText: keepCue ? ownTopic.replace(/\s+/g, ' ').trim().slice(0, 80) : '',
			scope: targetScope,
			recalledIds: epcig.mentionable.filter(m => m.policy.allowInLearning).map(m => m.id),
			dedupeSessionId: (dedupeTurns > 0 && sessionId && isUserTurn && !evidenceBackreadHint && !DISPUTE_OR_QUOTE_RE.test(ownTopic)) ? sessionId : '',
			dedupeTurns,
			dedupeMemoryIds: pendingDedupeIds,
			slangUsage,
			suggestedMeme: memeMatch.kind === 'tone_pick' ? memeMatch.title : '',
			model: route.model,
			pathMode,
			recalledCount: recalled.items.length,
			fpGated: Boolean(recalled.fpGated),
			prefixHash,
			moodPct: Number(affectResult.state.moodPct ?? 60),
			cognitionDecision: (allowCogLearn && evcDecision) ? {
				...evcDecision,
				features: {
					...(evcDecision.features || {}),
					_recalledIds: epcig.mentionable.map((m) => m.id),
					_scene: sceneFrame.scene,
					_highestTier: turnMetaState.highestTier
				}
			} : null,
			cognitionScope: { ownerId, scope, groupId },
			silentConstraints: epcig.silentConstraints,
			highestTier: turnMetaState.highestTier,
			isDirectQuery: Boolean(gate.directId || gate.queryLike),
			recalledMeta: epcig.mentionable.map((m) => ({ id: m.id, kind: m.kind, epistemicTier: m.epistemicTier })),
			createdAt: nowTs
		};
		onAccept(() => {
			if (this.pendingTraceMeta.size > 200) this.pendingTraceMeta.delete(this.pendingTraceMeta.keys().next().value);
			this.pendingTraceMeta.set(turnId, trace);
		});
		const personaContext = creatorMode
			? `${rawDynamicContext}\n\n[人格模式 · 专属小鱼共创已激活]\n${PERSONA_CREATOR_SYSTEM_PROMPT}${cfg.persona?.creatorPrompt ? `\n主人补充创作偏好：${String(cfg.persona.creatorPrompt).slice(0, 300)}` : ''}`
			: rawDynamicContext;
		const evcAdjustedContext = (evcDecision?.directive && !affectResult.state.crisis)
			? `${personaContext}\n${evcDecision.directive}`
			: personaContext;
		const metaAdjustedContext = (turnMetaState.controls.softUncertaintyCue && !evidenceBackreadHint && !affectResult.state.crisis)
			? `${evcAdjustedContext}\n[记忆分寸] ${turnMetaState.controls.softUncertaintyCue}`
			: evcAdjustedContext;
		const dynamicContext = boundary?.declined
			? `${metaAdjustedContext}\n[话题边界] 对方已明确不想继续这个话题。不追问、不猜结果、不另设跟进；接住当下的话或顺势换题。`
			: metaAdjustedContext;

		const receipt = isUserTurn ? {} : { turnId, skipped: true, reads: [] };
		if (isUserTurn) onAccept(() => {
			const saved = this.receipts.upsert({
				turnId,
				sessionId,
				ownerId,
				viewRevision: `wm:${wmSnap.revision}`,
				reads: [
					...candidates.map(m => ({ tier:'atoms', id:m.id, kind:m.kind,
						preview: gate.mentionable.some(r => r.id === m.id) ? m.content.slice(0, 48) : '', score:m.score })),
					...recalled.noteCovers.map((n) => ({ tier: 'notes', id: n.id, kind: 'cover', preview: n.title }))
				],
				injected: epcig.mentionable.map((m) => ({ id: m.id, kind: m.kind, epistemicTier: m.epistemicTier, preview: m.content.slice(0, 48) })),
				suppressed: epcig.suppressed,
				droppedLowScoreCount: recalled.droppedLowScoreCount ?? 0
			});
			Object.assign(receipt, saved);
		});

		const xray = {
			at: this.now(),
			groupId: scope === 'group' ? groupId : '',
			sessionId,
			turnId,
			ownerId,
			channel,
			route,
			pathMode,
			sceneFrame,
			affectDirectives: affectResult.directives,
			sampledRuleIds: sampledRules.map((r) => r.id),
			recalledIds: recalled.items.map((m) => m.id),
			recalledPreview: recalled.items.map((m) => ({ id: m.id, kind: m.kind, score: m.score, vecMissing: m.vecMissing, content: m.content })),
			droppedLowScoreCount: recalled.droppedLowScoreCount ?? 0,
			workingMemoryRevision: wmSnap.revision,
			worldbookHitIds: worldbookEntries.map((w) => w.id),
			slangCount: selectedSlang.length,
			groupSamplesCount: groupSamples.length,
			mentorSamplesCount: mentorSamples.length,
			deepSamplesCount: deepLearn.samples.length,
			socialSamplesCount: socialFeedData.samples.length,
			socialTrendsCount: socialFeedData.trends.length,
			hasDeepStyleGuide: Boolean(deepLearn.styleGuide),
			syncedGroupStyleCount: syncedTexture.samples.length + syncedTexture.expressions.length,
			relation: { relationStage, affinity, trust, tension, stageChanged: false },
			memeHit: memeMatch.hit ? { kind: memeMatch.kind, title: memeMatch.title, query: memeMatch.query } : null,
			scope,
			vecStatus: recalled.vecStatus,
			cognition: cognitionTelemetry,
			metaState: turnMetaState,
			receipt,
			dynamicContext
		};
		onAccept(() => {
			this.lastXray = xray;
			this.xrays.set(turnId, xray);
			if (this.xrays.size > 48) this.xrays.delete(this.xrays.keys().next().value);
		});

		return {
			turnId,
			groupContext: scope === 'group' && groupId ? {
				groupId, thread: selected.thread, parents: selected.parents || [], revision: groupRevision(this.db, cpChannel),
				lines: recentGroupTranscript.map(({ id, msgId, speaker, text }) => ({ id, msgId, speaker, text }))
			} : null,
			route,
			pathMode,
			sceneFrame,
			speechPlan,
			prefixHash,
			cognitionFrame,
			cognition: cognitionTelemetry,
			metaState: turnMetaState,
			integrity,
			groupAnchor,
			groupEcology,
			groupContextHint,
			toneState,
			langProfile,
			localScene: classification?.scene || '',
			l1Text,
			l2Text,
			windDownActive,
			checkpointRestored,
			stressActive: stressRes.active,
			fpGated: Boolean(recalled.fpGated),
			gate: recalled.gate || 'pass',
			rerankStatus: recalled.rerankStatus || 'skipped',
			affect: affectResult,
			affectParams: effectiveParams,
			bodyState: bodyStateRes,
			relation: { relationStage, affinity, trust, tension, stageChanged: false },
			probe,
			cadence,
			multimodalHint,
			salienceHint,
			recalled,
			receipt,
			dynamicContext
		};
	}

	/** Stage 7 可选出站认识论硬门禁钩子：优先委托 Track B 的 evaluateOutboundEpistemicGate，缺失时平滑回退 checkSilentPolicyLeak。 */
	evaluateOutboundReply({ turnId = '', replyText = '' } = {}) {
		const meta = turnId ? this.pendingTraceMeta.get(turnId) : null;
		const silentConstraints = meta?.silentConstraints || [];
		const recalledMemories = meta?.recalledMeta || [];
		const highestTier = meta?.highestTier || 'E1_verbatim_user';
		const scope = meta?.followupScope?.scope || 'private';
		const isDirectQuery = Boolean(meta?.isDirectQuery);
		if (typeof policyGateNs.evaluateOutboundEpistemicGate === 'function') {
			return policyGateNs.evaluateOutboundEpistemicGate(replyText, {
				silentConstraints,
				recalledMemories,
				highestTier,
				scope,
				isDirectQuery
			});
		}
		const silentLeak = (!isDirectQuery && silentConstraints.length > 0)
			? checkSilentPolicyLeak(replyText, silentConstraints)
			: { leaked: false, matchedIds: [], matchedTokens: [] };
		return {
			ok: !silentLeak.leaked,
			action: silentLeak.leaked ? 'block' : 'allow',
			silentLeak,
			overclaim: { detected: false, matchedPhrases: [], highestTier },
			sanitizedText: replyText,
			reason: silentLeak.leaked ? 'silent_policy_leak' : 'ok'
		};
	}

	/** 轮次结束后标记真实使用过的记忆（Reinforce-Only-When-Used），并落盘可观测 turn_traces。 */
	finishTurn({ turnId = '', recalledIds = [], replyText = '', slopResult = null, cancelled = false }) {
		replyText = dialogueOnly([{ role: 'assistant', content: replyText }])[0]?.content || '';
		const ts = this.now();
		const meta = turnId ? this.pendingTraceMeta.get(turnId) : null;
		// 仅认领一次在途轮次。迟到、重复或已淘汰的回执不能靠传入 ID 重新激活旧来源。
		if (turnId && !meta) return [];
		const outboundGate = (!cancelled && replyText.trim())
			? this.evaluateOutboundReply({ turnId, replyText })
			: null;
		if (turnId) this.pendingTraceMeta.delete(turnId);
		const canReinforce = !cancelled && replyText.trim() && meta?.isUserTurn && meta.allowLearning && outboundGate?.action !== 'block';
		const used = canReinforce && Array.isArray(recalledIds)
			? markMemoriesUsed(this.db, meta.recalledIds.filter(id => recalledIds.includes(id)), replyText, ts, { userText: meta.exchange?.text || '' }) : [];
		if (turnId && !cancelled && replyText.trim()) {
			try { this.receipts.setReplyExcerpt(turnId, replyText); } catch { /* ignore */ }
		}
		const silentLeakCheck = outboundGate?.silentLeak
			?? ((!cancelled && replyText.trim() && meta?.silentConstraints?.length)
				? checkSilentPolicyLeak(replyText, meta.silentConstraints)
				: { leaked: false, matchedIds: [], matchedTokens: [] });
		if (silentLeakCheck.leaked) {
			this.log('warn', `[fish-core][ep-cig] 静默记忆策略核验提醒: turn=${turnId} count=${silentLeakCheck.matchedIds.length}`);
		} else if (outboundGate?.action === 'downgrade') {
			this.log('info', `[fish-core][umcl-m3] 弱证据断言审计: turn=${turnId} tier=${outboundGate.overclaim?.highestTier || ''}`);
		}
		if (turnId && used.length > 0) {
			this.receipts.appendWrite(turnId, { tier: 'atoms', action: 'reinforce', ids: used });
			try {
				for (const memId of used) {
					reinforceCueWeight(this.db, { memoryId: memId, delta: 0.1, cap: 2.0 });
				}
			} catch { /* ignore */ }
		}
		if (turnId && meta && !cancelled) {
			if (replyText.trim() && meta.exchange && (meta.allowLearning || meta.boundary)) {
				const input = meta.exchange;
				if (this.db.prepare('SELECT 1 FROM person WHERE canonical_id = ? AND created_at <= ?').get(input.ownerId.slice(5), input.now)) {
					evolvePersonRelation(this.db, input);
					if (meta.methodChannel && meta.allowLearning) awaitMethodReceipt(this.db, {
						ownerId: input.ownerId, channelId: meta.methodChannel, text: input.text, askedAt: input.now, reply: replyText.trim(), now: ts
					});
					if (meta.handoff) resolveWorkHandoff(this.db, { ...meta.handoff, now: ts, reply: replyText });
					if (meta.contactKey && input.now >= Number(getKv(this.db, meta.contactKey, 0))) {
						if (meta.reunion) {
							recordReunionMilestone(this.db, input.ownerId, meta.reunion, ts);
							if (meta.reunion.hibernationEnded) setKv(this.db, 'system.hibernation_ended', false, ts);
						}
						setKv(this.db, meta.contactKey, ts, ts);
						if (meta.allowLearning) acknowledgeTraitNoticed(this.db, { ownerId: input.ownerId, userText: input.text, now: ts });
					}
				}
			}
			if (meta.dedupeSessionId && Number(meta.dedupeTurns) > 0 && replyText.trim()) {
				const dSid = meta.dedupeSessionId;
				const seq = (this.sessionTurnSeq.get(dSid) || 0) + 1;
				this.sessionTurnSeq.set(dSid, seq);
				let seenMap = this.sessionInjectedMemTurns.get(dSid);
				if (!seenMap) {
					seenMap = new Map();
					if (this.sessionInjectedMemTurns.size >= 200) {
						const oldestKey = this.sessionInjectedMemTurns.keys().next().value;
						this.sessionInjectedMemTurns.delete(oldestKey);
						this.sessionTurnSeq.delete(oldestKey);
					}
					this.sessionInjectedMemTurns.set(dSid, seenMap);
				}
				for (const [mid, lastSeq] of seenMap.entries()) {
					if (seq - lastSeq > meta.dedupeTurns) seenMap.delete(mid);
				}
				for (const mid of Array.isArray(meta.dedupeMemoryIds) ? meta.dedupeMemoryIds : []) {
					seenMap.set(mid, seq);
				}
			}
			const spoken = meta.allowLearning ? (meta.slangUsage || []).filter(s => replyText.includes(s.term)) : [];
			if (meta.allowLearning && replyText.trim()) {
				if (this.getConfig()?.antislopRadar?.enabled !== false && meta.rhythmKey &&
					meta.rhythmKey === rhythmKey(this.db, meta.channel, meta.ownerId, meta.followupScope.groupId, meta.followupScope.scope)) {
					this.radar.record(meta.rhythmKey, replyText, meta.ownerId);
				}
				if (meta.episodeId) this.affect.broachEpisode(meta.episodeId, ts);
				try { rememberRhythm(this.db, this.replyHistory, meta, spoken, ts, { replyChars: [...replyText.trim()].length }); }
				catch { this.log('warn', '[fish-core] 未能保存本轮表达节奏'); }
			}
			if (meta.dueLoop && mentionsLoop(meta.dueLoop.topic, replyText)) {
				markLoopBroached(this.db, meta.dueLoop.id, ts, meta.dueLoop.dueAt);
			}
			try {
				if (meta.allowLearning && meta.suggestedMeme && replyText.includes(meta.suggestedMeme)) {
					const title = meta.suggestedMeme;
					const others = recentMemePicks(this.db, ts).filter(p => p.title !== title);
					setKv(this.db, 'memewiki.recent_picks', [{ title, at: ts }, ...others].slice(0, 24), ts);
				}
				for (const s of spoken) {
					if (s.scope && !s.direct) {
						this.slang.recordHit?.({ scope: s.scope, term: s.term, positive: !slopResult?.rewritten });
					}
				}
			} catch { /* ignore */ }
			try {
				if (meta.isUserTurn !== false && replyText.trim()) {
					const ev = slopResult || scoreSlop(replyText, { scene: meta.scene || 'casual_chat', radar: meta.radar });
					const hits = Array.isArray(ev?.hits) ? ev.hits.map((h) => h.code) : [];
					this.db.prepare(`
						INSERT OR REPLACE INTO turn_traces (
							turn_id, session_id, channel, owner_id, scene, shape, strategy, model,
							path_mode, recalled_count, fp_gated, slop_score, slop_hits_json,
							rewritten, reply_chars, prefix_hash, mood_pct, created_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					`).run(
						String(turnId),
						String(meta.sessionId || ''),
						String(meta.channel || 'dsh'),
						String(meta.ownerId || 'user:master'),
						String(meta.scene || 'casual_chat'),
						String(meta.shape || ''),
						String(meta.strategy || ''),
						String(meta.model || ''),
						String(meta.pathMode || 'fast_single_pass'),
						Number(meta.recalledCount) || 0,
						meta.fpGated ? 1 : 0,
						Number(ev?.slopScore ?? ev?.score ?? 0) || 0,
						JSON.stringify(hits),
						ev?.rewritten ? 1 : 0,
						[...String(replyText ?? '')].length,
						String(meta.prefixHash || ''),
						Number(meta.moodPct) || 60,
						ts
					);
				}
				if (meta.anniversaryTriggered && meta.allowLearning && meta.isUserTurn !== false && replyText.trim()) {
					commitAnniversaryQuota(this.db, ts);
				}
				if (meta.allowLearning && meta.isUserTurn !== false && replyText.trim() && meta.cognitionDecision && this.getConfig()?.cognitionLoop?.enabled !== false) {
					const cs = meta.cognitionScope || meta.followupScope || { ownerId: meta.ownerId || 'user:master', scope: 'private', groupId: '' };
					const cid = String(cs.ownerId || '').replace(/^user:/, '');
					const pRow = cid ? this.db.prepare('SELECT created_at FROM person WHERE canonical_id = ?').get(cid) : null;
					const ownerFresh = !pRow || Number(pRow.created_at || 0) <= Number(meta.createdAt || ts);
					if (ownerFresh) {
						recordTurnDecision(this.db, {
							turnId,
							sessionId: meta.sessionId || '',
							ownerId: cs.ownerId,
							scope: cs.scope,
							groupId: cs.groupId,
							decision: meta.cognitionDecision,
							now: ts
						});
					}
				}
				const cpChan = meta.checkpointChannel || meta.channel || 'dsh';
				if (meta.allowLearning && replyText.trim() &&
					!staleFollowupCue(this.db, meta.lastUserText, meta.createdAt, meta.followupScope)) {
					saveSessionCheckpoint(this.db, {
						channelId: cpChan,
						createdAt: meta.createdAt || ts,
						sessionId: meta.sessionId || '',
						ownerId: meta.ownerId || 'user:master',
						lastTopic: meta.topic || '',
						unresolvedCue: meta.lastUserText || '',
						lastTone: meta.tone || '',
						lastUserText: meta.lastUserText || '',
						now: ts
					});
				} else if (meta.isRelease && meta.isUserTurn !== false && replyText.trim()) {
					saveSessionCheckpoint(this.db, {
						channelId: cpChan,
						createdAt: meta.createdAt || ts,
						sessionId: meta.sessionId || '',
						ownerId: meta.ownerId || 'user:master',
						lastTopic: '',
						unresolvedCue: '',
						lastTone: '',
						lastUserText: '',
						now: ts
					});
				}
			} catch { /* ignore trace errors */ }
		} else if (turnId && meta && cancelled && meta.isRelease && meta.isUserTurn !== false && replyText.trim()) {
			try {
				const cpChan = meta.checkpointChannel || meta.channel || 'dsh';
				saveSessionCheckpoint(this.db, {
					channelId: cpChan, ownerId: meta.ownerId || 'user:master', sessionId: meta.sessionId || '',
					createdAt: meta.createdAt || ts, now: ts
				});
			} catch { /* ignore trace errors */ }
		}
		return used;
	}

	/** §18.8 只读反事实调试回放（绝不写库、不推进情绪或记忆使用计数）。 */
	async simulateCounterfactual({
		ownerId = 'user:master',
		speakerName = '主人',
		scope = 'private',
		groupId = '',
		channel = 'dsh',
		text = '',
		moodPct = null,
		tension = null,
		sceneOverride = '',
		readabilityOverride = '',
		firstPersonStatic = null,
		skipMemoryIds = []
	} = {}) {
		const cfg = this.getConfig?.() ?? {};
		const nowTs = this.now();
		const prevAffect = this.affect.loadState(ownerId, { relationStage: 'close' });
		const simTension = tension !== null && tension !== undefined ? Number(tension) : Number(prevAffect.tension ?? 0);
		const simMood = moodPct !== null && moodPct !== undefined ? Number(moodPct) : Number(prevAffect.moodPct ?? 60);
		const simValence = moodPct !== null && moodPct !== undefined
			? Number(((simMood - 50) / 52).toFixed(3))
			: Number(prevAffect.valence ?? 0.28);
		const simAffectState = {
			...prevAffect,
			valence: simValence,
			moodPct: simMood,
			tension: simTension,
			distress: simMood <= 25 ? true : Boolean(prevAffect.distress)
		};

		const recalled = text
			? await hybridRecall(this.db, {
				ownerId,
				scope,
				groupId,
				query: text,
				embedder: this.embedder,
				reranker: this.reranker,
				topK: 6,
				qualityPolicy: cfg.memory?.recallPolicy ?? 'balanced',
				currentValence: simValence,
				now: nowTs
			})
			: { items: [], noteCovers: [], openLoops: [], fpGated: false };
		const skipSet = new Set((Array.isArray(skipMemoryIds) ? skipMemoryIds : []).map(String));
		const filteredMemories = filterMemoriesForTurn(this.db, recalled.items, { scope, now: this.now() })
			.mentionable.filter((m) => !skipSet.has(String(m.id)));

		const sceneFrame = buildSceneFrame({
			channel,
			text,
			sceneOverride,
			affectState: simAffectState,
			recalledCount: filteredMemories.length,
			recentShapes: readRhythm(this.db, this.replyHistory, replyScope(channel, ownerId, groupId),
				rhythmKey(this.db, channel, ownerId, groupId, scope), nowTs)?.shapes
		});

		const relationStage = 'close';
		const toneState = computeToneState({
			affectState: simAffectState,
			relationStage,
			scene: sceneFrame.scene,
			noPlay: declinesPlayfulReply(text),
			tension: simTension
		});
		const affectDirectives = this.affect.renderBehavioralConstraints(simAffectState, {
			relationStage,
			isGroup: scope === 'group',
			tension: simTension
		});
		const personaCfg = {
			...(cfg.persona || {}),
			...(firstPersonStatic !== null ? { firstPersonStatic: Boolean(firstPersonStatic) } : {})
		};
		const staticPersona = buildStaticPersona(personaCfg);
		const dueLoop = text && !isFocusedReply(sceneFrame) && !declinesMemory(text) && !followupBoundary(text) && pickDueOpenLoop(this.db, {
			ownerId, scope, groupId, now: nowTs, affectState: simAffectState
		});
		const parts = compileDynamicContextParts({
			speakerName,
			channelLabel: '反事实沙盘推演',
			relationStage,
			sceneFrame,
			affectDirectives,
			sampledRules: sampleContextualRules(sceneFrame, { maxRules: 4 }),
			memories: filteredMemories,
			openLoops: dueLoop ? [dueLoop.loop] : [],
			toneDirective: toneState.directive,
			readabilityDirective: buildReadabilityDirective(readabilityOverride || cfg.expression?.readability || 'standard'),
			tension: simTension,
			isGroup: scope === 'group'
		});
		return {
			sceneFrame,
			toneState,
			affectState: simAffectState,
			affectDirectives,
			recalledIds: filteredMemories.map((m) => m.id),
			staticPersonaChars: staticPersona.length,
			prefixHash: createHash('sha256').update(parts.l1Text, 'utf8').digest('hex').slice(0, 16),
			l1Chars: parts.l1Text.length,
			l2Chars: parts.l2Text.length,
			dynamicContext: parts.fullText
		};
	}
}

/** 单次后台调用消化器（ChatDigester）：每轮后单次 Flash 抽取事实、偏好、纠错与未完结事项。 */
export class ChatDigester {
	constructor({ db, router, usage, worker, getConfig = () => ({}), completeFn = null, log = () => {}, now = () => Date.now() }) {
		this.getConfig = getConfig;
		this.db = db;
		this.router = router;
		this.usage = usage;
		this.worker = worker;
		this.completeFn = completeFn;
		this.log = log;
		this.now = now;
	}

	async digestTurn({ ownerId = 'user:master', scope = 'private', groupId = '', userText = '', replyText = '', sourceEventId = '', assistantEventId = '' }) {
		const userClean = String(userText ?? '').trim();
		if (declinesMemory(userClean)) return { skipped: 'memory_opt_out' };
		if (scope === 'private' && exitHandoffFrom(userClean)) return { skipped: 'exit_handoff' };
		// 老抽取器也接受非事件的短证据编号。真实事件一经绑定，返回时必须仍是同一人、同一处、同一句。
		const find = this.db.prepare('SELECT * FROM event_ledger WHERE id = ?');
		const sources = [[sourceEventId, 'user'], [assistantEventId, 'assistant']]
			.filter(([id]) => id).map(([id, role]) => ({ id, role, before: find.get(id) }));
		const canLearn = () => sources.every(({ id, role, before }) => {
			const row = find.get(id);
			if (!row) return !before && !/^[\da-f-]{36}$/iu.test(id);
			const now = this.now();
			return row.owner_id === ownerId && row.role === role && row.content === before?.content &&
				row.channel_id === before.channel_id && row.session_id === before.session_id &&
				(scope === 'group' ? row.channel_id === 'group:' + groupId : !row.channel_id.startsWith('group:')) &&
				isLiveEvent(this.db, row, now) && mayProjectEvent(this.db, id, { now, group: scope === 'group' });
		});
		if (!canLearn()) return { skipped: 'source_restricted' };
		const boundary = followupBoundary(userClean);
		if (boundary?.declined) return { skipped: 'followup_declined' };
		if (userClean.length < 4) return { skipped: 'too_short' };
		const route = this.router.selectRoute({ taskType: 'digest' });

		const job = { ownerId, scope, groupId, blocked: [] };
		let extracted = null;
		if (typeof this.completeFn === 'function') {
			const prompt = [
				`对方说：${userClean}`,
				`我回复：${dialogueOnly([{ role: 'assistant', content: replyText }])[0]?.content.slice(0, 300) || ''}`
			].join('\n');
			const release = trackDigest(this.db, job);
			try {
				const res = await this.completeFn({ route, systemPrompt: CHAT_DIGEST_STATIC_HEADER, prompt, taskType: 'digest', maxTokens: 1500 });
				if (res && res.ok === false) {
					this.log('warn', `[fish-core] ChatDigester LLM 返回失败: ${res.error || 'unknown'}`);
				} else {
					if (res?.usage && !res?.usageRecorded) {
						this.usage?.record({ model: route.model, taskType: 'digest', usage: res.usage });
					}
					extracted = parseJsonLoose(res?.text ?? res);
				}
			} catch (err) {
				this.log('warn', `[fish-core] ChatDigester 失败: ${err?.message ?? err}`);
			} finally {
				release();
			}
		}

		if (job.forgotten) return { skipped: 'person_forgotten' };
		if (!canLearn()) return { skipped: 'source_restricted' };
		// 若未挂载 LLM 或 JSON 解析失败，启用高置信度纠错正则兜底
		if (!extracted) {
			if (CORRECTION_CUE_RE.test(userClean)) {
				extracted = {
					corrections: [{ topic: userClean.slice(0, 16), content: userClean, keywords: '' }],
					facts: [],
					openLoops: []
				};
			} else {
				return { ok: true, stored: 0 };
			}
		}

		let storedCount = 0;
		const ts = this.now();
		const blocked = text => job.blocked.some(topic => mentionsLoop(topic, text));
		const heuristicLoop = detectUserOpenLoop(userClean, ts);
		const useHeuristic = heuristicLoop.matched && !blocked(heuristicLoop.topic);
		// 回顾不等于有新计划。只拦截同题跟进，不影响本轮的事实、其他日程及以后明确的新计划。
		const recallingPast = /(?:上次|上回|之前|那次|那回|当时|聊聊|说说)/u.test(userClean) && !heuristicLoop.matched;
		const skipPlan = text => (boundary && (!boundary.topic || mentionsLoop(boundary.topic, text))) ||
			(recallingPast && staleFollowupCue(this.db, text, 0, job));
		const plans = (Array.isArray(extracted.openLoops) ? extracted.openLoops : []).filter(loop =>
			loop?.topic && !skipPlan(loop.topic) && !blocked(`${loop.topic} ${loop.detail ?? ''}`));
		// 规则提供时间，模型提供简短题目；同一条计划不再从事实重定向和规则各建一次。
		const timedPlan = useHeuristic && plans.find(loop => mentionsLoop(loop.topic, heuristicLoop.topic));
		const wmPromoteCandidates = [];
		const evidence = item => ({ confidence: item.confidence, explicit: item.explicit === true,
			tentative: item.tentative === true, reported: item.reported === true });
		for (const corr of Array.isArray(extracted.corrections) ? extracted.corrections : []) {
			if (!corr?.content || blocked(corr.content)) continue;
			const warn = reason => this.log('warn', `[fish-core] ChatDigester ${reason}`);
			const res = recordExtractedCorrection(this.db, {
				...evidence(corr),
				ownerId,
				scope,
				groupId,
				newContent: corr.content,
				keywords: corr.keywords ?? '',
				supersedeTopic: corr.topic ?? '',
				sourceEventId,
				now: ts
			}, warn);
			if (res.error) warn(res.error);
			if (res.ok) {
				storedCount += 1;
				this.worker?.enqueueRealtime(res.id);
				if (scope === 'private') wmPromoteCandidates.push(res.id);
			}
		}

		for (const fact of Array.isArray(extracted.facts) ? extracted.facts : []) {
			if (!fact?.content || blocked(fact.content)) continue;
			const kind = fact.kind === 'persona' ? 'preference' :
				['fact', 'preference', 'promise', 'boundary', 'event', 'episode'].includes(fact.kind) ? fact.kind : 'fact';
			if (isTentativePlan(fact.content, kind) && (skipPlan(fact.content) ||
				(useHeuristic && mentionsLoop(heuristicLoop.topic, fact.content)) ||
				plans.some(loop => mentionsLoop(loop.topic, fact.content)))) continue;
			const rawImp = Number(fact.importance);
			const imp = Number.isFinite(rawImp) && rawImp > 0
				? Math.max(0.15, Math.min(0.96, rawImp))
				: defaultImportanceFor({ kind, scope, ownerId });
			const isAssistantFact = fact.speakerRole === 'assistant' || fact.author === 'assistant' || fact.from === 'assistant';
			const write = kind === 'preference' ? reviseBelief : addMemory;
			const res = write(this.db, {
				...(kind === 'preference' ? evidence(fact) : {}),
				ownerId,
				scope,
				groupId,
				kind,
				content: fact.content,
				keywords: fact.keywords ?? '',
				speakerRole: isAssistantFact ? 'assistant' : 'user',
				personaNote: fact.personaNote ?? '',
				importance: imp,
				sourceEventId: isAssistantFact ? (assistantEventId || '') : sourceEventId,
				now: ts
			});
			if (res.stored) {
				storedCount += 1;
				this.worker?.enqueueRealtime(res.id);
				if (scope === 'private' && (imp >= 0.72 || kind === 'boundary')) {
					wmPromoteCandidates.push(res.id);
				}
				if (!isAssistantFact && res.id) {
					try {
						// 消化可能在模型返回前等待很久：普通记忆入库与此刻的认知授权分开判断。
						const cog = this.getConfig()?.cognitionLoop ?? {};
						if (cog.enabled === false) continue;
						const appraisal = getKv(this.db, `affect.person.${ownerId}`, {})?.appraisal || {};
						const { salience, prpTriggered } = computeOccSalience(appraisal, cog);
						const options = { ownerId, scope, groupId, appraisal, ttlHours: cog.tagTtlHours, now: ts };
						if (prpTriggered) {
							runReverseCapture(this.db, { ...options, triggerAtomId: res.id,
								prpThreshold: cog.prpThreshold, maxCaptureBoost: cog.maxCaptureBoost });
						} else {
							recordSynapticTag(this.db, { ...options, atomId: res.id, salience });
						}
					} catch { /* ignore synaptic tag failure */ }
				}
			}
		}

		if (scope === 'private' && wmPromoteCandidates.length > 0) {
			try {
				const wm = new WorkingMemoryStore(this.db, { now: this.now });
				wm.promote(ownerId, wmPromoteCandidates);
			} catch { /* 工作记忆满或版本冲突时不影响主消化 */ }
		}

		for (const loop of plans) {
			if (loop === timedPlan) continue;
			addOpenLoop(this.db, { ownerId, scope, groupId, topic: loop.topic, detail: loop.detail ?? '', now: ts });
		}
		if (useHeuristic) {
			addOpenLoop(this.db, {
				ownerId,
				scope,
				groupId,
				topic: timedPlan?.topic || heuristicLoop.topic,
				detail: timedPlan?.detail || heuristicLoop.detail,
				dueAt: heuristicLoop.dueAt,
				timingWindow: heuristicLoop.timingWindow,
				pickupStrategy: heuristicLoop.pickupStrategy,
				now: ts
			});
		}

		return { ok: true, stored: storedCount };
	}
}

/** 夜间 / 闲时记忆整合与风格范例蒸馏（Sleep-Time Compute）。 */
export class SleepTimeConsolidator {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	consolidate({ ownerId = 'user:master', maxExemplars = 24, includeGroups = true } = {}) {
		const ts = this.now();
		// 1) 过期未完结事项清理（超过 14 天且无 dueAt）
		const staleCutoff = ts - 14 * 86_400_000;
		const expiredRes = this.db.prepare(`
			UPDATE open_loops SET status = 'expired', updated_at = ?
			WHERE owner_id = ? AND status = 'open' AND due_at = 0 AND updated_at < ?
		`).run(ts, ownerId, staleCutoff);

		// 2) 净化被鱼八股/AI腔污染的风格样例，并裁剪超额低分样例
		let prunedSlopExemplars = 0;
		for (const row of this.db.prepare('SELECT id, scene_tag, reply_text FROM style_exemplars').all()) {
			if (scoreSlop(row.reply_text, { scene: row.scene_tag || 'casual_chat', userLength: 16 }).score >= 2.0) {
				this.db.prepare('DELETE FROM style_exemplars WHERE id = ?').run(row.id);
				prunedSlopExemplars += 1;
			}
		}
		const excess = pruneExemplarsFairly(this.db, maxExemplars);

		// 3) DSH-Soul 2.3 渐进遗忘衰减：超过 30 天未访问且重要性 < 0.85 的普通事实/片段按 0.92 温柔衰减（保留 >= 0.15，绝不物理硬删，不改写 updated_at 以免扭曲召回时效）
		const decayCadenceKey = `memory.last_decay_at:${ownerId}`;
		const lastOwnerDecayAt = Number(getKv(this.db, decayCadenceKey, 0)) || 0;
		let decayRes = { changes: 0 };
		if (!lastOwnerDecayAt || ts - lastOwnerDecayAt >= 24 * 3600_000) {
			const decayCutoff = ts - 30 * 86_400_000;
			decayRes = this.db.prepare(`
				UPDATE memory_atoms
				SET confidence = MAX(0.15, ROUND(confidence * 0.92, 4))
				WHERE owner_id = ?
					AND status = 'active'
					AND kind IN ('fact', 'episode')
					AND importance < 0.85
					AND access_count < 3
					AND NOT EXISTS (SELECT 1 FROM memory_favorites WHERE memory_id = memory_atoms.id)
					AND NOT EXISTS (SELECT 1 FROM working_memory w WHERE w.pinned = 1 AND w.id = 'atom:' || memory_atoms.id)
					AND COALESCE(NULLIF(last_used_at, 0), updated_at) < ?
					AND confidence > 0.15
			`).run(ownerId, decayCutoff);
			setKv(this.db, decayCadenceKey, ts, ts);
		}

		// 4) 群聊短期流水事件渐进衰减：超过 14 天未命中的 group/event 按 0.92 温柔衰减（保留 >= 0.15，不改写 updated_at）
		let groupDecayedCount = 0;
		if (includeGroups) {
			const groupDecayKey = 'memory.last_decay_at:group';
			const lastGroupDecayAt = Number(getKv(this.db, groupDecayKey, 0)) || 0;
			if (!lastGroupDecayAt || ts - lastGroupDecayAt >= 24 * 3600_000) {
				const groupDecayCutoff = ts - 14 * 86_400_000;
				const gRes = this.db.prepare(`
					UPDATE memory_atoms
					SET confidence = MAX(0.15, ROUND(confidence * 0.92, 4))
					WHERE scope = 'group'
						AND kind = 'event'
						AND status = 'active'
						AND importance < 0.85
						AND access_count < 3
						AND NOT EXISTS (SELECT 1 FROM memory_favorites WHERE memory_id = memory_atoms.id)
						AND COALESCE(NULLIF(last_used_at, 0), updated_at) < ?
						AND confidence > 0.15
				`).run(groupDecayCutoff);
				groupDecayedCount = gRes.changes;
				setKv(this.db, groupDecayKey, ts, ts);
			}
		}

		// 5) 核心私聊稳定偏好/边界/纠错自动晋升工作记忆（上限留出呼吸空间，绝不覆写已存在项）
		let promotedWorkingMemory = 0;
		try {
			const wm = new WorkingMemoryStore(this.db, { now: this.now });
			const snap = wm.snapshot(ownerId);
			const userEntries = snap.userEntries || [];
			if (userEntries.length < 6) {
				const coreRows = this.db.prepare(`
					SELECT id FROM memory_atoms
					WHERE owner_id = ? AND scope = 'private' AND status = 'active'
					  AND speaker_role <> 'assistant'
					  AND valid_from <= ? AND (valid_to = 0 OR valid_to > ?)
					  AND kind IN ('preference', 'boundary', 'correction')
					  AND (importance >= 0.72 OR access_count >= 2)
					ORDER BY importance DESC, access_count DESC, updated_at DESC
					LIMIT 6
				`).all(ownerId, ts, ts);
				promotedWorkingMemory = wm.promote(ownerId, coreRows.map(r => r.id), Math.min(2, 6 - userEntries.length));
			}
		} catch { /* ignore */ }

		try {
			new PersonaIdentityStore(this.db, { now: this.now }).reflectFromMemories({ ownerId });
		} catch { /* ignore */ }
		let edgeDecay = { decayed: 0, pruned: 0 };
		let cueDecayed = 0;
		let distilledInsights = 0;
		try {
			edgeDecay = decayMemoryEdges(this.db, { now: ts, ageDays: 30, factor: 0.92, pruneBelow: 0.15 });
			cueDecayed = decayCueWeights(this.db, { now: ts, ageDays: 30, factor: 0.9 });
			const ins = distillInsights(this.db, { ownerId, scope: 'private', now: ts });
			distilledInsights = ins.length;
			const openLoopCnt = Number(this.db.prepare("SELECT COUNT(*) AS n FROM open_loops WHERE owner_id = ? AND status = 'open'").get(ownerId)?.n ?? 0);
			if (openLoopCnt > 0) {
				recordNocturnalThought(this.db, { kind: 'sleep_review', content: `睡前顺了顺心头挂念着的 ${openLoopCnt} 件小事`, now: ts });
			}
		} catch { /* ignore */ }

		const activeMemories = listScopedMemories(this.db, { ownerId, scope: 'private', limit: 200 }).length;
		return {
			expiredOpenLoops: expiredRes.changes,
			prunedExemplars: excess + prunedSlopExemplars,
			prunedSlopExemplars,
			decayedCount: decayRes.changes,
			groupDecayedCount,
			promotedWorkingMemory,
			edgesDecayed: edgeDecay.decayed,
			edgesPruned: edgeDecay.pruned,
			cueDecayed,
			distilledInsights,
			activeMemories
		};
	}

	savePraisedExemplar(sample) {
		return insertExemplar(this.db, sample, this.now());
	}
}
