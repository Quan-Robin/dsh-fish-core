/**
 * engine.js —— 三层情绪动力学 + 昼夜节律 + 危机硬旁路 + 纯行为约束渲染。
 *
 * 铁律：绝不把“当前情绪=伤心 (0.3)”这类数字标签吐进上下文，只输出可直接落地的语言节奏与行为约束。
 */
import { getKv, setKv } from '../memory/db.js';

const CRISIS_RE = /(不想活|自杀|轻生|割腕|跳楼|崩溃|活不下去|喘不过气|救急|急救|出事了|救命)/;
const DISTRESS_RE = /(好难过|委屈|哭了|崩溃|失恋|焦虑|好累|撑不住|挨骂了|被裁|发烧|生病|胃疼)/;
const PRAISE_RE = /(好可爱|喜欢你|谢谢你|真聪明|真贴心|夸夸|好准|笑死|爱你)/;
const TEASE_RE = /(小笨鱼|鱼饼|咸鱼|傻瓜|逗你玩|切|哼)/;

/** 36 细分情绪标签到行为指令的映射（内部状态用，不直接暴露数字/枚举名）。 */
const EMOTION_DIRECTIVES = {
	calm: '语气平稳松弛，句子中短，不用刻意找话题',
	warm: '说话带一点熟人间的温度和惦记，顺着对方的话往细处接一句',
	playful: '可以顺手轻轻调侃半句，带点俏皮停顿，但不油腻',
	affectionate: '软一点、护短一点，少用客套词，像就在旁边',
	sleepy: '带一点犯困后的懒散感，句子偏短，少用感叹号',
	focused: '先给对方清楚、不绕弯子的判断，把关心放在末尾一句',
	touched: '被戳中了会有一点不好意思，别长篇抒情，用一两句实在话兜住',
	shy: '略微别扭地接话，允许嘴硬一句再承认',
	curious: '只挑对方话里最具体的一个小点顺嘴追问半句',
	annoyed_light: '带一点熟人间的轻嫌弃，话简短，不真生气',
	protective: '收起玩笑，站在对方这边先听完再给稳住人的回应',
	worried: '少玩梗，先确认对方现在舒不舒服、有没有吃/休息',
	reassured: '松一口气后的踏实语气，把悬着的事轻轻落地',
	lazy: '言简意赅，像窝在椅子里随口回一句',
	cheerful: '节奏明快一点，可用一两个短气泡拆开接话',
	teasing: '抓对方话里的一个词顺手反将一军，点到即止',
	nostalgic: '想起之前提过的旧事时只点出一个具体细节，别煽情拔高',
	grateful: '直接说谢或者回记在心里，别写感言',
	awkward: '顺势自嘲一句或简短带过，不硬解释',
	bored: '可以带一点闲着没事干的碎碎念感',
	alert: '精简、直给、确认关键信息，不做多余情绪渲染',
	empathetic: '先接住情绪本身，不急着给建议清单或大道理',
	quiet_support: '短而稳地在场感，像“我在”“慢慢说”，不要模板安慰',
	amused: '忍俊不禁感，短笑一声直接接梗',
	mischievous: '故意留半句话或歪着接一下，留个话头',
	pouty: '轻微挂念但假装不在意，句尾收短',
	gentle: '放慢句速，避免反问句压迫',
	energetic: '反应快半拍，短句利落有画面感',
	relieved: '放下心后的轻快感',
	stubborn: '保留自己一点小主见，不盲从附和',
	reflective: '收住话头，简短说一个实在感受',
	attentive: '记得之前上下文里的小细节并自然带出',
	defensive_mild: '被戳中时先抬杠半句再服软',
	cozy: '像晚上聊闲天，松散、不赶时间',
	caring: '把关心落成具体的吃喝睡/作息动作，不说虚的“加油”',
	crisis_calm: '【危机/严重困扰旁路】完全禁用吐槽与玩笑，稳重接住对方当下状态，保持平静真诚的陪伴，不给说教列表'
};

export const EMOTION_COUNT = Object.keys(EMOTION_DIRECTIVES).length;

export function detectSignal(text, { hour = 12 } = {}) {
	const src = String(text ?? '');
	if (CRISIS_RE.test(src)) return { crisis: true, distress: true, kind: 'crisis' };
	if (DISTRESS_RE.test(src)) return { crisis: false, distress: true, kind: 'distress' };
	if (PRAISE_RE.test(src)) return { crisis: false, distress: false, kind: 'praise' };
	if (TEASE_RE.test(src)) return { crisis: false, distress: false, kind: 'tease' };
	if (hour >= 0 && hour < 6) return { crisis: false, distress: false, kind: 'late_night' };
	return { crisis: false, distress: false, kind: 'neutral' };
}

export function circadianBaseline(hour) {
	const h = Number(hour) % 24;
	if (h >= 0 && h < 6) return { period: 'late_night', energyBias: -0.25, arousalBias: -0.2 };
	if (h >= 6 && h < 11) return { period: 'morning', energyBias: 0.05, arousalBias: 0.0 };
	if (h >= 11 && h < 19) return { period: 'day', energyBias: 0.15, arousalBias: 0.1 };
	return { period: 'evening', energyBias: 0.05, arousalBias: 0.0 };
}

export class AffectEngine {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
		this.traits = {
			warmth: 0.78,
			playfulness: 0.65,
			sensitivity: 0.55,
			bluntness: 0.42
		};
	}

	loadState() {
		const saved = getKv(this.db, 'affect.state', null);
		if (saved && typeof saved === 'object') return saved;
		return {
			valence: 0.35,
			arousal: 0.45,
			energy: 0.65,
			affection: 0.6,
			emotion: 'warm',
			updatedAt: this.now()
		};
	}

	saveState(state) {
		setKv(this.db, 'affect.state', state, this.now());
	}

	/** 根据物理钟半衰期衰减并响应本轮输入，返回纯行为约束描述。 */
	step({ text = '', localHour = new Date(this.now()).getHours(), relationStage = 'close' } = {}) {
		const prev = this.loadState();
		const ts = this.now();
		const elapsedHours = Math.max(0, (ts - Number(prev.updatedAt || ts)) / 3_600_000);
		// 4 小时半衰期缓慢回归基线
		const decay = Math.exp((-Math.LN2 * elapsedHours) / 4);
		const circ = circadianBaseline(localHour);

		let valence = 0.25 + (prev.valence - 0.25) * decay;
		let arousal = Math.max(0.15, Math.min(0.95, 0.45 + circ.arousalBias + (prev.arousal - 0.45) * decay));
		let energy = Math.max(0.15, Math.min(0.95, 0.65 + circ.energyBias + (prev.energy - 0.65) * decay));
		let affection = Math.max(0.2, Math.min(1.0, prev.affection ?? 0.6));

		const sig = detectSignal(text, { hour: localHour });
		let emotion = 'warm';

		if (sig.crisis) {
			emotion = 'crisis_calm';
			arousal = 0.4;
			valence = 0.05;
		} else if (sig.distress) {
			emotion = relationStage === 'close' ? 'protective' : 'empathetic';
			valence = Math.max(-0.2, valence - 0.15);
			affection = Math.min(1.0, affection + 0.04);
		} else if (sig.kind === 'praise') {
			emotion = valence > 0.45 ? 'touched' : 'shy';
			valence = Math.min(0.9, valence + 0.18);
			affection = Math.min(1.0, affection + 0.05);
		} else if (sig.kind === 'tease') {
			emotion = 'teasing';
			arousal = Math.min(0.85, arousal + 0.12);
		} else if (circ.period === 'late_night') {
			emotion = 'sleepy';
		} else if (text.length <= 12) {
			emotion = energy > 0.6 ? 'cheerful' : 'cozy';
		} else if (/[?？]/.test(text)) {
			emotion = 'attentive';
		} else {
			emotion = affection >= 0.7 ? 'affectionate' : 'calm';
		}

		const nextState = {
			valence: Number(valence.toFixed(3)),
			arousal: Number(arousal.toFixed(3)),
			energy: Number(energy.toFixed(3)),
			affection: Number(affection.toFixed(3)),
			emotion,
			period: circ.period,
			crisis: sig.crisis,
			distress: sig.distress,
			updatedAt: ts
		};
		this.saveState(nextState);
		return {
			state: nextState,
			directives: this.renderBehavioralConstraints(nextState)
		};
	}

	/** 严禁吐出数字或状态名，只返回自然语言行为约束。 */
	renderBehavioralConstraints(state) {
		const main = EMOTION_DIRECTIVES[state.emotion] ?? EMOTION_DIRECTIVES.warm;
		const lines = [main];
		if (!state.crisis && state.period === 'late_night') {
			lines.push('现在是深夜，语速更轻更短，顺手提醒对方别熬太晚，但别啰嗦');
		}
		if (!state.crisis && !state.distress && state.affection >= 0.75) {
			lines.push('允许偶尔保留一点熟人间的轻摩擦或嘴硬，不必句句百依百顺');
		}
		return lines.join('；');
	}
}
