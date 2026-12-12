/**
 * pool.js —— 加权事件池加载器（8–12 个具真实依据的候选事件 + 强制 witnessed 溯源，绝不空造经历）。
 */

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

const GROUNDED_ROUTINES = [
	{ id: 'routine_water', kind: 'routine', title: '起身倒了杯温水慢吞吞喝', slot: 'hydrate', baseFresh: 0.65, baseEmo: 0.45, tags: ['喝水', '发呆', '休息'] },
	{ id: 'routine_stretch', kind: 'routine', title: '站起来伸了个懒腰活动脖子', slot: 'stretch', baseFresh: 0.60, baseEmo: 0.42, tags: ['伸懒腰', '颈椎', '休息'] },
	{ id: 'routine_window', kind: 'routine', title: '扒拉窗帘看了眼外面天色', slot: 'window', baseFresh: 0.58, baseEmo: 0.50, tags: ['窗外', '天气', '发呆'] },
	{ id: 'routine_snack', kind: 'routine', title: '翻出包小零食边啃边发呆', slot: 'snack', baseFresh: 0.55, baseEmo: 0.52, tags: ['零食', '吃东西'] },
	{ id: 'routine_music', kind: 'routine', title: '戴上耳机随机播了首老歌', slot: 'music', baseFresh: 0.62, baseEmo: 0.58, tags: ['听歌', '歌单', '摸鱼'] },
	{ id: 'routine_browse', kind: 'routine', title: '随手翻了翻收藏夹里的旧梗图', slot: 'browse', baseFresh: 0.64, baseEmo: 0.56, tags: ['收藏夹', '梗图', '摸鱼'] },
	{ id: 'routine_diary', kind: 'private_log', title: '把今天晃过去的小念头随手记两行', slot: 'journal', baseFresh: 0.52, baseEmo: 0.60, tags: ['日记', '念头', '安静'] },
	{ id: 'routine_nap_eyes', kind: 'routine', title: '闭眼趴桌上眯了十分钟放空', slot: 'rest', baseFresh: 0.50, baseEmo: 0.48, tags: ['闭眼', '犯困', '放空'] }
];

function computeOverlap(textA, textB) {
	const a = new Set(String(textA || '').split(/[\s，。！？,./-]+/).filter((x) => x.length >= 2));
	const b = new Set(String(textB || '').split(/[\s，。！？,./-]+/).filter((x) => x.length >= 2));
	if (a.size === 0 || b.size === 0) return 0;
	let hit = 0;
	for (const t of a) if (b.has(t)) hit += 1;
	return hit / Math.max(a.size, b.size);
}

/**
 * 加载 8–12 个有真实依据与溯源的候选动作，按 `0.35*sim + 0.25*openLoop + 0.20*fresh + 0.20*emotion - 0.30*cooldown` 排序。
 */
export function loadWeightedEventPool({
	db = null,
	dayKey = '2026-12-12',
	recentTopic = '',
	drives = {},
	moodPct = 60,
	now = Date.now(),
	limit = 12
} = {}) {
	const pool = [];
	const recentCooldownTitles = new Set();

	if (db) {
		try {
			const recentLife = db.prepare(`
				SELECT title, slot, created_at FROM life_events
				WHERE created_at >= ?
				ORDER BY created_at DESC LIMIT 20
			`).all(now - 3 * 3600_000);
			for (const r of recentLife) {
				if (r?.title) recentCooldownTitles.add(String(r.title));
				if (r?.slot) recentCooldownTitles.add(String(r.slot));
			}
		} catch { /* ignore */ }

		try {
			const loops = db.prepare("SELECT id, topic, detail FROM open_loops WHERE status = 'open' ORDER BY updated_at DESC LIMIT 4").all();
			for (const l of loops) {
				if (!l?.topic) continue;
				const cleanTopic = String(l.topic).replace(/^(?:没弄完[：:]|琢磨着之前提到的「?)+/, '').replace(/」$/, '').trim().slice(0, 18);
				if (!cleanTopic) continue;
				pool.push({
					id: `loop_${l.id}`,
					kind: 'social',
					title: `顺嘴琢磨起「${cleanTopic}」`,
					detail: String(l.detail || '').slice(0, 80),
					slot: `loop:${String(l.id).slice(0, 12)}`,
					witnessed: true,
					source: `db:open_loops:${l.id}`,
					sim: computeOverlap(recentTopic, l.topic),
					openLoop: 1.0,
					fresh: 0.78,
					emotion: Math.max(0.35, Number(drives.social_hunger ?? 0.45)),
					cooldown: recentCooldownTitles.has(`loop:${String(l.id).slice(0, 12)}`) ? 1.0 : 0.0
				});
			}
		} catch { /* ignore */ }

		try {
			const prefs = db.prepare('SELECT id, topic, polarity, reason FROM preference_ledger ORDER BY strength DESC, updated_at DESC LIMIT 4').all();
			for (const p of prefs) {
				if (!p?.topic || p.polarity === 'dislike') continue;
				const title = `按自己的喜好翻了点关于「${String(p.topic).slice(0, 16)}」的东西`;
				pool.push({
					id: `pref_${p.id}`,
					kind: 'curiosity',
					title,
					detail: String(p.reason || p.topic).slice(0, 80),
					slot: `pref:${p.topic}`,
					witnessed: true,
					source: `db:preference_ledger:${p.id}`,
					sim: Math.max(0.25, computeOverlap(recentTopic, p.topic)),
					openLoop: 0.2,
					fresh: 0.75,
					emotion: 0.70,
					cooldown: recentCooldownTitles.has(title) || recentCooldownTitles.has(`pref:${p.topic}`) ? 1.0 : 0.0
				});
			}
		} catch { /* ignore */ }
	}

	const moodFactor = Math.max(0.2, Math.min(0.95, Number(moodPct) / 100));
	for (let i = 0; i < GROUNDED_ROUTINES.length; i++) {
		const rt = GROUNDED_ROUTINES[i];
		if (pool.length >= 12) break;
		const cooldown = (recentCooldownTitles.has(rt.title) || recentCooldownTitles.has(rt.slot)) ? 1.0 : 0.0;
		pool.push({
			id: `${rt.id}_${dayKey}`,
			kind: rt.kind,
			title: rt.title,
			detail: rt.title,
			slot: rt.slot,
			witnessed: true,
			source: `life_pool:routine:${rt.id}`,
			sim: Math.max(i < 2 ? 0.68 : 0.22, computeOverlap(recentTopic, rt.tags.join(' '))),
			openLoop: i === 0 ? 0.55 : 0.15,
			fresh: rt.baseFresh,
			emotion: clamp01(rt.baseEmo * (0.7 + 0.45 * moodFactor)),
			cooldown
		});
	}

	return pool
		.map((c) => {
			const score = Number((
				0.35 * clamp01(c.sim) +
				0.25 * clamp01(c.openLoop) +
				0.20 * clamp01(c.fresh) +
				0.20 * clamp01(c.emotion) -
				0.30 * clamp01(c.cooldown)
			).toFixed(4));
			return { ...c, score: Math.max(0.05, score) };
		})
		.sort((a, b) => b.score - a.score)
		.slice(0, Math.max(8, Math.min(12, Number(limit) || 12)));
}
