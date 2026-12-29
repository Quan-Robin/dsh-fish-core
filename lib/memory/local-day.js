import { dateKeyOf } from '../models/router.js';

// 日记与对话日结跟随宿主的夜间调度，不改变使用北京时间的生活时钟和计费。
// 以当地两个午夜为界：[start, end)，夏令时切换日不一定有 24 小时。
export function localDay(dateKey, offset = 0) {
	if (typeof dateKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
	const date = new Date(dateKey + 'T12:00:00');
	if (dateKeyOf(date) !== dateKey) return null;
	date.setDate(date.getDate() + offset);
	const key = dateKeyOf(date);
	const start = date.setHours(0, 0, 0, 0);
	date.setDate(date.getDate() + 1);
	// 某些时区跳过了零点，次日仍须重新找当天的第一个有效时刻。
	return { key, start, end: date.setHours(0, 0, 0, 0) };
}
