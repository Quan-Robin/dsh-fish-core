/**
 * paralinguistic.js —— 副语言音频全链路解析与情感表达指令映射：
 * 1. 上行听觉：解析 SenseVoice <|SAD|><|Sigh|><|Laughter|> 等 SER+AED 标签并识别“嘴硬/口是心非”；
 * 2. 下行表达：按情绪、场景与时段生成 Fun-CosyVoice 3 (instruct_text) 与 IndexTTS2 (emo_text / emo_alpha) 参数。
 */

export const SENSEVOICE_EMOTION_LABELS = Object.freeze({
	HAPPY: '开心',
	SAD: '低落',
	ANGRY: '烦躁/生气',
	NEUTRAL: '平静',
	FEARFUL: '紧张/不安',
	DISGUSTED: '嫌弃/不适',
	SURPRISED: '惊讶'
});

export const SENSEVOICE_EVENT_LABELS = Object.freeze({
	Laughter: '轻笑',
	Sigh: '叹气',
	Crying: '哭腔/抽泣',
	Cough: '咳嗽',
	Applause: '鼓掌',
	BGM: '背景音乐'
});

const LANG_TAGS = new Set(['zh', 'en', 'ja', 'yue', 'ko', 'nospeech']);
const DISMISSIVE_PHRASE = '(?:真?没事|我没事|挺好的|还好|还行|没什么|不用担心|没关系|都挺好|算了|我还好|没啥事|没事儿)[啊呀嘛呢吧哦啦儿哈]*';
const DISMISSIVE_TEXT_RE = new RegExp(`^${DISMISSIVE_PHRASE}(?:[，,、。!！~～…\\s]+${DISMISSIVE_PHRASE}){0,2}[，,、。!！~～…\\s]*$`, 'u');

export function parseSenseVoiceTags(rawText = '') {
	const raw = String(rawText ?? '');
	const tags = [];
	const tagRe = /<\|([^|\r\n]+)\|>/g;
	let m;
	while ((m = tagRe.exec(raw)) !== null) {
		tags.push(m[1].trim());
	}
	const cleanText = raw.replace(tagRe, '').replace(/\s+/g, ' ').trim();

	let language = '';
	let emotion = '';
	const events = [];
	for (const tag of tags) {
		const lower = tag.toLowerCase();
		const upper = tag.toUpperCase();
		if (LANG_TAGS.has(lower)) {
			language = lower;
			continue;
		}
		if (Object.hasOwn(SENSEVOICE_EMOTION_LABELS, upper)) {
			emotion = upper;
			continue;
		}
		if (Object.hasOwn(SENSEVOICE_EVENT_LABELS, tag)) {
			if (!events.includes(tag)) events.push(tag);
		}
	}

	const emotionZh = SENSEVOICE_EMOTION_LABELS[emotion] || '';
	const eventsZh = events.map((e) => SENSEVOICE_EVENT_LABELS[e]).filter(Boolean);
	const negativeAudio = emotion === 'SAD' || emotion === 'FEARFUL' || events.includes('Sigh') || events.includes('Crying');
	const hasMismatch = Boolean(cleanText && negativeAudio && DISMISSIVE_TEXT_RE.test(cleanText));
	const mismatchHint = hasMismatch ? '文字表面平静但声音偏低落/带叹气' : '';
	const vocalParts = [];
	if (emotionZh && emotion !== 'NEUTRAL') vocalParts.push(emotionZh);
	if (eventsZh.length > 0) vocalParts.push(eventsZh.join('、'));
	const vocalSummary = vocalParts.join(' · ');

	return {
		rawText: raw,
		cleanText,
		language,
		emotion: emotion || 'NEUTRAL',
		emotionZh,
		events,
		eventsZh,
		hasMismatch,
		mismatchHint,
		vocalSummary
	};
}

export function formatVocalCuePrefix(parsed) {
	if (!parsed || !parsed.cleanText) return '';
	const hasSignal = Boolean(parsed.hasMismatch || (parsed.emotion && parsed.emotion !== 'NEUTRAL') || (parsed.eventsZh && parsed.eventsZh.length > 0));
	if (!hasSignal) return '';
	const suffix = parsed.mismatchHint
		? (parsed.vocalSummary ? `${parsed.vocalSummary}（${parsed.mismatchHint}）` : parsed.mismatchHint)
		: parsed.vocalSummary;
	return suffix ? `[语音神态：${suffix}] ` : '';
}

export function buildExpressiveTtsDirective({ affectState = null, scene = '', period = '', ttsEngine = 'auto', instructText = '' } = {}) {
	const engine = String(ttsEngine || 'auto').toLowerCase();
	if (engine === 'openai' || engine === 'qwen3') {
		return instructText ? { instruct_text: String(instructText) } : {};
	}
	let cue = String(instructText || '').trim();
	let emoAlpha = 0.55;
	if (!cue) {
		const emotion = String(affectState?.emotion || '').toLowerCase();
		const crisisOrDistress = Boolean(affectState?.crisis || affectState?.distress || scene === 'emotional_support');
		if (crisisOrDistress) {
			cue = '用温柔、放慢且让人安心的口语轻声安慰';
			emoAlpha = 0.65;
		} else if (emotion === 'pouty' || emotion === 'annoyed_light') {
			cue = '用轻微委屈又带点傲娇熟稔的口吻说话';
			emoAlpha = 0.62;
		} else if (emotion === 'shy' || emotion === 'affectionate') {
			cue = '用略微害羞柔和、带一点点笑意的语气说';
			emoAlpha = 0.58;
		} else if (emotion === 'teasing' || emotion === 'playful' || scene === 'teasing') {
			cue = '用轻快俏皮、带一点调侃笑意的日常语气说';
			emoAlpha = 0.65;
		} else if (period === 'late_night' || scene === 'late_night') {
			cue = '夜深了，用偏轻柔懒散的气声慢慢说';
			emoAlpha = 0.50;
		} else if (engine === 'auto') {
			return {};
		} else {
			cue = '用松弛自然、像熟人聊天的日常口吻说';
			emoAlpha = 0.48;
		}
	}

	if (engine === 'indextts2') {
		return { emo_text: cue, emo_alpha: emoAlpha };
	}
	if (engine === 'cosyvoice3' || (engine === 'auto' && cue)) {
		return { instruct_text: cue };
	}
	return {};
}
