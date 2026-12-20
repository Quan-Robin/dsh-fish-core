/**
 * pragmatics.js —— 细腻语气状态（8 态映射）、简繁/双语自适应与可读性切换。
 */

import { isDistantStage, isIntimateStage } from '../affect/relations.js';

export const TONE_STATES = Object.freeze({
	'撒娇': '撒娇',
	'敷衍': '敷衍',
	'认真': '认真',
	'损': '损',
	'困': '困',
	'冷': '冷',
	'兴奋': '兴奋',
	'心虚': '心虚'
});

const TONE_DIRECTIVES = Object.freeze({
	'撒娇': '语气软一点带点亲近依赖感，像熟人撒个小娇，别油腻也别端着。',
	'敷衍': '随口哼哼接个轻球，像懒得动脑时的随性短回，点到为止。',
	'认真': '收起玩笑和梗，认真平实把这件事聊清楚，先安稳接住再说话。',
	'损': '熟人之间的轻度互损调侃，有来有回带点机灵，绝不带刺伤人。',
	'困': '深夜或低精力感，语速慢、短句带点困倦随性，像半夜摸手机回消息。',
	'冷': '保持适度克制距离，少用感叹和过分热情词汇，话少留白。',
	'兴奋': '情绪亮起来、带点分享欲和细节劲儿，但别强行刷一排感叹号。',
	'心虚': '有点理亏或接不太上时先打个小哈哈或坦白露怯，别硬装懂。'
});

// 高频明显繁体汉字（仅作脚本/语言识别，不把简体常用字误判为繁体）
const DISTINCT_TRAD_RE = /[這為們說話時間學習應該對沒個點問題車書頭體機開關實業發現經義張師長東風無雲電樂買賣寫讀認識請讓給誰處還進過這裏哪兒]/g;
const SIMP_HINT_RE = /[这为们说话时间学习应该对没个点问题车书头体机开关实业发现经义张师长东风无云电乐买卖写读认识请让给谁处还进过这里哪儿]/g;
const EN_WORD_RE = /\b[a-zA-Z]{2,20}\b/g;
const CJK_RE = /[\u4E00-\u9FFF]/g;

/** 根据情绪、张力、关系阶段与时段计算 8 态细腻语气。 */
export function computeToneState({
	affectState = {},
	relationStage = 'acquaintance',
	scene = 'casual_chat',
	noPlay = false,
	tension = 0
} = {}) {
	const v = Number(affectState.valence ?? 0.25);
	const a = Number(affectState.arousal ?? 0.45);
	const energy = Number(affectState.energy ?? 0.65);
	const isDistressed = affectState.distress === true || Number(affectState.distress) >= 0.45;
	const crisis = Boolean(affectState.crisis);
	const period = String(affectState.period || 'day');
	const emo = String(affectState.emotion || 'calm');
	const t = Math.max(Number(tension) || 0, Number(affectState.tension) || 0);

	// 安全硬门：危机/安抚/实用求助/冲突修复永远进「认真」，不许「损」「敷衍」「撒娇」
	if (crisis || isDistressed || noPlay || scene === 'emotional_support' || scene === 'practical_help' || scene === 'conflict_repair') {
		return { tone: TONE_STATES['认真'], directive: TONE_DIRECTIVES['认真'] };
	}

	let tone = TONE_STATES['认真'];
	if (t >= 0.35 || ['withdrawn', 'alert', 'annoyed_light', 'pouty'].includes(emo)) {
		tone = TONE_STATES['冷'];
	} else if ((period === 'late_night' && energy < 0.55) || emo === 'sleepy') {
		tone = TONE_STATES['困'];
	} else if (['shy', 'awkward', 'touched'].includes(emo)) {
		tone = TONE_STATES['心虚'];
	} else if ((v >= 0.50 && a >= 0.58) || (['cheerful', 'energetic'].includes(emo) && v >= 0.42)) {
		tone = TONE_STATES['兴奋'];
	} else if (!isDistantStage(relationStage) && relationStage !== 'guarded' && ['teasing', 'amused', 'mischievous', 'playful'].includes(emo)) {
		tone = TONE_STATES['损'];
	} else if (isIntimateStage(relationStage) && (emo === 'affectionate' || (v >= 0.38 && energy >= 0.55))) {
		tone = TONE_STATES['撒娇'];
	} else if ((energy < 0.35 || ['lazy', 'bored'].includes(emo)) && v >= 0.10 && scene === 'casual_chat') {
		tone = TONE_STATES['敷衍'];
	} else if (isDistantStage(relationStage) || relationStage === 'guarded') {
		tone = TONE_STATES['冷'];
	} else {
		tone = TONE_STATES['认真'];
	}

	return {
		tone,
		directive: TONE_DIRECTIVES[tone] || TONE_DIRECTIVES['认真']
	};
}

/** 识别输入文本的语言与简繁习惯，防止繁体对话或中英混用触发误报。 */
export function detectLanguageProfile(text = '') {
	const raw = String(text ?? '').trim();
	if (!raw) return { script: 'zh-hans', hasTraditional: false, enWords: 0, cjkChars: 0, directive: '' };
	const tradCount = (raw.match(DISTINCT_TRAD_RE) || []).length;
	const simpCount = (raw.match(SIMP_HINT_RE) || []).length;
	const enMatches = raw.match(EN_WORD_RE) || [];
	const cjkCount = (raw.match(CJK_RE) || []).length;

	if (cjkCount === 0 && enMatches.length >= 2) {
		return {
			script: 'en',
			hasTraditional: false,
			enWords: enMatches.length,
			cjkChars: 0,
			directive: '对方这轮纯英文，顺手用自然口语英文接话即可，别切回翻译腔中文。'
		};
	}
	if (tradCount > 0 && tradCount >= simpCount) {
		return {
			script: 'zh-hant',
			hasTraditional: true,
			enWords: enMatches.length,
			cjkChars: cjkCount,
			directive: '对方使用繁體中文，自然顺着繁體书写呼应即可。'
		};
	}
	if (enMatches.length >= 3 && cjkCount >= 2) {
		return {
			script: 'mixed',
			hasTraditional: false,
			enWords: enMatches.length,
			cjkChars: cjkCount,
			directive: ''
		};
	}
	return {
		script: 'zh-hans',
		hasTraditional: false,
		enWords: enMatches.length,
		cjkChars: cjkCount,
		directive: ''
	};
}

/** 根据配置输出可读性护栏提示（standard | clear | voice_friendly）。 */
export function buildReadabilityDirective(mode = 'standard') {
	const m = String(mode || 'standard').trim();
	if (m === 'clear') {
		return '表达尽量清晰好读、断句利落，少用生僻字母缩写或绕弯黑话。';
	}
	if (m === 'voice_friendly') {
		return '像语音口述那样自然顺耳，避免颜文字、星号括弧动作与复杂排版符号。';
	}
	return '';
}

/** H2: 多模态语用去解说微引导（仅在含图片/表情/转发/语音时注入 1-2 行 L2）。 */
export function buildMultimodalPragmaticHint({
	hasImages = false,
	imageKinds = [],
	hasForwards = false,
	forwardNodes = 0,
	hasVoiceIn = false,
	preferVoiceOut = false
} = {}) {
	const parts = [];
	const hasVideo = Array.isArray(imageKinds) && imageKinds.includes('video');
	if (hasVideo) parts.push('视频只按本轮实际附上的抽帧接话，没附帧就说没看到，不猜声音和镜头之间的事。');
	if (hasImages && (!hasVideo || imageKinds.includes('image') || imageKinds.includes('sticker'))) {
		const isSticker = Array.isArray(imageKinds) && imageKinds.includes('sticker');
		parts.push(isSticker
			? '对方发了表情包/梗图，直接顺着情绪或笑点接茬，绝不解说图里画了什么。'
			: '对方发了图片/截图，像真人扫一眼那样直接抓笑点、槽点或角落小细节，禁止说“这张图里/画面显示/配文写着”。');
	}
	if (hasForwards || Number(forwardNodes) > 0) {
		parts.push('对方甩来合并转发聊天记录，挑最离谱或最戳人的1~2个点随口聊，别逐条写摘要报告。');
	}
	if (hasVoiceIn) {
		parts.push(preferVoiceOut
			? '对方发的是语音且你准备回语音，用真正口语朗读节奏说，不带波浪号和字母缩写，绝不提“语音转文字”。'
			: '对方发的是语音，顺嘴自然接话，绝不提“语音转文字/听写结果”。');
	}
	return parts.join(' ');
}

/** H5: 非对称注意力焦点（打破多事件吐槽按顺序逐条打勾的 LLM 强迫症）。 */
export function buildSalienceBiasHint({ text = '', scene = 'casual_chat', affectState = {} } = {}) {
	if (scene !== 'casual_chat' || affectState?.crisis || affectState?.distress) return '';
	const src = String(text ?? '').trim();
	if ([...src].length < 45) return '';
	const clauses = src.split(/[，,。！？!?；;\n]+/u).map((s) => s.trim()).filter((s) => [...s].length >= 5);
	if (clauses.length < 3) return '';
	return '对方这轮一口气说了好几件事，像真人那样先抓最戳你眼或最离谱的1个点切进去，其余随缘带半句或自然漏掉都行，绝不按顺序逐条打勾回复。';
}
