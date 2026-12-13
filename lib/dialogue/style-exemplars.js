import { randomUUID } from 'node:crypto';
import { paragraphKey, replyScope } from '../expression/repetition.js';
import { withTransaction } from '../memory/db.js';
import { staleFollowupCue } from '../memory/open-loops.js';
import { learningRows, praisedRows, promoteExemplar, recordOrigin, sampleHash, validStyleScope } from '../memory/style-origins.js';
import { bigramDice } from '../memory/store.js';
import { extractCues, withoutReportedSpeech } from '../retrieval/segment.js';

const REPLY_LIMIT = 180;

export function exemplarScope(replyKey, ownerId) {
	// 缺少对象的旧调用只保留本连接语义；显式身份与发送键矛盾时拒绝学习。
	if (!ownerId) return replyKey.startsWith('group:') ? '' : replyKey;
	const groupId = replyKey.startsWith('group:') ? replyKey.slice(6) : '';
	const channel = groupId ? 'qq_group' : replyKey.split(':', 1)[0];
	const scope = { owner_id: ownerId, channel, group_id: groupId };
	return validStyleScope(scope) && replyScope(channel, ownerId, groupId) === replyKey ? scope : null;
}

export function insertExemplar(db, { sceneTag = 'casual_chat', userCue, replyText, score = 1.2, source = 'praise', scope }, now) {
	const id = randomUUID();
	const cue = String(userCue ?? '');
	const reply = String(replyText ?? '');
	return withTransaction(db, () => {
		const row = db.prepare(`
			INSERT INTO style_exemplars (id, scene_tag, user_cue, reply_text, score, source, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *
		`).get(id, sceneTag, cue.slice(0, 120), reply.slice(0, REPLY_LIMIT), score, source, now);
		recordOrigin(db, row, scope, sampleHash(sceneTag, cue, reply));
		return { id };
	});
}

export function learnExemplar(db, consolidator, scope, sample) {
	if (scope === null || (sample.source === 'praise' && !scope)) return false;
	// 查重和写入放在同一写事务里，避免两个连接各自插入一条。
	return withTransaction(db, () => {
		const rows = learningRows(db, scope);
		const full = sampleHash(sample.sceneTag, String(sample.userCue ?? ''), sample.replyText);
		const match = rows.find(row => (row.origin?.full_hash ?? row.localHash) === full);
		if (match) {
			if (sample.source !== 'praise' || match.source !== 'distill') return false;
			return promoteExemplar(db, match, sample.score);
		}
		// 近似只用于减少自动收录，不把相似句错当成同一条点赞。
		if (sample.source === 'distill' && rows.slice(0, 30).some(row => bigramDice(row.reply_text, sample.replyText) >= 0.65)) return false;
		consolidator.savePraisedExemplar({ ...sample, scope });
		return true;
	});
}

// 保持与已存回复相同的截断边界；问句、大小写、小数等差异仍保留。
export function sampleKey(text) {
	return paragraphKey(String(text ?? '').slice(0, REPLY_LIMIT));
}

function supportMatch(row, text, terms) {
	const cue = row.user_cue.trim();
	if ([...cue].length < 3 || withoutReportedSpeech(cue) !== cue) return 0;
	if (text.includes(cue)) return 1 + cue.length;
	// 近似匹配不扩散到闲聊好评。既看整句，也要求多个独立的内容词，避免只因情绪相似借错场景。
	if (row.scene_tag !== 'emotional_support' || terms.size < 3) return 0;
	const similarity = bigramDice(text, cue);
	if (similarity < 0.55) return 0;
	const shared = extractCues(cue, 48).filter(term => terms.has(term));
	return shared.filter(term => !shared.some(other => other !== term && other.includes(term))).length >= 3 ? similarity : 0;
}

export function pickExemplars(db, { scope, scene, limit, history = [], supportText = '', relevance, relevantOnly = false }) {
	if (!limit) return [];
	// 好评和公开种子都可能把旧话题带回提示，沿用同一对象与会话的跟进边界。
	const followup = validStyleScope(scope) ? {
		ownerId: scope.owner_id, scope: scope.group_id ? 'group' : 'private', groupId: scope.group_id
	} : null;
	const allowed = row => !followup || !staleFollowupCue(db, `${row.user_cue}\n${row.reply_text}`, row.created_at, followup);
	const seen = new Set(history.slice(-2).map(sampleKey));
	const praised = praisedRows(db, scope).filter(row =>
		(row.scene_tag === scene || row.scene_tag === 'casual_chat') && !seen.has(sampleKey(row.reply_text)));
	const rank = (a, b) => b.score - a.score || b.created_at - a.created_at;
	if (scene === 'emotional_support') {
		// 倾诉只借贴合当事人原诉求的好评，不拿通用种子凑数。
		const text = withoutReportedSpeech(supportText).trim();
		if (!text) return [];
		const terms = new Set(extractCues(text, 48).filter(term => term.length > 1));
		const best = praised.map(row => ({ row, score: supportMatch(row, text, terms) })).filter(hit => hit.score > 0)
			.sort((a,b) => b.score - a.score || rank(a.row, b.row)).find(hit => allowed(hit.row));
		return best ? [best.row] : [];
	}
	const selected = [];
	const take = row => {
		const key = sampleKey(row.reply_text);
		if (!key || seen.has(key) || !allowed(row)) return;
		selected.push(row);
		seen.add(key);
	};
	// 只为正在回应的人留一个切题位置。群内示范足够时，无关好评和种子不再加塞。
	if (relevance) {
		const matches = praised.map(row => ({ row, score: relevance(row.user_cue) })).filter(x => x.score > 0)
			.sort((a, b) => b.score - a.score || rank(a.row, b.row));
		for (const match of matches) {
			take(match.row);
			if (selected.length) break;
		}
	}
	if (relevantOnly || selected.length >= limit) return selected;
	// 两个有序来源归并。先过滤再计名额，够用即停止读取，避免重复或已结题的种子挤占窗口。
	praised.sort(rank);
	let index = 0;
	const seeds = db.prepare(`
		SELECT scene_tag, user_cue, reply_text, score, created_at FROM style_exemplars e
		WHERE scene_tag IN (?, 'casual_chat') AND source = 'seed'
		AND NOT EXISTS (SELECT 1 FROM style_exemplar_origins o WHERE o.exemplar_id = e.id)
		ORDER BY score DESC, created_at DESC, rowid DESC
	`).iterate(scene);
	for (const seed of seeds) {
		while (index < praised.length && rank(praised[index], seed) <= 0) {
			take(praised[index++]);
			if (selected.length === limit) return selected;
		}
		take(seed);
		if (selected.length === limit) return selected;
	}
	while (index < praised.length && selected.length < limit) take(praised[index++]);
	return selected;
}
