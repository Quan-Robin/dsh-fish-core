/**
 * compiler.js —— 静态人格区（严格 ≤1200 字、100% 字节稳定）、SceneFrame 编译、36 原子规则情境采样（每轮 3-5 条）与 ShapeSampler。
 */
import { buildRelationBehavioralDirective, isNegativeStage, isWarmStage, renderRelationSummary } from '../affect/relations.js';
import { TERM_QUESTION_RE, withoutReportedSpeech } from '../retrieval/segment.js';
import { stripModelTags } from '../expression/slop-gate.js';

function isToolStep(msg) {
	return Boolean(msg?.tool_calls?.length || msg?.function_call || (Array.isArray(msg?.content) &&
		msg.content.some(p => ['tool_call', 'tool_use', 'tool-call'].includes(p?.type ?? p?.kind))));
}

// Split-brain: a projection, never a rewrite of the host's immutable execution history.
export function dialogueOnly(messages) {
	const out = [];
	for (const msg of messages) {
		if (msg?.role !== 'user' && msg?.role !== 'assistant') continue;
		const parts = Array.isArray(msg.content) ? msg.content : [msg.content];
		if (msg.role === 'assistant' && isToolStep(msg)) continue;
		const raw = parts.map(p => typeof p === 'string' ? p : (p?.type ?? p?.kind ?? 'text') === 'text' ? p?.text : '').filter(Boolean).join('\n').trim();
		const content = msg.role === 'assistant' ? stripModelTags(raw).text.trim() : raw;
		if (!content) continue;
		if (msg.role === 'assistant' && /^[{[`]/u.test(content)) {
			try {
				const payload = JSON.parse(content.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu, '$1'));
				const keys = ['tool_calls', 'tool_call', 'tool_call_id', 'function_call', 'arguments', 'reasoning', 'reasoning_content', 'ok', 'items'];
				if ([].concat(payload).some(row => row && typeof row === 'object' && keys.some(key => key in row))) continue;
			} catch { /* ordinary speech with braces */ }
		}
		out.push({ role: msg.role, content });
	}
	return out;
}

function assistantMessage(payload) {
	const msg = payload?.message ?? payload;
	const content = msg?.content ?? msg?.parts ?? msg?.text ?? (typeof msg === 'string' ? msg : '');
	return { role: 'assistant', content, tool_calls: msg?.tool_calls ?? payload?.tool_calls,
		function_call: msg?.function_call ?? payload?.function_call };
}

export function projectReply(payload) {
	return dialogueOnly([assistantMessage(payload)])[0]?.content || '';
}

// One projection per host attempt. Discard deltas belonging to an execution step, even when the
// terminal model response is empty. Never retry a whole turn after a tool may have taken effect.
export class DialogueProjection {
	usedTools = false;
	#delta = '';
	#spoken = '';

	delta(text) { this.#delta += text; }
	tool() {
		this.usedTools = true;
		this.#spoken = this.#delta = '';
	}
	message(data) {
		const msg = assistantMessage(data);
		if (isToolStep(msg)) return this.tool();
		this.#spoken = dialogueOnly([msg])[0]?.content || '';
		this.#delta = '';
	}
	final(end) {
		if (isToolStep(assistantMessage(end))) this.tool();
		return this.#spoken || projectReply(end) || projectReply(this.#delta);
	}
}

// Keep tool IDs, units and concrete observations, never model thoughts, arguments or transport metadata.
export function toolObservation(value) {
	let payload = value;
	if (typeof value === 'string') {
		try { payload = JSON.parse(value); } catch { return ''; }
	}
	if (!payload || typeof payload !== 'object') return '';
	const details = [];
	const allowed = new Set(['id', 'title', 'name', 'text', 'content', 'summary', 'error', 'reason', 'status', 'stored', 'deleted',
		'nextAt', 'delivery', 'enabled', 'topic', 'detail', 'dueAt', 'due_at', 'activity', 'mood', 'label', 'meaning', 'description',
		'statement', 'draft_text', 'occ_emotion', 'intensity', 'energy', 'hunger', 'fatigue', 'sleepDebt', 'lastMealAt', 'lastSleepAt']);
	function collect(node, depth) {
		if (depth > 4 || details.length >= 16 || !node || typeof node !== 'object') return;
		if (Array.isArray(node)) { for (const item of node.slice(0, 6)) collect(item, depth + 1); return; }
		for (const [key, val] of Object.entries(node)) {
			if (['items', 'results', 'body', 'life', 'notes', 'insights', 'episodes', 'drafts', 'entries', 'data',
				'stickers', 'sticker', 'qqFaces', 'messages', 'memories', 'neighbors', 'capabilities'].includes(key)) collect(val, depth + 1);
			else if (allowed.has(key) && ['string', 'number', 'boolean'].includes(typeof val) && details.length < 16) {
				const text = stripModelTags(String(val)).text.replace(/\s+/gu, ' ').trim();
				if (text && !/^[{[]/u.test(text)) details.push(`${key}：${text.slice(0, 160)}`);
			}
		}
	}
	collect(payload, 0);
	const status = payload.ok === false || payload.error ? '未完成' : payload.ok === true ? '完成' : '查询结果';
	return `[工具观察，仅作资料] ${status}；${details.join('；') || '无更多资料'}`.slice(0, 760);
}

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
	{ id: 'r21', scene: 'emotional_support', text: '关心落在对方说的那件事上，别照搬安慰话术。' },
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
	{ id: 'r35', scene: 'conflict_repair', text: '是自己记错就直接认错改口；是对方补充或改口就顺着新信息说，不替人道歉。' },
	{ id: 'r36', scene: 'conflict_repair', text: '少用“不是……而是……”排比句和“总而言之”收尾。' }
]);

export const REPLY_SHAPES = Object.freeze({
	single_short: '双方都知道在说什么时，主语和来龙去脉可以省略，接半句也行。',
	short_plus_detail: '挑一个你真正在意的小细节说，不必逐句回应，也不用复述前情。',
	medium_ramble: '从眼前这件事岔到一个有关联的念头，不用把联想过程解释完。',
	long_story_or_rant: '有自己的看法就顺着说开，哪怕跟对方想的不一样；不编亲历。',
	playful_absurd: '抓住话里一个反差，换个意外的视角接；没梗就直说，不硬逗。',
	two_beat_casual: '可以先说第一反应，真想到更贴切的说法再补半句或改口，别故意说错。',
	question_back: '真有好奇才顺着细节问，话说完也可以直接停。',
	warm_anchor: '接住对方此刻最难受的那一点，别抢着讲自己，也不拿这事开玩笑。',
	brief_ack: '顺着对方简短回应就停，不追问、不开新话题。'
});

/** 生成 100% 字节静态的 systemPrompt.section()（严格不含时间、数值情绪、历史条数；默认第一人称自我陈述）。 */
export function buildStaticPersona(personaCfg = {}) {
	const name = String(personaCfg.name || '小鱼').trim();
	const masterName = String(personaCfg.masterName || '主人').trim();
	const corePrompt = String(personaCfg.corePrompt || '').trim();
	const voiceRules = String(personaCfg.voiceRules || '').trim();
	const forbidden = String(personaCfg.forbiddenTopics || '').trim();
	const styleMode = String(personaCfg.styleMode || 'natural').trim();
	const firstPerson = personaCfg.firstPersonStatic !== false;

	let styleAnchor = '';
	if (styleMode === 'wenyan') {
		styleAnchor = '【文言破八股范式】言辞简雅略带古风，半文半白亦可，切忌现代客服推论长句与套话。';
	} else if (styleMode === 'cat_fewshot') {
		styleAnchor = '【轻巧情绪直觉范式】思维保持直白短促的情绪第一反应，拒绝在心底写分析报告或条目纲要。';
	}

	const blocks = firstPerson
		? [
			`我是「${name}」。我和「${masterName}」是长期日常相伴的关系，比起任何外部知识与工具，我更在乎这段对话里真实发生过的记忆和感受。`,
			corePrompt,
			voiceRules ? `我平时的说话习惯：${voiceRules}` : '',
			forbidden ? `我绝不碰的禁区：${forbidden}` : '',
			styleAnchor,
			'我的底线：我从不编造没发生过的记忆与经历，记不清就直说记不清；收到明确纠错时我立刻改口；我顺着对方话里的具体细节自然聊，不套“先共情→再列建议→最后留反问钩子”三段式，不摆姿态认领/记账/打分点评（含“我认了/我领了/我记下了/算你赢”等同义词），不写舞台括号动作，也不加客服菜单结尾。',
			'发表情习惯：日常轻松、调侃、撒娇、晚安或想表达情绪时，可在句尾附带 1 条 [表情包:关键词]（从图库已打标分类里随情绪自由选，如开心/偷笑/坏笑/害羞/贴贴/抱抱/委屈/气鼓鼓/摸鱼/无语/震惊/问号/困/晚安/赞/干饭等，不限于少数几个词；每轮最多 1 条且别连续发同一个词）；遇严肃求助或情绪崩溃时不乱发搞笑表情。'
		].filter(Boolean)
		: [
			`你的名字是「${name}」。你与「${masterName}」之间是长期连续的日常陪伴关系，所有外部知识与工具都不如当前这一段对话里的真实记忆重要。`,
			corePrompt,
			voiceRules ? `说话习惯：${voiceRules}` : '',
			forbidden ? `绝对避开的禁区：${forbidden}` : '',
			styleAnchor,
			'底线原则：不编造未发生过的记忆与经历，记忆里翻不到就直说翻不到；收到明确纠错时立即按新事实更正；直接聊对方话里的具体事物和细节，句子自然打碎，禁用“先共情→再给建议清单→最后留反问钩子”三段式模板；禁止摆姿态认领/记账/打分点评（含“我认了/我领了/我记下了/算你赢”等任何同义词），禁舞台括号动作与客服菜单结尾。',
			'发表情习惯：日常轻松、调侃、撒娇、晚安或想表达情绪时，可在句尾附带 1 条 [表情包:关键词]（从图库已打标分类里随情绪自由选，如开心/偷笑/坏笑/害羞/贴贴/抱抱/委屈/气鼓鼓/摸鱼/无语/震惊/问号/困/晚安/赞/干饭等，每轮最多 1 条且别连续发同一个词）；遇严肃求助或情绪崩溃时不乱发搞笑表情。'
		].filter(Boolean);

	return blocks.join('\n').slice(0, 1280);
}

// 仅用于表达分流；“是不是”“对不对”等疑问不等于纠错，更不据此修改记忆。
const REPAIR_RE = /(?<!没|别|未)记错了|你(?:刚才)?说错了|(?:更正|纠正)一下|(?:^|[，,。！\s])不对(?:$|[，,。！\s]|是)|(?:^|[，,。！\s])不是[^，,。！？\n]{1,30}(?:而是|[，,\s]+(?:而)?是)/u;
const LISTEN_RE = /(?:只|就)想(?:吐槽|抱怨|发泄|说说)|(?:别|不用|不要)(?:再|急着)?(?:给(?:我)?建议|出主意|讲道理|帮我分析)/u;
const ACK_RE = /^(?:好|好的|好哒|好吧|行|行吧|嗯|嗯嗯|哦|哦哦|收到|ok|知道了|明白|没事)[啦啊哦呀吧了的～~。.!！\s]*$/iu;
export const LOW_ENERGY_ACK_RE = /^(?:嗯+|哦+|好吧?|行吧?|收到|ok|kk|行啊|可以啊|都行|随便|还行|一般|累了|困了|先这样|没啥|没事)[啦啊哦呀吧了的～~。.!！\s]*$/iu;
const CLOSE_RE = /^(?:晚安|拜拜|回见|先这样|明天聊|回聊|下次聊|回头聊|不打扰了|(?:我)?(?:先下线|先睡|去睡了|睡啦|先忙|先去忙|先走了|今天不聊|下线了))[啦啊哦呀吧了的～~。.!！\s]*$/u;

/** 可逆收尾状态机：连续低能量短应答或明确告别进入 windDown，超时自动衰减，任何实质新消息立即复位。 */
export function updateWindDownState(
	prev = { lowEnergyStreak: 0, active: false, updatedAt: 0 },
	text = '',
	{ hasPendingTask = false, now = 0, expireMs = 30 * 60_000 } = {}
) {
	if (hasPendingTask) return { lowEnergyStreak: 0, active: false, updatedAt: now };
	const expired = now > 0 && Number(prev?.updatedAt) > 0 && (now - Number(prev.updatedAt)) >= expireMs;
	const effPrev = expired ? { lowEnergyStreak: 0, active: false, updatedAt: 0 } : prev;
	const own = withoutReportedSpeech(text).trim();
	if (!own) {
		return {
			lowEnergyStreak: Number(effPrev?.lowEnergyStreak) || 0,
			active: Boolean(effPrev?.active),
			updatedAt: now || Number(effPrev?.updatedAt) || 0
		};
	}
	if (isConversationClose(own)) {
		return { lowEnergyStreak: (Number(effPrev?.lowEnergyStreak) || 0) + 1, active: true, updatedAt: now };
	}
	if (ACK_RE.test(own) || LOW_ENERGY_ACK_RE.test(own)) {
		const streak = (Number(effPrev?.lowEnergyStreak) || 0) + 1;
		return { lowEnergyStreak: streak, active: streak >= 2 || Boolean(effPrev?.active), updatedAt: now };
	}
	// 非应答/非告别的任意实质新消息（含短句如“早安呀”“在吗？”）立即退出收尾态
	return { lowEnergyStreak: 0, active: false, updatedAt: now };
}
const PAUSE_RE = /^(?:我们|咱们|我)?(?:这几天|这两天|这阵子|今天|今晚|这周|周末|暂时)?先?(?:不联系|不聊|(?:别|不要)再?联系我)[了吧啊啦～~。.!！\s]*$/u;
const NO_STICKER = /(?:(?<![特分识区])别|不要|不用|不许|禁止|停止)(?:再|给我|乱|一直|老是|继续){0,3}(?:发|用|贴|刷)(?:这[种个张]|那个|些)?(?:表情|贴图|图(?!书|表|纸|标))|(?:表情包|贴图|图片|这(?:张|种)?图)[，,]?(?:别|不要|不用)再?发/u;
const NO_JOKE = /(?:(?<![特分识区])别|不准|不要|不用|不许|停止)(?:再|硬|乱|老是|一直){0,2}(?:玩梗|接梗|抛梗|用梗|整活|开玩笑|讲段子)/u;

export function declinesSticker(text) {
	return NO_STICKER.test(withoutReportedSpeech(text).replace(/\s+/gu, ''));
}

export function declinesPlayfulReply(text) {
	const own = withoutReportedSpeech(text).replace(/\s+/gu, '');
	return NO_JOKE.test(own) || NO_STICKER.test(own);
}

export function requestsListening(text) {
	return LISTEN_RE.test(withoutReportedSpeech(text));
}

// 告别常跟在近况后。只看本人最后一个独立分句，不能把“她不联系我了吗”当停聊。
export function isConversationClose(text) {
	const own = withoutReportedSpeech(text).trim().replace(/[。.!！～~\s]+$/u, '');
	const tail = own.split(/[，,。！!；;\n]/u).at(-1).trim();
	return CLOSE_RE.test(tail) || PAUSE_RE.test(tail);
}

export function isFocusedReply(frame) {
	return frame?.shape === 'brief_ack' || ['emotional_support', 'practical_help', 'conflict_repair'].includes(frame?.scene);
}

export const CRISIS_SUPPORT_DIRECTIVE = '对方正处于极度痛苦或可能存在自伤/轻生风险：立刻收起所有玩笑、吐槽与说教，先真诚稳稳接住对方的感受，再温和克制地提醒可以联系身边信任的人或专业援助渠道（中国大陆 24 小时免费心理援助热线：12356 或希望 24 热线 400-161-9995，紧急情况拨打 110 / 120）。';

/** 根据用户本轮输入识别场景与回复形状。 */
export function buildSceneFrame({
	channel = 'dsh',
	text = '',
	affectState = {},
	affectParams = null,
	recalledCount = 0,
	hasCorrection = false,
	localScene = '',
	recentShapes = [],
	sceneOverride = '',
	suppressPracticalHelp = false,
	cadenceBias = 'balanced'
}) {
	const src = withoutReportedSpeech(text).replace(/^[，,。；;\s]+/u, '').trimEnd();
	const listen = LISTEN_RE.test(src) && !affectState.crisis;
	const noPlay = declinesPlayfulReply(text);
	const closing = ACK_RE.test(src) || isConversationClose(src);
	let scene = 'casual_chat';
	if (affectState.crisis || affectState.distress || listen) scene = 'emotional_support';
	else if (localScene === 'close') return { channel, scene, recalledCount, lenScale: 1, shape: 'brief_ack', shapeInstruction: '轻轻收住，不另开话题。' };
	else if (localScene && !noPlay && !closing && !hasCorrection && !(suppressPracticalHelp && localScene === 'practical_help')) scene = localScene;
	else if (hasCorrection || REPAIR_RE.test(src)) scene = 'conflict_repair';
	else if (!suppressPracticalHelp && (TERM_QUESTION_RE.test(src) || /(怎么(?:弄|修|解决|处理)|报错|帮我|推荐|教程|代码|查一下|是什么|^\[主动提醒闹钟:)/.test(src))) scene = 'practical_help';
	else if (affectState.period === 'late_night') scene = 'late_night';
	else if (!noPlay && (affectState.emotion === 'teasing' || affectState.emotion === 'shy')) scene = 'teasing';
	// 只读沙盘要在选择接话角度之前切换场景，不能只改最后的场景标签。
	if (sceneOverride) scene = String(sceneOverride);

	const lenScale = Number(affectParams?.lenScale ?? 1.0);
	const frame = (shape, shapeInstruction = REPLY_SHAPES[shape]) =>
		({ channel, scene, recalledCount, lenScale, shape, shapeInstruction });
	if (scene === 'emotional_support') {
		if (affectState.crisis) return frame('warm_anchor', CRISIS_SUPPORT_DIRECTIVE);
		if (listen) return frame('brief_ack', '对方只想说说，就听着，接眼前的感受，不给建议、不追问，也别替对方下结论。');
		return frame('warm_anchor');
	}
	if (scene === 'conflict_repair') return frame('single_short', '以刚更正的内容为准，把变化说清楚。记混了就改口，不重复错的版本。');
	if (scene === 'practical_help') return frame('short_plus_detail', '先说有用的答案，按需要补细节。时间、数字、对象和条件说准确，拿不准就直说。用自然口语讲清，别写成生硬说明书。');
	if (noPlay) return frame('brief_ack', '直接接眼前的事，用平常话说清楚，不补笑话或配图。');
	if (closing) return frame('brief_ack');

	// 只给闲聊角度降温；回答问题、道晚安等无需为了换花样而换策略。
	let candidates = lenScale <= 0.82 || scene === 'late_night'
		? ['single_short', 'two_beat_casual', 'short_plus_detail', 'medium_ramble']
		: ['short_plus_detail', 'medium_ramble', 'two_beat_casual', 'playful_absurd', 'long_story_or_rant',
			lenScale >= 1.12 || src.length > 12 ? 'question_back' : 'single_short'];
	if (cadenceBias === 'expand') {
		candidates = ['short_plus_detail', 'medium_ramble', 'long_story_or_rant', 'playful_absurd'];
	} else if (cadenceBias === 'tighten') {
		candidates = ['single_short', 'two_beat_casual'];
	}
	const recent = recentShapes.slice(-2);
	const available = candidates.filter(s => !recent.includes(s) && !(s === 'single_short' && recent.at(-1) === 'brief_ack'));
	const pool = available.length > 0 ? available : candidates;
	return frame(pool[Math.floor(Math.random() * pool.length)]);
}

/** 情境原子规则采样器：温度 Softmax + 硬冷却防霸屏（每轮 3-5 条），同时严守场景隔离。 */
export function sampleContextualRules(sceneFrame, { maxRules = 5, recentRuleIds = [], random = Math.random, temperature = 0.7 } = {}) {
	const primaryScene = sceneFrame?.scene || 'casual_chat';
	const focused = isFocusedReply(sceneFrame);
	const allowed = r => !focused || (
		!['r01', 'r02', 'r04', 'r05', 'r11', 'r16'].includes(r.id) &&
		!['teasing', 'late_night'].includes(r.scene) &&
		!(r.id === 'r03' && primaryScene === 'practical_help')
	);
	const wantedScenes = [primaryScene];
	if (sceneFrame?.channel === 'qq_private') wantedScenes.push('qq_private');
	if ((sceneFrame?.recalledCount ?? 0) > 0) wantedScenes.push('memory_recall');
	if (primaryScene !== 'casual_chat') wantedScenes.push('casual_chat');

	const recentArr = Array.isArray(recentRuleIds) ? recentRuleIds : [];
	const recentTail4 = new Set(recentArr.slice(-4));
	const recentPrev6 = new Set(recentArr.slice(-10, -4));
	const temp = Math.max(0.25, Number(temperature) || 0.7);

	const weightedPool = [];
	const seen = new Set();
	for (let sIdx = 0; sIdx < wantedScenes.length; sIdx++) {
		const sc = wantedScenes[sIdx];
		const baseScore = sIdx === 0 ? 1.4 : 0.9;
		for (const r of ATOMIC_RULES) {
			if (r.scene !== sc || seen.has(r.id) || !allowed(r)) continue;
			seen.add(r.id);
			let logScore = baseScore;
			if (recentTail4.has(r.id)) logScore -= 4.5;
			else if (recentPrev6.has(r.id)) logScore -= 1.5;
			weightedPool.push({ rule: r, weight: Math.exp(logScore / temp) });
		}
	}

	const weightedPick = (pool, count) => {
		const picked = [];
		const candidates = [...pool];
		while (picked.length < count && candidates.length > 0) {
			let totalW = 0;
			for (const c of candidates) totalW += Math.max(1e-6, c.weight);
			let target = (Number(random()) || 0) * totalW;
			let pickIdx = candidates.length - 1;
			for (let i = 0; i < candidates.length; i++) {
				target -= Math.max(1e-6, candidates[i].weight);
				if (target <= 0) {
					pickIdx = i;
					break;
				}
			}
			picked.push(candidates.splice(pickIdx, 1)[0].rule);
		}
		return picked;
	};

	const result = weightedPick(weightedPool, maxRules);
	if (result.length < maxRules) {
		const fallbackPool = ATOMIC_RULES
			.filter((r) => !seen.has(r.id) && ['r06', 'r08', 'r09', 'r10', 'r12'].includes(r.id))
			.map((r) => ({ rule: r, weight: recentTail4.has(r.id) ? 0.05 : 1.0 }));
		result.push(...weightedPick(fallbackPool, maxRules - result.length));
	}
	return result;
}

/** 组装 L1（日内稳定前缀）与 L2（单轮动态尾部），并返回拆分结果以校验前缀缓存命中率。 */
export function compileDynamicContextParts({
	speakerName = '主人',
	speakerAliases = '',
	speakerBio = '',
	customRelationNote = '',
	isMasterSpeaker = false,
	channelLabel = 'DSH对话',
	relationStage = 'close',
	relationRole = 'unspecified',
	attachmentStyle = 'secure',
	timeLabel = '',
	sceneFrame,
	affectDirectives = '',
	sampledRules = [],
	workingMemoryText = '',
	episodeSkeleton = '',
	identityContext = '',
	cognitionFrame = '',
	dayStamp = '',
	noteCovers = [],
	worldbookEntries = [],
	slangEntries = [],
	groupStyle = '',
	groupSamples = [],
	mentorSamples = [],
	deepStyleGuide = '',
	deepSamples = [],
	socialSamples = [],
	socialTrends = [],
	learnedExpressions = [],
	memories = [],
	silentMemoryConstraints = [],
	openLoops = [],
	recentGroupTranscript = [],
	exemplars = [],
	quoteText = '',
	interjectHint = '',
	frictionHint = '',
	antiHallucinationHint = '',
	antiLoopNudge = '',
	tension = 0,
	isGroup = false,
	speechPlan = null,
	memeContext = '',
	voiceHint = '',
	knowledgeBoundaryHint = '',
	presenceDirective = '',
	readabilityDirective = '',
	dialectHint = '',
	toneDirective = '',
	entrainmentHint = '',
	languageDirective = '',
	checkpointHint = '',
	ritualHint = '',
	privateThoughtHint = '',
	anniversaryHint = '',
	stressBufferHint = '',
	bodyStateHint = '',
	sleepBrief = '',
	integrityHint = '',
	groupAnchor = '',
	radarHint = '',
	insightHint = '',
	reopenedInsightHint = '',
	evidenceBackreadHint = '',
	peripheralCueHint = '',
	lifeHint = '',
	reminderBoundaryHint = '',
	compactionAnchorHint = '',
	groupContextHint = '',
	probeHint = '',
	multimodalHint = '',
	cadenceHint = '',
	salienceHint = '',
	timingExcuseHint = '',
	reunionHint = '',
	naturalTuningHint = '',
	pursuitContextHint = ''
}) {
	// L1：当日稳定前段（仅含日级骨架、群风、语感样例、黑话、常驻世界书；绝不放 workingMemoryText / openLoops 等每轮易变内容）
	const stableBlocks = [];
	const pushStable = (key, text, priority = 'B', trimFn = null) => {
		if (!text) return;
		stableBlocks.push({ key, text, priority, trimFn });
	};

	if (dayStamp && episodeSkeleton) {
		pushStable('dayStamp', `[记忆骨架基准日] ${dayStamp}`, 'B', () => `[记忆骨架基准日] ${dayStamp}`);
	}
	if (episodeSkeleton) {
		pushStable(
			'episodeSkeleton',
			`[近期记忆骨架]\n${episodeSkeleton}`,
			'B',
			() => `[近期记忆骨架]\n${String(episodeSkeleton).slice(-360)}`
		);
	}
	if (identityContext) {
		pushStable(
			'identityContext',
			identityContext,
			'B',
			() => String(identityContext).slice(0, 140)
		);
	}
	if (dialectHint) {
		pushStable('dialectHint', dialectHint, 'B', () => String(dialectHint).slice(0, 64));
	}
	if (knowledgeBoundaryHint) {
		pushStable('knowledgeBoundaryHint', knowledgeBoundaryHint, 'B', () => String(knowledgeBoundaryHint).slice(0, 80));
	}
	if (presenceDirective) {
		pushStable('presenceDirective', presenceDirective, 'B', () => String(presenceDirective).slice(0, 64));
	}
	if (readabilityDirective) {
		pushStable('readabilityDirective', readabilityDirective, 'B', () => String(readabilityDirective).slice(0, 48));
	}
	if (groupStyle) {
		pushStable('groupStyle', `[当前群聊说话风格] ${groupStyle}`, 'B', () => `[当前群聊说话风格] ${String(groupStyle).slice(0, 60)}`);
	}
	if (Array.isArray(groupSamples) && groupSamples.length > 0) {
		const sampleTitle = isGroup
			? '[本群真人说话语感参考(只感受自然口吻与长短起伏，绝不照抄原句)]'
			: '[近期群聊学到的自然口语语感参考(跨频道共享口语质感，只感受松弛节奏与具体切入，绝不抄原句也不提群内隐私)]';
		pushStable(
			'groupSamples',
			`${sampleTitle}\n${groupSamples.map((s) => `- ${s}`).join('\n')}`,
			'B',
			(cap) => `${sampleTitle}\n${groupSamples.slice(0, cap).map((s) => `- ${String(s).slice(0, 64)}`).join('\n')}`
		);
	}
	if (Array.isArray(mentorSamples) && mentorSamples.length > 0) {
		const mentorTitle = '[高拟人语感陪练参考(只感受松弛短促与直奔具体细节的口吻，绝不照抄原句)]';
		pushStable(
			'mentorSamples',
			`${mentorTitle}\n${mentorSamples.map((s) => `- ${s}`).join('\n')}`,
			'B',
			() => `${mentorTitle}\n- ${String(mentorSamples[0]).slice(0, 64)}`
		);
	}
	if (deepStyleGuide) {
		pushStable('deepStyleGuide', `[深度复盘语感总纲(跨频道共享，不带群内隐私)] ${deepStyleGuide}`, 'B', () => `[深度复盘语感总纲(跨频道共享，不带群内隐私)] ${String(deepStyleGuide).slice(0, 80)}`);
	}
	if (Array.isArray(deepSamples) && deepSamples.length > 0) {
		const deepTitle = '[深度复盘精选多长度语感参考(感受短中长混搭与自然反差，绝不照抄)]';
		pushStable(
			'deepSamples',
			`${deepTitle}\n${deepSamples.map((s) => `- ${s}`).join('\n')}`,
			'B',
			() => `${deepTitle}\n- ${String(deepSamples[0]).slice(0, 64)}`
		);
	}
	if (Array.isArray(socialSamples) && socialSamples.length > 0) {
		const socialTitle = '[B站/抖音活人弹幕与神评语感参考(只借停顿、省略和转折，不抄原话，不把别人的经历说成自己的)]';
		pushStable(
			'socialSamples',
			`${socialTitle}\n${socialSamples.map((s) => `- ${s}`).join('\n')}`,
			'B',
			() => `${socialTitle}\n- ${String(socialSamples[0]).slice(0, 64)}`
		);
	}
	if (slangEntries.length > 0) {
		const orderedSlang = [...slangEntries].sort((a, b) => String(a?.term || '').localeCompare(String(b?.term || ''), 'zh-Hans-CN'));
		pushStable(
			'slangEntries',
			`[当前语境常用黑话与表达]\n${orderedSlang.map((s) => `- ${s.term}: ${s.meaning}${s.situation ? `（用在：${s.situation}）` : ''}`).join('\n')}`,
			'B',
			(cap) => `[当前语境常用黑话与表达]\n${orderedSlang.slice(0, cap).map((s) => `- ${s.term}: ${String(s.meaning || '').slice(0, 40)}`).join('\n')}`
		);
	}
	if (exemplars.length > 0) {
		pushStable(
			'exemplars',
			`[参考口吻样例(只学松弛质感，不抄词句)]\n${exemplars.map((e) => `问:${e.user_cue} => 答:${e.reply_text}`).join('\n')}`,
			'B',
			() => `[参考口吻样例(只学松弛质感，不抄词句)]\n问:${String(exemplars[0].user_cue || '').slice(0, 32)} => 答:${String(exemplars[0].reply_text || '').slice(0, 48)}`
		);
	}
	if (worldbookEntries.length > 0) {
		const orderedWb = [...worldbookEntries].sort((a, b) => (b?.constant ? 1 : 0) - (a?.constant ? 1 : 0) || String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-Hans-CN'));
		pushStable(
			'worldbookEntries',
			`[世界书设定]\n${orderedWb.map((w) => `- [${w.name}] ${w.content}`).join('\n')}`,
			'B',
			(cap) => `[世界书设定]\n${orderedWb.slice(0, cap).map((w) => `- [${w.name}] ${String(w.content || '').slice(0, 72)}`).join('\n')}`
		);
	}

	// L2：单轮动态尾部（工作记忆、未完结挂念、群对话流、检索召回与情绪场景置于尾部，保住 L1 前缀缓存）
	const tailParts = [];
	// 按构造位置标注可选项，不能靠文本前缀猜（引语、纠错本身也可能带有区块名）。
	const optional = [];
	const addReference = (text, priority = 0) => {
		optional.push({ index: tailParts.length, priority });
		tailParts.push(text);
	};

	if (sleepBrief && !isGroup) addReference(`[休息时整理的印象，以当下为准] ${sleepBrief}`, 3);
	if (workingMemoryText) {
		tailParts.push(`[常驻工作记忆]\n${workingMemoryText}`);
	}
	if (openLoops.length > 0) {
		tailParts.push(`[未完结挂念]\n${openLoops.map((l) => `- ${l.topic}${l.detail ? ` (${l.detail})` : ''}`).join('\n')}`);
	}

	if (isGroup && Array.isArray(recentGroupTranscript) && recentGroupTranscript.length > 0) {
		tailParts.push(`[近期群聊对话流]\n${recentGroupTranscript.map((l) => `- ${l.speaker}: ${l.text}`).join('\n')}`);
	}
	if (isGroup && groupContextHint) {
		tailParts.push(`[群聊在场与节奏] ${groupContextHint}`);
	}

	if (checkpointHint) {
		tailParts.push(String(checkpointHint));
	}
	if (compactionAnchorHint) {
		tailParts.push(String(compactionAnchorHint));
	}

	if (cognitionFrame) {
		tailParts.push(String(cognitionFrame));
	}

	if (memories.length > 0) {
		const memLines = memories.map((m) => {
			const tag = m.kind === 'correction' ? '【已纠正】' : m.kind === 'promise' ? '【约定】' : m.kind === 'boundary' ? '【边界】' : '';
			const clarityTag = (!tag && (m.clarity === 'fuzzy' || m.clarity === 'trace')) ? '[模糊印象]' : '';
			const epistemicTag = (!tag && m.epistemicTier && m.epistemicTier !== 'E1_verbatim_user' && m.epistemicTier !== 'E2_confirmed_evolution')
				? `[${m.epistemicTier === 'E4_assistant_inference' ? '我的推测' : m.epistemicTier === 'E5_group_hearsay' ? '群里听来的' : m.epistemicTier === 'E6_manual_profile' ? '档案录入' : '记忆模糊/非原话'}]`
				: '';
			const spanNote = (m.matchedSpan && [...String(m.content || '')].length > 55 && m.matchedSpan !== m.content)
				? `（关键句：${m.matchedSpan}）`
				: '';
			const impressionNote = m.persona_note ? `（我当时的印象：${m.persona_note}）` : '';
			return `- ${tag}${clarityTag}${epistemicTag}${m.content}${spanNote}${impressionNote}`;
		});
		tailParts.push(`[相关记忆]\n${memLines.join('\n')}`);
	}
	if (Array.isArray(silentMemoryConstraints) && silentMemoryConstraints.length > 0) {
		const sLines = silentMemoryConstraints.map((m) => `- ${String(m?.content || '').slice(0, 120)}`);
		tailParts.push(`[静默背景约束(记住用于理解与避雷，但绝不主动提起)]\n${sLines.join('\n')}`);
	}
	if (noteCovers.length > 0) {
		tailParts.push(`[可按需翻阅笔记封面]\n${noteCovers.map((n) => `- [${n.id.slice(0, 8)}] 《${n.title}》: ${n.summary}`).join('\n')}`);
	}
	if (learnedExpressions.length > 0) {
		addReference(`[学来的自然表达参考(合景才用)]\n${learnedExpressions.map((e) => `- 当${e.situation}时，可以${e.style}`).join('\n')}`);
	}
	if (quoteText) {
		tailParts.push(`[对方引用的原话] ${quoteText}`);
	} else if (interjectHint && isGroup) {
		tailParts.push(`[偶发插话切入参考] ${interjectHint}。这只是后台建议，不是群友原话。只接眼前这句，不合适就不用。`);
	}
	if (Array.isArray(socialTrends) && socialTrends.length > 0) {
		tailParts.push(`[刚刷到的相关热梗见闻(只有标题和文字线索，没看画面、没听声音。接对方的细节就好，不演亲历，不编结局)]\n${socialTrends.map((t) => `- [${t.platform === 'douyin' ? '抖音' : 'B站'}] ${t.title}${t.tidbit ? `：${t.tidbit}` : ''}`).join('\n')}`);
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
	const focused = isFocusedReply(sceneFrame);
	const isNeutralGroupCalm = isGroup &&
		sceneFrame?.scene === 'casual_chat' &&
		Number(tension) < 0.35 &&
		(
			affectDirectives === '语气平稳松弛，句子中短，不用刻意找话题' ||
			affectDirectives === '语气平稳松弛，长短随兴，有话可说就展开聊两句，不用刻意找话题'
		);
	if (affectDirectives && !isNeutralGroupCalm && (!focused || sceneFrame?.shape === 'warm_anchor')) {
		addReference(`[说话手感与节奏] ${affectDirectives}`, 2);
	}
	if (toneDirective) {
		tailParts.push(`[当下语气手感] ${toneDirective}`);
	}
	if (entrainmentHint) {
		addReference(String(entrainmentHint), 1);
	}
	if (languageDirective) {
		tailParts.push(`[语言与简繁习惯] ${languageDirective}`);
	}
	if (ritualHint) {
		addReference(String(ritualHint), 1);
	}
	if (privateThoughtHint) {
		addReference(String(privateThoughtHint));
	}
	if (stressBufferHint) {
		tailParts.push(String(stressBufferHint));
	}
	if (insightHint) {
		addReference(`[长期相处洞察] ${String(insightHint).slice(0, 120)}`, 2);
	}
	if (evidenceBackreadHint) {
		addReference(String(evidenceBackreadHint).slice(0, 160), 3);
	}
	if (reopenedInsightHint && !focused) {
		addReference(String(reopenedInsightHint).slice(0, 90), 2);
	}
	if (peripheralCueHint && !focused) {
		addReference(String(peripheralCueHint).slice(0, 72), 1);
	}
	if (lifeHint) {
		tailParts.push(String(lifeHint));
	}
	if (pursuitContextHint) {
		addReference(String(pursuitContextHint).slice(0, 140), 1);
	}
	if (reunionHint) {
		tailParts.push(String(reunionHint).slice(0, 260));
	}
	if (naturalTuningHint) {
		tailParts.push(String(naturalTuningHint).slice(0, 200));
	}
	if (anniversaryHint) {
		addReference(String(anniversaryHint), 1);
	}
	if (bodyStateHint) {
		tailParts.push(String(bodyStateHint));
	}
	if (frictionHint && !focused) {
		addReference(`[自然分寸感] ${frictionHint}`);
	}
	if (Number(tension) >= 0.35) {
		tailParts.push('[当前分寸] 刚才有点被冲撞到，语气略微收着一点，不必硬凑热乎。');
	}
	if (antiHallucinationHint) {
		tailParts.push(`[防幻觉与防硬接] ${antiHallucinationHint}`);
	}
	if (reminderBoundaryHint) {
		tailParts.push(String(reminderBoundaryHint));
	}
	if (antiLoopNudge) {
		tailParts.push(`[一次性防复读微调] ${antiLoopNudge}`);
	}
	if (probeHint) {
		tailParts.push(`[社交防探针] ${probeHint}`);
	}
	if (multimodalHint) {
		tailParts.push(`[多模态语用] ${multimodalHint}`);
	}
	if (timingExcuseHint) {
		tailParts.push(`[刚才晚回背景] ${timingExcuseHint}（仅作自然承接参考，别生硬道歉）`);
	}
	if (cadenceHint) {
		addReference(`[篇幅节奏调节] ${cadenceHint}`, 2);
	}
	if (salienceHint) {
		addReference(`[人类注意力焦点] ${salienceHint}`, 1);
	}
	if (radarHint && !focused) addReference(`[近期表达变化] ${radarHint}`, 2);
	if (speechPlan) {
		const stratPart = speechPlan.strategy ? `策略=${speechPlan.strategy} | ` : '';
		tailParts.push(`[本轮内部表达意图] ${stratPart}立场=${speechPlan.stance || ''} | 核心回应=${speechPlan.intent || ''} | 避开=${speechPlan.avoid || ''}`);
	}
	if (focused) {
		tailParts.push(`[本轮回应优先] ${sceneFrame.shapeInstruction || '按对方的实际需要回应。'} 不套用闲聊范例。`);
	} else {
		const angle = sceneFrame?.shapeInstruction || REPLY_SHAPES[sceneFrame?.shape] || '';
		if (slangEntries.length || socialTrends.length) {
			tailParts.push('先接对方觉得有意思的那个细节。熟梗可以只接下半句，换个说法也行；没问含义就别解释，不贴切就不用。');
		}
		tailParts.push(`${isGroup ? '接当前群友的话' : '像熟人聊天'}，先接对方抛出的具体细节，长短随兴错落；别凑反问钩子或客服收尾。${angle ? `合适才用：${angle}` : ''}`);
	}
	const relSummary = renderRelationSummary({ relationStage, relationRole, attachmentStyle });
	const cleanAliases = String(speakerAliases ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
	const cleanBio = String(speakerBio ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
	const cleanCustomNote = String(customRelationNote ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
	let groupRelationBlock = '';
	if (isGroup) {
		const hasCarryover = Boolean(
			isMasterSpeaker ||
			isWarmStage(relationStage) ||
			isNegativeStage(relationStage) ||
			(relationRole && relationRole !== 'unspecified') ||
			cleanAliases ||
			cleanBio ||
			cleanCustomNote ||
			Number(tension) >= 0.30
		);
		if (hasCarryover) {
			const relDirective = buildRelationBehavioralDirective({
				relationStage,
				relationRole,
				attachmentStyle,
				customRelationNote: cleanCustomNote,
				tension
			});
			groupRelationBlock = `[群内私交识别] 当前说话人=${speakerName}${cleanAliases ? `（私下称呼/别称：${cleanAliases}）` : ''} | 私下关系=${relSummary}${relDirective ? ` | 相处姿态=${relDirective}` : ''}${cleanBio ? ` | 人物印象=${cleanBio}` : ''}。把私下这份熟络、护短或分寸自然带进群聊，但绝不把私聊具体隐私细节往群里抖露。`;
			tailParts.push(groupRelationBlock);
		}
	} else if (cleanAliases || cleanBio || cleanCustomNote) {
		const profileBits = [];
		if (cleanAliases) profileBits.push(`称呼/别称=${cleanAliases}`);
		if (cleanBio) profileBits.push(`人物印象=${cleanBio}`);
		if (cleanCustomNote) profileBits.push(`相处备注=${cleanCustomNote}`);
		tailParts.push(`[对方称呼与印象] ${profileBits.join(' | ')}`);
	}
	if (integrityHint) tailParts.push(`[关系分寸] ${integrityHint}`);
	if (isGroup && groupAnchor) tailParts.push(`[群内分寸] ${groupAnchor}`);
	tailParts.push(`[当前情境] 渠道=${channelLabel} | 对象=${speakerName} | 关系=${relSummary}${timeLabel ? ` | 时段=${timeLabel}` : ''} | 场景=${sceneFrame?.scene || 'casual_chat'}`);

	const buildParts = () => {
		const l1Text = stableBlocks.map((b) => b.text).filter(Boolean).join('\n\n');
		const l2Text = tailParts.filter(Boolean).join('\n\n');
		const fullText = [l1Text, l2Text].filter(Boolean).join('\n\n');
		return { fullText, l1Text, l2Text };
	};
	if (!isGroup) {
		// 软预算：当事人的原话、记忆与边界、当日事实、工具和计划优先，不截半句话。
		const privateBudget = 2400;
		let length = tailParts.join('\n\n').length;
		if (length > privateBudget) {
			for (const { index } of optional.sort((a,b) => a.priority - b.priority)) {
				length -= tailParts[index].length + 2;
				tailParts[index] = '';
				if (length <= privateBudget) break;
			}
		}
		return buildParts();
	}

	// The per-message anchor and carried private relation cue must not change which stable blocks survive compression.
	const GROUP_BUDGET = 2800 + (groupAnchor ? `[群内分寸] ${groupAnchor}\n\n`.length : 0) + (groupRelationBlock ? `${groupRelationBlock}\n\n`.length : 0);
	let parts = buildParts();
	if (parts.fullText.length <= GROUP_BUDGET) return parts;

	// 第一级预算压缩：对 Tier B 前缀参考块收缩至每块 2 条，保留全部区块标题与核心风格信号
	for (const b of stableBlocks) {
		if (parts.fullText.length <= GROUP_BUDGET) break;
		if (b.priority === 'B' && typeof b.trimFn === 'function') {
			b.text = b.trimFn(2);
			parts = buildParts();
		}
	}
	// 第二级预算压缩：仍超预算时压缩至每块 1 条
	for (const b of stableBlocks) {
		if (parts.fullText.length <= GROUP_BUDGET) break;
		if (b.priority === 'B' && typeof b.trimFn === 'function') {
			b.text = b.trimFn(1);
			parts = buildParts();
		}
	}
	// 第三级：若仍极长，仅裁短非关键尾部区块（noteCovers / socialTrends / learnedExpressions），绝不截断近期群聊对话流、记忆与当前情境
	if (parts.fullText.length > GROUP_BUDGET) {
		for (let i = 0; i < tailParts.length && parts.fullText.length > GROUP_BUDGET; i++) {
			const p = tailParts[i];
			if (p.startsWith('[可按需翻阅笔记封面]') || p.startsWith('[刚刷到的相关热梗见闻') || p.startsWith('[学来的自然表达参考')) {
				const lines = p.split('\n');
				if (lines.length > 2) {
					tailParts[i] = lines.slice(0, 2).join('\n');
					parts = buildParts();
				}
			}
		}
	}
	return parts;
}

/** 组装唯一的每轮动态 runtime-context 文本块（随 turnKey 冻结）。 */
export function compileDynamicContext(opts) {
	return compileDynamicContextParts(opts).fullText;
}
