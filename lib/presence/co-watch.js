/**
 * co-watch.js —— 显式授权“一起看 B站 / 一起听歌词”共赏引擎（A12）：
 * - 零偷窥零截屏：仅在用户显式传入 B 站 BV 号、视频链接、标题或 LRC 歌词文本后建立共赏会话；
 * - 严格防编造：仅记录标题、UP主/歌手与真实反应节点，绝不伪造自己“亲眼看到画面”；
 * - 仅存 kv_store ('presence.cowatch.active') 并联动 sharedSpace 留档共赏手账。
 */
import { getKv, setKv } from '../memory/db.js';

const COWATCH_KV_KEY = 'presence.cowatch.active';

export function parseBilibiliBvid(input = '') {
	const m = /(BV[0-9A-Za-z]{10})/.exec(String(input || '').trim());
	return m ? m[1] : '';
}

export function parseLyricAnchors(rawLyrics = '') {
	const lines = String(rawLyrics || '').split(/\r?\n/);
	const anchors = [];
	const timeRe = /^\[(\d{1,2}:\d{2}(?:\.\d{1,3})?)\]\s*(.*)$/;
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const m = timeRe.exec(trimmed);
		if (m) {
			const lyric = m[2].trim();
			if (lyric && !/^(ti|ar|al|by|offset):/i.test(m[1])) {
				anchors.push({ time: m[1], line: lyric.slice(0, 120) });
			}
		} else if (!/^\[(?:ti|ar|al|by|offset):/i.test(trimmed)) {
			anchors.push({ time: '', line: trimmed.slice(0, 120) });
		}
		if (anchors.length >= 60) break;
	}
	return anchors;
}

export class CoWatchEngine {
	constructor({ db = null, sharedSpace = null, eventBus = null, fetchImpl = globalThis.fetch, getConfig = () => ({}), now = () => Date.now(), log = () => {} } = {}) {
		this.db = db;
		this.sharedSpace = sharedSpace;
		this.eventBus = eventBus;
		this.fetchImpl = fetchImpl;
		this.getConfig = getConfig;
		this.now = now;
		this.log = log;
		this.active = this.db ? getKv(this.db, COWATCH_KV_KEY, null) : null;
	}

	_persist(ts = this.now()) {
		if (!this.db) return;
		try {
			setKv(this.db, COWATCH_KV_KEY, this.active, ts);
		} catch { /* ignore */ }
	}

	async startVideoSession({ input = '', title = '', notes = '', ownerId = 'user:master', now = this.now() } = {}) {
		const rawInput = String(input || '').trim();
		const bvid = parseBilibiliBvid(rawInput);
		let resolvedTitle = String(title || '').trim();
		let author = '';
		let desc = '';
		let fetchedMeta = false;

		const allowFetch = this.getConfig?.()?.coWatch?.allowBilibiliFetch !== false;
		if (bvid && allowFetch && typeof this.fetchImpl === 'function') {
			try {
				const res = await this.fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
					signal: AbortSignal.timeout(4500),
					headers: { 'user-agent': 'dsh-fish-core/0.4' }
				});
				if (res && res.ok) {
					const json = await res.json();
					const data = json?.data;
					if (data?.title) {
						resolvedTitle = resolvedTitle || String(data.title).trim();
						author = String(data.owner?.name || '').trim();
						desc = String(data.desc || '').replace(/\s+/g, ' ').trim().slice(0, 140);
						fetchedMeta = true;
					}
				}
			} catch (err) {
				this.log('warn', `[fish-core][co-watch] B站公开元数据获取跳过: ${err?.message ?? err}`);
			}
		}

		const finalTitle = resolvedTitle || (bvid ? `B站视频 ${bvid}` : rawInput.slice(0, 80));
		if (!finalTitle) {
			return { ok: false, error: '请填写 B站 BV 号、链接或视频标题' };
		}

		this.active = {
			kind: 'video',
			ownerId: String(ownerId || 'user:master'),
			bvid,
			title: finalTitle.slice(0, 120),
			author: author.slice(0, 60),
			desc,
			fetchedMeta,
			beats: notes ? [{ at: now, progressLabel: '开场', note: String(notes).trim().slice(0, 140) }] : [],
			startedAt: now,
			updatedAt: now
		};
		this._persist(now);
		this.eventBus?.emit?.('ambient', {
			kind: 'cowatch_video',
			ambientTitle: `一起看：${this.active.title}`,
			bvid
		});
		return { ok: true, session: this.active };
	}

	startLyricSession({ title = '', artist = '', lyrics = '', ownerId = 'user:master', now = this.now() } = {}) {
		const cleanTitle = String(title || '').trim().slice(0, 100);
		if (!cleanTitle) {
			return { ok: false, error: '歌曲标题不能为空' };
		}
		const anchors = parseLyricAnchors(lyrics);
		this.active = {
			kind: 'lyrics',
			ownerId: String(ownerId || 'user:master'),
			title: cleanTitle,
			author: String(artist || '').trim().slice(0, 60),
			anchors,
			beats: [],
			startedAt: now,
			updatedAt: now
		};
		this._persist(now);
		this.eventBus?.emit?.('ambient', {
			kind: 'cowatch_lyrics',
			ambientTitle: this.active.author ? `共听歌词：${this.active.author} - ${this.active.title}` : `共听歌词：${this.active.title}`
		});
		return { ok: true, session: this.active };
	}

	addReactionBeat({ note = '', progressLabel = '', saveArtifact = false, ownerId = 'user:master', now = this.now() } = {}) {
		if (!this.active) {
			return { ok: false, error: '当前没有进行中的共赏会话' };
		}
		const cleanNote = String(note || '').trim().slice(0, 160);
		if (!cleanNote) {
			return { ok: false, error: '共赏随手记不能为空' };
		}
		const beat = {
			at: now,
			progressLabel: String(progressLabel || '').trim().slice(0, 32),
			note: cleanNote
		};
		const beats = Array.isArray(this.active.beats) ? this.active.beats : [];
		beats.push(beat);
		this.active.beats = beats.slice(-20);
		this.active.updatedAt = now;
		this._persist(now);

		let artifact = null;
		if (saveArtifact && this.sharedSpace) {
			artifact = this.sharedSpace.addArtifact({
				ownerId: this.active.ownerId || ownerId,
				kind: this.active.kind === 'lyrics' ? 'music' : 'moment',
				title: `共赏瞬记 · ${this.active.title}`,
				detail: `${beat.progressLabel ? `[${beat.progressLabel}] ` : ''}${cleanNote}`,
				now
			});
		}
		return { ok: true, beat, session: this.active, artifact };
	}

	endSession({ summary = '', saveArtifact = true, ownerId = 'user:master', now = this.now() } = {}) {
		if (!this.active) {
			return { ok: false, error: '当前没有进行中的共赏会话' };
		}
		const done = this.active;
		let artifact = null;
		if (saveArtifact && this.sharedSpace) {
			const beatSummary = (done.beats || []).slice(-3).map((b) => b.note).join(' / ');
			artifact = this.sharedSpace.addArtifact({
				ownerId: done.ownerId || ownerId,
				kind: done.kind === 'lyrics' ? 'music' : 'moment',
				title: `${done.kind === 'lyrics' ? '一起听歌' : '一起看'} · ${done.title}`,
				detail: String(summary || beatSummary || (done.author ? `作者/歌手：${done.author}` : '一次安静的共赏时光')).slice(0, 200),
				mediaRef: done.bvid || '',
				now
			});
		}
		this.active = null;
		this._persist(now);
		return { ok: true, ended: done, artifact };
	}

	status() {
		return {
			ok: true,
			enabled: this.getConfig?.()?.coWatch?.enabled !== false,
			active: this.active
		};
	}

	renderContextHint({ scope = 'private', ownerId = 'user:master', isFocused = false, now = this.now(), maxIdleMs = 6 * 3_600_000 } = {}) {
		if (!this.active || this.getConfig?.()?.coWatch?.enabled === false) return '';
		if (scope !== 'private' || ownerId !== 'user:master' || isFocused) return '';
		const a = this.active;
		const lastAct = Number(a.updatedAt || a.startedAt || 0);
		if (lastAct > 0 && now - lastAct > maxIdleMs) return '';
		const head = a.kind === 'lyrics'
			? `一起听歌《${a.title}》${a.author ? ` (${a.author})` : ''}`
			: `一起看《${a.title}》${a.bvid ? ` [${a.bvid}]` : ''}${a.author ? ` · UP主 ${a.author}` : ''}`;
		const anchorSample = Array.isArray(a.anchors) && a.anchors.length > 0
			? ` · 歌词摘录：${a.anchors.slice(0, 3).map((x) => x.line).join(' / ')}`
			: '';
		const latestBeat = Array.isArray(a.beats) && a.beats.length > 0 ? a.beats[a.beats.length - 1] : null;
		const beatFresh = latestBeat && !(Number(latestBeat.at) > 0 && now - Number(latestBeat.at) > 2 * 3_600_000);
		const lastBeat = beatFresh ? ` · 对方刚吐槽：${latestBeat.note}` : '';
		return `[显式共赏锚点 · 只知道标题/简介/歌词/对方刚发来的反应，绝不编造未提及的画面细节] ${head}${anchorSample}${lastBeat}`;
	}
}
