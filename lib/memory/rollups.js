/**
 * rollups.js —— 三层记忆时间骨架（日/周/月/年滚压，硬上限 SKELETON_CAP = 1200 字）。
 *
 * 目标：为检索提供时间坐标骨架，同时保持单轮 L1 稳定前缀恒定不膨胀。
 */
import { randomUUID } from 'node:crypto';
import { dateKeyOf } from '../models/router.js';
import { getKv, setKv, withTransaction } from './db.js';
import { dialogueOnly } from '../scene/compiler.js';
import { getFactEvolutionChain, nightlyForgetting } from './temporal-forgetting.js';

export const SKELETON_CAP = 1200;

function isoWeekKey(dateKey) {
	const d = new Date(`${dateKey}T12:00:00+08:00`);
	if (Number.isNaN(d.getTime())) return `${dateKey.slice(0, 4)}-W01`;
	const tmp = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
	const dayNum = tmp.getUTCDay() || 7;
	tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum);
	const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1));
	const weekNo = Math.ceil((((tmp - yearStart) / 86_400_000) + 1) / 7);
	return `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

const ARCHIVE_LEVELS = [
	{ child: 'day', keep: 7, level: 'week', cap: 120, parent: r => isoWeekKey(r.period_key), marker: /^(\d{2}-\d{2}):/u },
	{ child: 'week', keep: 4, level: 'month', cap: 140, parent: r => dateKeyOf(r.from_ts).slice(0, 7), marker: /^(\d{4}-W\d{2}):/u },
	{ child: 'month', keep: 3, level: 'year', cap: 160, parent: r => r.period_key.slice(0, 4), marker: /^(\d{4}-\d{2}|\d{2}月):/u }
];

function shorten(text, limit) {
	if (limit <= 0) return '';
	if (text.length <= limit) return text;
	if (limit <= 1) return '…';
	return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

// 每晚通常只挪入一个子周期。只按本层日期头拆分旧摘要，普通分号仍属于原文。
function mergeArchive(previous, items, { level, marker, cap }) {
	const parts = new Map();
	const year = level === 'year' ? items[0].period_key.slice(0,4) : '';
	let key = '';
	for (const piece of (previous || '').split('；')) {
		const match = marker.exec(piece);
		if (match) key = year && match[1].endsWith('月') ? `${year}-${match[1].slice(0,2)}` : match[1];
		const value = piece.slice(match?.[0].length ?? 0);
		if (match || !parts.has(key)) parts.set(key, value);
		else parts.set(key, `${parts.get(key)}；${value}`);
	}
	for (const item of items) {
		const id = level === 'week' ? item.period_key.slice(5) : item.period_key;
		// 上层已带时间坐标，摘要先保留事情本身。原文中的日期不另起条目。
		const body = level === 'week' ? item.text : item.text.replace(/(^|；)(?:\d{4}-W\d{2}|\d{2}-\d{2}):/gu, (_, sep) => sep ? '，' : '');
		parts.set(id, body.replace(/；(?=(?:\d{2}-\d{2}|\d{4}-W?\d{2}|\d{2}月):)/gu, '，'));
	}
	const entries = [...parts].filter(([, value]) => value).map(([id, value]) => ({ label: id ? `${id}:` : '', value }));
	if (year) {
		// 年份已在骨架行首。满半年换短标签，满年每月仍可分到至少 9 字。
		for (const entry of entries) {
			if (entries.length >= 6 && entry.label.startsWith(year + '-')) entry.label = entry.label.slice(5,7) + '月:';
		}
	}
	// 短条目用不完的空间留给较长的条目，跨年周仍按写入时间排序。
	let space = cap + 1 - entries.reduce((n, e) => n + e.label.length + 1, 0);
	const byLength = [...entries].sort((a, b) => a.value.length - b.value.length);
	for (const [i, entry] of byLength.entries()) {
		const limit = Math.floor(space / (entries.length - i));
		if (year && entry.value.length > limit) {
			// 首次需要压缩时优先保留能撑到年末的短句。未超预算时不丢正文。
			const short = entry.value.split(/[，；。！？]/u).map(s => s.trim())
				.find(s => s.length >= 4 && s.length <= 9 && !s.includes('…'));
			if (short) entry.value = short;
		}
		entry.value = shorten(entry.value, limit);
		space -= entry.value.length;
	}
	return entries.map(e => e.label + e.value).join('；');
}

export class EpisodeRollupStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	getFactEvolutionChain(query) {
		return getFactEvolutionChain(this.db, { ...query, now: this.now() });
	}

	// Separate watermark: a failed archive can retry without rerunning daily consolidation.
	maintainForgetting(config = {}) {
		const now = this.now(), today = dateKeyOf(now), key = 'trackB.lastForgetting';
		if (config.enabled === false || new Date(now).getHours() < 22 || getKv(this.db, key) === today) return null;
		return withTransaction(this.db, () => {
			if (getKv(this.db, key) === today) return null;
			const result = nightlyForgetting(this.db, config, now);
			setKv(this.db, key, today, now);
			return result;
		});
	}

	// The sleep block uses activity density only. Never resurrect free-form archived text after a correction.
	recentPrivateDays(ownerId, now = this.now()) {
		return this.db.prepare(`SELECT count(*) AS n FROM episode_rollups WHERE owner_id = ?
			AND scope = 'private' AND group_id = '' AND level = 'day' AND from_ts BETWEEN ? AND ?`)
			.get(ownerId, now - 7 * 86_400_000, now).n;
	}

	upsert({
		ownerId = 'user:master',
		scope = 'private',
		groupId = '',
		level = 'day',
		periodKey,
		text,
		fromTs = 0,
		toTs = 0
	}) {
		const pk = String(periodKey ?? '').trim();
		const cleanText = shorten(String(text ?? '').replace(/\s+/g, ' ').trim(), 160);
		if (!pk || !cleanText) return { ok: false };
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO episode_rollups (id, owner_id, scope, group_id, level, period_key, text, from_ts, to_ts, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(owner_id, scope, group_id, level, period_key) DO UPDATE SET
				text = excluded.text,
				from_ts = MIN(episode_rollups.from_ts, excluded.from_ts),
				to_ts = MAX(episode_rollups.to_ts, excluded.to_ts),
				updated_at = excluded.updated_at
		`).run(
			randomUUID(),
			String(ownerId),
			String(scope),
			String(groupId ?? ''),
			String(level),
			pk,
			cleanText,
			Number(fromTs) || ts,
			Number(toTs) || ts,
			ts,
			ts
		);
		return { ok: true, level, periodKey: pk, text: cleanText };
	}

	list({ ownerId = 'user:master', scope = 'private', groupId = '', levels = ['year', 'month', 'week', 'day'] } = {}) {
		const lvList = Array.isArray(levels) && levels.length > 0 ? levels : ['year', 'month', 'week', 'day'];
		const ph = lvList.map(() => '?').join(',');
		if (scope === 'group') {
			return this.db.prepare(`
				SELECT * FROM episode_rollups
				WHERE scope = 'group' AND group_id = ? AND level IN (${ph})
				ORDER BY from_ts ASC, period_key ASC
			`).all(String(groupId ?? ''), ...lvList);
		}
		return this.db.prepare(`
			SELECT * FROM episode_rollups
			WHERE owner_id = ? AND scope = ? AND level IN (${ph})
			ORDER BY from_ts ASC, period_key ASC
		`).all(String(ownerId), String(scope), ...lvList);
	}

	async rollupDayFromLedger({
		ownerId = 'user:master',
		scope = 'private',
		groupId = '',
		dateKey = '',
		completeFn = null,
		router = null
	} = {}) {
		if (scope === 'group' && !String(groupId ?? '').trim()) return { written: false, reason: 'missing_group' };
		if (scope !== 'group' && (scope !== 'private' || groupId)) return { written: false, reason: 'invalid_scope' };
		const now = this.now();
		const dk = dateKey || dateKeyOf(now - 86_400_000);
		const dayStart = new Date(`${dk}T00:00:00+08:00`).getTime();
		if (!Number.isFinite(dayStart)) return { written: false, reason: 'invalid_date' };
		const dayEnd = Math.min(dayStart + 86_400_000 - 1, now);

		// A backfill must not turn the source turn of an obsolete atom into a current fact again.
		const currentSource = `NOT EXISTS (SELECT 1 FROM memory_atoms m WHERE m.source_event_id <> ''
			AND m.source_event_id = event_ledger.id AND m.owner_id = event_ledger.owner_id
			AND m.status <> 'active')`;
		const rows = dialogueOnly(scope === 'group'
			? this.db.prepare(`
				SELECT role, content, created_at FROM event_ledger
				WHERE channel_id = ? AND role IN ('user','assistant') AND content <> '[本轮不记忆]' AND created_at >= ? AND created_at <= ?
				  AND ${currentSource}
				ORDER BY created_at ASC LIMIT 40
			`).all(`group:${groupId}`, dayStart, dayEnd)
			: this.db.prepare(`
				SELECT role, content, created_at FROM event_ledger
				WHERE owner_id = ? AND role IN ('user','assistant') AND content <> '[本轮不记忆]' AND created_at >= ? AND created_at <= ? AND channel_id NOT LIKE 'group:%'
				  AND ${currentSource}
				ORDER BY created_at ASC LIMIT 40
			`).all(String(ownerId), dayStart, dayEnd));

		const memRows = scope === 'group'
			? this.db.prepare(`
				SELECT content FROM memory_atoms
				WHERE status = 'active' AND scope = 'group' AND group_id = ? AND created_at >= ? AND created_at <= ?
				  AND valid_from <= ? AND (valid_to = 0 OR valid_to > ?)
				ORDER BY importance DESC LIMIT 6
			`).all(String(groupId), dayStart, dayEnd, dayEnd, now)
			: this.db.prepare(`
				SELECT content FROM memory_atoms
				WHERE status = 'active' AND owner_id = ? AND scope IN ('private', 'shared') AND created_at >= ? AND created_at <= ?
				  AND valid_from <= ? AND (valid_to = 0 OR valid_to > ?)
				ORDER BY importance DESC LIMIT 6
			`).all(String(ownerId), dayStart, dayEnd, dayEnd, now);

		if (rows.length === 0 && memRows.length === 0) {
			return { written: false, reason: 'empty_day', dateKey: dk };
		}

		let summaryText = '';
		if (typeof completeFn === 'function' && rows.length >= 2) {
			try {
				const route = router?.selectRoute?.({ taskType: 'digest' });
				const snippet = [
					...rows.slice(0, 18).map((r) => `${r.role === 'assistant' ? '我' : '对方'}: ${String(r.content || '').slice(0, 60)}`),
					...memRows.map((m) => `[记忆] ${String(m.content || '').slice(0, 60)}`)
				].join('\n');
				const res = await completeFn({
					route,
					taskType: 'digest',
					maxTokens: 120,
					temperature: 0.2,
					prompt: `把下面这一天（${dk}）聊过的核心事情浓缩成一句话（严格不超过 75 字，保留具体人名/事物，不要空泛套话）：\n${snippet}`
				});
				const rawTxt = String(res?.text ?? '').replace(/\s+/g, ' ').trim();
				if (res?.ok !== false && rawTxt.length >= 6) {
					summaryText = shorten(rawTxt, 80);
				}
			} catch { /* 回退确定性浓缩 */ }
		}
		if (!summaryText) {
			const parts = [
				...memRows.slice(0, 2).map((m) => String(m.content || '').replace(/\s+/g, ' ').trim()),
				...rows.filter((r) => r.role === 'user').slice(0, 3).map((r) => String(r.content || '').replace(/\s+/g, ' ').trim())
			].filter(Boolean);
			summaryText = shorten([...new Set(parts)].join('；'), 80);
		}
		if (!summaryText) return { written: false, reason: 'empty_summary', dateKey: dk };

		const saved = this.upsert({
			ownerId,
			scope,
			groupId,
			level: 'day',
			periodKey: dk,
			text: summaryText,
			fromTs: dayStart,
			toTs: dayEnd
		});
		return { written: saved.ok, dateKey: dk, text: saved.text };
	}

	/** 超过数量或超过 SKELETON_CAP 时，将较老日条目滚压为周，周滚压为月，月滚压为年。 */
	compactHierarchy({ ownerId = 'user:master', scope = 'private', groupId = '', maxChars = SKELETON_CAP } = {}) {
		const target = { ownerId: String(ownerId), scope, groupId: String(groupId ?? '') };
		const length = () => this.renderSkeleton({ ...target, maxChars: 100_000 }).length;
		const merged = { week: 0, month: 0, year: 0 };
		return withTransaction(this.db, () => {
			const existing = this.db.prepare(`SELECT text FROM episode_rollups
				WHERE owner_id = ? AND scope = ? AND group_id = ? AND level = ? AND period_key = ?`);
			for (const rule of ARCHIVE_LEVELS) {
				if (rule.level !== 'week' && length() <= maxChars) break;
				// 同一群可读多位发言人的摘要，归档只能合并本次指定归属的行。
				const rows = this.list({ ...target, levels: [rule.child] })
					.filter(r => r.owner_id === target.ownerId && r.group_id === target.groupId);
				const groups = Map.groupBy(rows.slice(0, -rule.keep), rule.parent);
				for (const [periodKey, items] of groups) {
					const old = existing.get(target.ownerId, scope, target.groupId, rule.level, periodKey);
					const saved = this.upsert({
						...target, level: rule.level, periodKey,
						text: mergeArchive(old?.text, items, rule),
						fromTs: Math.min(...items.map(r => r.from_ts)),
						toTs: Math.max(...items.map(r => r.to_ts))
					});
					if (!saved.ok) continue;
					const ph = items.map(() => '?').join(',');
					this.db.prepare(`DELETE FROM episode_rollups WHERE id IN (${ph})`).run(...items.map(r => r.id));
					merged[rule.level]++;
				}
			}
			return { mergedWeeks: merged.week, mergedMonths: merged.month, mergedYears: merged.year, length: length() };
		});
	}

	renderSkeleton({ ownerId = 'user:master', scope = 'private', groupId = '', maxChars = SKELETON_CAP } = {}) {
		const rows = this.list({ ownerId, scope, groupId });
		if (rows.length === 0) return '';
		const levelTag = { year: '年', month: '月', week: '周', day: '日' };
		const lines = rows.map((r) => `- [${r.period_key}${levelTag[r.level] || ''}] ${r.text}`);
		// 超限时保留最新条目（从后往前装入）
		const kept = [];
		let total = 0;
		for (let i = lines.length - 1; i >= 0; i--) {
			const ln = lines[i];
			const addLen = kept.length > 0 ? ln.length + 1 : ln.length;
			if (total + addLen > maxChars && kept.length > 0) break;
			if (ln.length > maxChars && kept.length === 0) {
				kept.unshift(shorten(ln, maxChars));
				break;
			}
			kept.unshift(ln);
			total += addLen;
		}
		return kept.join('\n');
	}
}
