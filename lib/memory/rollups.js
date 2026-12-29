/**
 * rollups.js —— 三层记忆时间骨架（日/周/月/年滚压，硬上限 SKELETON_CAP = 1200 字）。
 *
 * 目标：为检索提供时间坐标骨架，同时保持单轮 L1 稳定前缀恒定不膨胀。
 */
import { exitHandoffFrom } from './chunker.js';
import { randomUUID } from 'node:crypto';
import { dateKeyOf } from '../models/router.js';
import { localDay } from './local-day.js';
import { getKv, setKv, withTransaction } from './db.js';
import { mayProject, restrictedRefKeys } from './projection.js';
import { isLiveAtom, matchesWork, usableSpeech } from './store.js';
import { staleFollowupCue } from './open-loops.js';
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

/** 调用方显式给出同一作品的原子关联；不靠昵称、同句或相邻时间推断配对。 */
export function composeWorkExcerpt(db, {
	workId, memoryIds, ownerId = 'user:master', channelId, scope = 'private', groupId = '', now = Date.now()
} = {}) {
	const name = String(workId ?? '').trim();
	const parts = [];
	if (name && channelId && Array.isArray(memoryIds)) {
		const find = db.prepare(`SELECT * FROM memory_atoms WHERE id = ? AND owner_id = ? AND scope = ? AND group_id = ?`);
		for (const id of new Set(memoryIds)) {
			const row = find.get(id, ownerId, scope, groupId);
			if (!isLiveAtom(db, row, { channelId, now }) || !mayProject(row, { group: scope === 'group' }) || parts.some(p => p.author === row.speaker_role)) continue;
			if (!matchesWork(row, name)) continue;
			parts.push({ id, author: row.speaker_role, sourceEventId: row.source_event_id, content: shorten(row.content, 60) });
			if (parts.length === 2) break;
		}
	}
	return { parts, text: parts.map(p => `${p.author === 'assistant' ? '小鱼' : '对方'}：${p.content}`).join('；') };
}

// 只存实际输入的引用，不复制原文。滚压时跟随保存的父行，旧表无需迁移。
const refsKey = id => `rollup:refs:${id}`;
function references({ events, atoms }) {
	return {
		ownerIds: [...new Set([...events, ...atoms].map(r => r.owner_id))],
		eventIds: events.map(r => r.id),
		memoryIds: atoms.map(m => m.id)
	};
}

// 精确换手只遮掉能逐字对齐的独立分句。软删、拒记、普通编辑或无法定位的改口绝不猜测剩余范围。
function rollupSpeech(row, related, now) {
	if (!usableSpeech(row) || (row.role === 'user' && !row.channel_id.startsWith('group:') && exitHandoffFrom(row.content))) return '';
	let text = row.content;
	for (const atom of related) {
		if (atom.status === 'active') {
			if (atom.valid_from > now || !mayProject(atom, { group: row.channel_id.startsWith('group:') })) return '';
			continue;
		}
		if (atom.status !== 'superseded' || atom.successor !== 'correction' || atom.speaker_role !== row.role) return '';
		const clause = /分工[：:]\s*(.+)$/u.exec(atom.content)?.[1]?.trim().replace(/[。！？；]+$/u, '');
		if (!clause) return '';
		const parts = text.split(/[。！？；\n]/u).map(s => s.trim()).filter(Boolean);
		if (!parts.includes(clause)) return '';
		text = parts.filter(s => s !== clause).join('。');
	}
	return text;
}

function dayInputs(db, { ownerId, scope, groupId, dayStart, dayEnd, now }, only = null) {
	const group = scope === 'group';
	const source = group ? `channel_id = ? AND NOT EXISTS (
		SELECT 1 FROM kv WHERE key = 'group:withdrawn:' || event_ledger.id)` : "owner_id = ? AND channel_id NOT LIKE 'group:%'";
	const partition = group ? "scope = 'group' AND group_id = ?" : "owner_id = ? AND scope IN ('private', 'shared')";
	// 在途重验与历史回填只取原本入选的有限 ID，不重新遍历整群一天的聊天。
	const restricted = only ? 'AND id IN (SELECT value FROM json_each(?))' : '';
	const rows = db.prepare(`SELECT * FROM event_ledger WHERE ${source} AND role IN ('user','assistant')
		AND created_at BETWEEN ? AND ? ${restricted} ORDER BY created_at, rowid`)
		.iterate(group ? `group:${groupId}` : ownerId, dayStart, dayEnd, ...(only ? [JSON.stringify(only.eventIds)] : []));
	const bound = db.prepare(`SELECT a.content, a.speaker_role, a.scope, a.policy_json, a.status, a.valid_from, a.valid_to, n.kind AS successor
		FROM memory_atoms a LEFT JOIN memory_atoms n ON n.id = a.superseded_by
		WHERE a.source_event_id <> '' AND a.source_event_id = ? AND a.owner_id = ?`);
	const events = [];
	for (const row of rows) {
		const content = rollupSpeech(row, bound.all(row.id, row.owner_id), now);
		if (!content) continue;
		const [line] = dialogueOnly([{ ...row, content }]);
		if (line) events.push({ ...row, content: line.content });
		if (events.length >= 18) break;
	}
	const candidates = db.prepare(`SELECT * FROM memory_atoms WHERE status = 'active' AND ${partition}
		AND created_at BETWEEN ? AND ? AND valid_from <= ? ${restricted} ORDER BY importance DESC, rowid`)
		.iterate(group ? groupId : ownerId, dayStart, dayEnd, dayEnd, ...(only ? [JSON.stringify(only.memoryIds)] : []));
	const atoms = [];
	for (const row of candidates) {
		if (!isLiveAtom(db, row, { now }) || (!group && exitHandoffFrom(row.content)) || !mayProject(row, { group })) continue;
		atoms.push(row);
		if (atoms.length >= 6) break;
	}
	return { events, atoms };
}

function fallbackText({ events, atoms }) {
	// 同一来源先取原子，不再拼回未经拆分的原句；两方都留出空间。
	const seen = new Set(atoms.map(m => m.source_event_id));
	const parts = [...atoms.map(m => ({ role: m.speaker_role, content: m.content })), ...events.filter(e => !seen.has(e.id))];
	if (!parts.length) return '';
	const first = parts[0], other = parts.find(p => p.role !== first.role);
	const texts = [first, other, ...parts].filter(Boolean).map(p => p.content.replace(/\s+/gu, ' ').trim());
	return shorten([...new Set(texts)].slice(0, 5).map(t => shorten(t, other ? 38 : 80)).join('；'), 80);
}

function rebuildDayText(db, row, days, changed, now) {
	const items = [];
	// 月/年已经丢失子层日期分隔，跨月的一周归属以它的首日为准，不能拿撤回日期推算。
	const rebuildAll = row.level === 'month' || row.level === 'year';
	for (const date of rebuildAll ? Object.keys(days).sort() : changed) {
		// 旧库可能按 UTC+8 结算，也可能已换时区。只在原归档范围按该日的确切 ID 重验，
		// 不按当前时区重切旧来源；日期标签只用于层级归并。
		const input = dayInputs(db, { ownerId: row.owner_id, scope: row.scope, groupId: row.group_id,
			dayStart: row.from_ts, dayEnd: row.to_ts, now }, days[date]);
		days[date] = references(input);
		items.push({ period_key: date, text: fallbackText(input), from_ts: localDay(date)?.start ?? row.from_ts });
	}
	let updates = items;
	for (const rule of ARCHIVE_LEVELS) {
		if (rule.child === row.level) break;
		if (rule.level === row.level) {
			updates = [{ text: mergeArchive(rebuildAll ? '' : row.text, updates, rule) }];
			break;
		}
		// 逐级重建，不复用旧混合正文。
		updates = [...Map.groupBy(updates, rule.parent)].map(([period_key, group]) => ({
			period_key, from_ts: group[0].from_ts, text: mergeArchive('', group, rule)
		}));
	}
	return updates[0]?.text || '';
}

function replaceDay(db, row, days, changed, now) {
	const text = rebuildDayText(db, row, days, changed, now);
	if (text) {
		db.prepare('UPDATE episode_rollups SET text = ?, updated_at = ? WHERE id = ?').run(text, now, row.id);
		setKv(db, refsKey(row.id), days, now);
	} else {
		db.prepare('DELETE FROM episode_rollups WHERE id = ?').run(row.id);
		db.prepare('DELETE FROM kv WHERE key = ?').run(refsKey(row.id));
	}
}

// 重新汇编时连最后一条源也已失效，不能因 empty_day / empty_summary 提前返回留下旧副本。
function refreshExistingDay(db, target, date) {
	const rows = db.prepare(`SELECT * FROM episode_rollups WHERE owner_id = ? AND scope = ? AND group_id = ?
		AND from_ts <= ? AND to_ts >= ?`).all(target.ownerId, target.scope, target.groupId, target.dayEnd, target.dayStart);
	for (const row of rows) {
		const days = getKv(db, refsKey(row.id));
		if (days?.[date]) replaceDay(db, row, days, [date], target.now);
	}
}

// 由撤回事务同步调用。无依赖清单的旧汇编只能按作用域和时间窗保守失效。
export function invalidateRollups(db, { atom, ownerId, groupEvent, now = Date.now() }) {
	const eventId = groupEvent?.id || atom?.source_event_id;
	const target = ownerId || atom?.owner_id || groupEvent?.owner_id;
	if (!target) return;
	const eventTime = groupEvent?.created_at ?? (eventId && db.prepare('SELECT created_at FROM event_ledger WHERE id = ?').get(eventId)?.created_at);
	// 群撤回也会使隔天才提取的原子失效，不能仅用原消息日期定位日结。
	const groupId = groupEvent ? groupEvent.channel_id.slice(6) : atom?.group_id;
	const sources = groupEvent ? db.prepare(`SELECT id, created_at FROM memory_atoms WHERE source_event_id <> ''
		AND source_event_id = ? AND scope = 'group' AND group_id = ?`).all(eventId, groupId) : atom ? [atom] : [];
	const memoryIds = new Set(sources.map(m => m.id));
	const times = [eventTime, ...sources.map(m => m.created_at)].filter(Number.isFinite);
	const rows = ownerId ? db.prepare(`SELECT * FROM episode_rollups WHERE owner_id = ? OR scope = 'group'`).all(target)
		: db.prepare(`SELECT * FROM episode_rollups WHERE ${groupEvent || atom.scope === 'group'
			? "scope = 'group' AND group_id = ?" : "owner_id = ? AND scope <> 'group'"}
			AND from_ts <= ? AND to_ts >= ?`).all(groupEvent || atom.scope === 'group' ? groupId : target,
			Math.max(...times), Math.min(...times));
	for (const row of rows) {
		const key = refsKey(row.id);
		if (ownerId && row.owner_id === ownerId) {
			db.prepare('DELETE FROM kv WHERE key = ?').run(key);
			continue; // forgetPerson 随后删除归属行
		}
		const days = getKv(db, key);
		if (!days || !Object.keys(days).length) {
			if (times.some(ts => row.from_ts <= ts && ts <= row.to_ts)) {
				db.prepare('DELETE FROM episode_rollups WHERE id = ?').run(row.id);
				db.prepare('DELETE FROM kv WHERE key = ?').run(key);
			}
			continue;
		}
		const affected = Object.keys(days).filter(date => ownerId ? days[date].ownerIds.includes(ownerId)
			: days[date].memoryIds.some(id => memoryIds.has(id)) || (eventId && days[date].eventIds.includes(eventId)));
		if (affected.length) replaceDay(db, row, days, affected, now);
	}
}

// 现有日结以行是否仍存在表示有效性，没有独立 status 列。带引用的日结还须在读取时重验：
// 旧日结允许混入 shared，但私域 DMN 不能拿混合摘要当成纯私域证据，也不能现场改写日结。
function intactPrivateDay(db, row, now) {
	if (row.refs == null) return true; // 兼容旧版及手工 upsert 的独立日摘
	let refs;
	try { refs = JSON.parse(row.refs)?.[row.period_key]; } catch { return false; }
	if (!Array.isArray(refs?.ownerIds) || refs.ownerIds.length !== 1 || refs.ownerIds[0] !== row.owner_id ||
		!Array.isArray(refs.eventIds) || !Array.isArray(refs.memoryIds) || !(refs.eventIds.length + refs.memoryIds.length)) return false;
	const { events, atoms } = dayInputs(db, { ownerId: row.owner_id, scope: 'private', groupId: '',
		dayStart: row.from_ts, dayEnd: row.to_ts, now }, refs);
	return events.length === refs.eventIds.length && atoms.length === refs.memoryIds.length &&
		atoms.every(m => m.scope === 'private' && m.group_id === '');
}

/** 稀疏图 DMN 的只读远锚。只读单日日摘，周/月/年混合文本不能冒充某一天。 */
export function listDistantRollupAnchors(db, {
	ownerId = 'user:master', minAgeDays = 3, limit = 4, now = Date.now()
} = {}) {
	const cap = Math.min(32, Math.floor(Number(limit)));
	const cutoff = now - Math.max(0, Number(minAgeDays)) * 86_400_000;
	if (!db || !ownerId || !(cap > 0) || !Number.isFinite(cutoff)) return [];
	const rows = db.prepare(`SELECT r.*, k.value AS refs FROM episode_rollups r
		LEFT JOIN kv k ON k.key = 'rollup:refs:' || r.id
		WHERE r.owner_id = ? AND r.scope = 'private' AND r.group_id = '' AND r.level = 'day'
		AND r.created_at <= ? AND r.to_ts <= ? AND r.from_ts <= r.to_ts
		ORDER BY r.to_ts DESC, r.period_key DESC, r.id`).iterate(ownerId, cutoff, cutoff);
	const result = [];
	for (const row of rows) {
		const summary = row.text.trim();
		if (!usableSpeech({ role: 'user', content: summary }) || !intactPrivateDay(db, row, now)) continue;
		if (staleFollowupCue(db, summary, row.to_ts, { ownerId, now })) continue;
		result.push({ id: row.id, dayKey: row.period_key, summary, createdAt: row.created_at });
		if (result.length === cap) break;
	}
	return result;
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
		toTs = 0,
		days
	}) {
		const pk = String(periodKey ?? '').trim();
		const cleanText = shorten(String(text ?? '').replace(/\s+/g, ' ').trim(), 160);
		if (!pk || !cleanText) return { ok: false };
		const ts = this.now();
		const { id } = this.db.prepare(`
			INSERT INTO episode_rollups (id, owner_id, scope, group_id, level, period_key, text, from_ts, to_ts, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(owner_id, scope, group_id, level, period_key) DO UPDATE SET
				text = excluded.text,
				from_ts = MIN(episode_rollups.from_ts, excluded.from_ts),
				to_ts = MAX(episode_rollups.to_ts, excluded.to_ts),
				updated_at = excluded.updated_at
			RETURNING id
		`).get(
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
		if (days) setKv(this.db, refsKey(id), days, ts);
		else this.db.prepare('DELETE FROM kv WHERE key = ?').run(refsKey(id));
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
		const day = dateKey ? localDay(dateKey) : localDay(dateKeyOf(now), -1);
		if (!day) return { written: false, reason: 'invalid_date' };
		const { key: dk, start: dayStart } = day;
		const dayEnd = Math.min(day.end - 1, now);

		const target = { ownerId, scope, groupId, dayStart, dayEnd, now };
		const snapshot = dayInputs(this.db, target);
		const { events: rows, atoms: memRows } = snapshot;
		if (!rows.length && !memRows.length) {
			withTransaction(this.db, () => refreshExistingDay(this.db, target, dk));
			return { written: false, reason: 'empty_day', dateKey: dk };
		}

		let summaryText = '';
		if (typeof completeFn === 'function' && rows.length >= 2) {
			try {
				const route = router?.selectRoute?.({ taskType: 'digest' });
				const snippet = [
					...rows.slice(0, 18).map((r) => `${r.role === 'assistant' ? '我' : '对方'}: ${String(r.content || '').slice(0, 60)}`),
					...memRows.map((m) => `[记忆] ${m.speaker_role === 'assistant' ? '我' : '对方'}: ${String(m.content || '').slice(0, 60)}`)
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
		// 生成成功和异常回退走同一道提交门：旧结果绝不用于变化后的来源集。
		return withTransaction(this.db, () => {
			const atCommit = { ...target, now: this.now() };
			const input = dayInputs(this.db, atCommit, references(snapshot));
			if (!summaryText || JSON.stringify(input) !== JSON.stringify(snapshot)) summaryText = fallbackText(input);
			if (!summaryText) {
				refreshExistingDay(this.db, atCommit, dk);
				return { written: false, reason: 'empty_summary', dateKey: dk };
			}
			const saved = this.upsert({ ownerId, scope, groupId, level: 'day', periodKey: dk,
				text: summaryText, fromTs: dayStart, toTs: dayEnd, days: { [dk]: references(input) } });
			return { written: saved.ok, dateKey: dk, text: saved.text };
		});
	}

	/** 超过数量或超过 SKELETON_CAP 时，将较老日条目滚压为周，周滚压为月，月滚压为年。 */
	compactHierarchy({ ownerId = 'user:master', scope = 'private', groupId = '', maxChars = SKELETON_CAP } = {}) {
		const target = { ownerId: String(ownerId), scope, groupId: String(groupId ?? '') };
		const length = () => this.renderSkeleton({ ...target, maxChars: 100_000 }).length;
		const merged = { week: 0, month: 0, year: 0 };
		return withTransaction(this.db, () => {
			const existing = this.db.prepare(`SELECT id, text FROM episode_rollups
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
						days: Object.assign({}, ...[old, ...items].filter(Boolean).map(r => getKv(this.db, refsKey(r.id), {}))),
						text: mergeArchive(old?.text, items, rule),
						fromTs: Math.min(...items.map(r => r.from_ts)),
						toTs: Math.max(...items.map(r => r.to_ts))
					});
					if (!saved.ok) continue;
					const ph = items.map(() => '?').join(',');
					this.db.prepare(`DELETE FROM episode_rollups WHERE id IN (${ph})`).run(...items.map(r => r.id));
					this.db.prepare(`DELETE FROM kv WHERE key IN (${ph})`).run(...items.map(r => refsKey(r.id)));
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
		const now = this.now();
		// 超限时保留最新条目。只重验实际要装入前缀的条目；命中旧越权来源时按天局部重读。
		const kept = [];
		let total = 0;
		for (let i = rows.length - 1; i >= 0; i--) {
			const r = rows[i];
			const days = getKv(this.db, refsKey(r.id), {});
			if (!days || typeof days !== 'object' || Object.values(days).some(d =>
				!Array.isArray(d?.memoryIds) || !Array.isArray(d.eventIds))) continue;
			const blocked = restrictedRefKeys(this.db, days, now);
			const text = blocked.size ? rebuildDayText(this.db, r, days, [...blocked], now) : r.text;
			if (!text) continue;
			const ln = `- [${r.period_key}${levelTag[r.level] || ''}] ${text}`;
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
