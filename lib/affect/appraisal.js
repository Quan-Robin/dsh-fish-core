/**
 * appraisal.js —— 6 变量 OCC 认知评估引擎（零 LLM 高速规则为主 + 可选 LLM JSON 精修）。
 */
import { parseLlmJson } from '../models/llm-caller.js';
import { withoutReportedSpeech } from '../retrieval/segment.js';
import { isIntimateStage, isNegativeStage, isWarmStage } from './relations.js';

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const clampSym = (v) => Math.max(-1, Math.min(1, Number(v) || 0));

const NORM_VIOLATION_RE = /(滚啊?|闭嘴|傻逼|\bsb\b|智障|垃圾|蠢货|神经病|真恶心|讨厌你|别烦我|拉黑)/i;
const PRAISE_RE = /(好可爱|喜欢你|谢谢你|真聪明|真贴心|夸夸|好准|爱你|厉害|佩服)/;
const PASSED_RE = /(?:通过了|(?:考试|面试|笔试|初试|复试|答辩|科目[一二三四]|[四六]级|测试|审核|评审|我|终于|总算)过了)(?=$|[！!啦耶呀啊哇咯~～]|考试|面试|笔试|初试|复试|答辩|科目[一二三四]|[四六]级|测试|审核|评审)|^过了[!！啦耶呀]+$/u;
const ACHIEVEMENT_RE = /(?:拿到.{0,12}(?:录用|offer|奖|证书|资格|名额|第一|冠军|满分)|录用了|(?:中奖|涨薪|升职|上岸|拿第一|搞定|通关|发奖金)(?=了|啦|咯|[!！]|$)|考上了|好消息(?=[!！]|$)|表扬了)/iu;
const UNCERTAIN_NEWS_RE = /(?:没(?!有?(?:想|料)到)|不是|并非|不曾|未能|未通过|未被|未获|不算|差点|差一点|要是|假如|如果|希望|祝你|想要|(?:^|[我也还不好很真只])想(?!到)|争取|打算|等我|听说|据说|好像|可能|会不会|能不能|怎么|是否|难道|[吗么]$|[？?])/u;
const OTHER_SUBJECT_RE = /(?:[你他她]|别人|朋友|同事|同学|室友|群友|对方|有人)[^我]*$/u;

// 报喜需要明确的结果，不能见到“错过了”或“拿到快递”就祝贺。
export function detectUserGoodNews(text) {
	const clauses = withoutReportedSpeech(text).match(/[^，,。！!？?；;\r\n]+[！!？?]*/gu) ?? [];
	return clauses.some(part => {
		const clause = part.trim();
		if (UNCERTAIN_NEWS_RE.test(clause)) return false;
		const result = PASSED_RE.exec(clause) || ACHIEVEMENT_RE.exec(clause);
		return !!result && !OTHER_SUBJECT_RE.test(clause.slice(0, result.index));
	});
}

const DISTRESS_RE = /(委屈|哭了|崩溃|失恋|焦虑|好累|撑不住|挨骂了|被裁|发烧|生病|胃疼)/;
// 本人或分句起头的感受。避开“你难受吗”“我不难过”和“这关好难过”等用法。
export const DISCOMFORT_RE = /(?:(?:^|[，,。！!？?；;…\s])呜{0,8}|我(?:觉得|感觉)?)(?:现在|今天|这会儿|心里|也|突然|真的?|很|特别|好|有点儿?|挺|太|还是|有些){0,4}(?:难受|难过(?!关))(?!吗|么|不难[受过]|[?？])/u;
const SURPRISE_RE = /(突然|竟然|居然|离谱|卧槽|震惊|尊嘟假嘟|不会吧|怎么会)/;
const SELF_REVEAL_RE = /(其实我|老实说|跟你说个事|偷偷告诉你|只有你知道|心里有点|睡不着)/;

export function expressesDistress(text) {
	const own = withoutReportedSpeech(text);
	return DISTRESS_RE.test(own) || DISCOMFORT_RE.test(own);
}

/**
 * 6 维 OCC 评估：
 * - goalRelevance (0..1)
 * - goalCongruence (-1..1)
 * - expectationViolation (0..1)
 * - agency ('other' | 'self' | 'situation')
 * - normViolation (0..1)
 * - controllability (0..1)
 */
export function appraiseEvent({
	text = '',
	signal = {},
	relationStage = 'acquaintance',
	isGroup = false,
	openLoops = [],
	tension = 0
} = {}) {
	const src = withoutReportedSpeech(text).trim();
	const warm = isWarmStage(relationStage);
	const intimate = isIntimateStage(relationStage);
	const negativeRel = isNegativeStage(relationStage);

	let goalRelevance = warm ? 0.55 : 0.35;
	let goalCongruence = 0.05;
	let expectationViolation = SURPRISE_RE.test(src) ? 0.65 : 0.15;
	let agency = 'other';
	let normViolation = NORM_VIOLATION_RE.test(src) ? 0.85 : 0.0;
	let controllability = 0.65;
	let occEmotion = warm ? 'warm' : 'calm';

	const hitLoop = Array.isArray(openLoops) && openLoops.some((l) => l?.topic && src.includes(String(l.topic).slice(0, 4)));
	if (hitLoop) {
		goalRelevance = Math.min(1, goalRelevance + 0.25);
	}

	if (signal?.crisis) {
		goalRelevance = 0.98;
		goalCongruence = -0.85;
		expectationViolation = Math.max(expectationViolation, 0.75);
		agency = 'situation';
		controllability = 0.30;
		occEmotion = 'crisis_calm';
	} else if (signal?.hostile || normViolation >= 0.7) {
		goalRelevance = intimate ? 0.88 : 0.68;
		goalCongruence = -0.78;
		expectationViolation = warm ? 0.80 : 0.45;
		agency = 'other';
		normViolation = Math.max(normViolation, 0.75);
		controllability = isGroup ? 0.45 : 0.55;
		occEmotion = Number(tension) >= 0.45 ? 'alert' : (intimate ? 'pouty' : 'annoyed_light');
	} else if (signal?.distress ?? expressesDistress(text)) {
		goalRelevance = intimate ? 0.90 : 0.65;
		goalCongruence = -0.55;
		agency = 'situation';
		controllability = 0.40;
		occEmotion = intimate ? 'protective' : (warm ? 'caring' : 'empathetic');
	} else if (detectUserGoodNews(text)) {
		goalRelevance = 0.72;
		goalCongruence = 0.80;
		expectationViolation = Math.max(expectationViolation, 0.45);
		agency = 'other';
		controllability = 0.70;
		occEmotion = 'cheerful';
	} else if (signal?.kind === 'praise' || PRAISE_RE.test(src)) {
		goalRelevance = intimate ? 0.82 : 0.66;
		goalCongruence = 0.76;
		agency = 'other';
		controllability = 0.72;
		occEmotion = warm ? 'shy' : 'grateful';
	} else if (SELF_REVEAL_RE.test(src)) {
		goalRelevance = intimate ? 0.85 : 0.62;
		goalCongruence = 0.28;
		agency = 'other';
		controllability = 0.68;
		occEmotion = warm ? 'attentive' : 'curious';
	} else if (negativeRel) {
		goalRelevance = 0.42;
		goalCongruence = -0.15;
		controllability = 0.50;
		occEmotion = 'defensive_mild';
	}

	const groupScale = isGroup ? 0.72 : 1.0;
	const deltas = {
		valence: Number((goalCongruence * goalRelevance * 0.24 * groupScale).toFixed(4)),
		arousal: Number(((expectationViolation * 0.18 + normViolation * 0.14) * groupScale).toFixed(4)),
		dominance: Number((((controllability - 0.5) * 0.18 - normViolation * 0.12 + (goalCongruence > 0.5 ? 0.06 : 0)) * groupScale).toFixed(4)),
		tension: Number((normViolation > 0.5 ? normViolation * 0.22 : (goalCongruence > 0.4 ? -0.05 : 0)).toFixed(4))
	};

	return {
		goalRelevance: Number(clamp01(goalRelevance).toFixed(3)),
		goalCongruence: Number(clampSym(goalCongruence).toFixed(3)),
		expectationViolation: Number(clamp01(expectationViolation).toFixed(3)),
		agency,
		normViolation: Number(clamp01(normViolation).toFixed(3)),
		controllability: Number(clamp01(controllability).toFixed(3)),
		occEmotion,
		deltas
	};
}

export function parseAppraisalJson(raw) {
	const parsed = parseLlmJson(raw);
	if (!parsed || typeof parsed !== 'object') return null;
	const gRel = Number(parsed.goalRelevance ?? parsed.goal_relevance);
	const gCong = Number(parsed.goalCongruence ?? parsed.goal_congruence);
	if (!Number.isFinite(gRel) || !Number.isFinite(gCong)) return null;
	return {
		goalRelevance: clamp01(gRel),
		goalCongruence: clampSym(gCong),
		expectationViolation: clamp01(parsed.expectationViolation ?? parsed.expectation_violation ?? 0.2),
		agency: ['other', 'self', 'situation'].includes(parsed.agency) ? parsed.agency : 'other',
		normViolation: clamp01(parsed.normViolation ?? parsed.norm_violation ?? 0),
		controllability: clamp01(parsed.controllability ?? 0.6),
		occEmotion: String(parsed.occEmotion ?? parsed.emotion ?? 'calm').slice(0, 32)
	};
}
