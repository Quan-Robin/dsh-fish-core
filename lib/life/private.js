/**
 * private.js —— 私生活独立账本（private_events）、<=120 字碎片泄漏、情绪底色与双日记（防强行审问）。
 */
import { randomUUID } from 'node:crypto';
import { addNote } from '../memory/notes.js';
import { staleFollowupCue } from '../memory/open-loops.js';
import { dateKeyOf } from '../models/router.js';

export function recordPrivateEvent(db, {
	now = Date.now(),
	dayKey = dateKeyOf(now),
	kind = 'private_log',
	content = '',
	fragmentHint = '',
	moodTint = '',
	sharePolicy = 'private_only'
} = {}) {
	if (!db) return null;
	const cleanContent = String(content ?? '').trim().slice(0, 480);
	if (!cleanContent) return null;
	const id = `prv_${randomUUID()}`;
	const cleanFrag = String(fragmentHint || cleanContent.slice(0, 48)).trim().slice(0, 120);
	db.prepare(`
		INSERT INTO private_events (id, day_key, kind, content, fragment_hint, mood_tint, share_policy, ask_count, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
	`).run(id, String(dayKey), String(kind || 'private_log'), cleanContent, cleanFrag, String(moodTint || ''), String(sharePolicy || 'private_only'), now);
	return { id, dayKey, kind, content: cleanContent, fragmentHint: cleanFrag, moodTint };
}

/** 仅泄露 <= 120 字（按中文字符数估算控制在约 <= 120 tokens 内）碎片底色与情绪余味，不把整篇私密心事全倒出来。 */
export function extractPrivateLeak(db, { dayKey = dateKeyOf(Date.now()), limit = 2, through = Number.MAX_SAFE_INTEGER } = {}) {
	if (!db) return { fragments: [], hint: '' };
	const rows = [];
	const candidates = db.prepare(`
		SELECT id, fragment_hint, mood_tint, created_at FROM private_events
		WHERE day_key = ? AND created_at <= ? AND fragment_hint <> ''
		ORDER BY created_at DESC
	`).iterate(String(dayKey), through);
	for (const row of candidates) {
		if (rows.length >= limit) break;
		if (staleFollowupCue(db, row.fragment_hint, row.created_at)) continue;
		rows.push({ id: row.id, fragment_hint: row.fragment_hint, mood_tint: row.mood_tint });
	}
	if (rows.length === 0) return { fragments: [], hint: '' };
	const joined = rows.map((r) => `${r.fragment_hint}${r.mood_tint ? `(${r.mood_tint})` : ''}`).join('；').slice(0, 120);
	return {
		fragments: rows,
		hint: `[隐约自带的一点私下底色] ${joined}（只留一点氛围或模糊念头在语气里，不主动竹筒倒豆子讲细节）`
	};
}

/** 双日记写入：公开版进 memory_notes（允许对方看见），私密版进 private_events（默认不外泄）。 */
export function writeDualDiary(db, {
	ownerId = 'user:master',
	now = Date.now(),
	dayKey = dateKeyOf(now),
	publicSummary = '',
	publicBody = '',
	privateThought = '',
	moodTint = ''
} = {}) {
	if (!db) return { publicNote: null, privateEntry: null };
	const pubBody = String(publicBody || publicSummary || '今天也安稳度过了。').trim();
	// 定时日记可能已在睡前写好；保留原文与修订号，仍单独记下睡前心情。
	const existing = db.prepare(`SELECT id, revision FROM memory_notes
		WHERE owner_id = ? AND scope = 'private' AND archived = 0 AND (tags = ? OR title = ?)
		ORDER BY updated_at DESC LIMIT 1`).get(ownerId, `diary,${dayKey}`, `日常日记 · ${dayKey}`);
	const publicNote = existing || addNote(db, {
		ownerId,
		scope: 'private',
		title: `日常日记 · ${dayKey}`,
		summary: String(publicSummary || pubBody).slice(0, 80),
		tags: `diary,public,${dayKey}`,
		body: pubBody,
		now
	});
	const privText = String(privateThought || '有些小情绪没好意思写在明面上，自己偷偷记一笔。').trim();
	const privateEntry = recordPrivateEvent(db, {
		dayKey,
		kind: 'private_diary',
		content: privText,
		fragmentHint: privText.slice(0, 40),
		moodTint: String(moodTint || '藏了点小心思'),
		sharePolicy: 'private_only',
		now
	});
	return { publicNote, privateEntry };
}

/** 连续追问私密日记时的反应：第 1-2 次可含糊一笔带过，第 3 次起俏皮岔开绝不强行全盘托出。 */
export function handlePrivateDiaryInquiry(db, privateEventId, now = Date.now(), onAccept = fn => fn()) {
	if (!db || !privateEventId) return { deflected: true, askCount: 3, replyHint: '我的小本本自己留着涂鸦，不给你偷看~' };
	const row = db.prepare('SELECT * FROM private_events WHERE id = ?').get(String(privateEventId));
	if (!row) return { deflected: true, askCount: 3, replyHint: '没写啥正经事，跳过跳过~' };
	const nextAsk = (Number(row.ask_count) || 0) + 1;
	onAccept(() => db.prepare('UPDATE private_events SET ask_count = ask_count + 1 WHERE id = ?').run(row.id));
	if (nextAsk >= 3) {
		return {
			deflected: true,
			askCount: nextAsk,
			replyHint: '哎呀你连着问了三次啦！这个是我自己的秘密涂鸦本，就不告诉你，换个别的聊~'
		};
	}
	return {
		deflected: false,
		askCount: nextAsk,
		replyHint: String(row.fragment_hint || '就是随便记了几句自己的碎碎念啦').slice(0, 48)
	};
}
