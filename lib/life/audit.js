/**
 * audit.js —— 事实三元组 (subject, predicate, object) 一致性审计器（防时间/状态/经历自相矛盾）。
 */
import { dateKeyOf } from '../models/router.js';
import { beijingDateParts } from './circadian.js';

function eventFact(ev) {
	const hour = beijingDateParts(ev.created_at).hour;
	if (ev.source === 'life:meal') {
		return { subject: '我', predicate: '今天吃过饭', object: `${hour} 点左右`, sourceId: ev.id };
	}
	return {
		subject: '我',
		predicate: ev.kind === 'sleep' ? (hour < 6 ? '凌晨入睡' : '今天入睡') : '今天做过',
		object: String(ev.title || '').slice(0, 32),
		sourceId: ev.id
	};
}

/** 从当日已落盘生活事件与生理状态提取事实三元组，确保只基于真实见证事实说话。 */
export function collectDayFactTriples(db, { dayKey = dateKeyOf(Date.now()), through = Number.MAX_SAFE_INTEGER } = {}) {
	const triples = [];
	if (!db) return triples;

	try {
		const body = db.prepare('SELECT illness_stage FROM body_state WHERE id = 1').get();
		if (body?.illness_stage && body.illness_stage !== 'none') {
			triples.push({ subject: '我', predicate: '生理状态', object: '轻微不舒服在恢复' });
		}
	} catch { /* ignore */ }

	try {
		// 想到的事不是做过的事。喜好与挂念只在对话时机合适时单独取用。
		const events = db.prepare(`
			SELECT id, kind, title, source, created_at FROM life_events
			WHERE day_key = ? AND witnessed = 1 AND created_at <= ? AND source NOT GLOB 'db:open_loops:*'
			  AND source NOT GLOB 'db:preference_ledger:*'
			ORDER BY created_at DESC LIMIT 20
		`).all(String(dayKey), through);
		for (const ev of events) triples.push(eventFact(ev));
		// 初始饥饿值不证明刚吃过。工具手动进食只写身体账本，按生活日界补证。
		const start = Date.parse(`${dayKey}T00:00:00+08:00`);
		const meal = db.prepare(`SELECT id, created_at FROM body_events
			WHERE kind = 'meal' AND created_at >= ? AND created_at < ? AND created_at <= ?
			ORDER BY created_at DESC LIMIT 1`).get(start, start + 86_400_000, through);
		if (meal && !events.some(ev => ev.source === 'life:meal' && ev.created_at === meal.created_at)) {
			triples.unshift(eventFact({ ...meal, source: 'life:meal' }));
		}
	} catch { /* ignore */ }

	return triples;
}

export function buildPreGenerationConstraint(triples = []) {
	if (!Array.isArray(triples) || triples.length === 0) return '';
	// 同日多次进食只占一个位置，四条新消遣也不能把睡眠与进食挤出提示。
	const essential = new Map();
	for (const t of triples) {
		if (t.predicate !== '今天做过' && !essential.has(t.predicate)) essential.set(t.predicate, t);
	}
	const ordered = [...essential.values(), ...triples.filter(t => t.predicate === '今天做过')];
	const lines = ordered.slice(0, 4).map((t) => `${t.subject}${t.predicate}「${t.object}」`);
	return `[本日角色生活记录，含模拟日常] ${lines.join('；')}（保持时间和状态一致；模拟不等于外部见闻，不主动汇报，不确定就不说）`;
}

const CONFLICT_PAIRS = [
	{ factRe: /凌晨入睡:|刚(?:才|刚在):.*(?:刚睡醒|睡着|在睡觉|去睡了)/, claimRe: /一整晚没睡|通宵没合眼/g, fallback: '迷糊躺了会儿刚缓过神' },
	{ factRe: /入睡:|刚睡醒|睡着|在睡觉|去睡了/, claimRe: /一直清醒/g, fallback: '迷糊躺了会儿刚缓过神' },
	// 角色的饭不能替别人吃：只修正明确的自述，不改写提问、引语和他人状态。
	{ factRe: /^(?:今天吃过饭:|进食状态:刚吃过)/m, claimRe: /(?<=^|^我|[。！？\n，,；;]我)今天一口饭没吃(?=[。！!，,；;\n]|$)/g, fallback: '今天吃过饭了' },
	{ factRe: /轻微不舒服|着凉/, claimRe: /生龙活虎精力爆棚/g, fallback: '这会儿精神还算平稳' }
];

/** 逐处替换并复检；缺少对应事实时不能把未评估报成零。 */
export function auditAndRepairConsistency(replyText, triples = []) {
	let text = String(replyText ?? '');
	const facts = Array.isArray(triples) ? triples : [];
	const factText = facts.map((t) => `${t.predicate}:${t.object}`).join('\n');
	const conflicts = [];
	const applicable = CONFLICT_PAIRS.filter((pair) => pair.factRe.test(factText));
	for (const { claimRe, fallback } of applicable) {
		text = text.replace(claimRe, () => {
			conflicts.push(fallback);
			return fallback;
		});
	}
	let residual = 0;
	let unknown = !text || !facts.length;
	for (const pair of CONFLICT_PAIRS) {
		const count = text.match(pair.claimRe)?.length ?? 0;
		if (applicable.includes(pair)) residual += count;
		else if (count) unknown = true;
	}
	return {
		text,
		contradictions: unknown && !residual ? null : residual,
		detectedBeforeRepair: conflicts.length,
		repaired: conflicts.length > 0,
		conflicts
	};
}

/** 回放不改写事件；只用严格早于该事件的见证事实，不倒用日末身体状态。 */
export function countReplayContradictions(db, dayKey) {
	const events = db.prepare(`
		SELECT id, kind, title, source, created_at FROM life_events
		WHERE day_key = ? AND witnessed = 1 ORDER BY created_at
	`).all(dayKey);
	const facts = [];
	let count = 0;
	let unknown = false;
	let start = 0;
	for (const event of events) {
		while (events[start].created_at < event.created_at) facts.push(eventFact(events[start++]));
		if (!facts.length) continue;
		const result = auditAndRepairConsistency(event.title, facts);
		count += result.detectedBeforeRepair;
		if (result.contradictions === null) unknown = true;
	}
	return !count && (unknown || !facts.length) ? null : count;
}
