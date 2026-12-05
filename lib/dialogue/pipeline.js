/**
 * pipeline.js —— 快/慢双通路对话编排、单次 Flash 后置记忆提取（ChatDigester）与夜间风格/记忆整理（SleepTimeConsolidator）。
 */
import { randomUUID } from 'node:crypto';
import { addMemory, addOpenLoop, applyCorrection, bigramDice, defaultImportanceFor, listScopedMemories, markMemoriesUsed, normalizeText } from '../memory/store.js';
import { WorkingMemoryStore } from '../memory/runtime.js';
import { TurnReceiptStore } from '../memory/receipts.js';
import { buildSceneFrame, compileDynamicContext, sampleContextualRules } from '../scene/compiler.js';
import { WorldbookStore } from '../memory/worldbook.js';
import { SlangStore } from './life-loop.js';
import { hybridRecall } from '../retrieval/recall.js';
import { tokenizeForBm25 } from '../retrieval/segment.js';
import { buildFrictionHint } from '../expression/friction.js';
import { extractSlopArchetypes, scoreSlop } from '../expression/slop-gate.js';
import { scoreFishStyle, scoreHumanlikeness } from '../channels/fish-shield.js';
import { getKv, setKv } from '../memory/db.js';
import { parseLlmJson } from '../models/llm-caller.js';
import { evolvePersonRelation } from '../affect/engine.js';
import { MENTOR_SAMPLES_KV_KEY } from './mentor-sparring.js';
import { DEEP_EXPR_KV_KEY, DEEP_SAMPLES_KV_KEY, DEEP_STYLE_KV_KEY } from './deep-learner.js';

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
	'{ "corrections": [{"topic":"","content":"","keywords":""}], "facts": [{"kind":"fact|preference|promise|boundary","content":"","keywords":"","importance":0.44}], "openLoops": [{"topic":"","detail":""}] }',
	'规则：',
	'1. 没有明确持久化信息就留空数组，普通寒暄与水聊不要硬抽；',
	'2. 如果是“我打算/准备……”归入 openLoops 而不是 facts；',
	'3. facts.importance 按 5 档严格区分：1★ 轻印象 0.22、2★ 日常动态 0.44、3★ 稳定事实/偏好 0.64、4★ 重要约定/节点 0.80、5★ 称呼/底线硬边界 0.92。'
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

export class DialoguePipeline {
	constructor({ db, affect, router, usage, embedder, worker, memeWiki = null, getConfig, log = () => {}, now = () => Date.now() }) {
		this.db = db;
		this.affect = affect;
		this.router = router;
		this.usage = usage;
		this.embedder = embedder;
		this.worker = worker;
		this.memeWiki = memeWiki;
		this.getConfig = getConfig;
		this.log = log;
		this.now = now;
		this.recentShapes = [];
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

	_loadSelfCliches() {
		try {
			const saved = getKv(this.db, SELF_CLICHE_KV_KEY, []);
			return Array.isArray(saved) ? saved.slice(0, 20) : [];
		} catch {
			return [];
		}
	}

	_recordSelfCliche(tag, sample = '') {
		const cleanTag = String(tag || '').trim();
		if (!cleanTag) return;
		const cleanSample = String(sample || '').trim().slice(0, 24);
		const ts = this.now();
		const hit = this.selfCliches.find((c) => c.tag === cleanTag);
		if (hit) {
			hit.count = Math.min(99, (Number(hit.count) || 1) + 1);
			if (cleanSample) hit.sample = cleanSample;
			hit.updatedAt = ts;
		} else {
			this.selfCliches.unshift({ tag: cleanTag, sample: cleanSample || cleanTag, count: 1, updatedAt: ts });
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
			this._recordSelfCliche(`loop:${token}`, token);
		}
		const hasFishSlop = archetypes.length > 0 || (Array.isArray(hits) && hits.some((h) => ['S11', 'S12', 'S13'].includes(h.code)));
		let msg;
		if (hasFishSlop) {
			const bannedList = [...new Set(snippets)].filter(Boolean).slice(0, 3).join('、') || '我认了/我领了/我记下了';
			msg = `上轮命中鱼八股（如「${bannedList}」），本轮彻底禁止对对方的话摆姿态认领/记账/打分（绝不换“我领了/算你赢”等近义词），直接用平实大白话聊具体事本身。`;
		} else if (token) {
			msg = `上一轮检测到复读触发词「${token}」，本轮换用最直白的自然短句回应，禁用该词与书面八股。`;
		} else {
			msg = '上一轮触发过表达改写去八股，本轮保持松弛短句直觉回应，别顺着上一句机械套话写。';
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
		const evolved = ownerId.startsWith('user:')
			? evolvePersonRelation(this.db, { ownerId, channel, scope, text: signalText, now: this.now() })
			: null;
		let relationStage = evolved?.relationStage ?? '';
		let affinity = evolved?.affinity ?? null;
		let trust = evolved?.trust ?? 0.5;
		let tension = evolved?.tension ?? 0;
		if (!relationStage) {
			const canonicalId = ownerId.replace(/^user:/, '');
			const person = this.db.prepare('SELECT relation_stage, intimacy_score, trust_score FROM person WHERE canonical_id = ?').get(canonicalId);
			const ledger = this.db.prepare('SELECT stage, affinity, trust, tension FROM relation_ledger WHERE owner_id = ?').get(ownerId);
			relationStage = ledger?.stage || person?.relation_stage || 'acquaintance';
			affinity = Number.isFinite(Number(ledger?.affinity)) ? Number(ledger.affinity) : (person?.intimacy_score ?? 0.35);
			trust = Number.isFinite(Number(ledger?.trust)) ? Number(ledger.trust) : (person?.trust_score ?? 0.5);
			tension = Number.isFinite(Number(ledger?.tension)) ? Number(ledger.tension) : 0;
		}

		const affectResult = this.affect.step({
			text: signalText,
			relationStage,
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
		const timeLabel = PERIOD_LABELS[affectResult.state.period] || '';
		const recalled = await hybridRecall(this.db, {
			ownerId,
			scope,
			groupId,
			query: text,
			embedder: this.embedder,
			topK: 6,
			qualityPolicy: cfg.memory?.recallPolicy ?? 'balanced',
			now: this.now()
		});

		const sceneFrame = buildSceneFrame({
			channel: channel === 'qq_private' ? 'qq_private' : channel,
			text,
			affectState: affectResult.state,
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

		const sampledRules = sampleContextualRules(sceneFrame, { maxRules: scope === 'group' ? 2 : 5 });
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

		const route = this.router.selectRoute({
			taskType: 'chat',
			channel,
			hasImages,
			hasTools
		});
		const pathMode = chooseDialoguePath({ text, affectState: affectResult.state, strategy: route.strategy });

		let speechPlan = null;
		if (pathMode === 'slow_two_stage' && typeof stage1Planner === 'function') {
			const planRoute = this.router.selectRoute({ taskType: 'stage1_plan', channel });
			try {
				const rawPlan = await stage1Planner({ text, sceneFrame, memories: recalled.items, route: planRoute });
				speechPlan = parseJsonLoose(rawPlan?.text ?? rawPlan);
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
		if (!antiLoopNudge && this.selfCliches.length > 0) {
			const recurring = this.selfCliches.filter((c) => (Number(c.count) || 1) >= 2).slice(0, 3);
			if (recurring.length > 0) {
				antiLoopNudge = `避免重复使用过往惯用口癖或套话（${recurring.map((c) => c.sample).join('、')}），换平实自然的口语。`;
			}
		}

		const memeMatch = this.memeWiki ? this.memeWiki.matchForMessage(text, cfg.memewiki ?? {}) : { hit: false, text: '' };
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

		const rawDynamicContext = compileDynamicContext({
			speakerName,
			channelLabel,
			relationStage,
			timeLabel,
			sceneFrame,
			affectDirectives: affectResult.directives,
			sampledRules,
			workingMemoryText: wmSnap.projectionText,
			noteCovers: recalled.noteCovers,
			worldbookEntries,
			slangEntries: selectedSlang,
			groupStyle,
			groupSamples,
			mentorSamples,
			deepStyleGuide: deepLearn.styleGuide,
			deepSamples: deepLearn.samples,
			learnedExpressions,
			memories: recalled.items,
			openLoops: recalled.openLoops,
			exemplars,
			quoteText,
			frictionHint,
			antiHallucinationHint,
			antiLoopNudge,
			tension,
			isGroup: scope === 'group',
			speechPlan,
			memeContext: memeMatch.hit ? memeMatch.text : '',
			voiceHint: (() => {
				const v = cfg.media?.voice;
				if (!v?.enabled || v.speak === 'never') return '';
				if (channel !== 'qq_private' && channel !== 'qq_group') return '';
				const cap = Math.max(10, Math.min(240, Math.floor(Number(v.maxChars) || 80)));
				const mirrorTip = v.speak === 'mirror' ? '对方发语音时优先用语音回一条，' : '';
				return `[语音能力] ${mirrorTip}想发真实语音时，可直接单独输出一行 "[语音] 口语短句"（不超过${cap}字、不带括号动作）或调用 fish_speak_voice。`;
			})()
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
			affect: affectResult,
			relation: { relationStage, affinity, trust, tension, stageChanged: Boolean(evolved?.stageChanged) },
			recalled,
			receipt,
			dynamicContext
		};
	}

	/** 轮次结束后标记真实使用过的记忆（Reinforce-Only-When-Used）。 */
	finishTurn({ turnId = '', recalledIds = [], replyText = '' }) {
		const used = markMemoriesUsed(this.db, recalledIds, replyText, this.now());
		if (turnId && used.length > 0) {
			this.receipts.appendWrite(turnId, { tier: 'atoms', action: 'reinforce', ids: used });
		}
		return used;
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
				if (res?.usage && !res?.usageRecorded) {
					this.usage?.record({ model: route.model, taskType: 'digest', usage: res.usage });
				}
				extracted = parseJsonLoose(res?.text ?? res);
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
				importance: imp,
				sourceEventId,
				now: ts
			});
			if (res.stored) {
				storedCount += 1;
				this.worker?.enqueueRealtime(res.id);
			}
		}

		for (const loop of Array.isArray(extracted.openLoops) ? extracted.openLoops : []) {
			if (!loop?.topic) continue;
			addOpenLoop(this.db, { ownerId, scope, groupId, topic: loop.topic, detail: loop.detail ?? '', now: ts });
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

		const activeMemories = listScopedMemories(this.db, { ownerId, scope: 'private', limit: 200 }).length;
		return {
			expiredOpenLoops: expiredRes.changes,
			prunedExemplars: excess.length + prunedSlopExemplars,
			prunedSlopExemplars,
			decayedCount: decayRes.changes,
			groupDecayedCount,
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
