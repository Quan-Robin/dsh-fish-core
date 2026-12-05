/**
 * runtime.js —— Tier 1 常驻工作记忆（借鉴 dsh-mnemon-source-runtime）。
 *
 * 特性：
 * - 分 target ('user' 稳定偏好/人设称呼 vs 'memory' 当前短期工作备忘与活跃约束)；
 * - 乐观版本号护栏（expectedRevision 冲突抛出 WorkingMemoryConflictError，防止并发覆写）；
 * - 字节预算上限（maxBytes），固定 pinned 条目不可被挤出；溢出时支持无损归档旧非置顶条目到 Tier 3 memory_atoms。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from './db.js';
import { addMemory } from './store.js';

export const DEFAULT_WORKING_MEMORY_MAX_BYTES = 1800;

export class WorkingMemoryConflictError extends Error {
	constructor(expected, actual) {
		super(`working_memory 版本冲突: expected=${expected}, actual=${actual}`);
		this.name = 'WorkingMemoryConflictError';
		this.code = 'revision-conflict';
		this.expectedRevision = expected;
		this.actualRevision = actual;
	}
}

export class WorkingMemoryCapacityError extends Error {
	constructor(usedBytes, maxBytes) {
		super(`working_memory 置顶/核心条目超出字节预算: ${usedBytes} > ${maxBytes}`);
		this.name = 'WorkingMemoryCapacityError';
		this.code = 'runtime-capacity';
		this.usedBytes = usedBytes;
		this.maxBytes = maxBytes;
	}
}

function byteLenOf(entries) {
	return entries.reduce((sum, e) => sum + Buffer.byteLength(String(e.content ?? ''), 'utf8'), 0);
}

export class WorkingMemoryStore {
	constructor(db, { maxBytes = DEFAULT_WORKING_MEMORY_MAX_BYTES, now = () => Date.now() } = {}) {
		this.db = db;
		this.maxBytes = maxBytes;
		this.now = now;
	}

	revisionOf(ownerId = 'user:master') {
		return Number(getKv(this.db, `working_mem_rev:${ownerId}`, 0)) || 0;
	}

	bumpRevision(ownerId, ts) {
		const next = this.revisionOf(ownerId) + 1;
		setKv(this.db, `working_mem_rev:${ownerId}`, next, ts);
		return next;
	}

	snapshot(ownerId = 'user:master') {
		const rows = this.db.prepare(`
			SELECT * FROM working_memory
			WHERE owner_id = ?
			ORDER BY pinned DESC, CASE importance WHEN 'critical' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, updated_at DESC
		`).all(String(ownerId));

		const userEntries = rows.filter((r) => r.target === 'user');
		const memoryEntries = rows.filter((r) => r.target === 'memory');
		const usedBytes = byteLenOf(rows);
		const revision = this.revisionOf(ownerId);

		const lines = [];
		if (userEntries.length > 0) {
			lines.push('对方稳定档案：' + userEntries.map((e) => `${e.pinned ? '[置顶]' : ''}${e.content}`).join('；'));
		}
		if (memoryEntries.length > 0) {
			lines.push('近期常驻备忘：' + memoryEntries.map((e) => `${e.pinned ? '[置顶]' : ''}${e.content}`).join('；'));
		}

		return {
			ownerId: String(ownerId),
			revision,
			usedBytes,
			maxBytes: this.maxBytes,
			userEntries,
			memoryEntries,
			projectionText: lines.join('\n')
		};
	}

	/**
	 * 带乐观版本号、置顶预算护栏的原地变更。
	 * 非置顶超出 maxBytes 时自动将最老的非置顶低优先级条目降级归档到 Tier 3 memory_atoms。
	 */
	mutate(ownerId = 'user:master', {
		action = 'add',
		target = 'memory',
		content = '',
		oldText = '',
		importance = 'normal',
		pinned = false,
		expectedRevision = undefined
	} = {}) {
		const owner = String(ownerId || 'user:master');
		const ts = this.now();
		if (target !== 'user' && target !== 'memory') throw new Error(`非法 working_memory target: ${target}`);
		const imp = ['critical', 'normal', 'low'].includes(importance) ? importance : 'normal';

		return withTransaction(this.db, () => {
			const curRev = this.revisionOf(owner);
			if (expectedRevision !== undefined && Number(expectedRevision) !== curRev) {
				throw new WorkingMemoryConflictError(Number(expectedRevision), curRev);
			}

			const cleanContent = String(content ?? '').trim().replace(/\s+/g, ' ');
			const cleanOld = String(oldText ?? '').trim();
			let changed = false;
			const archivedIds = [];

			if (action === 'add') {
				if (!cleanContent) throw new Error('action=add 需要提供 content');
				const dup = this.db.prepare('SELECT id FROM working_memory WHERE owner_id = ? AND target = ? AND content = ?')
					.get(owner, target, cleanContent);
				if (!dup) {
					this.db.prepare(`
						INSERT INTO working_memory (id, owner_id, target, content, importance, pinned, created_at, updated_at)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					`).run(randomUUID(), owner, target, cleanContent, imp, pinned ? 1 : 0, ts, ts);
					changed = true;
				}
			} else if (action === 'replace') {
				if (!cleanOld || !cleanContent) throw new Error('action=replace 需要同时提供 oldText 与 content');
				const existing = this.db.prepare('SELECT * FROM working_memory WHERE owner_id = ? AND target = ? AND content LIKE ? LIMIT 1')
					.get(owner, target, `%${cleanOld}%`);
				if (!existing) throw new Error(`未找到可替换的工作记忆条目: ${cleanOld}`);
				this.db.prepare('UPDATE working_memory SET content = ?, importance = ?, pinned = ?, updated_at = ? WHERE id = ?')
					.run(cleanContent, imp, pinned ? 1 : existing.pinned, ts, existing.id);
				changed = true;
			} else if (action === 'remove') {
				if (!cleanOld) throw new Error('action=remove 需要提供 oldText');
				const res = this.db.prepare('DELETE FROM working_memory WHERE owner_id = ? AND target = ? AND content LIKE ?')
					.run(owner, target, `%${cleanOld}%`);
				changed = res.changes > 0;
			} else {
				throw new Error(`未知 action: ${action}`);
			}

			// 容量检查与自动溢出归档（优先保护 pinned 与 critical）
			let allRows = this.db.prepare(`
				SELECT * FROM working_memory WHERE owner_id = ?
				ORDER BY pinned DESC, CASE importance WHEN 'critical' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END DESC, updated_at ASC
			`).all(owner);
			let totalBytes = byteLenOf(allRows);

			while (totalBytes > this.maxBytes) {
				const evictCandidate = this.db.prepare(`
					SELECT * FROM working_memory
					WHERE owner_id = ? AND pinned = 0
					ORDER BY CASE importance WHEN 'low' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC, updated_at ASC
					LIMIT 1
				`).get(owner);
				if (!evictCandidate) {
					throw new WorkingMemoryCapacityError(totalBytes, this.maxBytes);
				}
				this.db.prepare('DELETE FROM working_memory WHERE id = ?').run(evictCandidate.id);
				// 无损沉降到 Tier 3 长期记忆原子（绕过低重要性门控以保留原貌）
				const atom = addMemory(this.db, {
					ownerId: owner,
					scope: 'private',
					kind: evictCandidate.target === 'user' ? 'preference' : 'fact',
					content: evictCandidate.content,
					importance: evictCandidate.importance === 'critical' ? 0.85 : 0.65,
					bypassGate: true,
					now: ts
				});
				if (atom.id) archivedIds.push(atom.id);
				allRows = this.db.prepare('SELECT content FROM working_memory WHERE owner_id = ?').all(owner);
				totalBytes = byteLenOf(allRows);
				changed = true;
			}

			const nextRev = changed ? this.bumpRevision(owner, ts) : curRev;
			return {
				ok: true,
				changed,
				revision: nextRev,
				usedBytes: totalBytes,
				maxBytes: this.maxBytes,
				archivedToAtoms: archivedIds
			};
		});
	}
}
