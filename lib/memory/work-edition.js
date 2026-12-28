// 三个入口（稿、交接、做法）只解释一次“哪一版”。不能靠更新时间或可见稿数量推移序号。
// 空 ID 代表没有房间作品的普通交接；null 代表无法判定，绝不能退回最新版。
const numerals = '零一二三四五六七八九十';
function ordinal(s) {
	if (/^\d+$/u.test(s)) return Number(s);
	if (s.length === 1) return numerals.indexOf(s);
	const parts = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(s);
	return parts ? (numerals.indexOf(parts[1]) || 1) * 10 + numerals.indexOf(parts[2]) : -1;
}

export function workEditions(db, ownerId, topic, query, now) {
	const text = query.replace(/《[^》]*》/gu, '');
	if (/同名|重名|另一本|别提|别说|先别聊|不用答|不聊|先不聊|只想(?:你)?听|只想说说|就想说说/u.test(text)) return [];
	const rows = db.prepare('SELECT * FROM pursuit_arcs WHERE owner_id = ? AND topic = ? AND started_at <= ? ORDER BY started_at, rowid')
		.all(ownerId, topic, now);
	const refs = [...text.matchAll(/第([零〇一二三四五六七八九十百两\d]+)[版稿]|(?:上+一?|最新|新一?|这|当前|最初|初|首|旧|前一)[版稿]/gu)];
	if (!refs.length) {
		if (/第.{1,5}[稿版]|上次那版|另[一1]?版|别的版本/u.test(text)) return [];
		if (/两版|两稿/u.test(text)) return rows.length === 2 ? rows : [];
		return rows.length ? [rows.at(-1)] : [{ id:'', topic }];
	}
	if (refs.length > 2 || !rows.length) return [];
	const selected = refs.map(([token, number]) => {
		if (number) return rows[ordinal(number)-1];
		if (/^(最初|初|首)/u.test(token)) return rows[0];
		if (/^上/u.test(token)) return rows.at(-1 - token.match(/^上+/u)[0].length);
		if (/^前/u.test(token)) return rows.at(-2);
		if (/^旧/u.test(token)) return rows.length === 2 ? rows[0] : null;
		return rows.at(-1);
	});
	if (selected.some(arc => !arc)) return [];
	return [...new Set(selected)];
}

export function workEditionId(db, ownerId, topic, text, now) {
	const selected = workEditions(db, ownerId, topic, text, now);
	return selected.length === 1 ? selected[0].id : null;
}
