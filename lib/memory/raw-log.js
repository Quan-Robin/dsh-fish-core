/**
 * raw-log.js —— 按日追加允许留存的对话；旧日志只读，核验与回补共用同一个过滤器。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getKv, setKv } from './db.js';
import { declinesMemory } from './write-gate.js';
import { dateKeyOf } from '../models/router.js';

const OMITTED = '[本轮不记忆]';

export function retainedContent(role, content, optOut = false) {
	return optOut || (role === 'user' && declinesMemory(content)) ? OMITTED : String(content ?? '');
}

// 只保存不可回放的截止时间，不复制对话、姓名或账号。和删人共用 SQLite 事务。
const cutoffKey = owner => `raw.forget:${createHash('sha256').update(owner).digest('hex')}`;
export function forgottenThrough(db, owner) {
	return Number(getKv(db, cutoffKey(owner), 0)) || 0;
}
export function excludeForgottenHistory(db, owner, now) {
	const last = db.prepare('SELECT MAX(created_at) AS ts FROM event_ledger WHERE owner_id = ?').get(owner);
	setKv(db, cutoffKey(owner), Math.max(now, last.ts || 0, forgottenThrough(db, owner)), now);
}

export function rawLogFilePath(dataDir, dateKey) {
	return join(String(dataDir), 'raw_logs', `${String(dateKey)}.jsonl`);
}

export function appendRawTurn({
	dataDir = '',
	ts = Date.now(),
	sessionId = '',
	channelId = '',
	ownerId = 'user:master',
	role = 'user',
	content = '',
	msgId = '',
	eventId = '',
	optOut = false
} = {}) {
	const dir = String(dataDir ?? '').trim();
	const cleanText = String(content ?? '').trim();
	if (!dir || !cleanText) return { ok: false, skipped: true };

	const timestamp = Number(ts) || Date.now();
	const dateKey = dateKeyOf(timestamp);
	const logDir = join(dir, 'raw_logs');
	mkdirSync(logDir, { recursive: true });
	const filePath = rawLogFilePath(dir, dateKey);
	const record = {
		ts: timestamp,
		dateKey,
		sessionId: String(sessionId || ''),
		channelId: String(channelId || ''),
		ownerId: String(ownerId || 'user:master'),
		role: String(role || 'user'),
		content: retainedContent(role, cleanText, optOut),
		...(eventId ? { eventId: String(eventId) } : {}),
		msgId: String(msgId || '')
	};
	appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
	return { ok: true, dateKey, filePath };
}

// 历史格式未关联 eventId，助手文本可能是被拒记输入的复述。按同一会话配对，
// 不用原文差异覆盖已遮蔽事件。孤立旧回复在缺少输入证据时不作为新事实恢复。
function* records(files, logDir) {
	const previous = new Map();
	for (const file of files) {
		const lines = readFileSync(join(logDir, file), 'utf8').split(/\r?\n/);
		for (const line of lines) {
			if (!line) continue;
			let rec;
			try { rec = JSON.parse(line); } catch { /* 破损行不恢复 */ }
			if (!rec?.content || !(Number(rec.ts) > 0) || !Number.isFinite(Number(rec.ts))) { yield null; continue; }
			const key = JSON.stringify([rec.ownerId, rec.channelId, rec.sessionId]);
			if (rec.role === 'user') {
				rec.content = retainedContent(rec.role, rec.content);
				previous.set(key, rec.content === OMITTED);
			} else if (rec.role === 'assistant' && !rec.eventId && previous.get(key) !== false) {
				rec.content = OMITTED;
			}
			yield rec;
		}
	}
}

export function readRawTurns({ dataDir = '', dateKey = '', limit = 500 } = {}) {
	const dir = String(dataDir ?? '').trim();
	const dk = String(dateKey ?? '').trim();
	if (!dir || !dk || !existsSync(rawLogFilePath(dir, dk))) return [];
	return [...records([`${dk}.jsonl`], join(dir, 'raw_logs'))].filter(Boolean).slice(-Math.max(1, Number(limit) || 500));
}

function scanLedger(db, { dataDir = '', dateKey = '' }, restore) {
	const dir = String(dataDir ?? '').trim();
	if (!dir || !db) return { ok: false, error: 'missing_args', inserted: 0, skipped: 0 };
	const logDir = join(dir, 'raw_logs');
	const files = existsSync(logDir) ? readdirSync(logDir).filter(f => dateKey ? f === `${dateKey}.jsonl` : f.endsWith('.jsonl')).sort() : [];
	const byId = db.prepare('SELECT 1 FROM event_ledger WHERE id = ?');
	const legacy = db.prepare(`SELECT 1 FROM event_ledger WHERE owner_id = ? AND channel_id = ? AND role = ? AND created_at = ?
		AND (content = ? OR content = '[本轮不记忆]' OR (msg_id <> '' AND msg_id = ?)) LIMIT 1`);
	const insert = restore && db.prepare(`INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
	const cutoffs = new Map();
	let rawCount = 0, missing = 0, skipped = 0;
	for (const rec of records(files, logDir)) {
		if (!rec) { skipped++; continue; }
		rawCount++;
		const ts = Number(rec.ts);
		const owner = String(rec.ownerId || 'user:master');
		const channel = String(rec.channelId || 'dsh:recovered');
		const role = ['user', 'assistant', 'system'].includes(rec.role) ? rec.role : 'user';
		const msg = String(rec.msgId || '');
		if (!cutoffs.has(owner)) cutoffs.set(owner, forgottenThrough(db, owner));
		if (ts <= cutoffs.get(owner) || rec.content === OMITTED ||
			(rec.eventId ? byId.get(String(rec.eventId)) : legacy.get(owner, channel, role, ts, String(rec.content), msg))) {
			skipped++;
			continue;
		}
		missing++;
		if (insert) insert.run(String(rec.eventId || randomUUID()), String(rec.sessionId || channel), channel, owner, role, String(rec.content), msg, ts);
	}
	if (restore) return { ok: true, inserted: missing, skipped, files: files.length };
	const dbCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_ledger').get()?.n ?? 0);
	return { ok: missing === 0, rawCount, dbCount, missing };
}

export function checkRawLogIntegrity(db, options = {}) {
	return scanLedger(db, options, false);
}

export function rebuildLedgerFromRawLogs(db, options = {}) {
	return scanLedger(db, options, true);
}
