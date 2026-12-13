/**
 * store.js —— 记忆写入门控（Write-Gate）、显式纠错快路径、隐私作用域隔离、级联遗忘与使用增强。
 */
import { createHash, randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from './db.js';
import { extractCues } from '../retrieval/segment.js';
import { indexMemoryEntities } from './entities.js';
import { forgetPersonalExemplars } from './style-origins.js';
import { forgetRhythm } from '../expression/reply-rhythm.js';
import { radarFor } from '../expression/antislop-radar.js';
import { groupSocialFor } from '../dialogue/group-social.js';
import { USER_TAUGHT_MEMES_KV } from './memewiki.js';
import { indexMemorySentences } from '../retrieval/sentences.js';
import { assessMemoryWriteSafety, declinesMemory } from './write-gate.js';
import { deleteEdgesForMemory, linkTemporalAndCausalOnWrite, upsertEdge } from './graph.js';
import {
	MEMORY_TIERS,
	importanceToTier,
	tierToImportance,
	defaultImportanceFor,
	tierSqlBounds,
	inferCalibratedImportance,
	rebalanceMemoryTiers
} from './tiers.js';

export {
	MEMORY_TIERS,
	importanceToTier,
	tierToImportance,
	defaultImportanceFor,
	tierSqlBounds,
	inferCalibratedImportance,
	rebalanceMemoryTiers
};

const LOW_ENTROPY_RE = /^(?:[嗯哦啊好行对是]|好的|收到|知道啦?|哈哈+|嘿嘿+|ok(?:ay)?|谢谢|晚安|早安|[。！!~～\s])+$/i;
const HYPOTHETICAL_PLAN_RE = /(?:(?:明天|后天|周末|回头|改天|有空|哪天|过几天|下周|这周|最近|等下).{0,10}(?:打算|准备|计划|可能|说不定)|有空去|哪天去|改天去|回头再(?:买|去|看|做)|说不定去|打算去)/;
const VALID_SCOPES = new Set(['private', 'group', 'shared']);
const VALID_KINDS = new Set(['fact', 'preference', 'event', 'promise', 'boundary', 'correction', 'episode']);

export function isTentativePlan(content, kind = 'fact') {
	return kind === 'fact' && HYPOTHETICAL_PLAN_RE.test(String(content ?? '').trim());
}

export function normalizeText(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/[\s，。！？、；："'“”‘’()（）\[\]【】~～!?,.;:\-]+/g, '');
}

export function bigramDice(a, b) {
	const na = normalizeText(a);
	const nb = normalizeText(b);
	if (!na || !nb) return 0;
	if (na === nb) return 1;
	if (na.length < 2 || nb.length < 2) return 0;
	const gramsA = new Map();
	for (let i = 0; i < na.length - 1; i++) {
		const g = na.slice(i, i + 2);
		gramsA.set(g, (gramsA.get(g) ?? 0) + 1);
	}
	let overlap = 0;
	for (let i = 0; i < nb.length - 1; i++) {
		const g = nb.slice(i, i + 2);
		const c = gramsA.get(g) ?? 0;
		if (c > 0) {
			overlap += 1;
			gramsA.set(g, c - 1);
		}
	}
	return (2 * overlap) / (na.length + nb.length - 2);
}

/**
 * 构建纯作用域隐私隔离谓词（不含 status = 'active'，可复用于 memory_atoms 与 memory_notes）。
 */
export function buildScopePrivacyClause({ ownerId, scope = 'private', groupId = '', alias = '' }) {
	const p = alias ? `${alias}.` : '';
	if (scope === 'group') {
		return {
			sql: `((${p}scope = 'group' AND ${p}group_id = ?) OR ${p}scope = 'shared')`,
			params: [String(groupId ?? '')]
		};
	}
	return {
		sql: `${p}owner_id = ? AND ${p}scope IN ('private', 'shared')`,
		params: [String(ownerId ?? 'user:master')]
	};
}

/**
 * 构建硬 SQL 隐私作用域谓词。
 * 不变量：
 * - private 查询只能读取自身 owner_id 的 private 或 shared 记录；
 * - group 查询只能读取本 group_id 的 group 记录或 shared 记录，绝不可见任何 private 行。
 */
export function buildPrivacyWhereClause({ ownerId, scope = 'private', groupId = '', alias = 'm' }) {
	const p = alias ? `${alias}.` : '';
	const scopeClause = buildScopePrivacyClause({ ownerId, scope, groupId, alias });
	return {
		sql: `${p}status = 'active' AND ${scopeClause.sql}`,
		params: scopeClause.params
	};
}

/** 在线 Write-Gate：拦截低熵寒暄、把未核实计划当事实写入，以及高相似度/同群近期事件重复记忆。 */
export function shouldStoreMemory(db, { ownerId, scope = 'private', groupId = '', kind = 'fact', content, now = Date.now() }) {
	const text = String(content ?? '').trim();
	if (text.length < 4) return { allow: false, reason: 'too_short' };
	if (kind !== 'correction' && kind !== 'boundary' && LOW_ENTROPY_RE.test(text)) {
		return { allow: false, reason: 'low_entropy_filler' };
	}
	if (isTentativePlan(text, kind)) {
		return { allow: false, reason: 'redirect_to_open_loop' };
	}
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: '' });
	const existing = db.prepare(`SELECT id, content, kind, created_at FROM memory_atoms WHERE ${where.sql} ORDER BY updated_at DESC LIMIT 250`)
		.all(...where.params);

	const isGroupEvent = scope === 'group' && kind === 'event';
	const recentCutoff = now - 6 * 3600_000;
	const newCues = isGroupEvent ? new Set(extractCues(text)) : null;

	for (const row of existing) {
		const dice = bigramDice(row.content, text);
		if (dice >= 0.84) {
			return { allow: false, reason: 'duplicate', duplicateId: row.id };
		}
		if (isGroupEvent && row.kind === 'event' && Number(row.created_at) >= recentCutoff) {
			if (dice >= 0.6) {
				return { allow: false, reason: 'duplicate_recent_group_event', duplicateId: row.id };
			}
			if (newCues && newCues.size >= 3) {
				const peerCues = new Set(extractCues(row.content));
				if (peerCues.size >= 3) {
					let inter = 0;
					for (const c of newCues) if (peerCues.has(c)) inter += 1;
					const union = newCues.size + peerCues.size - inter;
					if (union > 0 && inter / union >= 0.5) {
						return { allow: false, reason: 'duplicate_recent_group_event', duplicateId: row.id };
					}
				}
			}
		}
	}
	return { allow: true };
}

function indexCues(db, { memoryId, ownerId, scope, groupId, content, keywords = '' }) {
	const terms = extractCues(`${content} ${keywords}`);
	const insert = db.prepare(`
		INSERT INTO cue (id, memory_id, owner_id, scope, group_id, term, weight)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`);
	for (const term of terms) {
		insert.run(randomUUID(), memoryId, ownerId, scope, groupId, term, 1.0);
	}
}

/** 写入记忆原子并同步索引 Cue（经由 Write-Gate 过滤）。 */
export function addMemory(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	kind = 'fact',
	content,
	keywords = '',
	speakerRole = 'user',
	personaNote = '',
	importance,
	confidence = 0.85,
	sourceEventId = '',
	validFrom = 0,
	validTo = 0,
	favorite = false,
	bypassGate = false,
	causalFromIds = [],
	now = Date.now()
}) {
	if (!VALID_SCOPES.has(scope)) throw new Error(`非法记忆作用域: ${scope}`);
	if (!VALID_KINDS.has(kind)) throw new Error(`非法记忆类型: ${kind}`);
	let text = String(content ?? '').trim();
	const kw = String(keywords ?? '').trim();
	const noteText = String(personaNote ?? '').trim().slice(0, 140);
	const rawImp = Number(importance);
	let resolvedImp = (importance !== undefined && importance !== null && importance !== '' && Number.isFinite(rawImp) && rawImp > 0)
		? Math.max(0.1, Math.min(1.0, rawImp))
		: defaultImportanceFor({ kind, scope, ownerId });

	if (!bypassGate) {
		const safety = assessMemoryWriteSafety({ content: text, kind, ownerId, scope });
		if (safety.action === 'reject') {
			return { stored: false, reason: safety.reason };
		}
		if (safety.action === 'frame_opinion') {
			text = safety.framedContent;
			resolvedImp = Math.min(resolvedImp, safety.maxImportance);
		}
		const gate = shouldStoreMemory(db, { ownerId, scope, groupId, kind, content: text, now });
		if (!gate.allow) {
			if (gate.reason === 'redirect_to_open_loop') {
				const loop = addOpenLoop(db, { ownerId, scope, groupId, topic: text.slice(0, 32), detail: text, now });
				return { stored: false, reason: gate.reason, openLoopId: loop.id };
			}
			return { stored: false, reason: gate.reason, duplicateId: gate.duplicateId ?? null };
		}
	}

	const resolvedSpeakerRole = speakerRole === 'assistant' ? 'assistant' : 'user';
	const id = randomUUID();
	withTransaction(db, () => {
		db.prepare(`
			INSERT INTO memory_atoms (
				id, owner_id, scope, group_id, kind, content, keywords, speaker_role, persona_note,
				importance, confidence, status, superseded_by, source_event_id,
				valid_from, valid_to, access_count, last_used_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', '', ?, ?, ?, 0, 0, ?, ?)
		`).run(
			id, ownerId, scope, String(groupId ?? ''), kind, text, kw, resolvedSpeakerRole, noteText,
			Number(resolvedImp), Number(confidence) || 0.85,
			String(sourceEventId ?? ''), Number(validFrom) || 0, Number(validTo) || 0,
			now, now
		);
		if (favorite === true) db.prepare('INSERT INTO memory_favorites VALUES (?, ?)').run(id, now);
		indexCues(db, { memoryId: id, ownerId, scope, groupId: String(groupId ?? ''), content: text, keywords: kw });
		indexMemoryEntities(db, { memoryId: id, ownerId, scope, groupId: String(groupId ?? ''), content: text, keywords: kw, now });
		indexMemorySentences(db, { memoryId: id, content: text, now });
		linkTemporalAndCausalOnWrite(db, {
			memoryId: id,
			ownerId,
			scope,
			groupId: String(groupId ?? ''),
			kind,
			content: text,
			keywords: kw,
			causalFromIds,
			now
		});
	});
	return { stored: true, id };
}

// 自动晋升沿用 working_memory 的不透明文本主键；只撤销明确关联的派生副本。
// 历史 UUID 条目可能是用户手工置顶的，绝不按相似度或内容批删。
function invalidateWorkingCopy(db, id, now) {
	const row = db.prepare('DELETE FROM working_memory WHERE id = ? RETURNING owner_id').get(`atom:${id}`);
	if (row) {
		const key = `working_mem_rev:${row.owner_id}`;
		setKv(db, key, (Number(getKv(db, key, 0)) || 0) + 1, now);
	}
}

/**
 * 显式纠错快路径（Fast Path）：
 * 单事务内把冲突旧记忆标记 superseded + 写 superseded_by，并写入高权重 correction 新记忆。
 * 下轮立即可通过 BM25 / Cue / 0.85× 补偿召回命中，不等待向量化。
 */
export function applyCorrection(db, options) {
	return writeCorrection(db, options);
}

// Only the extractor uses probabilistic evidence. Explicit, ID-addressed edits keep their existing contract.
export function decideBelief({ content, confidence, explicit = false, repeated = false, tentative = false, reported = false }) {
	const text = String(content ?? '').trim();
	if (!text || reported || declinesMemory(text) || assessMemoryWriteSafety({ kind: 'preference', content: text }).action !== 'allow') return 'ignore';
	const score = confidence === undefined ? 0.85 : confidence;
	if (!Number.isFinite(score) || score < 0 || score > 1 || score < 0.35) return 'ignore';
	if (tentative) return 'defer';
	return explicit || score >= 0.8 || (repeated && score >= 0.55) ? 'commit' : 'defer';
}

// Pending evidence is never searchable or injected. Keep digests only; a replay is not corroboration.
export function reviseBelief(db, options, warn) {
	const { ownerId = 'user:master', scope = 'private', groupId = '', sourceEventId = '', now = Date.now() } = options;
	const content = String(options.newContent ?? options.content ?? '').trim();
	const evidence = { ...options, content };
	if (decideBelief(evidence) === 'ignore') return { ok: false, decision: 'ignore' };
	const digest = value => createHash('sha256').update(value).digest('hex');
	const fingerprint = digest(JSON.stringify([options.newContent !== undefined, options.supersedeTopic || '', content]));
	const key = [ownerId, scope, groupId, fingerprint];
	const event = sourceEventId && digest(String(sourceEventId));
	return withTransaction(db, () => {
		const where = 'owner_id = ? AND scope = ? AND group_id = ? AND fingerprint = ?';
		const prev = db.prepare(`SELECT * FROM belief_candidates WHERE ${where}`).get(...key);
		const repeated = Boolean(event && prev?.evidence_hash && event !== prev.evidence_hash && now >= prev.updated_at && now - prev.updated_at <= 14 * 86_400_000);
		const decision = decideBelief({ ...evidence, repeated });
		if (decision === 'defer') {
			if (!prev || prev.evidence_hash !== event) db.prepare(`INSERT OR REPLACE INTO belief_candidates
				(owner_id, scope, group_id, fingerprint, evidence_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)`).run(...key, event || '', now);
			return { ok: false, decision };
		}
		const result = options.newContent !== undefined
			? writeCorrection(db, options, { extracted: true, warn })
			: addMemory(db, { ...options, kind: 'preference', bypassGate: false });
		if (prev) db.prepare(`DELETE FROM belief_candidates WHERE ${where}`).run(...key);
		const ok = Boolean(result.stored || result.ok);
		return { ...result, ok, decision: ok ? 'commit' : 'ignore' };
	});
}

// 面板、工具要求精确替换。只有后台消化在主题有歧义时可以保留独立的新陈述。
export function recordExtractedCorrection(db, options, warn) {
	return reviseBelief(db, options, warn);
}

function writeCorrection(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	newContent,
	keywords = '',
	supersedeIds = [],
	supersedeTopic = '',
	sourceEventId = '',
	now = Date.now()
}, { extracted = false, warn } = {}) {
	const text = String(newContent ?? '').trim();
	if (!text) throw new Error('纠错内容不能为空');
	const newId = randomUUID();

	return withTransaction(db, () => {
		if (extracted && db.prepare(`SELECT 1 FROM memory_atoms WHERE owner_id = ? AND scope = ? AND group_id = ?
			AND kind = 'correction' AND content = ? AND (status = 'active' OR (source_event_id = ? AND source_event_id <> '')) LIMIT 1`)
			.get(ownerId, scope, groupId, text, sourceEventId)) return { ok: false };
		// 读权限不等于替换权限：私聊不能借 ID 改群记忆或 shared，群内只修改本群。
		const where = scope === 'group'
			? { sql: "status = 'active' AND scope = 'group' AND group_id = ?", params: [String(groupId ?? '')] }
			: { sql: "status = 'active' AND scope = ? AND owner_id = ?", params: [scope, ownerId] };
		// 群内同题不代表同一个人改口。后台只替换当前发言人的记录。
		if (extracted && scope === 'group') {
			where.sql += ' AND owner_id = ?';
			where.params.push(ownerId);
		}
		const targetIds = new Set(supersedeIds.map(id => String(id ?? '').trim()).filter(Boolean));
		if (supersedeIds.length) {
			const find = db.prepare(`SELECT 1 FROM memory_atoms WHERE id = ? AND ${where.sql}`);
			for (const id of targetIds) {
				if (!find.get(id, ...where.params)) targetIds.delete(id);
			}
			if (!targetIds.size) return { ok: false, error: '未找到当前范围内有效的纠错对象', superseded: [] };
		}
		if (!targetIds.size && supersedeTopic) {
			const topic = normalizeText(supersedeTopic);
			if ((topic.match(/[\p{L}\p{N}]/gu) || []).length < 2 || /^(?:这个|那个|这事|那事|这件事|那件事|之前|刚才|上次|喜欢)$/.test(topic)) {
				return { ok: false, error: '纠错主题不明确，请指定具体记忆', superseded: [] };
			}
			const candidates = db.prepare(`SELECT id, content, keywords FROM memory_atoms WHERE ${where.sql}`).iterate(...where.params);
			for (const row of candidates) {
				if (!normalizeText(row.content).includes(topic) && !normalizeText(row.keywords).includes(topic)) continue;
				if (targetIds.size) {
					if (!extracted) return { ok: false, error: '纠错主题匹配多条记忆，请指定记忆 ID', superseded: [] };
					targetIds.clear();
					warn?.('纠错主题匹配多条记忆，单独保存新陈述，保留原记录');
					break;
				}
				targetIds.add(row.id);
			}
		}

		db.prepare(`
			INSERT INTO memory_atoms (
				id, owner_id, scope, group_id, kind, content, keywords,
				importance, confidence, status, superseded_by, source_event_id,
				valid_from, valid_to, access_count, last_used_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, 'correction', ?, ?, 0.96, 1.0, 'active', '', ?, ?, 0, 1, ?, ?, ?)
		`).run(newId, ownerId, scope, String(groupId ?? ''), text, String(keywords ?? ''), String(sourceEventId ?? ''), now, now, now, now);

		const markStmt = db.prepare(`
			UPDATE memory_atoms SET status = 'superseded', superseded_by = ?, updated_at = ?,
				valid_to = CASE WHEN valid_to = 0 OR valid_to > ? THEN ? ELSE valid_to END
			WHERE id = ? AND ${where.sql}
		`);
		const delCue = db.prepare('DELETE FROM cue WHERE memory_id = ?');
		const delVec = db.prepare('DELETE FROM vec WHERE memory_id = ?');
		const delEnt = db.prepare('DELETE FROM memory_entities WHERE memory_id = ?');
		const delSentences = db.prepare('DELETE FROM memory_sentences WHERE memory_id = ?');
		const superseded = [];

		for (const oldId of targetIds) {
			const res = markStmt.run(newId, now, now, now, oldId, ...where.params);
			if (res.changes > 0) {
				invalidateWorkingCopy(db, oldId, now);
				delCue.run(oldId);
				delVec.run(oldId);
				delEnt.run(oldId);
				delSentences.run(oldId);
				deleteEdgesForMemory(db, oldId);
				upsertEdge(db, { srcId: oldId, dstId: newId, edgeType: 'causal', weight: 0.95, reason: '显式纠错替换', now });
				superseded.push(oldId);
			}
		}

		indexCues(db, { memoryId: newId, ownerId, scope, groupId: String(groupId ?? ''), content: text, keywords });
		indexMemoryEntities(db, { memoryId: newId, ownerId, scope, groupId: String(groupId ?? ''), content: text, keywords, now });
		indexMemorySentences(db, { memoryId: newId, content: text, now });
		linkTemporalAndCausalOnWrite(db, {
			memoryId: newId,
			ownerId,
			scope,
			groupId: String(groupId ?? ''),
			kind: 'correction',
			content: text,
			keywords,
			now
		});
		return { ok: true, id: newId, superseded };
	});
}

/** 查询作用域内有效记忆。 */
export function listScopedMemories(db, { ownerId = 'user:master', scope = 'private', groupId = '', limit = 100 } = {}) {
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
	return db.prepare(`
		SELECT m.* FROM memory_atoms m
		WHERE ${where.sql}
		ORDER BY m.updated_at DESC
		LIMIT ?
	`).all(...where.params, limit);
}

/** 仅当被回复实际引用或语义贴合时才增强记忆（空回复绝不误增强）。 */
export function markMemoriesUsed(db, memoryIds = [], replyText = '', now = Date.now()) {
	if (!Array.isArray(memoryIds) || memoryIds.length === 0) return [];
	const cleanReply = String(replyText ?? '').trim();
	if (!cleanReply) return [];
	const usedIds = [];
	const replyNorm = normalizeText(cleanReply);

	return withTransaction(db, () => {
		const getStmt = db.prepare("SELECT id, content, keywords FROM memory_atoms WHERE id = ? AND status = 'active'");
		const updStmt = db.prepare('UPDATE memory_atoms SET access_count = access_count + 1, last_used_at = ?, updated_at = ? WHERE id = ?');

		for (const id of memoryIds) {
			const row = getStmt.get(String(id));
			if (!row) continue;
			const cues = extractCues(`${row.content} ${row.keywords}`);
			const cueHit = cues.some((t) => {
				const nt = normalizeText(t);
				return nt && replyNorm.includes(nt);
			});
			const paraHit = cueHit || bigramDice(row.content, cleanReply) >= 0.22;
			if (!paraHit) continue;
			updStmt.run(now, now, row.id);
			usedIds.push(row.id);
		}
		return usedIds;
	});
}

/** 单条记忆级联遗忘（软删，保留在 memory_atoms 中以便恢复）。 */
export function forgetMemory(db, memoryId, now = Date.now()) {
	return withTransaction(db, () => {
		// Explicit forgetting revokes any earlier one-click archive restore.
		db.prepare('DELETE FROM memory_forgetting_ledger WHERE memory_id = ?').run(String(memoryId));
		db.prepare('DELETE FROM memory_favorites WHERE memory_id = ?').run(String(memoryId));
		return deactivateMemory(db, memoryId, now);
	});
}

// Also used inside the archive transaction; do not erase the audit trail on that path.
export function deactivateMemory(db, memoryId, now) {
	if (!db.isTransaction) throw new Error('memory deactivation requires a transaction');
	const res = db.prepare("UPDATE memory_atoms SET status = 'deleted', updated_at = ? WHERE id = ? AND status <> 'deleted'")
		.run(now, String(memoryId));
	invalidateWorkingCopy(db, memoryId, now);
	db.prepare('DELETE FROM cue WHERE memory_id = ?').run(String(memoryId));
	db.prepare('DELETE FROM vec WHERE memory_id = ?').run(String(memoryId));
	db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(String(memoryId));
	db.prepare('DELETE FROM memory_sentences WHERE memory_id = ?').run(String(memoryId));
	deleteEdgesForMemory(db, memoryId);
	return { deleted: res.changes > 0 };
}

/** 原地编辑记忆（内容变化时保留旧条为 superseded 留档并生成新条，未变仅更新元信息）。 */
export function editMemory(db, {
	id,
	content,
	kind,
	importance,
	keywords,
	scope,
	now = Date.now()
} = {}) {
	const targetId = String(id ?? '').trim();
	if (!targetId) return { ok: false, error: '缺少记忆 ID' };
	const row = db.prepare("SELECT * FROM memory_atoms WHERE id = ? AND status = 'active'").get(targetId);
	if (!row) return { ok: false, error: `未找到有效记忆 ${targetId}` };

	const nextKind = kind !== undefined ? String(kind).trim() : row.kind;
	if (!VALID_KINDS.has(nextKind)) return { ok: false, error: `非法记忆类型: ${nextKind}` };
	const nextScope = scope !== undefined ? String(scope).trim() : row.scope;
	if (!VALID_SCOPES.has(nextScope)) return { ok: false, error: `非法记忆作用域: ${nextScope}` };
	const nextImp = importance !== undefined
		? Math.max(0.1, Math.min(1.0, Number(importance) || row.importance))
		: row.importance;
	const nextKw = keywords !== undefined ? String(keywords ?? '').trim() : row.keywords;
	const nextContent = content !== undefined ? String(content).trim() : row.content;
	if (!nextContent) return { ok: false, error: '记忆内容不能为空' };

	const contentChanged = nextContent !== row.content;
	return withTransaction(db, () => {
		if (!contentChanged) {
			if (nextScope !== 'private') invalidateWorkingCopy(db, row.id, now);
			db.prepare(`
				UPDATE memory_atoms
				SET kind = ?, scope = ?, importance = ?, keywords = ?, updated_at = ?
				WHERE id = ?
			`).run(nextKind, nextScope, nextImp, nextKw, now, row.id);
			db.prepare('DELETE FROM cue WHERE memory_id = ?').run(row.id);
			db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(row.id);
			indexCues(db, { memoryId: row.id, ownerId: row.owner_id, scope: nextScope, groupId: row.group_id, content: nextContent, keywords: nextKw });
			indexMemoryEntities(db, { memoryId: row.id, ownerId: row.owner_id, scope: nextScope, groupId: row.group_id, content: nextContent, keywords: nextKw, now });
			return { ok: true, id: row.id, replaced: null };
		}

		const newId = randomUUID();
		db.prepare(`
			INSERT INTO memory_atoms (
				id, owner_id, scope, group_id, kind, content, keywords,
				importance, confidence, status, superseded_by, source_event_id,
				valid_from, valid_to, access_count, last_used_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', '', ?, ?, ?, ?, ?, ?, ?)
		`).run(
			newId, row.owner_id, nextScope, row.group_id, nextKind, nextContent, nextKw,
			nextImp, Math.max(0.9, Number(row.confidence) || 0.9),
			row.source_event_id || `edit:${row.id}`, Math.max(now, row.valid_from), row.valid_to || 0,
			row.access_count || 0, row.last_used_at || 0, row.created_at || now, now
		);
		db.prepare(`UPDATE memory_atoms SET status = 'superseded', superseded_by = ?, updated_at = ?,
			valid_to = CASE WHEN valid_to = 0 OR valid_to > ? THEN ? ELSE valid_to END WHERE id = ?`)
			.run(newId, now, now, now, row.id);
		db.prepare('UPDATE memory_favorites SET memory_id = ? WHERE memory_id = ?').run(newId, row.id);
		db.prepare('DELETE FROM memory_sentences WHERE memory_id = ?').run(row.id);
		indexMemorySentences(db, { memoryId: newId, content: nextContent, now });
		invalidateWorkingCopy(db, row.id, now);
		db.prepare('DELETE FROM cue WHERE memory_id = ?').run(row.id);
		db.prepare('DELETE FROM vec WHERE memory_id = ?').run(row.id);
		db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(row.id);
		deleteEdgesForMemory(db, row.id);
		upsertEdge(db, { srcId: row.id, dstId: newId, edgeType: 'causal', weight: 0.95, reason: '面板编辑演进', now });
		indexCues(db, { memoryId: newId, ownerId: row.owner_id, scope: nextScope, groupId: row.group_id, content: nextContent, keywords: nextKw });
		indexMemoryEntities(db, { memoryId: newId, ownerId: row.owner_id, scope: nextScope, groupId: row.group_id, content: nextContent, keywords: nextKw, now });
		linkTemporalAndCausalOnWrite(db, {
			memoryId: newId,
			ownerId: row.owner_id,
			scope: nextScope,
			groupId: row.group_id,
			kind: nextKind,
			content: nextContent,
			keywords: nextKw,
			now
		});
		return { ok: true, id: newId, replaced: row.id };
	});
}

/** 恢复已软删或被替换（superseded）的记忆为有效状态。 */
export function restoreMemory(db, memoryId, now = Date.now()) {
	const id = String(memoryId ?? '').trim();
	if (!id) return { ok: false, error: '缺少记忆 ID' };
	const row = db.prepare("SELECT * FROM memory_atoms WHERE id = ? AND status IN ('deleted', 'superseded')").get(id);
	if (!row) return { ok: false, error: '找不到可恢复的记忆' };
	return withTransaction(db, () => {
		db.prepare(`UPDATE memory_atoms SET status = 'active', superseded_by = '', updated_at = ?,
			valid_to = CASE WHEN status = 'superseded' THEN 0 ELSE valid_to END WHERE id = ?`)
			.run(now, row.id);
		db.prepare('UPDATE memory_forgetting_ledger SET restored_at = ? WHERE memory_id = ? AND restored_at = 0').run(now, id);
		indexMemorySentences(db, { memoryId: id, content: row.content, now });
		db.prepare('DELETE FROM cue WHERE memory_id = ?').run(row.id);
		db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(row.id);
		indexCues(db, { memoryId: row.id, ownerId: row.owner_id, scope: row.scope, groupId: row.group_id, content: row.content, keywords: row.keywords });
		indexMemoryEntities(db, { memoryId: row.id, ownerId: row.owner_id, scope: row.scope, groupId: row.group_id, content: row.content, keywords: row.keywords, now });
		linkTemporalAndCausalOnWrite(db, {
			memoryId: row.id,
			ownerId: row.owner_id,
			scope: row.scope,
			groupId: row.group_id,
			kind: row.kind,
			content: row.content,
			keywords: row.keywords,
			now
		});
		return { ok: true, id: row.id };
	});
}

export function buildInspectorFilterSql(filter = {}) {
	const clauses = [];
	const params = [];
	const st = String(filter.status || 'active');
	if (st === 'outdated') clauses.push("m.status IN ('deleted', 'superseded')");
	else if (st !== 'all') clauses.push("m.status = 'active'");

	if (filter.ownerId && filter.ownerId !== 'all') {
		clauses.push('m.owner_id = ?');
		params.push(String(filter.ownerId));
	}
	if (filter.scope && filter.scope !== 'all' && VALID_SCOPES.has(String(filter.scope))) {
		clauses.push('m.scope = ?');
		params.push(String(filter.scope));
	}
	if (filter.groupId) {
		clauses.push('m.group_id = ?');
		params.push(String(filter.groupId));
	}
	if (filter.kind && VALID_KINDS.has(String(filter.kind))) {
		clauses.push('m.kind = ?');
		params.push(String(filter.kind));
	}
	if (filter.tier !== undefined && filter.tier !== null && String(filter.tier).trim() !== '') {
		const tb = tierSqlBounds(filter.tier, 'm.importance');
		if (tb) {
			clauses.push(tb.sql);
			params.push(...tb.params);
		}
	}
	if (filter.q && String(filter.q).trim()) {
		const like = `%${String(filter.q).trim()}%`;
		clauses.push('(m.content LIKE ? OR m.keywords LIKE ?)');
		params.push(like, like);
	}
	if (filter.from) {
		const ms = Date.parse(`${String(filter.from).trim()}T00:00:00`);
		if (Number.isFinite(ms)) {
			clauses.push('m.created_at >= ?');
			params.push(ms);
		}
	}
	if (filter.to) {
		const ms = Date.parse(`${String(filter.to).trim()}T23:59:59.999`);
		if (Number.isFinite(ms)) {
			clauses.push('m.created_at <= ?');
			params.push(ms);
		}
	}
	return {
		sql: clauses.length > 0 ? clauses.join(' AND ') : '1 = 1',
		params
	};
}

/** 统计当前筛选条件下（忽略 tier 本身）各 1★~5★ 档位的记忆分布条数。 */
export function countInspectorTiers(db, filter = {}) {
	const baseFilter = { ...filter, tier: '' };
	const w = buildInspectorFilterSql(baseFilter);
	const row = db.prepare(`
		SELECT
			COUNT(*) AS total,
			SUM(CASE WHEN m.importance < 0.35 THEN 1 ELSE 0 END) AS t1,
			SUM(CASE WHEN m.importance >= 0.35 AND m.importance < 0.55 THEN 1 ELSE 0 END) AS t2,
			SUM(CASE WHEN m.importance >= 0.55 AND m.importance < 0.75 THEN 1 ELSE 0 END) AS t3,
			SUM(CASE WHEN m.importance >= 0.75 AND m.importance < 0.88 THEN 1 ELSE 0 END) AS t4,
			SUM(CASE WHEN m.importance >= 0.88 THEN 1 ELSE 0 END) AS t5
		FROM memory_atoms m
		WHERE ${w.sql}
	`).get(...w.params);
	return {
		total: Number(row?.total || 0),
		counts: {
			1: Number(row?.t1 || 0),
			2: Number(row?.t2 || 0),
			3: Number(row?.t3 || 0),
			4: Number(row?.t4 || 0),
			5: Number(row?.t5 || 0)
		}
	};
}

/** 批量操作记忆（支持 Dry-Run 预检，按 ids[] 或 filter 条件执行 forget / restore / importance / tier / scope）。 */
export function bulkMemories(db, { ids, filter, action, value, dryRun = false, now = Date.now() } = {}) {
	if (!['forget', 'restore', 'importance', 'tier', 'scope'].includes(String(action))) {
		return { ok: false, error: `不支持的批量操作: ${action}` };
	}
	let rows = [];
	if (Array.isArray(ids) && ids.length > 0) {
		const clean = [...new Set(ids.map(String).filter(Boolean))].slice(0, 200);
		if (clean.length > 0) {
			const ph = clean.map(() => '?').join(',');
			rows = db.prepare(`SELECT * FROM memory_atoms WHERE id IN (${ph})`).all(...clean);
		}
	} else {
		const w = buildInspectorFilterSql(filter || {});
		rows = db.prepare(`SELECT * FROM memory_atoms m WHERE ${w.sql}`).all(...w.params);
	}

	if (action === 'forget') rows = rows.filter((r) => r.status === 'active');
	else if (action === 'restore') rows = rows.filter((r) => r.status !== 'active');
	else rows = rows.filter((r) => r.status === 'active');

	if (dryRun) {
		return { ok: true, dryRun: true, matched: rows.length };
	}

	let changed = 0;
	const affectedIds = [];
	if (action === 'forget') {
		for (const r of rows) {
			if (forgetMemory(db, r.id, now).deleted) {
				changed += 1;
				affectedIds.push(r.id);
			}
		}
	} else if (action === 'restore') {
		for (const r of rows) {
			if (restoreMemory(db, r.id, now).ok) {
				changed += 1;
				affectedIds.push(r.id);
			}
		}
	} else if (action === 'importance' || action === 'tier') {
		const imp = action === 'tier'
			? tierToImportance(value)
			: Math.max(0.1, Math.min(1.0, Number(value) || 0.6));
		withTransaction(db, () => {
			const stmt = db.prepare('UPDATE memory_atoms SET importance = ?, updated_at = ? WHERE id = ?');
			for (const r of rows) {
				if (stmt.run(imp, now, r.id).changes > 0) {
					changed += 1;
					affectedIds.push(r.id);
				}
			}
		});
	} else if (action === 'scope') {
		const nextScope = String(value ?? '').trim();
		if (!VALID_SCOPES.has(nextScope)) return { ok: false, error: `非法作用域: ${nextScope}` };
		withTransaction(db, () => {
			const sAtom = db.prepare('UPDATE memory_atoms SET scope = ?, updated_at = ? WHERE id = ?');
			const sCue = db.prepare('UPDATE cue SET scope = ? WHERE memory_id = ?');
			const sEnt = db.prepare('UPDATE memory_entities SET scope = ? WHERE memory_id = ?');
			for (const r of rows) {
				if (sAtom.run(nextScope, now, r.id).changes > 0) {
					if (nextScope !== 'private') invalidateWorkingCopy(db, r.id, now);
					sCue.run(nextScope, r.id);
					sEnt.run(nextScope, r.id);
					changed += 1;
					affectedIds.push(r.id);
				}
			}
		});
	}
	return { ok: true, changed, affectedIds };
}

/** 按人级联删除全部记忆、向量、未完结事项与事件记录。 */
export function forgetPerson(db, ownerId) {
	const target = String(ownerId ?? '');
	const deleted = withTransaction(db, () => {
		const ids = db.prepare('SELECT id FROM memory_atoms WHERE owner_id = ?').all(target).map((r) => r.id);
		for (const id of ids) {
			invalidateWorkingCopy(db, id, Date.now());
			db.prepare('DELETE FROM vec WHERE memory_id = ?').run(id);
			db.prepare('DELETE FROM cue WHERE memory_id = ?').run(id);
			db.prepare('DELETE FROM memory_entities WHERE memory_id = ?').run(id);
			db.prepare('DELETE FROM memory_sentences WHERE memory_id = ?').run(id);
			deleteEdgesForMemory(db, id);
		}
		const memRes = db.prepare('DELETE FROM memory_atoms WHERE owner_id = ?').run(target);
		const loopRes = db.prepare('DELETE FROM open_loops WHERE owner_id = ?').run(target);
		const evRes = db.prepare('DELETE FROM event_ledger WHERE owner_id = ?').run(target);
		// 只处理按 owner 明确归属的记录。群级语料、无来源旧样例、其他人的备份均不按内容猜归属。
		if (/^user:[^:\s\0]+$/u.test(target)) {
			const tables = ['her_sessions', 'bookings', 'relation_events', 'memory_notes', 'turn_memory_receipts',
				'session_archives', 'proactive_alarms', 'episode_rollups', 'turn_traces', 'style_profiles', 'person_dialect',
				'episode_blocks', 'session_checkpoints', 'rituals', 'emotion_episodes', 'insight_nodes', 'life_draftbox',
				'sticker_events', 'working_memory', 'cue', 'memory_entities'];
			for (const table of tables) db.prepare(`DELETE FROM ${table} WHERE owner_id = ?`).run(target);
			const canonical = target.slice(5);
			db.prepare('DELETE FROM slang_entries WHERE scope = ?').run(`private:${target}`);
			db.prepare('DELETE FROM person_edges WHERE a IN (?, ?) OR b IN (?, ?)').run(canonical, target, canonical, target);
			for (const table of ['timeline_signals', 'cognitive_briefs', 'belief_candidates']) {
				db.prepare(`DELETE FROM ${table} WHERE owner_id = ?`).run(target);
			}
			db.prepare('DELETE FROM kv WHERE key IN (?, ?)').run(`affect.person.${target}`, `chunker.last_ts.owner:${target}:private:`);
			const rev = `working_mem_rev:${target}`;
			setKv(db, rev, (Number(getKv(db, rev, 0)) || 0) + 1);
			const taught = getKv(db, USER_TAUGHT_MEMES_KV);
			if (Array.isArray(taught) && taught.some(e => e?.ownerId === target)) {
				setKv(db, USER_TAUGHT_MEMES_KV, taught.filter(e => e?.ownerId !== target));
			}
		}
		forgetRhythm(db, target);
		forgetPersonalExemplars(db, target);
		return {
			memoriesDeleted: memRes.changes,
			openLoopsDeleted: loopRes.changes,
			eventsDeleted: evRes.changes
		};
	});
	radarFor(db).forget(target);
	groupSocialFor(db).forget(target);
	return deleted;
}

export function addOpenLoop(db, { ownerId = 'user:master', scope = 'private', groupId = '', topic, detail = '', dueAt = 0, timingWindow = '2-14d', pickupStrategy = 'casual_ask', now = Date.now() }) {
	const cleanTopic = String(topic ?? '').trim().slice(0, 80);
	const cleanDetail = String(detail ?? '').trim();
	const grp = String(groupId ?? '');
	const existing = db.prepare(`SELECT id, topic, detail FROM open_loops
		WHERE status = 'open' AND owner_id = ? AND scope = ? AND group_id = ?
		ORDER BY updated_at DESC LIMIT 30`).all(String(ownerId), scope, grp);
	for (const row of existing) {
		if (bigramDice(row.topic, cleanTopic) >= 0.72 || (cleanDetail && row.detail && bigramDice(row.detail, cleanDetail) >= 0.78)) {
			db.prepare("UPDATE open_loops SET detail = COALESCE(NULLIF(?, ''), detail), due_at = CASE WHEN ? > 0 THEN ? ELSE due_at END, updated_at = ? WHERE id = ?")
				.run(cleanDetail, Number(dueAt) || 0, Number(dueAt) || 0, now, row.id);
			return { id: row.id, deduplicated: true };
		}
	}
	const id = randomUUID();
	db.prepare(`
		INSERT INTO open_loops (id, owner_id, scope, group_id, topic, detail, due_at, timing_window, pickup_strategy, status, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
	`).run(id, ownerId, scope, grp, cleanTopic, cleanDetail, Number(dueAt) || 0, String(timingWindow || '2-14d'), String(pickupStrategy || 'casual_ask'), now, now);
	return { id };
}

export function listOpenLoops(db, { ownerId = 'user:master', scope = 'private', groupId = '', limit = 10 } = {}) {
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: '' });
	const sql = where.sql.replace("status = 'active'", "status = 'open'");
	return db.prepare(`SELECT * FROM open_loops WHERE ${sql} ORDER BY due_at ASC, updated_at DESC LIMIT ?`)
		.all(...where.params, limit);
}

export function resolveOpenLoop(db, id, now = Date.now()) {
	const res = db.prepare("UPDATE open_loops SET status = 'resolved', updated_at = ? WHERE id = ?").run(now, String(id));
	return res.changes > 0;
}

export function recordEvent(db, { sessionId = 'default', channelId = '', ownerId = 'user:master', role = 'user', content, msgId = '', now = Date.now() }) {
	const id = randomUUID();
	// 保留事件时序和消息去重键，不把拒记原文交给夜间摘要、语料学习或切片。
	if (role === 'user' && declinesMemory(content)) content = '[本轮不记忆]';
	db.prepare(`
		INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`).run(id, String(sessionId), String(channelId), String(ownerId), String(role), String(content ?? ''), String(msgId ?? ''), now);
	return id;
}
