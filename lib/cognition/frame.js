/**
 * frame.js —— 5 槽第三人称认知帧（知识边界 + 对方情绪观察）与 Proust 式闯入性记忆共鸣。
 *
 * 铁律：认知帧严格 ≤ 180 字，放进单轮尾部 L2，不污染 L0/L1 前缀缓存。
 */
import { mayProject } from '../memory/projection.js';
import { buildPrivacyWhereClause } from '../memory/store.js';
import { tokenizeForBm25 } from '../retrieval/segment.js';
import { renderRelationSummary } from '../affect/relations.js';

const MAX_FRAME_CHARS = 180;

/**
 * 自发闯入性回忆（不靠显式向量检索，只用 BM25/词素与近期旧记忆产生联想共鸣，占约 5–10% 轮次）。
 */
export function findIntrusiveMemoryCue(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	text = '',
	alreadyRecalledIds = [],
	now = Date.now(),
	random = Math.random,
	triggerProb = 0.08
} = {}) {
	if (!db) return null;
	const clean = String(text ?? '').trim();
	if ([...clean].length < 6) return null;
	const roll = Number(random());
	if (!(roll >= 0 && roll < Math.max(0, Math.min(1, triggerProb)))) return null;

	const qTerms = new Set(tokenizeForBm25(clean).map((t) => t.term).filter((t) => [...t].length >= 2));
	if (qTerms.size === 0) return null;

	const cutoff = Number(now) - 24 * 3600_000;
	const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: '' });
	const excluded = new Set((Array.isArray(alreadyRecalledIds) ? alreadyRecalledIds : []).map(String));
	const rows = db.prepare(`
		SELECT id, content, keywords, created_at, scope, policy_json, valid_from, valid_to
		FROM memory_atoms
		WHERE ${where.sql} AND created_at < ?
		ORDER BY importance DESC, created_at DESC
		LIMIT 120
	`).all(...where.params, cutoff);

	let best = null;
	let bestHits = 0;
	for (const r of rows) {
		if (excluded.has(String(r.id)) || r.valid_from > now || (r.valid_to && r.valid_to <= now) ||
			!mayProject(r, { group:scope === 'group' })) continue;
		const rTerms = tokenizeForBm25(`${r.content} ${r.keywords}`).map((t) => t.term);
		let hits = 0;
		for (const rt of rTerms) {
			if (qTerms.has(rt)) hits += 1;
		}
		if (hits > bestHits) {
			bestHits = hits;
			best = r;
		}
	}
	if (!best || bestHits < 1) return null;
	return {
		id: best.id,
		snippet: String(best.content || '').replace(/\s+/g, ' ').trim().slice(0, 42)
	};
}

/**
 * 构建第三人称 5 槽认知视角（严格 ≤ 180 字）。
 */
export function buildCognitionFrame({
	speakerName = '主人',
	relationStage = 'close',
	relationRole = 'unspecified',
	channelLabel = 'DSH对话',
	affectState = {},
	userGoodNews = false,
	suppressGoodNewsFollowup = false,
	intrusiveCue = '',
	dueOpenLoopHint = ''
} = {}) {
	let peerState = '常态闲聊';
	if (affectState.crisis) peerState = '危机/极度痛苦，收起玩笑稳稳陪着';
	else if (affectState.distress) peerState = '心情低落，先接情绪再聊具体事';
	else if (affectState.hostile) peerState = '刚冲撞过，分寸收着点';
	else if (userGoodNews) peerState = suppressGoodNewsFollowup ? '刚分享好消息，真诚替他开心即可，不追问细节' : '刚分享好消息，替他开心并顺嘴追问';

	const relTag = renderRelationSummary({ relationStage, relationRole });
	const slots = [
		`对象=${String(speakerName || '主人').slice(0, 16)}(${relTag}/${String(channelLabel || 'DSH').slice(0, 14)})`,
		`对方状态=${peerState}`,
		'边界=仅用已知记忆，没见过就直说不知'
	];
	if (intrusiveCue) {
		slots.push(`闪回=${String(intrusiveCue).slice(0, 42)}`);
	}
	if (dueOpenLoopHint) {
		slots.push(`惦记=${String(dueOpenLoopHint).slice(0, 42)}`);
	}

	const raw = `[认知视角] ${slots.join(' | ')}`;
	if ([...raw].length <= MAX_FRAME_CHARS) return raw;

	// 保底裁剪末尾可选槽位确保严格 <= 180 字
	const trimmed = `[认知视角] ${slots.slice(0, 3).join(' | ')}`;
	return [...trimmed].slice(0, MAX_FRAME_CHARS).join('');
}
