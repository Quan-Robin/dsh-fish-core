/**
 * appraisal.js —— 6 变量 OCC 认知评估引擎（零 LLM 高速规则为主 + 可选 LLM JSON 精修）。
 */
import { parseLlmJson } from '../models/llm-caller.js';
import { isIntimateStage, isNegativeStage, isWarmStage } from './relations.js';

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const clampSym = (v) => Math.max(-1, Math.min(1, Number(v) || 0));

const NORM_VIOLATION_RE = /(滚啊?|闭嘴|傻逼|\bsb\b|智障|垃圾|蠢货|神经病|真恶心|讨厌你|别烦我|拉黑)/i;
const PRAISE_RE = /(好可爱|喜欢你|谢谢你|真聪明|真贴心|夸夸|好准|爱你|厉害|佩服)/;
const GOOD_NEWS_RE = /(?:过了|拿到了?|录用了?|中奖|涨薪|升职|上岸|考上了|拿第一|搞定了?|好消息|通关了|发奖金)/;
const DISTRESS_RE = /(好难过|委屈|哭了|崩溃|失恋|焦虑|好累|撑不住|挨骂了|被裁|发烧|生病|胃疼|难受)/;
const SURPRISE_RE = /(突然|竟然|居然|离谱|卧槽|震惊|尊嘟假嘟|不会吧|怎么会)/;
const SELF_REVEAL_RE = /(其实我|老实说|跟你说个事|偷偷告诉你|只有你知道|心里有点|睡不着)/;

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
	const src = String(text ?? '').trim();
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
	} else if (signal?.distress || DISTRESS_RE.test(src)) {
		goalRelevance = intimate ? 0.90 : 0.65;
		goalCongruence = -0.55;
		agency = 'situation';
		controllability = 0.40;
		occEmotion = intimate ? 'protective' : (warm ? 'caring' : 'empathetic');
	} else if (GOOD_NEWS_RE.test(src)) {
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
