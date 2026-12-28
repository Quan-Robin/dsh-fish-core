/**
 * recall.js —— 多路混合召回：SQL 隐私预过滤 + BM25 + Cue + OpenLoop + 时间意图 + RRF (0.85x 未向量化补偿) + 艾宾浩斯衰减 + MMR。
 */
import { buildPrivacyWhereClause, listOpenLoops, isLiveAtom, hasCaptureLedger, currentWorkAssignment, isWorkAssignment, matchesWork } from '../memory/store.js';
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

// 主池、向量、实体、线索补捞与调试使用同一生效时间，避免未来行先抢掉 LIMIT 名额。
function recallWhere(ownerId, scope, groupId, now) {
	const base = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
	return { sql: `${base.sql} AND m.valid_from <= ? AND (m.valid_to = 0 OR m.valid_to > ?)`,
		params: [...base.params, now, now] };
}

function sourceEvents(db, rows) {
	const ids = [...new Set(rows.map(row => row.source_event_id).filter(Boolean))];
	if (!ids.length) return new Map();
	const events = db.prepare(`SELECT id, channel_id, owner_id, role, content FROM event_ledger
		WHERE id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
	return new Map(events.map(e => [e.id, e]));
}

// 捕获只微调已有证据的候选，不扩充候选池。群聊可见性不是跨发言人加权许可。
function applyCaptureBoost(db, scored, { ownerId, scope, groupId, now }) {
	const ids = [];
	for (const { mem, debug, finalScore } of scored) {
		debug.synapticCaptureBoost = 0;
		if (finalScore > 0 && mem.owner_id === ownerId && mem.scope === scope && mem.group_id === groupId) ids.push(mem.id);
	}
	if (!ids.length || (scope === 'group' ? !groupId : groupId !== '') || !hasCaptureLedger(db)) return;
	const keys = JSON.stringify(ids);
	const pairs = db.prepare(`SELECT tag_atom_id, captured_by_atom_id, MAX(created_at) AS captured_at
		FROM memory_capture_ledger WHERE owner_id = ? AND scope = ? AND group_id = ? AND status = 'active'
		AND created_at BETWEEN ? AND ? AND (tag_atom_id IN (SELECT value FROM json_each(?))
			OR captured_by_atom_id IN (SELECT value FROM json_each(?)))
		GROUP BY tag_atom_id, captured_by_atom_id`).all(ownerId, scope, groupId, now - 14 * DAY_MS, now, keys, keys);
	if (!pairs.length) return;

	// 另一端可以在候选池外；仍须取回两端当前版本及来源，拒记、跨域或失效均不成立。
	const endpoints = new Set(pairs.flatMap(p => [p.tag_atom_id, p.captured_by_atom_id]));
	const rows = db.prepare(`SELECT * FROM memory_atoms WHERE owner_id = ? AND scope = ? AND group_id = ?
		AND id IN (SELECT value FROM json_each(?)) AND status = 'active' AND superseded_by = ''`)
		.all(ownerId, scope, groupId, JSON.stringify([...endpoints]));
	const events = sourceEvents(db, rows);
	const live = new Set(rows.filter(row => isLiveAtom(db, row, { now, events })).map(row => row.id));
	const boosts = new Map();
	for (const { tag_atom_id: a, captured_by_atom_id: b, captured_at } of pairs) {
		if (a === b || !live.has(a) || !live.has(b)) continue;
		// 一周半衰，取最新而不累加；在所有乘性系数之后加，实际增量不超过 0.01。
		const boost = Number((0.01 * 2 ** (-(now - captured_at) / (7 * DAY_MS))).toFixed(6));
		for (const id of [a, b]) boosts.set(id, Math.max(boosts.get(id) || 0, boost));
	}
	for (const item of scored) {
		const boost = item.finalScore > 0 ? (boosts.get(item.mem.id) || 0) : 0;
		item.debug.synapticCaptureBoost = boost;
		item.finalScore += boost;
	}
}

// 维护置信度、编辑元数据都不是一次新的相处。旧调用只有 updated_at 时仍可估算。
function freshAt(mem) {
	return Math.max(Number(mem.created_at ?? mem.updated_at ?? 0), Number(mem.last_used_at) || 0);
}

/** 艾宾浩斯记忆保留因子（纠正/边界记忆永不衰减；普通记忆随 access_count 提升半衰期）。 */
export function ebbinghausDecay(mem, now = Date.now()) {
	if (!mem) return 1;
	if (mem.kind === 'correction' || mem.kind === 'boundary' || mem.kind === 'promise') return 1.0;
	const ageDays = Math.max(0, (now - freshAt(mem)) / DAY_MS);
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
	allowEventIds = [], channelId = '', workId = '',
	currentValence = null,
	maxChars = 3000,
	now = Date.now()
} = {}) {
	const where = recallWhere(ownerId, scope, groupId, now);
	const rawActiveMemories = db.prepare(`
		SELECT m.* FROM memory_atoms m
		WHERE ${where.sql}
		ORDER BY (m.importance >= 0.75) DESC, MAX(m.created_at, m.last_used_at) DESC
		LIMIT 600
	`).all(...where.params);

	const hideCut = Number(hideFromBeforeTs) || 0;
	const allowed = new Set(Array.isArray(allowEventIds) ? allowEventIds.filter(Boolean).slice(0, 32) : []);
	const currentAssignment = () => workId && currentWorkAssignment(db, { ownerId, scope, groupId, channelId, workId, now });
	let assignment = currentAssignment();
	const visibleRows = rows => {
		const events = sourceEvents(db, rows);
		return rows.filter(row => {
			if (workId && isWorkAssignment(row, workId) && row.id !== assignment?.id) return false;
			if (!isLiveAtom(db, row, { now, channelId: row.source_event_id ? channelId : '', events })) return false;
			if (hideCut <= 0 || row.kind === 'correction' || row.created_at < hideCut) return true;
			// 只豁免避重，不扩大作用域，也不能拿一个群友的来源替另一个人开门。
			return row.owner_id === ownerId && row.scope === scope && row.group_id === groupId &&
				allowed.has(row.source_event_id) && events.has(row.source_event_id) && (!workId || matchesWork(row, workId));
		});
	};
	if (allowed.size) {
		// 旧分工可能已被近期 600 条挤出，不能等空池提前返回后再补。
		const included = new Set(rawActiveMemories.map(row => row.id));
		const rows = db.prepare(`SELECT m.* FROM memory_atoms m WHERE ${where.sql} AND m.source_event_id <> ''
			AND m.source_event_id IN (SELECT value FROM json_each(?))`).all(...where.params, JSON.stringify([...allowed]));
		for (const row of rows) if (!included.has(row.id)) rawActiveMemories.push(row);
	}
	const activeMemories = visibleRows(rawActiveMemories);

	const covers = () => searchNoteCovers(db, { ownerId, scope, groupId, query, limit: 3, forChat: true, now });

	if (activeMemories.length === 0) {
		return { items: [], noteCovers: covers(), openLoops: [], droppedLowScoreCount: 0, fpGated: false, when: { matched: false }, qualityPolicy, vecStatus: 'empty' };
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
			const uTs = Number(m.last_used_at) || 0;
			return (cTs >= winLo && cTs <= winHi) || (uTs > 0 && uTs >= winLo && uTs <= winHi);
		});
		if (filtered.length > 0) {
			searchPool = filtered;
			for (const m of filtered) whenMatchedIds.add(m.id);
		} else {
			whenFallback = true;
		}
	}

	const memMap = new Map(activeMemories.map((m) => [m.id, m]));
	const readIds = ids => visibleRows(db.prepare(`SELECT m.* FROM memory_atoms m
		WHERE ${where.sql} AND m.id IN (SELECT value FROM json_each(?))`).all(...where.params, JSON.stringify(ids)));
	const hydrateMissingMemories = ids => {
		const missing = ids.filter(id => id && !memMap.has(id));
		if (missing.length) for (const row of readIds(missing)) memMap.set(row.id, row);
	};
	// 每个异步边界之后重新取证，不向下一个重排器转发等待期间已撤回的内容。
	const recheck = items => {
		if (!items.length) return items;
		assignment = currentAssignment();
		const live = new Map(readIds(items.map(x => x.mem.id)).map(row => [row.id, row]));
		return items.filter(({ mem }) => {
			const row = live.get(mem.id);
			return row && row.content === mem.content && row.source_event_id === mem.source_event_id &&
				row.owner_id === mem.owner_id && row.scope === mem.scope && row.group_id === mem.group_id;
		});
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
		const placeholders = queryTerms.map(() => '?').join(',');
		const cueRows = db.prepare(`
			SELECT c.memory_id, SUM(COALESCE(c.weight, 1.0)) AS hits
			FROM cue c
			JOIN memory_atoms m ON m.id = c.memory_id
			WHERE ${where.sql} AND c.term IN (${placeholders})
			GROUP BY c.memory_id
		`).all(...where.params, ...queryTerms);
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
			const eRows = db.prepare(`
				SELECT DISTINCT e.memory_id
				FROM memory_entities e
				JOIN memory_atoms m ON m.id = e.memory_id
				WHERE ${where.sql} AND e.entity_key IN (${ePh})
				LIMIT 20
			`).all(...where.params, ...entityKeys);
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
			if (freshAt(mem) < cutoff) continue;
			const contentLower = `${mem.content} ${mem.keywords}`.toLowerCase();
			const contentHit = temporal.coreTerms.length === 0 || temporal.coreTerms.some((t) => contentLower.includes(t));
			if (contentHit) {
				ensureEntry(mem.id).recencyBoost = RECENCY_BOOST;
			}
		}
	}

	// 4) 本地 / 远程向量检索（800ms Fail-Open + 仅在合法预过滤 ID 内点积）
	let vecStatus = 'skipped';
	let vecContrast = 1;
	let vecWeight = 1.0;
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

			const vecRows = db.prepare(`
				SELECT v.memory_id, v.blob
				FROM vec v
				JOIN memory_atoms m ON m.id = v.memory_id
				WHERE ${where.sql} AND v.generation_id = ?
			`).all(...where.params, meta.generation_id);

			const sims = [];
			for (const vr of vecRows) {
				vecIdSet.add(vr.memory_id);
				const sim = dot(qVec, blobToF32(vr.blob));
				if (sim > 0.15) sims.push({ id: vr.memory_id, sim });
			}
			sims.sort((a, b) => b.sim - a.sim);
			const topVec = sims.slice(0, 40);
			const top10 = topVec.slice(0, Math.min(10, topVec.length));
			if (top10.length >= 2) {
				vecContrast = Math.max(0, top10[0].sim - top10[top10.length - 1].sim);
			}
			if (top10.length >= 4 && vecContrast < 0.08) {
				vecWeight = Math.max(0.25, Math.min(1.0, 0.25 + ((vecContrast - 0.015) / (0.08 - 0.015)) * 0.75));
			}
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

	const ANCHOR_QUERY_RE = /(?:\d{4}[-/.年]\d{1,2}|\d{1,2}月\d{1,2}[日号]?|\b[A-Za-z]{1,4}[-_]?\d{2,}\b|\b\d{4,}\b)/;
	const hasQueryAnchor = ANCHOR_QUERY_RE.test(String(query ?? ''));
	const topBm25 = bm25Ranks[0] || null;
	const secondBm25 = bm25Ranks[1] || null;
	const bm25LeaderStrong = Boolean(topBm25 && topBm25.score > 0 && (!secondBm25 || topBm25.score >= secondBm25.score * 1.25));
	const lexicalAnchor = Boolean(topBm25 && topBm25.score > 0 && (hasQueryAnchor || bm25LeaderStrong));
	if (hasQueryAnchor && vecStatus === 'ok' && vecContrast < 0.12) {
		vecWeight = Math.min(vecWeight, 0.5);
	}

	// FP-Gate：纯寒暄短句且未命中任何检索信号时静默放空，避免强塞不相关旧记忆
	const fpGated = candidateScores.size === 0 && isPhaticLowSignalQuery(query);
	if (fpGated) {
		const openLoops = listOpenLoops(db, { ownerId, scope, groupId, now, limit: 4 });
		return {
			items: [],
			noteCovers: covers(),
			openLoops,
			droppedLowScoreCount: 0,
			fpGated: true,
			when: { ...when, fallback: whenFallback },
			qualityPolicy,
			vecStatus,
			vecContrast: Number(vecContrast.toFixed(4)),
			lexicalAnchor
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
		let rrfBm25 = st.bm25Rank !== null ? 1 / (RRF_K + st.bm25Rank) : 0;
		if (lexicalAnchor && st.bm25Rank === 1) rrfBm25 *= 1.35;
		let rrfVec = st.vecRank !== null ? (1 / (RRF_K + st.vecRank)) * vecWeight : 0;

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

	// 有异步重排时推迟至返回后再查账本，不让在途撤回的捕获影响重排器的归一化或最终分数。
	const reranking = typeof reranker?.rerank === 'function';
	if (!reranking) applyCaptureBoost(db, scored, { ownerId, scope, groupId, now });
	scored.sort((a, b) => b.finalScore - a.finalScore);
	const qualityRes = applyRecallQualityPolicy(scored, { policy: qualityPolicy, requestedLimit: Math.max(topK * 3, 15) });

	let preMmrList = meta && embedder ? recheck(qualityRes.selected) : qualityRes.selected;
	let gate = 'pass';
	let gateScore = null;
	let rerankStatus = 'skipped';
	let marginSkipped = false;
	if (reranking && preMmrList.length > 0) {
		const rrRes = await reranker.rerank(query, preMmrList, { biWeight: 0.4, rrWeight: 0.6, allowFpGate: true });
		gate = rrRes.gate || 'pass';
		gateScore = rrRes.maxLogit ?? null;
		marginSkipped = Boolean(rrRes.marginSkipped);
		rerankStatus = rrRes.fpGated ? 'fp_rejected' : (rrRes.skipped ? (rrRes.reason || 'skipped') : `ok:${rrRes.backend || 'reranker'}`);
		if (rrRes.fpGated && rrRes.gate === 'reject') {
			const openLoops = listOpenLoops(db, { ownerId, scope, groupId, now, limit: 4 });
			return {
				items: [],
				noteCovers: covers(),
				openLoops,
				droppedLowScoreCount: qualityRes.droppedLowScoreCount,
				fpGated: true,
				gate: 'reject',
				gateScore,
				rerankStatus,
				marginSkipped: false,
				when: { ...when, fallback: whenFallback },
				qualityPolicy,
				vecStatus,
				vecContrast: Number(vecContrast.toFixed(4)),
				lexicalAnchor
			};
		}
		if (Array.isArray(rrRes.items)) {
			preMmrList = rrRes.items;
		}
	}

	if (reranking) {
		preMmrList = recheck(preMmrList);
		applyCaptureBoost(db, preMmrList, { ownerId, scope, groupId, now });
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

	const openLoops = listOpenLoops(db, { ownerId, scope, groupId, now, limit: 4 });
	return {
		items: picked.map((p) => ({
			...p.mem,
			score: Number(p.finalScore.toFixed(6)),
			normalizedScore: p.normalizedScore ?? 0,
			matchedSpan: p.matchedSpan || '',
			debug: { synapticCaptureBoost: p.debug.synapticCaptureBoost },
			vecMissing: p.debug.vecMissing,
			viaEdge: p.debug.graphEdge
				? { edgeType: p.debug.graphEdge.edgeType, reason: p.debug.graphEdge.edgeReason }
				: null
		})),
		noteCovers: covers(),
		openLoops,
		droppedLowScoreCount: qualityRes.droppedLowScoreCount,
		fpGated: false,
		gate,
		gateScore,
		rerankStatus,
		marginSkipped,
		when: { ...when, fallback: whenFallback },
		qualityPolicy,
		vecStatus,
		vecContrast: Number(vecContrast.toFixed(4)),
		lexicalAnchor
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
	const where = recallWhere(ownerId, scope, groupId, now);
	const candidates = db.prepare(`
		SELECT m.* FROM memory_atoms m
		WHERE ${where.sql}
		ORDER BY (m.importance >= 0.75) DESC, MAX(m.created_at, m.last_used_at) DESC
		LIMIT 600
	`).all(...where.params);

	const events = sourceEvents(db, candidates);
	const activeMemories = candidates.filter(row => isLiveAtom(db, row, { now, events }));
	const noteCovers = searchNoteCovers(db, { ownerId, scope, groupId, query: q, limit: 5, now });
	const openLoops = listOpenLoops(db, { ownerId, scope, groupId, now, limit: 5 });

	let excludedPrivateCount = 0;
	const excludedSample = []; // 保留诊断结构；群内只返回排除数，不附私聊原文。
	if (scope === 'group') {
		excludedPrivateCount = db.prepare(
			"SELECT COUNT(*) AS n FROM memory_atoms WHERE status = 'active' AND owner_id = ? AND scope = 'private'"
		).get(String(ownerId))?.n ?? 0;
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
	const hydrateMissingMemories = (ids) => {
		const missing = [...new Set(ids.filter((id) => id && !memMap.has(id)))];
		if (!missing.length) return;
		const rows = db.prepare(`SELECT m.* FROM memory_atoms m WHERE ${where.sql} AND m.id IN (SELECT value FROM json_each(?))`)
			.all(...where.params, JSON.stringify(missing));
		const extraEvents = sourceEvents(db, rows);
		for (const row of rows) {
			if (isLiveAtom(db, row, { now, events: extraEvents })) memMap.set(row.id, row);
		}
	};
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
		const placeholders = queryTerms.map(() => '?').join(',');
		const cueRows = db.prepare(`
			SELECT c.memory_id, SUM(COALESCE(c.weight, 1.0)) AS hits
			FROM cue c
			JOIN memory_atoms m ON m.id = c.memory_id
			WHERE ${where.sql} AND c.term IN (${placeholders})
			GROUP BY c.memory_id
		`).all(...where.params, ...queryTerms);
		hydrateMissingMemories(cueRows.map((r) => r.memory_id));
		for (const cr of cueRows) {
			if (memMap.has(cr.memory_id)) ensure(cr.memory_id).cueHits = Number(cr.hits) || 1;
		}

		const entityKeys = [...new Set(queryTerms.map(normalizeEntityKey).filter((k) => k.length >= 2))];
		if (entityKeys.length > 0) {
			const ePh = entityKeys.map(() => '?').join(',');
			const eRows = db.prepare(`
				SELECT DISTINCT e.memory_id
				FROM memory_entities e
				JOIN memory_atoms m ON m.id = e.memory_id
				WHERE ${where.sql} AND e.entity_key IN (${ePh})
				LIMIT 20
			`).all(...where.params, ...entityKeys);
			hydrateMissingMemories(eRows.map((r) => r.memory_id));
			for (const er of eRows) {
				if (memMap.has(er.memory_id)) ensure(er.memory_id).entityHit = true;
			}
		}
	}

	const temporal = detectTemporalIntent(q);
	if (temporal.hasIntent) {
		const cutoff = now - temporal.days * DAY_MS;
		for (const mem of activeMemories) {
			if (freshAt(mem) < cutoff) continue;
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

			const vecRows = db.prepare(`
				SELECT v.memory_id, v.blob
				FROM vec v
				JOIN memory_atoms m ON m.id = v.memory_id
				WHERE ${where.sql} AND v.generation_id = ?
			`).all(...where.params, meta.generation_id);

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
	applyCaptureBoost(db, scored, { ownerId, scope, groupId, now });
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
			debug: { synapticCaptureBoost: d.synapticCaptureBoost },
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
