/**
 * splitter.js —— 纯函数 QQ 私聊气泡切分器与人类打字节奏计算。
 *
 * 规则：
 * - 保护 ``` 代码块与 `[语音]` 行不被强拆；
 * - 单段过长（>60 字）先按单换行、句末标点或空格拆分，再兜底按字数切分；
 * - 私聊默认上限 maxBubbles（默认 5 条），极短碎片（<4 字）自动与邻近条合并；
 * - 气泡尾句剥除生硬句号 `。`，保留 `？`、`！`、`~`。
 */

const CHAR_LIMIT = 60;
export const LEAD_REACTION_RE = /^(卧槽|草|艹|笑死|真的假的|不是吧|等等|好家伙|离谱|啊[？?]|啥玩意|我靠|天哪)[，,！!？?\s]+(.{8,})$/su;
export const STANDALONE_TAIL_RE = /^(?:哈哈+|hhh+|草|艹|笑死|离谱|确实|嗯嗯|好家伙|真的假的|救命|寄了)[！!？?~～]*$/iu;

function charLen(str) {
	return [...String(str ?? '')].length;
}

function splitLongSingleParagraph(p, maxLen = CHAR_LIMIT) {
	const trimmed = p.trim();
	if (charLen(trimmed) <= maxLen) return [trimmed];
	if (/^\s*[\[［【(（]语音(?:消息|回复)?[\]］】)）]/.test(trimmed) || trimmed.includes('```')) return [trimmed];

	// 1) 单换行先拆
	if (trimmed.includes('\n')) {
		const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
		if (lines.length >= 2) return lines.flatMap((l) => (charLen(l) > maxLen * 2 ? splitLongSingleParagraph(l, maxLen) : [l]));
	}

	// 2) 含中文标点时优先按句末/分句标点拆分（防止 "D 级" 等中英混排空格切出单字碎片）；无中文标点才按空格拆
	const hasCjkPunct = /[，,。！？!?~～；;]/.test(trimmed);
	const useSpaceSplit = !hasCjkPunct && trimmed.includes(' ');
	const tokens = useSpaceSplit
		? trimmed.split(/ +/).filter(Boolean)
		: trimmed.split(/(?<=[，,。！？!?~～；;])\s*/).filter(Boolean);

	const out = [];
	let buf = '';
	const sep = useSpaceSplit ? ' ' : '';

	for (const tok of tokens) {
		if (!buf) {
			buf = tok;
			continue;
		}
		if (charLen(buf) + sep.length + charLen(tok) <= maxLen) {
			buf += sep + tok;
		} else {
			out.push(buf.trim());
			buf = tok;
		}
	}
	if (buf) out.push(buf.trim());

	// 3) 没有任何标点与空格的纯中文墙，按 maxLen 字数硬切（最多 3 段），绝不丢字
	if (out.length === 1 && charLen(out[0]) > maxLen) {
		const chars = [...out[0]];
		const chunks = [];
		const step = Math.ceil(chars.length / Math.min(3, Math.ceil(chars.length / maxLen)));
		for (let i = 0; i < chars.length; i += step) {
			chunks.push(chars.slice(i, i + step).join(''));
		}
		return chunks;
	}
	return out;
}

function stripTrailingPeriod(s) {
	// 只剥末尾单独句号，保留省略号 …… 或 !/?/~
	return String(s ?? '').replace(/([^\.])。$/, '$1');
}

/** 将清洗后的回复文本拆分为 QQ 气泡数组。 */
export function splitIntoBubbles(text, {
	maxBubbles = 5,
	charLimit = CHAR_LIMIT,
	stripPeriod = true,
	peelLeadReaction = false,
	random = Math.random
} = {}) {
	const raw = String(text ?? '').trim();
	if (!raw) return [];

	// 包含围栏代码块时整块保护
	if (raw.includes('```')) {
		return [raw];
	}

	const rawParas = raw.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
	let chunks = [];
	let peeledLead = false;

	if (rawParas.length === 1) {
		chunks = splitLongSingleParagraph(rawParas[0], charLimit);
		if (peelLeadReaction && maxBubbles >= 2 && chunks.length === 1) {
			const m = LEAD_REACTION_RE.exec(chunks[0]);
			if (m && random() < 0.72) {
				const lead = m[1].trim();
				const rest = m[2].trim();
				const restChunks = charLen(rest) > charLimit ? splitLongSingleParagraph(rest, charLimit) : [rest];
				chunks = [lead, ...restChunks];
				peeledLead = true;
			}
		}
	} else {
		for (const p of rawParas) {
			if (charLen(p) > charLimit * 2) {
				chunks.push(...splitLongSingleParagraph(p, charLimit));
			} else {
				chunks.push(p);
			}
		}
	}

	// 合并过短碎片（<4 字且非唯一条）；开启 peelLeadReaction 时保留独立的直觉首泡/反应尾泡
	const merged = [];
	for (let idx = 0; idx < chunks.length; idx++) {
		const c = chunks[idx];
		const keepStandalone = peelLeadReaction && ((peeledLead && idx === 0) || STANDALONE_TAIL_RE.test(c));
		if (merged.length > 0 && charLen(c) < 4 && !keepStandalone) {
			merged[merged.length - 1] = `${merged[merged.length - 1]} ${c}`;
		} else {
			merged.push(c);
		}
	}

	// 超过 maxBubbles 时将尾部温和并入最后一条
	const cap = Math.max(1, Number(maxBubbles) || 5);
	while (merged.length > cap) {
		const tail = merged.pop();
		merged[merged.length - 1] = `${merged[merged.length - 1]}\n${tail}`;
	}

	return merged.map((b) => (stripPeriod ? stripTrailingPeriod(b).trim() : b.trim())).filter(Boolean);
}

/** 计算人类读消息与打字延迟（毫秒），避免机器人瞬发特征。 */
export function computeHumanDelayMs(bubbleText, { isFirst = false, random = Math.random } = {}) {
	const len = charLen(bubbleText);
	const charRate = 45 + Math.floor(random() * 20); // 45-65 ms/char
	const jitter = 400 + Math.floor(random() * 1400);
	const base = isFirst ? 900 + Math.floor(random() * 1200) : 0;
	return Math.min(4800, base + Math.min(2600, len * charRate) + jitter);
}
