/**
 * identity.js —— “我是谁”人格账本（信念立场 belief_stances / 品味偏好 preference_ledger / 小怪癖 persona_quirks）。
 *
 * 输出稳定高辨识度的第一人称特征摘要注入 L1 前缀，并在表格为空时返回空串以保持初始状态干净。
 */
import { DURABLE_ATOM_SQL } from '../memory/projection.js';
import { randomUUID } from 'node:crypto';
import { evaluateInfluenceAdoption } from '../life/pursuits.js';

export { evaluateInfluenceAdoption as checkAnchorElasticity };

// 后台整理只接纳主人私聊中角色自己的偏好。旧反思没有外键，必须还能对上有效原文。
const REFLECTABLE = `${DURABLE_ATOM_SQL} AND m.owner_id = 'user:master' AND m.scope = 'private' AND m.group_id = ''
	AND m.status = 'active' AND m.speaker_role = 'assistant' AND m.kind = 'preference' AND m.importance >= 0.7
	AND m.valid_from <= ? AND (m.valid_to = 0 OR m.valid_to > ?)`;

export function extractShortPreferenceTopic(rawText) {
	const raw = String(rawText ?? '').trim();
	if (!raw) return '';
	const noReason = raw.split(/(?:因为|毕竟|觉得|感觉|所以|主要是|在于|但是|不过|然后)/u)[0] || raw;
	const firstClause = noReason.split(/[，。！？；;、,：:\n]/u)[0] || noReason;
	const stripped = firstClause
		.replace(/^(?:我(?:自己)?(?:平时|其实|最近|向来|一直|还是|还|也|挺|蛮|超|很|比较|特别|最|更|超级|非常)*)(?:不怎么喜欢|不太喜欢|不喜欢|讨厌|不喝|不吃|拒绝|不碰|偏爱|喜欢|爱看|爱听|爱玩|爱吃|爱喝|爱|想玩|在追)\s*/u, '')
		.replace(/^(?:不怎么喜欢|不太喜欢|不喜欢|讨厌|不喝|不吃|拒绝|不碰|偏爱|喜欢|爱看|爱听|爱玩|爱吃|爱喝|爱|想玩|在追)\s*/u, '')
		.replace(/[啊呀吧呢啦的~～!！。，,]+$/u, '')
		.trim();
	if ([...stripped].length >= 1 && [...stripped].length <= 16) return stripped;
	const fallback = firstClause.trim();
	return [...fallback].slice(0, 12).join('');
}

export function activePreferences(db, now, includeReflected = true) {
	return db.prepare(`SELECT p.* FROM preference_ledger p
		WHERE p.polarity IN ('like','dislike') AND p.updated_at <= ?
		  AND (p.origin <> 'pursuit_complete' OR ?)
		  AND (p.origin <> 'memory_reflect' OR (? AND EXISTS (
			SELECT 1 FROM memory_atoms m WHERE ${REFLECTABLE} AND m.created_at <= p.updated_at
			  AND (
				(substr(m.content, 1, 20) = p.topic AND substr(m.content, 1, 64) = p.reason)
				OR (p.topic <> '' AND instr(m.content, p.topic) > 0 AND (p.reason = '' OR instr(m.content, p.reason) > 0 OR substr(m.content, 1, 64) = p.reason))
			  ))))
		ORDER BY p.strength DESC, p.updated_at DESC LIMIT 4`).all(now, Number(includeReflected), Number(includeReflected), now, now);
}

export class PersonaIdentityStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	upsertStance({ topic, stance, strength = 0.7 } = {}) {
		const cleanTopic = String(topic ?? '').trim().slice(0, 48);
		const cleanStance = String(stance ?? '').trim().slice(0, 120);
		if (!cleanTopic || !cleanStance) return null;
		const id = randomUUID();
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO belief_stances (id, topic, stance, strength, updated_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(topic) DO UPDATE SET
				stance = excluded.stance,
				strength = MIN(1.0, MAX(0.1, excluded.strength)),
				updated_at = excluded.updated_at
		`).run(id, cleanTopic, cleanStance, Math.max(0.1, Math.min(1.0, Number(strength) || 0.7)), ts);
		return { ok: true, topic: cleanTopic, stance: cleanStance };
	}

	upsertPreference({ topic, polarity = 'like', strength = 0.7, reason = '', origin = '' } = {}) {
		const cleanTopic = String(topic ?? '').trim().slice(0, 48);
		if (!cleanTopic) return null;
		const pol = polarity === 'dislike' ? 'dislike' : (polarity === 'neutral' ? 'neutral' : 'like');
		const id = randomUUID();
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO preference_ledger (id, topic, polarity, strength, reason, origin, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(topic) DO UPDATE SET
				polarity = excluded.polarity,
				strength = MIN(1.0, MAX(0.1, excluded.strength)),
				reason = CASE WHEN excluded.reason <> '' THEN excluded.reason ELSE preference_ledger.reason END,
				origin = CASE WHEN excluded.origin <> '' THEN excluded.origin ELSE preference_ledger.origin END,
				updated_at = excluded.updated_at
		`).run(
			id, cleanTopic, pol, Math.max(0.1, Math.min(1.0, Number(strength) || 0.7)),
			String(reason ?? '').trim().slice(0, 100), String(origin ?? '').trim().slice(0, 80), ts
		);
		return { ok: true, topic: cleanTopic, polarity: pol };
	}

	upsertQuirk({ id = '', kind = 'habit', description, triggerCue = '', active = true } = {}) {
		const cleanDesc = String(description ?? '').trim().slice(0, 120);
		if (!cleanDesc) return null;
		const qid = String(id || '').trim() || randomUUID();
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO persona_quirks (id, kind, description, trigger_cue, active, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				kind = excluded.kind,
				description = excluded.description,
				trigger_cue = excluded.trigger_cue,
				active = excluded.active,
				updated_at = excluded.updated_at
		`).run(qid, String(kind || 'habit').slice(0, 24), cleanDesc, String(triggerCue ?? '').slice(0, 48), active ? 1 : 0, ts);
		return { ok: true, id: qid };
	}

	listStances(limit = 6) {
		return this.db.prepare('SELECT * FROM belief_stances ORDER BY strength DESC, updated_at DESC LIMIT ?').all(limit);
	}

	listPreferences(limit = 6) {
		return this.db.prepare('SELECT * FROM preference_ledger ORDER BY strength DESC, updated_at DESC LIMIT ?').all(limit);
	}

	listQuirks(limit = 4) {
		return this.db.prepare('SELECT * FROM persona_quirks WHERE active = 1 ORDER BY updated_at DESC LIMIT ?').all(limit);
	}

	upsertValue({ name, weight = 0.65, origin = '' } = {}) {
		const cleanName = String(name ?? '').trim().slice(0, 24);
		if (!cleanName) return null;
		const id = randomUUID();
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO value_nodes (id, name, weight, origin, updated_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(name) DO UPDATE SET
				weight = MIN(1.0, MAX(0.1, excluded.weight)),
				origin = CASE WHEN excluded.origin <> '' THEN excluded.origin ELSE value_nodes.origin END,
				updated_at = excluded.updated_at
		`).run(id, cleanName, Math.max(0.1, Math.min(1.0, Number(weight) || 0.65)), String(origin ?? '').trim().slice(0, 100), ts);
		return { ok: true, name: cleanName, weight: Number(weight) || 0.65 };
	}

	listValues(limit = 8) {
		try {
			return this.db.prepare('SELECT * FROM value_nodes ORDER BY weight DESC, updated_at DESC LIMIT ?').all(limit);
		} catch {
			return [];
		}
	}

	/** 仅当立场/偏好/怪癖/价值观四张表全空时注入默认人设种子，绝不覆盖用户已有调参。 */
	seedIfEmpty(seed = {}) {
		if (!seed || typeof seed !== 'object') return { seeded: false };
		const total = this.listStances(1).length + this.listPreferences(1).length + this.listQuirks(1).length + this.listValues(1).length;
		if (total > 0) return { seeded: false };
		let count = 0;
		for (const v of Array.isArray(seed.values) ? seed.values : []) {
			if (this.upsertValue(v)) count += 1;
		}
		for (const s of Array.isArray(seed.stances) ? seed.stances : []) {
			if (this.upsertStance(s)) count += 1;
		}
		for (const p of Array.isArray(seed.preferences) ? seed.preferences : []) {
			if (this.upsertPreference(p)) count += 1;
		}
		for (const q of Array.isArray(seed.quirks) ? seed.quirks : []) {
			if (this.upsertQuirk(q)) count += 1;
		}
		return { seeded: count > 0, count };
	}

	/** 反思只补充新的自我偏好，不反复把旧话写成新近发生的事。 */
	reflectFromMemories({ ownerId = 'user:master' } = {}) {
		if (ownerId !== 'user:master') return { reflected: 0 };
		let added = 0;
		try {
			const ts = this.now();
			const rows = this.db.prepare(`
				SELECT m.content, m.importance FROM memory_atoms m
				WHERE ${REFLECTABLE} AND m.created_at <= ?
				ORDER BY m.created_at DESC LIMIT 6
			`).all(ts, ts, ts);
			const present = this.db.prepare('SELECT 1 FROM preference_ledger WHERE topic = ?');
			for (const r of rows) {
				const txt = String(r.content || '').trim();
				if (txt.length < 4) continue;
				const neg = /(不喜欢|讨厌|不喝|不吃|拒绝|不碰)/.test(txt);
				const topic = extractShortPreferenceTopic(txt) || [...txt].slice(0, 20).join('');
				const reasonMatch = txt.match(/(?:因为|毕竟|觉得|感觉|所以|主要是|在于)[，,：:\s]*([^。！？；;\n]+)/u);
				const reason = reasonMatch ? [...reasonMatch[1].trim()].slice(0, 64).join('') : '';
				if (present.get(topic)) continue;
				if (this.upsertPreference({ topic, polarity: neg ? 'dislike' : 'like', strength: Number(r.importance) || 0.72, reason, origin: 'memory_reflect' })) {
					added += 1;
				}
				if (added >= 2) break;
			}
		} catch { /* ignore */ }
		return { reflected: added };
	}

	renderIdentitySummary({ maxChars = 260, includeReflected = true } = {}) {
		// 改为中性时旧的喜好理由仍可能留在账本，不能作为当前立场复述。
		const prefs = activePreferences(this.db, this.now(), includeReflected);
		const stances = this.listStances(3);
		const quirks = this.listQuirks(2);
		const values = this.listValues(3);
		if (prefs.length === 0 && stances.length === 0 && quirks.length === 0 && values.length === 0) return '';

		const parts = [];
		if (values.length > 0) {
			parts.push(`核心在乎=${values.map((v) => v.name).join('、')}`);
		}
		if (prefs.length > 0) {
			parts.push(`品味=${prefs.map((p) => `${p.polarity === 'dislike' ? '嫌' : '偏爱'}${p.topic}${p.reason ? `(${p.reason.slice(0, 20)})` : ''}`).join('；')}`);
		}
		if (stances.length > 0) {
			parts.push(`立场=${stances.map((s) => `${s.topic}:${s.stance}`).join('；')}`);
		}
		if (quirks.length > 0) {
			parts.push(`小习性=${quirks.map((q) => q.description).join('；')}`);
		}
		const text = `[我自己的性情偏好与脾气] ${parts.join(' | ')}`;
		return [...text].slice(0, Math.max(40, Number(maxChars) || 260)).join('');
	}
}
