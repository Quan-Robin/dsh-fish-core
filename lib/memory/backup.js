/**
 * backup.js —— 可迁移三层记忆快照导出与恢复（严禁包含令牌/密码/密钥）。
 */
import { createHash } from 'node:crypto';
import { withTransaction } from './db.js';
import { indexMemoryEntities } from './entities.js';

export const BACKUP_FORMAT_VERSION = 1;

function computePayloadHash(payload) {
	return createHash('sha256').update(JSON.stringify({
		version: payload.version,
		ownerId: payload.ownerId,
		workingMemory: payload.workingMemory ?? [],
		notes: payload.notes ?? [],
		memories: payload.memories ?? [],
		openLoops: payload.openLoops ?? [],
		styleExemplars: payload.styleExemplars ?? []
	}), 'utf8').digest('hex');
}

export function exportBackupSnapshot(db, { ownerId = 'user:master', now = Date.now() } = {}) {
	const owner = String(ownerId);
	const payload = {
		version: BACKUP_FORMAT_VERSION,
		exportedAt: now,
		ownerId: owner,
		workingMemory: db.prepare('SELECT * FROM working_memory WHERE owner_id = ?').all(owner),
		notes: db.prepare('SELECT * FROM memory_notes WHERE owner_id = ?').all(owner),
		memories: db.prepare("SELECT * FROM memory_atoms WHERE owner_id = ? AND status <> 'deleted'").all(owner),
		openLoops: db.prepare('SELECT * FROM open_loops WHERE owner_id = ?').all(owner),
		styleExemplars: db.prepare('SELECT * FROM style_exemplars').all()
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
	if (verifyIntegrity && snapshot.integrityHash) {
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

		return { ok: true, restored: { workingMemory: wmCount, notes: noteCount, memories: memCount } };
	});
}
