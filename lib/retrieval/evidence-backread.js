/**
 * evidence-backread.js —— FBC-Loop 2.0 模块 2：冲突灰区原话按需回读与来源区分。
 *
 * 原则（受原始材料保留假说与灰区必须补读命题启发，独立实现）：
 * - 正常顺畅轮 0 触发、0 额外 IO、0 Prompt 字节。
 * - 仅在灰区 M（显式质疑来源/记忆极性冲突/存在 reopened 洞察）时按需回读 event_ledger
 *   （缺失时才按同一隐私/遗忘/拒记过滤器回退只读 raw_logs/<dateKey>.jsonl）。
 * - 严守分区隔离（私聊绝不读群聊、跨群绝不串群）、forgottenThrough 截断与 [本轮不记忆] 过滤。
 */
import { mayProject, mayProjectEvent } from '../memory/projection.js';
import { getKv } from '../memory/db.js';
import { declinesMemory } from '../memory/write-gate.js';
import { forgottenThrough, readRawTurns } from '../memory/raw-log.js';
import { inferSourceOrigin, isLiveAtom, isLiveEvent } from '../memory/store.js';
import { hasPolarityTension } from '../cognition/assumption-reopen.js';
import { dateKeyOf } from '../models/router.js';

export const DISPUTE_OR_QUOTE_RE = /(?:我什么时候说|我哪有说|我没说过|上次不是这个意思|你记错了|你记串了|不是我说的|原话|当时说的|谁说的|别瞎编)/;

export const SOURCE_LABELS = Object.freeze({
	direct_user: '【对方原话】',
	distilled: '【个人总结】',
	third_party: '【群里听来的】'
});

/** 统一认识论等级映射，供 backread 与 EP-CIG policy-gate 共享单一事实源。 */
export function inferEpistemicTierForAtom(atom, { hasVerifiedUserEvent = false } = {}) {
	if (!atom) return 'E3_summary_only';
	if (atom.epistemic_tier) return String(atom.epistemic_tier);
	const origin = inferSourceOrigin(atom);
	if (atom.kind === 'correction' || origin === 'user_correction') return 'E2_confirmed_evolution';
	if (origin === 'third_party') return 'E5_group_hearsay';
	if (atom.speaker_role === 'assistant' || origin === 'assistant_inference') return 'E4_assistant_inference';
	if (hasVerifiedUserEvent) return atom.scope === 'group' ? 'E5_group_hearsay' : 'E1_verbatim_user';
	if (origin === 'manual' || origin === 'panel' || origin === 'import') return 'E6_manual_profile';
	return 'E3_summary_only';
}

const OMITTED = '[本轮不记忆]';
const NEIGHBOR_WINDOW_MS = 5 * 60_000;

function isAllowedChannelForScope(channelId = '', scope = 'private', groupId = '') {
	const cid = String(channelId ?? '');
	if (scope === 'group') {
		if (!groupId) return false;
		return cid === `qq_group:${groupId}` || cid.startsWith(`qq_group:${groupId}:`) || cid.startsWith(`group:${groupId}`);
	}
	// private: 严禁回读群聊频道
	if (cid.startsWith('qq_group:') || cid.startsWith('group:')) return false;
	return true;
}

function isRetainableEvent(evt, cutoffTs) {
	if (!evt) return false;
	const ts = Number(evt.created_at ?? evt.ts ?? 0);
	if (!(ts > 0) || ts <= cutoffTs) return false;
	const content = String(evt.content ?? '').trim();
	if (!content || content === OMITTED || declinesMemory(content)) return false;
	return true;
}

/**
 * 判断本轮召回记忆间或与用户当句是否存在极性/限定冲突。
 */
export function detectMemoryConflict(memories = [], userText = '') {
	const list = Array.isArray(memories) ? memories.filter(Boolean) : [];
	for (let i = 0; i < list.length; i++) {
		for (let j = i + 1; j < list.length; j++) {
			const res = hasPolarityTension(list[i].content, list[j].content);
			if (res.tension) {
				return {
					conflict: true,
					kind: `mem_pair:${res.kind}`,
					atoms: [list[i], list[j]]
				};
			}
		}
	}
	const ut = String(userText ?? '').trim();
	if (ut) {
		for (const mem of list) {
			const res = hasPolarityTension(mem.content, ut);
			if (res.tension) {
				return {
					conflict: true,
					kind: `mem_user:${res.kind}`,
					atoms: [mem]
				};
			}
		}
	}
	return { conflict: false, kind: '', atoms: [] };
}

function formatRoleLine(role, content, limit = 64) {
	const cleaned = String(content ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
	if (!cleaned) return '';
	return `${role === 'assistant' ? '我说:' : '对方说:'}${cleaned}`;
}

function readRawFallback({ db, dataDir, ownerId, scope, groupId, targetEventId, targetTs, cutoffTs, now }) {
	if (!dataDir) return null;
	const dk = targetTs > 0 ? dateKeyOf(targetTs) : '';
	if (!dk) return null;
	const rows = readRawTurns({ dataDir, dateKey: dk, limit: 400 });
	const isRawLive = r => r?.eventId && mayProjectEvent(db, r.eventId, { now, group:scope === 'group' }) &&
		!(scope === 'group' && getKv(db, 'group:withdrawn:' + r.eventId) === true);
	let hitIdx = -1;
	for (let i = 0; i < rows.length; i++) {
		const r = rows[i];
		if (!r || String(r.ownerId) !== String(ownerId)) continue;
		if (!isAllowedChannelForScope(r.channelId, scope, groupId)) continue;
		if (!isRetainableEvent(r, cutoffTs) || !isRawLive(r)) continue;
		if (targetEventId && String(r.eventId || '') === String(targetEventId)) {
			hitIdx = i;
			break;
		}
		if (!targetEventId && targetTs > 0 && Math.abs(Number(r.ts) - targetTs) <= 2000) {
			hitIdx = i;
			break;
		}
	}
	if (hitIdx < 0) return null;
	const primary = rows[hitIdx];
	const picked = [];
	const prev = hitIdx > 0 ? rows[hitIdx - 1] : null;
	const next = hitIdx + 1 < rows.length ? rows[hitIdx + 1] : null;
	const sameCtx = (r) => r
		&& String(r.ownerId) === String(primary.ownerId)
		&& String(r.channelId) === String(primary.channelId)
		&& String(r.sessionId) === String(primary.sessionId)
		&& isRetainableEvent(r, cutoffTs)
		&& isRawLive(r)
		&& Math.abs(Number(r.ts) - Number(primary.ts)) <= NEIGHBOR_WINDOW_MS;
	if (sameCtx(prev)) picked.push({ row: prev, limit: 28 });
	picked.push({ row: primary, limit: 64 });
	if (sameCtx(next)) picked.push({ row: next, limit: 28 });
	const hasAssistant = picked.some((p) => p.row.role === 'assistant');
	const text = picked.map((p) => formatRoleLine(p.row.role, p.row.content, p.limit)).filter(Boolean).join(' / ');
	return text ? { text, hasAssistant } : null;
}

function loadLedgerSnippetWithNeighbors(db, atom, { ownerId, scope, groupId, cutoffTs, dataDir, now }) {
	const evtId = String(atom?.source_event_id ?? '').trim();
	const origin = inferSourceOrigin(atom);
	if (!evtId) {
		const fallbackText = String(atom?.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 48);
		const noSourceLabel = origin === 'third_party' ? '【群里听来的(无原话)】' : '【记录摘要(无原话)】';
		return fallbackText ? { text: `${noSourceLabel}${fallbackText}`, origin, fromLedger: false } : null;
	}

	const evt = db.prepare(`
		SELECT id, session_id, channel_id, owner_id, role, content, created_at
		FROM event_ledger WHERE id = ?
	`).get(evtId);

	if (evt) {
		if (String(evt.owner_id) !== String(ownerId)) return null;
		if (!isAllowedChannelForScope(evt.channel_id, scope, groupId)) return null;
		if (!isRetainableEvent(evt, cutoffTs)) return null;
		if (!isLiveEvent(db, evt, now)) return null;

		const ts = Number(evt.created_at);
		const prev = db.prepare(`
			SELECT id, channel_id, owner_id, role, content, created_at FROM event_ledger
			WHERE owner_id = ? AND channel_id = ? AND session_id = ?
				AND created_at <= ? AND created_at >= ? AND id <> ?
			ORDER BY created_at DESC LIMIT 1
		`).get(String(ownerId), String(evt.channel_id), String(evt.session_id), ts, ts - NEIGHBOR_WINDOW_MS, evt.id);
		const next = db.prepare(`
			SELECT id, channel_id, owner_id, role, content, created_at FROM event_ledger
			WHERE owner_id = ? AND channel_id = ? AND session_id = ?
				AND created_at >= ? AND created_at <= ? AND id <> ?
			ORDER BY created_at ASC LIMIT 1
		`).get(String(ownerId), String(evt.channel_id), String(evt.session_id), ts, ts + NEIGHBOR_WINDOW_MS, evt.id);

		const picked = [];
		if (isRetainableEvent(prev, cutoffTs) && isLiveEvent(db, prev, now) && mayProjectEvent(db, prev.id, { now, group:scope === 'group' })) picked.push({ row: prev, limit: 28 });
		picked.push({ row: evt, limit: 64 });
		if (isRetainableEvent(next, cutoffTs) && isLiveEvent(db, next, now) && mayProjectEvent(db, next.id, { now, group:scope === 'group' })) picked.push({ row: next, limit: 28 });

		const hasAssistant = picked.some((p) => p.row.role === 'assistant');
		const label = origin === 'third_party'
			? '【群里听来的】'
			: (origin === 'distilled' ? '【个人总结】' : (hasAssistant ? '【原话片段】' : '【对方原话】'));
		const body = picked.map((p) => formatRoleLine(p.row.role, p.row.content, p.limit)).filter(Boolean).join(' / ');
		return { text: `${label}${body}`, origin, fromLedger: true };
	}

	const rawRes = readRawFallback({
		db,
		dataDir,
		ownerId,
		scope,
		groupId,
		targetEventId: evtId,
		targetTs: Number(atom.created_at) || 0,
		cutoffTs,
		now
	});
	if (rawRes?.text) {
		const label = origin === 'third_party'
			? '【群里听来的】'
			: (origin === 'distilled' ? '【个人总结】' : (rawRes.hasAssistant ? '【原话片段】' : '【对方原话】'));
		return { text: `${label}${rawRes.text}`, origin, fromLedger: false };
	}
	return null;
}

/**
 * 冲突灰区 M 的按需原话回读。
 * 返回：{ triggered, reason, snippets, hint }
 */
export function resolveEvidenceBackread(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	userText = '',
	memories = [],
	reopenedInsight = null,
	dataDir = '',
	maxChars = 160,
	fokTriggered = false,
	now = Date.now()
} = {}) {
	if (!db) return { triggered: false, reason: 'no_db', snippets: [], hint: '' };
	const normScope = scope === 'group' ? 'group' : 'private';
	const normGroup = normScope === 'group' ? String(groupId ?? '') : '';
	const isDispute = DISPUTE_OR_QUOTE_RE.test(String(userText ?? ''));

	// 仅在原事件确实存活，或 DB 中缺失该行但磁盘 raw_logs 仍保留同分区合法原话时放行
	const canAttemptBackread = (m) => {
		if (!m || m.status !== 'active' || !mayProject(m, { group:normScope === 'group' }) ||
			!mayProjectEvent(db, m.source_event_id, { now, group:normScope === 'group' })) return false;
		if (String(m.owner_id) !== String(ownerId) || String(m.scope) !== normScope) return false;
		if (normScope === 'group' && String(m.group_id || '') !== normGroup) return false;
		if (isLiveAtom(db, m, { now })) return true;
		if (!dataDir || !m.source_event_id) return false;
		if (m.valid_from > now || (m.valid_to && m.valid_to <= now)) return false;
		if (m.content === OMITTED || declinesMemory(m.content)) return false;
		const exists = db.prepare('SELECT 1 FROM event_ledger WHERE id = ?').get(String(m.source_event_id));
		if (exists) return false; // 行存在但 isLiveAtom=false 说明已撤回/拒记/跨域，严禁回读
		return true;
	};

	const scopedMems = (Array.isArray(memories) ? memories : []).filter(canAttemptBackread);

	const conflictRes = detectMemoryConflict(scopedMems, userText);
	const hasReopened = Boolean(reopenedInsight && reopenedInsight.evidence_ids_json);

	if (!isDispute && !conflictRes.conflict && !hasReopened && !fokTriggered) {
		return { triggered: false, reason: 'not_gray_zone', snippets: [], hint: '' };
	}

	const triggerReason = isDispute
		? 'explicit_dispute'
		: (conflictRes.conflict ? conflictRes.kind : (hasReopened ? 'reopened_insight' : 'low_fok_high_risk'));

	const targetAtoms = [];
	const seenIds = new Set();
	const pushAtom = (a) => {
		if (!a || !a.id || seenIds.has(a.id)) return;
		if (!canAttemptBackread(a)) return;
		seenIds.add(a.id);
		targetAtoms.push(a);
	};

	for (const a of conflictRes.atoms) pushAtom(a);
	if (hasReopened) {
		try {
			const evIds = JSON.parse(String(reopenedInsight.evidence_ids_json || '[]'));
			if (Array.isArray(evIds)) {
				for (const eid of evIds.slice(0, 3)) {
					const row = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(String(eid));
					pushAtom(row);
				}
			}
		} catch { /* ignore */ }
	}
	if ((isDispute || fokTriggered) && targetAtoms.length < 2) {
		for (const m of scopedMems.slice(0, 2)) pushAtom(m);
	}

	const cutoffTs = forgottenThrough(db, String(ownerId));
	const snippets = [];
	for (const atom of targetAtoms.slice(0, 2)) {
		const snip = loadLedgerSnippetWithNeighbors(db, atom, {
			ownerId: String(ownerId),
			scope: normScope,
			groupId: normGroup,
			cutoffTs,
			dataDir,
			now
		});
		if (snip?.text) snippets.push(snip);
	}

	if (snippets.length === 0) {
		return { triggered: false, reason: 'no_retained_evidence', snippets: [], hint: '' };
	}

	const prefix = '[原话核对(防简述失真)] ';
	const budget = Math.max(40, (Number(maxChars) || 160) - prefix.length);
	const body = snippets.map((s) => s.text).join('；').slice(0, budget);
	const hint = `${prefix}${body}`;
	return { triggered: true, reason: triggerReason, snippets, hint };
}
