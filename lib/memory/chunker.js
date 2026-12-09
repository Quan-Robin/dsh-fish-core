/**
 * chunker.js —— 零 LLM 成本话题边界切片器（episode_blocks）与跨重启/长间隔断点续接（session_checkpoints）。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from './db.js';
import { tokenizeForBm25 } from '../retrieval/segment.js';

function cosineJaccard(aText, bText) {
	const ta = new Set(tokenizeForBm25(String(aText || '')).map((t) => t.term));
	const tb = new Set(tokenizeForBm25(String(bText || '')).map((t) => t.term));
	if (ta.size === 0 || tb.size === 0) return 0;
	let inter = 0;
	for (const tok of ta) {
		if (tb.has(tok)) inter += 1;
	}
	const union = ta.size + tb.size - inter;
	return union > 0 ? inter / union : 0;
}

function deriveTopicLabel(rows = []) {
	const counts = new Map();
	for (const r of rows) {
		for (const t of tokenizeForBm25(String(r.content || ''))) {
			if (!t.term || [...t.term].length < 2) continue;
			counts.set(t.term, (counts.get(t.term) || 0) + 1);
		}
	}
	const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
	if (top.length > 0) return top.join(' / ');
	const first = String(rows[0]?.content || '').trim().replace(/\s+/g, ' ');
	return first.slice(0, 18) || '日常对话';
}

/** 将未切片的 event_ledger 对话流按时间间隔 (>gapMs) 与词汇主题跳跃 (<simThreshold) 切为连贯 episode_blocks。 */
export function chunkEventLedgerToBlocks(db, {
	ownerId = 'user:master',
	channelId = '',
	scope = 'private',
	groupId = '',
	gapMs = 20 * 60_000,
	simThreshold = 0.40,
	maxBlocks = 20,
	minTurnsPerBlock = 2,
	now = Date.now()
} = {}) {
	const cid = String(channelId || '').trim();
	const oid = String(ownerId || 'user:master').trim();
	const wmKey = cid ? `chunker.last_ts.ch:${cid}` : `chunker.last_ts.owner:${oid}:${scope}:${groupId}`;
	const lastTs = Number(getKv(db, wmKey, 0)) || 0;

	const rows = cid
		? db.prepare(`
			SELECT id, role, owner_id, channel_id, content, created_at
			FROM event_ledger
			WHERE channel_id = ? AND created_at > ?
			ORDER BY created_at ASC, id ASC
			LIMIT 240
		`).all(cid, lastTs)
		: db.prepare(`
			SELECT id, role, owner_id, channel_id, content, created_at
			FROM event_ledger
			WHERE owner_id = ? AND created_at > ?
			ORDER BY created_at ASC, id ASC
			LIMIT 240
		`).all(oid, lastTs);

	const valid = rows.filter((r) => String(r.content || '').trim().length > 0);
	if (valid.length === 0) return { ok: true, created: 0, lastTs };

	const groups = [];
	let cur = [valid[0]];
	for (let i = 1; i < valid.length; i++) {
		const prev = cur[cur.length - 1];
		const row = valid[i];
		const dt = Math.max(0, Number(row.created_at) - Number(prev.created_at));
		const sim = cosineJaccard(prev.content, row.content);
		const longGap = dt > gapMs;
		const topicShift = cur.length >= 4 && sim < simThreshold && dt > 90_000;
		if (longGap || topicShift) {
			groups.push(cur);
			cur = [row];
		} else {
			cur.push(row);
		}
	}
	if (cur.length > 0) groups.push(cur);

	const inserted = [];
	const maxCreatedAt = Number(valid[valid.length - 1].created_at) || lastTs;
	withTransaction(db, () => {
		for (const g of groups.slice(0, maxBlocks)) {
			if (g.length < minTurnsPerBlock) continue;
			const fromTs = Number(g[0].created_at) || now;
			const toTs = Number(g[g.length - 1].created_at) || fromTs;
			const topic = deriveTopicLabel(g);
			const text = g.map((r) => `${r.role === 'assistant' ? '我' : '对方'}: ${String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 120)}`).join('\n');
			const id = `blk_${randomUUID()}`;
			db.prepare(`
				INSERT INTO episode_blocks (id, owner_id, scope, group_id, from_ts, to_ts, topic, text, turn_count, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(id, oid, scope, String(groupId || ''), fromTs, toTs, topic, text.slice(0, 1600), g.length, now);
			inserted.push({ id, topic, turnCount: g.length, fromTs, toTs });
		}
		setKv(db, wmKey, maxCreatedAt, now);
	});

	return { ok: true, created: inserted.length, blocks: inserted, lastTs: maxCreatedAt };
}

export function listEpisodeBlocks(db, { ownerId = 'user:master', scope = 'private', groupId = '', limit = 8 } = {}) {
	const lim = Math.max(1, Math.min(30, Number(limit) || 8));
	return db.prepare(`
		SELECT * FROM episode_blocks
		WHERE owner_id = ? AND scope = ? AND group_id = ?
		ORDER BY to_ts DESC
		LIMIT ?
	`).all(String(ownerId), String(scope), String(groupId || ''), lim);
}

/** 保存单通道轻量对话断点（供重启/长间隔后自然衔接前情）。 */
export function saveSessionCheckpoint(db, {
	channelId = 'dsh:main',
	sessionId = '',
	ownerId = 'user:master',
	lastTopic = '',
	unresolvedCue = '',
	lastTone = '',
	lastUserText = '',
	now = Date.now()
} = {}) {
	const cid = String(channelId || '').trim();
	if (!cid) return null;
	db.prepare(`
		INSERT INTO session_checkpoints (channel_id, session_id, owner_id, last_topic, unresolved_cue, last_tone, last_user_text, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(channel_id) DO UPDATE SET
			session_id = excluded.session_id,
			owner_id = excluded.owner_id,
			last_topic = excluded.last_topic,
			unresolved_cue = excluded.unresolved_cue,
			last_tone = excluded.last_tone,
			last_user_text = excluded.last_user_text,
			updated_at = excluded.updated_at
	`).run(
		cid,
		String(sessionId || ''),
		String(ownerId || 'user:master'),
		String(lastTopic || '').trim().slice(0, 64),
		String(unresolvedCue || '').trim().slice(0, 96),
		String(lastTone || '').trim().slice(0, 16),
		String(lastUserText || '').trim().slice(0, 96),
		now
	);
	return db.prepare('SELECT * FROM session_checkpoints WHERE channel_id = ?').get(cid) || null;
}

/** 读取断点并在间隔超过 minGapMs（默认 30 分钟）或重启换新会话时生成极短自然续接线索。 */
export function loadSessionCheckpoint(db, channelId = '', {
	currentSessionId = '',
	minGapMs = 30 * 60_000,
	maxAgeMs = 7 * 86_400_000,
	now = Date.now()
} = {}) {
	const cid = String(channelId || '').trim();
	if (!cid) return { checkpoint: null, resumeHint: '' };
	const row = db.prepare('SELECT * FROM session_checkpoints WHERE channel_id = ?').get(cid);
	if (!row) return { checkpoint: null, resumeHint: '' };
	const age = Math.max(0, now - (Number(row.updated_at) || 0));
	if (age > maxAgeMs) return { checkpoint: row, resumeHint: '' };

	const switchedSession = Boolean(currentSessionId && row.session_id && currentSessionId !== row.session_id);
	if (!switchedSession && age < minGapMs) {
		return { checkpoint: row, resumeHint: '' };
	}

	const cue = String(row.unresolved_cue || row.last_topic || row.last_user_text || '').trim();
	if (!cue) return { checkpoint: row, resumeHint: '' };
	const tonePart = row.last_tone ? `（当时语气偏「${row.last_tone}」）` : '';
	const resumeHint = `[上次话题续接] 上回刚聊到「${cue.slice(0, 48)}」${tonePart}，有自然接点可顺嘴续上，不必强行总结。`;
	return { checkpoint: row, resumeHint };
}
