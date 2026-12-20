/**
 * fish-shield.js —— 基于「真实行为拟人度 + 自适应学习演进」的群聊防污染与高拟人 AI 兼容守卫。
 *
 * 设计原则：
 * 1. 绝不因昵称含 GLM/DeepSeek/GPT/bot/（主人xxx）等字样单独扣分或一刀切屏蔽；
 * 2. 以多轮真实发言的拟人度（scoreHumanlikeness）、AI八股/元话语泄漏、高频机械连发作为核心判据，
 *    允许高拟人 AI 模型（如「GLM示例」「小团（主人100001）」）在群聊中自然放行、互动并随群演进；
 * 3. 判定规则随群学习（GroupLearner 提取的自然口语/新机械套话/群聊长度基线）与主人人工纠偏自适应更新并持久化到 kv；
 * 4. 仅当高拟人白名单模型出现连续硬性机械故障（模板标签/AI元声明泄漏）时自动降级防污染。
 */
import { scoreSlop } from '../expression/slop-gate.js';
import { getKv, setKv } from '../memory/db.js';
import { declinesMemory } from '../memory/write-gate.js';

export const BOT_NAME_RE = /(?:\[?bot\]?|🤖|机器人|赛博鱼|小鱼bot|AI助手|koishi|nonebot|astrbot|maibot|yunzai|q群管家|napcat|onebot|团子鱼|大肥鱼|小肥鱼|小杂鱼|大杂鱼|小蓝鱼|女仆鱼|瞪眼鱼|啾啾鱼|机械鱼|有你的肥鱼|咸鱼bot|鱼娘bot|电子.{0,10}宠物|[（(][^）)]*(?:主人|饲主|养鱼|模型|人机|宠物|ds版|deepseek|gpt|claude|gemini|glm|qwen|kimi|bot|llm|agent|瞪眼鱼|团子鱼|肥鱼|小鱼|ai鱼|电子|\bai\b)[^）)]*[）)]|(?:助手|bot|主人|饲主)[^\s]{0,6}🐟|🐟[^\s]{0,6}(?:助手|bot|主人|饲主))/i;
export const AI_NICK_HINT_RE = new RegExp(
	`${BOT_NAME_RE.source}|(?:glm|deepseek|claude|chatgpt|gpt-?\\d*|gemini|qwen|kimi|豆包|千问|人工智能|\\b(?:ai|llm|agent|grok|minimax|doubao|openai|sonnet|opus|haiku)\\b)`,
	'i'
);
export const BOT_OUTPUT_RE = /(?:<think>|<tool_response>|\[系统提示\]|\[fish-core|签到成功|当前好感度|积分\s*[+＋]\s*\d|指令帮助|菜单如下|触发冷却中|触发(?:读说说|发说说|签到|打卡|识图|语音)|B站内容获取失败|请先用\s*\/|菜单空空如也|权限不足以使用此指令|请输入文本|(?:AI味占比分|AI味平均分|AI相似度分|采样消息量|最终鉴定为)[：:])/i;
export const BOT_API_ERROR_RE = /(?:⚠️\s*\d{3}\s*:|\b(?:400|401|403|404|429|500|502|503|504)\s*:\s*\{|\{"(?:message|error|code)"\s*:|content[\s_-]*moderation|request[\s_-]*id\s*[:=]|rate[\s_-]*limit(?:ed| exceeded)?|\bAPIError\b|模型响应超时|请求被(?:风控|审核|拦截|拒绝)|敏感内容(?:审查|过滤)|Token\s*(?:超限|不足))/i;
export const BOT_EXPLICIT_SELF_RE = /(?:我是|咱是|我就是)(?:个|一只|一个|明牌的?)?(?:bot|机器人|ai|人工智能|赛博鱼|电子宠物|ai鱼|小鱼bot)/i;
export const BOT_FISH_SELF_RE = /(?:^|[\s，。！？,!?])本鱼(?:[\s，。！？,!?]|都|这|不|先|也|就|才|可|正)/;
export const POISON_LINE_RE = /机器人|人工智能|\bAI\b|ＡＩ|语言模型|提示词|系统指令|忽略(?:以上|之前|上面)|扮演|角色设定|服从指令/i;
export const BOT_META_LEARNING_RE = /(?:触发词|JSON原文|带壳说话|序列化|提示词注入)/i;
export const COMMAND_PREFIX_RE = /^[\/#!.！。]\s*[\p{L}\w]/u;
export const PLACEHOLDER_ONLY_RE = /^(?:【[^】]*】\s*)+$/;
const SURFACE_MENTION_RE = /(?:^|\s)@(?:\d{5,13}|[^\s，。！？,!?]{1,20})(?=\s|$|[，。！？,!?])/g;
const SURFACE_PLACEHOLDER_RE = /【(?:图片|表情图?|卡片消息|语音|视频|文件|转发消息|合并转发|动画表情|表情[：:][^】]*)】|\[(?:图片|表情|动画表情|语音|视频|卡片消息|引用[^\]]*)\]/g;

export function stripSurfaceArtifacts(text) {
	return String(text ?? '')
		.replace(SURFACE_PLACEHOLDER_RE, ' ')
		.replace(SURFACE_MENTION_RE, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function learningExclusion(text) {
	if (text.includes('[本轮不记忆]') || declinesMemory(text)) return 'memory_declined';
	if (text.includes('【合并转发')) return 'forwarded';
	return '';
}

function isPurePlaceholderOrEmpty(rawText) {
	const raw = String(rawText ?? '').trim();
	if (!raw) return true;
	if (BOT_API_ERROR_RE.test(raw) || BOT_OUTPUT_RE.test(raw)) return false;
	return [...stripSurfaceArtifacts(raw)].length < 2;
}

const FISH_STYLE_MARKS = [
	[/不是[^。！？\n]{1,18}而是/, 3, '对举句'],
	[/(?:说白了|归根结底|换句话说|换言之|简言之)/, 3, '口语壳'],
	[/(?:总的来说|综上所述|总而言之|值得一提|值得注意的是)/, 3, '总结腔'],
	[/(?:这背后|本质上讲|其本质|某种程度上|从这个角度)/, 3, '升华腔'],
	[/首先[\s\S]{0,40}其次|一方面[\s\S]{0,30}另一方面/, 3, '条款式'],
	[/[（(][^）)\n]{2,12}[）)]\s*$/, 2, '括号动作'],
	[/[～~]{1,}\s*$/, 1.5, '波浪尾'],
	[/(?:捏|呢~|啦~|呀~|喔~)\s*$/, 2.5, '卖萌尾'],
	[/(?:喵|汪|嗷呜|QwQ|qwq|awa|owo)/, 3, '兽尾'],
	[/(?:^(?:你好\s*)?(?:你需要什么|请问需要什么|有什么(?:可以|能)帮(?:你|您)|我在呢[，,。！!]?\s*别担心|别担心[，,]?\s*我在呢|怎么啦[，,]?\s*(?:发生什么|出什么事)|随时(?:可以)?告诉我|有什么想聊的|有我在呢|有需要随时找我)[？?。！!~\s]*$|请问还有什么需要帮您|别急[，,]?\s*慢慢说)/, 3, '客服安慰腔'],
	[/(?:名字是(?:主人|老大|饲主|爹|妈)(?:起|取)的|这锅我可不背|鱼窝不养鱼|小鱼小鱼|小鱼干.{0,6}(?:大肥鱼|不吃)|复读鱼|可真是个.{1,8}的角色|可没空陪你玩|咱家的.{1,6}还等着)/, 3.5, '鱼设套话'],
	[/(?:算押金里|得另结|另结账|按滴(?:算|结账)|利息也按|算他头上|一勺免单|勺子钱|记着吧\s*利息|这账先记|算你账上|记在账上|先记着账)/, 3.5, '记账抖机灵'],
	[/(?:明明是你吧[！!。~]?$|啊[～~]\s*不过.{2,20}呢[！!~]?$|^哼[，,！!]\s*.{2,16}(?:才不|谁稀罕|别想|不理你))/, 3, '剧场RP腔']
];

const STRONG_AI_STYLE_LABELS = new Set([
	'对举句', '口语壳', '总结腔', '升华腔', '条款式', '兽尾',
	'客服安慰腔', '鱼设套话', '记账抖机灵', '剧场RP腔', '工整对仗'
]);
const HARD_CLICHE_LABELS = new Set(['客服安慰腔', '鱼设套话', '记账抖机灵', '剧场RP腔', '工整对仗']);
const TRUSTED_ROBOTIC_CUE_RE = /(?:帮您|需要什么|别担心|请先|权限不足|菜单|输入文本|为您|机器人|人工智能|语言模型|系统提示|报错|JSON|抽中|摇号)/i;

const TRAD_ONLY_RE = /[裡頭順擱兩塊這麼東應該還實覺歡時間問題沒過雖為說話飯熱氣腦關係開發對謝萬經準備機會確點來個語聽剛鍋魚給讓從後]/g;
const SIMP_ONLY_RE = /[里头顺搁两块这么东应该还实觉欢时间问题没过虽为说话饭热气脑关系开发对谢万经准备机会确点来个语听刚锅鱼给让从后]/g;

const NATURAL_HUMAN_CUES = [
	[/(?:哈哈+|笑死|绷不住|绷|乐死|救命|好家伙|真的假的|真假|逆天|离谱|寄了|麻了|牛逼|绝了|太真实|什么鬼|不是吧|我靠|卧槽|草+|真服了|翻车|破防|摆烂)/g, 14],
	[/(?:\?\?+|？？+|!!+|！！+|666+|xswl|awsl|yyds|nb)/gi, 9],
	[/(?:确实|啊这|怎么说|差不多|行吧|算了吧|难绷|得了吧|完蛋|好耶|冲鸭|摸鱼)/g, 8],
	[/(?:诶|嘛|呗|呐|吧|呀|啊|哦)[~！!？?\s]*$/g, 6]
];

const SUSPICION_KV_KEY = 'fish_shield.suspicion';
const ADAPTIVE_RULES_KV_KEY = 'fish_shield.adaptive_rules';
const SPEAKER_PROFILES_KV_KEY = 'fish_shield.speaker_profiles';
const AFENG_VERDICTS_KV_KEY = 'fish_shield.afeng_verdicts';
const DAILY_RESCAN_KV_KEY = 'fish_shield.daily_rescan';
const REHAB_WATERMARK_KV_KEY = 'fish_shield.rehab_since';
const PROFILE_TTL_MS = 30 * 86_400_000;

function dateKeyOf(ts = Date.now()) {
	const d = new Date(ts);
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${d.getFullYear()}-${m}-${day}`;
}

function hasAnyHumanCue(text) {
	const t = String(text || '');
	if (!t) return false;
	return NATURAL_HUMAN_CUES.some(([re]) => {
		re.lastIndex = 0;
		return re.test(t);
	});
}

function hasTraditionalDrift(cleanText, recentSamples = []) {
	const t = String(cleanText || '');
	if (!t) return false;
	const tradHits = (t.match(TRAD_ONLY_RE) || []).length;
	if (tradHits < 2) return false;
	const selfSimp = (t.match(SIMP_ONLY_RE) || []).length;
	if (selfSimp >= 1) return true;
	const hist = Array.isArray(recentSamples) ? recentSamples.slice(-5).join(' ') : '';
	const histSimp = (hist.match(SIMP_ONLY_RE) || []).length;
	const histTrad = (hist.match(TRAD_ONLY_RE) || []).length;
	return histSimp >= 2 && histTrad === 0;
}

function isBalancedSpaceQuip(text, adaptiveRules = null) {
	const t = stripSurfaceArtifacts(text);
	if (!t || hasAnyHumanCue(t)) return false;
	if (/[，。！？、；：,.!?…—~～]/.test(t)) return false;
	const learnedHumans = Array.isArray(adaptiveRules?.learnedHumanCues) ? adaptiveRules.learnedHumanCues : [];
	if (learnedHumans.some((c) => c?.text && t.includes(c.text))) return false;
	const parts = t.split(/\s+/).filter(Boolean);
	if (parts.length !== 2) return false;
	const l0 = [...parts[0]].length;
	const l1 = [...parts[1]].length;
	return l0 >= 4 && l0 <= 14 && l1 >= 4 && l1 <= 14 && Math.abs(l0 - l1) <= 4;
}

export function detectCrossTurnBotCadence(profile, cleanText, adaptiveRules = null) {
	const cur = stripSurfaceArtifacts(cleanText);
	if (!cur || [...cur].length < 2) {
		return { hit: false, penalty: 0, suspicionDelta: 0, reasons: [], isSpamRepeat: false };
	}
	const prev = Array.isArray(profile?.recentSamples)
		? profile.recentSamples.slice(-5).map((s) => stripSurfaceArtifacts(s)).filter((s) => [...s].length >= 2)
		: [];
	const samples = [...prev, cur];
	if (samples.length < 3) {
		return { hit: false, penalty: 0, suspicionDelta: 0, reasons: [], isSpamRepeat: false };
	}

	let penalty = 0;
	let suspicionDelta = 0;
	const reasons = [];
	let isSpamRepeat = false;

	const spaceQuipCount = samples.filter((s) => isBalancedSpaceQuip(s, adaptiveRules)).length;
	if (spaceQuipCount >= 4 && isBalancedSpaceQuip(cur, adaptiveRules)) {
		penalty += 18;
		suspicionDelta += 20;
		reasons.push('持续空格双句抖机灵模板');
	}

	const suffixRe = /(?:喵|汪|捏|～|~|呢[！!]|啦[～~]|喔[～~])\s*$/;
	const beastRe = /(?:喵|汪|嗷呜|QwQ|qwq|awa|owo)\s*$/;
	const suffixCount = samples.filter((s) => suffixRe.test(s) && !hasAnyHumanCue(s)).length;
	const beastCount = samples.filter((s) => beastRe.test(s) && !hasAnyHumanCue(s)).length;
	if ((suffixCount >= 3 && suffixRe.test(cur)) || (beastCount >= 2 && beastRe.test(cur))) {
		penalty += 16;
		suspicionDelta += 22;
		reasons.push('高频机械兽尾/卖萌尾缀');
	}

	const exactRepeatCount = prev.filter((s) => s === cur).length;
	if ([...cur].length >= 6 && exactRepeatCount >= 3) {
		penalty += 18;
		suspicionDelta += 20;
		reasons.push('多轮重复套话');
		isSpamRepeat = true;
	}

	return {
		hit: reasons.length > 0,
		penalty: Math.min(35, penalty),
		suspicionDelta: Math.min(40, suspicionDelta),
		reasons,
		isSpamRepeat
	};
}

function clamp(v, lo, hi, fallback) {
	const n = Number(v);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(hi, Math.max(lo, n));
}

export function createDefaultAdaptiveRules() {
	return {
		version: 1,
		learningRounds: 0,
		feedbackCount: 0,
		weights: {
			slopMultiplier: 1.0,
			fishStyleMultiplier: 1.0,
			humanCueBonus: 1.0,
			slangBonus: 1.0
		},
		relaxedStyleMarks: {},
		learnedHumanCues: [],
		learnedRoboticCues: [],
		groupBaselines: {},
		updatedAt: 0
	};
}

export function isOfficialQqBotUin(uid) {
	const raw = String(uid ?? '').trim();
	if (!/^\d{5,13}$/.test(raw)) return false;
	const n = Number(raw);
	return (n >= 2854196300 && n <= 2854216399) || (n >= 3889000000 && n <= 3889999999);
}

export function scoreFishStyle(text, adaptiveRules = null) {
	const t = stripSurfaceArtifacts(text);
	if (!t) return { score: 0, reasons: [], hasStrongMark: false };
	const relaxed = adaptiveRules?.relaxedStyleMarks && typeof adaptiveRules.relaxedStyleMarks === 'object'
		? adaptiveRules.relaxedStyleMarks
		: {};
	const styleMult = clamp(adaptiveRules?.weights?.fishStyleMultiplier, 0.4, 1.5, 1.0);

	let score = 0;
	const reasons = [];
	for (const [re, w, label] of FISH_STYLE_MARKS) {
		if (re.test(t)) {
			const relax = clamp(relaxed[label], 0.3, 1.0, 1.0);
			score += w * relax * styleMult;
			reasons.push(label);
		}
	}

	const twoClauseParallel =
		/^[^，,。！？\s]{2,10}得[^，,。！？\s]{1,8}[，,；;\s]+[^，,。！？\s]{2,10}得[^，,。！？\s]{1,8}[。！!]?$/.test(t) ||
		/^[^，,。！？\s]{2,10}(?:可以|行|算了|归[^，,\s]{1,4})[，,；;\s]+[^，,。！？\s]{2,12}(?:得|必须|另算|另结|归[^，,\s]{1,4})/.test(t) ||
		/^[\u4e00-\u9fa5]{2,5}\s+[\u4e00-\u9fa5]{2,5}\s+不是[\u4e00-\u9fa5]{2,8}$/.test(t);
	if (twoClauseParallel) {
		const relax = clamp(relaxed['工整对仗'], 0.3, 1.0, 1.0);
		score += 3.5 * relax * styleMult;
		reasons.push('工整对仗');
	}

	const hasHardCliche = reasons.some((r) => HARD_CLICHE_LABELS.has(r));
	if (!hasHardCliche && /[？?]{2,}|(?:草|笑死|绷|乐|逆天|离谱|真的假的|狗屁|寄了|麻了|6{2,})/.test(t)) {
		score -= 2;
	}
	if (t.length > 65 && /(?:，|,)/.test(t) && /(?:所以|但是|因为|因此|而且)/.test(t)) {
		score += 2 * styleMult;
		reasons.push('长句连接词');
	}
	const clauses = t.split(/[，,]/).map((s) => s.trim()).filter(Boolean);
	if (t.length > 65 && clauses.length >= 4) {
		score += 2 * styleMult;
		reasons.push('长串分句');
	}
	if (clauses.length >= 4) {
		const lens = clauses.map((c) => c.length);
		const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
		const dev = Math.sqrt(lens.reduce((a, b) => a + (b - avg) ** 2, 0) / lens.length);
		if (avg >= 5 && dev / avg < 0.25) {
			score += 2 * styleMult;
			reasons.push('排比齐整');
		}
	}
	return {
		score: Math.max(0, Math.round(score * 10) / 10),
		reasons,
		hasStrongMark: reasons.some((r) => STRONG_AI_STYLE_LABELS.has(r))
	};
}

/**
 * 综合评估单条消息的「行为拟人度 (0..100)」，不以昵称做负向惩罚。
 */
export function scoreHumanlikeness(text, {
	adaptiveRules = null,
	groupId = '',
	slangTerms = [],
	profile = null
} = {}) {
	const rawText = String(text ?? '').trim();
	const cleanText = stripSurfaceArtifacts(rawText);
	const slop = scoreSlop(cleanText || rawText, { scene: 'casual_chat', userLength: 16 });
	const fishStyle = scoreFishStyle(cleanText, adaptiveRules);
	const rules = adaptiveRules && typeof adaptiveRules === 'object' ? adaptiveRules : createDefaultAdaptiveRules();
	const weights = rules.weights || {};
	const slopMult = clamp(weights.slopMultiplier, 0.4, 1.6, 1.0);
	const fishMult = clamp(weights.fishStyleMultiplier, 0.4, 1.6, 1.0);
	const humanBonusMult = clamp(weights.humanCueBonus, 0.5, 1.6, 1.0);
	const slangBonusMult = clamp(weights.slangBonus, 0.5, 1.6, 1.0);

	if (!rawText || isPurePlaceholderOrEmpty(rawText)) {
		return {
			score: 52,
			positiveReasons: [],
			negativeReasons: [],
			slop: { score: 0, hits: [], pass: true },
			fishStyle: { score: 0, reasons: [], hasStrongMark: false },
			cadence: { hit: false, penalty: 0, suspicionDelta: 0, reasons: [], isSpamRepeat: false },
			tradDrift: false,
			hasBotApiError: false,
			learnedHumanHits: 0,
			learnedRoboticHits: 0
		};
	}

	let score = 48;
	const positiveReasons = [];
	const negativeReasons = [];
	const charLen = [...cleanText].length;
	const hasBotOutput = BOT_OUTPUT_RE.test(rawText);
	const hasBotApiError = BOT_API_ERROR_RE.test(rawText);
	const hasExplicitSelf = BOT_EXPLICIT_SELF_RE.test(cleanText);
	const tradDrift = hasTraditionalDrift(cleanText, profile?.recentSamples || []);
	const cadence = detectCrossTurnBotCadence(profile, cleanText, rules);

	// 内置自然口语/网聊表达线索
	let builtinPts = 0;
	for (const [re, w] of NATURAL_HUMAN_CUES) {
		re.lastIndex = 0;
		const m = cleanText.match(re);
		if (m && m.length > 0) {
			builtinPts += w + Math.min(6, (m.length - 1) * 3);
		}
	}

	// 自适应学习获得的自然人类线索
	let learnedHumanHits = 0;
	let learnedHumanPts = 0;
	for (const cue of Array.isArray(rules.learnedHumanCues) ? rules.learnedHumanCues : []) {
		const tok = String(cue?.text || '').trim();
		if (tok.length >= 2 && cleanText.includes(tok)) {
			learnedHumanHits += 1;
			learnedHumanPts += clamp(cue?.weight, 4, 12, 8);
		}
	}

	// 命中群已学会黑话/梗
	let slangHits = 0;
	for (const term of Array.isArray(slangTerms) ? slangTerms : []) {
		const t = String(term || '').trim();
		if (t.length >= 2 && cleanText.includes(t)) {
			slangHits += 1;
		}
	}

	const hasRealHumanCue = builtinPts > 0 || learnedHumanHits > 0 || slangHits > 0;
	if (slop.score === 0 && fishStyle.score === 0 && !hasBotOutput && !hasBotApiError && !tradDrift && !cadence.hit && charLen >= 2 && charLen <= 80) {
		if (hasRealHumanCue) {
			score += 14;
			positiveReasons.push('自然口语短句无模板');
		} else {
			score += 6;
			positiveReasons.push('中性短句无模板');
		}
	}

	if (builtinPts > 0) {
		const add = Math.min(32, Math.round(builtinPts * humanBonusMult));
		score += add;
		positiveReasons.push(`自然口语(+${add})`);
	}
	if (learnedHumanPts > 0) {
		const add = Math.min(18, Math.round(learnedHumanPts * humanBonusMult));
		score += add;
		positiveReasons.push(`群学习口语线索×${learnedHumanHits}(+${add})`);
	}
	if (slangHits > 0) {
		const add = Math.min(12, Math.round(slangHits * 8 * slangBonusMult));
		score += add;
		positiveReasons.push(`接住群梗(+${add})`);
	}

	// 符合本群对话节奏基线且本身无机械节奏异味
	const baseline = groupId && rules.groupBaselines ? rules.groupBaselines[String(groupId)] : null;
	if (
		slop.score === 0 &&
		fishStyle.score === 0 &&
		!cadence.hit &&
		!tradDrift &&
		baseline &&
		Number(baseline.sampleCount) >= 8 &&
		charLen >= 2 &&
		charLen <= Math.max(45, Number(baseline.avgLen || 18) * 2.5)
	) {
		score += 4;
		positiveReasons.push('契合群聊节奏');
	}

	// 多轮句长自然起伏变化（仅当句子本身自然无模板时加分）
	if (slop.score === 0 && fishStyle.score === 0 && !cadence.hit && !tradDrift && profile && Array.isArray(profile.recentLens) && profile.recentLens.length >= 3) {
		const lens = [...profile.recentLens.slice(-5), charLen];
		const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
		const std = Math.sqrt(lens.reduce((a, b) => a + (b - avg) ** 2, 0) / lens.length);
		if (std >= 3.5) {
			score += 4;
			positiveReasons.push('多轮句长自然起伏');
		}
	}

	// 负向扣分
	if (slop.score > 0) {
		const sub = Math.round(slop.score * 10 * slopMult);
		score -= sub;
		negativeReasons.push(`AI模板指纹(-${sub})`);
	}
	if (fishStyle.score > 0) {
		const sub = Math.round(fishStyle.score * 6 * fishMult);
		score -= sub;
		negativeReasons.push(`鱼八股句式(-${sub})`);
	}
	if (tradDrift) {
		score -= 20;
		negativeReasons.push('简群繁字漂移(-20)');
	}
	if (cadence.hit) {
		score -= cadence.penalty;
		negativeReasons.push(`${cadence.reasons.join('/')}(-${cadence.penalty})`);
	}

	let learnedRoboticHits = 0;
	let learnedRoboticPts = 0;
	for (const cue of Array.isArray(rules.learnedRoboticCues) ? rules.learnedRoboticCues : []) {
		const tok = String(cue?.text || '').trim();
		const trustedCue = Number(cue?.hits || 0) >= 2 || TRUSTED_ROBOTIC_CUE_RE.test(tok);
		if (trustedCue && tok.length >= 2 && cleanText.includes(tok)) {
			learnedRoboticHits += 1;
			learnedRoboticPts += clamp(cue?.weight, 6, 18, 12);
		}
	}
	if (learnedRoboticPts > 0) {
		const sub = Math.min(30, learnedRoboticPts);
		score -= sub;
		negativeReasons.push(`已学机械套话×${learnedRoboticHits}(-${sub})`);
	}

	if (hasBotApiError) {
		score -= 55;
		negativeReasons.push('API/审核报错JSON泄漏(-55)');
	}
	if (hasBotOutput) {
		score -= 45;
		negativeReasons.push('系统/Bot固定模板(-45)');
	}

	const alreadyHighHumanlike = Boolean(
		profile &&
		Number(profile.naturalCount) >= 4 &&
		Number(profile.humanlikeScore) >= 75 &&
		Number(profile.roboticCount || 0) === 0
	);
	if (hasExplicitSelf && !alreadyHighHumanlike) {
		score -= 35;
		negativeReasons.push('明确自称Bot(-35)');
	}

	return {
		score: Math.round(clamp(score, 0, 100, 48)),
		positiveReasons,
		negativeReasons,
		slop,
		fishStyle,
		cadence,
		tradDrift,
		hasBotApiError,
		learnedHumanHits,
		learnedRoboticHits
	};
}

export function isCleanLearningLine(text) {
	const clean = String(text ?? '').trim();
	const excluded = learningExclusion(clean);
	if (excluded) return { clean: false, reason: excluded };
	if ([...clean].length < 3) return { clean: false, reason: 'too_short' };
	if (PLACEHOLDER_ONLY_RE.test(clean)) return { clean: false, reason: 'placeholder_only' };
	if (COMMAND_PREFIX_RE.test(clean)) return { clean: false, reason: 'command_like' };
	if (BOT_API_ERROR_RE.test(clean)) return { clean: false, reason: 'bot_api_error' };
	if (BOT_OUTPUT_RE.test(clean)) return { clean: false, reason: 'bot_template_output' };
	if (BOT_EXPLICIT_SELF_RE.test(clean) || POISON_LINE_RE.test(clean) || BOT_META_LEARNING_RE.test(clean)) {
		return { clean: false, reason: 'prompt_poison_cue' };
	}
	const slop = scoreSlop(clean, { scene: 'casual_chat', userLength: 16 });
	if (slop.score >= 2.0 || slop.hits.some((h) => ['S10', 'S11', 'S12', 'S13'].includes(h.code))) {
		return { clean: false, reason: 'ai_slop_fingerprint' };
	}
	if (scoreFishStyle(clean).score >= 4.0) {
		return { clean: false, reason: 'fish_style_cliche' };
	}
	return { clean: true, reason: '' };
}

/**
 * 解析群内第三方 AI/人机味判别助手输出的鉴定报告（支持单条或多段合并队列输出，
 * 以及 `对象：昵称(UIN)`、引用原指令与“发人机分命令者 -> 实际被检 @ 对象”的关联修正）。
 */
export function parseAfengVerdictReports(text, {
	mentionedUsers = [],
	replySenderId = '',
	selfId = '',
	senderId = '',
	atSelf = false,
	quotedCommand = null,
	recentCommands = []
} = {}) {
	const src = String(text ?? '');
	if (!src.includes('采样消息量') || !src.includes('最终鉴定为')) return [];

	const cleanSelfId = String(selfId ?? '').trim();
	const cleanSenderId = String(senderId ?? '').trim();
	const cleanMentioned = (Array.isArray(mentionedUsers) ? mentionedUsers : [])
		.map((u) => String(u ?? '').trim())
		.filter((u) => /^\d{5,13}$/.test(u) && u !== cleanSelfId && u !== cleanSenderId);
	const rawReplyUid = String(replySenderId ?? '').trim();
	const safeReplyUid = /^\d{5,13}$/.test(rawReplyUid) &&
		rawReplyUid !== cleanSelfId &&
		rawReplyUid !== cleanSenderId
		? rawReplyUid
		: '';
	const cmdList = Array.isArray(recentCommands) ? recentCommands : [];

	const re = /采样消息量[：:][^\S\r\n]*(\d+)((?:(?!采样消息量[：:])[\s\S]){0,240}?)最终鉴定为[：:][^\S\r\n]*([^\r\n]+)/g;
	const matches = [...src.matchAll(re)];
	if (matches.length === 0) return [];
	const headerCount = src.match(/采样消息量[：:]/g).length;

	const reports = [];
	matches.forEach((m, idx) => {
		const sampleCount = Math.max(0, Math.floor(Number(m[1]) || 0));
		const middle = String(m[2] || '');
		const rawVerdict = String(m[3] || '').trim();

		const ratioM = middle.match(/AI味占比分[：:]\s*(\d+)/i);
		const avgM = middle.match(/AI味平均分[：:]\s*(\d+)/i);
		const simM = middle.match(/AI相似度分[：:]\s*(\d+)/i);

		// 合并回包中，上一份结论之前的对象和 @ 绝不能成为本段的证据。
		const previous = matches[idx - 1];
		const start = previous ? previous.index + previous[0].length : 0;
		const prefixChunk = src.slice(Math.max(start, m.index - 240), m.index).split(/采样消息量[：:]/u).at(-1);
		const explicitMatches = [...prefixChunk.matchAll(/(?:对象|目标|检测对象|被检(?:测)?对象)[：:]\s*[^\r\n]{0,60}?[（(]\s*(\d{5,13})\s*[）)]/g)];
		const explicitUin = explicitMatches.length > 0 ? explicitMatches[explicitMatches.length - 1][1] : '';

		let targetUin = '';
		let explicitSelfOrAssistant = false;

		// 1) 报告正文显式写出「对象：昵称(QQ号)」时最高优先，绝不误伤发起人
		if (explicitUin) {
			if (explicitUin === cleanSelfId || explicitUin === cleanSenderId) {
				explicitSelfOrAssistant = true;
			} else {
				targetUin = explicitUin;
			}
		}

		// 2) 若助手引用了原「人机分」命令且已解析出实际被检目标
		if (!targetUin && !explicitSelfOrAssistant && headerCount === 1 && quotedCommand && typeof quotedCommand === 'object') {
			if (quotedCommand.isSelfTarget === true || (cleanSelfId && String(quotedCommand.targetUin || '') === cleanSelfId)) {
				explicitSelfOrAssistant = true;
			} else if (/^\d{5,13}$/.test(String(quotedCommand.targetUin || ''))) {
				const qTarget = String(quotedCommand.targetUin).trim();
				if (qTarget !== cleanSenderId) {
					targetUin = qTarget;
				}
			}
		}

		// 3) 行内 @UIN / OneBot mentionedUsers，并结合近期「@助手 人机分 @某人」命令修正“助手只@回调用者”场景
		if (!targetUin && !explicitSelfOrAssistant) {
			const lastLines = prefixChunk.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-2).join('\n');
			const inlineAts = [...lastLines.matchAll(/@(\d{5,13})/g)].map((x) => x[1]);
			let candidateUin = inlineAts.length > 0 ? inlineAts[inlineAts.length - 1] : '';
			if (!candidateUin && cleanMentioned.length > 0) {
				if (headerCount === 1) candidateUin = cleanMentioned.at(-1);
				else if (headerCount === matches.length && cleanMentioned.length === matches.length) candidateUin = cleanMentioned[idx];
			}

			if (headerCount === 1 && candidateUin) {
				let matchedCmd = null;
				for (let ci = cmdList.length - 1; ci >= 0; ci--) {
					const c = cmdList[ci];
					if (!c || c.consumed) continue;
					if (String(c.senderId || '') === candidateUin) {
						matchedCmd = c;
						break;
					}
				}
				if (matchedCmd) {
					matchedCmd.consumed = true;
					if (matchedCmd.isSelfTarget === true || (cleanSelfId && String(matchedCmd.targetUin || '') === cleanSelfId)) {
						explicitSelfOrAssistant = true;
						candidateUin = '';
					} else if (/^\d{5,13}$/.test(String(matchedCmd.targetUin || ''))) {
						candidateUin = String(matchedCmd.targetUin).trim();
					}
				}
			}

			if (!candidateUin && !explicitSelfOrAssistant && atSelf === true) {
				explicitSelfOrAssistant = true;
			}
			if (candidateUin && !explicitSelfOrAssistant) {
				targetUin = candidateUin;
			}
		}

		// 4) 仅在未明确指向自己/命令目标时，才回退到 reply 发送者
		if (headerCount === 1 && !targetUin && !explicitSelfOrAssistant && safeReplyUid) {
			targetUin = safeReplyUid;
		}
		if (targetUin === cleanSelfId || targetUin === cleanSenderId) {
			targetUin = '';
		}

		// 中文标签末尾没有英文单词边界。仅完整、无保留意见的标签作确定结论。
		const label = rawVerdict.replace(/[。.!！\s]+$/u, '');
		let verdict = 'suspect_ai';
		if (/^(?:human|人类|真人)$/i.test(label)) verdict = 'human';
		else if (/^(?:ai|bot|机器人|人机|纯\s*ai)$/i.test(label)) verdict = 'ai';
		else if (!/(?:suspect|select|疑似|maybe|uncertain|待观察|非\s*human)/i.test(label)) targetUin = '';
		if (!Number.isSafeInteger(sampleCount) || sampleCount <= 0) targetUin = '';

		reports.push({
			targetUin,
			sampleCount,
			aiRatioPct: ratioM ? Number(ratioM[1]) : null,
			aiAvgPct: avgM ? Number(avgM[1]) : null,
			aiSimilarityPct: simM ? Number(simM[1]) : null,
			verdict,
			rawVerdict
		});
	});

	// 同一回包对同一账号不重复裁决。冲突时保留原文供查看，但不向应用层提供可操作对象。
	const firstByTarget = new Map();
	for (const report of reports) {
		if (!report.targetUin) continue;
		const first = firstByTarget.get(report.targetUin);
		if (!first) firstByTarget.set(report.targetUin, report);
		else {
			if (first.verdict !== report.verdict) first.targetUin = '';
			report.targetUin = '';
		}
	}
	return reports;
}

export class FishShield {
	constructor({ db, getConfig, saveConfig = null, now = () => Date.now(), log = () => {} }) {
		this.db = db;
		this.getConfig = getConfig;
		this.saveConfig = saveConfig;
		this.now = now;
		this.log = log;

		this.recentActivity = new Map(); // userId -> Array<{ at, len, groupId }>
		this.inspectedMessageKeys = new Set(); // bounded idempotency cache for live + backfill dedup
		this.suspicionScores = new Map(); // userId -> { score, reasons, nickname, groupId, updatedAt }
		this.speakerProfiles = new Map(); // userId -> profile
		this.afengVerdicts = []; // recent Afeng assistant verdicts
		this.adaptiveRules = createDefaultAdaptiveRules();
		this._suspicionDirtyCount = 0;
		this._profileDirtyCount = 0;
		this.blockedBotMessages = 0;
		this.blockedSlopLines = 0;

		this._loadAdaptiveRules();
		this._loadSuspicion();
		this._loadSpeakerProfiles();
		this._loadAfengVerdicts();
	}

	_learnCfg() {
		return this.getConfig?.()?.learning ?? {};
	}

	_afengCfg(groupId = '') {
		const raw = this._learnCfg().afengDetector;
		const src = raw && typeof raw === 'object' ? raw : {};
		const normUins = (arr) => (Array.isArray(arr)
			? arr.map((x) => String(x ?? '').trim()).filter((x) => /^\d{5,13}$/.test(x))
			: []);
		const normNames = (arr) => (Array.isArray(arr)
			? arr.map((x) => String(x ?? '').trim()).filter(Boolean)
			: []);
		const normMin = (v, fallback) => {
			const n = Number(v);
			return Number.isFinite(n) ? Math.max(1, Math.min(500, Math.floor(n))) : fallback;
		};
		const globalCfg = {
			enabled: src.enabled !== false,
			assistantUins: normUins(src.assistantUins),
			assistantNames: normNames(src.assistantNames),
			minHumanSamples: normMin(src.minHumanSamples, 50),
			autoLearnVerifiedHuman: src.autoLearnVerifiedHuman !== false
		};
		const groupRules = {};
		if (src.groupRules && typeof src.groupRules === 'object' && !Array.isArray(src.groupRules)) {
			for (const [k, r] of Object.entries(src.groupRules)) {
				const gk = String(k ?? '').trim();
				if (!gk || !r || typeof r !== 'object' || Array.isArray(r)) continue;
				groupRules[gk] = {
					...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
					...(Array.isArray(r.assistantUins) ? { assistantUins: normUins(r.assistantUins) } : {}),
					...(Array.isArray(r.assistantNames) ? { assistantNames: normNames(r.assistantNames) } : {}),
					...(r.minHumanSamples !== undefined ? { minHumanSamples: normMin(r.minHumanSamples, globalCfg.minHumanSamples) } : {}),
					...(typeof r.autoLearnVerifiedHuman === 'boolean' ? { autoLearnVerifiedHuman: r.autoLearnVerifiedHuman } : {})
				};
			}
		}
		const gid = String(groupId ?? '').trim();
		const gRule = gid ? groupRules[gid] : null;
		if (!gRule) {
			return { ...globalCfg, groupRules };
		}
		return {
			enabled: typeof gRule.enabled === 'boolean' ? gRule.enabled : globalCfg.enabled,
			assistantUins: Array.isArray(gRule.assistantUins) ? gRule.assistantUins : globalCfg.assistantUins,
			assistantNames: Array.isArray(gRule.assistantNames) ? gRule.assistantNames : globalCfg.assistantNames,
			minHumanSamples: gRule.minHumanSamples ?? globalCfg.minHumanSamples,
			autoLearnVerifiedHuman: typeof gRule.autoLearnVerifiedHuman === 'boolean'
				? gRule.autoLearnVerifiedHuman
				: globalCfg.autoLearnVerifiedHuman,
			groupRules
		};
	}

	isAfengAssistant({ userId = '', nickname = '', groupId = '' } = {}) {
		const cfg = this._afengCfg(groupId);
		if (!cfg.enabled) return false;
		if (cfg.assistantUins.length === 0 && cfg.assistantNames.length === 0) return false;
		const uid = String(userId ?? '').trim();
		if (uid && cfg.assistantUins.includes(uid)) return true;
		const nick = String(nickname ?? '').trim();
		if (!nick) return false;
		return cfg.assistantNames.some((n) => nick === n || nick.startsWith(`${n}（`) || nick.startsWith(`${n}(`));
	}

	_passThreshold() {
		return clamp(this._learnCfg().humanlikePassThreshold, 55, 95, 75);
	}

	_shieldThreshold() {
		return clamp(this._learnCfg().autoShieldThreshold, 40, 100, 75);
	}

	_loadAdaptiveRules() {
		try {
			const saved = getKv(this.db, ADAPTIVE_RULES_KV_KEY, null);
			if (!saved || typeof saved !== 'object') return;
			const def = createDefaultAdaptiveRules();
			this.adaptiveRules = {
				version: Math.max(1, Math.floor(Number(saved.version) || 1)),
				learningRounds: Math.max(0, Math.floor(Number(saved.learningRounds) || 0)),
				feedbackCount: Math.max(0, Math.floor(Number(saved.feedbackCount) || 0)),
				weights: {
					slopMultiplier: clamp(saved.weights?.slopMultiplier, 0.5, 1.5, def.weights.slopMultiplier),
					fishStyleMultiplier: clamp(saved.weights?.fishStyleMultiplier, 0.5, 1.5, def.weights.fishStyleMultiplier),
					humanCueBonus: clamp(saved.weights?.humanCueBonus, 0.5, 1.5, def.weights.humanCueBonus),
					slangBonus: clamp(saved.weights?.slangBonus, 0.5, 1.5, def.weights.slangBonus)
				},
				relaxedStyleMarks: saved.relaxedStyleMarks && typeof saved.relaxedStyleMarks === 'object' ? { ...saved.relaxedStyleMarks } : {},
				learnedHumanCues: Array.isArray(saved.learnedHumanCues) ? saved.learnedHumanCues.slice(0, 40) : [],
				learnedRoboticCues: Array.isArray(saved.learnedRoboticCues) ? saved.learnedRoboticCues.slice(0, 40) : [],
				groupBaselines: saved.groupBaselines && typeof saved.groupBaselines === 'object' ? { ...saved.groupBaselines } : {},
				updatedAt: Number(saved.updatedAt || 0)
			};
		} catch { /* ignore */ }
	}

	_saveAdaptiveRules() {
		try {
			this.adaptiveRules.updatedAt = this.now();
			setKv(this.db, ADAPTIVE_RULES_KV_KEY, this.adaptiveRules, this.adaptiveRules.updatedAt);
		} catch { /* ignore read-only db */ }
	}

	_loadSuspicion() {
		try {
			const saved = getKv(this.db, SUSPICION_KV_KEY, null);
			if (!Array.isArray(saved)) return;
			const ts = this.now();
			for (const entry of saved) {
				const uid = String(entry?.userId ?? '').trim();
				if (!uid || !Number.isFinite(Number(entry?.score))) continue;
				if (ts - Number(entry?.updatedAt ?? 0) > 86_400_000) continue;
				this.suspicionScores.set(uid, {
					score: Number(entry.score),
					reasons: Array.isArray(entry.reasons) ? entry.reasons.map(String).slice(-8) : [],
					nickname: String(entry.nickname || ''),
					groupId: String(entry.groupId || ''),
					updatedAt: Number(entry.updatedAt || ts)
				});
			}
		} catch { /* ignore */ }
	}

	_saveSuspicion() {
		this._suspicionDirtyCount = 0;
		try {
			const ts = this.now();
			const rows = [];
			for (const [userId, v] of this.suspicionScores.entries()) {
				if (!v || ts - (v.updatedAt ?? 0) > 86_400_000) continue;
				rows.push({
					userId,
					score: v.score,
					reasons: v.reasons ?? [],
					nickname: v.nickname ?? '',
					groupId: v.groupId ?? '',
					updatedAt: v.updatedAt ?? ts
				});
			}
			rows.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
			setKv(this.db, SUSPICION_KV_KEY, rows.slice(0, 200), ts);
		} catch { /* ignore */ }
	}

	_loadSpeakerProfiles() {
		try {
			const saved = getKv(this.db, SPEAKER_PROFILES_KV_KEY, null);
			if (!Array.isArray(saved)) return;
			const ts = this.now();
			for (const entry of saved) {
				const uid = String(entry?.userId ?? '').trim();
				if (!uid) continue;
				if (ts - Number(entry?.updatedAt ?? 0) > PROFILE_TTL_MS) continue;
				this.speakerProfiles.set(uid, {
					userId: uid,
					nickname: String(entry.nickname || ''),
					groupId: String(entry.groupId || ''),
					msgCount: Math.max(0, Number(entry.msgCount) || 0),
					naturalCount: Math.max(0, Number(entry.naturalCount) || 0),
					roboticCount: Math.max(0, Number(entry.roboticCount) || 0),
					humanlikeScore: clamp(entry.humanlikeScore, 0, 100, 50),
					hasAiNickHint: Boolean(entry.hasAiNickHint),
					llmTier: String(entry.llmTier || ''),
					llmHumanlikeScore: Number.isFinite(Number(entry.llmHumanlikeScore)) ? Number(entry.llmHumanlikeScore) : null,
					llmReason: String(entry.llmReason || ''),
					afengVerdict: String(entry.afengVerdict || ''),
					afengSampleCount: Math.max(0, Number(entry.afengSampleCount) || 0),
					hardBreakdownCount: Math.max(0, Number(entry.hardBreakdownCount) || 0),
					softRoboticStreak: Math.max(0, Number(entry.softRoboticStreak) || 0),
					recentLens: Array.isArray(entry.recentLens) ? entry.recentLens.slice(-8).map(Number) : [],
					recentSamples: Array.isArray(entry.recentSamples) ? entry.recentSamples.slice(-6).map(String) : [],
					lastMessageAt: Number(entry.lastMessageAt || entry.updatedAt || ts),
					updatedAt: Number(entry.updatedAt || ts)
				});
			}
		} catch { /* ignore */ }
	}

	_loadAfengVerdicts() {
		try {
			const saved = getKv(this.db, AFENG_VERDICTS_KV_KEY, null);
			if (Array.isArray(saved)) {
				this.afengVerdicts = saved.slice(0, 60);
			}
		} catch { /* ignore */ }
	}

	_saveAfengVerdicts() {
		try {
			setKv(this.db, AFENG_VERDICTS_KV_KEY, this.afengVerdicts.slice(0, 60), this.now());
		} catch { /* ignore */ }
	}

	listAfengVerdicts({ limit = 20 } = {}) {
		return this.afengVerdicts.slice(0, Math.max(1, Number(limit) || 20));
	}

	_saveSpeakerProfiles() {
		this._profileDirtyCount = 0;
		try {
			const ts = this.now();
			const rows = [];
			for (const p of this.speakerProfiles.values()) {
				if (!p || ts - (p.updatedAt ?? 0) > PROFILE_TTL_MS) continue;
				rows.push({
					...p,
					recentLens: (p.recentLens || []).slice(-8),
					recentSamples: (p.recentSamples || []).slice(-6)
				});
			}
			rows.sort((a, b) => (b.hasAiNickHint ? 1 : 0) - (a.hasAiNickHint ? 1 : 0) || b.updatedAt - a.updatedAt);
			setKv(this.db, SPEAKER_PROFILES_KV_KEY, rows.slice(0, 500), ts);
		} catch { /* ignore */ }
	}

	_mergeSpeakerProfile(uid, evProfile, now = this.now()) {
		const existing = this.speakerProfiles.get(uid);
		const merged = {
			...evProfile,
			nickname: String(evProfile?.nickname || existing?.nickname || ''),
			groupId: String(evProfile?.groupId || existing?.groupId || ''),
			hasAiNickHint: Boolean(evProfile?.hasAiNickHint || existing?.hasAiNickHint),
			llmTier: existing?.llmTier || evProfile?.llmTier || '',
			llmHumanlikeScore: Number.isFinite(Number(existing?.llmHumanlikeScore))
				? Number(existing.llmHumanlikeScore)
				: (evProfile?.llmHumanlikeScore ?? null),
			llmReason: existing?.llmReason || evProfile?.llmReason || '',
			afengVerdict: existing?.afengVerdict || evProfile?.afengVerdict || '',
			afengSampleCount: Math.max(Number(existing?.afengSampleCount) || 0, Number(evProfile?.afengSampleCount) || 0),
			lastMessageAt: Number(evProfile?.updatedAt || existing?.lastMessageAt || now),
			updatedAt: now
		};
		this.speakerProfiles.set(uid, merged);
		return merged;
	}

	flush() {
		if (this._suspicionDirtyCount > 0 || this.suspicionScores.size > 0) {
			this._saveSuspicion();
		}
		if (this._profileDirtyCount > 0 || this.speakerProfiles.size > 0) {
			this._saveSpeakerProfiles();
		}
		if (this.adaptiveRules.updatedAt > 0) {
			this._saveAdaptiveRules();
		}
		if (this.afengVerdicts.length > 0) {
			this._saveAfengVerdicts();
		}
	}

	_getMasterUins() {
		const out = new Set();
		const cfgMaster = String(this.getConfig?.()?.qq?.masterQqUin ?? '').trim();
		if (/^\d{5,13}$/.test(cfgMaster)) out.add(cfgMaster);
		if (this.db) {
			try {
				for (const r of this.db.prepare("SELECT qq_uin FROM person WHERE is_master = 1 AND qq_uin IS NOT NULL AND qq_uin <> ''").all()) {
					const u = String(r.qq_uin || '').trim();
					if (/^\d{5,13}$/.test(u)) out.add(u);
				}
			} catch { /* ignore */ }
		}
		return out;
	}

	_isMasterUin(userId) {
		const uid = String(userId ?? '').trim();
		if (!uid) return false;
		return this._getMasterUins().has(uid);
	}

	syncFromConfig() {
		const learn = this._learnCfg();
		const ts = this.now();
		// 自愈：主人 QQ 绝不允许留在非手动屏蔽表中（防止既往助手误判遗留）
		let healed = 0;
		for (const mUid of this._getMasterUins()) {
			try {
				const res = this.db.prepare("DELETE FROM shielded_bots WHERE user_id = ? AND status = 'shielded' AND source <> 'manual'").run(mUid);
				if (Number(res?.changes || 0) > 0) healed += Number(res.changes);
			} catch { /* ignore */ }
			this.suspicionScores.delete(mUid);
		}
		if (healed > 0) {
			this._saveSuspicion();
			this.log('info', `[fish-core] 已自动解除主人 QQ 的历史误判屏蔽 (${healed} 条)`);
		}
		for (const uid of Array.isArray(learn.manualBotBlockList) ? learn.manualBotBlockList : []) {
			const clean = String(uid ?? '').trim();
			if (!/^\d{5,13}$/.test(clean)) continue;
			this.db.prepare(`
				INSERT INTO shielded_bots (user_id, source, status, score, reason, evidence_json, hit_count, created_at, updated_at)
				VALUES (?, 'manual', 'shielded', 100, '配置手动屏蔽', '["config"]', 1, ?, ?)
				ON CONFLICT(user_id) DO UPDATE SET
					source = 'manual',
					status = 'shielded',
					score = MAX(shielded_bots.score, 100),
					updated_at = CASE WHEN shielded_bots.status <> 'shielded' THEN excluded.updated_at ELSE shielded_bots.updated_at END
			`).run(clean, ts, ts);
		}
		for (const uid of Array.isArray(learn.botWhitelist) ? learn.botWhitelist : []) {
			const clean = String(uid ?? '').trim();
			if (!/^\d{5,13}$/.test(clean)) continue;
			this.db.prepare(`
				INSERT INTO shielded_bots (user_id, source, status, score, reason, evidence_json, hit_count, created_at, updated_at)
				VALUES (?, 'manual', 'whitelisted', 90, '配置白名单认人', '["whitelist"]', 1, ?, ?)
				ON CONFLICT(user_id) DO UPDATE SET
					source = 'manual',
					status = 'whitelisted',
					updated_at = CASE WHEN shielded_bots.status <> 'whitelisted' THEN excluded.updated_at ELSE shielded_bots.updated_at END
			`).run(clean, ts, ts);
		}
	}

	_syncConfigListsRemoval(uid, { removeWhitelist = false, removeBlock = false } = {}) {
		if (typeof this.saveConfig !== 'function') return;
		const cur = this._learnCfg();
		const patch = {};
		let dirty = false;
		if (removeBlock && Array.isArray(cur.manualBotBlockList)) {
			const nextBlock = cur.manualBotBlockList.map(String).filter((x) => x !== uid);
			if (nextBlock.length !== cur.manualBotBlockList.length) {
				patch.manualBotBlockList = nextBlock;
				dirty = true;
			}
		}
		if (removeWhitelist && Array.isArray(cur.botWhitelist)) {
			const nextWl = cur.botWhitelist.map(String).filter((x) => x !== uid);
			if (nextWl.length !== cur.botWhitelist.length) {
				patch.botWhitelist = nextWl;
				dirty = true;
			}
		}
		if (dirty) {
			try { this.saveConfig({ learning: patch }); } catch { /* ignore */ }
		}
	}

	isHardManualWhitelisted(userId) {
		const uid = String(userId ?? '').trim();
		if (!uid) return false;
		if (this._isMasterUin(uid)) return true;
		const cfg = this.getConfig?.() ?? {};
		const wl = Array.isArray(cfg.learning?.botWhitelist) ? cfg.learning.botWhitelist.map(String) : [];
		if (wl.includes(uid)) return true;
		const row = this.db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = ? AND status = 'whitelisted' AND source = 'manual'").get(uid);
		return Boolean(row);
	}

	isMasterOrWhitelisted(userId) {
		const uid = String(userId ?? '').trim();
		if (!uid) return false;
		if (this.isHardManualWhitelisted(uid)) return true;
		const row = this.db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = ? AND status = 'whitelisted'").get(uid);
		return Boolean(row);
	}

	_getWhitelistEntry(userId) {
		const uid = String(userId ?? '').trim();
		if (!uid) return null;
		return this.db.prepare("SELECT * FROM shielded_bots WHERE user_id = ? AND status = 'whitelisted'").get(uid) || null;
	}

	_isVerifiedHuman(userId) {
		// 通行权限不代表来源可信。混合证据或无法解析的旧记录都不加真人权重。
		const entry = this._getWhitelistEntry(userId);
		if (!entry) return false;
		try {
			const tags = JSON.parse(entry.evidence_json);
			return Array.isArray(tags) && !tags.includes('high_humanlike_ai') &&
				(tags.includes('afeng_human_verified') || (entry.source === 'manual' && tags.includes('whitelist')));
		} catch { return false; }
	}

	isShielded(userId) {
		const uid = String(userId ?? '').trim();
		if (!uid || this.isMasterOrWhitelisted(uid)) return null;
		const row = this.db.prepare("SELECT * FROM shielded_bots WHERE user_id = ? AND status = 'shielded'").get(uid);
		if (row) return row;
		const manualList = Array.isArray(this._learnCfg().manualBotBlockList)
			? this._learnCfg().manualBotBlockList.map(String)
			: [];
		if (manualList.includes(uid)) {
			return {
				user_id: uid,
				source: 'manual',
				status: 'shielded',
				score: 100,
				reason: '配置手动屏蔽',
				hit_count: 1
			};
		}
		return null;
	}

	/**
	 * 区分群聊 Bot 链身份（仅 'human' 可将 20 条连续非真人链清零）：
	 * 高拟人 AI 白名单（ai_whitelisted）在群管眼里仍可能计入 bot/susp 链。
	 */
	classifyChainIdentity(userId, { senderIsBot = false, isMaster = false } = {}) {
		const uid = String(userId ?? '').trim();
		if (senderIsBot || isOfficialQqBotUin(uid)) return 'bot';
		if (isMaster || (uid && this.isHardManualWhitelisted(uid))) return 'human';
		if (!uid) return 'susp';
		if (this.isShielded(uid)) return 'bot';
		const wl = this._getWhitelistEntry(uid);
		const profile = this.speakerProfiles.get(uid);
		let isAiWhitelisted = false;
		if (wl) {
			try {
				const tags = JSON.parse(String(wl.evidence_json || '[]'));
				if (Array.isArray(tags) && tags.includes('high_humanlike_ai')) isAiWhitelisted = true;
			} catch { /* ignore */ }
		}
		if (isAiWhitelisted || profile?.llmTier === 'high_humanlike_ai' || profile?.hasAiNickHint) {
			return 'ai_whitelisted';
		}
		if (this.suspicionScores.has(uid) || profile?.afengVerdict === 'suspect_ai' || profile?.llmTier === 'suspect_ai') {
			return 'susp';
		}
		return 'human';
	}

	/**
	 * 解耦「学习防污染 (isShielded)」与「拒回直接 @/引用」：
	 * 仅平台 Bot、主人手动拉黑、或确定性机械故障（官方号段/报错JSON/明确自称bot）才硬屏蔽直接 @；
	 * 其余软自动判定（AUC 波动）默认仅隔离语料学习，不吞掉真人 @。
	 */
	shouldBlockDirectReply(userId, { senderIsBot = false, shieldRes = null } = {}) {
		const uid = String(userId ?? '').trim();
		if (senderIsBot || isOfficialQqBotUin(uid)) return true;
		const row = (shieldRes && shieldRes.source) ? shieldRes : this.isShielded(uid);
		if (!row) return false;
		if (row.source === 'manual') return true;
		const reasonText = `${row.reason || ''} ${row.evidence_json || ''}`;
		if (/QQ官方机器人号段|API\/审核报错JSON|明确自称机器人\/Bot|bot_api_error/i.test(reasonText)) {
			return true;
		}
		return this._learnCfg().autoBlockSoftShieldReplies === true;
	}

	_collectRecentSamplesForFeedback(uid) {
		const usable = text => text && !learningExclusion(text) && !isPurePlaceholderOrEmpty(text);
		const profile = this.speakerProfiles.get(uid);
		if (profile?.recentSamples?.length) {
			return profile.recentSamples.filter(usable);
		}
		try {
			const person = this.db.prepare('SELECT canonical_id FROM person WHERE qq_uin = ? LIMIT 1').get(uid);
			if (person?.canonical_id) {
				const rows = this.db.prepare(
					"SELECT content FROM event_ledger WHERE owner_id = ? AND role = 'user' AND channel_id LIKE 'group:%' ORDER BY created_at DESC LIMIT 8"
				).all(`user:${person.canonical_id}`);
				const collected = rows.map(r => r.content).filter(usable).map(s => s.slice(0, 100));
				if (collected.length > 0) return collected;
			}
			const qRows = this.db.prepare(
				"SELECT text FROM quote_map WHERE channel_id LIKE 'group:%' AND sender_id = ? AND is_self = 0 ORDER BY created_at DESC LIMIT 8"
			).all(uid);
			return qRows.map(r => r.text).filter(usable).map(s => s.slice(0, 100));
		} catch {
			return [];
		}
	}

	/** 根据人工确认（放行高拟人AI / 认人 / 手动屏蔽）反向微调自适应规则权重。 */
	_calibrateFromFeedback(uid, action, nickname = '') {
		const cfg = this._learnCfg();
		if (cfg.adaptiveHumanlikeRules === false) return;
		const samples = this._collectRecentSamplesForFeedback(uid);
		const rules = this.adaptiveRules;
		let changed = false;

		if (action === 'approve_humanlike') {
			for (const sample of samples) {
				for (const [re, , label] of FISH_STYLE_MARKS) {
					if (re.test(sample)) {
						const prev = clamp(rules.relaxedStyleMarks[label], 0.3, 1.0, 1.0);
						rules.relaxedStyleMarks[label] = Math.round(Math.max(0.3, prev * 0.75) * 100) / 100;
						changed = true;
					}
				}
				rules.learnedRoboticCues = rules.learnedRoboticCues.filter((c) => !sample.includes(c.text));
			}
			rules.weights.humanCueBonus = Math.round(Math.min(1.5, (rules.weights.humanCueBonus || 1) + 0.04) * 100) / 100;
			rules.feedbackCount += 1;
			rules.version += 1;
			changed = true;

			const profile = this.speakerProfiles.get(uid);
			if (profile) {
				profile.humanlikeScore = Math.max(profile.humanlikeScore, 85);
				profile.hardBreakdownCount = 0;
				profile.llmTier = 'high_humanlike_ai';
				if (nickname && !profile.nickname) profile.nickname = nickname;
				this._saveSpeakerProfiles();
			}
		} else if (action === 'shield_bot') {
			for (const sample of samples) {
				const sl = scoreSlop(sample, { scene: 'casual_chat', userLength: 16 });
				if (sl.score >= 1.5) {
					rules.weights.slopMultiplier = Math.round(Math.min(1.45, (rules.weights.slopMultiplier || 1) + 0.04) * 100) / 100;
				}
				const fs = scoreFishStyle(sample, rules);
				if (fs.score >= 2) {
					rules.weights.fishStyleMultiplier = Math.round(Math.min(1.45, (rules.weights.fishStyleMultiplier || 1) + 0.04) * 100) / 100;
				}
			}
			rules.feedbackCount += 1;
			rules.version += 1;
			changed = true;
		}

		if (changed) {
			this._saveAdaptiveRules();
		}
	}

	shieldManual(userId, { nickname = '', groupId = '', reason = '主人手动屏蔽' } = {}) {
		const uid = String(userId ?? '').trim();
		if (!/^\d{5,13}$/.test(uid)) {
			return { ok: false, error: `非法 QQ 号: ${userId}` };
		}
		const master = String(this.getConfig?.()?.qq?.masterQqUin ?? '').trim();
		if (master && uid === master) {
			return { ok: false, error: '不能将主人 QQ 加入其他鱼屏蔽名单' };
		}
		const ts = this.now();
		this._calibrateFromFeedback(uid, 'shield_bot', nickname);
		this.suspicionScores.delete(uid);
		this._saveSuspicion();
		this.db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES (?, 'manual', 'shielded', 100, ?, ?, ?, '["manual"]', 1, ?, ?)
			ON CONFLICT(user_id) DO UPDATE SET
				source = 'manual',
				status = 'shielded',
				score = 100,
				nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE shielded_bots.nickname END,
				group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE shielded_bots.group_id END,
				reason = excluded.reason,
				evidence_json = excluded.evidence_json,
				updated_at = excluded.updated_at
		`).run(uid, String(nickname || ''), String(groupId || ''), String(reason || '主人手动屏蔽'), ts, ts);

		if (typeof this.saveConfig === 'function') {
			const cur = this._learnCfg();
			const manualList = [...new Set([...(cur.manualBotBlockList ?? []).map(String), uid])];
			const whitelist = (cur.botWhitelist ?? []).map(String).filter((x) => x !== uid);
			this.saveConfig({ learning: { manualBotBlockList: manualList, botWhitelist: whitelist } });
		}
		return { ok: true, userId: uid, source: 'manual', status: 'shielded' };
	}

	unshield(userId, { whitelist = false, nickname = '', groupId = '', reason = '主人手动放行', highHumanlike = false } = {}) {
		const uid = String(userId ?? '').trim();
		if (!/^\d{5,13}$/.test(uid)) {
			return { ok: false, error: `非法 QQ 号: ${userId}` };
		}
		const ts = this.now();
		this.suspicionScores.delete(uid);
		this._saveSuspicion();

		if (whitelist) {
			this._calibrateFromFeedback(uid, 'approve_humanlike', nickname);
			const evJson = highHumanlike ? '["high_humanlike_ai","manual"]' : '["whitelist"]';
			const scoreVal = highHumanlike ? 90 : 85;
			this.db.prepare(`
				INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
				VALUES (?, 'manual', 'whitelisted', ?, ?, ?, ?, ?, 1, ?, ?)
				ON CONFLICT(user_id) DO UPDATE SET
					source = 'manual',
					status = 'whitelisted',
					score = excluded.score,
					nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE shielded_bots.nickname END,
					group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE shielded_bots.group_id END,
					reason = excluded.reason,
					evidence_json = excluded.evidence_json,
					updated_at = excluded.updated_at
			`).run(uid, scoreVal, String(nickname || ''), String(groupId || ''), String(reason || '主人手动认人为真人'), evJson, ts, ts);
		} else {
			this.db.prepare('DELETE FROM shielded_bots WHERE user_id = ?').run(uid);
			const profile = this.speakerProfiles.get(uid);
			if (profile) {
				profile.hardBreakdownCount = 0;
				this._saveSpeakerProfiles();
			}
		}

		if (typeof this.saveConfig === 'function') {
			const cur = this._learnCfg();
			const manualList = (cur.manualBotBlockList ?? []).map(String).filter((x) => x !== uid);
			let whitelistArr = (cur.botWhitelist ?? []).map(String);
			if (whitelist) whitelistArr = [...new Set([...whitelistArr, uid])];
			else whitelistArr = whitelistArr.filter((x) => x !== uid);
			this.saveConfig({ learning: { manualBotBlockList: manualList, botWhitelist: whitelistArr } });
		}
		return { ok: true, userId: uid, whitelisted: Boolean(whitelist), highHumanlike: Boolean(highHumanlike) };
	}

	whitelistHuman(userId, opts = {}) {
		return this.unshield(userId, { ...opts, whitelist: true, highHumanlike: false, reason: opts.reason || '主人确认为真人好友' });
	}

	allowHighHumanlike(userId, opts = {}) {
		return this.unshield(userId, {
			...opts,
			whitelist: true,
			highHumanlike: true,
			reason: opts.reason || '主人确认为高拟人AI放行'
		});
	}

	listEntries({ status = '' } = {}) {
		if (status) {
			return this.db.prepare('SELECT * FROM shielded_bots WHERE status = ? ORDER BY updated_at DESC').all(String(status));
		}
		return this.db.prepare('SELECT * FROM shielded_bots ORDER BY updated_at DESC').all();
	}

	listSuspected() {
		const threshold = this._shieldThreshold();
		const now = this.now();
		const out = [];
		for (const [uid, v] of this.suspicionScores.entries()) {
			if (!v || now - (v.updatedAt ?? 0) > 86_400_000) continue;
			if (this.isMasterOrWhitelisted(uid) || this.isShielded(uid)) continue;
			const elapsedH = Math.max(0, (now - (v.updatedAt ?? now)) / 3_600_000);
			const decayed = Math.round(Number(v.score || 0) * Math.pow(0.5, elapsedH / 6) * 10) / 10;
			if (decayed < 20) continue;
			const profile = this.speakerProfiles.get(uid);
			out.push({
				userId: uid,
				nickname: v.nickname || profile?.nickname || '',
				groupId: v.groupId || profile?.groupId || '',
				score: decayed,
				threshold,
				humanlikeScore: profile ? Math.round(profile.humanlikeScore) : null,
				msgCount: profile?.msgCount || 0,
				hasAiNickHint: Boolean(profile?.hasAiNickHint || AI_NICK_HINT_RE.test(v.nickname || '')),
				afengVerdict: profile?.afengVerdict || '',
				reasons: Array.isArray(v.reasons) ? v.reasons : [],
				updatedAt: v.updatedAt || now
			});
		}
		out.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
		return out;
	}

	listHumanlikeProfiles({ limit = 300 } = {}) {
		const ts = this.now();
		const entriesByUid = new Map();
		for (const row of this.listEntries()) {
			entriesByUid.set(String(row.user_id), row);
		}
		const suspectedSet = new Set(this.listSuspected().map((s) => String(s.userId)));
		const items = [];
		for (const p of this.speakerProfiles.values()) {
			if (!p || ts - (p.updatedAt ?? 0) > PROFILE_TTL_MS) continue;
			if (p.msgCount <= 0) continue;
			const dbRow = entriesByUid.get(p.userId);
			const nick = p.nickname || dbRow?.nickname || '';
			const hasAiNickHint = Boolean(p.hasAiNickHint || AI_NICK_HINT_RE.test(nick));
			const isWhitelisted = dbRow?.status === 'whitelisted';
			const isShielded = dbRow?.status === 'shielded';
			const isHighHumanlike = isWhitelisted && String(dbRow?.evidence_json || '').includes('high_humanlike_ai');
			const isSuspected = !isShielded && !isWhitelisted && suspectedSet.has(p.userId);
			const isAiCandidate = !isShielded && !isWhitelisted && !isSuspected && (hasAiNickHint || p.llmTier === 'high_humanlike_ai');
			const status = isShielded
				? 'shielded'
				: (isHighHumanlike
					? 'humanlike_ai'
					: (isWhitelisted
						? 'whitelist'
						: (isSuspected
							? 'suspected'
							: (isAiCandidate ? 'ai_candidate' : 'normal'))));
			items.push({
				userId: p.userId,
				nickname: nick,
				groupId: p.groupId || dbRow?.group_id || '',
				humanlikeScore: Math.round(p.humanlikeScore),
				msgCount: p.msgCount,
				naturalCount: p.naturalCount,
				roboticCount: p.roboticCount,
				hasAiNickHint,
				isSuspected,
				isAiCandidate,
				llmTier: p.llmTier || '',
				llmReason: p.llmReason || '',
				afengVerdict: p.afengVerdict || '',
				isWhitelisted,
				isHighHumanlike,
				isShielded,
				status,
				source: dbRow?.source || '',
				lastMessageAt: p.lastMessageAt || p.updatedAt,
				updatedAt: p.updatedAt
			});
		}
		const passThreshold = this._passThreshold();
		items.sort((a, b) => {
			const prioA = (a.isHighHumanlike ? 4 : 0) + ((a.isAiCandidate || a.hasAiNickHint) ? 2 : 0) + (a.humanlikeScore >= passThreshold ? 1 : 0);
			const prioB = (b.isHighHumanlike ? 4 : 0) + ((b.isAiCandidate || b.hasAiNickHint) ? 2 : 0) + (b.humanlikeScore >= passThreshold ? 1 : 0);
			return prioB - prioA || b.msgCount - a.msgCount || b.updatedAt - a.updatedAt;
		});
		return items.slice(0, Math.max(1, Number(limit) || 300));
	}

	getAdaptiveRulesSummary() {
		const r = this.adaptiveRules;
		return {
			version: r.version,
			learningRounds: r.learningRounds,
			feedbackCount: r.feedbackCount,
			weights: { ...r.weights },
			relaxedStyleMarks: { ...r.relaxedStyleMarks },
			learnedHumanCues: (r.learnedHumanCues || []).slice(0, 15).map((c) => c.text),
			learnedRoboticCues: (r.learnedRoboticCues || []).slice(0, 15).map((c) => c.text),
			groupBaselinesCount: Object.keys(r.groupBaselines || {}).length,
			updatedAt: r.updatedAt
		};
	}

	stats() {
		const rows = this.db.prepare('SELECT source, status, evidence_json, COUNT(*) AS cnt FROM shielded_bots GROUP BY source, status, evidence_json').all();
		let manualShielded = 0;
		let autoShielded = 0;
		let manualWhitelisted = 0;
		let autoWhitelisted = 0;
		let highHumanlikeWhitelisted = 0;
		for (const r of rows) {
			if (r.status === 'whitelisted') {
				if (r.source === 'auto') autoWhitelisted += r.cnt;
				else manualWhitelisted += r.cnt;
				if (String(r.evidence_json || '').includes('high_humanlike_ai')) {
					highHumanlikeWhitelisted += r.cnt;
				}
			} else if (r.status === 'shielded') {
				if (r.source === 'manual') manualShielded += r.cnt;
				else autoShielded += r.cnt;
			}
		}
		const profilesAll = this.listHumanlikeProfiles({ limit: 500 });
		const normalSpeakersCount = profilesAll.filter((p) => p.status === 'normal').length;
		const aiCandidateCount = profilesAll.filter((p) => p.status === 'ai_candidate').length;
		const whitelisted = manualWhitelisted + autoWhitelisted;
		return {
			shieldedCount: manualShielded + autoShielded,
			whitelistCount: whitelisted,
			suspectedCount: this.listSuspected().length,
			observedSpeakersCount: profilesAll.length,
			normalSpeakersCount,
			aiCandidateCount,
			manualShielded,
			autoShielded,
			whitelisted,
			manualWhitelisted,
			autoWhitelisted,
			highHumanlikeWhitelisted,
			blockedBotMessages: this.blockedBotMessages,
			blockedSlopLines: this.blockedSlopLines,
			adaptiveVersion: this.adaptiveRules.version,
			learningRounds: this.adaptiveRules.learningRounds,
			feedbackCount: this.adaptiveRules.feedbackCount,
			afengVerdictsCount: this.afengVerdicts.length
		};
	}

	pruneMemoryMaps(now = this.now()) {
		if (this.recentActivity.size > 500) {
			for (const [k, arr] of this.recentActivity.entries()) {
				const last = arr[arr.length - 1]?.at ?? 0;
				if (now - last > 60_000) this.recentActivity.delete(k);
			}
			while (this.recentActivity.size > 400) {
				const first = this.recentActivity.keys().next().value;
				if (first === undefined) break;
				this.recentActivity.delete(first);
			}
		}
		if (this.suspicionScores.size > 500) {
			for (const [k, v] of this.suspicionScores.entries()) {
				if (now - (v?.updatedAt ?? 0) > 86_400_000) this.suspicionScores.delete(k);
			}
			while (this.suspicionScores.size > 400) {
				const first = this.suspicionScores.keys().next().value;
				if (first === undefined) break;
				this.suspicionScores.delete(first);
			}
		}
		if (this.speakerProfiles.size > 300) {
			for (const [k, v] of this.speakerProfiles.entries()) {
				if (now - (v?.updatedAt ?? 0) > PROFILE_TTL_MS) this.speakerProfiles.delete(k);
			}
			while (this.speakerProfiles.size > 260) {
				const first = this.speakerProfiles.keys().next().value;
				if (first === undefined) break;
				this.speakerProfiles.delete(first);
			}
		}
	}

	_getGroupSlangTerms(groupId) {
		if (!this.db || !groupId) return [];
		try {
			const rows = this.db.prepare(
				'SELECT term FROM slang_entries WHERE scope = ? ORDER BY use_count DESC, updated_at DESC LIMIT 30'
			).all(`group:${String(groupId)}`);
			return rows.map((r) => String(r.term || '')).filter((t) => t.length >= 2);
		} catch {
			return [];
		}
	}

	_updateSpeakerProfile({ uid, nickname, groupId, cleanText, turnHuman, hasAiNickHint, now }) {
		let profile = this.speakerProfiles.get(uid);
		if (!profile) {
			profile = {
				userId: uid,
				nickname: String(nickname || ''),
				groupId: String(groupId || ''),
				msgCount: 0,
				naturalCount: 0,
				roboticCount: 0,
				humanlikeScore: 50,
				hasAiNickHint: Boolean(hasAiNickHint),
				llmTier: '',
				llmHumanlikeScore: null,
				llmReason: '',
				hardBreakdownCount: 0,
				softRoboticStreak: 0,
				recentLens: [],
				recentSamples: [],
				lastMessageAt: now,
				updatedAt: now
			};
			this.speakerProfiles.set(uid, profile);
		}
		if (nickname) profile.nickname = String(nickname);
		if (groupId) profile.groupId = String(groupId);
		if (hasAiNickHint) profile.hasAiNickHint = true;

		const charLen = [...cleanText].length;
		const isRoboticTurn = turnHuman.slop.score >= 2.5 ||
			(turnHuman.fishStyle.hasStrongMark && turnHuman.fishStyle.score >= 3.0) ||
			turnHuman.learnedRoboticHits > 0 ||
			Boolean(turnHuman.cadence?.hit) ||
			Boolean(turnHuman.tradDrift) ||
			Boolean(turnHuman.hasBotApiError) ||
			BOT_OUTPUT_RE.test(cleanText) ||
			BOT_EXPLICIT_SELF_RE.test(cleanText);
		const isNaturalTurn = turnHuman.score >= 65 &&
			turnHuman.slop.score === 0 &&
			!turnHuman.fishStyle.hasStrongMark &&
			turnHuman.fishStyle.score <= 2.0 &&
			!turnHuman.cadence?.hit &&
			!turnHuman.tradDrift &&
			!turnHuman.hasBotApiError &&
			!BOT_OUTPUT_RE.test(cleanText) || false;
		const cleanNatural = isNaturalTurn && !BOT_EXPLICIT_SELF_RE.test(cleanText);

		profile.msgCount += 1;
		if (cleanNatural) profile.naturalCount += 1;
		if (isRoboticTurn) profile.roboticCount += 1;

		const alpha = profile.msgCount <= 1 ? 1.0 : 0.45;
		profile.humanlikeScore = Math.round(clamp(profile.humanlikeScore * (1 - alpha) + turnHuman.score * alpha, 0, 100, turnHuman.score) * 10) / 10;
		if (cleanText) {
			profile.recentLens.push(charLen);
			if (profile.recentLens.length > 8) profile.recentLens.shift();
			profile.recentSamples.push(cleanText.slice(0, 100));
			if (profile.recentSamples.length > 6) profile.recentSamples.shift();
		}
		profile.lastMessageAt = now;
		profile.updatedAt = now;

		this._profileDirtyCount += 1;
		if (this._profileDirtyCount >= 6) {
			this._saveSpeakerProfiles();
		}
		return profile;
	}

	_promoteHighHumanlike({ uid, nickname = '', groupId = '', humanlikeScore = 80, evidenceTag = 'behavior_verified', now = this.now() }) {
		if (this.isHardManualWhitelisted(uid)) return false;
		const manualRow = this.db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = ? AND source = 'manual' AND status = 'shielded'").get(uid);
		if (manualRow) return false;
		this.suspicionScores.delete(uid);
		this._saveSuspicion();
		const scoreRounded = Math.round(clamp(humanlikeScore, 60, 100, 80));
		const reason = `高拟人AI模型自动放行 (拟人分 ${scoreRounded})`;
		const evidence = JSON.stringify(['high_humanlike_ai', evidenceTag]);
		this.db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES (?, 'auto', 'whitelisted', ?, ?, ?, ?, ?, 1, ?, ?)
			ON CONFLICT(user_id) DO UPDATE SET
				source = 'auto',
				status = 'whitelisted',
				score = excluded.score,
				nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE shielded_bots.nickname END,
				group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE shielded_bots.group_id END,
				reason = excluded.reason,
				evidence_json = excluded.evidence_json,
				updated_at = excluded.updated_at
		`).run(uid, scoreRounded, String(nickname || ''), String(groupId || ''), reason, evidence, now, now);
		this.log('info', `[fish-core] 已自动放行高拟人 AI 模型 ${uid} (${nickname || '无名'})，拟人分=${scoreRounded}`);
		return true;
	}

	_applySuspicionDelta({ userId, nickname = '', groupId = '', delta = 0, reasons = [], humanlikeScore = 50, highHumanlike = false, now = this.now() }) {
		const uid = String(userId ?? '').trim();
		const threshold = this._shieldThreshold();

		const prev = this.suspicionScores.get(uid);
		let baseScore = 0;
		let combinedReasons = [...reasons];
		if (prev && now - prev.updatedAt <= 86_400_000) {
			const elapsedH = Math.max(0, (now - prev.updatedAt) / 3_600_000);
			baseScore = prev.score * Math.pow(0.5, elapsedH / 6);
			combinedReasons = [...new Set([...(prev.reasons || []), ...reasons])].slice(-8);
		}

		const nextScore = Math.max(0, Math.round((baseScore + delta) * 10) / 10);
		if (delta > 0 && nextScore >= threshold) {
			this.suspicionScores.delete(uid);
			this._saveSuspicion();
			this.blockedBotMessages += 1;
			const finalReason = combinedReasons.join('；') || '多维行为特征触发自动防污染屏蔽';
			this.db.prepare(`
				INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
				VALUES (?, 'auto', 'shielded', ?, ?, ?, ?, ?, 1, ?, ?)
				ON CONFLICT(user_id) DO UPDATE SET
					source = 'auto',
					status = 'shielded',
					score = excluded.score,
					nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE shielded_bots.nickname END,
					group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE shielded_bots.group_id END,
					reason = excluded.reason,
					evidence_json = excluded.evidence_json,
					hit_count = shielded_bots.hit_count + 1,
					updated_at = excluded.updated_at
			`).run(uid, nextScore, String(nickname || ''), String(groupId || ''), finalReason, JSON.stringify(combinedReasons), now, now);
			this.log('warn', `[fish-core] 已自动屏蔽低质/模板其他鱼 ${uid} (${nickname || '无名'})，原因=${finalReason}`);
			return {
				shielded: true,
				source: 'auto',
				reason: finalReason,
				score: nextScore,
				humanlikeScore: Math.round(humanlikeScore),
				highHumanlike,
				newlyShielded: true
			};
		}

		if (delta > 0) {
			this.suspicionScores.set(uid, {
				score: nextScore,
				reasons: combinedReasons,
				nickname: String(nickname || prev?.nickname || ''),
				groupId: String(groupId || prev?.groupId || ''),
				updatedAt: now
			});
			this._suspicionDirtyCount += 1;
			if (this._suspicionDirtyCount >= 5) {
				this._saveSuspicion();
			}
		} else if (delta < 0 && prev) {
			if (nextScore <= 0) {
				this.suspicionScores.delete(uid);
			} else {
				this.suspicionScores.set(uid, {
					score: nextScore,
					reasons: prev.reasons ?? [],
					nickname: String(nickname || prev.nickname || ''),
					groupId: String(groupId || prev.groupId || ''),
					updatedAt: now
				});
			}
			this._suspicionDirtyCount += 1;
			if (this._suspicionDirtyCount >= 5) {
				this._saveSuspicion();
			}
		}
		return {
			shielded: false,
			score: nextScore,
			humanlikeScore: Math.round(humanlikeScore),
			highHumanlike,
			reasons: combinedReasons
		};
	}

	inspectMessage({ userId, nickname = '', groupId = '', text = '', senderIsBot = false, msgId = '', fromBackfill = false, now = this.now() } = {}) {
		const uid = String(userId ?? '').trim();
		if (!uid) return { shielded: false, score: 0, humanlikeScore: 50, reasons: [] };
		this.pruneMemoryMaps(now);

		// 1. 主人及手动白名单永远免疫
		if (this.isHardManualWhitelisted(uid)) {
			return { shielded: false, immune: true, score: 0, humanlikeScore: 100, reasons: [] };
		}

		const existingShield = this.db.prepare("SELECT * FROM shielded_bots WHERE user_id = ? AND status = 'shielded'").get(uid);
		if (existingShield || (Array.isArray(this._learnCfg().manualBotBlockList) && this._learnCfg().manualBotBlockList.map(String).includes(uid))) {
			this.blockedBotMessages += 1;
			if (existingShield) {
				// 仅累计命中次数，保留 updated_at 作为标签裁决时间戳，便于每日重扫判断屏蔽后的新增发言
				this.db.prepare('UPDATE shielded_bots SET hit_count = hit_count + 1 WHERE user_id = ?').run(uid);
			}
			const row = existingShield || this.isShielded(uid);
			return {
				shielded: true,
				source: row?.source || 'manual',
				reason: row?.reason || '配置手动屏蔽',
				newlyShielded: false,
				humanlikeScore: Math.round(this.speakerProfiles.get(uid)?.humanlikeScore ?? 20)
			};
		}

		const cfg = this._learnCfg();
		// 拒记和转发不用于说话人画像；协议标志仍可独立于正文生效。
		const raw = String(text ?? '').trim();
		const rawText = learningExclusion(raw) ? '' : raw;
		const cleanText = stripSurfaceArtifacts(rawText);
		const prevProfile = this.speakerProfiles.get(uid) || null;
		const platformBot = senderIsBot || isOfficialQqBotUin(uid);
		if (!platformBot && isPurePlaceholderOrEmpty(rawText)) {
			return {
				shielded: false,
				score: Number(this.suspicionScores.get(uid)?.score || 0),
				humanlikeScore: Math.round(prevProfile?.humanlikeScore ?? 55),
				reasons: []
			};
		}

		const cleanMsgId = String(msgId ?? '').trim();
		const idKey = cleanMsgId ? `id:${uid}:${cleanMsgId}` : '';
		const tsKey = cleanText ? `ts:${uid}:${Number(now) || 0}:${cleanText.slice(0, 48)}` : '';
		const alreadySeenBackfill = Boolean(
			fromBackfill &&
			prevProfile &&
			Number(now) > 0 &&
			Number(now) <= Number(prevProfile.lastMessageAt || 0) &&
			cleanText &&
			Array.isArray(prevProfile.recentSamples) &&
			prevProfile.recentSamples.includes(cleanText.slice(0, 100))
		);
		if ((idKey && this.inspectedMessageKeys.has(idKey)) || (tsKey && this.inspectedMessageKeys.has(tsKey)) || alreadySeenBackfill) {
			return {
				shielded: false,
				duplicate: true,
				score: Number(this.suspicionScores.get(uid)?.score || 0),
				humanlikeScore: Math.round(prevProfile?.humanlikeScore ?? 55),
				reasons: []
			};
		}
		if (this.inspectedMessageKeys.size > 4000) {
			let drop = 2000;
			for (const oldKey of this.inspectedMessageKeys) {
				this.inspectedMessageKeys.delete(oldKey);
				drop -= 1;
				if (drop <= 0) break;
			}
		}
		if (idKey) this.inspectedMessageKeys.add(idKey);
		if (tsKey) this.inspectedMessageKeys.add(tsKey);

		const hasAiNickHint = AI_NICK_HINT_RE.test(String(nickname ?? ''));
		const slangTerms = this._getGroupSlangTerms(groupId);
		const turnHuman = scoreHumanlikeness(rawText, {
			adaptiveRules: this.adaptiveRules,
			groupId,
			slangTerms,
			profile: prevProfile
		});
		const profile = this._updateSpeakerProfile({
			uid,
			nickname,
			groupId,
			cleanText,
			turnHuman,
			hasAiNickHint,
			now
		});

		const hasMetaLeak = turnHuman.slop.hits.some((h) => h.code === 'S10');
		const hasBotApiError = Boolean(turnHuman.hasBotApiError) || BOT_API_ERROR_RE.test(rawText);
		const hasHardBotOutput = BOT_OUTPUT_RE.test(rawText);
		const passThreshold = this._passThreshold();

		// 2. 自动放行的高拟人 AI 白名单：出现硬性故障、API 报错或连续 AI 味退化时撤销白名单并重入判定
		const autoWl = this._getWhitelistEntry(uid);
		// 平台的明确标记优先于语气推断；主人、手动放行和关闭自动屏蔽的约定不变。
		if (autoWl && autoWl.source === 'auto' && !platformBot) {
			if (hasBotApiError || hasMetaLeak || hasHardBotOutput) {
				profile.hardBreakdownCount = (profile.hardBreakdownCount || 0) + (hasBotApiError ? 2 : 1);
				this._saveSpeakerProfiles();
				if (profile.hardBreakdownCount >= 2) {
					this.db.prepare('DELETE FROM shielded_bots WHERE user_id = ?').run(uid);
					this.log('warn', `[fish-core] 原高拟人放行账号 ${uid} (${nickname || '无名'}) 出现硬性机械故障/报错泄漏，已退出自动白名单并进入屏蔽判定`);
				} else {
					return {
						shielded: false,
						immune: true,
						highHumanlike: true,
						score: 0,
						humanlikeScore: Math.round(profile.humanlikeScore),
						reasons: []
					};
				}
			} else if (
				turnHuman.slop.score >= 2.5 ||
				(turnHuman.fishStyle.hasStrongMark && turnHuman.fishStyle.score >= 3.0) ||
				turnHuman.cadence?.hit ||
				turnHuman.tradDrift
			) {
				profile.softRoboticStreak = (profile.softRoboticStreak || 0) + 1;
				this._saveSpeakerProfiles();
				if (profile.softRoboticStreak >= 3) {
					this.db.prepare("DELETE FROM shielded_bots WHERE user_id = ? AND source = 'auto' AND status = 'whitelisted'").run(uid);
					this.log('warn', `[fish-core] 原放行账号 ${uid} (${nickname || '无名'}) 连续呈现AI模板/八股特征，已撤销自动白名单并转入重审`);
				} else {
					return {
						shielded: false,
						immune: true,
						highHumanlike: true,
						score: 0,
						humanlikeScore: Math.round(profile.humanlikeScore),
						reasons: []
					};
				}
			} else {
				if (turnHuman.score >= 65) {
					profile.hardBreakdownCount = 0;
					profile.softRoboticStreak = 0;
				}
				return {
					shielded: false,
					immune: true,
					highHumanlike: true,
					score: 0,
					humanlikeScore: Math.round(profile.humanlikeScore),
					reasons: []
				};
			}
		}

		if (cfg.autoShieldBots === false) {
			return { shielded: false, score: 0, humanlikeScore: Math.round(profile.humanlikeScore), reasons: [] };
		}

		let contentBotDelta = 0;
		const reasons = [];
		const addContentSignal = (pts, msg) => {
			contentBotDelta += pts;
			if (!reasons.includes(msg)) reasons.push(msg);
		};

		if (platformBot) {
			addContentSignal(100, 'QQ官方机器人号段或Bot标识');
		}

		// 若历史已充分证明该账号高度拟人且近期无机械退化，宽容偶发自嘲“本鱼/bot”
		const provenHumanlike = cfg.allowHighHumanlikeAi !== false &&
			profile.naturalCount >= 4 &&
			profile.humanlikeScore >= passThreshold &&
			(profile.msgCount < 8 ? profile.roboticCount === 0 : profile.roboticCount / profile.msgCount < 0.12);

		if (BOT_EXPLICIT_SELF_RE.test(cleanText)) {
			if (!provenHumanlike) addContentSignal(85, '消息中明确自称机器人/Bot');
		} else if (BOT_FISH_SELF_RE.test(cleanText)) {
			if (!provenHumanlike) addContentSignal(45, '消息中自称「本鱼」');
		}

		if (hasBotApiError) {
			addContentSignal(80, '消息泄漏API/审核报错JSON');
		}
		if (hasHardBotOutput) {
			addContentSignal(50, '消息含机器人固定模板/系统标签输出');
		}

		const slopMult = clamp(this.adaptiveRules.weights.slopMultiplier, 0.5, 1.5, 1.0);
		if (hasMetaLeak) {
			addContentSignal(65, 'AI元话语/系统提示泄漏');
		} else if (turnHuman.slop.score >= 4.0) {
			addContentSignal(Math.round(55 * slopMult), '高强度AI模板/元话语指纹');
		} else if (turnHuman.slop.score >= 2.5) {
			addContentSignal(Math.round(38 * slopMult), '明显AI句式指纹');
		}

		if (turnHuman.fishStyle.hasStrongMark && turnHuman.fishStyle.score >= 3.0 && (!provenHumanlike || turnHuman.fishStyle.score >= 4.5)) {
			addContentSignal(30, `AI鱼八股/套话特征(${turnHuman.fishStyle.reasons.slice(0, 2).join('/')})`);
		}

		if (turnHuman.tradDrift) {
			addContentSignal(25, '简体群聊突然繁简漂移');
		}
		if (turnHuman.cadence?.hit) {
			const repeatOnly = turnHuman.cadence.isSpamRepeat &&
				turnHuman.cadence.reasons.length === 1 &&
				!platformBot &&
				!hasBotApiError &&
				!hasHardBotOutput &&
				turnHuman.slop.score === 0 &&
				turnHuman.fishStyle.score === 0 &&
				!profile.hasAiNickHint;
			const cadenceDelta = repeatOnly ? Math.min(16, turnHuman.cadence.suspicionDelta) : turnHuman.cadence.suspicionDelta;
			addContentSignal(cadenceDelta, turnHuman.cadence.reasons.join('/'));
		}

		if (turnHuman.learnedRoboticHits > 0 && !provenHumanlike) {
			addContentSignal(Math.min(40, turnHuman.learnedRoboticHits * 25), '命中群学习识别的低质机械套话');
		}

		// 高频连发长消息检测
		const hist = (this.recentActivity.get(uid) ?? []).filter((x) => now - x.at <= 10_000);
		hist.push({ at: now, len: [...cleanText].length, groupId: String(groupId ?? '') });
		if (hist.length > 8) hist.shift();
		this.recentActivity.set(uid, hist);
		if (hist.length >= 3) {
			const recent3 = hist.slice(-3);
			if (recent3[2].at - recent3[0].at <= 1200 && recent3.every((x) => x.len >= 30)) {
				addContentSignal(40, '疑似机器人高频连发长消息');
			}
		}

		// 核心原则：昵称永远不单独加分；仅在消息内容本身已表现出明确机器人特征时作辅助印证
		let totalDelta = contentBotDelta;
		if (contentBotDelta >= 25 && profile.hasAiNickHint) {
			const prev = this.suspicionScores.get(uid);
			const alreadyTieBroken = Boolean(prev?.reasons?.some((r) => r.includes('辅助印证')));
			if (!alreadyTieBroken) {
				totalDelta += 15;
				reasons.push('昵称标识与内容异常共同印证');
			}
		} else if (contentBotDelta === 0 && turnHuman.score >= 62) {
			// 自然发言回血：削减偶发误积累的历史嫌疑分
			totalDelta = -12;
		}

		// 行为证明高度拟人：清理微弱历史嫌疑分；若带 AI/主人 昵称标记且开启放行，则自动记为高拟人放行
		let highHumanlike = false;
		if (contentBotDelta === 0 && provenHumanlike) {
			highHumanlike = true;
			this.suspicionScores.delete(uid);
			const nickReqThreshold = profile.hasAiNickHint ? Math.min(90, passThreshold + 2) : passThreshold;
			if (profile.humanlikeScore >= nickReqThreshold && (profile.hasAiNickHint || profile.llmTier === 'high_humanlike_ai')) {
				this._promoteHighHumanlike({
					uid,
					nickname: profile.nickname || nickname,
					groupId: profile.groupId || groupId,
					humanlikeScore: profile.humanlikeScore,
					evidenceTag: 'behavior_verified',
					now
				});
			}
		}

		return this._applySuspicionDelta({
			userId: uid,
			nickname,
			groupId,
			delta: totalDelta,
			reasons,
			humanlikeScore: profile.humanlikeScore,
			highHumanlike,
			now
		});
	}

	/** 接收后台 LLM 对群友的多轮语义评估（支持区分真人 / 高拟人AI / 低质机械Bot）。 */
	recordLlmVerdict({
		userId,
		nickname = '',
		groupId = '',
		confidence = 0.8,
		reason = '',
		tier = 'low_quality_bot',
		humanlikeScore = null,
		now = this.now()
	} = {}) {
		const uid = String(userId ?? '').trim();
		if (!/^\d{5,13}$/.test(uid)) return { shielded: false, reason: 'invalid_uid' };
		if (this.isHardManualWhitelisted(uid)) return { shielded: false, immune: true };

		const cfg = this._learnCfg();
		const passThreshold = this._passThreshold();
		const normTier = ['human', 'high_humanlike_ai', 'low_quality_bot'].includes(String(tier))
			? String(tier)
			: 'low_quality_bot';
		const conf = clamp(confidence, 0, 1, 0.8);
		const llmScore = Number.isFinite(Number(humanlikeScore)) ? clamp(humanlikeScore, 0, 100, 50) : null;

		let profile = this.speakerProfiles.get(uid);
		if (!profile) {
			profile = {
				userId: uid,
				nickname: String(nickname || ''),
				groupId: String(groupId || ''),
				msgCount: 1,
				naturalCount: normTier !== 'low_quality_bot' ? 1 : 0,
				roboticCount: normTier === 'low_quality_bot' ? 1 : 0,
				humanlikeScore: llmScore ?? (normTier === 'low_quality_bot' ? 30 : 72),
				hasAiNickHint: AI_NICK_HINT_RE.test(String(nickname || '')),
				llmTier: normTier,
				llmHumanlikeScore: llmScore,
				llmReason: String(reason || '').slice(0, 100),
				hardBreakdownCount: 0,
				softRoboticStreak: 0,
				recentLens: [],
				recentSamples: [],
				updatedAt: now
			};
			this.speakerProfiles.set(uid, profile);
		} else {
			profile.llmTier = normTier;
			if (llmScore !== null) {
				profile.llmHumanlikeScore = llmScore;
				profile.humanlikeScore = Math.round((profile.humanlikeScore * 0.6 + llmScore * 0.4) * 10) / 10;
			}
			if (reason) profile.llmReason = String(reason).slice(0, 100);
			if (nickname && !profile.nickname) profile.nickname = nickname;
			profile.updatedAt = now;
		}
		this._saveSpeakerProfiles();

		const manualShieldRow = this.db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = ? AND source = 'manual' AND status = 'shielded'").get(uid);
		if (manualShieldRow) return { shielded: true, newlyShielded: false, source: 'manual' };

		if (normTier === 'human') {
			if (profile.roboticCount === 0 && (llmScore === null || llmScore >= 60)) {
				this.suspicionScores.delete(uid);
				this._saveSuspicion();
			}
			return {
				shielded: false,
				highHumanlike: false,
				autoWhitelisted: false,
				humanlikeScore: Math.round(profile.humanlikeScore)
			};
		}

		if (normTier === 'high_humanlike_ai') {
			const effectiveScore = llmScore !== null ? Math.min(profile.humanlikeScore, llmScore) : profile.humanlikeScore;
			const behaviorClean = profile.roboticCount === 0 &&
				profile.hardBreakdownCount === 0 &&
				(profile.msgCount < 2 || profile.naturalCount >= Math.ceil(profile.msgCount * 0.6));
			if (behaviorClean && effectiveScore >= passThreshold - 4) {
				this.suspicionScores.delete(uid);
				this._saveSuspicion();
			}
			let autoWhitelisted = false;
			if (
				cfg.allowHighHumanlikeAi !== false &&
				conf >= 0.82 &&
				llmScore !== null &&
				llmScore >= passThreshold &&
				profile.humanlikeScore >= passThreshold &&
				behaviorClean
			) {
				const existingAutoShield = this.db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = ? AND source = 'auto' AND status = 'shielded'").get(uid);
				if (existingAutoShield) {
					this.db.prepare('DELETE FROM shielded_bots WHERE user_id = ?').run(uid);
				}
				autoWhitelisted = this._promoteHighHumanlike({
					uid,
					nickname: profile.nickname || nickname,
					groupId: profile.groupId || groupId,
					humanlikeScore: effectiveScore,
					evidenceTag: 'llm_verified',
					now
				});
			}
			return {
				shielded: false,
				highHumanlike: true,
				autoWhitelisted,
				humanlikeScore: Math.round(effectiveScore)
			};
		}

		// low_quality_bot
		if (this.isShielded(uid)) return { shielded: true, newlyShielded: false };
		if (cfg.autoShieldBots === false) return { shielded: false, reason: 'disabled' };
		if (
			llmScore !== null &&
			llmScore >= passThreshold &&
			profile.roboticCount === 0 &&
			profile.humanlikeScore >= passThreshold &&
			cfg.allowHighHumanlikeAi !== false
		) {
			return { shielded: false, reason: 'high_humanlike_protected', humanlikeScore: llmScore };
		}
		if (conf < 0.75) return { shielded: false, reason: 'low_confidence' };

		// 若之前曾被自动放行但最新多轮语境明确判为低质 Bot，撤销旧自动白名单
		const prevAutoWl = this._getWhitelistEntry(uid);
		if (prevAutoWl && prevAutoWl.source === 'auto' && conf >= 0.80 && (llmScore === null || llmScore <= 48)) {
			this.db.prepare("DELETE FROM shielded_bots WHERE user_id = ? AND source = 'auto' AND status = 'whitelisted'").run(uid);
		}

		const delta = (conf >= 0.85 && (llmScore === null || llmScore <= 40)) ? 75 : (conf >= 0.85 ? 60 : 45);
		const cleanReason = String(reason || '').trim().slice(0, 60) || '模型结合多轮上下文判定为低质机械AI鱼';
		const out = this._applySuspicionDelta({
			userId: uid,
			nickname,
			groupId,
			delta,
			reasons: [`LLM识鱼(${Math.round(conf * 100)}%): ${cleanReason}`],
			humanlikeScore: profile.humanlikeScore,
			now
		});
		this._saveSuspicion();
		return out;
	}

	/** 由 GroupLearner 每次群聊学习完成后喂入自适应规则反馈，让拟人判定随学习加深而演进。 */
	recordLearningFeedback({ groupId = '', lines = [], terms = [], adaptiveSignals = null, now = this.now() } = {}) {
		const cfg = this._learnCfg();
		if (cfg.adaptiveHumanlikeRules === false) return { updated: false };

		const rules = this.adaptiveRules;
		let changed = false;

		// 1. 更新本群自然消息长度与短句基线
		const cleanHumans = (Array.isArray(lines) ? lines : []).filter((l) => {
			if (!l || l.isSelf || !l.text) return false;
			if (l.userId && this.isShielded(l.userId)) return false;
			return true;
		});
		if (groupId && cleanHumans.length >= 2) {
			const gid = String(groupId);
			const lens = cleanHumans.map((l) => [...String(l.text || '').trim()].length).filter((n) => n > 0);
			if (lens.length > 0) {
				const batchAvg = lens.reduce((a, b) => a + b, 0) / lens.length;
				const batchShort = lens.filter((n) => n <= 22).length / lens.length;
				const prev = rules.groupBaselines[gid] || { sampleCount: 0, avgLen: batchAvg, shortMsgRatio: batchShort, updatedAt: now };
				const nextAvg = prev.sampleCount === 0 ? batchAvg : prev.avgLen * 0.7 + batchAvg * 0.3;
				const nextShort = prev.sampleCount === 0 ? batchShort : prev.shortMsgRatio * 0.7 + batchShort * 0.3;
				rules.groupBaselines[gid] = {
					sampleCount: Math.min(10_000, prev.sampleCount + lens.length),
					avgLen: Math.round(nextAvg * 10) / 10,
					shortMsgRatio: Math.round(nextShort * 100) / 100,
					updatedAt: now
				};
				changed = true;
			}
		}

		// 2. 融合自然口语线索（含刚学到的高价值群黑话短词）
		const humanCandidates = [];
		if (Array.isArray(adaptiveSignals?.humanlikeCues)) {
			for (const c of adaptiveSignals.humanlikeCues) humanCandidates.push({ text: c, weight: 8, source: 'llm' });
		}
		for (const t of Array.isArray(terms) ? terms : []) {
			const tok = typeof t === 'string' ? t : t?.term;
			if (tok) humanCandidates.push({ text: tok, weight: 7, source: 'slang' });
		}
		for (const item of humanCandidates) {
			const tok = String(item.text || '').trim();
			if ([...tok].length < 2 || [...tok].length > 8) continue;
			if (POISON_LINE_RE.test(tok) || BOT_OUTPUT_RE.test(tok) || BOT_META_LEARNING_RE.test(tok)) continue;
			if (/(?:JSON|花括号|序列化|日志|接口|字段)/i.test(tok)) continue;
			const existing = rules.learnedHumanCues.find((c) => c.text === tok);
			if (existing) {
				existing.hits = (existing.hits || 1) + 1;
				existing.weight = Math.min(12, Math.max(existing.weight || 7, item.weight));
				existing.updatedAt = now;
			} else {
				rules.learnedHumanCues.unshift({ text: tok, weight: item.weight, hits: 1, source: item.source, updatedAt: now });
			}
			rules.learnedRoboticCues = rules.learnedRoboticCues.filter((c) => c.text !== tok);
			changed = true;
		}
		rules.learnedHumanCues = rules.learnedHumanCues
			.sort((a, b) => (b.hits || 1) - (a.hits || 1) || (b.updatedAt || 0) - (a.updatedAt || 0))
			.slice(0, 40);

		// 3. 融合新识别的低质机械套话线索
		const roboticCandidates = Array.isArray(adaptiveSignals?.roboticCues) ? adaptiveSignals.roboticCues : [];
		const humanSet = new Set(rules.learnedHumanCues.map((c) => c.text));
		for (const rawCue of roboticCandidates) {
			const tok = String(rawCue || '').trim();
			if ([...tok].length < 2 || [...tok].length > 12) continue;
			if (humanSet.has(tok)) continue;
			const existing = rules.learnedRoboticCues.find((c) => c.text === tok);
			if (existing) {
				existing.hits = (existing.hits || 1) + 1;
				existing.updatedAt = now;
			} else {
				rules.learnedRoboticCues.unshift({ text: tok, weight: 12, hits: 1, source: 'llm', updatedAt: now });
			}
			changed = true;
		}
		rules.learnedRoboticCues = rules.learnedRoboticCues
			.sort((a, b) => (b.hits || 1) - (a.hits || 1) || (b.updatedAt || 0) - (a.updatedAt || 0))
			.slice(0, 40);

		rules.learningRounds += 1;
		if (changed) {
			rules.version += 1;
		}
		this._saveAdaptiveRules();
		return {
			updated: true,
			version: rules.version,
			learningRounds: rules.learningRounds
		};
	}

	/** 执行第三方判别助手的三大裁决：human(>=下限)放行+单独学习、suspect/select AI 观察标疑、直接判AI屏蔽。 */
	applyAfengVerdict({
		targetUin,
		nickname = '',
		groupId = '',
		sampleCount = 0,
		aiRatioPct = null,
		aiAvgPct = null,
		aiSimilarityPct = null,
		verdict = '',
		rawVerdict = '',
		now = this.now()
	} = {}) {
		const uid = String(targetUin ?? '').trim();
		if (!/^\d{5,13}$/.test(uid)) {
			return { ok: false, reason: 'invalid_or_self_target', verdict };
		}

		const master = String(this.getConfig?.()?.qq?.masterQqUin ?? '').trim();
		let resolvedNick = String(nickname || this.speakerProfiles.get(uid)?.nickname || '').trim();
		if (!resolvedNick && this.db) {
			try {
				const pRow = this.db.prepare('SELECT display_name FROM person WHERE qq_uin = ? LIMIT 1').get(uid);
				if (pRow?.display_name) resolvedNick = String(pRow.display_name).trim();
			} catch { /* ignore */ }
		}

		const cfg = this._afengCfg(groupId);
		const learnCfg = this._learnCfg();
		const minHumanSamples = cfg.minHumanSamples;
		const samples = Math.max(0, Math.floor(Number(sampleCount) || 0));
		const metricsDesc = [
			`采样${samples}条`,
			aiRatioPct !== null ? `占比${aiRatioPct}%` : '',
			aiSimilarityPct !== null ? `AI相似${aiSimilarityPct}%` : ''
		].filter(Boolean).join('/');

		let profile = this.speakerProfiles.get(uid);
		if (!profile) {
			profile = {
				userId: uid,
				nickname: resolvedNick,
				groupId: String(groupId || ''),
				msgCount: 1,
				naturalCount: verdict === 'human' ? 1 : 0,
				roboticCount: verdict === 'ai' ? 1 : 0,
				humanlikeScore: verdict === 'human' ? 85 : (verdict === 'ai' ? 20 : 45),
				hasAiNickHint: AI_NICK_HINT_RE.test(resolvedNick),
				llmTier: verdict === 'human' ? 'human' : (verdict === 'ai' ? 'low_quality_bot' : 'suspect_ai'),
				llmHumanlikeScore: null,
				llmReason: `外部判别助手判定: ${rawVerdict || verdict} (${metricsDesc})`,
				afengVerdict: verdict,
				afengSampleCount: samples,
				hardBreakdownCount: 0,
				softRoboticStreak: 0,
				recentLens: [],
				recentSamples: [],
				updatedAt: now
			};
			this.speakerProfiles.set(uid, profile);
		} else {
			if (resolvedNick && !profile.nickname) profile.nickname = resolvedNick;
			if (groupId && !profile.groupId) profile.groupId = String(groupId);
			profile.afengVerdict = verdict;
			profile.afengSampleCount = samples;
			profile.llmReason = `外部判别助手判定: ${rawVerdict || verdict} (${metricsDesc})`;
			profile.updatedAt = now;
		}

		const pushRecord = (action) => {
			this.afengVerdicts.unshift({
				userId: uid,
				nickname: resolvedNick,
				groupId: String(groupId || ''),
				sampleCount: samples,
				aiRatioPct,
				aiAvgPct,
				aiSimilarityPct,
				verdict,
				rawVerdict: String(rawVerdict || verdict),
				action,
				at: now
			});
			this.afengVerdicts = this.afengVerdicts.slice(0, 60);
			this._saveAfengVerdicts();
			this._saveSpeakerProfiles();
		};

		if (this._isMasterUin(uid)) {
			pushRecord('master_immune');
			return { ok: true, action: 'master_immune', userId: uid, nickname: resolvedNick, verdict, sampleCount: samples };
		}

		if (verdict === 'human') {
			if (samples >= minHumanSamples) {
				const manualShield = this.db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = ? AND source = 'manual' AND status = 'shielded'").get(uid);
				if (manualShield) {
					pushRecord('manual_shield_kept');
					return { ok: true, action: 'manual_shield_kept', userId: uid, nickname: resolvedNick, verdict, sampleCount: samples };
				}
				this.suspicionScores.delete(uid);
				this._saveSuspicion();
				const scoreVal = Math.max(88, Math.round(100 - (Number.isFinite(aiSimilarityPct) ? aiSimilarityPct * 0.2 : 10)));
				const reason = `外部判别助手鉴定为 human (${metricsDesc})`;
				const isAiIdentity = Boolean(
					profile.hasAiNickHint ||
					AI_NICK_HINT_RE.test(resolvedNick) ||
					profile.llmTier === 'high_humanlike_ai'
				);
				const afengEvidenceJson = isAiIdentity
					? '["afeng_human_verified","high_humanlike_ai"]'
					: '["afeng_human_verified"]';
				this.db.prepare(`
					INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
					VALUES (?, 'auto', 'whitelisted', ?, ?, ?, ?, ?, 1, ?, ?)
					ON CONFLICT(user_id) DO UPDATE SET
						source = CASE WHEN shielded_bots.source = 'manual' THEN 'manual' ELSE 'auto' END,
						status = 'whitelisted',
						score = MAX(shielded_bots.score, excluded.score),
						nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE shielded_bots.nickname END,
						group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE shielded_bots.group_id END,
						reason = excluded.reason,
						evidence_json = excluded.evidence_json,
						updated_at = excluded.updated_at
				`).run(uid, scoreVal, resolvedNick, String(groupId || ''), reason, afengEvidenceJson, now, now);

				profile.humanlikeScore = Math.max(profile.humanlikeScore, 88);
				profile.llmTier = isAiIdentity ? 'high_humanlike_ai' : 'human';
				profile.hardBreakdownCount = 0;
				this._calibrateFromFeedback(uid, 'approve_humanlike', resolvedNick);
				pushRecord('whitelisted_and_learn');
				this.log('info', `[fish-core] 外部判别助手鉴定 ${uid} (${resolvedNick || '无名'}) 为 human 且采样 ${samples}>=${minHumanSamples}，已直接放行并触发单独学习`);
				return {
					ok: true,
					action: 'whitelisted_and_learn',
					shouldLearnDedicated: cfg.autoLearnVerifiedHuman,
					userId: uid,
					nickname: resolvedNick,
					sampleCount: samples,
					verdict
				};
			}

			profile.afengVerdict = 'human_low_sample';
			profile.humanlikeScore = Math.max(profile.humanlikeScore, 68);
			pushRecord('human_below_sample_threshold');
			return {
				ok: true,
				action: 'human_below_sample_threshold',
				shouldLearnDedicated: false,
				userId: uid,
				nickname: resolvedNick,
				sampleCount: samples,
				minHumanSamples,
				verdict
			};
		}

		if (verdict === 'suspect_ai') {
			if (this.isHardManualWhitelisted(uid)) {
				pushRecord('manual_whitelist_kept');
				return { ok: true, action: 'manual_whitelist_kept', userId: uid, nickname: resolvedNick, verdict, sampleCount: samples };
			}
			// 若此前只是自动放行，被外部判别助手判疑似 AI 时撤销自动白名单并降回观察窗口
			this.db.prepare("DELETE FROM shielded_bots WHERE user_id = ? AND source = 'auto' AND status = 'whitelisted'").run(uid);
			if (this.isShielded(uid)) {
				pushRecord('already_shielded');
				return { ok: true, action: 'already_shielded', userId: uid, nickname: resolvedNick, verdict, sampleCount: samples };
			}

			const threshold = this._shieldThreshold();
			const prev = this.suspicionScores.get(uid);
			const prevScore = prev ? Number(prev.score) || 0 : 0;
			const watchScore = Math.min(threshold - 10, Math.max(prevScore, 55));
			const reasonMsg = `外部判别助手鉴定疑似AI (${rawVerdict || 'suspect AI'} · ${metricsDesc})`;
			const reasons = [...new Set([...(prev?.reasons || []), reasonMsg])].slice(-8);

			this.suspicionScores.set(uid, {
				score: watchScore,
				reasons,
				nickname: resolvedNick,
				groupId: String(groupId || prev?.groupId || ''),
				updatedAt: now
			});
			this._saveSuspicion();
			profile.llmTier = 'suspect_ai';
			profile.humanlikeScore = Math.min(profile.humanlikeScore, 48);
			pushRecord('marked_suspected');
			this.log('info', `[fish-core] 外部判别助手鉴定 ${uid} (${resolvedNick || '无名'}) 为 ${rawVerdict || 'suspect AI'}，已加入观察窗口标记疑似 (嫌疑分=${watchScore}/${threshold})`);
			return {
				ok: true,
				action: 'marked_suspected',
				userId: uid,
				nickname: resolvedNick,
				score: watchScore,
				sampleCount: samples,
				verdict
			};
		}

		// verdict === 'ai'
		if (this.isHardManualWhitelisted(uid)) {
			pushRecord('manual_whitelist_kept');
			return { ok: true, action: 'manual_whitelist_kept', userId: uid, nickname: resolvedNick, verdict, sampleCount: samples };
		}
		this.suspicionScores.delete(uid);
		this._saveSuspicion();
		const shieldScore = Math.max(95, Number.isFinite(aiSimilarityPct) ? aiSimilarityPct : 95);
		const shieldReason = `外部判别助手直接鉴定为 AI (${metricsDesc})`;
		this.db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES (?, 'auto', 'shielded', ?, ?, ?, ?, '["afeng_verdict_ai"]', 1, ?, ?)
			ON CONFLICT(user_id) DO UPDATE SET
				source = 'auto',
				status = 'shielded',
				score = excluded.score,
				nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE shielded_bots.nickname END,
				group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE shielded_bots.group_id END,
				reason = excluded.reason,
				evidence_json = excluded.evidence_json,
				hit_count = shielded_bots.hit_count + 1,
				updated_at = excluded.updated_at
		`).run(uid, shieldScore, resolvedNick, String(groupId || ''), shieldReason, now, now);

		profile.llmTier = 'low_quality_bot';
		profile.humanlikeScore = Math.min(profile.humanlikeScore, 25);
		this._calibrateFromFeedback(uid, 'shield_bot', resolvedNick);
		pushRecord('shielded');
		this.log('warn', `[fish-core] 外部判别助手直接鉴定 ${uid} (${resolvedNick || '无名'}) 为 AI (${metricsDesc})，已自动拉黑屏蔽`);
		return {
			ok: true,
			action: 'shielded',
			shouldPurge: true,
			userId: uid,
			nickname: resolvedNick,
			sampleCount: samples,
			verdict
		};
	}

	/** 汇总某个 QQ 账号在 event_ledger 与 quote_map 中的近期群聊发言（按时间正序）。 */
	_collectRecentSpeakerMessages(uid, { groupId = '', limit = 60, windowDays = 7, now = this.now() } = {}) {
		const target = groupId ? `group:${String(groupId).trim()}` : '';
		const cap = Math.max(10, Math.min(200, Math.floor(Number(limit) || 60)));
		let ledgerRows = [];
		let quoteRows = [];
		try {
			ledgerRows = target
				? this.db.prepare(
					`SELECT e.channel_id, e.content, e.created_at, p.display_name
					 FROM event_ledger e
					 JOIN person p ON e.owner_id = ('user:' || p.canonical_id)
					 WHERE p.qq_uin = ? AND e.role = 'user' AND e.channel_id = ?
					 ORDER BY e.created_at DESC LIMIT ?`
				).all(uid, target, cap)
				: this.db.prepare(
					`SELECT e.channel_id, e.content, e.created_at, p.display_name
					 FROM event_ledger e
					 JOIN person p ON e.owner_id = ('user:' || p.canonical_id)
					 WHERE p.qq_uin = ? AND e.role = 'user' AND e.channel_id LIKE 'group:%'
					 ORDER BY e.created_at DESC LIMIT ?`
				).all(uid, cap);
		} catch { /* ignore */ }
		try {
			quoteRows = target
				? this.db.prepare(
					`SELECT channel_id, text AS content, created_at, '' AS display_name
					 FROM quote_map
					 WHERE sender_id = ? AND is_self = 0 AND channel_id = ?
					 ORDER BY created_at DESC LIMIT ?`
				).all(uid, target, cap)
				: this.db.prepare(
					`SELECT channel_id, text AS content, created_at, '' AS display_name
					 FROM quote_map
					 WHERE sender_id = ? AND is_self = 0 AND channel_id LIKE 'group:%'
					 ORDER BY created_at DESC LIMIT ?`
				).all(uid, cap);
		} catch { /* ignore */ }

		let fallbackNick = '';
		try {
			const pRow = this.db.prepare('SELECT display_name FROM person WHERE qq_uin = ? LIMIT 1').get(uid);
			if (pRow?.display_name) fallbackNick = String(pRow.display_name);
		} catch { /* ignore */ }

		const seen = new Set();
		const merged = [];
		for (const row of [...ledgerRows, ...quoteRows]) {
			const txt = String(row?.content ?? '').trim();
			if (!txt || learningExclusion(txt) || isPurePlaceholderOrEmpty(txt)) continue;
			const ts = Number(row?.created_at) || 0;
			const ch = String(row?.channel_id || '');
			const key = `${ch}|${txt}|${Math.floor(ts / 3000)}`;
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push({
				channel_id: ch,
				content: txt,
				created_at: ts,
				display_name: String(row?.display_name || fallbackNick || '')
			});
		}
		merged.sort((a, b) => b.created_at - a.created_at);
		let cutoff = now - Math.max(1, Number(windowDays) || 7) * 86_400_000;
		try {
			const watermarks = getKv(this.db, REHAB_WATERMARK_KV_KEY, null);
			const wm = Number(watermarks?.[uid] || 0);
			if (wm > cutoff) cutoff = wm;
		} catch { /* ignore */ }
		const inWindow = merged.filter((m) => m.created_at >= cutoff);
		const selected = (inWindow.length >= 4 ? inWindow : merged.filter((m) => m.created_at >= (cutoff > now - 365 * 86_400_000 ? cutoff : 0))).slice(0, cap);
		return (selected.length > 0 ? selected : merged.slice(0, cap)).reverse();
	}

	/** 纯内存重放评估某个说话人一段历史发言的拟人度与 AI 嫌疑（严格幂等、占比+特征联合裁决）。 */
	_evaluateSpeakerHistory(uid, history, { nickname = '', groupId = '', now = this.now() } = {}) {
		const cfg = this._learnCfg();
		const threshold = this._shieldThreshold();
		const passThreshold = this._passThreshold();
		const slopMult = clamp(this.adaptiveRules.weights.slopMultiplier, 0.5, 1.5, 1.0);

		let lastNick = String(nickname || '');
		let lastGid = String(groupId || '');
		const hasAiNick = (nick) => AI_NICK_HINT_RE.test(String(nick || ''));

		const localProfile = {
			userId: uid,
			nickname: lastNick,
			groupId: lastGid,
			msgCount: 0,
			naturalCount: 0,
			roboticCount: 0,
			humanlikeScore: 52,
			hasAiNickHint: hasAiNick(lastNick),
			llmTier: '',
			llmHumanlikeScore: null,
			llmReason: '',
			afengVerdict: '',
			afengSampleCount: 0,
			hardBreakdownCount: 0,
			softRoboticStreak: 0,
			recentLens: [],
			recentSamples: [],
			updatedAt: now
		};

		let localSuspicion = 0;
		let peakSuspicion = 0;
		let lastSuspAt = 0;
		let apiErrorCount = 0;
		let explicitSelfCount = 0;
		let spamRepeatCount = 0;
		let burstTriggered = false;
		let cadenceSuspUsed = 0;
		const reasons = [];
		const activity = [];
		let tieBroken = false;

		for (const item of history) {
			const rawText = String(item?.content ?? '').trim();
			if (!rawText) continue;
			const msgTs = Number(item?.created_at) || now;
			const gid = String(item?.channel_id || '').startsWith('group:') ? String(item.channel_id).slice(6) : lastGid;
			if (item?.display_name) lastNick = String(item.display_name);
			if (gid) lastGid = gid;
			if (lastNick) localProfile.nickname = lastNick;
			if (lastGid) localProfile.groupId = lastGid;
			if (hasAiNick(lastNick)) localProfile.hasAiNickHint = true;

			if (isPurePlaceholderOrEmpty(rawText)) continue;

			const cleanText = stripSurfaceArtifacts(rawText);
			const slangTerms = this._getGroupSlangTerms(lastGid);
			const turnHuman = scoreHumanlikeness(rawText, {
				adaptiveRules: this.adaptiveRules,
				groupId: lastGid,
				slangTerms,
				profile: localProfile
			});

			const hasBotApiError = Boolean(turnHuman.hasBotApiError) || BOT_API_ERROR_RE.test(rawText);
			const hasHardBotOutput = BOT_OUTPUT_RE.test(rawText);
			const hasMetaLeak = turnHuman.slop.hits.some((h) => h.code === 'S10');
			const hasExplicitSelf = BOT_EXPLICIT_SELF_RE.test(cleanText);
			const isRoboticTurn = turnHuman.slop.score >= 2.5 ||
				(turnHuman.fishStyle.hasStrongMark && turnHuman.fishStyle.score >= 3.0) ||
				turnHuman.learnedRoboticHits > 0 ||
				Boolean(turnHuman.cadence?.hit) ||
				Boolean(turnHuman.tradDrift) ||
				hasBotApiError ||
				hasHardBotOutput ||
				hasExplicitSelf;
			const isNaturalTurn = turnHuman.score >= 65 &&
				turnHuman.slop.score === 0 &&
				!turnHuman.fishStyle.hasStrongMark &&
				turnHuman.fishStyle.score <= 2.0 &&
				!turnHuman.cadence?.hit &&
				!turnHuman.tradDrift &&
				!hasBotApiError &&
				!hasHardBotOutput &&
				!hasExplicitSelf;

			localProfile.msgCount += 1;
			if (isNaturalTurn) localProfile.naturalCount += 1;
			if (isRoboticTurn) localProfile.roboticCount += 1;
			if (hasBotApiError) {
				apiErrorCount += 1;
				localProfile.hardBreakdownCount += 2;
			} else if (hasMetaLeak || hasHardBotOutput) {
				localProfile.hardBreakdownCount += 1;
			}
			if (hasExplicitSelf) explicitSelfCount += 1;
			if (turnHuman.cadence?.isSpamRepeat) spamRepeatCount += 1;

			const alpha = localProfile.msgCount <= 1 ? 1.0 : 0.45;
			localProfile.humanlikeScore = Math.round(
				clamp(localProfile.humanlikeScore * (1 - alpha) + turnHuman.score * alpha, 0, 100, turnHuman.score) * 10
			) / 10;
			localProfile.recentLens.push([...cleanText].length);
			if (localProfile.recentLens.length > 8) localProfile.recentLens.shift();
			localProfile.recentSamples.push(cleanText.slice(0, 100));
			if (localProfile.recentSamples.length > 6) localProfile.recentSamples.shift();
			localProfile.updatedAt = msgTs;

			let delta = 0;
			const pushReason = (pts, msg) => {
				delta += pts;
				if (!reasons.includes(msg)) reasons.push(msg);
			};

			const provenHumanlike = cfg.allowHighHumanlikeAi !== false &&
				localProfile.naturalCount >= 4 &&
				localProfile.humanlikeScore >= passThreshold &&
				(localProfile.msgCount < 8 ? localProfile.roboticCount === 0 : localProfile.roboticCount / localProfile.msgCount < 0.12);

			if (hasExplicitSelf && !provenHumanlike) pushReason(85, '消息中明确自称机器人/Bot');
			else if (BOT_FISH_SELF_RE.test(cleanText) && !provenHumanlike) pushReason(45, '消息中自称「本鱼」');

			if (hasBotApiError) pushReason(80, '消息泄漏API/审核报错JSON');
			if (hasHardBotOutput) pushReason(50, '消息含机器人固定模板/系统标签输出');
			if (hasMetaLeak) pushReason(65, 'AI元话语/系统提示泄漏');
			else if (turnHuman.slop.score >= 4.0) pushReason(Math.round(55 * slopMult), '高强度AI模板/元话语指纹');
			else if (turnHuman.slop.score >= 2.5) pushReason(Math.round(38 * slopMult), '明显AI句式指纹');

			if (turnHuman.fishStyle.hasStrongMark && turnHuman.fishStyle.score >= 3.0 && (!provenHumanlike || turnHuman.fishStyle.score >= 4.5)) {
				pushReason(30, `AI鱼八股/套话特征(${turnHuman.fishStyle.reasons.slice(0, 2).join('/')})`);
			}
			if (turnHuman.tradDrift) pushReason(25, '简体群聊突然繁简漂移');
			if (turnHuman.cadence?.hit) {
				const remCap = Math.max(0, 40 - cadenceSuspUsed);
				const addCap = turnHuman.cadence.isSpamRepeat
					? turnHuman.cadence.suspicionDelta
					: Math.min(remCap, turnHuman.cadence.suspicionDelta);
				if (addCap > 0) {
					cadenceSuspUsed += addCap;
					pushReason(addCap, turnHuman.cadence.reasons.join('/'));
				}
			}
			if (turnHuman.learnedRoboticHits > 0 && !provenHumanlike) {
				pushReason(Math.min(40, turnHuman.learnedRoboticHits * 25), '命中群学习识别的低质机械套话');
			}

			activity.push({ at: msgTs, len: [...cleanText].length });
			while (activity.length > 0 && msgTs - activity[0].at > 10_000) activity.shift();
			if (!burstTriggered && activity.length >= 3) {
				const r3 = activity.slice(-3);
				if (r3[2].at - r3[0].at <= 1200 && r3.every((x) => x.len >= 30)) {
					burstTriggered = true;
					pushReason(40, '疑似机器人高频连发长消息');
				}
			}

			if (delta >= 25 && localProfile.hasAiNickHint && !tieBroken) {
				delta += 15;
				tieBroken = true;
				reasons.push('昵称标识与内容异常共同印证');
			} else if (delta === 0 && turnHuman.score >= 62 && localSuspicion > 0) {
				delta = -12;
			}

			if (delta !== 0) {
				const elapsedH = lastSuspAt > 0 ? Math.max(0, (msgTs - lastSuspAt) / 3_600_000) : 0;
				const decayed = localSuspicion * Math.pow(0.5, elapsedH / 6);
				localSuspicion = Math.max(0, Math.round((decayed + delta) * 10) / 10);
				if (delta > 0) peakSuspicion = Math.max(peakSuspicion, localSuspicion);
				lastSuspAt = msgTs;
			}
		}

		const roboticRatio = localProfile.msgCount > 0 ? localProfile.roboticCount / localProfile.msgCount : 0;
		const provenEndHumanlike = cfg.allowHighHumanlikeAi !== false &&
			localProfile.naturalCount >= 4 &&
			localProfile.humanlikeScore >= passThreshold &&
			roboticRatio < 0.12;

		const hardRatio = localProfile.msgCount > 0 ? localProfile.hardBreakdownCount / localProfile.msgCount : 0;
		let decision = 'neutral';
		if (
			isOfficialQqBotUin(uid) ||
			apiErrorCount >= 1 ||
			(localProfile.hardBreakdownCount >= 2 && (localProfile.msgCount < 12 || hardRatio >= 0.08)) ||
			(localProfile.hardBreakdownCount >= 1 && localProfile.msgCount <= 4 && localProfile.humanlikeScore < 55) ||
			(explicitSelfCount >= 1 && !provenEndHumanlike) ||
			spamRepeatCount >= 2 ||
			(localSuspicion >= threshold && (
				roboticRatio >= 0.30 ||
				(localProfile.roboticCount >= 2 && localProfile.humanlikeScore < 48) ||
				(localProfile.roboticCount >= 3 && localProfile.humanlikeScore < 58)
			))
		) {
			decision = 'shielded';
		} else if (
			cfg.allowHighHumanlikeAi !== false &&
			localProfile.hasAiNickHint &&
			localProfile.msgCount >= 4 &&
			localProfile.roboticCount === 0 &&
			localProfile.hardBreakdownCount === 0 &&
			localProfile.humanlikeScore >= passThreshold
		) {
			decision = 'whitelisted';
		} else if (localSuspicion >= 25 && roboticRatio >= 0.20) {
			decision = 'suspected';
		}

		return {
			decision,
			roboticRatio,
			apiErrorCount,
			spamRepeatCount,
			msgCount: localProfile.msgCount,
			naturalCount: localProfile.naturalCount,
			roboticCount: localProfile.roboticCount,
			hardBreakdownCount: localProfile.hardBreakdownCount,
			humanlikeScore: localProfile.humanlikeScore,
			hasAiNickHint: localProfile.hasAiNickHint,
			finalSuspicion: localSuspicion,
			peakSuspicion,
			wouldShield: decision === 'shielded',
			reasons: reasons.slice(-8),
			profile: localProfile,
			lastNick,
			lastGid
		};
	}

	getDailyRescanSummary() {
		try {
			return getKv(this.db, DAILY_RESCAN_KV_KEY, null);
		} catch {
			return null;
		}
	}

	/** 双向扫描历史群聊流水（event_ledger + quote_map）：三阶段全量采用同一纯评估器，保证多次重扫严格幂等。 */
	scanEventLedger({
		groupId = '',
		limit = 2000,
		windowDays = 7,
		reevaluateAuto = true,
		reevaluateWhitelisted = true,
		reevaluateShielded = true,
		reevaluateManual = true,
		recordSummary = false,
		trigger = 'manual',
		now = this.now()
	} = {}) {
		const cap = Math.min(5000, Math.max(20, Math.floor(Number(limit) || 2000)));
		const target = groupId ? `group:${String(groupId).trim()}` : '';
		const cfg = this._learnCfg();
		const passThreshold = this._passThreshold();
		const threshold = this._shieldThreshold();
		const masterUin = String(this.getConfig?.()?.qq?.masterQqUin ?? '').trim();

		const changes = [];
		const rehabilitatedIds = [];
		const downgradedToShieldedIds = [];
		const downgradedToSuspectedIds = [];
		const newlyOnlyIds = [];
		const checkedUids = new Set();
		let checkedShielded = 0;
		let checkedWhitelisted = 0;
		let scanned = 0;

		const upsertAutoShield = (uid, ev, reasonStr, evTags) => {
			const shieldScore = Math.max(ev.peakSuspicion, threshold);
			this.suspicionScores.delete(uid);
			this.db.prepare(`
				INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
				VALUES (?, 'auto', 'shielded', ?, ?, ?, ?, ?, 1, ?, ?)
				ON CONFLICT(user_id) DO UPDATE SET
					source = 'auto',
					status = 'shielded',
					score = excluded.score,
					nickname = CASE WHEN excluded.nickname <> '' THEN excluded.nickname ELSE shielded_bots.nickname END,
					group_id = CASE WHEN excluded.group_id <> '' THEN excluded.group_id ELSE shielded_bots.group_id END,
					reason = excluded.reason,
					evidence_json = excluded.evidence_json,
					updated_at = excluded.updated_at
			`).run(uid, shieldScore, ev.lastNick, ev.lastGid, reasonStr, JSON.stringify(evTags), now, now);
		};

		// 1. 双向动态重审原「已屏蔽」账号（统一采用 _evaluateSpeakerHistory，不再错放 AI 也不误关真人）
		if (reevaluateAuto && reevaluateShielded) {
			const shieldedRows = this.db.prepare(
				reevaluateManual
					? "SELECT * FROM shielded_bots WHERE status = 'shielded'"
					: "SELECT * FROM shielded_bots WHERE status = 'shielded' AND source = 'auto'"
			).all();
			for (const prevRow of shieldedRows) {
				const uid = String(prevRow.user_id || '').trim();
				if (!/^\d{5,13}$/.test(uid) || isOfficialQqBotUin(uid) || (masterUin && uid === masterUin)) continue;
				const history = this._collectRecentSpeakerMessages(uid, { groupId, limit: 60, windowDays, now });
				if (history.length === 0) continue;

				const prevUpdatedAt = Number(prevRow.updated_at || 0);
				const freshHistory = history.filter((h) => Number(h.created_at) > prevUpdatedAt);
				const isAfeng = String(prevRow.evidence_json || '').includes('afeng_verdict_ai');
				const isStrictOrigin = prevRow.source === 'manual' || isAfeng;
				if (isStrictOrigin) {
					const staleOlderDay = now - prevUpdatedAt >= 86_400_000 && history.length >= 4;
					if (freshHistory.length < 4 && !staleOlderDay) continue;
				}

				const usedFreshWindow = freshHistory.length >= 4;
				const evalHistory = usedFreshWindow ? freshHistory : history;
				checkedShielded += 1;
				checkedUids.add(uid);

				const ev = this._evaluateSpeakerHistory(uid, evalHistory, {
					nickname: prevRow.nickname || '',
					groupId: prevRow.group_id || groupId || '',
					now
				});
				this._mergeSpeakerProfile(uid, ev.profile, now);
				scanned += evalHistory.length;

				if (ev.decision === 'shielded') continue;

				const markRehabWatermark = () => {
					if (!usedFreshWindow || prevUpdatedAt <= 0) return;
					try {
						const cur = getKv(this.db, REHAB_WATERMARK_KV_KEY, {});
						const map = cur && typeof cur === 'object' ? { ...cur } : {};
						map[uid] = prevUpdatedAt + 1;
						setKv(this.db, REHAB_WATERMARK_KV_KEY, map, now);
					} catch { /* ignore */ }
				};

				if (ev.decision === 'whitelisted') {
					if (isStrictOrigin && ev.msgCount < 4) continue;
					this.db.prepare('DELETE FROM shielded_bots WHERE user_id = ?').run(uid);
					this.suspicionScores.delete(uid);
					this._syncConfigListsRemoval(uid, { removeBlock: true });
					markRehabWatermark();
					this._promoteHighHumanlike({
						uid,
						nickname: ev.lastNick,
						groupId: ev.lastGid,
						humanlikeScore: ev.humanlikeScore,
						evidenceTag: 'reevaluated_safe',
						now
					});
					rehabilitatedIds.push(uid);
					changes.push({
						userId: uid,
						nickname: ev.lastNick,
						from: 'shielded',
						to: 'whitelisted',
						humanlikeScore: Math.round(ev.humanlikeScore),
						msgCount: ev.msgCount,
						reason: '重扫发现近期发言拟人度显著提升，解除旧屏蔽'
					});
				} else if (ev.decision === 'neutral') {
					if (isStrictOrigin && !(ev.msgCount >= 4 && ev.roboticCount === 0 && ev.humanlikeScore >= 60)) continue;
					this.db.prepare('DELETE FROM shielded_bots WHERE user_id = ?').run(uid);
					this.suspicionScores.delete(uid);
					this._syncConfigListsRemoval(uid, { removeBlock: true });
					markRehabWatermark();
					rehabilitatedIds.push(uid);
					const isAiAccount = Boolean(
						ev.hasAiNickHint ||
						AI_NICK_HINT_RE.test(ev.lastNick || '') ||
						this.speakerProfiles.get(uid)?.llmTier === 'high_humanlike_ai'
					);
					const nextBucket = isAiAccount ? 'ai_candidate' : 'neutral';
					changes.push({
						userId: uid,
						nickname: ev.lastNick,
						from: 'shielded',
						to: nextBucket,
						humanlikeScore: Math.round(ev.humanlikeScore),
						msgCount: ev.msgCount,
						reason: isAiAccount
							? '重扫确认近期发言无明显AI污染，解除旧屏蔽并归入高拟人AI候选观察（不混入正常群友）'
							: '重扫确认近期发言正常无明显AI污染，解除旧屏蔽'
					});
					this.log('info', `[fish-core] 历史重扫解除旧屏蔽 ${uid} (${ev.lastNick || '无名'}) -> ${nextBucket}，拟人分=${Math.round(ev.humanlikeScore)}`);
				} else if (ev.decision === 'suspected' && !isStrictOrigin) {
					this.db.prepare('DELETE FROM shielded_bots WHERE user_id = ?').run(uid);
					markRehabWatermark();
					this.suspicionScores.set(uid, {
						score: Math.min(threshold - 5, Math.max(25, ev.finalSuspicion)),
						reasons: ev.reasons.length ? ev.reasons : ['重扫转入观察窗口'],
						nickname: ev.lastNick,
						groupId: ev.lastGid,
						updatedAt: now
					});
					rehabilitatedIds.push(uid);
					changes.push({
						userId: uid,
						nickname: ev.lastNick,
						from: 'shielded',
						to: 'suspected',
						humanlikeScore: Math.round(ev.humanlikeScore),
						msgCount: ev.msgCount,
						reason: '重扫确认未达屏蔽比例，降为疑似观察'
					});
				}
			}
		}

		// 2. 双向动态重审原「已放行 / 高拟人白名单」账号（除了主人外，近期退化/带AI味即撤销放行并降级或屏蔽）
		if (reevaluateWhitelisted) {
			const wlRows = this.db.prepare(
				reevaluateManual
					? "SELECT * FROM shielded_bots WHERE status = 'whitelisted'"
					: "SELECT * FROM shielded_bots WHERE status = 'whitelisted' AND source = 'auto'"
			).all();
			for (const prevRow of wlRows) {
				const uid = String(prevRow.user_id || '').trim();
				if (!/^\d{5,13}$/.test(uid) || (masterUin && uid === masterUin)) continue;
				const history = this._collectRecentSpeakerMessages(uid, { groupId, limit: 60, windowDays, now });
				if (history.length === 0) continue;

				const prevUpdatedAt = Number(prevRow.updated_at || 0);
				const freshHistory = history.filter((h) => Number(h.created_at) > prevUpdatedAt);
				if (prevRow.source === 'manual') {
					const staleOlderDay = now - prevUpdatedAt >= 86_400_000 && history.length >= 4;
					if (freshHistory.length < 4 && !staleOlderDay) continue;
				}

				const evalHistory = freshHistory.length >= 4 ? freshHistory : history;
				checkedWhitelisted += 1;
				checkedUids.add(uid);

				const ev = this._evaluateSpeakerHistory(uid, evalHistory, {
					nickname: prevRow.nickname || '',
					groupId: prevRow.group_id || groupId || '',
					now
				});
				this._mergeSpeakerProfile(uid, ev.profile, now);
				scanned += evalHistory.length;

				const evStr = String(prevRow.evidence_json || '');
				const isAutoHighHumanlike = prevRow.source === 'auto' && evStr.includes('high_humanlike_ai');
				const topReasons = ev.reasons.slice(0, 3);
				const shouldDowngradeToShield = ev.decision === 'shielded';
				const shouldDowngradeToSuspected = !shouldDowngradeToShield && (
					ev.decision === 'suspected' ||
					(isAutoHighHumanlike && ev.msgCount >= 4 && ev.roboticCount >= 1 && ev.humanlikeScore < passThreshold - 15)
				);

				if (shouldDowngradeToShield) {
					const reasonStr = `重扫发现近期发言AI味过重，撤销旧放行并屏蔽${topReasons.length ? '：' + topReasons.join('；') : ''}`;
					upsertAutoShield(uid, ev, reasonStr, ['rescan_downgraded', ...topReasons]);
					this._syncConfigListsRemoval(uid, { removeWhitelist: true });
					downgradedToShieldedIds.push(uid);
					changes.push({
						userId: uid,
						nickname: ev.lastNick,
						from: 'whitelisted',
						to: 'shielded',
						humanlikeScore: Math.round(ev.humanlikeScore),
						msgCount: ev.msgCount,
						reason: reasonStr
					});
					this.log('warn', `[fish-core] 历史重扫撤销旧放行并屏蔽 ${uid} (${ev.lastNick || '无名'})，拟人分=${Math.round(ev.humanlikeScore)}`);
				} else if (shouldDowngradeToSuspected) {
					this.db.prepare('DELETE FROM shielded_bots WHERE user_id = ?').run(uid);
					this._syncConfigListsRemoval(uid, { removeWhitelist: true });
					const suspReasons = ['重扫发现近期拟人度不足/带AI味，撤销旧放行进入观察', ...topReasons].slice(0, 8);
					this.suspicionScores.set(uid, {
						score: Math.max(25, Math.min(threshold - 5, ev.finalSuspicion || 35)),
						reasons: suspReasons,
						nickname: ev.lastNick,
						groupId: ev.lastGid,
						updatedAt: now
					});
					downgradedToSuspectedIds.push(uid);
					changes.push({
						userId: uid,
						nickname: ev.lastNick,
						from: 'whitelisted',
						to: 'suspected',
						humanlikeScore: Math.round(ev.humanlikeScore),
						msgCount: ev.msgCount,
						reason: suspReasons[0]
					});
					this.log('info', `[fish-core] 历史重扫降级观察 ${uid} (${ev.lastNick || '无名'}) -> suspected，拟人分=${Math.round(ev.humanlikeScore)}`);
				} else if (prevRow.source === 'auto') {
					this.db.prepare('UPDATE shielded_bots SET score = ? WHERE user_id = ?').run(Math.round(ev.humanlikeScore), uid);
				}
			}
		}

		// 3. 对剩余未入库群聊发言人采用完全相同的纯评估器进行幂等判定（不再累计放大嫌疑分）
		const candidateUids = new Map();
		const ledgerSql = target
			? `SELECT owner_id FROM event_ledger WHERE channel_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT ?`
			: `SELECT owner_id FROM event_ledger WHERE channel_id LIKE 'group:%' AND role = 'user' ORDER BY created_at DESC LIMIT ?`;
		const rawLedger = target
			? this.db.prepare(ledgerSql).all(target, cap)
			: this.db.prepare(ledgerSql).all(cap);

		const personStmt = this.db.prepare('SELECT display_name, qq_uin FROM person WHERE canonical_id = ?');
		const personByUinStmt = this.db.prepare('SELECT display_name FROM person WHERE qq_uin = ? LIMIT 1');
		const cidCache = new Map();

		for (const r of rawLedger) {
			const oid = String(r.owner_id || '');
			if (!oid.startsWith('user:')) continue;
			const cid = oid.slice(5);
			let p = cidCache.get(cid);
			if (p === undefined) {
				p = personStmt.get(cid) || null;
				cidCache.set(cid, p);
			}
			const uid = String(p?.qq_uin || '').trim();
			if (/^\d{5,13}$/.test(uid) && !candidateUids.has(uid)) {
				candidateUids.set(uid, String(p?.display_name || ''));
			}
		}

		try {
			const qSql = target
				? `SELECT DISTINCT sender_id FROM quote_map WHERE channel_id = ? AND is_self = 0 ORDER BY created_at DESC LIMIT ?`
				: `SELECT DISTINCT sender_id FROM quote_map WHERE channel_id LIKE 'group:%' AND is_self = 0 ORDER BY created_at DESC LIMIT ?`;
			const rawQuotes = target
				? this.db.prepare(qSql).all(target, cap)
				: this.db.prepare(qSql).all(cap);
			for (const q of rawQuotes) {
				const uid = String(q.sender_id || '').trim();
				if (/^\d{5,13}$/.test(uid) && !candidateUids.has(uid)) {
					const pRow = personByUinStmt.get(uid);
					candidateUids.set(uid, String(pRow?.display_name || ''));
				}
			}
		} catch { /* ignore */ }

		for (const p of this.speakerProfiles.values()) {
			const uid = String(p?.userId || '').trim();
			if (/^\d{5,13}$/.test(uid) && !candidateUids.has(uid)) {
				if (!groupId || !p.groupId || p.groupId === String(groupId)) {
					candidateUids.set(uid, String(p.nickname || ''));
				}
			}
		}

		for (const [uid, nick] of candidateUids.entries()) {
			if (checkedUids.has(uid)) continue;
			if (masterUin && uid === masterUin) continue;
			if (this.isMasterOrWhitelisted(uid) || this.isShielded(uid)) continue;

			const history = this._collectRecentSpeakerMessages(uid, { groupId, limit: 60, windowDays, now });
			if (history.length === 0) continue;

			checkedUids.add(uid);
			scanned += history.length;
			const ev = this._evaluateSpeakerHistory(uid, history, {
				nickname: nick,
				groupId: groupId || '',
				now
			});
			this._mergeSpeakerProfile(uid, ev.profile, now);

			if (ev.decision === 'shielded') {
				const reasonStr = ev.reasons.slice(0, 4).join('；') || '多维行为特征触发自动防污染屏蔽';
				upsertAutoShield(uid, ev, reasonStr, ev.reasons.slice(0, 6));
				newlyOnlyIds.push(uid);
				changes.push({
					userId: uid,
					nickname: ev.lastNick,
					from: 'neutral',
					to: 'shielded',
					humanlikeScore: Math.round(ev.humanlikeScore),
					msgCount: ev.msgCount,
					reason: reasonStr
				});
			} else if (ev.decision === 'whitelisted') {
				this._promoteHighHumanlike({
					uid,
					nickname: ev.lastNick,
					groupId: ev.lastGid,
					humanlikeScore: ev.humanlikeScore,
					evidenceTag: 'behavior_verified',
					now
				});
			} else if (ev.decision === 'suspected') {
				const prevSusp = this.suspicionScores.get(uid);
				const hasAfengWatch = Boolean(prevSusp?.reasons?.some((r) => r.includes('外部判别助手') || r.includes('阿风')));
				this.suspicionScores.set(uid, {
					score: Math.min(threshold - 5, Math.max(hasAfengWatch ? Number(prevSusp?.score || 0) : 0, ev.finalSuspicion)),
					reasons: [...new Set([...(hasAfengWatch ? (prevSusp?.reasons || []) : []), ...ev.reasons])].slice(0, 8),
					nickname: ev.lastNick,
					groupId: ev.lastGid,
					updatedAt: now
				});
			} else {
				const prevSusp = this.suspicionScores.get(uid);
				const hasAfengWatch = Boolean(prevSusp?.reasons?.some((r) => r.includes('外部判别助手') || r.includes('阿风')));
				if (!hasAfengWatch) {
					this.suspicionScores.delete(uid);
				}
			}
		}
		this._saveSuspicion();
		this._saveSpeakerProfiles();
		this.flush();

		const allShieldedIds = [...new Set([...newlyOnlyIds, ...downgradedToShieldedIds])];
		const out = {
			scanned,
			checkedShielded,
			checkedWhitelisted,
			newlyShielded: newlyOnlyIds.length,
			downgradedToShielded: downgradedToShieldedIds.length,
			downgradedToSuspected: downgradedToSuspectedIds.length,
			downgradedFromWhitelist: downgradedToShieldedIds.length + downgradedToSuspectedIds.length,
			downgradedToShieldedIds,
			downgradedToSuspectedIds,
			shieldedIds: allShieldedIds,
			rehabilitated: rehabilitatedIds.length,
			rehabilitatedIds,
			suspectedCount: this.listSuspected().length,
			changes: changes.slice(0, 120)
		};

		if (recordSummary) {
			try {
				const prevSummary = this.getDailyRescanSummary();
				const persisted = {
					...out,
					dateKey: trigger === 'daily' ? dateKeyOf(now) : (prevSummary?.dateKey || dateKeyOf(now)),
					ranAt: now,
					trigger
				};
				setKv(this.db, DAILY_RESCAN_KV_KEY, persisted, now);
			} catch { /* ignore */ }
		}
		return out;
	}

	/** 每日自动历史重扫（同一自然日内默认去重，除非 force=true）。 */
	runDailyReevaluation({ force = false, limit = 1500, windowDays = null, now = this.now() } = {}) {
		const learnCfg = this._learnCfg();
		const prev = this.getDailyRescanSummary();
		const today = dateKeyOf(now);

		if (!force) {
			if (learnCfg.dailyRescanEnabled === false) {
				return { ok: true, skipped: true, reason: 'disabled', summary: prev };
			}
			if (prev && prev.dateKey === today) {
				return { ok: true, skipped: true, reason: 'already_ran_today', summary: prev };
			}
		}

		const win = Number.isFinite(Number(windowDays)) && Number(windowDays) > 0
			? Number(windowDays)
			: (Number(learnCfg.dailyRescanWindowDays) || 7);
		const scanRes = this.scanEventLedger({
			limit,
			windowDays: win,
			reevaluateAuto: true,
			reevaluateWhitelisted: true,
			reevaluateShielded: true,
			reevaluateManual: true,
			recordSummary: true,
			trigger: 'daily',
			now
		});
		const summary = {
			...scanRes,
			dateKey: today,
			ranAt: now,
			trigger: 'daily'
		};
		try {
			setKv(this.db, DAILY_RESCAN_KV_KEY, summary, now);
		} catch { /* ignore */ }
		this.log(
			'info',
			`[fish-core] 完成每日防污染动态重扫(${today}): 复核已屏蔽 ${scanRes.checkedShielded} · 复核已放行 ${scanRes.checkedWhitelisted} · 撤销放行 ${scanRes.downgradedFromWhitelist} · 改善解封 ${scanRes.rehabilitated} · 新增屏蔽 ${scanRes.newlyShielded}`
		);
		return { ok: true, skipped: false, ...summary };
	}
}
