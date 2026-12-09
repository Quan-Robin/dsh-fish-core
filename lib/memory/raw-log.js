/**
 * raw-log.js —— append-only 原始对话按日 JSONL 事实源（永不改写/压缩原文）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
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
