/**
 * pipeline.js —— 快/慢双通路对话编排、单次 Flash 后置记忆提取（ChatDigester）与夜间风格/记忆整理（SleepTimeConsolidator）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { addMemory, addOpenLoop, applyCorrection, bigramDice, defaultImportanceFor, listScopedMemories, markMemoriesUsed, normalizeText } from '../memory/store.js';
import { WorkingMemoryStore } from '../memory/runtime.js';
import { TurnReceiptStore } from '../memory/receipts.js';
import { EpisodeRollupStore } from '../memory/rollups.js';
import { detectUserOpenLoop, markLoopBroached, confirmLoopResponse, pickDueOpenLoop } from '../memory/open-loops.js';
import { decayMemoryEdges, decayCueWeights, reinforceCueWeight } from '../memory/graph.js';
import { detectInsightRefutation, distillInsights, renderInsightContext } from '../memory/insights.js';
import { reviveHeldDrafts } from '../life/draftbox.js';
import { handlePrivateDiaryInquiry } from '../life/private.js';
import { consumePendingWakeExcuse } from '../respond/timing.js';
import { PersonaIdentityStore } from '../persona/identity.js';
import {
	buildKnowledgeBoundaryDirective,
	buildPresenceDirective,
	computeBodyState,
	detectSustainedStress,
	findAnniversaryCapsule,
	matchActiveRitual,
	pickGentlePrivateThought,
	recordNocturnalThought
} from '../persona/inner-life.js';
import { EntrainmentEngine, PersonDialectStore } from '../expression/entrainment.js';
import { buildReadabilityDirective, computeToneState, detectLanguageProfile } from '../expression/pragmatics.js';
import { loadSessionCheckpoint, saveSessionCheckpoint } from '../memory/chunker.js';
import { formatTrollGuidance, MEME_USAGE_RULE, recordUserTaughtMeme } from '../memory/memewiki.js';
import { buildCognitionFrame, findIntrusiveMemoryCue } from '../cognition/frame.js';
import { buildSceneFrame, buildStaticPersona, compileDynamicContext, compileDynamicContextParts, sampleContextualRules } from '../scene/compiler.js';
import { dateKeyOf } from '../models/router.js';
import { WorldbookStore } from '../memory/worldbook.js';
import { SlangStore } from './life-loop.js';
import { hybridRecall } from '../retrieval/recall.js';
import { tokenizeForBm25 } from '../retrieval/segment.js';
import { buildFrictionHint } from '../expression/friction.js';
import { extractSlopArchetypes, scoreSlop } from '../expression/slop-gate.js';
import { scoreFishStyle, scoreHumanlikeness } from '../channels/fish-shield.js';
import { getKv, setKv } from '../memory/db.js';
import { computeMemoryClarity } from '../memory/tiers.js';
import { parseLlmJson } from '../models/llm-caller.js';
import { evolvePersonRelation, upsertPersonEdge } from '../affect/engine.js';
import { MENTOR_SAMPLES_KV_KEY } from './mentor-sparring.js';
import { DEEP_EXPR_KV_KEY, DEEP_SAMPLES_KV_KEY, DEEP_STYLE_KV_KEY } from './deep-learner.js';
import { SOCIAL_SAMPLES_KV_KEY, SOCIAL_TRENDS_KV_KEY } from './social-feed.js';

const CORRECTION_CUE_RE = /(不是|记错了|其实我|更正一下|早就换成|早就不|改掉)/;
const COMPLEX_EMOTION_RE = /(难过|委屈|吵架|分手|崩溃|焦头烂额|不知所措|怎么跟.*说)/;
const SELF_CLICHE_KV_KEY = 'expression.self_cliches';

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
	if (affectState.crisis || COMPLEX_EMOTION_RE.test(String(text))) {
		return 'slow_two_stage';
	}
	if (strategy === 'flash_only' && String(text).length > 80) {
		return 'slow_two_stage';
	}
	return 'fast_single_pass';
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

export const REPLY_STRATEGIES = Object.freeze([
	'接梗顺话',
	'补具体信息',
	'共鸣自曝',
	'反问追问',
	'单纯附和',
	'转移话题',
	'反对抬杠',
	'收短轻回'
]);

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
			lastStrategy ? `上一轮已用策略（本轮避免连续重复）：${lastStrategy}` : '',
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
			let strategy = REPLY_STRATEGIES.includes(String(parsed.strategy || '').trim())
				? String(parsed.strategy).trim()
				: '接梗顺话';
			if (lastStrategy && strategy === lastStrategy) {
				strategy = lastStrategy === '共鸣自曝' ? '补具体信息' : '共鸣自曝';
			}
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
	constructor({ db, affect, router, usage, embedder, worker, memeWiki = null, reranker = null, identityStore = null, stage1Planner = null, rollupStore = null, entrainment = null, dialectStore = null, lifeEngine = null, getConfig, log = () => {}, now = () => Date.now() }) {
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
		this.getConfig = getConfig;
		this.log = log;
		this.now = now;
		this.recentShapes = [];
		this.recentRuleIds = new Map(); // channel -> Array<string>
		this.recentStrategies = new Map(); // channel -> string
		this.sessionStartTimes = new Map(); // sessionId -> timestamp
		this._resumedSessions = new Set(); // sessionIds that already received checkpoint resume hint
		this.pendingTraceMeta = new Map(); // turnId -> trace metadata
		this.lastXray = null;
		this.pendingLoopNudge = new Map(); // channel -> one-shot nudge string
		this.recentOwnReplies = new Map(); // channel -> Array<string>
		this.selfCliches = this._loadSelfCliches();
		this.workingMemory = new WorkingMemoryStore(db, {
			maxBytes: getConfig?.()?.memory?.workingMemoryMaxBytes ?? 1800,
			now
		});
		this.receipts = new TurnReceiptStore(db, { now });
		this.worldbook = new WorldbookStore(db, { now });
		this.slang = new SlangStore(db, { now });
	}

	/**
	 * 跨频道共享纯语感（v41f 群学习 -> v4p 私聊同步）：
	 * 只读取去人名化的群内真实人类说话片段、干净自然表达模板与高频群黑话；
	 * 严格绝不读取任意群聊记忆原子（memory_atoms）、世界书或群内具体人物隐私！
	 */
	_loadSyncedGroupTexture(text = '') {
		const outSamples = [];
		const samplePool = [];
		try {
			const sampleRows = this.db.prepare("SELECT value FROM kv WHERE key LIKE 'learning.samples.group:%' ORDER BY updated_at DESC LIMIT 8").all();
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
			const uniqueTexts = [];
			const seenT = new Set();
			for (const sp of samplePool) {
				if (seenT.has(sp.text)) continue;
				seenT.add(sp.text);
				uniqueTexts.push(sp.text);
			}
			if (uniqueTexts.length > 0) {
				const cursor = (this._privSampleCursor = (this._privSampleCursor ?? -1) + 1);
				outSamples.push(...pickDiverseLengthSamples(uniqueTexts, 3, cursor));
			}
		} catch { /* ignore */ }

		const queryTokens = new Set(tokenizeForBm25(text).map((t) => t.term));
		const exprCandidates = [];
		try {
			const exprRows = this.db.prepare("SELECT value FROM kv WHERE key LIKE 'learning.expr.group:%' ORDER BY updated_at DESC LIMIT 8").all();
			for (const r of exprRows) {
				let arr = null;
				try { arr = JSON.parse(String(r.value || '[]')); } catch { arr = null; }
				if (!Array.isArray(arr)) continue;
				for (const e of arr) {
					if (!e?.situation || !e?.style) continue;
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
				ORDER BY use_count DESC, updated_at DESC
				LIMIT 10
			`).all();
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

	_loadMentorSamples(limit = 2) {
		try {
			const raw = getKv(this.db, MENTOR_SAMPLES_KV_KEY, []);
			const valid = Array.isArray(raw)
				? raw.map((x) => (typeof x === 'string' ? x : String(x?.text || ''))).filter(Boolean)
				: [];
			if (valid.length === 0) return [];
			const cursor = (this._mentorSampleCursor = (this._mentorSampleCursor ?? -1) + 1);
			return pickDiverseLengthSamples(valid, limit, cursor);
		} catch {
			return [];
		}
	}

	_loadDeepLearning(text = '', { sampleLimit = 2 } = {}) {
		try {
			const styleGuide = String(getKv(this.db, DEEP_STYLE_KV_KEY, '') || '').trim();
			const rawSamples = getKv(this.db, DEEP_SAMPLES_KV_KEY, []);
			const validSamples = Array.isArray(rawSamples)
				? rawSamples.map((x) => (typeof x === 'string' ? x : String(x?.text || ''))).filter(Boolean)
				: [];
			let samples = [];
			if (validSamples.length > 0 && sampleLimit > 0) {
				const cursor = (this._deepSampleCursor = (this._deepSampleCursor ?? -1) + 1);
				samples = pickDiverseLengthSamples(validSamples, sampleLimit, cursor);
			}
			const queryTokens = new Set(tokenizeForBm25(text).map((t) => t.term));
			const rawExprs = getKv(this.db, DEEP_EXPR_KV_KEY, []);
			const expressions = Array.isArray(rawExprs)
				? rawExprs
					.filter((e) => e?.situation && e?.style && scoreSlop(e.style, { scene: 'casual_chat' }).score === 0)
					.map((e) => {
						const sitTokens = tokenizeForBm25(e.situation).map((t) => t.term);
						const overlap = sitTokens.filter((t) => queryTokens.has(t)).length;
						const dice = text ? bigramDice(text, e.situation) : 0;
						const rel = overlap + (dice >= 0.25 ? 1 : 0);
						const cnt = Number(e.count) || 1;
						return { item: e, score: rel * 10 + cnt };
					})
					.sort((a, b) => b.score - a.score)
					.slice(0, 1)
					.map((x) => x.item)
				: [];
			return { styleGuide, samples, expressions };
		} catch {
			return { styleGuide: '', samples: [], expressions: [] };
		}
	}

	_loadSocialFeed(text = '', { sampleLimit = 2, matchTrends = true } = {}) {
		try {
			const rawSamples = getKv(this.db, SOCIAL_SAMPLES_KV_KEY, []);
			const validSamples = Array.isArray(rawSamples)
				? rawSamples.map((x) => (typeof x === 'string' ? x : String(x?.text || ''))).filter(Boolean)
				: [];
			let samples = [];
			if (validSamples.length > 0 && sampleLimit > 0) {
				const cursor = (this._socialSampleCursor = (this._socialSampleCursor ?? -1) + 1);
				samples = pickDiverseLengthSamples(validSamples, sampleLimit, cursor);
			}
			let trends = [];
			if (matchTrends && text) {
				const nowTs = this.now();
				const rawTrends = getKv(this.db, SOCIAL_TRENDS_KV_KEY, []);
				const qTokens = new Set(tokenizeForBm25(text).map((t) => t.term));
				if (Array.isArray(rawTrends) && rawTrends.length > 0) {
					trends = rawTrends
						.filter((tr) => tr?.title && (!tr.at || nowTs - Number(tr.at) <= 48 * 3600_000))
						.map((tr) => {
							const tTokens = tokenizeForBm25(`${tr.title} ${tr.tidbit || ''}`).map((t) => t.term);
							const overlap = tTokens.filter((tok) => tok.length >= 2 && qTokens.has(tok)).length;
							const dice = bigramDice(text, tr.title);
							const direct = tr.title.length >= 2 && text.includes(tr.title.slice(0, 4)) ? 1 : 0;
							return { item: tr, score: overlap * 4 + direct * 5 + (dice >= 0.22 ? 2 : 0) };
						})
						.filter((x) => x.score > 0)
						.sort((a, b) => b.score - a.score)
						.slice(0, 2)
						.map((x) => x.item);
				}
			}
			return { samples, trends };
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

	_loadRecentGroupTranscript(groupId, { currentText = '', limit = 10, windowMs = 30 * 60_000 } = {}) {
		if (!groupId) return [];
		try {
			const ts = this.now();
			const since = ts - windowMs;
			const channelId = `group:${groupId}`;
			const rows = this.db.prepare(`
				SELECT e.role, e.owner_id, e.content, e.created_at, p.display_name
				FROM event_ledger e
				LEFT JOIN person p ON e.owner_id LIKE 'user:%' AND p.canonical_id = substr(e.owner_id, 6)
				WHERE e.channel_id = ? AND e.created_at >= ?
				ORDER BY e.created_at DESC, e.id DESC
				LIMIT ?
			`).all(channelId, since, Math.max(4, limit + 2));
			if (!Array.isArray(rows) || rows.length === 0) return [];
			const ordered = rows.reverse().map((r) => ({
				speaker: r.role === 'assistant' ? '我' : String(r.display_name || '群友'),
				text: String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 140),
				isSelf: r.role === 'assistant',
				at: Number(r.created_at) || 0
			})).filter((item) => item.text.length > 0);
			const normCur = normalizeText(currentText);
			if (normCur && ordered.length > 0) {
				const last = ordered[ordered.length - 1];
				if (!last.isSelf && normalizeText(last.text) === normCur) {
					ordered.pop();
				}
			}
			return ordered.slice(-limit);
		} catch {
			return [];
		}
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
		if (token) {
			this._recordSelfCliche(`loop:${token}`, token, { ttlMs: 3 * 86_400_000 });
		}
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
		scene = 'casual_chat',
		consolidator = null,
		isPraised = false
	} = {}) {
		const key = String(channel || 'dsh');
		const clean = String(replyText ?? '').trim();
		if ([...clean].length < 4) return { tracked: false };

		const hist = this.recentOwnReplies.get(key) ?? [];
		const stem = normalizeText(clean).slice(0, 3);
		const sameStemCount = stem.length === 3
			? hist.slice(-6).filter((prev) => normalizeText(prev).slice(0, 3) === stem).length
			: 0;
		const nearEcho = hist.slice(-6).some((prev) => bigramDice(prev, clean) >= 0.62);

		if (sameStemCount >= 2 || nearEcho) {
			this._recordSelfCliche(`repeat_stem:${stem || clean.slice(0, 6)}`, clean.slice(0, 14));
			if (!this.pendingLoopNudge.has(key)) {
				this.pendingLoopNudge.set(
					key,
					`最近几轮起手词（「${clean.slice(0, 6)}…」）或句式有些重复，这一轮换个全然不同的自然切入方式。`
				);
			}
		}

		hist.push(clean);
		if (hist.length > 12) hist.shift();
		this.recentOwnReplies.set(key, hist);

		// 正向样例自进化收割：干净高拟人且长度恰当时写入 style_exemplars
		let exemplarSaved = false;
		if (consolidator && typeof consolidator.savePraisedExemplar === 'function') {
			const charLen = [...clean].length;
			const slop = scoreSlop(clean, { scene, userLength: 16 });
			const fs = scoreFishStyle(clean);
			const hl = scoreHumanlikeness(clean);
			const eligible = isPraised
				? (slop.score === 0 && fs.score === 0)
				: (charLen >= 8 && charLen <= 150 && slop.score === 0 && fs.score === 0 && hl.score >= 76);
			if (eligible) {
				try {
					const existingEx = this.db.prepare('SELECT reply_text FROM style_exemplars ORDER BY created_at DESC LIMIT 30').all();
					const dup = existingEx.some((ex) => bigramDice(ex.reply_text, clean) >= 0.65);
					if (!dup) {
						consolidator.savePraisedExemplar({
							sceneTag: scene,
							userCue: userText,
							replyText: clean,
							score: isPraised ? 1.5 : 1.0,
							source: isPraised ? 'praise' : 'distill'
						});
						exemplarSaved = true;
					}
				} catch { /* ignore */ }
			}
		}
		return { tracked: true, sameStemCount, nearEcho, exemplarSaved };
	}

	/** 构造单轮动态提示词及观测 X-Ray，不触碰静态前缀段。 */
	async prepareTurn({
		turnId = randomUUID(),
		sessionId = '',
		ownerId = 'user:master',
		speakerName = '主人',
		scope = 'private',
		groupId = '',
		channel = 'dsh',
		channelLabel = 'DSH对话',
		text = '',
		speakerText = '',
		quoteText = '',
		hasImages = false,
		hasTools = false,
		stage1Planner = null
	}) {
		const cfg = this.getConfig?.() ?? {};
		const signalText = String(speakerText || text || '');
		const nowTurn = this.now();
		this.lifeEngine?.noteUserInteraction?.(nowTurn);
		try {
			if (ownerId.startsWith('user:') && signalText) {
				confirmLoopResponse(this.db, ownerId, signalText, nowTurn);
				detectInsightRefutation(this.db, { ownerId, scope, userText: signalText, now: nowTurn });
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
		const evolved = ownerId.startsWith('user:')
			? evolvePersonRelation(this.db, { ownerId, channel, scope, text: signalText, now: nowTurn })
			: null;
		let relationStage = evolved?.relationStage ?? '';
		let relationRole = evolved?.relationRole ?? 'unspecified';
		let attachmentStyle = evolved?.attachmentStyle ?? 'secure';
		let customRelationNote = evolved?.customRelationNote ?? '';
		let affinity = evolved?.affinity ?? null;
		let trust = evolved?.trust ?? 0.5;
		let tension = evolved?.tension ?? 0;
		if (!relationStage) {
			const canonicalId = ownerId.replace(/^user:/, '');
			const person = this.db.prepare('SELECT is_master, relation_stage, intimacy_score, trust_score FROM person WHERE canonical_id = ?').get(canonicalId);
			const ledger = this.db.prepare('SELECT stage, affinity, trust, tension, behavior_params_json FROM relation_ledger WHERE owner_id = ?').get(ownerId);
			relationStage = ledger?.stage || person?.relation_stage || (person?.is_master === 1 ? 'close' : 'acquaintance');
			affinity = Number.isFinite(Number(ledger?.affinity)) ? Number(ledger.affinity) : (person?.intimacy_score ?? 0.35);
			trust = Number.isFinite(Number(ledger?.trust)) ? Number(ledger.trust) : (person?.trust_score ?? 0.5);
			tension = Number.isFinite(Number(ledger?.tension)) ? Number(ledger.tension) : 0;
			try {
				const parsed = JSON.parse(String(ledger?.behavior_params_json || '{}'));
				if (parsed && typeof parsed === 'object') {
					relationRole = parsed.relationRole || (person?.is_master === 1 ? 'master' : 'unspecified');
					attachmentStyle = parsed.attachmentStyle || 'secure';
					customRelationNote = String(parsed.customRelationNote || '');
				}
			} catch { /* ignore */ }
		}

		const affectResult = this.affect.step({
			text: signalText,
			relationStage,
			relationRole,
			attachmentStyle,
			customRelationNote,
			ownerId,
			affinity,
			tension,
			isGroup: scope === 'group'
		});
		const wmSnap = scope === 'private' ? this.workingMemory.snapshot(ownerId) : { projectionText: '', revision: 0 };
		const targetScope = scope === 'group' && groupId ? `group:${groupId}` : `private:${ownerId}`;
		const worldbookEntries = cfg.worldbook?.enabled !== false
			? this.worldbook.match({
				scope: targetScope,
				messages: [text],
				budgetChars: cfg.worldbook?.budgetChars ?? 900,
				maxEntries: cfg.worldbook?.maxEntries ?? 5
			})
			: [];
		const rawSlang = this.slang.listScoped({ scope: targetScope, limit: 16 });
		const slangEntries = rawSlang
			.map((s) => {
				const hit = text && s?.term && text.includes(s.term) ? 1 : 0;
				return { item: s, score: hit * 10 + (Number(s?.use_count) || 1) };
			})
			.filter((x) => x.score >= 2 || (text && x.item?.term && text.includes(x.item.term)))
			.sort((a, b) => b.score - a.score)
			.slice(0, 4)
			.map((x) => x.item);
		const syncedTexture = (scope === 'private' && cfg.learning?.syncGroupStyleToPrivate !== false)
			? this._loadSyncedGroupTexture(signalText)
			: { samples: [], expressions: [], slang: [] };
		const selectedSlangBase = slangEntries.length > 0 ? slangEntries : rawSlang.slice(0, 3);
		const seenSlangTerms = new Set(selectedSlangBase.map((s) => String(s?.term || '')));
		const selectedSlang = [...selectedSlangBase];
		for (const gs of syncedTexture.slang) {
			if (!gs?.term || seenSlangTerms.has(gs.term)) continue;
			seenSlangTerms.add(gs.term);
			selectedSlang.push(gs);
			if (selectedSlang.length >= 4) break;
		}
		if (signalText) {
			try {
				let hitCount = 0;
				for (const s of selectedSlang) {
					if (hitCount >= 3) break;
					if (s?.term && signalText.includes(s.term)) {
						this.slang.recordHit?.({ scope: targetScope, term: s.term, positive: true });
						hitCount += 1;
					}
				}
			} catch { /* ignore */ }
		}
		const timeLabel = PERIOD_LABELS[affectResult.state.period] || '';
		const nowPreTs = this.now();
		let hideFromBeforeTs = 0;
		if (sessionId) {
			if (!this.sessionStartTimes.has(sessionId)) {
				this.sessionStartTimes.set(sessionId, nowPreTs);
			}
			const startedAt = this.sessionStartTimes.get(sessionId);
			if (nowPreTs - startedAt >= 1000) hideFromBeforeTs = startedAt;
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

		const sceneFrame = buildSceneFrame({
			channel: channel === 'qq_private' ? 'qq_private' : channel,
			text,
			affectState: affectResult.state,
			affectParams: affectResult.params,
			recalledCount: recalled.items.length,
			hasCorrection: CORRECTION_CUE_RE.test(text),
			recentShapes: this.recentShapes
		});
		this.recentShapes.push(sceneFrame.shape);
		if (this.recentShapes.length > 6) this.recentShapes.shift();

		let groupSamples = [];
		if (scope === 'group' && groupId) {
			const rawGroupSamples = getKv(this.db, `learning.samples.group:${groupId}`, []);
			const validSamples = Array.isArray(rawGroupSamples)
				? rawGroupSamples.map((s) => (typeof s === 'string' ? s : String(s?.text || ''))).filter(Boolean)
				: [];
			if (validSamples.length > 0) {
				const cursor = (this._sampleCursor = (this._sampleCursor ?? -1) + 1);
				groupSamples = pickDiverseLengthSamples(validSamples, 4, cursor);
			}
		} else if (syncedTexture.samples.length > 0) {
			groupSamples = syncedTexture.samples;
		}
		const mentorSamples = cfg.mentor?.injectIntoChat !== false ? this._loadMentorSamples(2) : [];
		const deepLearn = cfg.learning?.deepLearning?.injectIntoChat !== false
			? this._loadDeepLearning(signalText, { sampleLimit: 2 })
			: { styleGuide: '', samples: [], expressions: [] };
		const socialFeedData = cfg.learning?.socialFeed?.injectIntoChat !== false
			? this._loadSocialFeed(signalText, { sampleLimit: 2, matchTrends: cfg.learning?.socialFeed?.injectTrendsOnMatch !== false })
			: { samples: [], trends: [] };

		const prevRuleIds = this.recentRuleIds.get(channel) ?? [];
		const sampledRules = sampleContextualRules(sceneFrame, {
			maxRules: scope === 'group' ? 2 : 5,
			recentRuleIds: prevRuleIds
		});
		this.recentRuleIds.set(channel, [...prevRuleIds, ...sampledRules.map((r) => r.id)].slice(-10));
		const exLimit = scope === 'group' ? (groupSamples.length >= 2 ? 0 : 1) : 2;
		const exemplars = exLimit > 0
			? this.db.prepare(`
				SELECT scene_tag, user_cue, reply_text FROM style_exemplars
				WHERE scene_tag IN (?, 'casual_chat') AND source != 'distill'
				ORDER BY score DESC, created_at DESC LIMIT ?
			`).all(sceneFrame.scene, exLimit)
			: [];

		const frictionHint = cfg.expression?.frictionEnabled !== false
			? buildFrictionHint({ relationStage, crisis: affectResult.state.crisis, distress: affectResult.state.distress, emotion: affectResult.state.emotion })
			: '';

		const groupComplex = (
			[...signalText].length >= 70 ||
			/(?:为什么|怎么回事|怎么办|分析|比较|区别|推荐|帮我|到底|纠结|吵架|难受|崩溃|怎么看|啥意思)/.test(signalText) ||
			affectResult.state.distress >= 0.45 ||
			affectResult.state.tension >= 0.35
		);
		const route = this.router.selectRoute({
			taskType: 'chat',
			channel,
			hasImages,
			hasTools,
			scene: sceneFrame.scene,
			complexity: groupComplex ? 'high' : 'normal'
		});
		const pathMode = chooseDialoguePath({ text, affectState: affectResult.state, strategy: route.strategy });

		let speechPlan = null;
		const activePlanner = stage1Planner ?? this.stage1Planner;
		const lastStrategy = this.recentStrategies.get(channel) || '';
		if (pathMode === 'slow_two_stage' && typeof activePlanner === 'function') {
			const planRoute = this.router.selectRoute({ taskType: 'stage1_plan', channel });
			try {
				const rawPlan = await activePlanner({ text, channel, sceneFrame, memories: recalled.items, lastStrategy, route: planRoute });
				const isDirectPlanObj = rawPlan && typeof rawPlan === 'object' && !Array.isArray(rawPlan) && typeof rawPlan.text !== 'string' && ('strategy' in rawPlan || 'stance' in rawPlan || 'intent' in rawPlan);
				const parsedPlan = isDirectPlanObj ? rawPlan : parseJsonLoose(rawPlan?.text ?? rawPlan);
				speechPlan = parsedPlan && typeof parsedPlan === 'object' ? parsedPlan : null;
				if (speechPlan?.strategy) {
					this.recentStrategies.set(channel, String(speechPlan.strategy));
				}
				if (rawPlan?.usage) this.usage?.record({ model: planRoute.model, taskType: 'stage1_plan', usage: rawPlan.usage });
			} catch (err) {
				this.log('warn', `[fish-core] Stage1 规划失败，直接回退单步表达: ${err?.message ?? err}`);
			}
		}

		const antiHallucinationHint = (scope === 'group' && recalled.items.length === 0 && worldbookEntries.length === 0)
			? '本轮未命中相关群记忆或黑话，遇到不懂的梗直接自然追问或接当下，翻不到就说翻不到，绝不硬装懂。'
			: '';
		const loopKey = groupId ? `group:${groupId}` : channel;
		let antiLoopNudge = this.pendingLoopNudge.get(loopKey) ?? this.pendingLoopNudge.get(channel) ?? '';
		this.pendingLoopNudge.delete(loopKey);
		this.pendingLoopNudge.delete(channel);
		const nowTs = this.now();
		this.selfCliches = this.selfCliches.filter((c) => !Number(c.expiresAt) || Number(c.expiresAt) > nowTs);
		if (!antiLoopNudge && this.selfCliches.length > 0) {
			const recurring = this.selfCliches.filter((c) => (Number(c.count) || 1) >= 2).slice(0, 3);
			if (recurring.length > 0) {
				antiLoopNudge = `这一轮换个新鲜口吻与切入点（避开近来用顺嘴的「${recurring.map((c) => c.sample).join('、')}」），直接回应具体事情本身。`;
			}
		}

		const recentGroupTranscript = (scope === 'group' && groupId)
			? this._loadRecentGroupTranscript(groupId, { currentText: text, limit: 10 })
			: [];
		const clarityAnnotatedMemories = (recalled.items || []).map((m) => ({
			...m,
			clarity: m?.clarity || computeMemoryClarity(m, nowTs)
		}));

		if (ownerId.startsWith('user:') && signalText) {
			try {
				this.entrainment.observeUserMessage({ ownerId, text: signalText, intimacy: affinity ?? 0.35 });
			} catch { /* ignore */ }
		}
		const toneState = computeToneState({
			affectState: affectResult.state,
			relationStage,
			scene: sceneFrame.scene,
			tension
		});
		const langProfile = detectLanguageProfile(signalText);
		const readabilityDirective = buildReadabilityDirective(cfg.expression?.readability || 'standard');
		const dialectHint = ownerId.startsWith('user:') ? this.dialectStore.renderDialectHint(ownerId) : '';
		const knowledgeBoundaryHint = buildKnowledgeBoundaryDirective(cfg.persona?.knowledgeBounds || {});
		const presenceDirective = buildPresenceDirective(cfg.persona?.presenceMode || 'candid');
		const entrainmentHint = ownerId.startsWith('user:') ? this.entrainment.buildEntrainmentHint(ownerId) : '';
		let checkpointHint = '';
		let checkpointRestored = false;
		try {
			const cpChannel = groupId ? `group:${groupId}` : channel;
			const cpKey = sessionId ? `${cpChannel}:${sessionId}` : '';
			if (!cpKey || !this._resumedSessions.has(cpKey)) {
				const cpRes = loadSessionCheckpoint(this.db, cpChannel, { currentSessionId: sessionId, now: nowTs });
				if (cpRes?.resumeHint) {
					checkpointHint = cpRes.resumeHint;
					checkpointRestored = true;
				}
				if (cpKey) this._resumedSessions.add(cpKey);
			}
		} catch { /* ignore */ }
		const ritualHint = scope === 'private' ? matchActiveRitual(this.db, { ownerId, now: nowTs }) : '';
		const stressRes = scope === 'private'
			? detectSustainedStress(this.db, { ownerId, affectState: affectResult.state, now: nowTs })
			: { active: false, hits: 0, score: 0, directive: '' };
		const anniversaryHint = (scope === 'private' && !stressRes.active && !affectResult.state.crisis)
			? findAnniversaryCapsule(this.db, { ownerId, now: nowTs })
			: '';
		const bodyStateRes = scope === 'private'
			? computeBodyState({ db: this.db, now: nowTs, affectState: affectResult.state, stressActive: stressRes.active, seed: Math.floor(nowTs / 60_000) })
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
		const privateThoughtHint = (scope === 'private' && !stressRes.active)
			? pickGentlePrivateThought(this.db, { affectState: affectResult.state, scene: sceneFrame.scene, now: nowTs })
			: '';

		let memeMatch = this.memeWiki
			? this.memeWiki.matchForMessage(text, cfg.memewiki ?? {}, { mainDb: this.db })
			: { hit: false, text: '' };
		if (memeMatch.hit && memeMatch.kind === 'teach' && memeMatch.details) {
			try {
				recordUserTaughtMeme(this.db, { ...memeMatch.details, ownerId, now: nowTs });
			} catch { /* ignore */ }
		} else if (memeMatch.hit && memeMatch.kind === 'lookup' && memeMatch.row && memeMatch.title) {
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
		} else if (
			!memeMatch.hit &&
			scope === 'private' &&
			!stressRes.active &&
			['损', '兴奋'].includes(toneState.tone) &&
			cfg.memewiki?.enabled !== false &&
			cfg.memewiki?.autoInject !== false &&
			typeof this.memeWiki?.pickForTone === 'function'
		) {
			try {
				const rawPicks = getKv(this.db, 'memewiki.recent_picks', []);
				const validPicks = (Array.isArray(rawPicks) ? rawPicks : []).filter((p) => p?.title && (nowTs - (Number(p.at) || 0) <= 7 * 86_400_000));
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
					setKv(this.db, 'memewiki.recent_picks', [{ title: picked.title, at: nowTs }, ...validPicks].slice(0, 24), nowTs);
				}
			} catch { /* ignore */ }
		}
		const groupStyle = scope === 'group' && groupId ? String(getKv(this.db, `learning.style.group:${groupId}`, '') || '') : '';
		const rawExprs = scope === 'group' && groupId ? getKv(this.db, `learning.expr.group:${groupId}`, []) : [];
		const queryTokens = new Set(tokenizeForBm25(text).map((t) => t.term));
		const baseExpressions = scope === 'group' && Array.isArray(rawExprs)
			? rawExprs
				.filter((e) => e?.situation && e?.style && scoreSlop(e.style, { scene: 'casual_chat' }).score === 0)
				.map((e) => {
					const sitTokens = tokenizeForBm25(e.situation).map((t) => t.term);
					const overlap = sitTokens.filter((t) => queryTokens.has(t)).length;
					const subHit = text && e.situation.length >= 2 && text.includes(e.situation.slice(0, 3)) ? 1 : 0;
					const dice = text ? bigramDice(text, e.situation) : 0;
					const rel = overlap + subHit + (dice >= 0.25 ? 1 : 0);
					const cnt = Number(e.count) || 1;
					return { item: e, rel, cnt };
				})
				.filter((x) => x.rel > 0 || x.cnt >= 2)
				.sort((a, b) => (b.rel * 10 + b.cnt) - (a.rel * 10 + a.cnt))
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
		const identityContext = this.identityStore?.renderIdentitySummary({ maxChars: 260 }) || '';
		const intrusiveHit = findIntrusiveMemoryCue(this.db, {
			ownerId,
			scope,
			groupId,
			text,
			alreadyRecalledIds: clarityAnnotatedMemories.map((m) => m.id),
			now: nowTs
		});
		const dueLoop = pickDueOpenLoop(this.db, {
			ownerId,
			scope,
			groupId,
			now: nowTs,
			affectState: affectResult.state
		});
		if (dueLoop?.loop?.id) {
			markLoopBroached(this.db, dueLoop.loop.id, nowTs);
		}
		let insightHint = '';
		try {
			insightHint = renderInsightContext(this.db, { ownerId, scope, maxChars: 120, now: nowTs });
		} catch { insightHint = ''; }
		let lifeHint = '';
		try {
			const wakeExcuse = scope === 'private' ? consumePendingWakeExcuse(this.db, nowTs) : '';
			const lifeCtx = this.lifeEngine?.buildContextHint?.({ isGroup: scope === 'group' }) || '';
			let inquiryHint = '';
			let episodeHint = '';
			if (scope === 'private') {
				if (signalText) {
					try { reviveHeldDrafts(this.db, signalText, nowTs); } catch { /* ignore */ }
				}
				if (/(?:偷看|看看|告诉我|写了啥|写了什么).*(?:私密日记|小本本|日记|秘密)|(?:私密日记|小本本).*(?:写了|记了|看看)/.test(signalText)) {
					const latestPriv = this.db.prepare('SELECT id FROM private_events ORDER BY created_at DESC LIMIT 1').get();
					const inq = handlePrivateDiaryInquiry(this.db, latestPriv?.id || '', nowTs);
					if (inq?.replyHint) inquiryHint = `[私密日记追问回应提示] ${inq.replyHint}`;
				}
				if (!affectResult.state.crisis) {
					const openEp = this.affect?.listOpenEpisodes?.(ownerId, 1)?.[0] || null;
					if (openEp) {
						episodeHint = `[未完全散去的情绪余波] ${openEp.felt_label || openEp.occ_emotion}（策略：${openEp.regulation_strategy || 'discharge'}）`;
						if ((Number(openEp.broached_count) || 0) < 2) {
							this.affect.broachEpisode(openEp.id, nowTs);
						}
					}
				}
			}
			lifeHint = [
				lifeCtx,
				wakeExcuse ? `[刚醒/刚忙完顺口带一句] ${wakeExcuse}` : '',
				inquiryHint,
				episodeHint
			].filter(Boolean).join('\n');
		} catch { lifeHint = ''; }
		const cognitionFrame = buildCognitionFrame({
			speakerName,
			relationStage,
			relationRole,
			channelLabel,
			affectState: affectResult.state,
			userGoodNews: Boolean(affectResult.state.userGoodNews),
			intrusiveCue: intrusiveHit?.snippet || '',
			dueOpenLoopHint: dueLoop?.hint || ''
		});

		const { fullText: rawDynamicContext, l1Text } = compileDynamicContextParts({
			speakerName,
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
			memories: clarityAnnotatedMemories,
			openLoops: recalled.openLoops,
			recentGroupTranscript,
			exemplars,
			quoteText,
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
			insightHint,
			lifeHint,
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
		if (this.pendingTraceMeta.size > 200) {
			const firstKey = this.pendingTraceMeta.keys().next().value;
			this.pendingTraceMeta.delete(firstKey);
		}
		this.pendingTraceMeta.set(turnId, {
			sessionId,
			channel,
			checkpointChannel: groupId ? `group:${groupId}` : channel,
			ownerId,
			scene: sceneFrame.scene,
			shape: sceneFrame.shape,
			strategy: speechPlan?.strategy || '',
			tone: toneState.tone,
			topic: String(clarityAnnotatedMemories[0]?.keywords || signalText || '').replace(/\s+/g, ' ').trim().slice(0, 48),
			lastUserText: String(signalText || '').replace(/\s+/g, ' ').trim().slice(0, 80),
			scope: targetScope,
			recalledIds: recalled.items.map((m) => m.id),
			selectedSlangTerms: selectedSlang.map((s) => s?.term).filter(Boolean),
			model: route.model,
			pathMode,
			recalledCount: recalled.items.length,
			fpGated: Boolean(recalled.fpGated),
			prefixHash,
			moodPct: Number(affectResult.state.moodPct ?? 60),
			createdAt: nowTs
		});
		const dynamicContext = cfg.persona?.creatorMode === true
			? `${rawDynamicContext}\n\n[人格模式 · 专属小鱼共创已激活]\n${PERSONA_CREATOR_SYSTEM_PROMPT}${cfg.persona?.creatorPrompt ? `\n主人补充创作偏好：${String(cfg.persona.creatorPrompt).slice(0, 300)}` : ''}`
			: rawDynamicContext;

		const receipt = this.receipts.upsert({
			turnId,
			sessionId,
			ownerId,
			viewRevision: `wm:${wmSnap.revision}`,
			reads: [
				...recalled.items.map((m) => ({ tier: 'atoms', id: m.id, kind: m.kind, preview: m.content.slice(0, 48), score: m.score })),
				...recalled.noteCovers.map((n) => ({ tier: 'notes', id: n.id, kind: 'cover', preview: n.title }))
			],
			droppedLowScoreCount: recalled.droppedLowScoreCount ?? 0
		});

		this.lastXray = {
			at: this.now(),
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
			slangCount: slangEntries.length,
			groupSamplesCount: groupSamples.length,
			mentorSamplesCount: mentorSamples.length,
			deepSamplesCount: deepLearn.samples.length,
			socialSamplesCount: socialFeedData.samples.length,
			socialTrendsCount: socialFeedData.trends.length,
			hasDeepStyleGuide: Boolean(deepLearn.styleGuide),
			syncedGroupStyleCount: syncedTexture.samples.length + syncedTexture.expressions.length,
			relation: { relationStage, affinity, trust, tension, stageChanged: Boolean(evolved?.stageChanged) },
			memeHit: memeMatch.hit ? { kind: memeMatch.kind, title: memeMatch.title, query: memeMatch.query } : null,
			scope,
			vecStatus: recalled.vecStatus,
			receipt,
			dynamicContext
		};

		return {
			turnId,
			route,
			pathMode,
			sceneFrame,
			speechPlan,
			prefixHash,
			cognitionFrame,
			toneState,
			langProfile,
			checkpointRestored,
			stressActive: stressRes.active,
			fpGated: Boolean(recalled.fpGated),
			gate: recalled.gate || 'pass',
			rerankStatus: recalled.rerankStatus || 'skipped',
			affect: affectResult,
			affectParams: effectiveParams,
			bodyState: bodyStateRes,
			relation: { relationStage, affinity, trust, tension, stageChanged: Boolean(evolved?.stageChanged) },
			recalled,
			receipt,
			dynamicContext
		};
	}

	/** 轮次结束后标记真实使用过的记忆（Reinforce-Only-When-Used），并落盘可观测 turn_traces。 */
	finishTurn({ turnId = '', recalledIds = [], replyText = '', slopResult = null }) {
		const ts = this.now();
		const used = markMemoriesUsed(this.db, recalledIds, replyText, ts);
		if (turnId && used.length > 0) {
			this.receipts.appendWrite(turnId, { tier: 'atoms', action: 'reinforce', ids: used });
			try {
				for (const memId of used) {
					reinforceCueWeight(this.db, { memoryId: memId, delta: 0.1, cap: 2.0 });
				}
			} catch { /* ignore */ }
		}
		const meta = turnId ? this.pendingTraceMeta.get(turnId) : null;
		if (turnId) this.pendingTraceMeta.delete(turnId);
		if (turnId && meta) {
			try {
				for (const term of meta.selectedSlangTerms || []) {
					if (term && String(replyText || '').includes(term)) {
						this.slang.recordHit?.({ scope: meta.scope || 'global', term, positive: !slopResult?.rewritten });
					}
				}
			} catch { /* ignore */ }
			try {
				const ev = slopResult || scoreSlop(replyText, { scene: meta.scene || 'casual_chat' });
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
				saveSessionCheckpoint(this.db, {
					channelId: meta.checkpointChannel || meta.channel || 'dsh',
					sessionId: meta.sessionId || '',
					ownerId: meta.ownerId || 'user:master',
					lastTopic: meta.topic || '',
					unresolvedCue: meta.lastUserText || '',
					lastTone: meta.tone || '',
					lastUserText: meta.lastUserText || '',
					now: ts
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
		const filteredMemories = (recalled.items || []).filter((m) => !skipSet.has(String(m.id)));

		const sceneFrame = buildSceneFrame({
			channel: channel === 'qq_private' ? 'qq_private' : channel,
			text,
			affectState: simAffectState,
			recalledCount: filteredMemories.length,
			hasCorrection: CORRECTION_CUE_RE.test(String(text || '')),
			recentShapes: this.recentShapes
		});
		if (sceneOverride) sceneFrame.scene = String(sceneOverride);

		const relationStage = 'close';
		const toneState = computeToneState({
			affectState: simAffectState,
			relationStage,
			scene: sceneFrame.scene,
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
		const parts = compileDynamicContextParts({
			speakerName,
			channelLabel: '反事实沙盘推演',
			relationStage,
			sceneFrame,
			affectDirectives,
			sampledRules: sampleContextualRules(sceneFrame, { maxRules: 4 }),
			memories: filteredMemories,
			openLoops: recalled.openLoops || [],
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
	constructor({ db, router, usage, worker, completeFn = null, log = () => {}, now = () => Date.now() }) {
		this.db = db;
		this.router = router;
		this.usage = usage;
		this.worker = worker;
		this.completeFn = completeFn;
		this.log = log;
		this.now = now;
	}

	async digestTurn({ ownerId = 'user:master', scope = 'private', groupId = '', userText = '', replyText = '', sourceEventId = '' }) {
		const userClean = String(userText ?? '').trim();
		if (userClean.length < 4) return { skipped: 'too_short' };
		const route = this.router.selectRoute({ taskType: 'digest' });

		let extracted = null;
		if (typeof this.completeFn === 'function') {
			const prompt = [
				`对方说：${userClean}`,
				`我回复：${String(replyText ?? '').slice(0, 300)}`
			].join('\n');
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
			}
		}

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
		const wmPromoteCandidates = [];
		for (const corr of Array.isArray(extracted.corrections) ? extracted.corrections : []) {
			if (!corr?.content) continue;
			const res = applyCorrection(this.db, {
				ownerId,
				scope,
				groupId,
				newContent: corr.content,
				keywords: corr.keywords ?? '',
				supersedeTopic: corr.topic ?? '',
				sourceEventId,
				now: ts
			});
			if (res.ok) {
				storedCount += 1;
				this.worker?.enqueueRealtime(res.id);
				if (scope === 'private') wmPromoteCandidates.push({ text: corr.content, kind: 'correction' });
			}
		}

		for (const fact of Array.isArray(extracted.facts) ? extracted.facts : []) {
			if (!fact?.content) continue;
			const kind = ['fact', 'preference', 'promise', 'boundary', 'event', 'episode'].includes(fact.kind) ? fact.kind : 'fact';
			const rawImp = Number(fact.importance);
			const imp = Number.isFinite(rawImp) && rawImp > 0
				? Math.max(0.15, Math.min(0.96, rawImp))
				: defaultImportanceFor({ kind, scope, ownerId });
			const res = addMemory(this.db, {
				ownerId,
				scope,
				groupId,
				kind,
				content: fact.content,
				keywords: fact.keywords ?? '',
				personaNote: fact.personaNote ?? '',
				importance: imp,
				sourceEventId,
				now: ts
			});
			if (res.stored) {
				storedCount += 1;
				this.worker?.enqueueRealtime(res.id);
				if (scope === 'private' && (imp >= 0.72 || kind === 'boundary')) {
					wmPromoteCandidates.push({ text: fact.content, kind });
				}
			}
		}

		if (scope === 'private' && wmPromoteCandidates.length > 0) {
			try {
				const wm = new WorkingMemoryStore(this.db, { now: this.now });
				const snap = wm.snapshot(ownerId);
				const existingTexts = [...(snap.userEntries || []), ...(snap.memoryEntries || [])].map((e) => e.text);
				let synced = 0;
				for (const cand of wmPromoteCandidates) {
					if (synced >= 2) break;
					const cleanItem = String(cand.text || '').trim().slice(0, 60);
					if (!cleanItem) continue;
					if (existingTexts.some((t) => bigramDice(t, cleanItem) >= 0.6)) continue;
					wm.mutate(ownerId, {
						action: 'add',
						target: 'user',
						content: cleanItem,
						importance: 'high',
						pinned: cand.kind === 'boundary' || cand.kind === 'correction'
					});
					existingTexts.push(cleanItem);
					synced += 1;
				}
			} catch { /* 工作记忆满或版本冲突时不影响主消化 */ }
		}

		for (const loop of Array.isArray(extracted.openLoops) ? extracted.openLoops : []) {
			if (!loop?.topic) continue;
			addOpenLoop(this.db, { ownerId, scope, groupId, topic: loop.topic, detail: loop.detail ?? '', now: ts });
		}
		const heuristicLoop = detectUserOpenLoop(userClean, ts);
		if (heuristicLoop.matched) {
			addOpenLoop(this.db, {
				ownerId,
				scope,
				groupId,
				topic: heuristicLoop.topic,
				detail: heuristicLoop.detail,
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
		const excess = this.db.prepare('SELECT id FROM style_exemplars ORDER BY score DESC, created_at DESC LIMIT -1 OFFSET ?')
			.all(maxExemplars)
			.map((r) => r.id);
		for (const id of excess) {
			this.db.prepare('DELETE FROM style_exemplars WHERE id = ?').run(id);
		}

		// 3) DSH-Soul 2.3 渐进遗忘衰减：超过 30 天未访问且重要性 < 0.85 的普通事实/片段按 0.92 温柔衰减（保留 >= 0.15，绝不物理硬删）
		const decayCutoff = ts - 30 * 86_400_000;
		const decayRes = this.db.prepare(`
			UPDATE memory_atoms
			SET confidence = MAX(0.15, ROUND(confidence * 0.92, 4)),
				updated_at = ?
			WHERE owner_id = ?
				AND status = 'active'
				AND kind IN ('fact', 'episode')
				AND importance < 0.85
				AND COALESCE(NULLIF(last_used_at, 0), updated_at) < ?
				AND confidence > 0.15
		`).run(ts, ownerId, decayCutoff);

		// 4) 群聊短期流水事件渐进衰减：超过 14 天未命中的 group/event 按 0.92 温柔衰减（保留 >= 0.15）
		let groupDecayedCount = 0;
		if (includeGroups) {
			const groupDecayCutoff = ts - 14 * 86_400_000;
			const gRes = this.db.prepare(`
				UPDATE memory_atoms
				SET confidence = MAX(0.15, ROUND(confidence * 0.92, 4)),
					updated_at = ?
				WHERE scope = 'group'
					AND kind = 'event'
					AND status = 'active'
					AND importance < 0.85
					AND COALESCE(NULLIF(last_used_at, 0), updated_at) < ?
					AND confidence > 0.15
			`).run(ts, groupDecayCutoff);
			groupDecayedCount = gRes.changes;
		}

		// 5) 核心私聊稳定偏好/边界/纠错自动晋升工作记忆（上限留出呼吸空间，绝不覆写已存在项）
		let promotedWorkingMemory = 0;
		try {
			const wm = new WorkingMemoryStore(this.db, { now: this.now });
			const snap = wm.snapshot(ownerId);
			const userEntries = snap.userEntries || [];
			if (userEntries.length < 6) {
				const existingTexts = [...userEntries, ...(snap.memoryEntries || [])].map((e) => e.text);
				const coreRows = this.db.prepare(`
					SELECT kind, content FROM memory_atoms
					WHERE owner_id = ? AND scope = 'private' AND status = 'active'
					  AND kind IN ('preference', 'boundary', 'correction')
					  AND (importance >= 0.72 OR access_count >= 2)
					ORDER BY importance DESC, access_count DESC, updated_at DESC
					LIMIT 6
				`).all(ownerId);
				for (const r of coreRows) {
					if (promotedWorkingMemory >= 2 || userEntries.length + promotedWorkingMemory >= 6) break;
					const txt = String(r.content || '').trim().slice(0, 60);
					if (!txt || existingTexts.some((t) => bigramDice(t, txt) >= 0.6)) continue;
					wm.mutate(ownerId, {
						action: 'add',
						target: 'user',
						content: txt,
						importance: 'high',
						pinned: r.kind === 'boundary' || r.kind === 'correction'
					});
					existingTexts.push(txt);
					promotedWorkingMemory += 1;
				}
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
			prunedExemplars: excess.length + prunedSlopExemplars,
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

	savePraisedExemplar({ sceneTag = 'casual_chat', userCue, replyText, score = 1.2, source = 'praise' }) {
		const id = randomUUID();
		this.db.prepare(`
			INSERT INTO style_exemplars (id, scene_tag, user_cue, reply_text, score, source, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(id, sceneTag, String(userCue ?? '').slice(0, 120), String(replyText ?? '').slice(0, 180), score, source, this.now());
		return { id };
	}
}
