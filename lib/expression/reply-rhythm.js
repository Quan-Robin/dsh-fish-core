import { createHash } from 'node:crypto';
import { getKv, setKv, withTransaction } from '../memory/db.js';
import { validStyleScope } from '../memory/style-origins.js';
import { ATOMIC_RULES, REPLY_SHAPES } from '../scene/compiler.js';
import { replyScope } from './repetition.js';

export const REPLY_STRATEGIES = Object.freeze([
	'接梗顺话', '补具体信息', '共鸣自曝', '反问追问', '单纯附和', '转移话题', '反对抬杠', '收短轻回'
]);

const PREFIX = 'expression.rhythm.';
const LEN_PREFIX = 'expression.rhythm_len.';
const TTL = 14 * 86_400_000;
const LIMIT = 200;
const lenKeyFor = (key) => (key && key.startsWith(PREFIX) ? LEN_PREFIX + key.slice(PREFIX.length) : '');
const rules = new Set(ATOMIC_RULES.map(r => r.id));
const uuid = id => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(id);

// 群里共同接话，私聊只续同渠道、同一份档案。无明确对象的旧调用仅限本进程。
export function rhythmKey(db, channel, ownerId, groupId, scope) {
	if (!validStyleScope({ channel, owner_id: ownerId, group_id: groupId })) return '';
	if (scope !== (groupId ? 'group' : 'private')) return '';
	const person = db.prepare('SELECT created_at FROM person WHERE canonical_id=?').get(ownerId.slice(5));
	if (!person) return '';
	const key = [replyScope(channel, ownerId, groupId), groupId ? 0 : person.created_at];
	return PREFIX + createHash('sha256').update(JSON.stringify(key)).digest('hex');
}

export function forgetRhythm(db, ownerId) {
	for (const channel of ['dsh', 'qq_private']) {
		const key = rhythmKey(db, channel, ownerId, '', 'private');
		if (key) {
			db.prepare('DELETE FROM kv WHERE key=?').run(key);
			db.prepare('DELETE FROM kv WHERE key=?').run(lenKeyFor(key));
		}
	}
}

function validList(value, max, check) {
	return Array.isArray(value) && value.length <= max && value.every(check);
}

export function analyzeLengthCadence(recentLens = []) {
	const arr = Array.isArray(recentLens) ? recentLens.map(Number).filter((n) => Number.isFinite(n) && n >= 1) : [];
	if (arr.length === 0) {
		return { count: 0, mean: 0, std: 0, cv: 1, shortStreak: 0, longStreak: 0, mode: 'balanced', hint: '' };
	}
	const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
	const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
	const std = Math.sqrt(variance);
	const cv = mean > 0 ? Number((std / mean).toFixed(4)) : 1;

	let shortStreak = 0;
	for (let i = arr.length - 1; i >= 0; i--) {
		if (arr[i] <= 16) shortStreak += 1;
		else break;
	}
	let longStreak = 0;
	for (let i = arr.length - 1; i >= 0; i--) {
		if (arr[i] >= 90) longStreak += 1;
		else break;
	}

	let mode = 'balanced';
	let hint = '';
	if (shortStreak >= 2) {
		mode = 'expand';
		hint = '前两轮都很短，这轮顺着眼前具体细节自然展开唠两三句（短掺中长），别总蹦单句。';
	} else if (longStreak >= 2) {
		mode = 'tighten';
		hint = '前两轮偏长，这轮利落收短一两句带过，留点呼吸感。';
	} else if (arr.length >= 4 && cv < 0.22 && mean < 45) {
		mode = 'expand';
		hint = '最近几轮字数太齐整像模板，这轮顺势换个长短节奏自然展开一点。';
	}

	return {
		count: arr.length,
		mean: Number(mean.toFixed(2)),
		std: Number(std.toFixed(2)),
		cv,
		shortStreak,
		longStreak,
		mode,
		hint
	};
}

export function readRhythm(db, cache, scope, key, now) {
	const row = key ? getKv(db, key) : cache.get(scope);
	if (!row || !Number.isFinite(row.at) || row.at > now || now - row.at >= TTL) return;
	if (!validList(row.shapes, 2, s => typeof s === 'string' && Object.hasOwn(REPLY_SHAPES, s)) ||
		!validList(row.ruleIds, 10, id => rules.has(id)) ||
		!validList(row.slangTurns, 2, turn => validList(turn, 2, uuid)) ||
		(row.strategy !== '' && !REPLY_STRATEGIES.includes(row.strategy))) return;
	const lensRaw = key ? getKv(db, lenKeyFor(key)) : row.recentLens;
	const recentLens = validList(lensRaw, 6, n => Number.isInteger(n) && n >= 0 && n <= 2000) ? lensRaw : [];
	return { ...row, recentLens };
}

// 只由已送达的 finishTurn 调用。最近两轮只记用过的词条编号，不落原话和规划文本；字数轨迹独立存 sibling key。
export function rememberRhythm(db, cache, meta, spoken, now, { replyChars = null } = {}) {
	const { groupId, scope } = meta.followupScope;
	const name = replyScope(meta.channel, meta.ownerId, groupId);
	const key = meta.rhythmKey;
	const charCount = Number.isInteger(replyChars)
		? replyChars
		: (Number.isInteger(meta?.replyChars) ? meta.replyChars : null);
	function update() {
		if (key && key !== rhythmKey(db, meta.channel, meta.ownerId, groupId, scope)) return;
		const prev = readRhythm(db, cache, name, key, now);
		const prevLens = Array.isArray(prev?.recentLens) ? prev.recentLens : [];
		const nextLens = (charCount !== null && charCount > 0)
			? [...prevLens, Math.min(2000, charCount)].slice(-6)
			: prevLens.slice(-6);
		const row = {
			at: now,
			shapes: [...(prev?.shapes || []), meta.shape].slice(-2),
			ruleIds: [...(prev?.ruleIds || []), ...meta.ruleIds].slice(-10),
			slangTurns: [...(prev?.slangTurns || []), spoken.map(s => s.id).filter(uuid)].slice(-2),
			strategy: REPLY_STRATEGIES.includes(meta.strategy) ? meta.strategy : ''
		};
		if (!key) {
			cache.delete(name);
			cache.set(name, { ...row, recentLens: nextLens });
			if (cache.size > LIMIT) cache.delete(cache.keys().next().value);
			return;
		}
		setKv(db, key, row, now);
		if (nextLens.length > 0) {
			setKv(db, lenKeyFor(key), nextLens, now);
		}
		db.prepare(`DELETE FROM kv WHERE key GLOB ? AND (updated_at <= ? OR key IN (
			SELECT key FROM kv WHERE key GLOB ? ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
		))`).run(PREFIX + '*', now - TTL, PREFIX + '*', LIMIT);
		db.prepare(`DELETE FROM kv WHERE key GLOB ? AND (updated_at <= ? OR key IN (
			SELECT key FROM kv WHERE key GLOB ? ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?
		))`).run(LEN_PREFIX + '*', now - TTL, LEN_PREFIX + '*', LIMIT);
	}
	if (key) withTransaction(db, update);
	else update();
}
