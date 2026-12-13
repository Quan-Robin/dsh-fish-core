/**
 * segment.js —— 中文分词 (Intl.Segmenter)、停用词、单字降权、Cue 抽取与时间意图识别。
 */

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });

// “我对朋友说”仍是本人。释义追问只接受配对引号，口语归属另要求明确的第三人称主语。
const SPEAKER = /(?<![跟对向和给问]|告诉|我的?)(?:(?:我的?)?(?:朋友|同事|同学|室友|群友)|他们|她们|他|她|别人|对方|有人)(?:刚才|刚刚|刚)?/u;
const QUOTE = /(?:说|问)(?:过|了)?(?:我)?[：:\t 　]*(?:“[^“”\r\n]*”|「[^「」\r\n]*」|『[^『』\r\n]*』|‘[^‘’\r\n]*’|"[^"\r\n]*")/u;
const REPORTED = new RegExp(SPEAKER.source + QUOTE.source, 'gu');
const INDIRECT = /说[：:\t 　]*[他她][^，,。！？!?；;\r\n]+/u;
const REPORT_CLAUSE = new RegExp(`${SPEAKER.source}(?:${QUOTE.source}|(${INDIRECT.source}))`, 'gu');

export function withoutReportedSpeech(text) {
	const raw = String(text ?? '');
	return raw.replace(REPORT_CLAUSE, (match, indirect, offset) => {
		// 无引号时不越过分句边界，不剥离可能混入的本人、禁令或残缺引号。
		if (indirect && /[我咱你别勿“”「」『』‘’"]|不[要许用准]/u.test(indirect)) return match;
		// 不能把引语两端的半句话拼成一个新词。
		const end = offset + match.length;
		return offset && end < raw.length && !/[，,。！？!?；;\s]/u.test(raw[offset - 1] + raw[end]) ? '，' : '';
	});
}

export const TERM_QUESTION_RE = /(?:什么梗|啥梗|什么意思|啥意思|怎么接|什么出处|什么来历|什么来头)/u;

// 区分“朋友问了什么”和“我问朋友说的词”。只接受指向单个、紧邻的短词的追问。
export function reportedTermQuestion(text) {
	const raw = String(text ?? '');
	const reports = [...raw.matchAll(REPORTED)];
	if (reports.length !== 1) return '';
	const [report] = reports;
	const tail = raw.slice(report.index + report[0].length);
	const question = tail.replace(/^[，,。\s]*(?:[这那]个?)?是?/u, '').replace(/[啊呀呢吗？?。！!~～\s]+$/u, '');
	if (!question || TERM_QUESTION_RE.exec(question)?.[0] !== question) return '';
	return /[“「『‘"]([\p{Script=Han}A-Za-z0-9·]{2,12})[”」』’"]$/u.exec(report[0])?.[1] || '';
}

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
	'多少', '几个', '咋样', '如何', '说的', '讲的',
	'说', '讲', '聊', '问', '看', '提', '记', '记得', '忘', '忘记', '去', '来',
	'想', '要', '做', '吃', '喝', '买', '给', '好', '大', '小', '多', '少', '新', '老',
	'干嘛', '干啥', '什么事', '说过', '聊过', '讲过', '提到'
]);

/** 滚动时间窗：时间表达 → 向前追溯天数。 */
export const ROLLING_INTENT_DAYS = new Map([
	['刚才', 1], ['刚刚', 1], ['刚刚才', 1], ['方才', 1], ['刚', 1],
	['今天', 1], ['昨晚', 2], ['昨天', 2],
	['上次', 3], ['上回', 3], ['最近', 3], ['近期', 3], ['这几天', 4]
]);

/** 对文本做 BM25 分词并附带词权重（单汉字按 0.35 降权，≥3字中文复合词补发 2-gram 子串解决切词不一致）。 */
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
		if (/^[\u4e00-\u9fff]{3,8}$/.test(term)) {
			for (let i = 0; i <= term.length - 2; i += 1) {
				const bg = term.slice(i, i + 2);
				if (!STOPWORDS.has(bg)) {
					out.push({ term: bg, weight: 0.5 });
				}
			}
		}
	}
	return out;
}

/** 抽取可用于 Cue 表精确/部分匹配的实词（保留有意义的中文单字名词，如猫/药/茶）。 */
export function extractCues(text, maxCues = 16) {
	const seen = new Set();
	const out = [];
	for (const { term } of tokenizeForBm25(text)) {
		if (EMPTY_QUERY_TERMS.has(term) || GENERIC_QUERY_TERMS.has(term)) continue;
		const isSingleCjkNoun = /^[\u4e00-\u9fff]$/.test(term);
		if (term.length < 2 && !/^\d+$/.test(term) && !isSingleCjkNoun) continue;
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
