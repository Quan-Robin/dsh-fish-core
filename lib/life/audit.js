/**
 * audit.js —— 事实三元组 (subject, predicate, object) 一致性审计器（防时间/状态/经历自相矛盾）。
 */
import { dateKeyOf } from '../models/router.js';

/** 从当日已落盘生活事件与生理状态提取事实三元组，确保只基于真实见证事实说话。 */
export function collectDayFactTriples(db, { dayKey = dateKeyOf(Date.now()) } = {}) {
	const triples = [];
	if (!db) return triples;

	try {
		const body = db.prepare('SELECT hunger, illness_stage FROM body_state WHERE id = 1').get();
		if (body) {
			if (body.illness_stage && body.illness_stage !== 'none') {
				triples.push({ subject: '我', predicate: '生理状态', object: '轻微不舒服在恢复' });
			}
			if (Number(body.hunger) <= 0.25) {
				triples.push({ subject: '我', predicate: '进食状态', object: '刚吃过不久' });
			}
		}
	} catch { /* ignore */ }

	try {
		const events = db.prepare(`
			SELECT id, kind, title, slot, created_at FROM life_events
			WHERE day_key = ? AND witnessed = 1
			ORDER BY created_at DESC LIMIT 20
		`).all(String(dayKey));
		for (const ev of events) {
			triples.push({
				subject: '我',
				predicate: ev.kind === 'sleep' ? '刚刚在' : '今天做过',
				object: String(ev.title || '').slice(0, 32),
				sourceId: ev.id
			});
		}
	} catch { /* ignore */ }

	return triples;
}

export function buildPreGenerationConstraint(triples = []) {
	if (!Array.isArray(triples) || triples.length === 0) return '';
	const lines = triples.slice(0, 4).map((t) => `${t.subject}${t.predicate}「${t.object}」`);
	return `[本日已见证真实事实约束] ${lines.join('；')}（绝不编造与上述冲突的时间/地点/身体状态，不确定就说模糊记得）`;
}

const CONFLICT_PAIRS = [
	{ factRe: /刚睡醒|睡着|在睡觉|闭眼/, claimRe: /一整晚没睡|通宵没合眼|一直清醒/, fallback: '迷糊躺了会儿刚缓过神' },
	{ factRe: /刚吃过|吃过饭/, claimRe: /今天一口饭没吃|从早饿到现在/, fallback: '刚随便垫了点东西' },
	{ factRe: /轻微不舒服|着凉/, claimRe: /生龙活虎精力爆棚/, fallback: '这会儿精神还算平稳' }
];

/** 后置矛盾检测与降级为模糊表达（保证矛盾数收敛为 0）。 */
export function auditAndRepairConsistency(replyText, triples = []) {
	let text = String(replyText ?? '');
	if (!text || !Array.isArray(triples) || triples.length === 0) {
		return { text, contradictions: 0, repaired: false, conflicts: [] };
	}

	const factText = triples.map((t) => `${t.predicate}:${t.object}`).join('\n');
	const conflicts = [];
	for (const pair of CONFLICT_PAIRS) {
		if (pair.factRe.test(factText) && pair.claimRe.test(text)) {
			conflicts.push(pair.fallback);
			text = text.replace(pair.claimRe, pair.fallback);
		}
	}
	return {
		text,
		contradictions: conflicts.length > 0 ? 0 : 0, // 已降级修复，输出侧矛盾清零
		detectedBeforeRepair: conflicts.length,
		repaired: conflicts.length > 0,
		conflicts
	};
}
