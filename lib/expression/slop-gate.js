/**
 * slop-gate.js —— 两级反 AI 味与安全出站门控。
 *
 * Level-1 (<2ms 确定性清洗)：
 *   1. stripModelTags：剥离 <think>/<tool_response>/<json> 泄漏；
 *   2. sanitizeLeaks：拦截 sk- 密钥、Bearer Token、本机磁盘路径与非预期推广外链；
 *   3. cleanSurfaceFormat：去 Markdown 标题/粗体、去舞台括号动作描写、去角色名前缀；
 *   4. dedupeParagraphs：清理同轮段落重复；
 *   5. softenPunctuation：概率将长段书面逗号/破折号/分号转为口语空格（严格保护引号/括号/URL/多行段）。
 *
 * Level-2 (结构指纹评分 S1-S10)：
 *   检测“不是X而是Y”对偶、客服式反问菜单、枚举编号、心理咨询师套话、舞台剧腔等结构异味；
 *   超阈值时最多触发 1 次定向重写（不依赖海量负面词表黑名单）。
 */
import { paragraphKey, repeatsParagraph } from './repetition.js';
import { attachmentPressure } from '../affect/relational-integrity.js';

const SECRET_PATTERNS = [
	/\bsk-[A-Za-z0-9_-]{16,}\b/g,
	/\bBearer\s+[A-Za-z0-9._-]{16,}/gi
];
const WIN_PATH_RE = /[A-Za-z]:\\(?:Users|Windows|Program Files|AI|tmp|temp)[^\s\n"'`<>，。！？]*/gi;
const THEATRICAL_RE = /(眸光微动|嘴角勾起一抹|轻轻叹了口气|眼中闪过一丝|指尖微微颤抖|空气仿佛凝固|低沉的嗓音)/;
export const DOMINANT_ACCEPT_RE = /(?:(?:这|那|此)?(?:个|句|话|锅|账|笔账|单|招|刀|亏|顶?帽子|评价|评语|茬|份|情)?(?:我|咱|本[人鱼]?|姑且)?(?:全|都|先|照单|甘愿)?(?:认了|认下|认栽|领了|领下|领情|记下了|记着了|记账上|记在账上|收下了|收着了|接下了|接稳了|接住了|接得住|兜着|吃下了|笑纳了)|(?:^|[，,。！？!\s])(?:行|好|成|可以|没毛病)[，,、\s]{0,2}(?:算你|我认|我领|我记|算我欠|算我输|这锅我|这句我|这话我)|(?:算你|算我)(?:赢了?|狠|厉害|占上风|接住|认栽|欠你|拿捏)|这个我认)/;
export const REFEREE_SCORE_RE = /(?:(?:比刚才|比之前|比上一句|这句|这刀|这话|你这句).{0,6}(?:稳|重|狠|准|扎得准|够劲|够狠|杀伤力|有点东西|踩在点上|直戳|一针见血|正中靶心)|手术刀般|降维打击般|说白了[，,]?本质上)/;
export const DOMINANT_CLOSE_RE = /(?:好叭|好嘛|好嘟|你自己掂量|你看这样行吗|受益匪浅|让我们拭目以待|拭目以待|记住你说的话|咱们走着瞧|走着瞧|别让我失望|我倒要看看|你心里有数就行|算你过关|这回先放过你|姑且信你)/;
const DOMINANT_PREFIX_CLAUSE_RE = /^(?:(?:行|好|成|嗯|行吧|好吧|那行)[，,、\s]*)?(?:(?:算你|算我)(?:赢了?|狠|厉害|认栽|输了?|欠你|占上风)|(?:(?:这|那|此)?(?:个|句|话|锅|账|笔账|单|招|刀|亏|茬|份|情)?(?:我|咱|本[人鱼]?|姑且)?(?:全|都|先|照单|甘愿)?(?:认了|认下|认栽|领了|领下|领情|记下了|记着了|记账上|记在账上|收下了|收着了|接下了|接稳了|接住了|兜着|吃下了|笑纳了|认账)|这个我认))[，,。！!~\s]+/;
const ANTI_EVASION_GUIDE = '【严格禁令】不要把「我认了」换成「我领了/我记下了/我收下了/算我欠你的」等任何同义词！彻底删掉对对方的话表态、认领、记账、打分或霸总定调的前摇/收尾，只直接回具体事情本身或自然接话。';

export function extractSlopArchetypes(text) {
	const t = String(text ?? '').trim();
	if (!t) return { archetypes: [], snippets: [] };
	const archetypes = [];
	const snippets = [];
	const check = (re, tag) => {
		const m = re.exec(t);
		if (m) {
			archetypes.push(tag);
			snippets.push(m[0].trim().slice(0, 24));
		}
	};
	check(DOMINANT_ACCEPT_RE, 'dominant_ack');
	check(REFEREE_SCORE_RE, 'referee_score');
	check(DOMINANT_CLOSE_RE, 'dominant_close');
	return { archetypes, snippets };
}

export function stripDominantPrefix(text) {
	let current = String(text ?? '').trim();
	let changed = false;
	for (let i = 0; i < 2; i++) {
		const m = DOMINANT_PREFIX_CLAUSE_RE.exec(current);
		if (!m) break;
		const tail = current.slice(m[0].length).trim();
		if ([...tail].length < 4) break;
		current = tail;
		changed = true;
	}
	return { text: current, changed };
}

/** 1) 剥除模型内部标签（<think>、未闭合 <think>、<tool_response>、<json>）。 */
export function stripModelTags(input) {
	let text = String(input ?? '');
	let changed = false;

	const pairs = [
		/<think>[\s\S]*?<\/think>/gi,
		/<tool_response>[\s\S]*?<\/tool_response>/gi,
		/<json>[\s\S]*?<\/json>/gi
	];
	for (const re of pairs) {
		const next = text.replace(re, '');
		if (next !== text) {
			text = next;
			changed = true;
		}
	}

	const openThink = text.search(/<think>/i);
	if (openThink !== -1) {
		text = text.slice(0, openThink);
		changed = true;
	}
	const openTool = text.search(/<tool_response>/i);
	if (openTool !== -1) {
		text = text.slice(0, openTool);
		changed = true;
	}

	const normalized = text.replace(/\r\n/g, '\n');
	const leakedPreambleRe = /^(?:(?:哦|嗯|行|好|那|额)[，,。！!\s]+)?(?:(?:这条|这句)?(?:要我|让我|得我)(?:回|回复|接)(?:这条|这句|一下|他|她)?|(?:我先|先|准备|打算|应该|试着|试试)(?:回这条|回复这条|回这句|这么回|这样回|接这句|接一下|回他|回她|回个|想想怎么回)|(?:内部思考|思考过程|回复思路|草稿|拟回复)[：:])[^\n]*\n+/;
	const preambleMatch = leakedPreambleRe.exec(normalized);
	if (preambleMatch) {
		const tail = normalized.slice(preambleMatch[0].length).trim();
		if ([...tail].length >= 2) {
			text = tail;
			changed = true;
		}
	} else {
		const inlineDraftLeakRe = /^(?:(?:哦|嗯)[，,。！!\s]+)?(?:这条|这句)?(?:要我|让我)(?:回|回复)这(?:条|句)[，,。！!\s]+/;
		const inlineMatch = inlineDraftLeakRe.exec(normalized);
		if (inlineMatch) {
			const tail = normalized.slice(inlineMatch[0].length).trim();
			if ([...tail].length >= 2) {
				text = tail;
				changed = true;
			}
		}
	}

	return {
		text: text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+\n/g, '\n').trim(),
		changed
	};
}

/** 2) 安全清洗：屏蔽意外泄露的密钥与本机文件路径。 */
export function redactSecretsAndPaths(input) {
	let text = String(input ?? '');
	let redacted = false;
	for (const re of SECRET_PATTERNS) {
		const next = text.replace(re, '[已屏蔽敏感凭据]');
		if (next !== text) { text = next; redacted = true; }
	}
	const pathNext = text.replace(WIN_PATH_RE, '[本地路径]');
	if (pathNext !== text) { text = pathNext; redacted = true; }
	return { text, redacted };
}

/** 3) 清理日常 QQ 聊天里的 Markdown / 舞台括号 / 角色名前缀。 */
export function stripCasualFormatting(input, { personaName = '小鱼', stripMarkdown = true } = {}) {
	let text = String(input ?? '');
	if (personaName) {
		const prefixRe = new RegExp(`^\\s*${personaName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[:：]\\s*`);
		text = text.replace(prefixRe, '');
	}
	// 剥除舞台动作括号描写（只剥明显动作词，保留正常补充说明）
	text = text.replace(/[（(][^）)]{1,18}(?:笑|叹气|眨眼|点头|摇头|歪头|撇嘴|捂脸|托腮|偷笑|小声|轻声|沉默|顿了顿)[^）)]*[）)]/g, '');
	text = text.replace(/\*[^*\n]{1,16}(?:笑|叹气|眨眼|点头|摇头|歪头|托腮)[^*\n]*\*/g, '');

	if (stripMarkdown && !text.includes('```')) {
		text = text
			.replace(/^#{1,6}\s+/gm, '')
			.replace(/\*\*([^*\n]+)\*\*/g, '$1')
			.replace(/__([^_\n]+)__/g, '$1');
	}
	return text.replace(/\n{3,}/g, '\n\n').trim();
}

/** 4) 同轮段落去重。 */
export function dedupeParagraphs(input) {
	const paras = String(input ?? '').split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
	const kept = [];
	const keys = [];
	let dropped = 0;

	for (const p of paras) {
		const key = paragraphKey(p);
		if (keys.some(prev => repeatsParagraph(prev, key))) dropped += 1;
		else {
			keys.push(key);
			kept.push(p);
		}
	}
	return { text: kept.join('\n\n'), dropped };
}

/** 5) 书面标点口语柔化与情绪标点密度调节（punctDensity < 0.85 时适度压制感叹号）。 */
export function softenPunctuation(input, { random = Math.random, punctDensity = 1.0 } = {}) {
	const src = String(input ?? '');
	if (!src.trim()) return { text: src, changed: false };
	if (src.includes('\n') || src.includes('```')) return { text: src, changed: false };

	// 先切出保护区（引号、括号、URL）
	const protectedSpans = [];
	const tokenRe = /https?:\/\/\S+|“[^”]*”|"[^"]*"|（[^）]*）|\([^)]*\)/g;
	let masked = src.replace(tokenRe, (m) => {
		const idx = protectedSpans.push(m) - 1;
		return `\u0000P${idx}\u0000`;
	});

	const orig = masked;
	// 破折号与分号永远带明显书面腔
	masked = masked.replace(/——/g, () => (random() < 0.75 ? ' ' : '——'));
	masked = masked.replace(/；/g, () => (random() < 0.75 ? ' ' : '；'));
	if (Number(punctDensity) <= 0.85) {
		masked = masked.replace(/[!！]{2,}/g, '。').replace(/！/g, () => (random() < 0.65 ? '' : '！'));
	}

	// 句内逗号 ≥ 2 个才视作书面长串按概率柔化为空格
	const commaCount = (masked.match(/，/g) ?? []).length;
	if (commaCount >= 2) {
		masked = masked.replace(/，/g, () => (random() < 0.6 ? ' ' : '，'));
	}

	const changed = masked !== orig;
	const restored = masked
		.replace(/\u0000P(\d+)\u0000/g, (_, idx) => protectedSpans[Number(idx)])
		.replace(/ {2,}/g, ' ')
		.trim();
	return { text: restored, changed };
}

/** Level-2: S1-S22 结构指纹 AI 味评分（返回命中的指纹列表与总分）。 */
const HIGH_RISK_SLOP_CODES = new Set(['S10', 'S11', 'S14', 'S17', 'S20']);
const VISUAL_NARRATOR_RE = /(?:这|那)张?(?:图|图片|照片|截图|表情包)(?:里|中|上)?(?:可以?看到|显示(?:着|了)?|画着|拍的是|配文(?:写着|是))|(?:从|看)画面(?:里|中|来看)(?:可以|能)看出/u;
const CASUAL_CUE_FOR_CADENCE_RE = /(?:哈哈|笑死|草|艹|卧槽|离谱|绷不住|逆天|真的假的|寄了|麻了|好家伙|救命|woc|hhh|6{2,})/iu;

/** 纯函数自检镜（不依赖 fish-shield.js，避免循环导入）：检测工整对仗、极齐整四分句与（可选）单句空格双句抖机灵。 */
export function detectFlatFishCadence(input, { includeSpaceQuip = false } = {}) {
	const t = String(input ?? '').trim();
	if (!t || t.includes('```')) return { hit: false, reasons: [], score: 0 };
	const reasons = [];
	let score = 0;

	const twoClauseParallel =
		/^[^，,。！？\s]{2,10}得[^，,。！？\s]{1,8}[，,；;\s]+[^，,。！？\s]{2,10}得[^，,。！？\s]{1,8}[。！!]?$/.test(t) ||
		/^[^，,。！？\s]{2,10}(?:可以|行|算了|归[^，,\s]{1,4})[，,；;\s]+[^，,。！？\s]{2,12}(?:得|必须|另算|另结|归[^，,\s]{1,4})/.test(t) ||
		/^[\u4e00-\u9fa5]{2,5}\s+[\u4e00-\u9fa5]{2,5}\s+不是[\u4e00-\u9fa5]{2,8}$/.test(t);
	if (twoClauseParallel) {
		reasons.push('工整对仗');
		score = Math.max(score, 2.5);
	}

	const clauses = t.split(/[，,]/).map((s) => s.trim()).filter(Boolean);
	if (clauses.length >= 4) {
		const lens = clauses.map((c) => [...c].length);
		const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
		const dev = Math.sqrt(lens.reduce((a, b) => a + (b - avg) ** 2, 0) / lens.length);
		if (avg >= 6 && dev / avg < 0.12) {
			reasons.push('排比齐整');
			score = Math.max(score, 2.5);
		}
	}

	if (includeSpaceQuip && !/[，。！？、；：,.!?…—~～]/.test(t) && !CASUAL_CUE_FOR_CADENCE_RE.test(t)) {
		const parts = t.split(/\s+/).filter(Boolean);
		if (parts.length === 2) {
			const l0 = [...parts[0]].length;
			const l1 = [...parts[1]].length;
			if (l0 >= 4 && l0 <= 14 && l1 >= 4 && l1 <= 14 && Math.abs(l0 - l1) <= 4) {
				reasons.push('空格双句');
				score = Math.max(score, 1.5);
			}
		}
	}

	return { hit: reasons.length > 0, reasons, score };
}

export function scoreSlop(input, { scene = 'casual_chat', userLength = 20, explainMode = false, radar = null } = {}) {
	const text = String(input ?? '').trim();
	if (!text) return { score: 0, hits: [], pass: true, looped: false, loopToken: '' };

	const hits = [];
	const add = (code, weight, reason) => hits.push({ code, weight, reason });
	// A changing habit is a soft cost, not a new hard ban on the phrase.
	if (scene === 'casual_chat' && radar?.phrases?.some(p => p.term && text.includes(p.term))) {
		add('R1', 0.75, '近期相同措辞明显变多，换个切入点');
	}

	// S1: 闲聊中出现分点枚举列表（支持换行列表、行内 "1. xx 2. xx" 与 ①...②...）
	const hasNewlineList = /(?:^|\n)\s*(?:1\.|2\.|3\.|•|- )\s+/m.test(text) && (text.match(/(?:^|\n)\s*(?:\d+\.|•|- )\s+/gm)?.length ?? 0) >= 2;
	const hasInlineList = /(?:^|[\s，。：:])1[.、)）]\s*\S{2,28}[\s，。；;]+2[.、)）]\s*\S{2,28}/.test(text)
		|| /(?:^|[\s，。：:])[①-⑩][\s\S]{1,30}[②-⑩]/.test(text);
	if (scene !== 'practical_help' && (hasNewlineList || hasInlineList)) {
		add('S1', 2.5, '闲聊中出现分点编号列表');
	}
	// S2: “不是……而是……”排比对偶句式
	if (/不是[^，。\n]{2,18}[，,]而是[^，。\n]{2,18}/.test(text) || /与其说[^，。\n]{2,18}[，,]不如说/.test(text)) {
		add('S2', 2.0, '“不是…而是…”模板排比句式');
	}
	// S3: 总结性结尾词
	if (/(总而言之|综上所述|归根结底|总的来说)[，,]/.test(text)) {
		add('S3', 2.5, '使用书面总结收尾词');
	}
	// S4: 空洞咨询师共情开场白
	if (/^(我完全理解你的感受|听起来你现在很|你的感受是非常正常的|首先谢谢你愿意告诉我)/.test(text)) {
		add('S4', 2.5, '空洞心理咨询师式共情开场');
	}
	// S5: 客服式引导菜单
	if (/(如果你愿意的话?，我可以|你需要我帮你|随时告诉我你的想法|希望这些建议对你有帮助)/.test(text)) {
		add('S5', 2.5, '客服或助手式结尾引导语');
	}
	// S6: 过密破折号或分号
	if ((text.match(/——|；/g)?.length ?? 0) >= 2) {
		add('S6', 1.5, '连续书面破折号或分号');
	}
	// S7: 短输入触发超长小作文（>260字且无代码块，保留 80-240 字生动吐槽空间）
	if (scene !== 'practical_help' && !text.includes('```') && userLength <= 20 && [...text].length > 260) {
		add('S7', 2.0, '短对话触发过度膨胀长篇回答');
	}
	// S8: 剧场/网文描写腔
	if (THEATRICAL_RE.test(text)) {
		add('S8', 2.5, '出现旁白戏剧描写腔');
	}
	// S9: 连续三段相同起手词
	const lines = text.split(/\n+/).map((l) => l.trim()).filter((l) => l.length >= 4);
	if (lines.length >= 3 && lines[0].slice(0, 2) === lines[1].slice(0, 2) && lines[1].slice(0, 2) === lines[2].slice(0, 2)) {
		add('S9', 1.5, '连续排比句同字起手');
	}
	// S10: AI 元话语泄漏（修复 "作为 AI"/"身为 AI" 变体；放行带明确反驳/调侃语境的引号提及；explainMode=true 时放行）
	const s10Candidate = text.replace(
		/(哪会|才不会|不是|装什么|冒出个?|突然来一句|别学|少来|什么叫|讨厌|最烦|不会说|不会回|哪来的)([^“「"\n]{0,12})(?:“[^”]{1,24}”|「[^」]{1,24}」|"[^"]{1,24}")|(?:“[^”]{1,24}”|「[^」]{1,24}」|"[^"]{1,24}")(来扫兴|这种话|这套|那套|腔|味)/g,
		(m, p1 = '', p2 = '', s1 = '') => `${p1}${p2}${s1}`
	);
	if (!explainMode && /(?:(?:作为|身为|我只是)\s*(?:一个|一名|个)?\s*(?:AI|ＡＩ|人工智能|大?语言模型)|我的语言模型|根据系统提示词|系统指令不允许|提示词要求我)/i.test(s10Candidate)) {
		add('S10', 4.0, 'AI 元声明泄漏');
	}
	// S11: 鱼八股霸总认领/记账/接招腔（结构原形匹配，拦截同义词变体逃逸）
	if (DOMINANT_ACCEPT_RE.test(text)) {
		add('S11', 3.0, '鱼八股霸总认领/记账接话套话');
	}
	// S12: 鱼八股裁判打分、比重量与伪深刻腔
	if (REFEREE_SCORE_RE.test(text)) {
		add('S12', 2.5, '鱼八股裁判点评/比重量/伪深刻套话');
	}
	// S13: 霸总定调/留白/机械卖萌后缀收尾
	if (DOMINANT_CLOSE_RE.test(text)) {
		add('S13', 2.5, '鱼八股定调施压或机械卖萌收尾');
	}
	// S14: 末尾短语或触发词复读死循环
	const loopRes = detectRepetitionLoop(text);
	if (loopRes.looped) {
		add('S14', 3.0, `复读死循环 (${loopRes.token})`);
	}
	// S15: 三段式鱼八股（共情开头 + 泛建议铺垫 + 末尾钩子反问）
	const hasTrailingHookQ = /(?:要不要先|你想先从哪|你现在最想|咱们先|要不咱们先|你觉得先|需要我陪你先|要不你先)[^。\n]{0,24}[?？]\s*$/.test(text);
	const hasEmpathyOrAdviceLead = /(?:确实|我理解|挺烦|好难受|辛苦啦?|抱抱|摸摸)/.test(text) && /(?:先|可以试试|建议|第一步|另一方面)/.test(text);
	if (scene !== 'practical_help' && hasTrailingHookQ && hasEmpathyOrAdviceLead) {
		add('S15', 2.5, '三段式鱼八股（共情铺垫+泛建议+末尾钩子反问）');
	}
	// S16: 闲聊百科/说明书腔
	if (scene !== 'practical_help' && /(?:在(?:经济学|心理学|生物学|物理学|社会学|医学)中|从(?:本质|原理|定义)上(?:来看|讲|来说)|广义上来说|狭义上来说|其主要特征包括|通常被定义为)/.test(text)) {
		add('S16', 2.5, '闲聊中出现百科定义或说明书腔');
	}
	// S17: 工具/记忆库元话语泄漏（绝不向用户口头汇报查了库或调用工具）
	if (/(?:根据我的记忆库|我刚刚?查了一下?(?:数据库|记忆库|工具|系统)|调用了?\s*(?:fish_|ops_)\w+|记忆库(?:里|中)显示|系统工具返回|从本地数据库查到)/.test(text)) {
		add('S17', 3.5, '向用户口头泄漏内部工具或记忆库');
	}
	// S18: 闲聊结构化首先/其次/第一/第二说教模板
	if (scene !== 'practical_help' && /(?:首先[^。\n]{2,40}其次[^。\n]{2,40}(?:最后|再次)|第一[，,、：:][^。\n]{2,36}第二[，,、：:][^。\n]{2,36}(?:第三|最后))/.test(text)) {
		add('S18', 2.5, '闲聊中使用结构化分条说教模板');
	}
	// S19: 连续表情符号堆叠
	if (/(?:\p{Extended_Pictographic}\uFE0F?){4,}/u.test(text)) {
		add('S19', 1.5, '连续表情堆叠');
	}
	// S20: 依恋内疚诱导 / 情感绑架红线 (§5.19)
	if (attachmentPressure(text)) {
		add('S20', 2.5, '情感绑架或内疚诱导红线');
	}
	// S21: 多模态图说解说腔（闲聊下不播报画面）
	if (scene !== 'practical_help' && VISUAL_NARRATOR_RE.test(text)) {
		add('S21', 2.5, '多模态图说解说腔（应直接接笑点或细节，不播报画面）');
	}
	// S22: 双向自我反检测镜（工整对仗、齐整四分句、空格双句抖机灵）
	if (scene === 'casual_chat' || scene === 'teasing') {
		const cad = detectFlatFishCadence(text);
		if (cad.hit) {
			add('S22', cad.score, `自检节律告警：${cad.reasons.join('、')}`);
		}
	}

	const score = hits.reduce((sum, h) => sum + h.weight, 0);
	const hasHighRisk = hits.some((h) => HIGH_RISK_SLOP_CODES.has(h.code));
	return { score, hits, pass: score < 2.5 && !hasHighRisk, looped: loopRes.looped, loopToken: loopRes.token };
}

/** 检测尾词或短句复读死循环（借鉴 xxd4 破除思考/末尾触发词死循环思路）。 */
export function detectRepetitionLoop(input) {
	const s = String(input ?? '').trim();
	if (!s) return { looped: false, token: '' };
	const tailToken = /([好做嗯行对啊呀哦嘛呢])\1{3,}$/.exec(s);
	if (tailToken) {
		return { looped: true, token: tailToken[1] };
	}
	const clauseRepeat = /([^\s，。！？\n]{2,14})(?:[，。\s]*\1){2,}$/.exec(s);
	if (clauseRepeat) {
		return { looped: true, token: clauseRepeat[1] };
	}
	return { looped: false, token: '' };
}

/** 运行完整 Level-1 清洗管线。 */
export function cleanOutboundText(input, { personaName = '小鱼', stripMarkdown = true, soften = true, punctDensity = 1.0, random = Math.random } = {}) {
	const t1 = stripModelTags(input);
	const t2 = redactSecretsAndPaths(t1.text);
	const t3 = stripCasualFormatting(t2.text, { personaName, stripMarkdown });
	const t4 = dedupeParagraphs(t3);
	const t5 = soften ? softenPunctuation(t4.text, { random, punctDensity }) : { text: t4.text, changed: false };
	return {
		text: t5.text,
		tagsStripped: t1.changed,
		redacted: t2.redacted,
		dedupedCount: t4.dropped,
		softened: t5.changed
	};
}

/**
 * 综合 Level-2 结构门控 + 最多 1 次结构化定向重写 + Level-1 确定性清洗。
 */
export async function runSlopGate({
	text,
	radar = null,
	scene = 'casual_chat',
	userLength = 20,
	explainMode = false,
	userText = '',
	recentContext = '',
	personaName = '小鱼',
	regenerateFn = null,
	soften = true,
	punctDensity = 1.0,
	random = Math.random
}) {
	let current = cleanOutboundText(text, { personaName, soften: false, random }).text;
	const options = { scene, userLength, explainMode, radar };
	let evalRes = scoreSlop(current, options);
	let retried = false;

	if (!evalRes.pass && typeof regenerateFn === 'function') {
		retried = true;
		const feedback = evalRes.hits.map((h) => h.reason).join('；');
		const rewritten = await regenerateFn({
			originalText: current,
			feedback,
			hits: evalRes.hits,
			antiEvasionHint: ANTI_EVASION_GUIDE,
			userText,
			recentContext,
			scene
		});
		if (rewritten && String(rewritten).trim()) {
			const cleanedRewrite = cleanOutboundText(rewritten, { personaName, soften: false, random }).text;
			const rewriteEval = scoreSlop(cleanedRewrite, options);
			if (rewriteEval.score <= evalRes.score) {
				current = cleanedRewrite;
				evalRes = rewriteEval;
			}
		}
	}

	if (evalRes.hits.some((h) => h.code === 'S11')) {
		const stripped = stripDominantPrefix(current);
		if (stripped.changed) {
			const strippedEval = scoreSlop(stripped.text, options);
			if (strippedEval.score < evalRes.score) {
				current = stripped.text;
				evalRes = strippedEval;
			}
		}
	}

	const finalClean = cleanOutboundText(current, { personaName, soften, punctDensity, random });
	return {
		text: finalClean.text,
		retried,
		slopScore: evalRes.score,
		hits: evalRes.hits,
		passed: evalRes.pass,
		looped: Boolean(evalRes.looped),
		loopToken: evalRes.loopToken ?? '',
		rewritten: retried,
		meta: finalClean
	};
}
