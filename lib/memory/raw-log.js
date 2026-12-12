/**
 * raw-log.js —— append-only 原始对话按日 JSONL 事实源（永不改写/压缩原文）。
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dateKeyOf } from '../models/router.js';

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
	msgId = ''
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
		content: cleanText,
		msgId: String(msgId || '')
	};
	appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
	return { ok: true, dateKey, filePath };
}

export function readRawTurns({ dataDir = '', dateKey = '', limit = 500 } = {}) {
	const dir = String(dataDir ?? '').trim();
	const dk = String(dateKey ?? '').trim();
	if (!dir || !dk) return [];
	const filePath = rawLogFilePath(dir, dk);
	if (!existsSync(filePath)) return [];
	const lines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
	const cap = Math.max(1, Number(limit) || 500);
	const slice = lines.slice(-cap);
	const out = [];
	for (const line of slice) {
		try {
			const parsed = JSON.parse(line);
			if (parsed && typeof parsed === 'object') out.push(parsed);
		} catch { /* 跳过损坏行 */ }
	}
	return out;
}

export function checkRawLogIntegrity(db, { dataDir = '', dateKey = '' } = {}) {
	const dir = String(dataDir ?? '').trim();
	if (!dir || !db) return { ok: true, rawCount: 0, dbCount: 0, missing: 0 };
	const logDir = join(dir, 'raw_logs');
	if (!existsSync(logDir)) return { ok: true, rawCount: 0, dbCount: 0, missing: 0 };
	const files = dateKey
		? [`${dateKey}.jsonl`].filter((f) => existsSync(join(logDir, f)))
		: readdirSync(logDir).filter((f) => f.endsWith('.jsonl')).sort();

	let rawCount = 0;
	let missing = 0;
	for (const f of files) {
		const lines = readFileSync(join(logDir, f), 'utf8').split(/\r?\n/).filter(Boolean);
		for (const line of lines) {
			try {
				const rec = JSON.parse(line);
				if (!rec?.content) continue;
				rawCount += 1;
				const hit = db.prepare('SELECT 1 FROM event_ledger WHERE channel_id = ? AND role = ? AND created_at = ? AND content = ? LIMIT 1')
					.get(String(rec.channelId || ''), String(rec.role || 'user'), Number(rec.ts) || 0, String(rec.content));
				if (!hit) missing += 1;
			} catch { /* ignore */ }
		}
	}
	const dbCount = Number(db.prepare('SELECT COUNT(*) AS n FROM event_ledger').get()?.n ?? 0);
	return { ok: missing === 0, rawCount, dbCount, missing };
}

/** 从 append-only raw_logs/*.jsonl 幂等重建或补齐受损的 event_ledger。 */
export function rebuildLedgerFromRawLogs(db, { dataDir = '', dateKey = '' } = {}) {
	const dir = String(dataDir ?? '').trim();
	if (!dir || !db) return { ok: false, error: 'missing_args', inserted: 0, skipped: 0 };
	const logDir = join(dir, 'raw_logs');
	if (!existsSync(logDir)) return { ok: true, inserted: 0, skipped: 0, files: 0 };

	const files = dateKey
		? [`${dateKey}.jsonl`].filter((f) => existsSync(join(logDir, f)))
		: readdirSync(logDir).filter((f) => f.endsWith('.jsonl')).sort();

	let inserted = 0;
	let skipped = 0;
	const findStmt = db.prepare('SELECT 1 FROM event_ledger WHERE channel_id = ? AND role = ? AND created_at = ? AND content = ? LIMIT 1');
	const insertStmt = db.prepare(`
		INSERT INTO event_ledger (id, session_id, channel_id, owner_id, role, content, msg_id, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
	`);

	for (const f of files) {
		const lines = readFileSync(join(logDir, f), 'utf8').split(/\r?\n/).filter(Boolean);
		for (const line of lines) {
			let rec = null;
			try { rec = JSON.parse(line); } catch { rec = null; }
			if (!rec?.content) { skipped += 1; continue; }
			const ch = String(rec.channelId || '');
			const role = ['user', 'assistant', 'system'].includes(rec.role) ? rec.role : 'user';
			const ts = Number(rec.ts) || Date.now();
			const content = String(rec.content);
			if (findStmt.get(ch, role, ts, content)) {
				skipped += 1;
				continue;
			}
			insertStmt.run(
				randomUUID(),
				String(rec.sessionId || ch || 'recovered'),
				ch || 'dsh:recovered',
				String(rec.ownerId || 'user:master'),
				role,
				content,
				String(rec.msgId || ''),
				ts
			);
			inserted += 1;
		}
	}
	return { ok: true, inserted, skipped, files: files.length };
}
