/**
 * graph.js —— 借鉴 Mnemon Native 的轻量四图显式边（temporal / entity / causal / semantic）
 * 与实时语义去重（含否定词反义护栏）+ 隐私隔离 1-hop 图谱扩散召回。
 */
import { getKv, readVecMeta, setKv, withTransaction } from './db.js';
import { buildPrivacyWhereClause } from './store.js';
import { blobToF32, dot } from '../retrieval/embedder.js';
import { extractCues } from '../retrieval/segment.js';

export const VALID_EDGE_TYPES = new Set(['temporal', 'entity', 'causal', 'semantic']);
export const EDGE_RECALL_WEIGHTS = Object.freeze({
	causal: 1.25,
	temporal: 1.0,
	semantic: 0.95,
	entity: 0.85
});

const PROTECTED_KINDS = new Set(['correction', 'boundary', 'promise']);
const CAUSAL_CUE_RE = /(因为|由于|所以|因此|导致|结果|后来|于是|为了|改喝|改成|换成|决定|只好|只好去|结果去|开了)/;
const NEGATION_RE = /(?:不喜欢|不爱|不想|不喝|不吃|不用|不能|不会|不要|不是|不敢|不玩|不去|不看|不听|不买|没吃|没喝|没去|没有|讨厌|厌恶|戒了|戒掉|不再|从不|绝不|拒绝|过敏|别再)/;

/** 检测极性是否相反，避免把“喜欢喝冰美式”和“不喜欢喝冰美式”错误去重合并。 */
export function hasNegationFlip(textA, textB) {
	return NEGATION_RE.test(String(textA ?? '')) !== NEGATION_RE.test(String(textB ?? ''));
}

export function upsertEdge(db, {
	srcId,
	dstId,
	edgeType,
	weight = 1.0,
	reason = '',
	bidirectional = false,
	now = Date.now()
}) {
	const src = String(srcId ?? '').trim();
	const dst = String(dstId ?? '').trim();
	if (!src || !dst || src === dst || !VALID_EDGE_TYPES.has(edgeType)) return false;
	const w = Math.max(0.05, Math.min(1.0, Number(weight) || 1.0));
	const r = String(reason ?? '').slice(0, 80);
	const stmt = db.prepare(`
		INSERT INTO memory_edges (src_id, dst_id, edge_type, weight, reason, created_at, last_touched_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(src_id, dst_id, edge_type) DO UPDATE SET
			weight = MAX(memory_edges.weight, excluded.weight),
			reason = CASE WHEN excluded.reason <> '' THEN excluded.reason ELSE memory_edges.reason END,
			last_touched_at = MAX(memory_edges.last_touched_at, excluded.last_touched_at)
	`);
	stmt.run(src, dst, edgeType, w, r, now, now);
	if (bidirectional) stmt.run(dst, src, edgeType, w, r, now, now);
	return true;
}

/** 记忆图边 30 天温柔半衰期衰减（×0.92），弱边 (<0.15) 自动修剪防无限膨胀。 */
export function decayMemoryEdges(db, { now = Date.now(), ageDays = 30, factor = 0.92, pruneBelow = 0.15 } = {}) {
	if (!db) return { decayed: 0, pruned: 0 };
	const cutoff = now - Math.max(1, Number(ageDays) || 30) * 86_400_000;
	const f = Math.max(0.5, Math.min(0.99, Number(factor) || 0.92));
	const decayed = db.prepare(`
		UPDATE memory_edges
		SET weight = ROUND(weight * ?, 4), last_touched_at = ?
		WHERE (last_touched_at > 0 AND last_touched_at < ?) OR (last_touched_at = 0 AND created_at < ?)
	`).run(f, now, cutoff, cutoff).changes;
	const pruned = db.prepare('DELETE FROM memory_edges WHERE weight < ?').run(Number(pruneBelow) || 0.15).changes;
	return { decayed, pruned };
}

/** 强化命中记忆对应的 cue.weight（每次 +0.1 上限 2.0）；超过 30 天未访问则按 ×0.9 回落。 */
export function reinforceCueWeight(db, { memoryId, terms = [], delta = 0.1, cap = 2.0 } = {}) {
	if (!db || !memoryId) return 0;
	const cleanTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
	if (cleanTerms.length === 0) {
		return db.prepare('UPDATE cue SET weight = MIN(?, weight + ?) WHERE memory_id = ?')
			.run(Number(cap) || 2.0, Number(delta) || 0.1, String(memoryId)).changes;
	}
	const ph = cleanTerms.map(() => '?').join(',');
	return db.prepare(`UPDATE cue SET weight = MIN(?, weight + ?) WHERE memory_id = ? AND term IN (${ph})`)
		.run(Number(cap) || 2.0, Number(delta) || 0.1, String(memoryId), ...cleanTerms).changes;
}

export function decayCueWeights(db, { now = Date.now(), ageDays = 30, factor = 0.9 } = {}) {
	if (!db) return 0;
	const cutoff = now - Math.max(1, Number(ageDays) || 30) * 86_400_000;
	return db.prepare(`
		UPDATE cue
		SET weight = MAX(0.5, ROUND(weight * ?, 4))
		WHERE memory_id IN (SELECT id FROM memory_atoms WHERE updated_at < ?)
	`).run(Number(factor) || 0.9, cutoff).changes;
}

export function deleteEdgesForMemory(db, memoryId, { keepCausalFrom = false } = {}) {
	const id = String(memoryId ?? '').trim();
	if (!id) return 0;
	if (keepCausalFrom) {
		return db.prepare("DELETE FROM memory_edges WHERE dst_id = ? OR (src_id = ? AND edge_type <> 'causal')")
			.run(id, id).changes;
	}
	return db.prepare('DELETE FROM memory_edges WHERE src_id = ? OR dst_id = ?').run(id, id).changes;
}

/** 写入记忆时零额外 LLM 成本建立时序（6h）、共享实体与因果（48h）三类图边，严格限于同隐私分区。 */
export function linkTemporalAndCausalOnWrite(db, {
	memoryId,
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	kind = 'fact',
	content = '',
	keywords = '',
	causalFromIds = [],
	now = Date.now()
}) {
	const id = String(memoryId ?? '').trim();
	if (!id) return { temporal: 0, entity: 0, causal: 0 };
	const owner = String(ownerId ?? 'user:master');
	const grp = String(groupId ?? '');
	let temporal = 0;
	let entity = 0;
	let causal = 0;

	const isGroupScope = scope === 'group';
	const partSql = isGroupScope ? "status = 'active' AND scope = 'group' AND group_id = ?" : "status = 'active' AND owner_id = ? AND scope = ? AND group_id = ?";
	const partParams = isGroupScope ? [grp] : [owner, scope, grp];

	// 1) Temporal: 6 小时内同分区的紧邻上一条活跃记忆
	const prevTemporal = db.prepare(`
		SELECT id, content, keywords, created_at FROM memory_atoms
		WHERE ${partSql} AND id <> ?
			AND created_at >= ? AND created_at <= ?
		ORDER BY created_at DESC LIMIT 1
	`).get(...partParams, id, now - 6 * 3600_000, now);

	if (prevTemporal) {
		if (upsertEdge(db, {
			srcId: prevTemporal.id,
			dstId: id,
			edgeType: 'temporal',
			weight: 0.72,
			reason: '连续时序事件',
			now
		})) temporal += 1;
	}

	// 2) Entity: 基于 memory_entities 共享实体（共享 >=2 词，或 >=1 个长度 >=3 的实体词）
	const myEnts = db.prepare('SELECT entity_key FROM memory_entities WHERE memory_id = ?').all(id);
	if (myEnts.length > 0) {
		const keys = myEnts.map((e) => e.entity_key);
		const ph = keys.map(() => '?').join(',');
		const ePartSql = isGroupScope ? "m.status = 'active' AND m.scope = 'group' AND m.group_id = ?" : "m.status = 'active' AND m.owner_id = ? AND m.scope = ? AND m.group_id = ?";
		const peerRows = db.prepare(`
			SELECT m.id, COUNT(DISTINCT e.entity_key) AS shared, MAX(length(e.entity_key)) AS maxKeyLen
			FROM memory_entities e
			JOIN memory_atoms m ON m.id = e.memory_id
			WHERE ${ePartSql}
				AND m.id <> ? AND e.entity_key IN (${ph})
			GROUP BY m.id
			HAVING shared >= 2 OR maxKeyLen >= 3
			ORDER BY shared DESC, m.updated_at DESC
			LIMIT 4
		`).all(...partParams, id, ...keys);

		for (const p of peerRows) {
			const w = Math.min(0.95, 0.55 + Number(p.shared) * 0.15);
			if (upsertEdge(db, {
				srcId: p.id,
				dstId: id,
				edgeType: 'entity',
				weight: w,
				reason: `共现实体×${p.shared}`,
				bidirectional: true,
				now
			})) entity += 1;
		}
	}

	// 3) Causal: 显式传入的前因，或 48 小时内因果线索触发的近邻记忆
	if (Array.isArray(causalFromIds) && causalFromIds.length > 0) {
		for (const cidRaw of causalFromIds) {
			const cid = String(cidRaw ?? '').trim();
			if (!cid || cid === id) continue;
			const okPeer = db.prepare(
				`SELECT id FROM memory_atoms WHERE id = ? AND ${partSql}`
			).get(cid, ...partParams);
			if (okPeer && upsertEdge(db, {
				srcId: okPeer.id,
				dstId: id,
				edgeType: 'causal',
				weight: 0.92,
				reason: '显式因果关联',
				now
			})) causal += 1;
		}
	}

	if (CAUSAL_CUE_RE.test(String(content ?? ''))) {
		const myCues = new Set(extractCues(`${content} ${keywords}`, 10));
		const recentCandidates = db.prepare(`
			SELECT id, content, keywords, created_at FROM memory_atoms
			WHERE ${partSql} AND id <> ?
				AND created_at >= ? AND created_at <= ?
			ORDER BY created_at DESC LIMIT 12
		`).all(...partParams, id, now - 48 * 3600_000, now);

		let linkedCause = false;
		for (const cand of recentCandidates) {
			const candCues = extractCues(`${cand.content} ${cand.keywords}`, 10);
			if (candCues.some((t) => myCues.has(t))) {
				if (upsertEdge(db, {
					srcId: cand.id,
					dstId: id,
					edgeType: 'causal',
					weight: 0.85,
					reason: '因果/后续演进',
					now
				})) {
					causal += 1;
					linkedCause = true;
					break;
				}
			}
		}
		if (!linkedCause && prevTemporal && (now - Number(prevTemporal.created_at || 0)) <= 1_800_000) {
			if (upsertEdge(db, {
				srcId: prevTemporal.id,
				dstId: id,
				edgeType: 'causal',
				weight: 0.82,
				reason: '近距因果后续',
				now
			})) causal += 1;
		}
	}

	return { temporal, entity, causal };
}

/**
 * 向量化完成后计算同分区节点余弦相似度：
 * - cos >= 0.93 且非受保护类型、无极性反转且 allowDedupe=true：执行语义去重归档；
 * - cos >= 0.78：建立双向 semantic 语义边。
 */
export function linkSemanticAndCheckDuplicate(db, {
	memoryId,
	vecF32,
	generationId,
	semanticThreshold = 0.78,
	dupThreshold = 0.93,
	maxLinks = 6,
	allowDedupe = false,
	now = Date.now()
}) {
	const id = String(memoryId ?? '').trim();
	if (!id || !vecF32 || !generationId) return { linked: 0, deduplicatedInto: null };

	const row = db.prepare("SELECT * FROM memory_atoms WHERE id = ? AND status = 'active'").get(id);
	if (!row) return { linked: 0, deduplicatedInto: null };

	const isGrp = row.scope === 'group';
	const semSql = isGrp ? "m.status = 'active' AND m.scope = 'group' AND m.group_id = ?" : "m.status = 'active' AND m.owner_id = ? AND m.scope = ? AND m.group_id = ?";
	const semParams = isGrp ? [row.group_id] : [row.owner_id, row.scope, row.group_id];
	const peers = db.prepare(`
		SELECT m.id, m.kind, m.content, m.importance, v.blob
		FROM vec v
		JOIN memory_atoms m ON m.id = v.memory_id
		WHERE ${semSql}
			AND v.generation_id = ? AND v.memory_id <> ?
		ORDER BY m.updated_at DESC
		LIMIT 300
	`).all(...semParams, generationId, id);

	if (peers.length === 0) return { linked: 0, deduplicatedInto: null };

	const scored = [];
	for (const p of peers) {
		const sim = dot(vecF32, blobToF32(p.blob));
		if (sim >= semanticThreshold) {
			scored.push({ peer: p, sim });
		}
	}
	if (scored.length === 0) return { linked: 0, deduplicatedInto: null };
	scored.sort((a, b) => b.sim - a.sim);

	const top = scored[0];
	const effectiveDupThreshold = row.scope === 'group' && row.kind === 'event'
		? Math.min(dupThreshold, 0.86)
		: dupThreshold;
	if (
		allowDedupe &&
		top.sim >= effectiveDupThreshold &&
		!PROTECTED_KINDS.has(row.kind) &&
		!PROTECTED_KINDS.has(top.peer.kind) &&
		!hasNegationFlip(row.content, top.peer.content)
	) {
		withTransaction(db, () => {
			db.prepare("UPDATE memory_atoms SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ?")
				.run(top.peer.id, now, row.id);
			db.prepare(`
				UPDATE memory_atoms
				SET access_count = access_count + 1,
					importance = MAX(importance, ?),
					updated_at = ?
				WHERE id = ?
			`).run(Number(row.importance) || 0.5, now, top.peer.id);
			db.prepare('DELETE FROM vec WHERE memory_id = ?').run(row.id);
			db.prepare('DELETE FROM cue WHERE memory_id = ?').run(row.id);
			db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(row.id);
			deleteEdgesForMemory(db, row.id);
			const curDeduped = Number(getKv(db, 'graph.semantic_deduped', 0)) || 0;
			setKv(db, 'graph.semantic_deduped', curDeduped + 1, now);
		});
		return { linked: 0, deduplicatedInto: top.peer.id, similarity: Number(top.sim.toFixed(4)) };
	}

	let linked = 0;
	for (const item of scored.slice(0, maxLinks)) {
		const simStr = item.sim.toFixed(2);
		if (upsertEdge(db, {
			srcId: row.id,
			dstId: item.peer.id,
			edgeType: 'semantic',
			weight: Number(item.sim.toFixed(4)),
			reason: `语义相似 ${simStr}`,
			bidirectional: true,
			now
		})) linked += 1;
	}
	return { linked, deduplicatedInto: null };
}

/** 对存量有效记忆补全四图边（绝不自动去重旧记忆，只建立连边）。 */
export function backfillGraphEdges(db, { semanticThreshold = 0.78, limit = 400 } = {}) {
	const atoms = db.prepare(`
		SELECT id, owner_id, scope, group_id, kind, content, keywords, created_at
		FROM memory_atoms
		WHERE status = 'active'
		ORDER BY created_at ASC
		LIMIT ?
	`).all(limit);

	let temporalAndCausalAttempted = 0;
	let semanticLinked = 0;
	const vecMeta = readVecMeta(db);
	const genId = vecMeta?.generation_id ?? 0;

	withTransaction(db, () => {
		for (const a of atoms) {
			const res = linkTemporalAndCausalOnWrite(db, {
				memoryId: a.id,
				ownerId: a.owner_id,
				scope: a.scope,
				groupId: a.group_id,
				kind: a.kind,
				content: a.content,
				keywords: a.keywords,
				now: Number(a.created_at) || Date.now()
			});
			temporalAndCausalAttempted += res.temporal + res.entity + res.causal;
			if (genId > 0) {
				const vRow = db.prepare('SELECT blob FROM vec WHERE memory_id = ? AND generation_id = ?').get(a.id, genId);
				if (vRow) {
					const sRes = linkSemanticAndCheckDuplicate(db, {
						memoryId: a.id,
						vecF32: blobToF32(vRow.blob),
						generationId: genId,
						semanticThreshold,
						allowDedupe: false,
						now: Number(a.created_at) || Date.now()
					});
					semanticLinked += sRes.linked;
				}
			}
		}
	});

	return { scanned: atoms.length, temporalAndCausalAttempted, semanticLinked };
}

/** 隐私隔离的 1-hop 图谱邻居查询（支持过滤 edgeType）。 */
export function getMemoryNeighbors(db, {
	memoryId,
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	edgeType = '',
	limit = 8
}) {
	const id = String(memoryId ?? '').trim();
	if (!id) return [];
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
	const hasType = VALID_EDGE_TYPES.has(String(edgeType));
	const typeClause = hasType ? 'AND e.edge_type = ?' : '';
	const typeParams = hasType ? [String(edgeType)] : [];

	const outgoing = db.prepare(`
		SELECT m.*, e.edge_type, e.weight AS edge_weight, e.reason AS edge_reason, 'out' AS edge_direction
		FROM memory_edges e
		JOIN memory_atoms m ON m.id = e.dst_id
		WHERE e.src_id = ? ${typeClause} AND ${where.sql}
		ORDER BY e.weight DESC, m.updated_at DESC
		LIMIT ?
	`).all(id, ...typeParams, ...where.params, limit);

	const incoming = db.prepare(`
		SELECT m.*, e.edge_type, e.weight AS edge_weight, e.reason AS edge_reason, 'in' AS edge_direction
		FROM memory_edges e
		JOIN memory_atoms m ON m.id = e.src_id
		WHERE e.dst_id = ? ${typeClause} AND ${where.sql}
		ORDER BY e.weight DESC, m.updated_at DESC
		LIMIT ?
	`).all(id, ...typeParams, ...where.params, limit);

	const byId = new Map();
	for (const row of [...outgoing, ...incoming]) {
		const prev = byId.get(row.id);
		if (!prev || Number(row.edge_weight) > Number(prev.edge_weight)) {
			byId.set(row.id, {
				...row,
				edgeType: row.edge_type,
				edgeWeight: Number(row.edge_weight),
				edgeReason: row.edge_reason,
				edgeDirection: row.edge_direction
			});
		}
	}

	return [...byId.values()]
		.sort((a, b) => b.edgeWeight - a.edgeWeight || Number(b.updated_at) - Number(a.updated_at))
		.slice(0, limit);
}

/** 召回阶段从 Top-3 种子出发执行 1-hop 隐私安全图扩展。 */
export function expandRecallWithGraph(db, {
	seedEntries = [],
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	maxNeighbors = 6
}) {
	const results = new Map();
	const seedIds = new Set(seedEntries.map((s) => s.id));
	const nonSeedAdded = new Set();

	for (const seed of seedEntries.slice(0, 3)) {
		const neighbors = getMemoryNeighbors(db, {
			memoryId: seed.id,
			ownerId,
			scope,
			groupId,
			limit: 5
		});
		for (const n of neighbors) {
			if (!seedIds.has(n.id) && nonSeedAdded.size >= maxNeighbors && !results.has(n.id)) continue;
			const typeWeight = EDGE_RECALL_WEIGHTS[n.edgeType] ?? 0.85;
			const score = typeWeight * Number(n.edgeWeight || 0.7) * (1 / (Number(seed.rank || 1) + 1));
			const prev = results.get(n.id);
			if (!prev || score > prev.graphScore) {
				results.set(n.id, {
					graphScore: score,
					edgeType: n.edgeType,
					edgeWeight: Number(n.edgeWeight || 0.7),
					edgeReason: n.edgeReason || n.edgeType,
					fromId: seed.id,
					seedRank: seed.rank
				});
			}
			if (!seedIds.has(n.id)) nonSeedAdded.add(n.id);
		}
	}
	return results;
}

export function graphStats(db) {
	const counts = { temporal: 0, entity: 0, causal: 0, semantic: 0 };
	try {
		const rows = db.prepare('SELECT edge_type, COUNT(*) AS n FROM memory_edges GROUP BY edge_type').all();
		for (const r of rows) {
			if (r.edge_type in counts) counts[r.edge_type] = Number(r.n) || 0;
		}
	} catch { /* 旧库未建表时安全兜底 */ }
	const total = counts.temporal + counts.entity + counts.causal + counts.semantic;
	const semanticDeduped = Number(getKv(db, 'graph.semantic_deduped', 0)) || 0;
	return { total, ...counts, semanticDeduped };
}

/**
 * 借鉴 HippoRAG 2 的轻量 2-hop 阻尼 PPR 远锚扩散（供 C2 DMN 使用，严格同分区且只返回活跃旧记忆）。
 * 不修改现有 expandRecallWithGraph。
 */
export function expandDistantPprCandidates(db, {
	seedAtomId,
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	minAgeMs = 3 * 86_400_000,
	damping = 0.65,
	maxHop1 = 6,
	limit = 6,
	now = Date.now()
} = {}) {
	const seedId = String(seedAtomId ?? '').trim();
	if (!db || !seedId) return [];
	const cutoff = now - Math.max(0, Number(minAgeMs) || 0);
	const alpha = Math.max(0.2, Math.min(0.95, Number(damping) || 0.65));
	const cap = Math.max(1, Math.min(20, Math.floor(Number(limit) || 6)));
	const owner = String(ownerId ?? 'user:master');
	const grp = scope === 'group' ? String(groupId ?? '') : '';
	const where = buildPrivacyWhereClause({ ownerId: owner, scope, groupId: grp, alias: 'm' });

	const scores = new Map();
	const meta = new Map();
	const readHop = (fromId, hopCap) => {
		const outRows = db.prepare(`
			SELECT m.id, m.content, m.keywords, m.created_at, m.valid_to, e.edge_type, e.weight, e.reason
			FROM memory_edges e
			JOIN memory_atoms m ON m.id = e.dst_id
			WHERE e.src_id = ? AND ${where.sql} AND (m.valid_to = 0 OR m.valid_to > ?)
			ORDER BY e.weight DESC, m.created_at DESC
			LIMIT ?
		`).all(fromId, ...where.params, now, hopCap);
		const inRows = db.prepare(`
			SELECT m.id, m.content, m.keywords, m.created_at, m.valid_to, e.edge_type, e.weight, e.reason
			FROM memory_edges e
			JOIN memory_atoms m ON m.id = e.src_id
			WHERE e.dst_id = ? AND ${where.sql} AND (m.valid_to = 0 OR m.valid_to > ?)
			ORDER BY e.weight DESC, m.created_at DESC
			LIMIT ?
		`).all(fromId, ...where.params, now, hopCap);
		return [...outRows, ...inRows];
	};

	const hop1 = readHop(seedId, maxHop1 * 2);
	const hop1Best = new Map();
	for (const n of hop1) {
		if (!n?.id || n.id === seedId) continue;
		const tw = EDGE_RECALL_WEIGHTS[n.edge_type] ?? 0.85;
		const s1 = Number(n.weight || 0.5) * tw;
		const prev = hop1Best.get(n.id);
		if (!prev || s1 > prev.s1) {
			hop1Best.set(n.id, { row: n, s1 });
		}
		scores.set(n.id, (scores.get(n.id) || 0) + s1);
		if (!meta.has(n.id) || s1 > meta.get(n.id).bestScore) {
			meta.set(n.id, { row: n, hop: 1, bridgeReason: n.reason || n.edge_type, bestScore: s1 });
		}
	}

	const topHop1 = [...hop1Best.entries()].sort((a, b) => b[1].s1 - a[1].s1).slice(0, maxHop1);
	for (const [midId, info] of topHop1) {
		const hop2 = readHop(midId, 6);
		for (const n2 of hop2) {
			if (!n2?.id || n2.id === seedId || n2.id === midId) continue;
			const tw = EDGE_RECALL_WEIGHTS[n2.edge_type] ?? 0.85;
			const s2 = alpha * info.s1 * Number(n2.weight || 0.5) * tw;
			scores.set(n2.id, (scores.get(n2.id) || 0) + s2);
			if (!meta.has(n2.id) || s2 > meta.get(n2.id).bestScore) {
				meta.set(n2.id, { row: n2, hop: 2, bridgeReason: `${info.row.edge_type}→${n2.edge_type}`, bestScore: s2 });
			}
		}
	}

	const results = [];
	for (const [id, score] of scores.entries()) {
		const m = meta.get(id);
		if (!m || Number(m.row.created_at) > cutoff) continue;
		results.push({
			id,
			content: m.row.content,
			keywords: m.row.keywords || '',
			created_at: Number(m.row.created_at) || 0,
			score: Number(score.toFixed(4)),
			hop: m.hop,
			bridgeReason: m.bridgeReason
		});
	}
	results.sort((a, b) => b.score - a.score || a.created_at - b.created_at);
	return results.slice(0, cap);
}
