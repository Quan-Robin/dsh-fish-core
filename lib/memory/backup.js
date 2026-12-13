/**
 * backup.js —— 可迁移三层记忆快照导出与恢复（严禁包含令牌/密码/密钥）。
 */
import { createHash } from 'node:crypto';
import { withTransaction } from './db.js';
import { indexMemoryEntities } from './entities.js';
import { exportExemplars, restoreOrigin } from './style-origins.js';

export const BACKUP_FORMAT_VERSION = 1;

function computePayloadHash(payload) {
	const base = {
		version: payload.version,
		ownerId: payload.ownerId,
		workingMemory: payload.workingMemory ?? [],
		notes: payload.notes ?? [],
		memories: payload.memories ?? [],
		openLoops: payload.openLoops ?? [],
		styleExemplars: payload.styleExemplars ?? []
	};
	if (payload.edges !== undefined || payload.cues !== undefined || payload.entities !== undefined || payload.episodeRollups !== undefined) {
		base.edges = payload.edges ?? [];
		base.cues = payload.cues ?? [];
		base.entities = payload.entities ?? [];
		base.episodeRollups = payload.episodeRollups ?? [];
	}
	return createHash('sha256').update(JSON.stringify(base), 'utf8').digest('hex');
}

export function exportBackupSnapshot(db, { ownerId = 'user:master', now = Date.now() } = {}) {
	const owner = String(ownerId);
	const memories = db.prepare("SELECT * FROM memory_atoms WHERE owner_id = ? AND status <> 'deleted'").all(owner);
	const memIds = memories.map((m) => String(m.id)).filter(Boolean);
	let edges = [];
	let cues = [];
	if (memIds.length > 0) {
		const ph = memIds.map(() => '?').join(',');
		edges = db.prepare(`SELECT * FROM memory_edges WHERE src_id IN (${ph}) OR dst_id IN (${ph})`).all(...memIds, ...memIds);
		cues = db.prepare(`SELECT * FROM cue WHERE memory_id IN (${ph})`).all(...memIds);
	}
	const entities = db.prepare('SELECT * FROM memory_entities WHERE owner_id = ?').all(owner);
	const episodeRollups = db.prepare('SELECT * FROM episode_rollups WHERE owner_id = ?').all(owner);
	const payload = {
		version: BACKUP_FORMAT_VERSION,
		exportedAt: now,
		ownerId: owner,
		workingMemory: db.prepare('SELECT * FROM working_memory WHERE owner_id = ?').all(owner),
		notes: db.prepare('SELECT * FROM memory_notes WHERE owner_id = ?').all(owner),
		memories,
		openLoops: db.prepare('SELECT * FROM open_loops WHERE owner_id = ?').all(owner),
		styleExemplars: exportExemplars(db, owner),
		edges,
		cues,
		entities,
		episodeRollups
	};
	return {
		...payload,
		integrityHash: computePayloadHash(payload)
	};
}

export function importBackupSnapshot(db, snapshot, { now = Date.now(), verifyIntegrity = true, expectedPreviousHash = '' } = {}) {
	if (!snapshot || Number(snapshot.version) !== BACKUP_FORMAT_VERSION) {
		throw new Error('不支持的记忆备份版本');
	}
	const checkHash = verifyIntegrity && Boolean(snapshot.integrityHash);
	if (checkHash) {
		const actualHash = computePayloadHash(snapshot);
		if (actualHash !== String(snapshot.integrityHash)) {
			return { ok: false, error: 'backup_integrity_mismatch' };
		}
	}
	if (expectedPreviousHash) {
		const current = exportBackupSnapshot(db, { ownerId: snapshot.ownerId || 'user:master', now });
		if (current.integrityHash !== String(expectedPreviousHash)) {
			return { ok: false, error: 'archive_hash_conflict', currentHash: current.integrityHash };
		}
	}
	return withTransaction(db, () => {
		let wmCount = 0;
		let noteCount = 0;
		let memCount = 0;
		let loopCount = 0;
		let exemplarCount = 0;
		let edgeCount = 0;
		let cueCount = 0;
		let entityCount = 0;
		let rollupCount = 0;

		const insWm = db.prepare(`
			INSERT OR IGNORE INTO working_memory (id, owner_id, target, content, importance, pinned, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const w of Array.isArray(snapshot.workingMemory) ? snapshot.workingMemory : []) {
			const res = insWm.run(w.id, w.owner_id, w.target, w.content, w.importance, w.pinned ? 1 : 0, w.created_at || now, w.updated_at || now);
			wmCount += res.changes;
		}

		const insNote = db.prepare(`
			INSERT OR IGNORE INTO memory_notes (id, owner_id, scope, group_id, title, summary, tags, body, revision, archived, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const n of Array.isArray(snapshot.notes) ? snapshot.notes : []) {
			const res = insNote.run(n.id, n.owner_id, n.scope || 'private', n.group_id || '', n.title, n.summary || '', n.tags || '', n.body, n.revision || 1, n.archived ? 1 : 0, n.created_at || now, n.updated_at || now);
			noteCount += res.changes;
		}

		const insMem = db.prepare(`
			INSERT OR IGNORE INTO memory_atoms (
				id, owner_id, scope, group_id, kind, content, keywords, importance, confidence,
				status, superseded_by, source_event_id, valid_from, valid_to, access_count, last_used_at, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const m of Array.isArray(snapshot.memories) ? snapshot.memories : []) {
			const res = insMem.run(
				m.id, m.owner_id, m.scope || 'private', m.group_id || '', m.kind || 'fact', m.content, m.keywords || '',
				Number(m.importance) || 0.6, Number(m.confidence) || 0.85, m.status || 'active', m.superseded_by || '',
				m.source_event_id || '', m.valid_from || 0, m.valid_to || 0, m.access_count || 0, m.last_used_at || 0,
				m.created_at || now, m.updated_at || now
			);
			if (res.changes > 0) {
				memCount += 1;
				indexMemoryEntities(db, {
					memoryId: m.id,
					ownerId: m.owner_id,
					scope: m.scope || 'private',
					groupId: m.group_id || '',
					content: m.content,
					keywords: m.keywords || '',
					now
				});
			}
		}

		const insLoop = db.prepare(`
			INSERT OR IGNORE INTO open_loops (id, owner_id, scope, group_id, topic, detail, due_at, status, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const l of Array.isArray(snapshot.openLoops) ? snapshot.openLoops : []) {
			const res = insLoop.run(l.id, l.owner_id, l.scope || 'private', l.group_id || '', l.topic, l.detail || '', Number(l.due_at) || 0, l.status || 'open', l.created_at || now, l.updated_at || now);
			loopCount += res.changes;
		}

		const insEx = db.prepare(`
			INSERT OR IGNORE INTO style_exemplars (id, scene_tag, user_cue, reply_text, score, source, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *
		`);
		for (const ex of Array.isArray(snapshot.styleExemplars) ? snapshot.styleExemplars : []) {
			// 缺来源或夹带私人归属的 seed 不作为共享语料。冲突时绝不向已有行补挂来源。
			const source = ex.source === 'seed' && ex.origin !== undefined ? 'distill' : ex.source || 'distill';
			const row = insEx.get(ex.id, ex.scene_tag || 'casual_chat', ex.user_cue || '', ex.reply_text || '',
				Number(ex.score) || 1.0, source, ex.created_at ?? now);
			if (!row) continue;
			exemplarCount++;
			restoreOrigin(db, row, checkHash ? ex.origin : null, snapshot.ownerId);
		}

		const insEdge = db.prepare(`
			INSERT OR IGNORE INTO memory_edges (src_id, dst_id, edge_type, weight, reason, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`);
		for (const ed of Array.isArray(snapshot.edges) ? snapshot.edges : []) {
			const res = insEdge.run(ed.src_id, ed.dst_id, ed.edge_type, Number(ed.weight) || 1.0, ed.reason || '', ed.created_at || now);
			edgeCount += res.changes;
		}

		const insCue = db.prepare(`
			INSERT OR IGNORE INTO cue (id, memory_id, owner_id, scope, group_id, term, weight)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`);
		for (const c of Array.isArray(snapshot.cues) ? snapshot.cues : []) {
			const res = insCue.run(c.id, c.memory_id, c.owner_id, c.scope || 'private', c.group_id || '', c.term, Number(c.weight) || 1.0);
			cueCount += res.changes;
		}

		const insEnt = db.prepare(`
			INSERT OR IGNORE INTO memory_entities (entity_key, display_name, memory_id, owner_id, scope, group_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`);
		for (const en of Array.isArray(snapshot.entities) ? snapshot.entities : []) {
			const res = insEnt.run(en.entity_key, en.display_name || en.entity_key, en.memory_id, en.owner_id, en.scope || 'private', en.group_id || '', en.created_at || now);
			entityCount += res.changes;
		}

		const insRoll = db.prepare(`
			INSERT OR IGNORE INTO episode_rollups (id, owner_id, scope, group_id, level, period_key, text, from_ts, to_ts, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const rl of Array.isArray(snapshot.episodeRollups) ? snapshot.episodeRollups : []) {
			const res = insRoll.run(rl.id, rl.owner_id, rl.scope || 'private', rl.group_id || '', rl.level, rl.period_key, rl.text, Number(rl.from_ts) || now, Number(rl.to_ts) || now, rl.created_at || now, rl.updated_at || now);
			rollupCount += res.changes;
		}

		return {
			ok: true,
			restored: {
				workingMemory: wmCount,
				notes: noteCount,
				memories: memCount,
				openLoops: loopCount,
				styleExemplars: exemplarCount,
				edges: edgeCount,
				cues: cueCount,
				entities: entityCount,
				episodeRollups: rollupCount
			}
		};
	});
}
