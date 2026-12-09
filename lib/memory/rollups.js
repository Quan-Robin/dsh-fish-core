/**
 * rollups.js —— 三层记忆时间骨架（日/周/月/年滚压，硬上限 SKELETON_CAP = 1200 字）。
 *
 * 目标：为检索提供时间坐标骨架，同时保持单轮 L1 稳定前缀恒定不膨胀。
 */
import { randomUUID } from 'node:crypto';
import { dateKeyOf } from '../models/router.js';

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

export class EpisodeRollupStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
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
		const cleanText = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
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
		const dk = dateKey || dateKeyOf(this.now() - 86_400_000);
		const dayStart = new Date(`${dk}T00:00:00+08:00`).getTime();
		if (!Number.isFinite(dayStart)) return { written: false, reason: 'invalid_date' };
		const dayEnd = dayStart + 86_400_000 - 1;

		const rows = scope === 'group' && groupId
			? this.db.prepare(`
				SELECT role, content, created_at FROM event_ledger
				WHERE channel_id = ? AND created_at >= ? AND created_at <= ?
				ORDER BY created_at ASC LIMIT 40
			`).all(`group:${groupId}`, dayStart, dayEnd)
			: this.db.prepare(`
				SELECT role, content, created_at FROM event_ledger
				WHERE owner_id = ? AND created_at >= ? AND created_at <= ? AND channel_id NOT LIKE 'group:%'
				ORDER BY created_at ASC LIMIT 40
			`).all(String(ownerId), dayStart, dayEnd);

		const memRows = scope === 'group' && groupId
			? this.db.prepare(`
				SELECT content FROM memory_atoms
				WHERE status = 'active' AND scope = 'group' AND group_id = ? AND created_at >= ? AND created_at <= ?
				ORDER BY importance DESC LIMIT 6
			`).all(String(groupId), dayStart, dayEnd)
			: this.db.prepare(`
				SELECT content FROM memory_atoms
				WHERE status = 'active' AND owner_id = ? AND scope IN ('private', 'shared') AND created_at >= ? AND created_at <= ?
				ORDER BY importance DESC LIMIT 6
			`).all(String(ownerId), dayStart, dayEnd);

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
					summaryText = rawTxt.slice(0, 80);
				}
			} catch { /* 回退确定性浓缩 */ }
		}
		if (!summaryText) {
			const parts = [
				...memRows.slice(0, 2).map((m) => String(m.content || '').replace(/\s+/g, ' ').trim()),
				...rows.filter((r) => r.role === 'user').slice(0, 3).map((r) => String(r.content || '').replace(/\s+/g, ' ').trim())
			].filter(Boolean);
			summaryText = parts.join('；').slice(0, 80);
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
		let mergedWeeks = 0;
		let mergedMonths = 0;
		let mergedYears = 0;
		const ownerArg = String(ownerId);
		const grpArg = String(groupId ?? '');

		// 1) 将超出最近 7 天的日条目按 ISO 周滚压为周条目
		const days = this.list({ ownerId, scope, groupId, levels: ['day'] });
		if (days.length > 7) {
			const olderDays = days.slice(0, days.length - 7);
			const byWeek = new Map();
			for (const d of olderDays) {
				const wk = isoWeekKey(d.period_key);
				if (!byWeek.has(wk)) byWeek.set(wk, []);
				byWeek.get(wk).push(d);
			}
			for (const [wk, items] of byWeek.entries()) {
				if (items.length === 0) continue;
				const combined = items.map((x) => `${x.period_key.slice(5)}:${x.text}`).join('；').slice(0, 120);
				this.upsert({
					ownerId,
					scope,
					groupId,
					level: 'week',
					periodKey: wk,
					text: combined,
					fromTs: Math.min(...items.map((x) => Number(x.from_ts) || 0)),
					toTs: Math.max(...items.map((x) => Number(x.to_ts) || 0))
				});
				const ph = items.map(() => '?').join(',');
				this.db.prepare(`DELETE FROM episode_rollups WHERE id IN (${ph})`).run(...items.map((x) => x.id));
				mergedWeeks += 1;
			}
		}

		const renderedLen = () => this.renderSkeleton({ ownerId: ownerArg, scope, groupId: grpArg, maxChars: 100_000 }).length;

		// 2) 若总长度仍超 SKELETON_CAP，先把较老周滚压为月
		if (renderedLen() > maxChars) {
			const weeks = this.list({ ownerId, scope, groupId, levels: ['week'] });
			if (weeks.length > 4) {
				const olderWeeks = weeks.slice(0, weeks.length - 4);
				const byMonth = new Map();
				for (const w of olderWeeks) {
					const mk = dateKeyOf(Number(w.from_ts) || this.now()).slice(0, 7);
					if (!byMonth.has(mk)) byMonth.set(mk, []);
					byMonth.get(mk).push(w);
				}
				for (const [mk, items] of byMonth.entries()) {
					const combined = items.map((x) => `${x.period_key}:${x.text}`).join('；').slice(0, 140);
					this.upsert({
						ownerId,
						scope,
						groupId,
						level: 'month',
						periodKey: mk,
						text: combined,
						fromTs: Math.min(...items.map((x) => Number(x.from_ts) || 0)),
						toTs: Math.max(...items.map((x) => Number(x.to_ts) || 0))
					});
					const ph = items.map(() => '?').join(',');
					this.db.prepare(`DELETE FROM episode_rollups WHERE id IN (${ph})`).run(...items.map((x) => x.id));
					mergedMonths += 1;
				}
			}
		}

		// 3) 若仍超 SKELETON_CAP，把较老月滚压为年
		if (renderedLen() > maxChars) {
			const months = this.list({ ownerId, scope, groupId, levels: ['month'] });
			if (months.length > 3) {
				const olderMonths = months.slice(0, months.length - 3);
				const byYear = new Map();
				for (const m of olderMonths) {
					const yk = m.period_key.slice(0, 4);
					if (!byYear.has(yk)) byYear.set(yk, []);
					byYear.get(yk).push(m);
				}
				for (const [yk, items] of byYear.entries()) {
					const combined = items.map((x) => `${x.period_key}:${x.text}`).join('；').slice(0, 160);
					this.upsert({
						ownerId,
						scope,
						groupId,
						level: 'year',
						periodKey: yk,
						text: combined,
						fromTs: Math.min(...items.map((x) => Number(x.from_ts) || 0)),
						toTs: Math.max(...items.map((x) => Number(x.to_ts) || 0))
					});
					const ph = items.map(() => '?').join(',');
					this.db.prepare(`DELETE FROM episode_rollups WHERE id IN (${ph})`).run(...items.map((x) => x.id));
					mergedYears += 1;
				}
			}
		}

		return { mergedWeeks, mergedMonths, mergedYears, length: renderedLen() };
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
				kept.unshift(ln.slice(0, maxChars));
				break;
			}
			kept.unshift(ln);
			total += addLen;
		}
		return kept.join('\n');
	}
}
