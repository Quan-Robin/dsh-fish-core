/**
 * dream-proposals.js —— 可审阅、可撤回的梦境巩固提案（零自动覆盖、事务级回滚）。
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from './db.js';
import { isLiveAtom, isLiveEvent } from './store.js';
import { mayProject, mayProjectEvent, DURABLE_ATOM_SQL } from './projection.js';
import { temporalValue } from './temporal-forgetting.js';
import { isInternalHostSessionId } from '../host/adapter.js';
import { reviseInsight } from '../cognition/assumption-reopen.js';

const DAY_MS = 86_400_000;
const INITIALIZED_DBS = new WeakSet();

export function ensureDreamProposalsTable(db) {
	if (!db || INITIALIZED_DBS.has(db)) return;
	db.exec(`
		CREATE TABLE IF NOT EXISTS dream_proposals (
			id                   TEXT PRIMARY KEY,
			owner_id             TEXT NOT NULL DEFAULT 'user:master',
			scope                TEXT NOT NULL DEFAULT 'private',
			kind                 TEXT NOT NULL,
			summary              TEXT NOT NULL,
			payload_json         TEXT NOT NULL DEFAULT '{}',
			source_atom_ids_json TEXT NOT NULL DEFAULT '[]',
			status               TEXT NOT NULL DEFAULT 'pending',
			applied_result_json  TEXT NOT NULL DEFAULT '{}',
			created_at           INTEGER NOT NULL,
			updated_at           INTEGER NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_dream_proposals_owner ON dream_proposals(owner_id, status, created_at DESC);
	`);
	INITIALIZED_DBS.add(db);
}

function safeJsonParse(raw, fallback) {
	try {
		const v = JSON.parse(String(raw ?? ''));
		return v ?? fallback;
	} catch {
		return fallback;
	}
}

function usableEvidence(db, ids, owner, scope, now, group = '') {
	if (!Array.isArray(ids) || !ids.length || ids.length > 64) return false;
	const read = db.prepare('SELECT * FROM memory_atoms WHERE id = ?');
	const event = db.prepare('SELECT created_at FROM event_ledger WHERE id = ?');
	return ids.every(id => {
		const m = typeof id === 'string' && read.get(id);
		return m && m.owner_id === owner && m.scope === scope && m.group_id === group && m.created_at <= now &&
			isLiveAtom(db, m, { now }) && mayProject(m, { group:scope === 'group' }) &&
			(!m.source_event_id || /^(?:fish-soul|edit):/u.test(m.source_event_id) ||
				(event.get(m.source_event_id)?.created_at <= now && mayProjectEvent(db,m.source_event_id,{ now })));
	});
}

function privateEvent(db, event, owner, now) {
	if (!event || !/^(?:private|dsh):.+$/u.test(event.channel_id)) return false;
	const helper = id => isInternalHostSessionId(id) || /^(?:mentor|script|replay|eval)-/iu.test(id);
	return event.owner_id === owner && event.role === 'user' && !helper(event.session_id) &&
		!helper(event.channel_id.slice(event.channel_id.indexOf(':') + 1)) &&
		event.created_at <= now && isLiveEvent(db, event, now) && mayProjectEvent(db, event.id, { now });
}

// 老管线没有带 cueId 时，仅允许同一时刻、唯一且文字对得上的发言；不沿相似主题猜测来源。
function challengeEvent(db, insight, now) {
	const cue = insight.reopen_cue_id;
	const reason = insight.reopen_reason.replace(/^[a-z_]+:/u, '').trim();
	const rows = cue ? [db.prepare('SELECT * FROM event_ledger WHERE id = ?').get(cue)] :
		reason && db.prepare(`SELECT * FROM event_ledger WHERE owner_id = ? AND created_at = ?
			AND role = 'user' AND ((? = 'private' AND channel_id NOT GLOB 'group:*') OR channel_id = ?)
			AND instr(content, ?) > 0 LIMIT 2`)
			.all(insight.owner_id, insight.reopened_at, insight.scope, 'group:' + insight.group_id, reason);
	const event = rows?.length === 1 && rows[0];
	const valid = insight.scope === 'private' ? privateEvent(db, event, insight.owner_id, now) :
		insight.scope === 'group' && insight.group_id && event?.channel_id === 'group:' + insight.group_id &&
		event.owner_id === insight.owner_id && event.role === 'user' && isLiveEvent(db,event,now) &&
		mayProjectEvent(db,event.id,{ now,group:true });
	return valid && (!reason || event.content.includes(reason)) && event.created_at <= insight.reopened_at &&
		event.created_at >= insight.created_at ? event : null;
}

// 兼容曾由面板手动建立、没有对话事件的印象；有任一对话来源就必须同时核实本次反例。
function reviewCue(db, ins, ids, now) {
	const event = challengeEvent(db, ins, now);
	if (event) return event.id;
	if (ins.reopen_cue_id || db.prepare(`SELECT 1 FROM memory_atoms WHERE id IN (SELECT value FROM json_each(?))
		AND source_event_id <> '' LIMIT 1`).get(JSON.stringify(ids))) return null;
	return '';
}

// 陈旧只是一种处置分类，不是新的相处证据。保留收藏、关联历史、置顶和近期突触保护。
function archiveOption(db, m, now, staleDays) {
	if (!['fact','event','episode'].includes(m.kind) || m.importance >= 0.4 || m.access_count || m.superseded_by ||
		!isLiveAtom(db, m, { now }) || !mayProject(m, { group:m.scope === 'group' })) return false;
	const protectedRow = db.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM memory_favorites WHERE memory_id = ?)
		OR EXISTS (SELECT 1 FROM memory_forgetting_ledger WHERE memory_id = ?)
		OR EXISTS (SELECT 1 FROM memory_atoms WHERE superseded_by = ?)
		OR EXISTS (SELECT 1 FROM working_memory WHERE owner_id = ? AND (pinned = 1 OR importance = 'critical')
			AND (id = 'atom:' || ? OR content = ?))
		OR EXISTS (SELECT 1 FROM memory_capture_ledger WHERE owner_id = ? AND scope = ? AND group_id = ?
			AND status = 'active' AND (tag_atom_id = ? OR captured_by_atom_id = ?) AND created_at BETWEEN ? AND ?)`)
		.get(m.id,m.id,m.id,m.owner_id,m.id,m.content,m.owner_id,m.scope,m.group_id,m.id,m.id,now - 30 * DAY_MS,now);
	return !protectedRow && temporalValue(m, now, { minAgeDays:staleDays }).eligible;
}

/**
 * ConsolidationMeta：按 (since, now] 重算，绝不落候选正文、升级置信度或发起追问。
 * decisions = 可采取的处置，proposals = 有新依据的子集；重复读取、后台 touch 和时间流逝不是依据。
 */
export function evaluateConsolidationMeta(db, {
	ownerId = 'user:master', scope = 'private', groupId = '', now = Date.now(), since = now - DAY_MS,
	limit = 12, enabled = true
} = {}) {
	const decisions = [], proposals = [];
	const out = { since, now, decisions, proposals, quiet:true };
	if (!db || enabled !== true || scope !== 'private' || groupId !== '' || !/^user:[^:\s\0]+$/u.test(ownerId) ||
		!Number.isSafeInteger(now) || !Number.isSafeInteger(since) || since > now ||
		!db.prepare('SELECT 1 FROM person WHERE canonical_id = ?').get(ownerId.slice(5))) return out;
	const cap = Math.min(40, Math.max(1, Math.trunc(Number(limit) || 12)));
	const add = (action, basis, sourceIds, at, fresh) => {
		const decision = { action, basis, sourceIds, at };
		decisions.push(decision);
		if (fresh && at > since && at <= now && proposals.length < cap) proposals.push(decision);
	};

	const reopened = db.prepare(`SELECT * FROM insight_nodes WHERE owner_id = ? AND scope = 'private' AND group_id = ''
		AND state = 'reopened' AND refuted = 0 AND reopened_at BETWEEN 1 AND ? ORDER BY reopened_at DESC, id LIMIT 32`).all(ownerId,now);
	for (const ins of reopened) {
		const ids = safeJsonParse(ins.evidence_ids_json, []);
		const question = challengeEvent(db, ins, now);
		if (question && usableEvidence(db, ids, ownerId, scope, now)) {
			add('reopen','challenged_impression',[ins.id, ...ids, question.id],question.created_at,true);
		}
	}
	// 同一张贴图在同一私聊中，实际被接住和明确被拒是不同的外部结果。沉默不是负反馈。
	const reactions = db.prepare(`SELECT id, sticker_id, channel_id, outcome, created_at FROM sticker_events
		WHERE owner_id = ? AND (channel_id GLOB 'private:?*' OR channel_id = 'dsh:main')
		AND outcome IN ('replied','mimicked','complained') AND sticker_id <> '' AND created_at <= ?
		ORDER BY created_at DESC, rowid DESC LIMIT 96`).all(ownerId,now);
	const seenReactions = new Map();
	for (const r of reactions) {
		const key = JSON.stringify([r.channel_id, r.sticker_id]);
		const latest = seenReactions.get(key);
		if (!latest) seenReactions.set(key, r);
		else if (latest.created_at > r.created_at && latest.created_at > since) {
			if ((latest.outcome === 'complained') !== (r.outcome === 'complained')) {
				add('reopen','different_outcomes',[r.id, latest.id],latest.created_at,true);
			}
			seenReactions.set(key, { created_at:0 });
		}
	}
	const old = db.prepare(`SELECT * FROM memory_atoms WHERE owner_id = ? AND scope = 'private' AND group_id = ''
		AND status = 'active' AND kind IN ('fact','event','episode') AND importance < 0.4 AND access_count = 0
		AND created_at <= ? ORDER BY created_at, id LIMIT 32`).all(ownerId,now - 90 * DAY_MS);
	const fading = new Set(old.filter(m => archiveOption(db,m,now,90)).map(m => m.id));
	const rows = db.prepare(`SELECT m.*, e.created_at AS event_time FROM memory_atoms m
		JOIN event_ledger e ON e.id = m.source_event_id AND e.owner_id = m.owner_id
		WHERE m.owner_id = ? AND m.scope = 'private' AND m.group_id = '' AND m.status = 'active'
			AND m.speaker_role = 'user' AND m.source_origin = 'direct_user' AND m.kind <> 'preference'
			AND m.created_at <= ? AND m.valid_from <= ? AND e.created_at <= ? AND ${DURABLE_ATOM_SQL}
		ORDER BY e.created_at DESC, m.rowid DESC LIMIT 128`).all(ownerId,now,now,now);
	const eventById = db.prepare('SELECT * FROM event_ledger WHERE id = ?');
	const topics = new Map(), seen = new Set(), unique = [];
	// 重复原话的时间归属第一次有效事件；不能用最后一次复读给旧证据换日期。
	for (const m of rows.reverse()) {
		if (fading.has(m.id)) continue;
		const e = eventById.get(m.source_event_id);
		if (!privateEvent(db, e, ownerId, now) || !isLiveAtom(db, m, { now }) ||
			!e.content.includes(m.content) || !m.content.trim() || seen.has(e.content.trim())) continue;
		seen.add(e.content.trim());
		unique.push(m);
	}
	for (const m of unique.reverse()) {
		const feedback = m.kind === 'correction' || m.kind === 'boundary';
		add('keep_verbatim',feedback ? 'explicit_feedback' : 'user_words',[m.id, m.source_event_id],m.event_time,feedback);
		if (!['event','episode'].includes(m.kind)) continue;
		const label = m.keywords.split(/[，、,;；\s]+/u).find(k => k.length >= 2 && m.content.includes(k));
		if (!label) continue;
		const other = topics.get(label);
		if (!other) topics.set(label, m);
		else if (other.event_time - m.event_time >= DAY_MS && m.content !== other.content &&
			other.source_event_id !== m.source_event_id && other.event_time > since) {
			add('abstract_revisable','new_experience',[m.id, other.id, m.source_event_id, other.source_event_id],other.event_time,true);
			topics.delete(label);
		}
	}
	for (const m of old) {
		if (fading.has(m.id)) add('archive_low_utility','stale_low_utility',[m.id],m.created_at,false);
	}
	out.quiet = !proposals.length;
	return out;
}

/**
 * 确定性扫描生成可审阅提案（绝不自动修改记忆或洞察）。
 */
export function generateDreamProposals(db, {
	ownerId = 'user:master',
	scope = 'private',
	maxProposals = 4,
	staleDays = 90,
	now = Date.now()
} = {}) {
	if (!db) return [];
	ensureDreamProposalsTable(db);
	const oid = String(ownerId || 'user:master');
	const normScope = scope === 'group' ? 'group' : 'private';
	const cap = Math.max(1, Math.min(12, Math.floor(Number(maxProposals) || 4)));

	const existingPending = db.prepare(`
		SELECT * FROM dream_proposals
		WHERE owner_id = ? AND scope = ? AND status = 'pending'
	`).all(oid, normScope);
	const existingKeys = new Set(existingPending.filter(r => validProposal(db,r,now)).map((r) => {
		const p = safeJsonParse(r.payload_json, {});
		return `${r.kind}:${p.targetId || ''}`;
	}));

	const created = [];
	const insert = db.prepare(`
		INSERT INTO dream_proposals (
			id, owner_id, scope, kind, summary, payload_json, source_atom_ids_json, status, applied_result_json, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', '{}', ?, ?)
	`);

	// 1) 待核实（reopened）洞察 → 提议修订或确认
	try {
		const reopened = db.prepare(`
			SELECT * FROM insight_nodes
			WHERE owner_id = ? AND scope = ? AND refuted = 0 AND state = 'reopened'
			ORDER BY reopened_at DESC LIMIT ?
		`).all(oid, normScope, cap);
		for (const ins of reopened) {
			if (created.length >= cap) break;
			const key = `insight_revise:${ins.id}`;
			if (existingKeys.has(key)) continue;
			const evIds = safeJsonParse(ins.evidence_ids_json, []);
			if (!usableEvidence(db, evIds, oid, normScope, now, ins.group_id) || ins.reopened_at > now) continue;
			const cueId = reviewCue(db, ins, evIds, now);
			if (cueId === null) continue;
			const reasonClean = String(ins.reopen_reason || '').replace(/^[a-z_]+:/, '').trim().slice(0, 36);
			const nextStatement = reasonClean
				? `${String(ins.statement || '').split(/[：:]/)[0] || '相处印象'}：${reasonClean}`
				: String(ins.statement || '').slice(0, 64);
			const summary = `修订旧印象「${String(ins.statement || '').slice(0, 20)}」→「${nextStatement.slice(0, 24)}」`;
			const payload = { targetId: ins.id, nextStatement, reason: reasonClean || 'dream_review', reopenedAt:ins.reopened_at, cueId };
			const liveEv = evIds;
			const id = `drm_${randomUUID()}`;
			insert.run(id, oid, normScope, 'insight_revise', summary, JSON.stringify(payload), JSON.stringify(liveEv), now, now);
			existingKeys.add(key);
			created.push({ id, kind: 'insight_revise', summary, payload, sourceAtomIds: liveEv, status: 'pending' });
		}
	} catch { /* table absent */ }

	// 2) 陈旧低价值记忆 → 提议可逆归档（绝不触碰 correction/boundary/promise）
	if (created.length < cap) {
		const cutoff = now - Math.max(7, Number(staleDays) || 90) * DAY_MS;
		const staleRows = db.prepare(`
			SELECT * FROM memory_atoms
			WHERE owner_id = ? AND scope = ? AND status = 'active'
				AND kind IN ('fact','event','episode') AND immortal = 0
				AND importance < 0.4 AND access_count = 0 AND updated_at <= ?
			ORDER BY importance ASC, updated_at ASC
			LIMIT ?
		`).all(oid, normScope, cutoff, cap - created.length);
		for (const row of staleRows) {
			const key = `memory_archive_candidate:${row.id}`;
			if (existingKeys.has(key)) continue;
			if (!archiveOption(db, row, now, staleDays)) continue;
			const summary = `建议归档陈旧低权记忆「${String(row.content || '').slice(0, 26)}」`;
			const payload = { targetId: row.id, staleDays };
			const id = `drm_${randomUUID()}`;
			insert.run(id, oid, normScope, 'memory_archive_candidate', summary, JSON.stringify(payload), JSON.stringify([row.id]), now, now);
			existingKeys.add(key);
			created.push({ id, kind: 'memory_archive_candidate', summary, payload, sourceAtomIds: [row.id], status: 'pending' });
		}
	}
	return created;
}

// 提案已应用时只允许“本次归档”这一种失效；显式撤回、换手和权限收紧一律优先。
function currentArchive(db, row, now) {
	const { atomId } = safeJsonParse(row.applied_result_json, {}) || {};
	if (typeof atomId !== 'string' || row.status !== 'applied' || row.kind !== 'memory_archive_candidate') return false;
	const m = db.prepare(`SELECT * FROM memory_atoms WHERE id = ? AND owner_id = ? AND scope = ?
		AND status = 'superseded' AND superseded_by = '' AND updated_at = ?`).get(atomId,row.owner_id,row.scope,row.updated_at);
	return Boolean(m && mayProject(m,{ group:m.scope === 'group' }) && isLiveAtom(db,{ ...m,status:'active' },{ now }));
}

function validProposal(db, row, now) {
	const ids = safeJsonParse(row.source_atom_ids_json, []);
	const p = safeJsonParse(row.payload_json, {});
	if (typeof p?.targetId !== 'string' || !p.targetId || row.created_at > now) return false;
	const atom = row.kind === 'memory_archive_candidate';
	if (atom && row.status === 'applied') return currentArchive(db,row,now);
	const target = atom ? db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(p.targetId || '') :
		db.prepare('SELECT * FROM insight_nodes WHERE id = ?').get(p.targetId || '');
	if (!target || target.owner_id !== row.owner_id || target.scope !== row.scope ||
		!usableEvidence(db, ids, row.owner_id, row.scope, now, target.group_id)) return false;
	if (atom) return ids.length === 1 && ids[0] === target.id &&
		(row.status !== 'pending' || archiveOption(db, target, now, p.staleDays));
	const cue = reviewCue(db, target, ids, now);
	return (row.status !== 'pending' || target.state === 'reopened') && !target.refuted && target.reopened_at <= row.created_at &&
		(!p.reopenedAt || p.reopenedAt === target.reopened_at) &&
		JSON.stringify(ids) === JSON.stringify(safeJsonParse(target.evidence_ids_json, [])) &&
		cue !== null && (p.cueId === undefined || p.cueId === cue);
}

export function listDreamProposals(db, { ownerId = 'user:master', status = 'pending', limit = 20, now = Date.now() } = {}) {
	if (!db) return [];
	ensureDreamProposalsTable(db);
	const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
	const rows = status === 'all'
		? db.prepare('SELECT * FROM dream_proposals WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), cap)
		: db.prepare('SELECT * FROM dream_proposals WHERE owner_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), String(status), cap);
	return rows.filter(r => validProposal(db, r, now)).map((r) => ({
		id: r.id,
		ownerId: r.owner_id,
		scope: r.scope,
		kind: r.kind,
		summary: r.summary,
		payload: safeJsonParse(r.payload_json, {}),
		sourceAtomIds: safeJsonParse(r.source_atom_ids_json, []),
		status: r.status,
		appliedResult: safeJsonParse(r.applied_result_json, {}),
		createdAt: r.created_at,
		updatedAt: r.updated_at
	}));
}

export function applyDreamProposal(db, id, { now = Date.now() } = {}) {
	if (!db || !id) return { ok: false, error: 'missing_id' };
	ensureDreamProposalsTable(db);
	return withTransaction(db, () => {
		const row = db.prepare('SELECT * FROM dream_proposals WHERE id = ?').get(String(id));
		if (!row) return { ok: false, error: 'not_found' };
		if (row.status !== 'pending') return { ok: false, error: `invalid_status:${row.status}` };
		if (!validProposal(db, row, now)) return { ok:false, error:'source_stale' };
		const payload = safeJsonParse(row.payload_json, {});
		let appliedResult = null;

		if (row.kind === 'insight_revise') {
			const oldIns = db.prepare('SELECT id, state, refuted FROM insight_nodes WHERE id = ?').get(String(payload.targetId || ''));
			if (!oldIns || oldIns.refuted === 1 || oldIns.state === 'revised') {
				return { ok: false, error: 'target_stale' };
			}
			const rev = reviseInsight(db, oldIns.id, {
				statement: String(payload.nextStatement || ''),
				reason: String(payload.reason || 'dream_applied'),
				now
			});
			if (!rev) return { ok: false, error: 'revise_failed' };
			appliedResult = { kind: 'insight_revise', oldInsightId: oldIns.id, previousState: oldIns.state, newInsightId: rev.id };
		} else if (row.kind === 'memory_archive_candidate') {
			const atom = db.prepare('SELECT id, status, updated_at FROM memory_atoms WHERE id = ?').get(String(payload.targetId || ''));
			if (!atom || atom.status !== 'active') return { ok: false, error: 'target_stale' };
			db.prepare("UPDATE memory_atoms SET status = 'superseded', updated_at = ? WHERE id = ?").run(now, atom.id);
			appliedResult = { kind: 'memory_archive_candidate', atomId: atom.id, previousStatus: 'active', previousUpdatedAt: Number(atom.updated_at) || 0 };
		} else {
			return { ok: false, error: 'unknown_kind' };
		}

		db.prepare("UPDATE dream_proposals SET status = 'applied', applied_result_json = ?, updated_at = ? WHERE id = ?")
			.run(JSON.stringify(appliedResult), now, row.id);
		return { ok: true, id: row.id, status: 'applied', appliedResult };
	});
}

export function rejectDreamProposal(db, id, { now = Date.now() } = {}) {
	if (!db || !id) return { ok: false, error: 'missing_id' };
	ensureDreamProposalsTable(db);
	const ch = db.prepare("UPDATE dream_proposals SET status = 'rejected', updated_at = ? WHERE id = ? AND status = 'pending'")
		.run(now, String(id)).changes;
	return ch > 0 ? { ok: true, id: String(id), status: 'rejected' } : { ok: false, error: 'not_pending' };
}

export function undoDreamProposal(db, id, { now = Date.now() } = {}) {
	if (!db || !id) return { ok: false, error: 'missing_id' };
	ensureDreamProposalsTable(db);
	return withTransaction(db, () => {
		const row = db.prepare('SELECT * FROM dream_proposals WHERE id = ?').get(String(id));
		if (!row) return { ok: false, error: 'not_found' };
		if (row.status !== 'applied') return { ok: false, error: `invalid_status:${row.status}` };
		if (!validProposal(db,row,now)) return { ok:false, error:'source_stale' };
		const snap = safeJsonParse(row.applied_result_json, {});

		if (snap.kind === 'insight_revise' && snap.oldInsightId) {
			const prior = db.prepare('SELECT * FROM insight_nodes WHERE id = ?').get(snap.oldInsightId);
			if (!prior || prior.refuted || prior.state !== 'revised' || prior.owner_id !== row.owner_id) {
				return { ok:false, error:'source_stale' };
			}
			if (snap.newInsightId) {
				db.prepare("UPDATE insight_nodes SET refuted = 1, state = 'refuted', confidence = 0.0, updated_at = ? WHERE id = ?")
					.run(now, String(snap.newInsightId));
			}
			db.prepare('UPDATE insight_nodes SET state = ?, refuted = 0, updated_at = ? WHERE id = ?')
				.run(String(snap.previousState || 'reopened'), now, String(snap.oldInsightId));
		} else if (snap.kind === 'memory_archive_candidate' && snap.atomId) {
			// 只撤销本提案留下的那一次归档。后来的遗忘、改口或再编辑优先。
			const changed = db.prepare(`UPDATE memory_atoms SET status = 'active', updated_at = ?
				WHERE id = ? AND owner_id = ? AND scope = ? AND status = 'superseded' AND superseded_by = '' AND updated_at = ?`)
				.run(Number(snap.previousUpdatedAt) || now, String(snap.atomId), row.owner_id, row.scope, row.updated_at);
			if (!changed.changes) return { ok:false, error:'source_stale' };
		}

		db.prepare("UPDATE dream_proposals SET status = 'undone', updated_at = ? WHERE id = ?").run(now, row.id);
		return { ok: true, id: row.id, status: 'undone' };
	});
}

export function revokeDreamProposalsByAtomIds(db, atomIds = [], { now = Date.now() } = {}) {
	if (!db) return 0;
	const idSet = new Set((Array.isArray(atomIds) ? atomIds : [atomIds]).map((x) => String(x || '').trim()).filter(Boolean));
	if (idSet.size === 0) return 0;
	try {
		ensureDreamProposalsTable(db);
		const rows = db.prepare("SELECT id, source_atom_ids_json FROM dream_proposals WHERE status = 'pending'").all();
		const upd = db.prepare("UPDATE dream_proposals SET status = 'rejected', updated_at = ? WHERE id = ?");
		let count = 0;
		for (const r of rows) {
			const ids = safeJsonParse(r.source_atom_ids_json, []);
			if (Array.isArray(ids) && ids.some((aid) => idSet.has(String(aid)))) {
				count += upd.run(now, r.id).changes;
			}
		}
		return count;
	} catch {
		return 0;
	}
}

export function purgeDreamProposalsForOwner(db, ownerId) {
	const oid = String(ownerId || '').trim();
	if (!db || !oid) return 0;
	try {
		ensureDreamProposalsTable(db);
		return db.prepare('DELETE FROM dream_proposals WHERE owner_id = ?').run(oid).changes;
	} catch {
		return 0;
	}
}
