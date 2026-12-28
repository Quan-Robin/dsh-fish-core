import { DURABLE_ATOM_SQL, mayProject } from './projection.js';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { getKv, withTransaction } from './db.js';
import { EpisodeRollupStore } from './rollups.js';
import { learningRows, validStyleScope } from './style-origins.js';
import { declinesMemory, assessMemoryWriteSafety } from './write-gate.js';

const MINUTE = 60_000;
const DAY = 1440 * MINUTE;
const safeText = value => value && !declinesMemory(value) && assessMemoryWriteSafety({ content: value }).action === 'allow';

// Use the same verified provenance as runtime learning. Unknown legacy rows share a single pool.
export function pruneExemplarsFairly(db, max = 24) {
	if (!Number.isSafeInteger(max) || max < 0) throw new RangeError('invalid exemplar quota');
	return withTransaction(db, () => {
		const rows = db.prepare('SELECT id FROM style_exemplars ORDER BY score DESC, created_at DESC, rowid DESC').all();
		if (rows.length <= max) return 0;
		const scopes = db.prepare('SELECT DISTINCT owner_id, channel, group_id FROM style_exemplar_origins').all();
		const origins = new Map();
		for (const s of scopes) {
			if (!validStyleScope(s)) continue;
			for (const row of learningRows(db, s)) origins.set(row.id, s);
		}
		// Outer rounds: one place per group or private person. Inner rounds: speakers within the group.
		const rank = new Map(rows.map(({ id }, i) => [id, i]));
		const pools = new Map();
		for (const { id } of rows) {
			const s = origins.get(id);
			const key = s?.group_id ? `group:${s.group_id}` : s?.owner_id || 'unattributed';
			if (!pools.has(key)) pools.set(key, new Map());
			const bucket = pools.get(key);
			const speaker = s?.owner_id || '';
			if (!bucket.has(speaker)) bucket.set(speaker, []);
			bucket.get(speaker).push(id);
		}
		function rounds(lists) {
			const ordered = [];
			for (let i = 0; lists.length && ordered.length < max; i++) {
				ordered.push(...lists.map(list => list[i]).sort((a, b) => rank.get(a) - rank.get(b)));
				lists = lists.filter(list => list.length > i + 1);
			}
			return ordered.slice(0, max);
		}
		const keep = new Set(rounds([...pools.values()].map(bucket => rounds([...bucket.values()]))));
		const remove = db.prepare('DELETE FROM style_exemplars WHERE id = ?');
		for (const { id } of rows) if (!keep.has(id)) remove.run(id);
		return rows.length - keep.size;
	});
}

function distill(db, owner, now, maxChars) {
	const mood = getKv(db, `affect.person.${owner}`, {});
	const relation = db.prepare('SELECT stage, tension FROM relation_ledger WHERE owner_id = ?').get(owner);
	const days = new EpisodeRollupStore(db).recentPrivateDays(owner, now);
	const memories = db.prepare(`SELECT content FROM memory_atoms m WHERE ${DURABLE_ATOM_SQL} AND owner_id = ? AND scope = 'private' AND group_id = ''
		AND status = 'active' AND kind IN ('preference','correction','boundary') AND valid_from <= ? AND valid_to = 0
		ORDER BY created_at DESC, rowid DESC LIMIT 6`).all(owner, now);
	const insight = db.prepare(`SELECT statement FROM insight_nodes i WHERE owner_id = ? AND scope = 'private' AND refuted = 0
		AND confidence >= 0.6 AND json_valid(evidence_ids_json) AND json_array_length(evidence_ids_json) >= 2
		AND NOT EXISTS (SELECT 1 FROM json_each(i.evidence_ids_json) e WHERE NOT EXISTS (
			SELECT 1 FROM memory_atoms m WHERE ${DURABLE_ATOM_SQL} AND m.id = e.value AND m.owner_id = i.owner_id AND m.scope = 'private'
			AND m.status = 'active' AND m.valid_from <= ? AND m.valid_to = 0))
		ORDER BY confidence DESC, updated_at DESC LIMIT 1`).get(owner, now);
	const tone = relation?.tension > 0.5 || mood?.moodPct < 35 ? '有点紧，给对方余地' : mood?.moodPct > 75 ? '心情轻快' : '心绪平常';
	const facts = memories.filter(m => safeText(m.content)).slice(0, 2).map(m => m.content);
	let replayCue = '';
	try {
		const replays = getKv(db, `cognition.sleep_replay.${owner}`, []);
		if (Array.isArray(replays) && replays.length > 0) {
			const chk = db.prepare("SELECT scope, policy_json FROM memory_atoms WHERE id = ? AND owner_id = ? AND scope = 'private' AND status = 'active' AND valid_from <= ? AND valid_to = 0");
			const intact = replays.find((r) => Array.isArray(r?.sourceAtomIds) && r.sourceAtomIds.length > 0 && r.sourceAtomIds.every((id) => mayProject(chk.get(String(id), owner, now))) && safeText(r.summary));
			if (intact?.summary) replayCue = `近期在意脉络：${String(intact.summary).slice(0, 48)}`;
		}
	} catch { /* ignore */ }
	const pieces = [tone, relation?.stage && `关系：${relation.stage}`, days && `近一周有${days}天的相处记录`, ...facts,
		safeText(insight?.statement) && `印象待证：${insight.statement}`, replayCue].filter(Boolean);
	const cap = Math.max(40, Math.min(240, Number(maxChars) || 180));
	let brief = '';
	for (const part of pieces) {
		const next = [brief, String(part).replace(/\s+/g, ' ').trim()].filter(Boolean).join('；');
		if (next.length <= cap) brief = next;
	}
	return brief;
}

export function readSleepBrief(db, ownerId, now = Date.now()) {
	return db.prepare('SELECT brief FROM cognitive_briefs WHERE owner_id = ? AND updated_at BETWEEN ? AND ?')
		.get(ownerId, now - DAY, now)?.brief || '';
}

// Async maintenance only. Yield before reading; never keep a transaction or stale snapshot across await.
export async function sleepCompute(db, { ownerId = 'user:master', now = Date.now(), config = {}, force = false } = {}) {
	if (config.enabled === false) return { written: false, reason: 'disabled' };
	await yieldToLoop();
	if (db.isOpen === false) return { written: false, reason: 'closed' };
	return withTransaction(db, () => {
		if (!/^user:[^:\s\0]+$/u.test(ownerId) || !db.prepare('SELECT 1 FROM person WHERE canonical_id = ?').get(ownerId.slice(5))) {
			return { written: false, reason: 'unknown_owner' };
		}
		const before = db.prepare('SELECT updated_at FROM cognitive_briefs WHERE owner_id = ?').get(ownerId);
		const hour = new Date(now).getHours();
		if (!force) {
			if (before && now - before.updated_at < Math.max(1, config.refreshMinutes ?? 360) * MINUTE) return { written: false, reason: 'fresh' };
			if (hour >= 6 && hour < 22 && db.prepare(`SELECT 1 FROM event_ledger WHERE owner_id = ? AND role = 'user'
				AND created_at BETWEEN ? AND ? LIMIT 1`).get(ownerId, now - Math.max(1, config.idleMinutes ?? 45) * MINUTE, now)) {
				return { written: false, reason: 'active' };
			}
		}
		const brief = distill(db, ownerId, now, config.maxChars);
		db.prepare(`INSERT INTO cognitive_briefs (owner_id, brief, updated_at) VALUES (?, ?, ?)
			ON CONFLICT(owner_id) DO UPDATE SET brief = excluded.brief, updated_at = excluded.updated_at`).run(ownerId, brief, now);
		db.prepare('DELETE FROM belief_candidates WHERE updated_at < ?').run(now - 14 * DAY);
		return { written: true, chars: brief.length, updatedAt: now };
	});
}
