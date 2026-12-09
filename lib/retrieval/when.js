/**
 * when.js —— 零依赖确定性中文时间表达解析器（UTC+8，软过滤用）。
 *
 * 覆盖：绝对日期、月日、月+旬、相对天数/周、星期/礼拜；绝不抛异常，失败返回 matched=false。
 */

const DAY_MS = 86_400_000;
const BJ_OFFSET_MS = 8 * 3600_000;

const CN_DIGITS = Object.freeze({
	零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10
});

/** 解析简明中文数字或阿拉伯数字（支持 1-99 及 星期日/天 -> 7）。 */
export function cn2int(raw) {
	const s = String(raw ?? '').trim();
	if (!s) return NaN;
	if (/^\d+$/.test(s)) return Number(s);
	if (s === '日' || s === '天') return 7;
	if (s.length === 1 && s in CN_DIGITS) return CN_DIGITS[s];
	if (s.startsWith('十')) {
		const ones = s.slice(1);
		if (!ones) return 10;
		return ones in CN_DIGITS ? 10 + CN_DIGITS[ones] : NaN;
	}
	const tenIdx = s.indexOf('十');
	if (tenIdx > 0) {
		const tens = CN_DIGITS[s[0]];
		const onesStr = s.slice(tenIdx + 1);
		const ones = onesStr ? CN_DIGITS[onesStr] : 0;
		if (tens !== undefined && ones !== undefined) return tens * 10 + ones;
	}
	return NaN;
}

function toBjParts(ts) {
	const d = new Date(Number(ts) + BJ_OFFSET_MS);
	return {
		year: d.getUTCFullYear(),
		month: d.getUTCMonth() + 1,
		day: d.getUTCDate(),
		dow: d.getUTCDay() === 0 ? 7 : d.getUTCDay() // Monday=1 .. Sunday=7
	};
}

function bjDayRange(year, month, day) {
	const pad = (n) => String(n).padStart(2, '0');
	const start = new Date(`${year}-${pad(month)}-${pad(day)}T00:00:00+08:00`).getTime();
	if (!Number.isFinite(start)) return null;
	return { startTs: start, endTs: start + DAY_MS - 1 };
}

function daysInMonth(year, month) {
	return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function addMonths(year, month, delta) {
	const total = (year * 12 + (month - 1)) + delta;
	const y = Math.floor(total / 12);
	const m = ((total % 12) + 12) % 12 + 1;
	return { year: y, month: m };
}

/**
 * 解析文本中的中文时间指代，返回 UTC+8 毫秒区间 `{ matched, startTs, endTs, label, source }`。
 */
export function parseWhen(text, now = Date.now()) {
	const src = String(text ?? '').trim();
	const empty = { matched: false, startTs: 0, endTs: 0, label: '', source: '' };
	if (!src) return empty;

	const bj = toBjParts(now);

	// 1. 绝对日期 YYYY-MM-DD / YYYY/M/D / YYYY年M月D日
	const absM = /(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})[日号]?/.exec(src);
	if (absM) {
		const y = Number(absM[1]);
		const m = Number(absM[2]);
		const d = Number(absM[3]);
		if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
			const r = bjDayRange(y, m, d);
			if (r) return { matched: true, ...r, label: absM[0], source: 'absolute_date' };
		}
	}

	// 2. 月日 M月D日 / M月D号
	const mdM = /(\d{1,2})月(\d{1,2})[日号]/.exec(src);
	if (mdM) {
		const m = Number(mdM[1]);
		const d = Number(mdM[2]);
		if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
			let y = bj.year;
			if (m > bj.month + 1) y -= 1; // 跨年回望去年月份
			const r = bjDayRange(y, m, d);
			if (r) return { matched: true, ...r, label: mdM[0], source: 'month_day' };
		}
	}

	// 3. 相对天数（今天 / 昨天 / 前天 / 大前天 / N天前 / 前两天 / 前几天）
	if (/(?:^|[^\d])大前天/.test(src)) {
		const base = bjDayRange(bj.year, bj.month, bj.day);
		return { matched: true, startTs: base.startTs - 3 * DAY_MS, endTs: base.endTs - 3 * DAY_MS, label: '大前天', source: 'relative_day' };
	}
	if (/前天/.test(src)) {
		const base = bjDayRange(bj.year, bj.month, bj.day);
		return { matched: true, startTs: base.startTs - 2 * DAY_MS, endTs: base.endTs - 2 * DAY_MS, label: '前天', source: 'relative_day' };
	}
	if (/昨天|昨晚|昨儿/.test(src)) {
		const base = bjDayRange(bj.year, bj.month, bj.day);
		return { matched: true, startTs: base.startTs - DAY_MS, endTs: base.endTs - DAY_MS, label: '昨天', source: 'relative_day' };
	}
	if (/今天|今晚|今早|刚才是说今天/.test(src)) {
		const base = bjDayRange(bj.year, bj.month, bj.day);
		return { matched: true, startTs: base.startTs, endTs: base.endTs, label: '今天', source: 'relative_day' };
	}
	const daysAgoM = /([0-9一二两三四五六七八九十]+)\s*天前/.exec(src);
	if (daysAgoM) {
		const n = cn2int(daysAgoM[1]);
		if (Number.isFinite(n) && n >= 0 && n <= 365) {
			const base = bjDayRange(bj.year, bj.month, bj.day);
			return {
				matched: true,
				startTs: base.startTs - (n + 1) * DAY_MS,
				endTs: base.endTs - Math.max(0, n - 1) * DAY_MS,
				label: daysAgoM[0],
				source: 'days_ago'
			};
		}
	}
	if (/前两天|前几天|这几天|最近几天/.test(src)) {
		const base = bjDayRange(bj.year, bj.month, bj.day);
		return { matched: true, startTs: base.startTs - 5 * DAY_MS, endTs: base.endTs, label: '前几天', source: 'recent_days' };
	}

	// 4. 星期 / 礼拜 / 周（上上周X / 上周X / 这周X / 本周X / 上礼拜X / 这礼拜X）
	const wkFullM = /(上上周|上上礼拜|上周|上礼拜|上星期|这周|这礼拜|这星期|本周)(?:星期|礼拜|周)?([1-7一二三四五六日天])/.exec(src);
	if (wkFullM) {
		const prefix = wkFullM[1];
		const wd = cn2int(wkFullM[2]);
		if (wd >= 1 && wd <= 7) {
			const weekOffset = prefix.startsWith('上上') ? -2 : prefix.startsWith('上') ? -1 : 0;
			const todayStart = bjDayRange(bj.year, bj.month, bj.day).startTs;
			const mondayStart = todayStart - (bj.dow - 1) * DAY_MS + weekOffset * 7 * DAY_MS;
			const targetStart = mondayStart + (wd - 1) * DAY_MS;
			return { matched: true, startTs: targetStart, endTs: targetStart + DAY_MS - 1, label: wkFullM[0], source: 'weekday' };
		}
	}

	// 5. 月份 + 旬（上个月初/中旬/底 / 本月初/中旬/底 / 这个月 / N月上旬/中旬/底）
	const absMonthDecM = /(\d{1,2})月(初|上旬|中旬|下旬|底)/.exec(src);
	if (absMonthDecM) {
		const m = Number(absMonthDecM[1]);
		if (m >= 1 && m <= 12) {
			let y = bj.year;
			if (m > bj.month + 1) y -= 1;
			const dim = daysInMonth(y, m);
			const part = absMonthDecM[2];
			let dStart = 1;
			let dEnd = dim;
			if (part === '初' || part === '上旬') { dStart = 1; dEnd = 10; }
			else if (part === '中旬') { dStart = 11; dEnd = 20; }
			else if (part === '下旬' || part === '底') { dStart = 21; dEnd = dim; }
			const r1 = bjDayRange(y, m, dStart);
			const r2 = bjDayRange(y, m, dEnd);
			if (r1 && r2) {
				return { matched: true, startTs: r1.startTs, endTs: r2.endTs, label: absMonthDecM[0], source: 'abs_month_decade' };
			}
		}
	}
	const mDecM = /(上个月|上月|这个月|本月)(初|上旬|中旬|下旬|底)?/.exec(src);
	if (mDecM) {
		const delta = (mDecM[1] === '上个月' || mDecM[1] === '上月') ? -1 : 0;
		const ym = addMonths(bj.year, bj.month, delta);
		const dim = daysInMonth(ym.year, ym.month);
		let dStart = 1;
		let dEnd = dim;
		const part = mDecM[2] || '';
		if (part === '初' || part === '上旬') {
			dStart = 1;
			dEnd = 10;
		} else if (part === '中旬') {
			dStart = 11;
			dEnd = 20;
		} else if (part === '下旬' || part === '底') {
			dStart = 21;
			dEnd = dim;
		}
		const r1 = bjDayRange(ym.year, ym.month, dStart);
		const r2 = bjDayRange(ym.year, ym.month, dEnd);
		if (r1 && r2) {
			return { matched: true, startTs: r1.startTs, endTs: r2.endTs, label: mDecM[0], source: 'month_decade' };
		}
	}

	// 6. 上周 / 上上周 / 这周 / 前几周（无具体星期）
	const wholeWeekM = /(上上周|上周|这周|本周|前几周|最近几周)/.exec(src);
	if (wholeWeekM) {
		const prefix = wholeWeekM[1];
		const weekOffset = (prefix === '上上周' || prefix === '前几周') ? -2 : prefix === '上周' ? -1 : 0;
		const spanDays = (prefix === '前几周' || prefix === '最近几周') ? 14 : 7;
		const todayStart = bjDayRange(bj.year, bj.month, bj.day).startTs;
		const mondayStart = todayStart - (bj.dow - 1) * DAY_MS + weekOffset * 7 * DAY_MS;
		return { matched: true, startTs: mondayStart, endTs: mondayStart + spanDays * DAY_MS - 1, label: prefix, source: 'whole_week' };
	}

	return empty;
}
