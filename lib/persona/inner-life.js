/**
 * inner-life.js —— 自我身份连续性（self_identity）、知识边界声明（§4.29）、
 * 仪式感结晶（rituals）、夜间微心理独白与恪守安全红线的周级有界成长（≤5%）。
 */
import { createHash, randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';
import { staleFollowupCue } from '../memory/open-loops.js';
import { DISCOMFORT_RE } from '../affect/appraisal.js';
import { withoutReportedSpeech } from '../retrieval/segment.js';
import { DURABLE_ATOM_SQL } from '../memory/projection.js';
import { BodyEngine } from './body.js';

const NOCTURNAL_COOL_KV = 'inner_life.last_thought_at';
const WEEKLY_GROWTH_KV = 'inner_life.weekly_growth';

/** 确保主自我实体存在且保留不可变的 born_at 与 continuity_key。 */
export function ensureSelfEntity(db, personaCfg = {}, now = Date.now()) {
	const existing = db.prepare("SELECT * FROM self_identity WHERE self_id = 'self:primary'").get();
	const personaId = String(personaCfg?.presetId || 'whale_girl').slice(0, 48);
	const presenceMode = ['candid', 'playful', 'poetic'].includes(String(personaCfg?.presenceMode || ''))
		? String(personaCfg.presenceMode)
		: 'candid';
	const bounds = {
		knowsWell: Array.isArray(personaCfg?.knowledgeBounds?.knowsWell) ? personaCfg.knowledgeBounds.knowsWell.slice(0, 12) : [],
		knowsLittle: Array.isArray(personaCfg?.knowledgeBounds?.knowsLittle) ? personaCfg.knowledgeBounds.knowsLittle.slice(0, 12) : [],
		neverClaims: Array.isArray(personaCfg?.knowledgeBounds?.neverClaims) ? personaCfg.knowledgeBounds.neverClaims.slice(0, 12) : []
	};

	if (existing) {
		db.prepare(`
			UPDATE self_identity
			SET persona_id = ?, presence_mode = ?, knowledge_bounds_json = ?, updated_at = ?
			WHERE self_id = 'self:primary'
		`).run(personaId, presenceMode, JSON.stringify(bounds), now);
		return db.prepare("SELECT * FROM self_identity WHERE self_id = 'self:primary'").get();
	}

	const continuityKey = createHash('sha256')
		.update(`${personaId}:${now}:${randomUUID()}`)
		.digest('hex')
		.slice(0, 20);
	db.prepare(`
		INSERT INTO self_identity (self_id, persona_id, persona_revision, born_at, continuity_key, knowledge_bounds_json, presence_mode, updated_at)
		VALUES ('self:primary', ?, 1, ?, ?, ?, ?, ?)
	`).run(personaId, now, continuityKey, JSON.stringify(bounds), presenceMode, now);
	return db.prepare("SELECT * FROM self_identity WHERE self_id = 'self:primary'").get();
}

/** §4.29 知识边界声明：防止百科全知感，遇到陌生领域坦白不懂。 */
export function buildKnowledgeBoundaryDirective(bounds = {}) {
	const well = Array.isArray(bounds?.knowsWell) ? bounds.knowsWell.map((s) => String(s).trim()).filter(Boolean).slice(0, 6) : [];
	const little = Array.isArray(bounds?.knowsLittle) ? bounds.knowsLittle.map((s) => String(s).trim()).filter(Boolean).slice(0, 6) : [];
	const never = Array.isArray(bounds?.neverClaims) ? bounds.neverClaims.map((s) => String(s).trim()).filter(Boolean).slice(0, 6) : [];
	const segs = [];
	if (well.length > 0) segs.push(`熟领域=${well.join('、')}`);
	if (little.length > 0) segs.push(`不太懂=${little.join('、')}（问到就老实说没怎么研究过，绝不硬编科普）`);
	if (never.length > 0) segs.push(`不装懂=${never.join('、')}`);
	if (segs.length === 0) {
		return '[我的认知边界] 没了解过的冷门专业细节直接坦白“这块我真不太懂”，别强行百科全知式解答。';
	}
	return `[我的认知边界] ${segs.join(' | ')}`;
}

/** §20.11 临在风格微指引（严禁内疚绑架、严禁伪造共同经历、严禁隐瞒用户事实）。 */
export function buildPresenceDirective(presenceMode = 'candid') {
	const m = String(presenceMode || 'candid').trim();
	if (m === 'playful') {
		return '[陪伴质感] 轻松带点机灵劲儿地待在对方身边；不冷嘲、不道德绑架，也不编造不存在的现实事件。';
	}
	if (m === 'poetic') {
		return '[陪伴质感] 允许偶尔有一点细腻留白的感受表达，但说人话、不堆辞藻、不臆造共同经历。';
	}
	return '[陪伴质感] 坦诚平实地在场陪着聊；知道就说知道，忘了就承认记不清，不端着也不演苦情。';
}

function classifySlotPattern(hour) {
	if (hour >= 0 && hour < 4) return '深夜夜聊';
	if (hour >= 6 && hour < 10) return '早安碰头';
	if (hour >= 21) return '睡前闲聊';
	return '';
}

/** §18.4 从对话历史识别跨多日的固定时段习惯并沉淀为 rituals。 */
export function detectAndCrystallizeRituals(db, { ownerId = 'user:master', now = Date.now() } = {}) {
	const oid = String(ownerId || 'user:master').trim();
	const since = now - 30 * 86_400_000;
	const rows = db.prepare(`
		SELECT created_at
		FROM event_ledger
		WHERE owner_id = ? AND role = 'user' AND created_at >= ?
		ORDER BY created_at DESC
		LIMIT 300
	`).all(oid, since);

	const buckets = new Map();
	for (const r of rows) {
		const ts = Number(r.created_at) || 0;
		if (!ts) continue;
		const d = new Date(ts);
		const dayKey = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
		const hour = d.getHours();
		const pat = classifySlotPattern(hour);
		if (!pat) continue;
		const key = `${pat}:${hour}`;
		let b = buckets.get(key);
		if (!b) {
			b = { pattern: pat, hour, days: new Set(), lastSeenAt: ts, dowCount: new Map() };
			buckets.set(key, b);
		}
		b.days.add(dayKey);
		if (ts > b.lastSeenAt) b.lastSeenAt = ts;
		const dow = d.getDay();
		b.dowCount.set(dow, (b.dowCount.get(dow) || 0) + 1);
	}

	const updated = [];
	for (const b of buckets.values()) {
		if (b.days.size < 3) continue;
		let bestDow = -1;
		let bestDowCnt = 0;
		for (const [dow, cnt] of b.dowCount.entries()) {
			if (cnt >= 3 && cnt > bestDowCnt) {
				bestDow = dow;
				bestDowCnt = cnt;
			}
		}
		const id = `rit_${oid}_${b.pattern}_${b.hour}`;
		db.prepare(`
			INSERT INTO rituals (id, owner_id, pattern, day_of_week, hour_hint, count, last_seen_at, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				day_of_week = excluded.day_of_week,
				count = MAX(rituals.count, excluded.count),
				last_seen_at = MAX(rituals.last_seen_at, excluded.last_seen_at)
		`).run(id, oid, b.pattern, bestDow, b.hour, b.days.size, b.lastSeenAt, now);
		updated.push({ id, pattern: b.pattern, dayOfWeek: bestDow, hourHint: b.hour, count: b.days.size });
	}
	return updated;
}

/** 命中当前时段的既定小习惯（≥3次沉淀且近30天仍活跃），返回轻提示而非打卡式提醒。 */
export function matchActiveRitual(db, { ownerId = 'user:master', now = Date.now(), maxAgeMs = 30 * 86_400_000 } = {}) {
	const d = new Date(now);
	const h = d.getHours();
	const row = db.prepare(`
		SELECT * FROM rituals
		WHERE owner_id = ? AND count >= 3 AND ABS(hour_hint - ?) <= 1 AND last_seen_at >= ?
		ORDER BY count DESC, last_seen_at DESC
		LIMIT 1
	`).get(String(ownerId || 'user:master'), h, now - maxAgeMs);
	if (!row) return '';
	return `[熟悉的时间默契] 又到你们常一起${row.pattern}的这个点了（已自然碰面 ${row.count} 天），像熟人一样顺手接话就好，不必刻意点破打卡。`;
}

/** 记录或读取极克制的自我小念头（带溯源锁定，绝不用于苦情索取、危机时刻或虚构现实事件）。 */
export function recordNocturnalThought(db, {
	kind = 'cringe',
	content = '',
	ownerId = 'user:master',
	scope = 'private',
	sourceAtomIds = [],
	now = Date.now()
} = {}) {
	const clean = String(content ?? '').trim().slice(0, 120);
	if (!clean) return null;
	const id = `tht_${randomUUID()}`;
	const cleanOwner = String(ownerId || 'user:master').trim() || 'user:master';
	const cleanScope = scope === 'group' ? 'group' : 'private';
	const srcIds = [...new Set((Array.isArray(sourceAtomIds) ? sourceAtomIds : []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 8);
	try {
		db.prepare(`
			INSERT INTO private_thoughts (id, kind, content, used_count, created_at, owner_id, scope, source_atom_ids_json, status)
			VALUES (?, ?, ?, 0, ?, ?, ?, ?, 'active')
		`).run(id, String(kind || 'cringe').slice(0, 24), clean, now, cleanOwner, cleanScope, JSON.stringify(srcIds));
	} catch {
		db.prepare(`
			INSERT INTO private_thoughts (id, kind, content, used_count, created_at)
			VALUES (?, ?, ?, 0, ?)
		`).run(id, String(kind || 'cringe').slice(0, 24), clean, now);
	}
	return { id, kind, content: clean, ownerId: cleanOwner, scope: cleanScope, sourceAtomIds: srcIds };
}

/** 源记忆删除或失效时，级联吊销依赖它的全部衍生私密念头。 */
export function revokePrivateThoughtsByAtomIds(db, atomIds = [], now = Date.now()) {
	if (!db) return 0;
	const targetSet = new Set((Array.isArray(atomIds) ? atomIds : [atomIds]).map((x) => String(x || '').trim()).filter(Boolean));
	if (targetSet.size === 0) return 0;
	try {
		const rows = db.prepare("SELECT id, source_atom_ids_json FROM private_thoughts WHERE status = 'active' AND source_atom_ids_json <> '[]'").all();
		const mark = db.prepare("UPDATE private_thoughts SET status = 'revoked' WHERE id = ?");
		let revoked = 0;
		for (const r of rows) {
			let list = [];
			try { list = JSON.parse(r.source_atom_ids_json || '[]'); } catch { list = []; }
			if (Array.isArray(list) && list.some((id) => targetSet.has(String(id)))) {
				revoked += mark.run(r.id).changes;
			}
		}
		void now;
		return revoked;
	} catch {
		return 0;
	}
}

export function pickGentlePrivateThought(db, { ownerId = 'user:master', affectState = {}, scene = 'casual_chat', now = Date.now(), cooldownMs = 3 * 86_400_000, onAccept = fn => fn() } = {}) {
	if (affectState.crisis || Number(affectState.distress || 0) >= 0.35 || scene !== 'casual_chat') {
		return '';
	}
	const lastUsedAt = Number(getKv(db, NOCTURNAL_COOL_KV, 0)) || 0;
	if (lastUsedAt && now - lastUsedAt < cooldownMs) return '';
	const cleanOwner = String(ownerId || 'user:master').trim() || 'user:master';
	let candidates = [];
	try {
		candidates = db.prepare(`
			SELECT * FROM private_thoughts
			WHERE status = 'active' AND owner_id = ? AND scope = 'private'
			ORDER BY used_count ASC, created_at DESC LIMIT 12
		`).all(cleanOwner);
	} catch {
		candidates = db.prepare('SELECT * FROM private_thoughts ORDER BY used_count ASC, created_at DESC LIMIT 8').all();
	}

	const checkAtom = db.prepare(`
		SELECT 1 FROM memory_atoms m
		WHERE id = ? AND owner_id = ? AND scope = 'private' AND group_id = '' AND status = 'active'
			AND valid_from <= ? AND ${DURABLE_ATOM_SQL}
	`);
	const row = candidates.find((r) => {
		let srcIds = [];
		try { srcIds = JSON.parse(r.source_atom_ids_json || '[]'); } catch { srcIds = []; }
		if (Array.isArray(srcIds) && srcIds.length > 0) {
			const intact = srcIds.every((id) => Boolean(checkAtom.get(String(id), cleanOwner, now)));
			if (!intact) {
				try { db.prepare("UPDATE private_thoughts SET status = 'revoked' WHERE id = ?").run(r.id); } catch { /* ignore */ }
				return false;
			}
		}
		return !staleFollowupCue(db, r.content, r.created_at, { ownerId: cleanOwner, now });
	});
	if (!row) return '';
	onAccept(() => {
		const changed = db.prepare("UPDATE private_thoughts SET used_count = used_count + 1 WHERE id = ? AND status = 'active' AND used_count = ?").run(row.id, row.used_count);
		if (changed.changes) setKv(db, NOCTURNAL_COOL_KV, now, now);
	});
	return `[刚刚一闪而过的小念头] ${row.content}（仅作顺嘴自嘲小背景，绝不编造和对方有关的假经历）`;
}

/** §4.30 周级有界成长：至少隔 7 天且有 ≥10 条真实交互证据才允许对风格参数做 ±5% 封顶微调。 */
export function applyWeeklyGrowth(db, { ownerId = 'user:master', now = Date.now(), minIntervalMs = 7 * 86_400_000 } = {}) {
	const state = getKv(db, WEEKLY_GROWTH_KV, {
		lastRunAt: 0,
		warmthOffset: 0,
		playfulnessOffset: 0,
		history: []
	});
	if (state.lastRunAt && now - Number(state.lastRunAt) < minIntervalMs) {
		return { skipped: true, reason: 'cooldown_7d', state };
	}
	const since = now - minIntervalMs;
	const turns = Number(db.prepare(`
		SELECT COUNT(*) AS n FROM turn_traces
		WHERE owner_id = ? AND created_at >= ?
			AND channel <> 'sparring' AND path_mode <> 'sparring' AND scene <> 'sparring'
	`).get(String(ownerId), since)?.n ?? 0);
	if (turns < 10) {
		return { skipped: true, reason: 'insufficient_evidence', turns, state };
	}
	const avgMood = Number(db.prepare(`
		SELECT AVG(mood_pct) AS m FROM turn_traces
		WHERE owner_id = ? AND created_at >= ?
			AND channel <> 'sparring' AND path_mode <> 'sparring' AND scene <> 'sparring'
	`).get(String(ownerId), since)?.m ?? 60);
	const avgSlop = Number(db.prepare(`
		SELECT AVG(slop_score) AS s FROM turn_traces
		WHERE owner_id = ? AND created_at >= ?
			AND channel <> 'sparring' AND path_mode <> 'sparring' AND scene <> 'sparring'
	`).get(String(ownerId), since)?.s ?? 0);

	// 严格 ±0.05/周封顶，总体范围 [-0.15, 0.15]
	const clampDelta = (d) => Math.max(-0.05, Math.min(0.05, Number(d.toFixed(4))));
	const clampTotal = (v) => Math.max(-0.15, Math.min(0.15, Number(v.toFixed(4))));
	const dWarmth = clampDelta(avgMood >= 62 ? 0.02 : (avgMood <= 42 ? -0.02 : 0));
	const dPlay = clampDelta(avgSlop <= 0.1 ? 0.02 : -0.03);

	const nextState = {
		lastRunAt: now,
		warmthOffset: clampTotal((Number(state.warmthOffset) || 0) + dWarmth),
		playfulnessOffset: clampTotal((Number(state.playfulnessOffset) || 0) + dPlay),
		history: [
			{ at: now, turns, avgMood: Number(avgMood.toFixed(1)), avgSlop: Number(avgSlop.toFixed(3)), dWarmth, dPlay },
			...(Array.isArray(state.history) ? state.history.slice(0, 11) : [])
		]
	};
	setKv(db, WEEKLY_GROWTH_KV, nextState, now);
	return { skipped: false, applied: true, turns, dWarmth, dPlay, state: nextState };
}

const ANNIVERSARY_NEGATIVE_RE = /(分手|去世|崩溃|吵架|住院|生病|难过|哭|失业|拉黑)/;
const STRESS_CUE_RE = /(好累|累死|熬夜|deadline|\bddl\b|加班|崩溃|睡不着|好烦|压力|撑不住|头疼|发烧|焦虑|喘不过气)/i;

/** 真正送达周年回响后再消耗当日额度，避免准备阶段或闲聊空回提前烧掉。 */
export function commitAnniversaryQuota(db, now = Date.now()) {
	const dayKey = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
	setKv(db, 'inner_life.last_anniversary_date', dayKey, now);
}

/** §18.9 周年/纪念回响胶囊：命中 30/90/180/365 天前 ±1 天的正向有效记忆，避让已停问话题，每日最多轻触发 1 次。 */
export function findAnniversaryCapsule(db, { ownerId = 'user:master', now = Date.now(), commit = true } = {}) {
	const dayKey = new Date(now + 8 * 3600_000).toISOString().slice(0, 10);
	const lastDate = String(getKv(db, 'inner_life.last_anniversary_date', '') || '');
	if (lastDate === dayKey) return '';

	const milestones = [
		{ days: 365, label: '一年' },
		{ days: 180, label: '半年' },
		{ days: 90, label: '三个月' },
		{ days: 30, label: '一个月' }
	];
	const dayMs = 86_400_000;
	const oid = String(ownerId);
	for (const m of milestones) {
		const center = now - m.days * dayMs;
		const rows = db.prepare(`
			SELECT id, content, created_at FROM memory_atoms m
			WHERE status = 'active' AND scope = 'private' AND owner_id = ?
			  AND kind IN ('event', 'fact', 'preference', 'promise')
			  AND group_id = '' AND valid_from <= ? AND ${DURABLE_ATOM_SQL}
			  AND created_at BETWEEN ? AND ?
			ORDER BY importance DESC, created_at DESC
			LIMIT 6
		`).all(oid, now, center - dayMs, center + dayMs);
		const safe = rows.find((r) => r?.content && !ANNIVERSARY_NEGATIVE_RE.test(r.content) &&
			!staleFollowupCue(db, r.content, r.created_at, { ownerId: oid, scope: 'private', groupId: '', now }));
		if (safe) {
			if (commit !== false) setKv(db, 'inner_life.last_anniversary_date', dayKey, now);
			return `[旧日回响] 大约${m.label}前你们聊过「${String(safe.content).replace(/\s+/g, ' ').trim().slice(0, 52)}」，如果当前正好顺嘴搭得上可以轻轻提半句，别生硬播报日历。`;
		}
	}
	return '';
}

/** §18.10 持续压力缓冲协议：检测近 48h 高压密度，主动切换低负担陪伴。 */
export function detectSustainedStress(db, { ownerId = 'user:master', affectState = {}, now = Date.now() } = {}) {
	const since = now - 48 * 3600_000;
	let hits = 0;
	try {
		const rows = db.prepare(`
			SELECT content FROM event_ledger
			WHERE owner_id = ? AND role = 'user' AND created_at >= ?
			ORDER BY created_at DESC
			LIMIT 24
		`).all(String(ownerId || 'user:master'), since);
		for (const r of rows) {
			const own = withoutReportedSpeech(r.content);
			if (STRESS_CUE_RE.test(own) || DISCOMFORT_RE.test(own)) hits += 1;
		}
	} catch { /* ignore */ }
	const sustained = hits >= 3;
	const active = Boolean(affectState.distress) || sustained;
	const score = Number(Math.min(1, hits / 5 + (affectState.distress ? 0.4 : 0)).toFixed(2));
	const directive = active
		? `[压力缓冲陪伴] ${sustained ? '对方近期持续承压' : '先接住对方此刻的感受'}，别连着追问，也先别玩梗。`
		: '';
	return { active, hits, score, directive };
}

/** §20.1 轻度身体感周期线索（传入 db 时走持久 BodyEngine + <=8% 密度红线；无 db 时保留兼容确定性判定）。 */
export function computeBodyState({ db = null, now = Date.now(), affectState = {}, stressActive = false, seed = 0, sleepPressure = null, isAsleep = false } = {}) {
	if (db) {
		const engine = new BodyEngine(db, { now: () => now });
		// 对话只读体征。每次聊天都推进一次会把真实睡眠时间按清醒时间结算。
		const bState = sleepPressure == null && !isAsleep
			? engine.getState({ now })
			: engine.step({ now, sleepPressure, isAsleep, hour: new Date(now).getHours() });
		const cue = engine.buildCue({
			state: bState,
			crisis: Boolean(affectState.crisis),
			distress: Boolean(affectState.distress),
			stressActive,
			hour: new Date(now).getHours(),
			now
		});
		return {
			state: cue.state,
			hint: cue.hint,
			mentioned: cue.mentioned,
			bodyState: bState,
			modifiers: engine.computeModifiers(bState)
		};
	}
	if (affectState.crisis || affectState.distress || stressActive) {
		return { state: 'steady', hint: '', modifiers: { delayScale: 1, lenScale: 1, typoRate: 0.8, emojiP: 1, patienceTurns: 0 } };
	}
	const hour = new Date(now).getHours();
	const s = Math.abs(Math.floor(Number(seed) || 0));
	if (s % 20 !== 0) {
		return { state: 'steady', hint: '', modifiers: { delayScale: 1, lenScale: 1, typoRate: 0.8, emojiP: 1, patienceTurns: 0 } };
	}
	if (hour === 12 || hour === 18 || hour === 19) {
		return { state: 'hungry', hint: '[轻度生活状态] 有点饿了刚打算找点吃的，聊起来可以顺嘴带一句，不必刻意演出来。', modifiers: { delayScale: 1.05, lenScale: 0.95, typoRate: 0.8, emojiP: 0.95, patienceTurns: 0 } };
	}
	if (hour >= 0 && hour < 5) {
		return { state: 'sleepy', hint: '[轻度生活状态] 有点犯困眼皮打架，语气慢一点懒一点就好。', modifiers: { delayScale: 1.15, lenScale: 0.85, typoRate: 1.1, emojiP: 0.85, patienceTurns: -1 } };
	}
	return { state: 'steady', hint: '', modifiers: { delayScale: 1, lenScale: 1, typoRate: 0.8, emojiP: 1, patienceTurns: 0 } };
}
