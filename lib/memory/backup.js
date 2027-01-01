/**
 * backup.js —— 可迁移三层记忆快照导出与恢复（严禁包含令牌/密码/密钥）。
 */
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { inspectFullBackup, quarantineSnapshot } from './full-backup.js';
import { getKv, setKv, withTransaction } from './db.js';
import { mayProjectEvent } from './projection.js';
import { isLiveEvent, usableSpeech } from './store.js';
import { indexMemoryEntities } from './entities.js';
import { exportExemplars, restoreOrigin } from './style-origins.js';

export const BACKUP_FORMAT_VERSION = 1;

const CORE = ['workingMemory','notes','memories','openLoops','styleExemplars'];
const GRAPH = ['edges','cues','entities','episodeRollups'];
const SOURCES = ['sourceEvents','favorites'];
const TABLES = [...CORE, ...GRAPH, ...SOURCES];
const countsFor = snapshot => Object.fromEntries(TABLES.map(key => [key,snapshot[key]?.length ?? 0]));
// 上游也可能在填充完字段前就生成摘要。缺少还原所需的字段不能靠 INSERT OR IGNORE 静默丢行。
const REQUIRED_TEXT = {
	workingMemory:['owner_id','target','content','importance'], notes:['owner_id','title','body'],
	memories:['owner_id','content','kind'], openLoops:['owner_id','topic'], styleExemplars:['reply_text'],
	edges:['src_id','dst_id','edge_type'], cues:['memory_id','owner_id','term'],
	entities:['entity_key','memory_id','owner_id'], episodeRollups:['owner_id','level','period_key','text'],
	sourceEvents:['owner_id','content','role'], favorites:['memory_id']
};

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
	if (payload.sourceEvents !== undefined || payload.favorites !== undefined || payload.selfIdentity !== undefined) {
		base.sourceEvents = payload.sourceEvents ?? [];
		base.favorites = payload.favorites ?? [];
		base.selfIdentity = payload.selfIdentity ?? null;
	}
	return createHash('sha256').update(JSON.stringify(base), 'utf8').digest('hex');
}

export function exportBackupSnapshot(db, { ownerId = 'user:master', now = Date.now() } = {}) {
	const owner = String(ownerId);
	const memories = db.prepare("SELECT * FROM memory_atoms WHERE owner_id = ? AND status <> 'deleted'").all(owner);
	const memIds = memories.map((m) => String(m.id)).filter(Boolean);
	let edges = [];
	let cues = [];
	let favorites = [];
	if (memIds.length > 0) {
		const ph = memIds.map(() => '?').join(',');
		edges = db.prepare(`SELECT * FROM memory_edges WHERE src_id IN (${ph}) OR dst_id IN (${ph})`).all(...memIds, ...memIds);
		cues = db.prepare(`SELECT * FROM cue WHERE memory_id IN (${ph})`).all(...memIds);
		try {
			favorites = db.prepare(`SELECT * FROM memory_favorites WHERE memory_id IN (${ph})`).all(...memIds);
		} catch { favorites = []; }
	}
	let selfIdentity = null;
	if (owner === 'user:master') {
		try { selfIdentity = db.prepare('SELECT * FROM self_identity LIMIT 1').get() || null; } catch { selfIdentity = null; }
	}
	const entities = db.prepare('SELECT * FROM memory_entities WHERE owner_id = ?').all(owner);
	const episodeRollups = db.prepare('SELECT * FROM episode_rollups WHERE owner_id = ?').all(owner)
		.map(row => ({ ...row, refs: getKv(db, 'rollup:refs:' + row.id, null) }))
		.filter(row => !row.refs || Object.values(row.refs).every(day =>
			Array.isArray(day?.ownerIds) && day.ownerIds.every(id => id === owner)));
	// 换库后仍能按日撤回一侧：除原子证据外，仅补私域单人日结实际引用、仍可用的独立发言。
	// 不根据日期导出整段聊天，也不沿复盘笔记复制语料或群聊。
	const atomEvents = new Set(memories.map(m => m.source_event_id).filter(id => id && !/^(?:fish-soul|edit):/.test(id)));
	const visibleIn = new Map();
	for (const row of episodeRollups) {
		if (row.scope !== 'private' || row.group_id || !row.refs) continue;
		for (const day of Object.values(row.refs)) {
			if (day.ownerIds.length !== 1 || !Array.isArray(day.eventIds)) continue;
			for (const id of day.eventIds) visibleIn.set(id, row.text);
		}
	}
	const sourceEvents = db.prepare(`SELECT * FROM event_ledger WHERE owner_id = ?
		AND id IN (SELECT value FROM json_each(?))
		AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'group:withdrawn:' || event_ledger.id)
		ORDER BY created_at, rowid`).all(owner, JSON.stringify([...atomEvents, ...visibleIn.keys()]))
		.filter(e => atomEvents.has(e.id) ? usableSpeech(e) : !e.channel_id.startsWith('group:') &&
			// 未挂原子的长原话或模型转述不随便携快照额外导出，只保留汇编里已逐字可见的部分。
			e.created_at <= now && visibleIn.get(e.id)?.includes(e.content) &&
			isLiveEvent(db, e, now) && mayProjectEvent(db, e.id, { now }));
	const payload = {
		version: BACKUP_FORMAT_VERSION,
		exportedAt: now,
		ownerId: owner,
		workingMemory: db.prepare('SELECT * FROM working_memory WHERE owner_id = ?').all(owner),
		notes: db.prepare('SELECT * FROM memory_notes WHERE owner_id = ?').all(owner)
			.map(row => ({ ...row, refs: getKv(db, 'derived:note:' + row.id, null) }))
			.filter(row => !row.refs || (Array.isArray(row.refs.ownerIds) && row.refs.ownerIds.every(id => id === owner))),
		memories,
		openLoops: db.prepare('SELECT * FROM open_loops WHERE owner_id = ?').all(owner),
		styleExemplars: exportExemplars(db, owner),
		edges,
		cues,
		entities,
		episodeRollups,
		sourceEvents,
		favorites,
		selfIdentity
	};
	return {
		...payload,
		counts: countsFor(payload),
		integrityHash: computePayloadHash(payload)
	};
}

export function inspectBackupSnapshot(raw, { quarantineDir = '', legacyStyles = false } = {}) {
	const reject = error => ({ ok:false, error, quarantine:quarantineSnapshot(raw,quarantineDir,'portable',error) });
	try {
		const snapshot = typeof raw === 'string' || Buffer.isBuffer(raw) ? JSON.parse(String(raw)) : raw;
		if (!snapshot || snapshot.version !== BACKUP_FORMAT_VERSION) return reject('backup_invalid_version');
		const signed = Boolean(snapshot.integrityHash);
		// 旧版手工样例包只允许导入无归属的样例，不得借缺失哈希恢复记忆或个人身份。
		const samplesOnly = legacyStyles && !signed && snapshot.styleExemplars?.length > 0 &&
			TABLES.every(k => k === 'styleExemplars' || snapshot[k] === undefined ||
				(Array.isArray(snapshot[k]) && !snapshot[k].length)) && !snapshot.selfIdentity;
		if (!samplesOnly && (!signed || computePayloadHash(snapshot) !== snapshot.integrityHash)) {
			return reject('backup_integrity_mismatch');
		}
		const modern = SOURCES.some(k => k in snapshot) || 'selfIdentity' in snapshot || 'counts' in snapshot;
		const graph = modern || GRAPH.some(k => k in snapshot);
		const required = samplesOnly ? ['styleExemplars'] : [
			...CORE, ...(graph ? GRAPH : []), ...(modern ? SOURCES : [])
		];
		if ((!samplesOnly && (typeof snapshot.ownerId !== 'string' || !snapshot.ownerId ||
			(modern && (!('selfIdentity' in snapshot) || !Number.isSafeInteger(snapshot.exportedAt) || snapshot.exportedAt < 0)))) ||
			required.some(k => !Array.isArray(snapshot[k]))) return reject('backup_incomplete');
		if (snapshot.selfIdentity != null && (snapshot.ownerId !== 'user:master' ||
			typeof snapshot.selfIdentity.self_id !== 'string' || !snapshot.selfIdentity.self_id ||
			typeof snapshot.selfIdentity.continuity_key !== 'string')) return reject('backup_invalid_identity');
		for (const key of required) {
			const ids = new Set();
			for (const row of snapshot[key]) {
				if (!row || typeof row !== 'object' || Array.isArray(row) ||
					REQUIRED_TEXT[key].some(k => typeof row[k] !== 'string') ||
					('owner_id' in row && row.owner_id !== snapshot.ownerId)) return reject('backup_invalid_row');
				const id = key === 'entities' ? JSON.stringify([row.entity_key,row.memory_id]) :
					key === 'edges' ? JSON.stringify([row.src_id,row.dst_id,row.edge_type]) :
					key === 'favorites' ? row.memory_id : row.id;
				if (typeof id !== 'string' || !id || ids.has(id)) return reject('backup_invalid_id');
				ids.add(id);
			}
		}
		const counts = countsFor(snapshot);
		const repairedFields = TABLES.filter(k => counts[k] !== snapshot.counts?.[k]).map(k => 'counts.' + k);
		return { ok:true, verified:signed, counts, repairedFields, snapshot:modern ? { ...snapshot, counts } : snapshot };
	} catch {
		return reject('backup_unreadable');
	}
}

/** 本地预检也接收半写文件。保留逐字节证据，修正只体现在返回的元数据，不写回原文件。 */
export function inspectSnapshotFile(file, { full = false, passphrase = '', quarantineDir = join(dirname(file),'quarantine') } = {}) {
	let raw;
	try { raw = readFileSync(file); } catch { return { ok:false, error:'backup_read_failed' }; }
	return full ? inspectFullBackup(raw, { passphrase, quarantineDir }) : inspectBackupSnapshot(raw, { quarantineDir });
}

export function importBackupSnapshot(db, raw, {
	now = Date.now(), verifyIntegrity = true, expectedPreviousHash = '', overwrite = false, legacyStyles = true,
	quarantineDir = db.location?.() ? join(dirname(db.location()),'quarantine') : ''
} = {}) {
	const inspected = inspectBackupSnapshot(raw, { quarantineDir, legacyStyles });
	if (!inspected.ok) return inspected;
	const { snapshot } = inspected;
	const checkHash = verifyIntegrity && inspected.verified;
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
		let sourceEventCount = 0;
		let favoriteCount = 0;
		let selfIdentityRestored = 0;
		const insertVerb = overwrite ? 'INSERT OR REPLACE' : 'INSERT OR IGNORE';

		// 先恢复原始对话事件，保证恢复后的 memory_atoms 能通过 isLiveAtom 来源存活检查
		const insEvt = db.prepare(`
			${insertVerb} INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const ev of Array.isArray(snapshot.sourceEvents) ? snapshot.sourceEvents : []) {
			if (!ev?.id) continue;
			const res = insEvt.run(
				ev.id, ev.session_id || ev.channel_id || 'dsh', ev.channel_id || '', ev.owner_id || snapshot.ownerId || 'user:master',
				ev.role || 'user', ev.content || '', ev.msg_id || '', Number(ev.created_at) || now
			);
			sourceEventCount += res.changes;
		}

		const insWm = db.prepare(`
			${insertVerb} INTO working_memory (id, owner_id, target, content, importance, pinned, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const w of Array.isArray(snapshot.workingMemory) ? snapshot.workingMemory : []) {
			const res = insWm.run(w.id, w.owner_id, w.target, w.content, w.importance, w.pinned ? 1 : 0, w.created_at || now, w.updated_at || now);
			wmCount += res.changes;
		}

		const insNote = db.prepare(`
			${insertVerb} INTO memory_notes (id, owner_id, scope, group_id, title, summary, tags, body, revision, archived, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const n of Array.isArray(snapshot.notes) ? snapshot.notes : []) {
			const res = insNote.run(n.id, n.owner_id, n.scope || 'private', n.group_id || '', n.title, n.summary || '', n.tags || '', n.body, n.revision || 1, n.archived ? 1 : 0, n.created_at || now, n.updated_at || now);
			if (res.changes && n.refs) setKv(db, 'derived:note:' + n.id, n.refs, now);
			noteCount += res.changes;
		}

		const insMem = db.prepare(`
			${insertVerb} INTO memory_atoms (
				id, owner_id, scope, group_id, kind, content, keywords, speaker_role, persona_note, source_origin,
				importance, confidence, status, superseded_by, source_event_id, valid_from, valid_to,
				access_count, last_used_at, created_at, updated_at, policy_json, immortal, epistemic_tier
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const m of Array.isArray(snapshot.memories) ? snapshot.memories : []) {
			const res = insMem.run(
				m.id, m.owner_id, m.scope || 'private', m.group_id || '', m.kind || 'fact', m.content, m.keywords || '',
				m.speaker_role || 'user', m.persona_note || '', m.source_origin || 'direct_user',
				Number(m.importance) || 0.6, Number(m.confidence) || 0.85, m.status || 'active', m.superseded_by || '',
				m.source_event_id || '', m.valid_from || 0, m.valid_to || 0, m.access_count || 0, m.last_used_at || 0,
				m.created_at || now, m.updated_at || now, m.policy_json || '{}', m.immortal ? 1 : 0, m.epistemic_tier || ''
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
			const source = !checkHash || (ex.source === 'seed' && ex.origin !== undefined) ? 'distill' : ex.source || 'distill';
			const row = insEx.get(ex.id, ex.scene_tag || 'casual_chat', ex.user_cue || '', ex.reply_text || '',
				Number(ex.score) || 1.0, source, ex.created_at ?? now);
			if (!row) continue;
			exemplarCount++;
			restoreOrigin(db, row, checkHash ? ex.origin : null, snapshot.ownerId);
		}

		const insEdge = db.prepare(`
			INSERT OR IGNORE INTO memory_edges (src_id, dst_id, edge_type, weight, reason, created_at, last_touched_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`);
		for (const ed of Array.isArray(snapshot.edges) ? snapshot.edges : []) {
			const res = insEdge.run(ed.src_id, ed.dst_id, ed.edge_type, Number(ed.weight) || 1.0, ed.reason || '', ed.created_at || now, Number(ed.last_touched_at) || ed.created_at || now);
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
			if (res.changes && rl.refs) setKv(db, 'rollup:refs:' + rl.id, rl.refs, now);
			rollupCount += res.changes;
		}

		const insFav = db.prepare(`
			${insertVerb} INTO memory_favorites (memory_id, saved_at)
			VALUES (?, ?)
		`);
		for (const fav of Array.isArray(snapshot.favorites) ? snapshot.favorites : []) {
			if (!fav?.memory_id) continue;
			try {
				const res = insFav.run(fav.memory_id, Number(fav.saved_at) || now);
				favoriteCount += res.changes;
			} catch { /* ignore orphan favorite */ }
		}

		if (snapshot.selfIdentity && typeof snapshot.selfIdentity === 'object' && snapshot.selfIdentity.self_id) {
			try {
				const hasSelf = Number(db.prepare('SELECT COUNT(*) AS n FROM self_identity').get()?.n ?? 0) > 0;
				if (overwrite || !hasSelf) {
					const si = snapshot.selfIdentity;
					db.prepare(`
						INSERT OR REPLACE INTO self_identity (
							self_id, persona_id, persona_revision, born_at, continuity_key, knowledge_bounds_json, presence_mode, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					`).run(
						si.self_id, si.persona_id || 'whale_girl', Number(si.persona_revision) || 1,
						Number(si.born_at) || now, si.continuity_key || '', si.knowledge_bounds_json || '{}',
						si.presence_mode || 'candid', Number(si.updated_at) || now
					);
					selfIdentityRestored = 1;
				}
			} catch { /* ignore */ }
		}

		return {
			ok: true,
			repairedFields: inspected.repairedFields,
			restored: {
				workingMemory: wmCount,
				notes: noteCount,
				memories: memCount,
				openLoops: loopCount,
				styleExemplars: exemplarCount,
				edges: edgeCount,
				cues: cueCount,
				entities: entityCount,
				episodeRollups: rollupCount,
				sourceEvents: sourceEventCount,
				favorites: favoriteCount,
				selfIdentity: selfIdentityRestored
			}
		};
	});
}
