/**
 * recall.js —— 多路混合召回：SQL 隐私预过滤 + BM25 + Cue + OpenLoop + 时间意图 + RRF (0.85x 未向量化补偿) + 艾宾浩斯衰减 + MMR。
 */
import { buildPrivacyWhereClause, listOpenLoops } from '../memory/store.js';
import { readVecMeta } from '../memory/db.js';
import { bm25Search } from './bm25.js';
import { detectTemporalIntent, tokenizeForBm25 } from './segment.js';
import { blobToF32, dot } from './embedder.js';
import { normalizeEntityKey } from '../memory/entities.js';
import { searchNoteCovers } from '../memory/notes.js';
import { expandRecallWithGraph } from '../memory/graph.js';
import { applyRecallQualityPolicy } from './quality.js';
import { parseWhen } from './when.js';
import { scoreSentenceMaxSim } from './sentences.js';

const PHATIC_LOW_SIGNAL_RE = /^(?:早安|晚安+|午安|早|睡了|睡觉了?|去睡了|困了|好困|好累+|累死了?|嗯+|哦+|噢+|啊+|哈哈+|嘿嘿+|嘻嘻+|在吗\??|ok+|okay|好的+|行吧?|好吧?|知道啦?|收到|抱抱|摸摸|贴贴|拜拜|溜了|先睡了?)[！!。.~～\s]*$/i;
const NEG_VALENCE_MEM_RE = /(?:难过|委屈|吵架|生气|失眠|失恋|加班|被骂|医院|生病|胃疼|焦虑|压力|讨厌)/;
const POS_VALENCE_MEM_RE = /(?:开心|喜欢|美食|奶茶|蛋糕|猫|猫咪|旅行|海边|礼物|夸|笑|好喝|好吃)/;

/** 拒答/静音门：纯寒暄短句未命中任何信号时不强塞陈旧记忆。 */
export function isPhaticLowSignalQuery(query) {
	const clean = String(query ?? '').trim();
	if (!clean) return true;
	if ([...clean].length > 14) return false;
	return PHATIC_LOW_SIGNAL_RE.test(clean);
}

function applyGraphExpansionToCandidates(db, candidateScores, memMap, ensureEntry, {
	ownerId,
	scope,
	groupId,
	maxNeighbors = 6
}) {
	if (candidateScores.size === 0) return;
	const preliminary = [];
	for (const [id, st] of candidateScores.entries()) {
		if (st.bm25Rank === null && st.vecRank === null && st.cueHits === 0 && !st.entityHit) continue;
		const s =
			(st.bm25Rank !== null ? 1 / (RRF_K + st.bm25Rank) : 0) +
			(st.vecRank !== null ? 1 / (RRF_K + st.vecRank) : 0) +
			(st.cueHits > 0 ? Math.min(0.012, st.cueHits * 0.004) : 0) +
			(st.entityHit ? 0.006 : 0);
		preliminary.push({ id, score: s });
	}
	preliminary.sort((a, b) => b.score - a.score);
	const seedEntries = preliminary.slice(0, 3).map((p, idx) => ({ id: p.id, rank: idx + 1, score: p.score }));
	if (seedEntries.length === 0) return;

	const graphMap = expandRecallWithGraph(db, {
		seedEntries,
		ownerId,
		scope,
		groupId,
		maxNeighbors
	});
	for (const [nid, gInfo] of graphMap.entries()) {
		if (!memMap.has(nid)) continue;
		const entry = ensureEntry(nid);
		entry.graphBonus = Math.min(0.018, gInfo.graphScore * 0.015);
		entry.graphEdge = gInfo;
	}
}

export const RRF_K = 60;
export const PENDING_VEC_COMPENSATION = 0.85;
export const RECENCY_BOOST = 1.5;
const DAY_MS = 86_400_000;

/** 艾宾浩斯记忆保留因子（纠正/边界记忆永不衰减；普通记忆随 access_count 提升半衰期）。 */
export function ebbinghausDecay(mem, now = Date.now()) {
	if (!mem) return 1;
	if (mem.kind === 'correction' || mem.kind === 'boundary' || mem.kind === 'promise') return 1.0;
	const ageDays = Math.max(0, (now - Number(mem.updated_at ?? mem.created_at ?? now)) / DAY_MS);
	const baseHalfLife = 14 + (Number(mem.importance) || 0.5) * 30;
	const stability = baseHalfLife * (1 + Math.min(6, Number(mem.access_count) || 0) * 0.45);
	const factor = Math.exp((-Math.LN2 * ageDays) / Math.max(1, stability));
	return Math.max(0.35, factor);
}

function tokenSetOf(text) {
	return new Set(tokenizeForBm25(text).map((t) => t.term));
}

function jaccardSimilarity(setA, setB) {
	if (setA.size === 0 || setB.size === 0) return 0;
	let inter = 0;
	for (const x of setA) if (setB.has(x)) inter += 1;
	return inter / (setA.size + setB.size - inter);
}

/** MMR 重排（平衡相关性与多样性，避免几条几乎一样的话霸榜）。 */
function mmrSelect(candidates, k, lambda = 0.7) {
	const selected = [];
	const pool = candidates.map((c) => ({ ...c, tokens: tokenSetOf(c.mem.content) }));

	while (selected.length < k && pool.length > 0) {
		let bestIdx = 0;
		let bestScore = -Infinity;
		for (let i = 0; i < pool.length; i++) {
			const cand = pool[i];
			let maxSim = 0;
			for (const picked of selected) {
				const sim = jaccardSimilarity(cand.tokens, picked.tokens);
				if (sim > maxSim) maxSim = sim;
			}
			const mmrScore = lambda * cand.finalScore - (1 - lambda) * maxSim;
			if (mmrScore > bestScore) {
				bestScore = mmrScore;
				bestIdx = i;
			}
		}
		selected.push(pool.splice(bestIdx, 1)[0]);
	}
	return selected;
}

/**
 * 执行作用域隔离混合召回。
 */
export async function hybridRecall(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	query = '',
	embedder = null,
	reranker = null,
	activeSpeakerOwnerId = '',
	topK = 6,
	qualityPolicy = 'balanced',
	hideFromBeforeTs = 0,
	currentValence = null,
	maxChars = 3000,
	now = Date.now()
} = {}) {
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
	const rawActiveMemories = db.prepare(`
		SELECT m.* FROM memory_atoms m
		WHERE ${where.sql} AND (m.valid_to = 0 OR m.valid_to > ?)
		ORDER BY (m.importance >= 0.75) DESC, m.updated_at DESC
		LIMIT 600
	`).all(...where.params, now);

	const hideCut = Number(hideFromBeforeTs) || 0;
	const activeMemories = hideCut > 0
		? rawActiveMemories.filter((m) => m.kind === 'correction' || Number(m.created_at) < hideCut)
		: rawActiveMemories;

	const noteCovers = searchNoteCovers(db, { ownerId, scope, groupId, query, limit: 3 });

	if (activeMemories.length === 0) {
		return { items: [], noteCovers, openLoops: [], droppedLowScoreCount: 0, fpGated: false, when: { matched: false }, qualityPolicy, vecStatus: 'empty' };
	}

	// 确定性中文时间区间软过滤（空命中自动回退全集）
	const when = parseWhen(query, now);
	let whenFallback = false;
	let searchPool = activeMemories;
	const whenMatchedIds = new Set();
	if (when.matched) {
		const winLo = when.startTs - 43_200_000;
		const winHi = when.endTs + 43_200_000;
		const filtered = activeMemories.filter((m) => {
			const cTs = Number(m.created_at) || 0;
			const uTs = Number(m.updated_at) || 0;
			return (cTs >= winLo && cTs <= winHi) || (uTs >= winLo && uTs <= winHi);
		});
		if (filtered.length > 0) {
			searchPool = filtered;
			for (const m of filtered) whenMatchedIds.add(m.id);
		} else {
			whenFallback = true;
		}
	}

	const memMap = new Map(activeMemories.map((m) => [m.id, m]));
	const hydrateMissingMemories = (ids) => {
		const missing = [];
		for (const rawId of ids) {
			const sid = String(rawId || '');
			if (sid && !memMap.has(sid)) missing.push(sid);
		}
		if (missing.length === 0) return;
		const hWhere = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
		const ph = missing.map(() => '?').join(',');
		const hydrated = db.prepare(`
			SELECT m.* FROM memory_atoms m
			WHERE ${hWhere.sql} AND (m.valid_to = 0 OR m.valid_to > ?) AND m.id IN (${ph})
		`).all(...hWhere.params, now, ...missing);
		for (const row of hydrated) {
			if (hideCut > 0 && row.kind !== 'correction' && Number(row.created_at) >= hideCut) continue;
			memMap.set(row.id, row);
		}
	};
	const candidateScores = new Map(); // id -> { bm25Rank, vecRank, cueHits, entityHit, recencyBoost, vecMissing }
	const ensureEntry = (id) => {
		let e = candidateScores.get(id);
		if (!e) {
			e = { bm25Rank: null, vecRank: null, cueHits: 0, entityHit: false, recencyBoost: 1.0, vecMissing: false, graphBonus: 0, graphEdge: null };
			candidateScores.set(id, e);
		}
		return e;
	};

	// 1) BM25 稀疏检索（先经确定性时间区间软裁剪，未命中自动回退全集）
	const bm25Ranks = bm25Search(searchPool, query);
	bm25Ranks.slice(0, 40).forEach((item, idx) => {
		const entry = ensureEntry(item.id);
		entry.bm25Rank = idx + 1;
		if (whenMatchedIds.has(item.id)) entry.recencyBoost = Math.max(entry.recencyBoost, RECENCY_BOOST);
	});

	// 2) Cue 实词直达检索（同样严格走作用域 SQL）
	const queryTerms = [...new Set(tokenizeForBm25(query).map((t) => t.term))];
	if (queryTerms.length > 0) {
		const cueWhere = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
		const placeholders = queryTerms.map(() => '?').join(',');
		const cueRows = db.prepare(`
			SELECT c.memory_id, SUM(COALESCE(c.weight, 1.0)) AS hits
			FROM cue c
			JOIN memory_atoms m ON m.id = c.memory_id
			WHERE ${cueWhere.sql} AND c.term IN (${placeholders})
			GROUP BY c.memory_id
		`).all(...cueWhere.params, ...queryTerms);
		hydrateMissingMemories(cueRows.map((r) => r.memory_id));
		for (const cr of cueRows) {
			const memObj = memMap.get(cr.memory_id);
			if (memObj) {
				if (when.matched && !whenFallback && !whenMatchedIds.has(cr.memory_id) && memObj.kind !== 'correction') continue;
				ensureEntry(cr.memory_id).cueHits = Number(cr.hits) || 1;
			}
		}

		// 2.5) 1-hop 实体图谱扩展召回（dsh-mnemon EntityIndex 思路）
		const entityKeys = [...new Set(queryTerms.map(normalizeEntityKey).filter((k) => k.length >= 2))];
		if (entityKeys.length > 0) {
			const ePh = entityKeys.map(() => '?').join(',');
			const eWhere = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
			const eRows = db.prepare(`
				SELECT DISTINCT e.memory_id
				FROM memory_entities e
				JOIN memory_atoms m ON m.id = e.memory_id
				WHERE ${eWhere.sql} AND e.entity_key IN (${ePh})
				LIMIT 20
			`).all(...eWhere.params, ...entityKeys);
			hydrateMissingMemories(eRows.map((r) => r.memory_id));
			for (const er of eRows) {
				const memObj = memMap.get(er.memory_id);
				if (memObj) {
					if (when.matched && !whenFallback && !whenMatchedIds.has(er.memory_id) && memObj.kind !== 'correction') continue;
					ensureEntry(er.memory_id).entityHit = true;
				}
			}
		}
	}

	// 3) 时间意图近期记忆直通池（#78）
	const temporal = detectTemporalIntent(query);
	if (temporal.hasIntent) {
		const cutoff = now - temporal.days * DAY_MS;
		for (const mem of activeMemories) {
			if (mem.updated_at < cutoff) continue;
			const contentLower = `${mem.content} ${mem.keywords}`.toLowerCase();
			const contentHit = temporal.coreTerms.length === 0 || temporal.coreTerms.some((t) => contentLower.includes(t));
			if (contentHit) {
				ensureEntry(mem.id).recencyBoost = RECENCY_BOOST;
			}
		}
	}

	// 4) 本地 / 远程向量检索（800ms Fail-Open + 仅在合法预过滤 ID 内点积）
	let vecStatus = 'skipped';
	let queryVecF32 = null;
	const meta = readVecMeta(db);
	const vecIdSet = new Set();
	if (meta && embedder) {
		const vecRes = await embedder.embedDetailed([query], { mode: 'query', useCache: true });
		if (vecRes.ok && Array.isArray(vecRes.vectors[0])) {
			vecStatus = 'ok';
			const qVec = Float32Array.from(vecRes.vectors[0]);
			let sq = 0;
			for (let i = 0; i < qVec.length; i++) sq += qVec[i] * qVec[i];
			const norm = Math.sqrt(sq) || 1;
			for (let i = 0; i < qVec.length; i++) qVec[i] /= norm;
			queryVecF32 = qVec;

			const vecWhere = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
			const vecRows = db.prepare(`
				SELECT v.memory_id, v.blob
				FROM vec v
				JOIN memory_atoms m ON m.id = v.memory_id
				WHERE ${vecWhere.sql} AND v.generation_id = ?
			`).all(...vecWhere.params, meta.generation_id);

			const sims = [];
			for (const vr of vecRows) {
				vecIdSet.add(vr.memory_id);
				const sim = dot(qVec, blobToF32(vr.blob));
				if (sim > 0.15) sims.push({ id: vr.memory_id, sim });
			}
			sims.sort((a, b) => b.sim - a.sim);
			const topVec = sims.slice(0, 40);
			hydrateMissingMemories(topVec.map((v) => v.id));
			topVec.forEach((item, idx) => {
				if (memMap.has(item.id)) {
					if (when.matched && !whenFallback && !whenMatchedIds.has(item.id) && item.sim < 0.55) return;
					ensureEntry(item.id).vecRank = idx + 1;
				}
			});
		} else {
			vecStatus = `fail_open:${vecRes.error}`;
		}
	}

	// FP-Gate：纯寒暄短句且未命中任何检索信号时静默放空，避免强塞不相关旧记忆
	const fpGated = candidateScores.size === 0 && isPhaticLowSignalQuery(query);
	if (fpGated) {
		const openLoops = listOpenLoops(db, { ownerId, scope, groupId, limit: 4 });
		return {
			items: [],
			noteCovers,
			openLoops,
			droppedLowScoreCount: 0,
			fpGated: true,
			when: { ...when, fallback: whenFallback },
			qualityPolicy,
			vecStatus
		};
	}

	// 若尚未有任何词汇或向量命中，对近期高重要性记忆做轻保底（纠错优先）
	if (candidateScores.size === 0) {
		for (const m of searchPool.slice(0, Math.min(4, topK))) {
			if (m.kind === 'correction' || m.kind === 'promise' || m.importance >= 0.8) {
				ensureEntry(m.id);
			}
		}
	}

	// 4.5) 1-hop 四图显式边扩散（严格同隐私分区）
	applyGraphExpansionToCandidates(db, candidateScores, memMap, ensureEntry, { ownerId, scope, groupId, maxNeighbors: 6 });

	// 5) 融合计算 RRF + 0.85× 未向量化补偿 + 图边扩展 + Cue 加成 + 艾宾浩斯衰减
	// 5) 融合计算 RRF + 0.85× 未向量化补偿 + 0.75/0.25 说话人分权 + 句级 MaxSim
	const candidateIds = [...candidateScores.keys()];
	const maxSimMap = scoreSentenceMaxSim(db, {
		memoryIds: candidateIds,
		query,
		queryVec: queryVecF32,
		generationId: meta?.generation_id || 0
	});

	const scored = [];
	const bm25Max = bm25Ranks.length;
	for (const [id, st] of candidateScores.entries()) {
		const mem = memMap.get(id);
		if (!mem) continue;
		const rrfBm25 = st.bm25Rank !== null ? 1 / (RRF_K + st.bm25Rank) : 0;
		let rrfVec = st.vecRank !== null ? 1 / (RRF_K + st.vecRank) : 0;

		// 未向量化新记忆对称补偿：向量库工作期间，刚入库尚未向量化的记忆按 BM25 排名给予 0.85x 补偿分，保证纠错/新事实下一轮即刻可召回
		if (st.vecRank === null && st.bm25Rank !== null && !vecIdSet.has(id)) {
			const fallbackRank = Math.min(bm25Max, st.bm25Rank);
			rrfVec = (1 / (RRF_K + fallbackRank)) * PENDING_VEC_COMPENSATION;
			st.vecMissing = true;
		}

		const rrfGraph = (st.bm25Rank === null && st.vecRank === null && st.graphEdge)
			? (0.65 / (RRF_K + st.graphEdge.seedRank)) * Math.min(1.0, st.graphEdge.edgeWeight)
			: 0;
		const graphBonus = st.graphBonus || 0;
		const cueBonus = st.cueHits > 0 ? Math.min(0.015, st.cueHits * 0.005) : 0;
		const entityBonus = st.entityHit ? 0.008 : 0;
		const kindBoost = mem.kind === 'correction' ? 1.35 : mem.kind === 'promise' ? 1.15 : 1.0;
		const decay = ebbinghausDecay(mem, now);
		const speakerWeight = mem.speaker_role === 'assistant' ? (0.25 / 0.75) : 1.0;
		const activeSpeakerBoost = (scope === 'group' && activeSpeakerOwnerId && mem.owner_id === activeSpeakerOwnerId) ? 1.2 : 1.0;
		const spanInfo = maxSimMap.get(id);
		const spanBoost = spanInfo && spanInfo.score > 0 ? (1 + Math.min(0.25, spanInfo.score * 0.25)) : 1.0;
		const matchedSpan = (spanInfo?.matchedSpan && [...String(mem.content || '')].length > 45 && spanInfo.matchedSpan !== mem.content)
			? spanInfo.matchedSpan
			: '';

		let moodAlign = 1.0;
		if (Number.isFinite(Number(currentValence))) {
			const v = Number(currentValence);
			if (v < -0.1 && NEG_VALENCE_MEM_RE.test(mem.content)) moodAlign = 1.03;
			else if (v > 0.25 && POS_VALENCE_MEM_RE.test(mem.content)) moodAlign = 1.03;
		}
		const pNoteText = String(mem.persona_note || '').toLowerCase();
		const personaNoteBoost = (pNoteText && queryTerms.some((qt) => pNoteText.includes(qt))) ? 1.30 : 1.0;
		const finalScore = (rrfBm25 + rrfVec + rrfGraph + cueBonus + entityBonus + graphBonus)
			* st.recencyBoost * kindBoost * (0.5 + 0.5 * Number(mem.importance)) * decay * moodAlign * speakerWeight * activeSpeakerBoost * spanBoost * personaNoteBoost;
		scored.push({ id, mem, finalScore, matchedSpan, debug: st });
	}

	scored.sort((a, b) => b.finalScore - a.finalScore);
	const qualityRes = applyRecallQualityPolicy(scored, { policy: qualityPolicy, requestedLimit: Math.max(topK * 3, 15) });

	let preMmrList = qualityRes.selected;
	let gate = 'pass';
	let gateScore = null;
	let rerankStatus = 'skipped';
	let marginSkipped = false;
	if (reranker && typeof reranker.rerank === 'function' && preMmrList.length > 0) {
		const rrRes = await reranker.rerank(query, preMmrList, { biWeight: 0.4, rrWeight: 0.6, allowFpGate: true });
		gate = rrRes.gate || 'pass';
		gateScore = rrRes.maxLogit ?? null;
		marginSkipped = Boolean(rrRes.marginSkipped);
		rerankStatus = rrRes.fpGated ? 'fp_rejected' : (rrRes.skipped ? (rrRes.reason || 'skipped') : `ok:${rrRes.backend || 'reranker'}`);
		if (rrRes.fpGated && rrRes.gate === 'reject') {
			const openLoops = listOpenLoops(db, { ownerId, scope, groupId, limit: 4 });
			return {
				items: [],
				noteCovers,
				openLoops,
				droppedLowScoreCount: qualityRes.droppedLowScoreCount,
				fpGated: true,
				gate: 'reject',
				gateScore,
				rerankStatus,
				marginSkipped: false,
				when: { ...when, fallback: whenFallback },
				qualityPolicy,
				vecStatus
			};
		}
		if (Array.isArray(rrRes.items)) {
			preMmrList = rrRes.items;
		}
	}

	const mmrPicked = mmrSelect(preMmrList, topK, 0.7);

	// 记忆字数硬预算（默认 3000 字），至少保留最高分 1 条
	const charLimit = Math.max(200, Number(maxChars) || 3000);
	const picked = [];
	let usedChars = 0;
	for (const p of mmrPicked) {
		const cLen = String(p.mem.content || '').length + 12;
		if (picked.length > 0 && usedChars + cLen > charLimit) break;
		picked.push(p);
		usedChars += cLen;
	}

	// 6) 排定进上下文前按时间正序排列，增强阅读连贯性
	picked.sort((a, b) => Number(a.mem.created_at) - Number(b.mem.created_at));

	const openLoops = listOpenLoops(db, { ownerId, scope, groupId, limit: 4 });
	return {
		items: picked.map((p) => ({
			...p.mem,
			score: Number(p.finalScore.toFixed(6)),
			normalizedScore: p.normalizedScore ?? 0,
			matchedSpan: p.matchedSpan || '',
			vecMissing: p.debug.vecMissing,
			viaEdge: p.debug.graphEdge
				? { edgeType: p.debug.graphEdge.edgeType, reason: p.debug.graphEdge.edgeReason }
				: null
		})),
		noteCovers,
		openLoops,
		droppedLowScoreCount: qualityRes.droppedLowScoreCount,
		fpGated: false,
		gate,
		gateScore,
		rerankStatus,
		marginSkipped,
		when: { ...when, fallback: whenFallback },
		qualityPolicy,
		vecStatus
	};
}

/**
 * 记忆召回诊断器（对应 dsh-fish-soul 检索测试）：返回命中路径、未入选候选项及群隐私隔离屏蔽的私密条数。
 */
export async function debugHybridRecall(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	query = '',
	embedder = null,
	topK = 8,
	qualityPolicy = 'balanced',
	now = Date.now()
} = {}) {
	const q = String(query ?? '').trim();
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
	const activeMemories = db.prepare(`
		SELECT m.* FROM memory_atoms m
		WHERE ${where.sql} AND (m.valid_to = 0 OR m.valid_to > ?)
		ORDER BY (m.importance >= 0.75) DESC, m.updated_at DESC
		LIMIT 600
	`).all(...where.params, now);

	const noteCovers = searchNoteCovers(db, { ownerId, scope, groupId, query: q, limit: 5 });
	const openLoops = listOpenLoops(db, { ownerId, scope, groupId, limit: 5 });

	let excludedPrivateCount = 0;
	let excludedSample = [];
	if (scope === 'group') {
		excludedPrivateCount = db.prepare(
			"SELECT COUNT(*) AS n FROM memory_atoms WHERE status = 'active' AND owner_id = ? AND scope = 'private'"
		).get(String(ownerId))?.n ?? 0;
		excludedSample = db.prepare(
			"SELECT id, kind, content FROM memory_atoms WHERE status = 'active' AND owner_id = ? AND scope = 'private' ORDER BY updated_at DESC LIMIT 6"
		).all(String(ownerId));
	}

	if (activeMemories.length === 0) {
		return {
			ok: true,
			query: q,
			ownerId,
			scope,
			groupId,
			vecStatus: 'empty',
			vectorUsed: false,
			queryTerms: [],
			temporal: { hasIntent: false, days: 0, coreTerms: [] },
			recalled: [],
			others: [],
			excludedPrivateCount,
			excludedSample,
			noteCovers,
			openLoops
		};
	}

	const memMap = new Map(activeMemories.map((m) => [m.id, m]));
	const statsMap = new Map();
	const ensure = (id) => {
		let s = statsMap.get(id);
		if (!s) {
			s = { bm25Rank: null, vecRank: null, vecSim: null, cueHits: 0, entityHit: false, recencyBoost: 1.0, vecMissing: false, graphBonus: 0, graphEdge: null };
			statsMap.set(id, s);
		}
		return s;
	};

	const bm25Ranks = bm25Search(activeMemories, q);
	bm25Ranks.slice(0, 40).forEach((item, idx) => {
		ensure(item.id).bm25Rank = idx + 1;
	});

	const queryTerms = [...new Set(tokenizeForBm25(q).map((t) => t.term))];
	if (queryTerms.length > 0) {
		const cueWhere = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
		const placeholders = queryTerms.map(() => '?').join(',');
		const cueRows = db.prepare(`
			SELECT c.memory_id, SUM(COALESCE(c.weight, 1.0)) AS hits
			FROM cue c
			JOIN memory_atoms m ON m.id = c.memory_id
			WHERE ${cueWhere.sql} AND c.term IN (${placeholders})
			GROUP BY c.memory_id
		`).all(...cueWhere.params, ...queryTerms);
		for (const cr of cueRows) {
			if (memMap.has(cr.memory_id)) ensure(cr.memory_id).cueHits = Number(cr.hits) || 1;
		}

		const entityKeys = [...new Set(queryTerms.map(normalizeEntityKey).filter((k) => k.length >= 2))];
		if (entityKeys.length > 0) {
			const ePh = entityKeys.map(() => '?').join(',');
			const eWhere = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
			const eRows = db.prepare(`
				SELECT DISTINCT e.memory_id
				FROM memory_entities e
				JOIN memory_atoms m ON m.id = e.memory_id
				WHERE ${eWhere.sql} AND e.entity_key IN (${ePh})
				LIMIT 20
			`).all(...eWhere.params, ...entityKeys);
			for (const er of eRows) {
				if (memMap.has(er.memory_id)) ensure(er.memory_id).entityHit = true;
			}
		}
	}

	const temporal = detectTemporalIntent(q);
	if (temporal.hasIntent) {
		const cutoff = now - temporal.days * DAY_MS;
		for (const mem of activeMemories) {
			if (mem.updated_at < cutoff) continue;
			const contentLower = `${mem.content} ${mem.keywords}`.toLowerCase();
			const contentHit = temporal.coreTerms.length === 0 || temporal.coreTerms.some((t) => contentLower.includes(t));
			if (contentHit) ensure(mem.id).recencyBoost = RECENCY_BOOST;
		}
	}

	let vecStatus = 'skipped';
	const meta = readVecMeta(db);
	const vecIdSet = new Set();
	if (meta && embedder && q) {
		const vecRes = await embedder.embedDetailed([q], { mode: 'query', useCache: true });
		if (vecRes.ok && Array.isArray(vecRes.vectors[0])) {
			vecStatus = 'ok';
			const qVec = Float32Array.from(vecRes.vectors[0]);
			let sq = 0;
			for (let i = 0; i < qVec.length; i++) sq += qVec[i] * qVec[i];
			const norm = Math.sqrt(sq) || 1;
			for (let i = 0; i < qVec.length; i++) qVec[i] /= norm;

			const vecWhere = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
			const vecRows = db.prepare(`
				SELECT v.memory_id, v.blob
				FROM vec v
				JOIN memory_atoms m ON m.id = v.memory_id
				WHERE ${vecWhere.sql} AND v.generation_id = ?
			`).all(...vecWhere.params, meta.generation_id);

			const sims = [];
			for (const vr of vecRows) {
				vecIdSet.add(vr.memory_id);
				const sim = dot(qVec, blobToF32(vr.blob));
				if (sim > 0.15) sims.push({ id: vr.memory_id, sim });
			}
			sims.sort((a, b) => b.sim - a.sim);
			sims.slice(0, 40).forEach((item, idx) => {
				const st = ensure(item.id);
				st.vecRank = idx + 1;
				st.vecSim = Number(item.sim.toFixed(4));
			});
		} else {
			vecStatus = `fail_open:${vecRes.error}`;
		}
	}

	applyGraphExpansionToCandidates(db, statsMap, memMap, ensure, { ownerId, scope, groupId, maxNeighbors: 6 });

	const scored = [];
	const bm25Max = bm25Ranks.length;
	for (const [id, st] of statsMap.entries()) {
		const mem = memMap.get(id);
		if (!mem) continue;
		const rrfBm25 = st.bm25Rank !== null ? 1 / (RRF_K + st.bm25Rank) : 0;
		let rrfVec = st.vecRank !== null ? 1 / (RRF_K + st.vecRank) : 0;
		if (st.vecRank === null && st.bm25Rank !== null && !vecIdSet.has(id)) {
			const fallbackRank = Math.min(bm25Max, st.bm25Rank);
			rrfVec = (1 / (RRF_K + fallbackRank)) * PENDING_VEC_COMPENSATION;
			st.vecMissing = true;
		}
		const rrfGraph = (st.bm25Rank === null && st.vecRank === null && st.graphEdge)
			? (0.65 / (RRF_K + st.graphEdge.seedRank)) * Math.min(1.0, st.graphEdge.edgeWeight)
			: 0;
		const graphBonus = st.graphBonus || 0;
		const cueBonus = st.cueHits > 0 ? Math.min(0.015, st.cueHits * 0.005) : 0;
		const entityBonus = st.entityHit ? 0.008 : 0;
		const kindBoost = mem.kind === 'correction' ? 1.35 : mem.kind === 'promise' ? 1.15 : 1.0;
		const decay = ebbinghausDecay(mem, now);
		const finalScore = (rrfBm25 + rrfVec + rrfGraph + cueBonus + entityBonus + graphBonus) * st.recencyBoost * kindBoost * (0.5 + 0.5 * Number(mem.importance)) * decay;
		scored.push({ id, mem, finalScore, decay: Number(decay.toFixed(3)), debug: st });
	}
	scored.sort((a, b) => b.finalScore - a.finalScore);
	const qualityRes = applyRecallQualityPolicy(scored, { policy: qualityPolicy, requestedLimit: Math.max(topK * 2, topK) });
	const picked = mmrSelect(qualityRes.selected, topK, 0.7);
	const pickedIds = new Set(picked.map((p) => p.id));

	const formatDiag = (entry, rank = null, extraWhy = '') => {
		const d = entry.debug;
		const parts = [];
		if (d.bm25Rank) parts.push(`BM25 #${d.bm25Rank}`);
		if (d.vecRank) parts.push(`语义 #${d.vecRank}${d.vecSim != null ? `(${d.vecSim})` : ''}`);
		else if (d.vecMissing) parts.push('未向量化 0.85×补偿');
		if (d.cueHits > 0) parts.push(`Cue×${d.cueHits}`);
		if (d.entityHit) parts.push('实体图谱');
		if (d.graphEdge) parts.push(`图边联想(${d.graphEdge.edgeType}: ${d.graphEdge.edgeReason})`);
		if (d.recencyBoost > 1) parts.push('时间意图加权');
		if (extraWhy) parts.push(extraWhy);
		return {
			id: entry.id,
			rank,
			content: entry.mem.content,
			kind: entry.mem.kind,
			scope: entry.mem.scope,
			importance: entry.mem.importance,
			score: Number(entry.finalScore.toFixed(6)),
			normalizedScore: entry.normalizedScore ?? 0,
			bm25Rank: d.bm25Rank,
			vecRank: d.vecRank,
			vecSim: d.vecSim,
			cueHits: d.cueHits,
			entityHit: d.entityHit,
			graphEdge: d.graphEdge || null,
			recencyBoost: d.recencyBoost,
			decay: entry.decay,
			vecMissing: d.vecMissing,
			why: parts.join(' · ') || '基础印象'
		};
	};

	const recalled = picked.map((p, idx) => formatDiag(p, idx + 1));
	const others = scored
		.filter((s) => !pickedIds.has(s.id))
		.slice(0, 10)
		.map((s) => formatDiag(s, null, '阈值或MMR未入选'));

	return {
		ok: true,
		query: q,
		ownerId,
		scope,
		groupId,
		vecStatus,
		vectorUsed: vecStatus === 'ok',
		queryTerms,
		temporal,
		recalled,
		others,
		excludedPrivateCount,
		excludedSample,
		noteCovers,
		openLoops
	};
}
