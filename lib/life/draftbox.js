/**
 * draftbox.js —— 分享草稿箱、可解释 repeatRate% 查重过滤、新刺激重激活与 23:30-07:30 分享闸门。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';
import { bigramDice, normalizeText } from '../memory/store.js';
import { dateKeyOf } from '../models/router.js';

export const SHARE_FEEDBACK_KV = 'life.share_gate';

export function computeExplainableRepeatRate(db, candidateText, { ownerId = 'user:master', now = Date.now() } = {}) {
	const norm = normalizeText(candidateText);
	if (!db || !norm) return { repeatRate: 0, matchedSource: '' };
	const weekAgo = now - 7 * 86_400_000;
	let maxSim = 0;
	let matchedSource = '';

	const checkRows = (rows, field, label) => {
		for (const r of rows) {
			const other = normalizeText(r?.[field]);
			if (!other) continue;
			const sim = norm === other ? 1.0 : bigramDice(norm, other);
			if (sim > maxSim) {
				maxSim = sim;
				matchedSource = `${label}:${String(r[field]).slice(0, 24)}`;
			}
		}
	};

	try {
		const ledger = db.prepare(`
			SELECT content FROM event_ledger
			WHERE owner_id = ? AND role = 'assistant' AND channel_id NOT LIKE 'group:%'
			  AND created_at BETWEEN ? AND ?
			ORDER BY created_at DESC LIMIT 80
		`).all(ownerId, weekAgo, now);
		checkRows(ledger, 'content', 'event_ledger');
	} catch { /* ignore */ }

	try {
		const drafts = db.prepare(`
			SELECT draft_text FROM life_draftbox
			WHERE owner_id = ? AND status IN ('sent', 'ready') AND updated_at BETWEEN ? AND ?
			ORDER BY updated_at DESC LIMIT 40
		`).all(ownerId, weekAgo, now);
		checkRows(drafts, 'draft_text', 'life_draftbox');
	} catch { /* ignore */ }

	return {
		repeatRate: Number(Math.max(0, Math.min(1, maxSim)).toFixed(4)),
		matchedSource
	};
}

/** 评估分享草稿：>0.85 暂存草稿箱，0.70–0.85 标记需换说法改写，<0.70 放行就绪。 */
export function enqueueShareDraft(db, {
	dayKey = dateKeyOf(Date.now()),
	sourceEventId = '',
	topic = '',
	draftText = '',
	ownerId = 'user:master',
	now = Date.now()
} = {}) {
	if (!db) return null;
	const clean = String(draftText ?? '').trim().slice(0, 240);
	if (!clean) return null;
	const { repeatRate, matchedSource } = computeExplainableRepeatRate(db, clean, { ownerId, now });
	const status = repeatRate > 0.85 ? 'held' : (repeatRate >= 0.70 ? 'rephrase' : 'ready');
	const id = `drf_${randomUUID()}`;
	db.prepare(`
		INSERT INTO life_draftbox (id, day_key, source_event_id, topic, draft_text, repeat_rate, status, revived_count, owner_id, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
	`).run(id, String(dayKey), String(sourceEventId || ''), String(topic || clean).slice(0, 48), clean, repeatRate, status, String(ownerId || 'user:master'), now, now);
	return { id, status, repeatRate, matchedSource, topic: String(topic || clean).slice(0, 48) };
}

export const DRAFT_LIFETIME = 7 * 86_400_000;

// 房间和自动分享用同一有效集。发出还要额外满足调度器选中的那条挂念。
export function readyDraft(db, { ownerId = 'user:master', now = Date.now(), dueLoopId = undefined } = {}) {
	return db.prepare(`
		SELECT d.*, e.source AS event_source FROM life_draftbox d
		LEFT JOIN life_events e ON e.id = d.source_event_id
		LEFT JOIN open_loops l ON l.id = substr(e.source, length('db:open_loops:') + 1) AND e.source = 'db:open_loops:' || l.id
		WHERE d.owner_id = ? AND d.status = 'ready' AND d.created_at BETWEEN ? AND ?
		  AND ((d.topic NOT GLOB 'loop:*' AND COALESCE(e.source, '') NOT GLOB 'db:open_loops:*')
		    OR (l.owner_id = d.owner_id AND l.scope = 'private' AND l.group_id = '' AND l.status = 'open'
		      AND l.due_at <= ? AND (? OR l.id = ?)))
		ORDER BY d.created_at DESC LIMIT 1
	`).get(ownerId, now - DRAFT_LIFETIME, now, now, Number(dueLoopId === undefined), dueLoopId || '') || null;
}

/** 新素材到来时唤醒此前被暂存的相关草稿。 */
export function reviveHeldDrafts(db, newStimulus = '', now = Date.now(), ownerId = 'user:master') {
	if (!db || !newStimulus) return 0;
	const held = db.prepare("SELECT * FROM life_draftbox WHERE status = 'held' AND owner_id = ? AND created_at BETWEEN ? AND ? ORDER BY updated_at DESC LIMIT 20")
		.all(ownerId, now - DRAFT_LIFETIME, now);
	let revived = 0;
	for (const d of held) {
		const sim = bigramDice(normalizeText(d.topic + d.draft_text), normalizeText(newStimulus));
		if (sim >= 0.15 || (d.topic && String(newStimulus).includes(String(d.topic).slice(0, 3)))) {
			db.prepare("UPDATE life_draftbox SET status = 'ready', revived_count = revived_count + 1, updated_at = ? WHERE id = ?")
				.run(now, d.id);
			revived += 1;
		}
	}
	return revived;
}

export function checkShareGate(db, {
	now = Date.now(),
	minutesOfDay = null,
	rand = Math.random,
	baseRate = 0.35
} = {}) {
	const mins = minutesOfDay !== null ? Number(minutesOfDay) : (() => {
		const bj = new Date(Number(now) + 8 * 3600_000);
		return bj.getUTCHours() * 60 + bj.getUTCMinutes();
	})();
	// 23:30 (1410) ~ 07:30 (450) 免打扰静默
	if (mins >= 1410 || mins < 450) {
		return { allow: false, reason: 'quiet_window_2330_0730', cap: 0, sentToday: 0 };
	}

	const gateState = db ? getKv(db, SHARE_FEEDBACK_KV, { quietUntil: 0, capHalvedUntil: 0 }) : { quietUntil: 0, capHalvedUntil: 0 };
	if (Number(gateState.quietUntil || 0) > now) {
		return { allow: false, reason: 'negative_feedback_quiet_24h', cap: 0, sentToday: 0 };
	}

	const dailyCap = Number(gateState.capHalvedUntil || 0) > now ? 3 : 6;
	const dayKey = dateKeyOf(now);
	const sentToday = db
		? Number(db.prepare("SELECT COUNT(*) AS n FROM life_draftbox WHERE day_key = ? AND status = 'sent'").get(dayKey)?.n ?? 0)
		: 0;
	if (sentToday >= dailyCap) {
		return { allow: false, reason: 'daily_share_cap_reached', cap: dailyCap, sentToday };
	}
	if (Number(rand()) > Math.max(0, Math.min(1, Number(baseRate) || 0.35))) {
		return { allow: false, reason: 'probabilistic_skip', cap: dailyCap, sentToday };
	}
	return { allow: true, reason: 'ok', cap: dailyCap, sentToday };
}

export function recordShareFeedback(db, { negative = false, now = Date.now() } = {}) {
	if (!db) return null;
	if (!negative) return getKv(db, SHARE_FEEDBACK_KV, { quietUntil: 0, capHalvedUntil: 0 });
	const next = {
		quietUntil: now + 24 * 3600_000,
		capHalvedUntil: now + 7 * 86_400_000,
		lastNegativeAt: now
	};
	setKv(db, SHARE_FEEDBACK_KV, next, now);
	return next;
}
