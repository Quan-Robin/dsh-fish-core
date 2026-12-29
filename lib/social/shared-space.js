/**
 * shared-space.js —— 共享空间（专属内部梗词典 Inside Jokes、共同物件手账 Shared Artifacts、零门槛轻共玩 Co-Play）。
 */
import { withTransaction } from '../memory/db.js';
import { randomUUID } from 'node:crypto';
import { addRoomObject, recordGrowthMilestone } from '../life/pursuits.js';

export const COPLAY_TEMPLATES = Object.freeze({
	turtle_soup: {
		id: 'turtle_soup',
		title: '深夜海龟汤',
		promptHint: '带对方玩一局短小精悍的推理海龟汤：我当出题人先丢 1 个悬疑汤面，对方每次猜一句只按“是 / 不是 / 无关”加半句俏皮反馈，别一口气剧透。'
	},
	story_relay: {
		id: 'story_relay',
		title: '两句故事接龙',
		promptHint: '和对方一人两句接着编一个脑洞小故事，每次留一个有画面感的小钩子让对方接。'
	},
	pick_helper: {
		id: 'pick_helper',
		title: '选择困难拍板',
		promptHint: '帮对方在纠结的两个选项（夜宵/电影/周末去哪）里偏心拍板，给出 1 个不讲大道理只靠直觉的理由，允许对方反驳再换。'
	}
});

function excerpt(value, limit) {
	return String(value).replace(/\s+/g, ' ').trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
}

// All three projections have different budgets. Keep the latest whole exchanges
// together, without cutting a speaker or an emoji in half.
function coplayDetail(state, summary, limit) {
	if (summary) return excerpt(summary, limit);
	const notes = Array.isArray(state.notes) ? state.notes : [];
	if (!notes.length) return `一起玩了 ${Number(state.turns || 0)} 回合`;
	const prefix = `共 ${Number(state.turns || notes.length)} 回合：`;
	let text = '';
	for (let i = notes.length - 1; i >= 0; i--) {
		const next = String(notes[i]) + (text ? ' / ' + text : '');
		if (prefix.length + next.length > limit) break;
		text = next;
	}
	return prefix + (text || excerpt(notes.at(-1), limit - prefix.length));
}

export class SharedSpaceStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	// ---- Inside Jokes ----
	addInsideJoke({ ownerId = 'user:master', phrase, meaning = '', originContext = '', now = this.now() } = {}) {
		const cleanPhrase = String(phrase ?? '').trim().slice(0, 48);
		if (!cleanPhrase) return { ok: false, error: '暗号词条不能为空' };
		const cleanMeaning = String(meaning ?? '').trim().slice(0, 180);
		const cleanOrigin = String(originContext ?? '').trim().slice(0, 180);
		const owner = String(ownerId || 'user:master');
		const existing = this.db.prepare('SELECT id FROM inside_jokes WHERE owner_id = ? AND phrase = ?').get(owner, cleanPhrase);
		if (existing) {
			this.db.prepare(`
				UPDATE inside_jokes SET meaning = COALESCE(NULLIF(?, ''), meaning), origin_context = COALESCE(NULLIF(?, ''), origin_context),
					archived = 0, updated_at = ?
				WHERE id = ?
			`).run(cleanMeaning, cleanOrigin, now, existing.id);
			return { ok: true, id: existing.id, phrase: cleanPhrase, updated: true };
		}
		const id = `joke_${randomUUID()}`;
		this.db.prepare(`
			INSERT INTO inside_jokes (id, owner_id, phrase, meaning, origin_context, use_count, last_used_at, cooldown_until, archived, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)
		`).run(id, owner, cleanPhrase, cleanMeaning, cleanOrigin, now, now);
		return { ok: true, id, phrase: cleanPhrase, created: true };
	}

	listInsideJokes({ ownerId = 'user:master', includeArchived = false, limit = 30 } = {}) {
		const owner = String(ownerId || 'user:master');
		const lim = Math.max(1, Math.min(100, Number(limit) || 30));
		return this.db.prepare(`
			SELECT * FROM inside_jokes
			WHERE owner_id = ? ${includeArchived ? '' : 'AND archived = 0'}
			ORDER BY updated_at DESC LIMIT ?
		`).all(owner, lim);
	}

	deleteInsideJoke(id) {
		return this.db.prepare('DELETE FROM inside_jokes WHERE id = ?').run(String(id)).changes > 0;
	}

	matchInsideJoke({ ownerId = 'user:master', text = '', now = this.now() } = {}) {
		const clean = String(text ?? '').trim().toLowerCase();
		if (!clean) return null;
		const rows = this.db.prepare(`
			SELECT * FROM inside_jokes
			WHERE owner_id = ? AND archived = 0 AND cooldown_until <= ?
			ORDER BY use_count ASC, updated_at DESC LIMIT 30
		`).all(String(ownerId || 'user:master'), now);
		for (const row of rows) {
			const phrase = String(row.phrase || '').trim();
			if (phrase.length < 2) continue;
			if (clean.includes(phrase.toLowerCase())) return row;
			const cues = String(row.meaning || '').split(/[，,、\s]+/).filter((w) => w.length >= 2);
			if (cues.some((c) => clean.includes(c.toLowerCase()))) return row;
		}
		return null;
	}

	noteInsideJokeUsed(id, now = this.now(), cooldownMs = 24 * 3600_000) {
		if (!id) return false;
		const res = this.db.prepare(`
			UPDATE inside_jokes SET use_count = use_count + 1, last_used_at = ?, cooldown_until = ?, updated_at = ?
			WHERE id = ?
		`).run(now, now + Math.max(60_000, Number(cooldownMs) || 0), now, String(id));
		return res.changes > 0;
	}

	// ---- Shared Artifacts ----
	addArtifact({
		ownerId = 'user:master',
		kind = 'moment', // 'music' | 'milestone' | 'coplay' | 'moment' | 'photo' | 'voice_note'
		title,
		detail = '',
		mediaRef = '',
		moodTint = '',
		pinned = false,
		dedupeKey = '',
		dedupeWindowMs = 6 * 3600_000,
		now = this.now()
	} = {}) {
		const cleanTitle = String(title ?? '').trim().slice(0, 120);
		if (!cleanTitle) return { ok: false, error: '物件标题不能为空' };
		const owner = String(ownerId || 'user:master');
		const dk = String(dedupeKey || '').trim().slice(0, 160);
		if (dk) {
			const hit = this.db.prepare(`
				SELECT id FROM shared_artifacts
				WHERE owner_id = ? AND dedupe_key = ? AND created_at >= ?
				ORDER BY created_at DESC LIMIT 1
			`).get(owner, dk, now - Math.max(0, Number(dedupeWindowMs) || 0));
			if (hit) return { ok: true, id: hit.id, deduplicated: true };
		}
		const id = `art_${randomUUID()}`;
		const validKinds = new Set(['music', 'milestone', 'coplay', 'moment', 'photo', 'voice_note']);
		const k = validKinds.has(kind) ? kind : 'moment';
		this.db.prepare(`
			INSERT INTO shared_artifacts (id, owner_id, kind, title, detail, media_ref, mood_tint, pinned, dedupe_key, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			id, owner, k, cleanTitle, String(detail ?? '').trim().slice(0, 300),
			String(mediaRef ?? '').trim().slice(0, 200), String(moodTint ?? '').trim().slice(0, 40),
			pinned ? 1 : 0, dk, now
		);
		return { ok: true, id, kind: k, title: cleanTitle };
	}

	listArtifacts({ ownerId = 'user:master', kind = '', limit = 30 } = {}) {
		const owner = String(ownerId || 'user:master');
		const lim = Math.max(1, Math.min(100, Number(limit) || 30));
		if (kind) {
			return this.db.prepare(`
				SELECT * FROM shared_artifacts WHERE owner_id = ? AND kind = ?
				ORDER BY pinned DESC, created_at DESC LIMIT ?
			`).all(owner, String(kind), lim);
		}
		return this.db.prepare(`
			SELECT * FROM shared_artifacts WHERE owner_id = ?
			ORDER BY pinned DESC, created_at DESC LIMIT ?
		`).all(owner, lim);
	}

	toggleArtifactPin(id) {
		const row = this.db.prepare('SELECT id, pinned FROM shared_artifacts WHERE id = ?').get(String(id));
		if (!row) return null;
		const next = row.pinned ? 0 : 1;
		this.db.prepare('UPDATE shared_artifacts SET pinned = ? WHERE id = ?').run(next, row.id);
		return { ok: true, id: row.id, pinned: Boolean(next) };
	}

	deleteArtifact(id) {
		return withTransaction(this.db, () => {
			const removed = this.db.prepare('DELETE FROM shared_artifacts WHERE id = ? RETURNING owner_id, id').get(String(id));
			if (!removed) return false;
			this.db.prepare('DELETE FROM room_objects WHERE owner_id = ? AND origin_ref = ?').run(removed.owner_id, removed.id);
			this.db.prepare('DELETE FROM growth_milestones WHERE owner_id = ? AND ref_id = ?').run(removed.owner_id, removed.id);
			this.db.prepare(`UPDATE coplay_sessions SET state_json = '{}'
				WHERE owner_id = ? AND status = 'ended'
				AND json_extract(CASE WHEN json_valid(state_json) THEN state_json ELSE '{}' END, '$.artifactId') = ?`)
				.run(removed.owner_id, removed.id);
			return true;
		});
	}

	// ---- Light Co-Play Sessions ----
	startCoplay({ ownerId = 'user:master', channelId = 'dsh:main', gameType = 'turtle_soup', customTopic = '', now = this.now() } = {}) {
		const owner = String(ownerId || 'user:master');
		const cid = String(channelId || 'dsh:main');
		const tpl = COPLAY_TEMPLATES[gameType] || COPLAY_TEMPLATES.turtle_soup;
		this.db.prepare("UPDATE coplay_sessions SET status = 'ended', updated_at = ? WHERE owner_id = ? AND channel_id = ? AND status = 'active'")
			.run(now, owner, cid);
		const id = `play_${randomUUID()}`;
		const state = {
			title: tpl.title,
			topic: String(customTopic || '').trim().slice(0, 80),
			turns: 0,
			notes: []
		};
		this.db.prepare(`
			INSERT INTO coplay_sessions (id, owner_id, channel_id, game_type, state_json, status, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
		`).run(id, owner, cid, tpl.id, JSON.stringify(state), now, now);
		return { ok: true, id, gameType: tpl.id, title: tpl.title, state };
	}

	getActiveCoplay({ ownerId = 'user:master', channelId = '' } = {}) {
		if (channelId) {
			return this.db.prepare("SELECT * FROM coplay_sessions WHERE owner_id = ? AND channel_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1")
				.get(String(ownerId || 'user:master'), String(channelId)) || null;
		}
		return this.db.prepare("SELECT * FROM coplay_sessions WHERE owner_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1")
			.get(String(ownerId || 'user:master')) || null;
	}

	advanceCoplay({ id, userText = '', note = '', replyText = '', now = this.now() } = {}) {
		const row = this.db.prepare("SELECT * FROM coplay_sessions WHERE id = ? AND status = 'active'").get(String(id));
		if (!row) return null;
		let state = {};
		try { state = JSON.parse(row.state_json || '{}'); } catch { state = {}; }
		state.turns = Number(state.turns || 0) + 1;
		if (note || userText) {
			const notes = Array.isArray(state.notes) ? state.notes : [];
			if (row.game_type === 'story_relay' && row.channel_id === 'dsh:main' && !note && replyText) {
				// Keep both voices in the same bounded entry, so eviction never splits a turn.
				notes.push('你：' + excerpt(userText, 56) + ' / 小鱼：' + excerpt(replyText, 56));
			} else {
				notes.push(excerpt(note || userText, 120));
			}
			state.notes = notes.slice(-24);
		}
		this.db.prepare('UPDATE coplay_sessions SET state_json = ?, updated_at = ? WHERE id = ?')
			.run(JSON.stringify(state), now, row.id);
		return { ...row, state };
	}

	endCoplay({ id = '', ownerId = 'user:master', channelId = '', summary = '', saveArtifact = true, now = this.now() } = {}) {
		const row = id
			? this.db.prepare("SELECT * FROM coplay_sessions WHERE id = ? AND status = 'active'").get(String(id))
			: this.getActiveCoplay({ ownerId, channelId });
		if (!row) return { ok: false, error: '没有进行中的轻共玩' };
		this.db.prepare("UPDATE coplay_sessions SET status = 'ended', updated_at = ? WHERE id = ?").run(now, row.id);
		let state = {};
		try { state = JSON.parse(row.state_json || '{}'); } catch { state = {}; }
		let artifact = null;
		if (saveArtifact && (Number(state.turns || 0) > 0 || Boolean(String(summary || '').trim()))) {
			artifact = this.addArtifact({
				ownerId: row.owner_id,
				kind: 'coplay',
				title: `${state.title || row.game_type}${state.topic ? ` · ${state.topic}` : ''}`,
				detail: coplayDetail(state, summary, 300),
				now
			});
			if (artifact?.id) {
				this.db.prepare('UPDATE coplay_sessions SET state_json = ? WHERE id = ?')
					.run(JSON.stringify({ ...state, artifactId: artifact.id }), row.id);
				addRoomObject(this.db, {
					ownerId: row.owner_id,
					kind: 'story',
					title: artifact.title,
					detail: coplayDetail(state, summary, 220),
					originRef: artifact.id,
					placement: 'desk',
					pinned: true,
					now
				});
				recordGrowthMilestone(this.db, {
					ownerId: row.owner_id,
					kind: 'shared_story',
					title: `一起留下了「${artifact.title}」`,
					detail: coplayDetail(state, summary, 180),
					refId: artifact.id,
					now
				});
			}
		}
		return { ok: true, id: row.id, artifact };
	}

	/** 按主题关键词自然重访历史共同作品（如两个月后满月聊起寄居蟹故事）。 */
	findRevisitArtifact({ ownerId = 'user:master', text = '', limit = 20 } = {}) {
		const raw = String(text ?? '').trim().toLowerCase();
		if (!raw || raw.length < 2) return null;
		const rows = this.listArtifacts({ ownerId, limit });
		const stop = new Set(['一起', '玩了', '回合', '我们', '这个', '那个', '今天', '昨天', '两句', '故事', '接龙', '深夜', '海龟']);
		let best = null;
		let bestHits = 0;
		for (const row of rows) {
			const hay = `${row.title || ''} ${row.detail || ''}`.toLowerCase();
			const tokens = hay.split(/[\s，。！？、；：·/「」《》"'()（）-]+/).filter((w) => w.length >= 2 && !stop.has(w));
			const candidates = new Set();
			for (const tok of tokens) {
				candidates.add(tok);
				if (tok.length >= 4) {
					for (let i = 0; i <= tok.length - 2; i += 2) {
						const bi = tok.slice(i, i + 2);
						if (!stop.has(bi)) candidates.add(bi);
					}
				}
			}
			let hits = 0;
			for (const c of candidates) {
				if (raw.includes(c)) hits += 1;
			}
			if (hits > bestHits) {
				bestHits = hits;
				best = row;
			}
		}
		return bestHits >= 1 ? best : null;
	}

	renderContextHint({
		ownerId = 'user:master',
		channelId = '',
		scope = '',
		text = '',
		isFocused = false,
		includeCoplay = true,
		includeInsideJokes = true,
		now = this.now()
	} = {}) {
		if (!this.db || isFocused) return { hint: '', matchedJokeId: '', activeCoplayId: '' };
		const isGroup = scope === 'group' || String(channelId || '').startsWith('group:');
		const parts = [];
		let matchedJokeId = '';
		let activeCoplayId = '';

		if (includeCoplay !== false) {
			const coplay = this.getActiveCoplay({ ownerId, channelId });
			if (coplay) {
				activeCoplayId = coplay.id;
				let state = {};
				try { state = JSON.parse(coplay.state_json || '{}'); } catch { state = {}; }
				if (state.mysteryId && state.surface) {
					parts.push(`[进行中海龟汤：《${state.topic || state.title}》 · 汤面：${state.surface} · 仅主持人可见汤底（严禁一次剧透，逐句按是/不是/无关回应）：${state.truth || ''} · 已给提示：${Number(state.hintsUsed || 0)}/3]`);
				} else {
					const tpl = COPLAY_TEMPLATES[coplay.game_type];
					const tail = Array.isArray(state.notes) && state.notes.length > 0
						? ` 已写内容：${state.notes.slice(-4).join(' / ')}`
						: '';
					parts.push(`[当前轻共玩进行中: ${state.title || coplay.game_type}] ${tpl?.promptHint || ''}${state.topic ? ` 当前主题：${state.topic}` : ''}${tail}`);
				}
			}
		}

		if (includeInsideJokes !== false && !isGroup && ownerId === 'user:master' && text) {
			const joke = this.matchInsideJoke({ ownerId, text, now });
			if (joke) {
				matchedJokeId = joke.id;
				parts.push(`[专属暗号参考] 我们俩有个内部梗「${joke.phrase}」（含义：${joke.meaning || joke.origin_context || '默契暗号'}），自然就顺手接半句，不解释词义。`);
			}
			const revisit = this.findRevisitArtifact({ ownerId, text });
			if (revisit) {
				parts.push(`[共同作品重访] 我们以前一起留下过《${revisit.title}》：${String(revisit.detail || '').slice(0, 120)}。话题正好撞上就自然cue半句，别像念档案。`);
			}
		}

		return { hint: parts.join('\n'), matchedJokeId, activeCoplayId };
	}
}
