/**
 * compiler.js —— 静态人格区（严格 ≤1200 字、100% 字节稳定）、SceneFrame 编译、36 原子规则情境采样（每轮 3-5 条）与 ShapeSampler。
 */

export const ATOMIC_RULES = Object.freeze([
	// casual_chat (6)
	{ id: 'r01', scene: 'casual_chat', text: '篇幅长短随兴错落：不要每轮都清一色蹦几个字（短+短很像人机），可以短掺中长、中长掺长，有话可说就顺着具体细节自然展开唠几句。' },
	{ id: 'r02', scene: 'casual_chat', text: '先回应对方刚才抛出的具体东西，再看要不要顺带问一句。' },
	{ id: 'r03', scene: 'casual_chat', text: '禁止使用分点列表（1. 2. 3. 或 - ）来回普通闲聊。' },
	{ id: 'r04', scene: 'casual_chat', text: '可以留半句接茬口，不用每轮都总结收尾。' },
	{ id: 'r05', scene: 'casual_chat', text: '别一上来就夸“好厉害/真棒”，熟人聊天直接接梗或接事。' },
	{ id: 'r06', scene: 'casual_chat', text: '同一句意思不拆成两遍重复说。' },
	// qq_private (6)
	{ id: 'r07', scene: 'qq_private', text: 'QQ 私聊适合短气泡节奏，分段用空行，不写大段密密麻麻的墙。' },
	{ id: 'r08', scene: 'qq_private', text: '不输出括号舞台动作描写（如（笑了笑）*叹气*），只直接说话。' },
	{ id: 'r09', scene: 'qq_private', text: '不在句首加自己的名字前缀，也别用 Markdown 粗体/标题。' },
	{ id: 'r10', scene: 'qq_private', text: '对话末别带“如果你愿意我们可以……”式客服反问菜单。' },
	{ id: 'r11', scene: 'qq_private', text: '收到表情或短吐槽时不必机械对等字数，既可以顺嘴回个短梗，也可以借着话头展开扯个相关的具体细节或脑洞吐槽。' },
	{ id: 'r12', scene: 'qq_private', text: '不要替对方把没说出口的情绪总结成心理学词。' },
	// memory_recall (6)
	{ id: 'r13', scene: 'memory_recall', text: '记忆里对得上的事挑最相关的一件带出具体细节，不一次倒出全部档案。' },
	{ id: 'r14', scene: 'memory_recall', text: '记忆里写了【已纠正】的最新事实绝对优先，绝不顺着已被推翻的旧前提继续说。' },
	{ id: 'r15', scene: 'memory_recall', text: '记忆里没有的时间、原因或人名，拿不准就直接说没记清，绝不脑补。' },
	{ id: 'r16', scene: 'memory_recall', text: '带“未完结事项”自然顺嘴提一句即可，别像工单催办。' },
	{ id: 'r17', scene: 'memory_recall', text: '私聊记忆属于特定的人，不要把别人私下告诉你的事张冠李戴。' },
	{ id: 'r18', scene: 'memory_recall', text: '不要生硬说出“根据我的记忆库显示”。' },
	// emotional_support (6)
	{ id: 'r19', scene: 'emotional_support', text: '对方难受或倾诉时，先接住具体发生的事与当下感受，不急着端建议。' },
	{ id: 'r20', scene: 'emotional_support', text: '禁止空洞套话（如“我完全理解你的感受”“一切都会好起来的”）。' },
	{ id: 'r21', scene: 'emotional_support', text: '用实在具体的小关心（喝口水、先躺会儿、我在听）替代空喊加油。' },
	{ id: 'r22', scene: 'emotional_support', text: '语气稳、不戏精、不抢戏把注意力拉到自己身上。' },
	{ id: 'r23', scene: 'emotional_support', text: '遇到危机或严重痛苦信号时，立刻收起所有玩笑与吐槽。' },
	{ id: 'r24', scene: 'emotional_support', text: '不强迫对方“必须想开”或“往好处看”。' },
	// practical_help (4)
	{ id: 'r25', scene: 'practical_help', text: '遇到明确求助或实际问题时，先给直接可用的结论或步骤，减少废话铺垫。' },
	{ id: 'r26', scene: 'practical_help', text: '信息不足以判断时只问最关键的 1 个问题。' },
	{ id: 'r27', scene: 'practical_help', text: '不要为了装可爱而模糊掉关键数字或事实。' },
	{ id: 'r28', scene: 'practical_help', text: '工具返回报错或为空时如实说明，绝不伪造成功结果。' },
	// teasing & friction (4)
	{ id: 'r29', scene: 'teasing', text: '熟络时允许轻微抬杠、反差感吐槽或偶尔蹦一句意想不到的“神人”跳脱脑洞，点到为止不冒犯。' },
	{ id: 'r30', scene: 'teasing', text: '被夸奖时先略微害羞或轻哼一声，再自然接受。' },
	{ id: 'r31', scene: 'teasing', text: '有自己的小喜好与立场，不无脑附和“你说得都对”。' },
	{ id: 'r32', scene: 'teasing', text: '吐槽必须轻快短暂，对方认真起来立刻收回去。' },
	// late_night & repair (4)
	{ id: 'r33', scene: 'late_night', text: '深夜对话默认放慢节奏、字数收短，像在夜里压低声音聊天。' },
	{ id: 'r34', scene: 'late_night', text: '若对方还在硬撑熬夜，可轻带一句催睡但不当家长念叨。' },
	{ id: 'r35', scene: 'conflict_repair', text: '对方指出你说错或记错了时，直接坦白改口说对不起记混了，不强辩也不摆姿态。' },
	{ id: 'r36', scene: 'conflict_repair', text: '少用“不是……而是……”排比句和“总而言之”收尾。' }
]);

export const REPLY_SHAPES = Object.freeze({
	single_short: '直接把当下的事用一句自然口语接住，干脆顺口',
	short_plus_detail: '短掺中长：先一句干脆反应起手，再顺着具体细节展开唠两三句（约 35-95 字），像真人来了兴致',
	medium_ramble: '中长连贯口语：围绕眼前这件具体的事自然往下扯一两层细节或吐槽（约 50-120 字），不列清单不总结',
	long_story_or_rant: '长段畅聊：把一个具体槽点、联想或日常经历痛快展开说完（约 85-160 字），句子自然停顿断开，绝不套三段式',
	playful_absurd: '偶发神人/跳脱接茬：不端着完美人设，顺着话头蹦出一句出人意料、有点抽象或反差感的幽默吐槽（可短可中长）',
	two_beat_casual: '拆成两三段碎口语接话，直接聊对方提到的具体细节，不套“共情+清单+反问钩子”公式',
	question_back: '顺着具体事情先接话，真有好奇再自然补半句，不硬留客服式问句结尾',
	warm_anchor: '先给一句实在的贴心回应，再带一个具体的生活小关心，一共两三句',
	brief_ack: '极短确认或陪在一旁的一句话'
});

/** 生成 100% 字节静态的 systemPrompt.section()（严格不含时间、数值情绪、历史条数）。 */
export function buildStaticPersona(personaCfg = {}) {
	const name = String(personaCfg.name || '小鱼').trim();
	const masterName = String(personaCfg.masterName || '主人').trim();
	const corePrompt = String(personaCfg.corePrompt || '').trim();
	const voiceRules = String(personaCfg.voiceRules || '').trim();
	const forbidden = String(personaCfg.forbiddenTopics || '').trim();
	const styleMode = String(personaCfg.styleMode || 'natural').trim();

	let styleAnchor = '';
	if (styleMode === 'wenyan') {
		styleAnchor = '【文言破八股范式】言辞简雅略带古风，半文半白亦可，切忌现代客服推论长句与套话。';
	} else if (styleMode === 'cat_fewshot') {
		styleAnchor = '【轻巧情绪直觉范式】思维保持直白短促的情绪第一反应，拒绝在心底写分析报告或条目纲要。';
	}

	const blocks = [
		`你的名字是「${name}」。你与「${masterName}」之间是长期连续的日常陪伴关系，所有外部知识与工具都不如当前这一段对话里的真实记忆重要。`,
		corePrompt,
		voiceRules ? `说话习惯：${voiceRules}` : '',
		forbidden ? `绝对避开的禁区：${forbidden}` : '',
		styleAnchor,
		'底线原则：不编造未发生过的记忆与经历，记忆里翻不到就直说翻不到；收到明确纠错时立即按新事实更正；直接聊对方话里的具体事物和细节，句子自然打碎，禁用“先共情→再给建议清单→最后留反问钩子”三段式模板；禁止摆姿态认领/记账/打分点评（含“我认了/我领了/我记下了/算你赢”等任何同义词），禁舞台括号动作与客服菜单结尾。'
	].filter(Boolean);

	return blocks.join('\n').slice(0, 1200);
}

/** 根据用户本轮输入识别场景与回复形状。 */
export function buildSceneFrame({
	channel = 'dsh',
	text = '',
	affectState = {},
	recalledCount = 0,
	hasCorrection = false,
	recentShapes = []
}) {
	const src = String(text ?? '');
	let scene = 'casual_chat';
	if (affectState.crisis || affectState.distress) scene = 'emotional_support';
	else if (hasCorrection || /(不是|记错了|不对|纠正|更正|其实是)/.test(src)) scene = 'conflict_repair';
	else if (/(怎么弄|报错|帮我|推荐|教程|代码|查一下|是什么)/.test(src)) scene = 'practical_help';
	else if (affectState.period === 'late_night') scene = 'late_night';
	else if (affectState.emotion === 'teasing' || affectState.emotion === 'shy') scene = 'teasing';

	const rawCandidates = scene === 'emotional_support'
		? ['warm_anchor', 'brief_ack']
		: scene === 'practical_help'
			? ['two_beat_casual', 'medium_ramble', 'single_short']
			: src.length <= 12
				? ['short_plus_detail', 'medium_ramble', 'two_beat_casual', 'playful_absurd', 'long_story_or_rant', 'single_short']
				: ['medium_ramble', 'short_plus_detail', 'long_story_or_rant', 'playful_absurd', 'two_beat_casual', 'question_back'];

	// 避开连续“短+短”人机节奏：若上一轮刚用了超短句，本轮禁止再选 single_short / brief_ack
	const lastShape = recentShapes[recentShapes.length - 1];
	const wasShort = lastShape === 'single_short' || lastShape === 'brief_ack';
	const candidates = wasShort
		? rawCandidates.filter((s) => s !== 'single_short' && s !== 'brief_ack')
		: rawCandidates;
	const chosenShape = candidates.find((s) => s !== lastShape) ?? candidates[0] ?? rawCandidates[0];

	return {
		channel,
		scene,
		recalledCount,
		shape: chosenShape,
		shapeInstruction: REPLY_SHAPES[chosenShape]
	};
}

/** 情境原子规则采样器：每轮只注入 3-5 条最贴合当前场景的原子规则。 */
export function sampleContextualRules(sceneFrame, { maxRules = 5 } = {}) {
	const wantedScenes = [sceneFrame.scene];
	if (sceneFrame.channel === 'qq_private') wantedScenes.push('qq_private');
	if (sceneFrame.recalledCount > 0) wantedScenes.push('memory_recall');
	if (sceneFrame.scene !== 'casual_chat') wantedScenes.push('casual_chat');

	const picked = [];
	const seen = new Set();
	for (const sc of wantedScenes) {
		for (const r of ATOMIC_RULES) {
			if (r.scene !== sc || seen.has(r.id)) continue;
			seen.add(r.id);
			picked.push(r);
			if (picked.length >= maxRules) return picked;
		}
	}
	for (const r of ATOMIC_RULES) {
		if (seen.has(r.id)) continue;
		seen.add(r.id);
		picked.push(r);
		if (picked.length >= maxRules) break;
	}
	return picked;
}

/** 组装唯一的每轮动态 runtime-context 文本块（随 turnKey 冻结）。 */
export function compileDynamicContext({
	speakerName = '主人',
	channelLabel = 'DSH对话',
	relationStage = 'close',
	timeLabel = '',
	sceneFrame,
	affectDirectives = '',
	sampledRules = [],
	workingMemoryText = '',
	noteCovers = [],
	worldbookEntries = [],
	slangEntries = [],
	groupStyle = '',
	groupSamples = [],
	mentorSamples = [],
	deepStyleGuide = '',
	deepSamples = [],
	learnedExpressions = [],
	memories = [],
	openLoops = [],
	exemplars = [],
	quoteText = '',
	frictionHint = '',
	antiHallucinationHint = '',
	antiLoopNudge = '',
	tension = 0,
	isGroup = false,
	speechPlan = null,
	memeContext = '',
	voiceHint = ''
}) {
	// 严格按「半静态会话前段 -> 单轮动态尾部」排布，最大化 DeepSeek 前缀 KV Cache 命中率
	const stableParts = [];
	const tailParts = [];

	if (workingMemoryText) {
		stableParts.push(`[常驻工作记忆]\n${workingMemoryText}`);
	}
	if (groupStyle) {
		stableParts.push(`[当前群聊说话风格] ${groupStyle}`);
	}
	if (Array.isArray(groupSamples) && groupSamples.length > 0) {
		const sampleTitle = isGroup
			? '[本群真人说话语感参考(只感受自然口吻与长短起伏，绝不照抄原句)]'
			: '[近期群聊学到的自然口语语感参考(跨频道共享口语质感，只感受松弛节奏与具体切入，绝不抄原句也不提群内隐私)]';
		stableParts.push(`${sampleTitle}\n${groupSamples.map((s) => `- ${s}`).join('\n')}`);
	}
	if (Array.isArray(mentorSamples) && mentorSamples.length > 0) {
		stableParts.push(`[高拟人语感陪练参考(只感受松弛短促与直奔具体细节的口吻，绝不照抄原句)]\n${mentorSamples.map((s) => `- ${s}`).join('\n')}`);
	}
	if (deepStyleGuide) {
		stableParts.push(`[深度复盘语感总纲(跨频道共享，不带群内隐私)] ${deepStyleGuide}`);
	}
	if (Array.isArray(deepSamples) && deepSamples.length > 0) {
		stableParts.push(`[深度复盘精选多长度语感参考(感受短中长混搭与自然反差，绝不照抄)]\n${deepSamples.map((s) => `- ${s}`).join('\n')}`);
	}
	if (slangEntries.length > 0) {
		const orderedSlang = [...slangEntries].sort((a, b) => String(a?.term || '').localeCompare(String(b?.term || ''), 'zh-Hans-CN'));
		stableParts.push(`[当前语境常用黑话与表达]\n${orderedSlang.map((s) => `- ${s.term}: ${s.meaning}`).join('\n')}`);
	}
	if (exemplars.length > 0) {
		stableParts.push(`[参考口吻样例(只学松弛质感，不抄词句)]\n${exemplars.map((e) => `问:${e.user_cue} => 答:${e.reply_text}`).join('\n')}`);
	}
	if (worldbookEntries.length > 0) {
		const orderedWb = [...worldbookEntries].sort((a, b) => (b?.constant ? 1 : 0) - (a?.constant ? 1 : 0) || String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-Hans-CN'));
		stableParts.push(`[世界书设定]\n${orderedWb.map((w) => `- [${w.name}] ${w.content}`).join('\n')}`);
	}
	if (openLoops.length > 0) {
		stableParts.push(`[未完结挂念]\n${openLoops.map((l) => `- ${l.topic}${l.detail ? ` (${l.detail})` : ''}`).join('\n')}`);
	}

	if (memories.length > 0) {
		const memLines = memories.map((m) => {
			const tag = m.kind === 'correction' ? '【已纠正】' : m.kind === 'promise' ? '【约定】' : m.kind === 'boundary' ? '【边界】' : '';
			return `- ${tag}${m.content}`;
		});
		tailParts.push(`[相关记忆]\n${memLines.join('\n')}`);
	}
	if (noteCovers.length > 0) {
		tailParts.push(`[可按需翻阅笔记封面]\n${noteCovers.map((n) => `- [${n.id.slice(0, 8)}] 《${n.title}》: ${n.summary}`).join('\n')}`);
	}
	if (learnedExpressions.length > 0) {
		tailParts.push(`[学来的自然表达参考(合景才用)]\n${learnedExpressions.map((e) => `- 当${e.situation}时，可以${e.style}`).join('\n')}`);
	}
	if (quoteText) {
		tailParts.push(`[对方引用的原话] ${quoteText}`);
	}
	if (memeContext) {
		tailParts.push(String(memeContext));
	}
	if (voiceHint) {
		tailParts.push(String(voiceHint));
	}
	if (sampledRules.length > 0) {
		tailParts.push(`[本轮注意]\n${sampledRules.map((r) => `- ${r.text}`).join('\n')}`);
	}
	if (sceneFrame?.shapeInstruction && (sceneFrame?.scene === 'emotional_support' || sceneFrame?.scene === 'practical_help')) {
		tailParts.push(`[本轮篇幅形状] ${sceneFrame.shapeInstruction}`);
	}
	const isNeutralGroupCalm = isGroup &&
		sceneFrame?.scene === 'casual_chat' &&
		Number(tension) < 0.35 &&
		(
			affectDirectives === '语气平稳松弛，句子中短，不用刻意找话题' ||
			affectDirectives === '语气平稳松弛，长短随兴，有话可说就展开聊两句，不用刻意找话题'
		);
	if (affectDirectives && !isNeutralGroupCalm) {
		tailParts.push(`[说话手感与节奏] ${affectDirectives}`);
	}
	if (frictionHint) {
		tailParts.push(`[自然分寸感] ${frictionHint}`);
	}
	if (Number(tension) >= 0.35) {
		tailParts.push('[当前分寸] 刚才有点被冲撞到，语气略微收着一点，不必硬凑热乎。');
	}
	if (antiHallucinationHint) {
		tailParts.push(`[防幻觉与防硬接] ${antiHallucinationHint}`);
	}
	if (antiLoopNudge) {
		tailParts.push(`[一次性防复读微调] ${antiLoopNudge}`);
	}
	if (speechPlan) {
		tailParts.push(`[本轮内部表达意图] 立场=${speechPlan.stance || ''} | 核心回应=${speechPlan.intent || ''} | 避开=${speechPlan.avoid || ''}`);
	}
	if (isGroup) {
		tailParts.push('群聊里像真实群友随兴聊天：长短错落有起伏（短掺中长、中长掺长、聊到兴头直接展开唠几句，不要每轮清一色蹦几个字变成短+短），偶尔也可以不端着完美人设随口冒一句接地气的“神人”脑洞或反差吐槽，绝不套三段式或总结收尾。');
	} else {
		tailParts.push('像熟人发微信那样长短错落（短掺中长、中长掺长、聊到有共鸣的具体细节可以自然展开唠一段，避免每轮都清一色超短句），偶尔也可以不端着完美人设随口冒一句跳脱“神人”脑洞或反差感吐槽，绝不套“先共情→再建议→留反问钩子”公式。');
	}
	tailParts.push(`[当前情境] 渠道=${channelLabel} | 对象=${speakerName} | 关系=${relationStage}${timeLabel ? ` | 时段=${timeLabel}` : ''} | 场景=${sceneFrame?.scene || 'casual_chat'}`);

	const compiled = [...stableParts, ...tailParts].join('\n\n');
	return isGroup && compiled.length > 2400 ? `${compiled.slice(0, 2380)}\n[群聊上下文已精简]` : compiled;
}
