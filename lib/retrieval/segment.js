/**
 * segment.js —— 中文分词 (Intl.Segmenter)、停用词、单字降权、Cue 抽取与时间意图识别。
 */

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });

export const CHAR_WEIGHT = 0.35;

export const STOPWORDS = new Set([
	'的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '哈', '哇', '嘛', '么',
	'是', '在', '有', '和', '与', '或', '也', '都', '就', '才', '还', '很', '更',
	'我', '你', '他', '她', '它', '我们', '你们', '他们', '自己', '这', '那',
	'一个', '一些', '一下', '一点', '可以', '可能', '因为', '所以', '如果', '但是',
	'然后', '而且', '或者', '已经', '现在', '时候', '事情', '觉得', '感觉'
]);

/** 问句空词：不作为时间意图的内容匹配词。 */
export const EMPTY_QUERY_TERMS = new Set([
	'什么', '怎么', '怎样', '咋', '啥', '哪个', '哪些', '为什么', '为啥'
]);

/** 泛指代词与泛动词：不凭它们把无关记忆提升上来。 */
export const GENERIC_QUERY_TERMS = new Set([
	'那个', '这个', '这些', '那些', '这样', '那样', '这么', '那么',
	'干', '弄', '事', '东西', '会儿', '谁', '谁的', '哪儿', '哪', '哪里',
	'多少', '几个', '咋样', '如何', '说的', '讲的'
]);

/** 滚动时间窗：时间表达 → 向前追溯天数。 */
export const ROLLING_INTENT_DAYS = new Map([
	['刚才', 1], ['刚刚', 1], ['刚刚才', 1], ['方才', 1], ['刚', 1],
	['今天', 1], ['昨晚', 2], ['昨天', 2],
	['上次', 3], ['上回', 3], ['最近', 3], ['近期', 3], ['这几天', 4]
]);

/** 对文本做 BM25 分词并附带词权重（单汉字按 0.35 降权）。 */
export function tokenizeForBm25(text) {
	const out = [];
	const src = String(text ?? '').trim();
	if (!src) return out;
	for (const seg of segmenter.segment(src)) {
		if (!seg.isWordLike) continue;
		const term = seg.segment.toLowerCase().trim();
		if (!term || STOPWORDS.has(term)) continue;
		const isSingleCjk = /^[\u4e00-\u9fff]$/.test(term);
		out.push({
			term,
			weight: isSingleCjk ? CHAR_WEIGHT : 1.0
		});
	}
	return out;
}

/** 抽取可用于 Cue 表精确/部分匹配的实词。 */
export function extractCues(text, maxCues = 16) {
	const seen = new Set();
	const out = [];
	for (const { term } of tokenizeForBm25(text)) {
		if (EMPTY_QUERY_TERMS.has(term) || GENERIC_QUERY_TERMS.has(term)) continue;
		if (term.length < 2 && !/^\d+$/.test(term)) continue;
		if (seen.has(term)) continue;
		seen.add(term);
		out.push(term);
		if (out.length >= maxCues) break;
	}
	return out;
}

/** 识别查询中是否带有近期时间意图，并返回核心非空泛词项。 */
export function detectTemporalIntent(query) {
	const src = String(query ?? '');
	let days = 0;
	for (const [phrase, d] of ROLLING_INTENT_DAYS.entries()) {
		if (src.includes(phrase) && d > days) days = d;
	}
	if (days === 0) return { hasIntent: false, days: 0, coreTerms: [] };

	const coreTerms = [];
	const seen = new Set();
	for (const { term } of tokenizeForBm25(src)) {
		if (ROLLING_INTENT_DAYS.has(term)) continue;
		if (EMPTY_QUERY_TERMS.has(term) || GENERIC_QUERY_TERMS.has(term)) continue;
		if (seen.has(term)) continue;
		seen.add(term);
		coreTerms.push(term);
	}
	// 长文本段落不走时间意图重排，避免误伤
	if (coreTerms.length > 12) return { hasIntent: false, days: 0, coreTerms: [] };
	return { hasIntent: true, days, coreTerms };
}
