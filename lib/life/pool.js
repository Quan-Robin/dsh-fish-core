/**
 * pool.js —— 根据挂念、喜好与角色日常生成候选；进食由 tick 按体征单独提名。
 */

import { beijingDateParts } from './circadian.js';
import { activePreferences } from '../persona/identity.js';
import { ensurePursuitForInterest, listPursuits, previewNextPursuitStep } from './pursuits.js';

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

const GROUNDED_ROUTINES = [
	{ id: 'routine_water', kind: 'routine', title: '起身倒了杯温水慢吞吞喝', slot: 'hydrate', baseFresh: 0.65, baseEmo: 0.45, tags: ['喝水', '发呆', '休息'] },
	{ id: 'routine_stretch', kind: 'routine', title: '站起来伸了个懒腰活动脖子', slot: 'stretch', baseFresh: 0.60, baseEmo: 0.42, tags: ['伸懒腰', '颈椎', '休息'] },
	{ id: 'routine_window', kind: 'routine', title: '扒拉窗帘看了眼外面天色', slot: 'window', baseFresh: 0.58, baseEmo: 0.50, tags: ['窗外', '天气', '发呆'] },
	{ id: 'routine_music', kind: 'routine', title: '戴上耳机随机播了首老歌', slot: 'music', baseFresh: 0.62, baseEmo: 0.58, tags: ['听歌', '老歌', '歌单'], pastime: true },
	{ id: 'routine_browse', kind: 'routine', title: '随手翻了翻收藏夹里的旧梗图', slot: 'browse', baseFresh: 0.64, baseEmo: 0.56, tags: ['收藏夹', '梗图'], pastime: true },
	{ id: 'routine_supper', kind: 'routine', title: '给夜宵列了两种热汤的搭配', slot: 'supper', baseFresh: 0.52, baseEmo: 0.64, tags: ['夜宵', '热汤'], requiresLike: true, evening: true, limit: '只列了搭配，不代表吃过' },
	{ id: 'routine_cold_drink', kind: 'routine', title: '把做冰饮要用的冰格装满了水', slot: 'cold_drink', baseFresh: 0.53, baseEmo: 0.56, tags: ['冰饮'], requiresLike: true, limit: '还在备冰，不代表喝过' },
	{ id: 'routine_watchlist', kind: 'routine', title: '把想追的番重新排了个先后', slot: 'watchlist', baseFresh: 0.51, baseEmo: 0.63, tags: ['追番', '新番', '番剧'], requiresLike: true, limit: '只有清单，没有观看记录' },
	{ id: 'routine_puzzle', kind: 'routine', title: '把拼图里带直边的几片挑了出来', slot: 'puzzle', baseFresh: 0.55, baseEmo: 0.61, tags: ['拼图'], requiresLike: true, limit: '进度只到挑边块' },
	{ id: 'routine_diary', kind: 'private_log', title: '把今天晃过去的小念头随手记两行', slot: 'journal', baseFresh: 0.52, baseEmo: 0.60, tags: ['日记', '念头', '安静'] },
	{ id: 'routine_nap_eyes', kind: 'routine', title: '靠着椅背闭眼歇了一会儿', slot: 'rest', baseFresh: 0.50, baseEmo: 0.48, tags: ['闭眼', '犯困', '放空'] }
];

function matchesPastime(rt, topic, relevance = null) {
	return (rt.pastime || rt.requiresLike) && rt.tags.some(tag => topic.includes(tag) && (!relevance || relevance(tag) > 0));
}

// 沿用活动池的来源和槽位，只读最近七个生活日。时间戳和生活日都须对得上。
export function recentInterest(db, now, relevance) {
	const prefs = activePreferences(db, now);
	const choices = prefs.filter(p => p.polarity === 'like')
		.map(p => ({ p, score: relevance(p.topic) })).filter(c => c.score > 0)
		.sort((a, b) => b.score - a.score || b.p.strength - a.p.strength);
	if (!choices.length) return null;
	const today = beijingDateParts(now).dayKey;
	const since = beijingDateParts(now - 6 * 86_400_000).dayKey;
	const events = db.prepare(`SELECT day_key, created_at, source, slot, kind,
		(SELECT a.topic FROM pursuit_arcs a WHERE a.owner_id = 'user:master'
			AND a.id = substr(life_events.slot, length('pursuit:') + 1)
			AND life_events.slot = 'pursuit:' || a.id AND life_events.source = 'life:pursuit:' || a.id) AS pursued
		FROM life_events
		WHERE day_key BETWEEN ? AND ? AND witnessed = 1 AND created_at <= ?
		  AND kind IN ('curiosity','routine','pursuit') ORDER BY created_at DESC`)
		.all(since, today, now).filter(e => e.day_key === beijingDateParts(e.created_at).dayKey);
	for (const { p } of choices) {
		// 复合偏好只联想到这次聊到的分项。备冰格不能用作准备热汤的依据。
		const pastimes = GROUNDED_ROUTINES.filter(rt => matchesPastime(rt, p.topic, relevance) &&
			!prefs.some(other => other.polarity === 'dislike' && matchesPastime(rt, other.topic)));
		const moments = [];
		for (const e of events) {
			if (e.created_at < p.updated_at) continue;
			if (e.kind === 'curiosity' && e.source === `db:preference_ledger:${p.id}` && e.slot === `pref:${p.topic}`) {
				moments.push({ day: e.day_key, at: e.created_at, action: '' });
			} else if (e.kind === 'pursuit' && e.pursued === p.topic) {
				moments.push({ day: e.day_key, at: e.created_at, action: `继续推进「${p.topic}」` });
			} else if (e.kind === 'routine') {
				const rt = pastimes.find(r => e.slot === r.slot && e.source === `life_pool:routine:${r.id}`);
				if (rt) moments.push({ day: e.day_key, at: e.created_at, action: rt.title, limit: rt.limit, tags: rt.tags });
			}
		}
		if (moments.length) return { topic: p.topic, strength: p.strength, latest: moments[0], days: new Set(moments.map(m => m.day)).size };
	}
	return null;
}

function computeOverlap(textA, textB) {
	const a = new Set(String(textA || '').split(/[\s，。！？,./-]+/).filter((x) => x.length >= 2));
	const b = new Set(String(textB || '').split(/[\s，。！？,./-]+/).filter((x) => x.length >= 2));
	if (a.size === 0 || b.size === 0) return 0;
	let hit = 0;
	for (const t of a) if (b.has(t)) hit += 1;
	return hit / Math.max(a.size, b.size);
}

/**
 * 按 `0.35*sim + 0.25*openLoop + 0.20*fresh + 0.20*emotion - 0.30*cooldown` 排序。
 */
export function loadWeightedEventPool({
	db = null,
	dayKey = '2026-12-12',
	recentTopic = '',
	drives = {},
	moodPct = 60,
	now = Date.now(),
	limit = 12,
	includePursuits = false
} = {}) {
	const pool = [];
	const recentCooldownTitles = new Set();
	const doneToday = new Set();
	const interests = [];
	let past = [];

	if (db) {
		try {
			const since = now - 3 * 3600_000;
			const recentLife = db.prepare(`
				SELECT day_key, title, slot, created_at FROM life_events
				WHERE day_key IN (?, ?) AND created_at <= ?
				ORDER BY created_at DESC LIMIT 32
			`).all(dayKey, beijingDateParts(since).dayKey, now);
			for (const r of recentLife) {
				if (r.day_key === dayKey && r.slot) doneToday.add(r.slot);
				if (r.created_at < since) continue;
				if (r?.title) recentCooldownTitles.add(String(r.title));
				if (r?.slot) recentCooldownTitles.add(String(r.slot));
			}
		} catch { /* ignore */ }

		try {
			const loops = db.prepare("SELECT id, topic, detail FROM open_loops WHERE owner_id = 'user:master' AND scope = 'private' AND status = 'open' ORDER BY updated_at DESC LIMIT 4").all();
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
			const prefs = activePreferences(db, now);
			// 按出现过的天数算熟悉度，一天内想三次不算惦记了三天。
			past = db.prepare(`SELECT day_key, source, slot, MAX(created_at) AS last_at FROM life_events
				WHERE day_key >= ? AND day_key < ? AND witnessed = 1 AND created_at < ?
				  AND ((kind = 'curiosity' AND source GLOB 'db:preference_ledger:*')
				    OR (kind = 'routine' AND source GLOB 'life_pool:routine:*'))
				GROUP BY day_key, source, slot`)
				.all(beijingDateParts(now - 3 * 86_400_000).dayKey, dayKey, now);
			for (const p of prefs) {
				if (!p?.topic) continue;
				const source = `db:preference_ledger:${p.id}`;
				const repeatedDays = past.filter(e => e.source === source && e.slot === `pref:${p.topic}` && e.last_at >= p.updated_at).length;
				interests.push({ ...p, repeatedDays });
				if (p.polarity !== 'like') continue;
				const title = `走神时又想起了「${String(p.topic).slice(0, 16)}」`;
				pool.push({
					id: `pref_${p.id}`,
					kind: 'curiosity',
					title,
					detail: String(p.reason || p.topic).slice(0, 80),
					slot: `pref:${p.topic}`,
					witnessed: true,
					source,
					sim: Math.max(0.25, computeOverlap(recentTopic, p.topic)),
					openLoop: 0.2,
					fresh: doneToday.has(`pref:${p.topic}`) ? 0.55 : 1 - 0.12 * repeatedDays,
					emotion: clamp01(p.strength),
					cooldown: recentCooldownTitles.has(title) || recentCooldownTitles.has(`pref:${p.topic}`) ? 1.0 : 0.0
				});
			}
		} catch { /* ignore */ }

		if (includePursuits) {
			try {
				const activeArcs = listPursuits(db, { ownerId: 'user:master', includeFinished: false, limit: 3 });
				for (const arc of activeArcs) {
					const step = previewNextPursuitStep(db, arc, { now });
					if (!step) continue;
					const slot = `pursuit:${arc.id}`;
					const cd = (recentCooldownTitles.has(slot) || doneToday.has(slot)) ? 1.0 : 0.0;
					pool.push({
						id: `arc_${arc.id}_${dayKey}`,
						kind: 'pursuit',
						arcId: arc.id,
						topic: arc.topic,
						title: step.title,
						detail: `【${arc.title} · ${Math.round(step.progress)}%】${step.title}`,
						slot,
						witnessed: true,
						source: `life:pursuit:${arc.id}`,
						sim: Math.max(0.42, computeOverlap(recentTopic, `${arc.topic} ${arc.title}`)),
						openLoop: arc.stage === 'friction' ? 0.85 : 0.65,
						fresh: doneToday.has(slot) ? 0.25 : 0.92,
						emotion: arc.reality_mode === 'verified_shared' ? 0.82 : 0.72,
						cooldown: cd
					});
				}
			} catch { /* ignore */ }
		}
	}

	const activePursuitTopics = includePursuits
		? pool.filter((c) => c.kind === 'pursuit' && c.topic).map((c) => String(c.topic))
		: [];
	if (includePursuits && db) {
		const done = db.prepare("SELECT DISTINCT topic FROM pursuit_arcs WHERE owner_id = 'user:master' AND stage = 'completed'").all();
		activePursuitTopics.push(...done.map(r => r.topic));
	}
	const moodFactor = Math.max(0.2, Math.min(0.95, Number(moodPct) / 100));
	const {hour} = beijingDateParts(now);
	for (const rt of GROUNDED_ROUTINES) {
		// 若已有针对该爱好的多阶段自主追求弧，停用静态重复模板（避免连续 14 天挑拼图直边）
		if (rt.requiresLike && activePursuitTopics.some((t) => matchesPastime(rt, t))) continue;
		// 只影响可选消遣，不替角色安排进食、休息，也不把喜好当成真实观看记录。
		const related = interests.filter(p => matchesPastime(rt, p.topic));
		if (related.some(p => p.polarity === 'dislike')) continue;
		const interest = related[0];
		if (rt.requiresLike && !interest) continue;
		if (rt.evening && hour >= 3 && hour < 19) continue;
		const affinity = interest ? clamp01(interest.strength) * (interest.repeatedDays ? 0.20 : 0.06) : 0;
		// 想过的事更容易付诸行动，但刚做过几天就没那么新鲜了。
		const recentDays = interest ? past.filter(e => e.slot === rt.slot && e.source === `life_pool:routine:${rt.id}` && e.last_at >= interest.updated_at).length : 0;
		const cooldown = (recentCooldownTitles.has(rt.title) || recentCooldownTitles.has(rt.slot)) ? 1.0 : 0.0;
		// 睡压持续走高时，不能让同一段休息反复赢得竞争、写成多段经历。
		if (rt.slot === 'rest' && cooldown) continue;
		const reasonText = String(interest?.reason || '').trim();
		const hasDistinctReason = Boolean(reasonText && reasonText !== interest?.topic);
		let reasonBias = 0;
		if (hasDistinctReason) {
			const cueMatch = /(放松|解压|治愈|专注|开心|成就感|安静|舒服|好玩|热闹|解闷|打发时间|怀旧|省心|提神|暖胃|爽|顺手)/u.test(reasonText) ? 0.015 : 0;
			const overlap = Math.min(0.015, computeOverlap(recentTopic, reasonText) * 0.03);
			let hash = 0;
			for (let i = 0; i < reasonText.length; i += 1) hash = (hash * 31 + reasonText.charCodeAt(i)) % 97;
			const detMicro = 0.002 + (hash / 97) * 0.008;
			reasonBias = Math.min(0.04, Number((cueMatch + overlap + detMicro).toFixed(4)));
		}
		const detail = hasDistinctReason ? `${rt.title}（想到${reasonText.slice(0, 32)}）` : rt.title;
		pool.push({
			id: `${rt.id}_${dayKey}`,
			kind: rt.kind,
			title: rt.title,
			detail,
			slot: rt.slot,
			witnessed: true,
			source: `life_pool:routine:${rt.id}`,
			reasonBias,
			...(rt.limit ? { limit: rt.limit } : {}),
			// 日常采用同一基准，不能因为排在数组前面就更相关或多一条挂念。
			// 当天已休息过，之后只在竞争器中按睡压加权，避免疲劳被算两次。
			sim: Math.max(0.335, computeOverlap(recentTopic, rt.tags.join(' ')),
				rt.slot === 'rest' && !doneToday.has(rt.slot) ? clamp01(drives.sleepPressure) : 0),
			openLoop: 0.20,
			fresh: (doneToday.has(rt.slot) ? rt.baseFresh : 1) - 0.04 * Math.min(2, recentDays),
			emotion: clamp01(rt.baseEmo * (0.7 + 0.45 * moodFactor) + affinity),
			cooldown
		});
	}

	const scored = pool
		.map((c) => {
			const score = Number((
				0.35 * clamp01(c.sim) +
				0.25 * clamp01(c.openLoop) +
				0.20 * clamp01(c.fresh) +
				0.20 * clamp01(c.emotion) -
				0.30 * clamp01(c.cooldown) +
				Math.max(0, Math.min(0.04, Number(c.reasonBias) || 0))
			).toFixed(4));
			return { ...c, score: Math.max(0.05, score) };
		})
		.sort((a, b) => b.score - a.score);
	const cap = Math.max(8, Math.min(12, Number(limit) || 12));
	const out = scored.slice(0, cap);
	if (Number(drives.sleepPressure || 0) >= 0.45 && !out.some((c) => c.slot === 'rest')) {
		const restItem = scored.find((c) => c.slot === 'rest');
		if (restItem && out.length > 0) out[out.length - 1] = restItem;
	}
	return out;
}
