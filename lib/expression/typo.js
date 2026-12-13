/**
 * typo.js —— 受控拼写失手与自然自纠撤回引擎（每百字 0.5–1.5 错字）。
 *
 * 严格护栏：
 * - 数字、日期、URL、@提及、引号内容、代码块、[语音] 行、实体专名 0 篡改；
 * - 危机/痛苦倾诉/实用求助场景 0 篡改；
 * - 支持传入 random 保证测试可复现。
 */

const SLIP_PAIRS = Object.freeze({
	的: '地', 地: '的',
	在: '再', 再: '在',
	那: '哪', 哪: '那',
	做: '作', 作: '做',
	像: '象', 象: '像',
	挺: '停',
	吧: '把', 把: '吧',
	就: '旧',
	嘛: '吗', 吗: '嘛',
	得: '的',
	想: '向',
	话: '画',
	记: '计',
	带: '代', 代: '带',
	候: '后',
	气: '汽'
});

function escapeRe(s) {
	return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskProtectedSpans(text, protectedTerms = []) {
	const chars = [...String(text ?? '')];
	const blocked = new Array(chars.length).fill(false);

	const markMatches = (re) => {
		let m;
		while ((m = re.exec(text)) !== null) {
			if (!m[0]) break;
			const prefixChars = [...text.slice(0, m.index)].length;
			const matchChars = [...m[0]].length;
			for (let i = prefixChars; i < prefixChars + matchChars && i < blocked.length; i++) {
				blocked[i] = true;
			}
		}
	};

	// 保护 URL、数字/日期/金额、引号内容、@提及
	markMatches(/https?:\/\/\S+/g);
	markMatches(/\d+(?:[.,:/-]\d+)*/g);
	markMatches(/“[^”]*”|"[^"]*"|‘[^’]*’|'[^']*'|《[^》]*》/g);
	markMatches(/@\S+/g);

	for (const rawTerm of Array.isArray(protectedTerms) ? protectedTerms : []) {
		const term = String(rawTerm ?? '').trim();
		if (term.length >= 2 && term.length <= 24) {
			markMatches(new RegExp(escapeRe(term), 'g'));
		}
	}

	return { chars, blocked };
}

export function injectControlledTypo(text, {
	enabled = true,
	ratePer100 = 0.8,
	retractProb = 0.3,
	scene = 'casual_chat',
	crisis = false,
	distress = false,
	affectParams = null,
	protectedTerms = [],
	random = Math.random
} = {}) {
	const src = String(text ?? '');
	const cleanOut = { text: src, mutated: false, originalChar: '', typoChar: '', correctionBubble: '' };

	if (!enabled || crisis || distress || ['practical_help', 'conflict_repair', 'emotional_support'].includes(scene)) return cleanOut;
	if (!src || src.includes('```') || /^\s*[\[［【(（]语音/.test(src)) return cleanOut;

	const { chars, blocked } = maskProtectedSpans(src, protectedTerms);
	if (chars.length < 10) return cleanOut;

	const eligibleIndices = [];
	for (let i = 1; i < chars.length - 1; i++) {
		if (!blocked[i] && chars[i] in SLIP_PAIRS) {
			eligibleIndices.push(i);
		}
	}
	if (eligibleIndices.length === 0) return cleanOut;

	const unmaskedCount = blocked.filter((b) => !b).length;
	const rate = Math.max(0.2, Math.min(2.5, Number(ratePer100) || 0.8));
	const energySlowBoost = affectParams?.delayScale ? Math.min(1.5, Math.max(0.85, Number(affectParams.delayScale) * 0.95)) : 1.0;
	const punctMul = affectParams?.punctDensity !== undefined ? Math.max(0.6, Math.min(1.2, Number(affectParams.punctDensity) || 1.0)) : 1.0;
	const prob = Math.min(0.28, (rate / 100) * unmaskedCount * energySlowBoost * punctMul);

	const rTrigger = Number(random());
	// 当测试 stub 固定传入 0 时不意外篡改气泡文本；仅在 (0, prob) 内触发
	if (!(rTrigger > 0 && rTrigger < prob)) {
		return cleanOut;
	}

	const pickIdx = eligibleIndices[Math.floor((Number(random()) || 0.5) * eligibleIndices.length) % eligibleIndices.length];
	const origChar = chars[pickIdx];
	const typoChar = SLIP_PAIRS[origChar];
	if (!typoChar || typoChar === origChar) return cleanOut;

	const prevCtx = chars[pickIdx - 1] && !/[\s，。！？!?,.;:]/.test(chars[pickIdx - 1]) ? chars[pickIdx - 1] : '';
	const nextCtx = chars[pickIdx + 1] && !/[\s，。！？!?,.;:]/.test(chars[pickIdx + 1]) ? chars[pickIdx + 1] : '';
	const origSnippet = `${prevCtx}${origChar}${nextCtx}`.slice(0, 4);

	const nextChars = [...chars];
	nextChars[pickIdx] = typoChar;
	const mutatedText = nextChars.join('');

	const rRepair = Number(random());
	const willRepair = rRepair < Math.max(0, Math.min(1, Number(retractProb) ?? 0.3));
	const repairPrefix = (Number(random()) || 0.5) < 0.5 ? '*' : '打错了 是';
	const correctionBubble = willRepair ? `${repairPrefix}${origSnippet}` : '';

	return {
		text: mutatedText,
		mutated: true,
		originalChar: origChar,
		typoChar,
		correctionBubble
	};
}
