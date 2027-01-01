// 房间里的纸样，不冒充读过的网页、实拍照片或真实观鸟记录。
// 只在同一作品已有的整理机会试一次。独立稿可单独重放，试排稿永不回写习惯或全局生活事件。
import { createHash } from 'node:crypto';
import { getKv, setKv, withTransaction } from '../memory/db.js';

import { workEditions } from '../memory/work-edition.js';

const DAY = 86_400_000;
const key = arc => `companion:${JSON.stringify(arc.owner_id)}:cards:${arc.id}`;
const sheets = {
	reading: {
		own: 'time',
		options: { time: /时间|先后|顺时/u, theme: /主题|题材|桥和桥|同类/u },
		cards: [
			['晨·桥下拾叶', '桥'], ['午·纸船靠岸', '船'], ['暮·灯刚亮', '灯'],
			['夜·桥上听雨', '桥'], ['夜深·船回湾', '船'], ['破晓·灯熄了', '灯']
		].map(([caption, theme], i) => ({ caption, time: i, theme }))
	},
	birdwatching: {
		own: 'shape',
		options: { shape: /轮廓|剪影|外形/u, sound: /声音|叫声|鸟鸣/u },
		cards: ['尖尾·短', '圆尾·短', '叉尾·长', '尖尾·长', '圆尾·双', '叉尾·双']
			.map(caption => ({ caption, shape: caption.split('·')[0], sound: caption.split('·')[1] }))
	},
	photo: {
		own: 'soft',
		options: { sharp: /清楚|锐利|清晰/u, soft: /微糊|模糊|晃动/u },
		// 六条原创灰阶色带，按相邻亮度最大跳变选三条。不是图像识别。
		cards: [[1,2,8,8], [2,3,5,5], [1,8,8,9], [3,4,5,5], [1,2,3,6], [3,8,9,9]]
			.map(levels => ({ caption: levels.join(''), levels }))
	}
};

export function prepareCardSheet(db, arc, now) {
	const sheet = sheets[arc.category];
	if (sheet) setKv(db, key(arc), { cards: sheet.cards }, now);
}

// 输入是材料而不是指令文本；相同排版与证据不足都不计作改变。
export function arrangeCards(cards, by) {
	if (!Array.isArray(cards) || cards.length !== 6 || cards.some(c => !c?.caption)) return null;
	const ids = cards.map((_, i) => i);
	if (by === 'sharp' || by === 'soft') {
		if (cards.some(c => !Array.isArray(c.levels) || c.levels.length < 2 || !c.levels.every(Number.isFinite))) return null;
		const contrast = cards.map(c => Math.max(...c.levels.slice(1).map((v, i) => Math.abs(v - c.levels[i]))));
		const ranked = ids.sort((a, b) => (contrast[b] - contrast[a]) * (by === 'sharp' ? 1 : -1));
		return contrast[ranked[2]] === contrast[ranked[3]] ? null : [ranked.slice(0, 3)];
	}
	if (!['time', 'theme', 'sound', 'shape'].includes(by) || cards.some(c => c[by] == null || c[by] === '')) return null;
	const groups = by === 'time' ? pages(ids.sort((a,b) => cards[a].time - cards[b].time)) :
		[...Map.groupBy(ids, i => cards[i][by]).values()];
	const order = groups.flat();
	if (order.some((i, at) => (cards[i].after || []).some(id => !order.slice(0, at).includes(id)))) return null;
	return groups;
}

const pages = order => [order.slice(0, 2), order.slice(2, 4), order.slice(4, 6)];

// 在原稿上枚举仅有的两种单次交换。不同页时只动一个目标和另一张的邻卡。
export function pairCards(cards, captions) {
	if (!Array.isArray(captions) || captions.length !== 2 || captions[0] === captions[1]) return null;
	const original = arrangeCards(cards, 'time');
	if (!original || new Set(cards.map(c => c.caption)).size !== cards.length) return null;
	const base = original.flat();
	const [a,b] = captions.map(name => base.findIndex(id => cards[id].caption === name));
	if (a < 0 || b < 0) return null;
	if ((a >> 1) === (b >> 1)) return original;
	const choices = [[b, a ^ 1], [a, b ^ 1]].sort(([i,j],[k,l]) => Math.abs(i-j) - Math.abs(k-l));
	for (const [i,j] of choices) {
		if (cards[base[i]].locked || cards[base[j]].locked) continue;
		const trial = base.slice();
		[trial[i], trial[j]] = [base[j], base[i]];
		if (trial.every((id, at) => (cards[id].after || []).every(prev => trial.slice(0, at).includes(prev)))) return pages(trial);
	}
	return null;
}

function proposedPair(cards, text) {
	if (/不要|不能|别|不想|取消|撤回|他说|她说|[?？]|按(?:主题|时间)/u.test(text)) return null;
	if (!/同一页|同页|放(?:在)?一起|排(?:在)?一页/u.test(text)) return null;
	const names = cards.filter(c => text.includes(c.caption)).map(c => c.caption);
	return names.length === 2 ? names : null;
}

export function cardCategoryFor(text) {
	if (/鸟卡|剪影|鸟鸣|尾形|叫声/u.test(text)) return 'birdwatching';
	if (/桥和桥|摘录|散卡|书摘|按(?:主题|时间)(?:来)?排/u.test(text)) return 'reading';
	if (/按(?:声音|轮廓)分/u.test(text)) return 'birdwatching';
	if (/灰阶|色带|(?:锐利|模糊|清晰).{0,4}画面/u.test(text)) return 'photo';
	return '';
}

function direction(sheet, text) {
	if (/[？?]|算了|取消|收回|不是说|没(?:有)?说|别试|不想|(?:他说|她说|听说)/u.test(text)) return '';
	const votes = new Set(), opposed = new Set();
	for (const clause of text.split(/[，,。；;！!]/u)) {
		if (/^\s*(?:剪影|鸟卡|散卡)\s*$/u.test(clause)) continue;
		const [positive, ...negative] = clause.replace(/^(?:剪影|鸟卡)\s*(?=按)/u, '').split(/暂不|不要|而非|别按|不按|不看|不听/u);
		for (const [option, re] of Object.entries(sheet.options)) if (negative.some(part => re.test(part))) opposed.add(option);
		if (/(?:不|别|没|还是|或者|[?？])/u.test(positive)) continue;
		for (const [option, re] of Object.entries(sheet.options)) if (re.test(positive)) votes.add(option);
	}
	const [choice] = votes;
	return votes.size === 1 && !opposed.has(choice) ? choice : '';
}

function liveSource(db, arc, sheet) {
	return sheet?.source && db.prepare(`SELECT 1 FROM pursuit_steps WHERE id = ? AND arc_id = ?
		AND witnessed = 1 AND fork_cause = 'user_suggestion' AND user_input <> '' AND created_at = ?`).get(sheet.source, arc.id, sheet.proposedAt);
}

// 对同一版的多次提议，只能撤还在生效的那一条，不会顺手恢复更早的版本。
export function currentCardSource(db, arc) {
	const sheet = getKv(db, key(arc));
	return liveSource(db, arc, sheet) ? sheet.source : '';
}

function arrangement(category, cards, text) {
	const instruction = text.replace(/《[^》]*》/gu, '');
	const pair = category === 'reading' ? proposedPair(cards, instruction) : null;
	const by = pair ? 'pair' : direction(sheets[category], instruction);
	return !by || (!pair && /同一页|同页/u.test(instruction)) ? null : { by, pair };
}

// 只绑定当版、当次意见和明确的展示窗口。不复制用户原话，不把试做时限当作展示授权。
function marginBinding(arc, source, text, proposedAt, deadline, until) {
	return createHash('sha256').update(JSON.stringify([
		'private:room', arc.owner_id, arc.id, arc.category, source, text, proposedAt, deadline, until
	])).digest('hex');
}

export function queueCardTrial(db, arc, source, text, now, until = 0, marginUntil = 0) {
	const sheet = getKv(db, key(arc));
	if (!sheet || sheet.triedAt || arc.progress >= 74 || !sheets[arc.category]) return false;
	const plan = arrangement(arc.category, sheet.cards, text);
	if (!plan) return false;
	const tonight = Math.floor((now + 8 * 3600_000) / DAY + 1) * DAY - 8 * 3600_000;
	const deadline = Math.min(now + 30 * DAY, /今晚|今夜|今天内|只限今天|今天试/u.test(text) ? tonight : Infinity,
		until > 0 ? until : Infinity);
	if (deadline <= now) return false;
	const draft = { cards: sheet.cards, source, proposedAt: now, ...plan, deadline };
	if (arc.owner_id === 'user:master' && Number.isSafeInteger(marginUntil) && marginUntil > now && marginUntil <= now + 30 * DAY) {
		draft.margin = { until:marginUntil, binding:marginBinding(arc, source, text, now, deadline, marginUntil) };
	}
	setKv(db, key(arc), draft, now);
	return true;
}

// 显式停用即放下未执行的试排。不同于正常重启或切换时钟频率，不动原稿和已完成的版面。
export function releasePendingTrials(db, now) {
	return withTransaction(db, () => {
		const active = db.prepare(`SELECT id, owner_id FROM pursuit_arcs
			WHERE stage IN ('spark','prepare','attempt','friction')`).all();
		for (const arc of active) {
			const sheet = getKv(db, key(arc));
			if (sheet?.source && !sheet.triedAt) setKv(db, key(arc), { cards:sheet.cards }, now);
		}
	});
}

export function runCardTrial(db, arc, stage, now, stepId = '') {
	const sheet = getKv(db, key(arc));
	if (!sheet || sheet.triedAt) return;
	if (stage === 'shelved' || stage === 'pivoted' || stage === 'completed') {
		// 封版前没等到机会，不把完成事件倒算成一次试排。
		db.prepare('DELETE FROM kv WHERE key = ?').run(key(arc));
		return;
	}
	if (arc.stage !== 'friction' || stage !== 'attempt') return;
	const original = arrangeCards(sheet.cards, sheets[arc.category]?.own);
	if (!original) return;
	const result = { cards: sheet.cards, original, triedAt: now };
	if (liveSource(db, arc, sheet) && sheet.proposedAt < now && now < sheet.deadline) {
		const layout = sheet.by === 'pair' ? pairCards(sheet.cards, sheet.pair) : arrangeCards(sheet.cards, sheet.by);
		result.source = sheet.source;
		result.proposedAt = sheet.proposedAt;
		result.status = !layout ? 'constrained' : JSON.stringify(layout) === JSON.stringify(original) ? 'same' : 'changed';
		if (result.status === 'changed') {
			result.layout = layout;
			if (stepId && sheet.margin?.until > now) {
				result.margin = { ...sheet.margin, deadline:sheet.deadline, stepId };
			}
		}
	}
	setKv(db, key(arc), result, now);
}

export function withdrawCardSource(db, arc, source, now) {
	const sheet = getKv(db, key(arc));
	if (sheet?.source !== source) return;
	const { cards, original, triedAt } = sheet;
	setKv(db, key(arc), { cards, original, triedAt }, now);
}

export function readCardEdition(db, arc, now = Date.now()) {
	const sheet = getKv(db, key(arc));
	if (!sheet?.original || !Number.isFinite(sheet.triedAt) || sheet.triedAt > now || ['pivoted','shelved'].includes(arc.stage)) return null;
	const linked = liveSource(db, arc, sheet);
	const layout = (linked && sheet.layout) || sheet.original;
	const status = linked ? sheet.status : 'original';
	const render = groups => groups.map(ids => ids.map(i => sheet.cards[i].caption).join('、')).join(' / ');
	const medium = arc.category === 'photo' ? '灰阶色带' : '散卡';
	const detail = `房间纸样·${medium}：${render(layout)}` +
		(status === 'constrained' ? '（缺少可用依据或顺序冲突，保留原稿）' : '');
	return { status, detail, original: render(sheet.original), triedAt: sheet.triedAt };
}

const partner = (layout, i) => layout.find(page => page.includes(i))?.find(other => other !== i);
const jump = card => Math.max(...card.levels.slice(1).map((n,i) => Math.abs(n - card.levels[i])));

/** 只在主人翻看这一版时临时拼出差分。不能用同名稿、未经见证的试做或旧库缺失的许可来补证。 */
export function readCardMarginDiff(db, arc, {
	ownerId = 'user:master', scope = 'private', groupId = '', workId = arc?.id,
	now = Date.now(), enabled = true, session = 'room'
} = {}) {
	if (!db || typeof arc?.id !== 'string' || !arc.id || workId !== arc.id || scope !== 'private' || groupId !== '' ||
		(arc.scope !== undefined && arc.scope !== scope) || arc.group_id || session !== 'room' ||
		enabled !== true || ownerId !== 'user:master' || arc.owner_id !== ownerId || !Number.isSafeInteger(now)) return null;
	const current = db.prepare(`SELECT a.* FROM pursuit_arcs a JOIN room_objects o ON o.id = a.room_object_id
		AND o.origin_ref = a.id AND o.owner_id = a.owner_id AND o.pinned = 0
		WHERE a.id = ? AND a.owner_id = ? AND a.stage = 'completed' AND a.last_step_at <= ? AND o.created_at <= ?`)
		.get(workId, ownerId, now, now);
	if (!current || current.category !== arc.category || !Object.hasOwn(sheets, current.category)) return null;
	const sheet = getKv(db, key(current));
	if (sheet?.status !== 'changed' || !sheet.margin) return null;
	const { cards, source, triedAt, proposedAt, margin } = sheet;
	const { deadline, until, stepId, binding } = margin;
	if (![proposedAt, triedAt, deadline, until].every(Number.isSafeInteger) ||
		typeof stepId !== 'string' || typeof source !== 'string' || proposedAt < current.started_at ||
		proposedAt >= triedAt || triedAt >= deadline || triedAt >= current.last_step_at || now >= until ||
		until > proposedAt + 30 * DAY || deadline > proposedAt + 30 * DAY) return null;
	const witness = db.prepare(`SELECT u.user_input FROM pursuit_steps u JOIN pursuit_steps s ON s.arc_id = u.arc_id
		JOIN life_events e ON e.source = 'life:pursuit:' || s.arc_id AND e.kind = 'pursuit'
			AND e.witnessed = 1 AND e.created_at = s.created_at AND e.title = s.summary
		WHERE u.arc_id = ? AND u.id = ? AND u.fork_cause = 'user_suggestion' AND u.witnessed = 1 AND u.created_at = ?
			AND s.id = ? AND s.created_at = ? AND s.witnessed = 1 AND s.stage = 'attempt' AND s.fork_cause = 'autonomous'`)
		.get(workId, source, proposedAt, stepId, triedAt);
	const text = witness?.user_input;
	if (!text || binding !== marginBinding(current, source, text, proposedAt, deadline, until)) return null;
	// 重放两种排法。材料损坏、目标不再明确或存盘布局和意见不符时宁可不展示。
	const family = sheets[current.category];
	if (JSON.stringify(cards) !== JSON.stringify(family.cards)) return null;
	const plan = arrangement(current.category, cards, text);
	if (!plan) return null;
	const original = arrangeCards(cards, family.own);
	const next = plan.pair ? pairCards(cards, plan.pair) : arrangeCards(cards, plan.by);
	if (!original || !next || JSON.stringify(original) !== JSON.stringify(sheet.original) ||
		JSON.stringify(next) !== JSON.stringify(sheet.layout)) return null;
	if (current.category === 'photo') {
		const removed = original[0].filter(i => !next[0].includes(i));
		const added = next[0].filter(i => !original[0].includes(i));
		// 只比较入选线两侧的色带，避免挑出最大的反差来夸大影响。
		const pairs = removed.flatMap(i => added.map(j => [cards[i], cards[j]]));
		const delta = ([a,b]) => Math.abs(jump(a) - jump(b));
		if (!pairs.length) return null;
		const [a,b] = pairs.sort((x,y) => delta(x) - delta(y))[0];
		return { type:'contrast', old:a.caption, new:b.caption, oldJump:jump(a), newJump:jump(b) };
	}
	const moved = original.flat().filter(i => partner(original,i) !== partner(next,i));
	if (!moved.length) return null;
	const target = plan.pair ? plan.pair.toSorted((a,b) => text.indexOf(a) - text.indexOf(b)) : null;
	const pivot = target ? cards.findIndex(c => c.caption === target[0]) : moved[0];
	if (!moved.includes(pivot)) return null;
	const before = cards[partner(original,pivot)], after = cards[partner(next,pivot)];
	if (!before || !after || (target && after.caption !== target[1])) return null;
	return { type:'paired', pivot:cards[pivot].caption, old:before.caption, new:after.caption };
}

// 不扫群聊、不按相似兴趣选题、不向别的会话自动续写。只回读这一版能核对的结果。
export function namedCardHint(db, ownerId, text, now) {
	if (!/(?:排|选了|哪[几张两]|卡片|纸样|试过|成品|稿子)/u.test(text) ||
		!/[?？]|怎么|哪[几张两]|给我看|看看|如何|了吗/u.test(text) || /同名|重名|别提|别说|不用答|不聊|谁来|谁负责|怎么标页/u.test(text)) return '';
	const titles = [...text.matchAll(/《([^《》]+)》/gu)].map(m => m[1]);
	if (titles.length > 1) return '';
	const arcs = db.prepare(`SELECT * FROM pursuit_arcs WHERE owner_id = ? AND started_at <= ?
		AND instr(?, topic) > 0 ORDER BY started_at DESC, rowid DESC`).iterate(ownerId, now, text);
	let match = null;
	for (const arc of arcs) {
		const tail = text.slice(text.indexOf(arc.topic) + arc.topic.length);
		if (titles.length ? titles[0] !== arc.topic : !/^(?:$|[，,。！!？?；;\s]|第|上|新版|怎么|的?(?:排|选|卡片|纸样|稿子|成品|散卡)|那几张|试过)/u.test(tail)) continue;
		if (match && match.topic !== arc.topic) return '';
		match ??= arc;
	}
	if (!match) return '';
	const selected = workEditions(db, ownerId, match.topic, text, now);
	const results = [];
	for (const arc of selected) {
		const draft = readCardEdition(db, arc, now);
		if (!draft) return '';
		const attribution = draft.status === 'changed' ? '本版试过对方的建议。' :
			draft.status === 'same' ? '结果与原排法一致。' : '不要归因给对方。';
		const version = selected.length === 2 ? '按提问顺序第' + (results.length + 1) + '份：' : '';
		results.push(`[仅对方点名的《${match.topic}》] ${version}${draft.detail}。${attribution}不是现实见闻。`);
	}
	return results.join('\n');
}
