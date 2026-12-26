/**
 * dream-proposals.js —— 可审阅、可撤回的梦境巩固提案（零自动覆盖、事务级回滚）。
 */
import { randomUUID } from 'node:crypto';
import { withTransaction } from './db.js';
import { isLiveAtom } from './store.js';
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
		SELECT kind, payload_json FROM dream_proposals
		WHERE owner_id = ? AND scope = ? AND status = 'pending'
	`).all(oid, normScope);
	const existingKeys = new Set(existingPending.map((r) => {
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
			const liveEv = Array.isArray(evIds)
				? evIds.filter((aid) => {
					const atom = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(String(aid));
					return atom && isLiveAtom(db, atom, { now });
				})
				: [];
			if (evIds.length > 0 && liveEv.length === 0) continue;
			const reasonClean = String(ins.reopen_reason || '').replace(/^[a-z_]+:/, '').trim().slice(0, 36);
			const nextStatement = reasonClean
				? `${String(ins.statement || '').split(/[：:]/)[0] || '相处印象'}：${reasonClean}`
				: String(ins.statement || '').slice(0, 64);
			const summary = `修订旧印象「${String(ins.statement || '').slice(0, 20)}」→「${nextStatement.slice(0, 24)}」`;
			const payload = { targetId: ins.id, nextStatement, reason: reasonClean || 'dream_review' };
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
				AND kind NOT IN ('correction', 'boundary', 'promise')
				AND importance < 0.4 AND access_count = 0 AND updated_at <= ?
			ORDER BY importance ASC, updated_at ASC
			LIMIT ?
		`).all(oid, normScope, cutoff, cap - created.length);
		for (const row of staleRows) {
			const key = `memory_archive_candidate:${row.id}`;
			if (existingKeys.has(key)) continue;
			if (!isLiveAtom(db, row, { now })) continue;
			const summary = `建议归档陈旧低权记忆「${String(row.content || '').slice(0, 26)}」`;
			const payload = { targetId: row.id };
			const id = `drm_${randomUUID()}`;
			insert.run(id, oid, normScope, 'memory_archive_candidate', summary, JSON.stringify(payload), JSON.stringify([row.id]), now, now);
			existingKeys.add(key);
			created.push({ id, kind: 'memory_archive_candidate', summary, payload, sourceAtomIds: [row.id], status: 'pending' });
		}
	}
	return created;
}

export function listDreamProposals(db, { ownerId = 'user:master', status = 'pending', limit = 20 } = {}) {
	if (!db) return [];
	ensureDreamProposalsTable(db);
	const cap = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
	const rows = status === 'all'
		? db.prepare('SELECT * FROM dream_proposals WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), cap)
		: db.prepare('SELECT * FROM dream_proposals WHERE owner_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?').all(String(ownerId), String(status), cap);
	return rows.map((r) => ({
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
		const snap = safeJsonParse(row.applied_result_json, {});

		if (snap.kind === 'insight_revise' && snap.oldInsightId) {
			if (snap.newInsightId) {
				db.prepare("UPDATE insight_nodes SET refuted = 1, state = 'refuted', confidence = 0.0, updated_at = ? WHERE id = ?")
					.run(now, String(snap.newInsightId));
			}
			db.prepare('UPDATE insight_nodes SET state = ?, refuted = 0, updated_at = ? WHERE id = ?')
				.run(String(snap.previousState || 'reopened'), now, String(snap.oldInsightId));
		} else if (snap.kind === 'memory_archive_candidate' && snap.atomId) {
			db.prepare("UPDATE memory_atoms SET status = ?, updated_at = ? WHERE id = ?")
				.run(String(snap.previousStatus || 'active'), Number(snap.previousUpdatedAt) || now, String(snap.atomId));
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
