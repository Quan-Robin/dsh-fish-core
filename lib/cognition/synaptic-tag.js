/**
 * synaptic-tag.js —— FBC-Loop C1：双向可逆突触标记与逆向捕获（Reversible Synaptic Tagging & Capture）。
 *
 * 借鉴 Frey & Morris (1997) STC 两阶段原理与 Titans / EM-LLM 惊奇度门控直觉：
 * - 正向：弱显著事件仅在精确分区 (owner_id, scope, group_id) 写入带 TTL 的临时标记，不立即抬升长期边权。
 * - 逆向：同分区 TTL 窗内若发生高显著事件（S >= prpThreshold），经确定性关联桥（图边/实体/词簇/向量）
 *   回溯捕获相关未过期标记，写入受控增量并逐笔记录于 memory_capture_ledger。
 * - 可逆：任意源原子或触发原子被删除、失效或纠错时，通过 revokeCognitionForAtomIds(db, atomIds)
 *   同事务精确回滚权重增量并级联吊销衍生私密念头，杜绝黑盒权重残留。
 */
import { randomUUID } from 'node:crypto';
import { readVecMeta, withTransaction } from '../memory/db.js';
import { blobToF32, dot } from '../retrieval/embedder.js';
import { extractCues } from '../retrieval/segment.js';
import { revokePrivateThoughtsByAtomIds } from '../persona/inner-life.js';
import { revokeInsightsByAtomIds, purgeInsightsForOwner } from './assumption-reopen.js';
import { revokeDreamProposalsByAtomIds, purgeDreamProposalsForOwner } from '../memory/dream-proposals.js';

const HOUR = 3_600_000;
const INITIALIZED_DBS = new WeakSet();

const DOMAIN_CLUSTERS = [
	{ name: 'health', re: /(胃|头疼|头痛|发烧|感冒|医院|复查|吃药|开药|体检|疼|不舒服|生病|失眠|咳嗽|过敏|牙疼|拉肚子|胃炎|看病|门诊|挂号|输液|手术|病假)/ },
	{ name: 'work_study', re: /(面试|加班|老板|ddl|deadline|考试|论文|项目|答辩|汇报|offer|实习|开会|述职|周报|绩效|辞职|跳槽|毕设|挂科|考研)/i },
	{ name: 'relationship', re: /(吵架|分手|冷战|朋友|家里|爸妈|父母|室友|相亲|约会|和好|对象|伴侣|前任|告白|表白|拉黑)/ },
	{ name: 'life_finance', re: /(房租|搬家|工资|发薪|外卖|快递|旅行|机票|高铁|迟到|请假|租房|装修|账单|退款|航班)/ },
	{ name: 'hobby_pet', re: /(游戏|番剧|动漫|电影|小说|画画|音乐|演唱会|猫咪?|狗狗?|宠物|铲屎|手柄|联机)/ }
];

function clamp01(v) {
	const n = Number(v);
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(1, n));
}

function normPartition({ ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	const s = scope === 'group' ? 'group' : (scope === 'shared' ? 'shared' : 'private');
	const g = s === 'group' ? String(groupId ?? '').trim() : '';
	const o = String(ownerId ?? 'user:master').trim() || 'user:master';
	return { ownerId: o, scope: s, groupId: g };
}

/** 幂等建表兜底（仅对每个 db 连接执行一次，热路径零 DDL 开销）。 */
export function ensureCognitionLoopTables(db) {
	if (!db || INITIALIZED_DBS.has(db)) return;
	try {
		db.exec(`
			CREATE TABLE IF NOT EXISTS memory_synaptic_tags (
				id             TEXT PRIMARY KEY,
				atom_id        TEXT NOT NULL,
				owner_id       TEXT NOT NULL DEFAULT 'user:master',
				scope          TEXT NOT NULL DEFAULT 'private',
				group_id       TEXT NOT NULL DEFAULT '',
				salience       REAL NOT NULL DEFAULT 0.25,
				occ_emotion    TEXT NOT NULL DEFAULT 'calm',
				created_at     INTEGER NOT NULL,
				expires_at     INTEGER NOT NULL,
				captured_count INTEGER NOT NULL DEFAULT 0,
				status         TEXT NOT NULL DEFAULT 'tagged'
			);
			CREATE INDEX IF NOT EXISTS idx_syn_tags_part ON memory_synaptic_tags(owner_id, scope, group_id, status, expires_at DESC);
			CREATE INDEX IF NOT EXISTS idx_syn_tags_atom ON memory_synaptic_tags(atom_id);

			CREATE TABLE IF NOT EXISTS memory_capture_ledger (
				id                  TEXT PRIMARY KEY,
				src_id              TEXT NOT NULL,
				dst_id              TEXT NOT NULL,
				edge_type           TEXT NOT NULL,
				tag_atom_id         TEXT NOT NULL,
				captured_by_atom_id TEXT NOT NULL,
				owner_id            TEXT NOT NULL DEFAULT 'user:master',
				scope               TEXT NOT NULL DEFAULT 'private',
				group_id            TEXT NOT NULL DEFAULT '',
				delta               REAL NOT NULL DEFAULT 0,
				prev_weight         REAL NOT NULL DEFAULT 0,
				existed_before      INTEGER NOT NULL DEFAULT 1,
				status              TEXT NOT NULL DEFAULT 'active',
				created_at          INTEGER NOT NULL,
				revoked_at          INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS idx_cap_ledger_atoms ON memory_capture_ledger(tag_atom_id, captured_by_atom_id, status);
			CREATE INDEX IF NOT EXISTS idx_cap_ledger_edge ON memory_capture_ledger(src_id, dst_id, edge_type, status);
		`);
		const cols = new Set(db.prepare('PRAGMA table_info(private_thoughts)').all().map((c) => c.name));
		if (!cols.has('owner_id')) db.exec("ALTER TABLE private_thoughts ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'user:master'");
		if (!cols.has('scope')) db.exec("ALTER TABLE private_thoughts ADD COLUMN scope TEXT NOT NULL DEFAULT 'private'");
		if (!cols.has('source_atom_ids_json')) db.exec("ALTER TABLE private_thoughts ADD COLUMN source_atom_ids_json TEXT NOT NULL DEFAULT '[]'");
		if (!cols.has('status')) db.exec("ALTER TABLE private_thoughts ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
		INITIALIZED_DBS.add(db);
	} catch { /* 旧表只读或异常时安全降级 */ }
}

/**
 * 消费 appraisal.js 6 维 OCC 评估计算统一显著性标量 S ∈ [0, 1]。
 * S = clamp(0.32 * goalRelevance + 0.28 * expectationViolation + 0.24 * normViolation + 0.16 * |goalCongruence|)
 */
export function computeOccSalience(appraisal = {}, { prpThreshold = 0.62 } = {}) {
	const a = appraisal && typeof appraisal === 'object' ? appraisal : {};
	const gr = clamp01(a.goalRelevance);
	const ev = clamp01(a.expectationViolation);
	const nv = clamp01(a.normViolation);
	const gcAbs = clamp01(Math.abs(Number(a.goalCongruence) || 0));
	const threshold = Math.max(0.3, Math.min(0.95, Number(prpThreshold) || 0.62));
	const salience = Number(clamp01(0.32 * gr + 0.28 * ev + 0.24 * nv + 0.16 * gcAbs).toFixed(4));

	const axes = [
		['goalRelevance', 0.32 * gr],
		['expectationViolation', 0.28 * ev],
		['normViolation', 0.24 * nv],
		['goalCongruence', 0.16 * gcAbs]
	];
	axes.sort((x, y) => y[1] - x[1]);
	const dominantAxis = axes[0][1] > 0 ? axes[0][0] : 'neutral';

	return {
		salience,
		prpTriggered: salience >= threshold,
		dominantAxis,
		occEmotion: String(a.occEmotion || 'calm')
	};
}

function cueSetOf(atom) {
	const text = `${atom?.keywords || ''} ${atom?.content || ''}`.trim();
	const out = new Set();
	for (const c of extractCues(text, 10)) {
		if (c && c.length >= 2) out.add(c);
	}
	return out;
}

function domainNamesOf(text) {
	const s = String(text || '');
	const hits = [];
	for (const d of DOMAIN_CLUSTERS) {
		if (d.re.test(s)) hits.push(d.name);
	}
	return hits;
}

function checkGraphHopDistance(db, srcId, dstId) {
	// 1-hop non-temporal edge
	const h1 = db.prepare(`
		SELECT 1 FROM memory_edges
		WHERE edge_type IN ('entity', 'causal', 'semantic')
			AND ((src_id = ? AND dst_id = ?) OR (src_id = ? AND dst_id = ?))
		LIMIT 1
	`).get(srcId, dstId, dstId, srcId);
	if (h1) return 1;

	// 2-hop non-temporal edge
	const h2 = db.prepare(`
		SELECT 1
		FROM memory_edges e1
		JOIN memory_edges e2 ON (
			(CASE WHEN e1.src_id = ? THEN e1.dst_id ELSE e1.src_id END) =
			(CASE WHEN e2.src_id = ? THEN e2.dst_id ELSE e2.src_id END)
		)
		WHERE e1.edge_type IN ('entity', 'causal', 'semantic')
			AND e2.edge_type IN ('entity', 'causal', 'semantic')
			AND (e1.src_id = ? OR e1.dst_id = ?)
			AND (e2.src_id = ? OR e2.dst_id = ?)
		LIMIT 1
	`).get(srcId, dstId, srcId, srcId, dstId, dstId);
	return h2 ? 2 : 0;
}

/** 零 LLM 确定性关联桥：杜绝无关日常琐事（如“买中性笔”）被“医院复查”误捕获。 */
export function computeBridgeScore(db, { tagAtom, triggerAtom, ownerId, scope, groupId }) {
	if (!db || !tagAtom?.id || !triggerAtom?.id || tagAtom.id === triggerAtom.id) {
		return { score: 0, reason: 'none' };
	}
	const part = normPartition({ ownerId, scope, groupId });
	let score = 0;
	let reason = 'none';

	// 1. 显式图边 1-2 跳（排除纯时序邻边，防止同晚无关两句话互相误捕获）
	try {
		const hop = checkGraphHopDistance(db, tagAtom.id, triggerAtom.id);
		if (hop === 1) {
			score = 0.85;
			reason = 'graph_1hop';
		} else if (hop === 2) {
			score = 0.62;
			reason = 'graph_2hop';
		}
	} catch { /* ignore */ }

	// 2. 共享实体
	if (score < 0.68) {
		try {
			const sharedEnt = db.prepare(`
				SELECT COUNT(*) AS n
				FROM memory_entities e1
				JOIN memory_entities e2 ON e1.entity_key = e2.entity_key
				WHERE e1.memory_id = ? AND e2.memory_id = ?
			`).get(tagAtom.id, triggerAtom.id);
			if (Number(sharedEnt?.n) > 0) {
				score = 0.68;
				reason = 'shared_entity';
			}
		} catch { /* ignore */ }
	}

	// 3. 共有关键词（词长 >= 2）
	if (score < 0.68) {
		const c1 = cueSetOf(tagAtom);
		const c2 = cueSetOf(triggerAtom);
		for (const term of c1) {
			if (c2.has(term)) {
				score = 0.68;
				reason = `shared_cue:${term}`;
				break;
			}
		}
	}

	// 4. 轻量中文生活语义域词簇（如 胃不舒服 <-> 医院复查）
	if (score < 0.58) {
		const d1 = domainNamesOf(`${tagAtom.keywords || ''} ${tagAtom.content || ''}`);
		const d2 = new Set(domainNamesOf(`${triggerAtom.keywords || ''} ${triggerAtom.content || ''}`));
		for (const dom of d1) {
			if (d2.has(dom)) {
				score = 0.58;
				reason = `domain:${dom}`;
				break;
			}
		}
	}

	// 5. 向量相似度（若两侧均已有向量）
	try {
		const meta = readVecMeta(db);
		const genId = meta?.generation_id ?? 0;
		if (genId > 0) {
			const v1 = db.prepare('SELECT blob FROM vec WHERE memory_id = ? AND generation_id = ?').get(tagAtom.id, genId);
			const v2 = db.prepare('SELECT blob FROM vec WHERE memory_id = ? AND generation_id = ?').get(triggerAtom.id, genId);
			if (v1?.blob && v2?.blob) {
				const sim = dot(blobToF32(v1.blob), blobToF32(v2.blob));
				if (sim >= 0.55 && sim > score) {
					score = Number(sim.toFixed(4));
					reason = 'vec_sim';
				}
			}
		}
	} catch { /* ignore */ }

	// 保证 tagAtom 与 triggerAtom 确实仍处于同一分区（双保险）
	if (
		String(tagAtom.owner_id) !== part.ownerId ||
		String(tagAtom.scope) !== part.scope ||
		String(tagAtom.group_id || '') !== part.groupId
	) {
		return { score: 0, reason: 'partition_mismatch' };
	}
	return { score: Number(score.toFixed(4)), reason };
}

/** 写入/刷新一条带 TTL 的临时突触标记（严格校验同分区活跃原子）。 */
export function recordSynapticTag(db, {
	atomId,
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	appraisal = {},
	salience = null,
	ttlHours = 6,
	now = Date.now()
} = {}) {
	if (!db || !atomId) return { ok: false, reason: 'missing_atom' };
	ensureCognitionLoopTables(db);
	const part = normPartition({ ownerId, scope, groupId });
	const atom = db.prepare(`
		SELECT id, owner_id, scope, group_id, status, valid_to
		FROM memory_atoms
		WHERE id = ? AND owner_id = ? AND scope = ? AND group_id = ?
			AND status = 'active' AND (valid_to = 0 OR valid_to > ?)
	`).get(String(atomId), part.ownerId, part.scope, part.groupId, now);
	if (!atom) return { ok: false, reason: 'atom_not_active_in_partition' };

	const occ = salience === null || salience === undefined
		? computeOccSalience(appraisal)
		: { salience: Number(clamp01(salience).toFixed(4)), occEmotion: String(appraisal?.occEmotion || 'calm') };
	const ttl = Math.max(0.5, Math.min(72, Number(ttlHours) || 6));
	const expiresAt = now + Math.round(ttl * HOUR);

	const existing = db.prepare(`
		SELECT id FROM memory_synaptic_tags
		WHERE atom_id = ? AND status IN ('tagged', 'captured')
		ORDER BY created_at DESC LIMIT 1
	`).get(atom.id);

	if (existing) {
		db.prepare(`
			UPDATE memory_synaptic_tags
			SET salience = MAX(salience, ?), occ_emotion = ?, expires_at = MAX(expires_at, ?),
				status = CASE WHEN status = 'revoked' THEN 'tagged' ELSE status END
			WHERE id = ?
		`).run(occ.salience, occ.occEmotion, expiresAt, existing.id);
		return { ok: true, id: existing.id, atomId: atom.id, salience: occ.salience, updated: true };
	}

	const id = `stg_${randomUUID()}`;
	db.prepare(`
		INSERT INTO memory_synaptic_tags (id, atom_id, owner_id, scope, group_id, salience, occ_emotion, created_at, expires_at, captured_count, status)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'tagged')
	`).run(id, atom.id, part.ownerId, part.scope, part.groupId, occ.salience, occ.occEmotion, now, expiresAt);
	return { ok: true, id, atomId: atom.id, salience: occ.salience, updated: false };
}

/**
 * 事后高显著事件 PRP 逆向捕获：
 * 仅在精确分区 (owner_id, scope, group_id) 内回溯 TTL 窗内未过期的临时标记，
 * 按时间衰减与确定性关联桥提升边权，并逐笔写入 memory_capture_ledger 以支持 100% 精确撤回。
 */
export function runReverseCapture(db, {
	triggerAtomId,
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	appraisal = {},
	salience = null,
	prpThreshold = 0.62,
	maxCaptureBoost = 0.32,
	ttlHours = 6,
	minBridgeScore = 0.45,
	maxCapturesPerTrigger = 6,
	now = Date.now()
} = {}) {
	if (!db || !triggerAtomId) return { triggered: false, reason: 'missing_trigger', captured: [] };
	ensureCognitionLoopTables(db);
	const part = normPartition({ ownerId, scope, groupId });
	const occ = salience === null || salience === undefined
		? computeOccSalience(appraisal, { prpThreshold })
		: {
			salience: Number(clamp01(salience).toFixed(4)),
			prpTriggered: Number(salience) >= Number(prpThreshold || 0.62),
			occEmotion: String(appraisal?.occEmotion || 'calm')
		};

	if (!occ.prpTriggered) {
		return { triggered: false, reason: 'below_threshold', salience: occ.salience, captured: [] };
	}

	const triggerAtom = db.prepare(`
		SELECT id, owner_id, scope, group_id, content, keywords, created_at
		FROM memory_atoms
		WHERE id = ? AND owner_id = ? AND scope = ? AND group_id = ?
			AND status = 'active' AND (valid_to = 0 OR valid_to > ?)
	`).get(String(triggerAtomId), part.ownerId, part.scope, part.groupId, now);
	if (!triggerAtom) return { triggered: false, reason: 'trigger_not_active', salience: occ.salience, captured: [] };

	const ttlMs = Math.max(0.5, Math.min(72, Number(ttlHours) || 6)) * HOUR;
	const boostCap = Math.max(0.05, Math.min(0.6, Number(maxCaptureBoost) || 0.32));
	const bridgeFloor = Math.max(0.3, Math.min(0.95, Number(minBridgeScore) || 0.45));

	return withTransaction(db, () => {
		const tags = db.prepare(`
			SELECT t.id AS tag_id, t.atom_id, t.salience AS tag_salience, t.created_at AS tag_created_at,
				m.id, m.owner_id, m.scope, m.group_id, m.content, m.keywords, m.created_at
			FROM memory_synaptic_tags t
			JOIN memory_atoms m ON m.id = t.atom_id
			WHERE t.owner_id = ? AND t.scope = ? AND t.group_id = ?
				AND t.status = 'tagged' AND t.expires_at >= ? AND t.atom_id <> ?
				AND m.owner_id = ? AND m.scope = ? AND m.group_id = ?
				AND m.status = 'active' AND (m.valid_to = 0 OR m.valid_to > ?)
			ORDER BY t.created_at DESC
			LIMIT 40
		`).all(
			part.ownerId, part.scope, part.groupId, now, triggerAtom.id,
			part.ownerId, part.scope, part.groupId, now
		);

		const ranked = [];
		for (const tag of tags) {
			const bridge = computeBridgeScore(db, { tagAtom: tag, triggerAtom, ...part });
			if (bridge.score < bridgeFloor) continue;
			const ageMs = Math.max(0, now - Number(tag.tag_created_at || tag.created_at || now));
			const timeDecay = Math.exp(-ageMs / ttlMs);
			ranked.push({ tag, bridge, timeDecay, rankScore: bridge.score * timeDecay });
		}
		ranked.sort((a, b) => b.rankScore - a.rankScore);

		const captured = [];
		for (const item of ranked.slice(0, maxCapturesPerTrigger)) {
			const { tag, bridge, timeDecay } = item;
			const rawDelta = Math.min(boostCap, Number((occ.salience * bridge.score * timeDecay * 0.38).toFixed(4)));
			if (rawDelta <= 0.0005) continue;

			const srcId = tag.atom_id;
			const dstId = triggerAtom.id;
			const edgeType = 'causal';
			const existingEdge = db.prepare(`
				SELECT weight FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = ?
			`).get(srcId, dstId, edgeType);

			let existedBefore = 0;
			let prevWeight = 0;
			let newWeight = 0;
			let actualDelta = 0;
			if (existingEdge) {
				existedBefore = 1;
				prevWeight = Number(existingEdge.weight) || 0;
				newWeight = Math.min(1.0, Number((prevWeight + rawDelta).toFixed(4)));
				actualDelta = Number((newWeight - prevWeight).toFixed(4));
				if (actualDelta <= 0.0001) continue;
				db.prepare(`
					UPDATE memory_edges
					SET weight = ?, last_touched_at = ?, reason = CASE WHEN reason <> '' THEN reason ELSE '突触逆向捕获' END
					WHERE src_id = ? AND dst_id = ? AND edge_type = ?
				`).run(newWeight, now, srcId, dstId, edgeType);
			} else {
				existedBefore = 0;
				prevWeight = 0;
				newWeight = Math.min(0.95, Number((0.42 + rawDelta).toFixed(4)));
				actualDelta = newWeight;
				db.prepare(`
					INSERT INTO memory_edges (src_id, dst_id, edge_type, weight, reason, created_at, last_touched_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)
				`).run(srcId, dstId, edgeType, newWeight, `突触逆向捕获:${bridge.reason}`.slice(0, 80), now, now);
			}

			const ledgerId = `cap_${randomUUID()}`;
			db.prepare(`
				INSERT INTO memory_capture_ledger (
					id, src_id, dst_id, edge_type, tag_atom_id, captured_by_atom_id,
					owner_id, scope, group_id, delta, prev_weight, existed_before,
					status, created_at, revoked_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0)
			`).run(
				ledgerId, srcId, dstId, edgeType, srcId, dstId,
				part.ownerId, part.scope, part.groupId, actualDelta, prevWeight, existedBefore, now
			);

			db.prepare(`
				UPDATE memory_synaptic_tags
				SET captured_count = captured_count + 1, status = 'captured'
				WHERE id = ?
			`).run(tag.tag_id);

			captured.push({
				ledgerId,
				tagAtomId: srcId,
				triggerAtomId: dstId,
				edgeType,
				prevWeight,
				newWeight,
				delta: actualDelta,
				bridgeScore: bridge.score,
				bridgeReason: bridge.reason
			});
		}

		return { triggered: true, salience: occ.salience, captured };
	});
}

/**
 * 精准撤回涉及指定 atomIds 的所有突触标记与捕获增量（同事务原子执行，残留误差 < 0.0001）。
 */
export function revokeSynapticCaptures(db, atomIds = [], { now = Date.now() } = {}) {
	if (!db) return { revokedTags: 0, revokedCaptures: 0, deletedEdges: 0, restoredEdges: 0 };
	ensureCognitionLoopTables(db);
	const ids = [...new Set((Array.isArray(atomIds) ? atomIds : [atomIds]).map((x) => String(x || '').trim()).filter(Boolean))];
	if (ids.length === 0) return { revokedTags: 0, revokedCaptures: 0, deletedEdges: 0, restoredEdges: 0 };

	const ph = ids.map(() => '?').join(',');
	return withTransaction(db, () => {
		const revokedTags = db.prepare(`
			UPDATE memory_synaptic_tags SET status = 'revoked'
			WHERE atom_id IN (${ph}) AND status <> 'revoked'
		`).run(...ids).changes;

		const rows = db.prepare(`
			SELECT id, src_id, dst_id, edge_type, delta, prev_weight, existed_before
			FROM memory_capture_ledger
			WHERE status = 'active' AND (tag_atom_id IN (${ph}) OR captured_by_atom_id IN (${ph}))
		`).all(...ids, ...ids);

		if (rows.length === 0) {
			return { revokedTags, revokedCaptures: 0, deletedEdges: 0, restoredEdges: 0 };
		}

		const markRevoked = db.prepare("UPDATE memory_capture_ledger SET status = 'revoked', revoked_at = ? WHERE id = ?");
		const affectedEdges = new Map();
		for (const r of rows) {
			markRevoked.run(now, r.id);
			const key = `${r.src_id}\0${r.dst_id}\0${r.edge_type}`;
			const cur = affectedEdges.get(key) || {
				srcId: r.src_id,
				dstId: r.dst_id,
				edgeType: r.edge_type,
				revokedDelta: 0,
				hadNewEdge: false
			};
			cur.revokedDelta = Number((cur.revokedDelta + (Number(r.delta) || 0)).toFixed(6));
			if (Number(r.existed_before) === 0) cur.hadNewEdge = true;
			affectedEdges.set(key, cur);
		}

		let deletedEdges = 0;
		let restoredEdges = 0;
		for (const edge of affectedEdges.values()) {
			const remain = Number(db.prepare(`
				SELECT COUNT(*) AS n FROM memory_capture_ledger
				WHERE src_id = ? AND dst_id = ? AND edge_type = ? AND status = 'active'
			`).get(edge.srcId, edge.dstId, edge.edgeType)?.n ?? 0);

			if (remain === 0 && edge.hadNewEdge) {
				deletedEdges += db.prepare(`
					DELETE FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = ?
				`).run(edge.srcId, edge.dstId, edge.edgeType).changes;
				continue;
			}
			const existing = db.prepare(`
				SELECT weight FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = ?
			`).get(edge.srcId, edge.dstId, edge.edgeType);
			if (!existing) continue;

			const nextWeight = Number(Math.max(0, (Number(existing.weight) || 0) - edge.revokedDelta).toFixed(4));
			if (nextWeight < 0.15) {
				deletedEdges += db.prepare(`
					DELETE FROM memory_edges WHERE src_id = ? AND dst_id = ? AND edge_type = ?
				`).run(edge.srcId, edge.dstId, edge.edgeType).changes;
			} else {
				db.prepare(`
					UPDATE memory_edges SET weight = ?, last_touched_at = ?
					WHERE src_id = ? AND dst_id = ? AND edge_type = ?
				`).run(nextWeight, now, edge.srcId, edge.dstId, edge.edgeType);
				restoredEdges += 1;
			}
		}

		return {
			revokedTags,
			revokedCaptures: rows.length,
			deletedEdges,
			restoredEdges
		};
	});
}

/**
 * 统一撤回入口（供路由 DELETE /memories/:id 与后续 GPT Track A+ store.js / temporal-forgetting.js 共用）：
 * 同事务内级联回滚 C1 突触捕获与 C2 衍生私密念头。
 */
export function revokeCognitionForAtomIds(db, atomIds = [], { now = Date.now() } = {}) {
	if (!db) return { revokedTags: 0, revokedCaptures: 0, deletedEdges: 0, restoredEdges: 0, revokedThoughts: 0, revokedInsights: 0 };
	ensureCognitionLoopTables(db);
	const ids = [...new Set((Array.isArray(atomIds) ? atomIds : [atomIds]).map((x) => String(x || '').trim()).filter(Boolean))];
	if (ids.length === 0) {
		return { revokedTags: 0, revokedCaptures: 0, deletedEdges: 0, restoredEdges: 0, revokedThoughts: 0, revokedInsights: 0 };
	}
	return withTransaction(db, () => {
		const syn = revokeSynapticCaptures(db, ids, { now });
		const revokedThoughts = revokePrivateThoughtsByAtomIds(db, ids, now);
		const revokedInsights = revokeInsightsByAtomIds(db, ids, { now });
		revokeDreamProposalsByAtomIds(db, ids, { now });
		return { ...syn, revokedThoughts, revokedInsights };
	});
}

/** 联系人遗忘时原子清除其全部 FBC-Loop 状态（回滚捕获边权 + 删除标记/账本/决策/衍生念头/洞察）。 */
export function purgeCognitionForOwner(db, ownerId, { now = Date.now() } = {}) {
	const oid = String(ownerId || '').trim();
	if (!db || !oid) return { purgedTags: 0, purgedLedger: 0, purgedDecisions: 0, purgedThoughts: 0, purgedInsights: 0 };
	ensureCognitionLoopTables(db);
	return withTransaction(db, () => {
		const atomIds = db.prepare('SELECT id FROM memory_atoms WHERE owner_id = ?').all(oid).map((r) => r.id);
		if (atomIds.length > 0) revokeSynapticCaptures(db, atomIds, { now });
		const purgedTags = db.prepare('DELETE FROM memory_synaptic_tags WHERE owner_id = ?').run(oid).changes;
		const purgedLedger = db.prepare('DELETE FROM memory_capture_ledger WHERE owner_id = ?').run(oid).changes;
		let purgedDecisions = 0;
		try {
			purgedDecisions = db.prepare('DELETE FROM cognition_turn_decisions WHERE owner_id = ?').run(oid).changes;
		} catch { /* table absent */ }
		let purgedThoughts = 0;
		try {
			purgedThoughts = db.prepare('DELETE FROM private_thoughts WHERE owner_id = ?').run(oid).changes;
		} catch { /* column absent */ }
		const purgedInsights = purgeInsightsForOwner(db, oid);
		purgeDreamProposalsForOwner(db, oid);
		return { purgedTags, purgedLedger, purgedDecisions, purgedThoughts, purgedInsights };
	});
}

/** 供睡眠巩固重放使用：仅返回两端原子均仍活跃且属于该私域的高显著捕获记录。 */
export function listActiveCapturesForReplay(db, { ownerId = 'user:master', now = Date.now(), limit = 4 } = {}) {
	if (!db) return [];
	ensureCognitionLoopTables(db);
	const cap = Math.max(1, Math.min(12, Math.floor(Number(limit) || 4)));
	try {
		return db.prepare(`
			SELECT c.id, c.tag_atom_id, c.captured_by_atom_id, c.delta, c.created_at,
				m1.content AS tag_content, m2.content AS trigger_content
			FROM memory_capture_ledger c
			JOIN memory_atoms m1 ON m1.id = c.tag_atom_id
			JOIN memory_atoms m2 ON m2.id = c.captured_by_atom_id
			WHERE c.owner_id = ? AND c.scope = 'private' AND c.group_id = '' AND c.status = 'active'
				AND m1.status = 'active' AND (m1.valid_to = 0 OR m1.valid_to > ?)
				AND m2.status = 'active' AND (m2.valid_to = 0 OR m2.valid_to > ?)
			ORDER BY c.delta DESC, c.created_at DESC
			LIMIT ?
		`).all(String(ownerId || 'user:master'), now, now, cap).map((r) => ({
			id: r.id,
			sourceAtomIds: [r.tag_atom_id, r.captured_by_atom_id],
			delta: Number(r.delta) || 0,
			summary: `${String(r.tag_content || '').replace(/\s+/g, ' ').trim().slice(0, 22)} → ${String(r.trigger_content || '').replace(/\s+/g, ' ').trim().slice(0, 22)}`,
			createdAt: Number(r.created_at) || 0
		}));
	} catch {
		return [];
	}
}

/** 供 DMN 蓄能使用（借鉴 Generative Agents 重要度积分加速触发）。 */
export function getRecentPeakSalience(db, { ownerId = 'user:master', scope = 'private', groupId = '', windowMs = 6 * HOUR, now = Date.now() } = {}) {
	if (!db) return 0;
	ensureCognitionLoopTables(db);
	const part = normPartition({ ownerId, scope, groupId });
	try {
		const row = db.prepare(`
			SELECT MAX(salience) AS peak FROM memory_synaptic_tags
			WHERE owner_id = ? AND scope = ? AND group_id = ?
				AND status IN ('tagged', 'captured') AND created_at >= ?
		`).get(part.ownerId, part.scope, part.groupId, now - Math.max(HOUR, Number(windowMs) || 6 * HOUR));
		return Number(clamp01(row?.peak ?? 0).toFixed(3));
	} catch {
		return 0;
	}
}

/** 供 C4 五脑区遥测使用的脱敏统计快照。 */
export function getSynapticStats(db, { ownerId = 'user:master', scope = 'private', groupId = '', now = Date.now() } = {}) {
	if (!db) return { activeTags: 0, activeCaptures: 0, revokedCaptures: 0, peakSalience: 0 };
	ensureCognitionLoopTables(db);
	const part = normPartition({ ownerId, scope, groupId });
	try {
		const activeTags = Number(db.prepare(`
			SELECT COUNT(*) AS n FROM memory_synaptic_tags
			WHERE owner_id = ? AND scope = ? AND group_id = ? AND status = 'tagged' AND expires_at >= ?
		`).get(part.ownerId, part.scope, part.groupId, now)?.n ?? 0);
		const activeCaptures = Number(db.prepare(`
			SELECT COUNT(*) AS n FROM memory_capture_ledger
			WHERE owner_id = ? AND scope = ? AND group_id = ? AND status = 'active'
		`).get(part.ownerId, part.scope, part.groupId)?.n ?? 0);
		const revokedCaptures = Number(db.prepare(`
			SELECT COUNT(*) AS n FROM memory_capture_ledger
			WHERE owner_id = ? AND scope = ? AND group_id = ? AND status = 'revoked'
		`).get(part.ownerId, part.scope, part.groupId)?.n ?? 0);
		const peakSalience = getRecentPeakSalience(db, { ...part, now });
		return { activeTags, activeCaptures, revokedCaptures, peakSalience };
	} catch {
		return { activeTags: 0, activeCaptures: 0, revokedCaptures: 0, peakSalience: 0 };
	}
}
