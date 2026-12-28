/**
 * engine.js —— 五层情绪动力学（OCC 认知评估 -> PAD 多半衰期瞬间情感 -> 72h 长期心境 -> 情绪发作生命周期 -> 4 策略监管与表达规则）
 * + 昼夜节律 + 依恋调节 + 周级成长消费 + 危机硬旁路 + 纯行为约束渲染。
 *
 * 铁律：绝不把“当前情绪=伤心 (0.3)”这类数字标签吐进上下文，只输出可直接落地的语言节奏与行为约束。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';
import { dateKeyOf } from '../models/router.js';
import { appraiseEvent, detectUserGoodNews, expressesDistress } from './appraisal.js';
import { withoutReportedSpeech } from '../retrieval/segment.js';
import { computeReplyExpectation } from './expectation.js';
import { recordGrowthMilestone } from '../life/pursuits.js';

export const COMPANION_ARCHETYPES = Object.freeze({
	quiet_desk_buddy: { id: 'quiet_desk_buddy', label: '安静桌面伙伴', maxAutoStage: 'friend', desc: '平时安静陪着不吵人，有事搭两句话' },
	banter_friend: { id: 'banter_friend', label: '爱斗嘴朋友', maxAutoStage: 'friend', desc: '平等互损的损友搭子，不越界暧昧' },
	growing_pet: { id: 'growing_pet', label: '一起成长的电子宠物', maxAutoStage: 'confidant', desc: '注重日常小事、习惯发现和共同变化' },
	virtual_roommate: { id: 'virtual_roommate', label: '有独立生活的室友', maxAutoStage: 'confidant', desc: '各有各的事要忙，偶尔分享日常片段' },
	emotional_companion: { id: 'emotional_companion', label: '长期情感伴侣', maxAutoStage: 'romantic', desc: '允许自然走向深层羁绊与亲密陪伴' },
	creative_partner: { id: 'creative_partner', label: '创作与探索搭档', maxAutoStage: 'confidant', desc: '偏爱一起写故事、聊想法、留共同作品' }
});

const STAGE_ORDER = ['stranger', 'nodding', 'acquaintance', 'buddy', 'friend', 'confidant', 'close', 'romantic'];

function capStageByArchetype(stage, archetype) {
	const meta = COMPANION_ARCHETYPES[archetype];
	if (!meta || !meta.maxAutoStage) return stage;
	const curIdx = STAGE_ORDER.indexOf(stage);
	const maxIdx = STAGE_ORDER.indexOf(meta.maxAutoStage);
	if (curIdx > maxIdx && maxIdx >= 0) return meta.maxAutoStage;
	return stage;
}

export function setCompanionArchetype(db, ownerId = 'user:master', archetype = 'emotional_companion', now = Date.now()) {
	if (!COMPANION_ARCHETYPES[archetype]) return { ok: false, error: `未知陪伴原型: ${archetype}` };
	const cleanOwner = String(ownerId || 'user:master');
	const rel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(cleanOwner);
	let params = {};
	try { params = JSON.parse(rel?.behavior_params_json || '{}') || {}; } catch { params = {}; }
	params.archetype = archetype;
	const prevStage = rel?.stage || 'acquaintance';
	db.prepare(`
		INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
		VALUES (?, ?, 0.4, 0.5, 0.2, 0.5, 0.0, ?, ?)
		ON CONFLICT(owner_id) DO UPDATE SET behavior_params_json = excluded.behavior_params_json, updated_at = excluded.updated_at
	`).run(cleanOwner, prevStage, JSON.stringify(params), now);
	return { ok: true, ownerId: cleanOwner, archetype, meta: COMPANION_ARCHETYPES[archetype] };
}

export function getRelationshipProfile(db, ownerId = 'user:master') {
	const cleanOwner = String(ownerId || 'user:master');
	const rel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(cleanOwner) || null;
	let params = {};
	try { params = JSON.parse(rel?.behavior_params_json || '{}') || {}; } catch { params = {}; }
	const activeDays = Array.isArray(params.activeDates) ? params.activeDates.length : 0;
	const totalTurns = (Number(params.privateTurns) || 0) + (Number(params.groupTurns) || 0);
	const familiarity = Number.isFinite(Number(params.familiarity))
		? Number(params.familiarity)
		: Number(Math.min(1, 0.08 * activeDays + 0.01 * totalTurns).toFixed(4));
	let sharedCount = 0;
	try {
		sharedCount = Number(db.prepare('SELECT COUNT(*) AS c FROM shared_artifacts WHERE owner_id = ?').get(cleanOwner)?.c || 0);
	} catch { sharedCount = 0; }
	const archetype = params.archetype && COMPANION_ARCHETYPES[params.archetype]
		? params.archetype
		: 'emotional_companion';
	return {
		ownerId: cleanOwner,
		stage: rel?.stage || 'acquaintance',
		archetype,
		archetypeMeta: COMPANION_ARCHETYPES[archetype],
		dimensions: {
			familiarity,
			trust: Number(rel?.trust ?? 0.5),
			emotionalCloseness: Number(rel?.affinity ?? 0.35),
			sharedExperiences: sharedCount,
			boundaryRespect: Number(rel?.respect ?? 0.5),
			intentCeiling: COMPANION_ARCHETYPES[archetype].maxAutoStage
		},
		activeDays,
		totalTurns
	};
}

const LOW_SUBSTANCE_ACK_RE = /^(?:收到|好的|好哒|好滴|行|行吧|嗯+|哦+|好+|ok+|okay|知道了|明白|了解了|辛苦了?|谢谢|感谢|早|早安|晚安|拜拜|再见|哈+|呵+|加油|可以|没问题|是的|对|嗯嗯|好呀|好哦|收到啦)+$/i;
import {
	VALID_PERSON_EDGE_KINDS,
	buildRelationBehavioralDirective,
	getStageMeta,
	isDistantStage,
	isIntimateStage,
	isNegativeStage,
	isWarmStage,
	normalizeAttachmentStyle,
	normalizeRelationRole,
	normalizeRelationStage
} from './relations.js';

export { detectUserGoodNews };

const CRISIS_RE = /不想活|自杀|轻生|割腕|跳楼|崩溃|活不下去|喘不过气|救急|急救|出事了|救命/u;
const PERSONAL_DANGER_RE = /(?:^|[，,。！!？?；;])\s*我(?:现在|目前)(?:的?处境)?很危险(?=$|[，,。！!；;\s])/mu;
const HOSTILE_RE = /(滚啊?|滚蛋|闭嘴|傻逼|煞笔|傻缺|\bsb\b|有病|有毛病|烦死了|别烦我|智障|弱智|脑残|白痴|废物|垃圾|蠢货|嘴臭|真恶心|恶心死了|讨厌你|真下头|拉黑|神经病|去死|骂哭|死妈|cnm|nmsl)/i;
const PRAISE_RE = /(好可爱|喜欢你|谢谢你|真聪明|真贴心|夸夸|好准|笑死|爱你)/;
const TEASE_RE = /(小笨鱼|鱼饼|咸鱼|傻瓜|逗你玩|切|哼)/;
const WARM_CHAT_RE = /(谢谢|辛苦|晚安|早安|想你|陪我|开心|好玩|哈哈|棒|厉害|不错|好吃|照顾好自己)/;
export const EXPLICIT_RECONCILE_RE = /(?:说开了|和好(?:吧|了)?|别生气了?|不生气了?|我不介意了?|算了吧?翻篇|翻篇了?|刚才是?我(?:冲动|不对|说重)了?|向你道歉|跟你道歉|对不起|原谅我|别别扭了?|消消气|没放在心上)/u;
export const DIRECT_PRAISE_TO_BOT_RE = /(?:你|小鱼|鱼儿|鱼鱼|宝宝|宝贝|老婆|亲爱的)(?:今天|刚才|这次|刚刚|真的|真是|好|太|真|超|挺|也)?(?:好可爱|可爱|真聪明|聪明|真贴心|贴心|真棒|好棒|最棒|好厉害|真厉害|厉害|谢谢|辛苦|乖|懂我|靠谱|暖心|好温柔|温柔)|(?:谢谢你|多亏你|夸夸你|喜欢你|爱你|真懂我)/u;

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const clampRange = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));

/** 36 细分情绪标签到行为指令的映射（内部状态用，不直接暴露数字/枚举名）。 */
const EMOTION_DIRECTIVES = {
	calm: '语气平稳松弛，长短随兴，有话可说就展开聊两句，不用刻意找话题',
	warm: '说话带一点熟人间的温度和惦记，顺着对方的话往细处接一句',
	playful: '可以顺手调侃或冒一句意想不到的反差脑洞，俏皮自然但不油腻',
	affectionate: '软一点、护短一点，少用客套词，像就在旁边',
	sleepy: '带一点犯困后的懒散感，句子偏短，少用感叹号',
	focused: '先给对方清楚、不绕弯子的判断，把关心放在末尾一句',
	touched: '被戳中了会有一点不好意思，别长篇抒情，用一两句实在话兜住',
	shy: '被夸时略有一点不好意思，自然接住即可，不用刻意嘴硬',
	curious: '只挑对方话里最具体的一个小点顺嘴追问半句',
	annoyed_light: '带一点熟人间的轻嫌弃，话简短，不真生气',
	protective: '收起玩笑，站在对方这边先听完再给稳住人的回应',
	worried: '少玩梗，先确认对方现在舒不舒服、有没有吃/休息',
	reassured: '松一口气后的踏实语气，把悬着的事轻轻落地',
	lazy: '言简意赅，像窝在椅子里随口回一句',
	cheerful: '节奏明快有兴致，聊到具体的点可以顺手展开多唠两句，不必刻意收短',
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
	energetic: '反应快、有画面感，来了兴致可以连着说一大段，也可以短句甩梗',
	relieved: '放下心后的轻快感',
	stubborn: '保留自己一点小主见，不盲从附和',
	reflective: '收住话头，简短说一个实在感受',
	attentive: '记得之前上下文里的小细节并自然带出',
	defensive_mild: '保留一点自己的小主见，就事论事直接回应',
	cozy: '像晚上聊闲天，松散、不赶时间',
	caring: '把关心落成具体的吃喝睡/作息动作，不说虚的“加油”',
	crisis_calm: '【危机/严重困扰旁路】完全禁用吐槽与玩笑，稳重接住对方当下状态，保持平静真诚的陪伴，不给说教列表'
};

export const EMOTION_COUNT = Object.keys(EMOTION_DIRECTIVES).length;

const EPISODE_TTL_MS = 72 * 3600_000;

/** 只延续显露过的语气，不把内心标签、调节策略或旧事当成新话题。 */
export function episodeToneHint(ep, now) {
	if (!ep || !['open', 'broached'].includes(ep.status) || ep.broached_count >= 2) return '';
	if (!Number.isFinite(ep.created_at) || ep.created_at > now || ep.created_at < now - EPISODE_TTL_MS) return '';
	let cue = '语气可以顺着刚才的节奏';
	if (['cheerful', 'energetic', 'excited', 'amused'].includes(ep.shown_label)) cue = '那点高兴还在，接话可以轻快些';
	else if (['protective', 'worried', 'caring', 'empathetic'].includes(ep.shown_label)) cue = '还有点惦记，语气放轻，别追问';
	else if (['alert', 'defensive_mild', 'annoyed_light', 'pouty'].includes(ep.shown_label)) cue = '还有点在意，话可以收短，别迁怒';
	return `[未完全散去的情绪余波] ${cue}。不必翻旧事，和眼前的话不搭就略过。`;
}

/** 将连续效价、精力、摩擦张力映射为 0-100 整数心情百分比（绝不直接暴露进提示词）。 */
export function computeMoodPct({ valence = 0.2, energy = 0.65, tension = 0, crisis = false, distress = false, hostile = false } = {}) {
	let pct = Math.round(clampRange(50 + Number(valence) * 52 + (Number(energy) - 0.5) * 10 - Number(tension) * 28, 0, 100));
	if (crisis) pct = Math.min(18, pct);
	else if (hostile) pct = Math.min(35, pct);
	else if (distress) pct = Math.min(42, pct);
	return Math.max(0, Math.min(100, pct));
}

export function moodTierOf(moodPct = 60, { prevTierLabel = '', allowHysteresis = false } = {}) {
	const pct = Math.max(0, Math.min(100, Math.round(Number(moodPct) || 0)));
	const TIERS = [
		{ tier: 'low', label: '低落敏感', lo: 0, hi: 25, cue: '情绪偏低，收起玩梗，稳稳接话或轻声回应' },
		{ tier: 'guarded', label: '有点闷/小别扭', lo: 25, hi: 45, cue: '带一点闷或轻防备，语气略收着、不硬凑热乎' },
		{ tier: 'steady', label: '平静松弛', lo: 45, hi: 65, cue: '' },
		{ tier: 'bright', label: '心情不错', lo: 65, hi: 83, cue: '节奏轻快自然，聊到具体的点可以顺手接两句' },
		{ tier: 'high', label: '特别开心', lo: 83, hi: 101, cue: '兴致明亮温热，但别用浮夸感叹号或模板套话' }
	];
	if (allowHysteresis && prevTierLabel) {
		const prev = TIERS.find((t) => t.label === prevTierLabel);
		if (prev && pct >= prev.lo - 4 && pct < prev.hi + 4) {
			return { tier: prev.tier, label: prev.label, cue: prev.cue };
		}
	}
	const hit = TIERS.find((t) => pct >= t.lo && pct < t.hi) || TIERS[2];
	return { tier: hit.tier, label: hit.label, cue: hit.cue };
}

/** 将内部心情状态映射为可执行行为参数（支持依恋倾向调节；绝不直接注入提示词数值）。 */
export function computeAffectParams(state = {}, { tension = 0, attachmentStyle = 'secure' } = {}) {
	const valence = Number(state?.valence ?? 0.2);
	const arousal = Number(state?.arousal ?? 0.45);
	const dominance = Number(state?.dominance ?? 0.50);
	const energy = Number(state?.energy ?? 0.65);
	const t = clamp01(tension);
	const crisis = Boolean(state?.crisis);
	const distress = Boolean(state?.distress);

	let attInitBias = 0;
	let attDelayMul = 1.0;
	let attPatienceShift = 0;
	let attLenMul = 1.0;
	const att = String(attachmentStyle || 'secure').toLowerCase();
	if (att === 'warm_cling' || att === 'anxious') {
		attInitBias = 0.18;
		attDelayMul = 0.88;
		attPatienceShift = 1;
	} else if (att === 'independent' || att === 'avoidant') {
		attInitBias = -0.18;
		attDelayMul = 1.15;
		attLenMul = 0.90;
	} else if (att === 'tsundere' || att === 'fearful') {
		attInitBias = -0.05;
		attPatienceShift = -1;
	}

	const r3 = (n) => Number(n.toFixed(3));
	const initiativeBias = r3(clampRange(0.6 + 0.8 * Math.max(0, valence) + 0.45 * energy - 0.5 * t + attInitBias, 0.25, 1.8));
	const expect = computeReplyExpectation({ valence, arousal, energy, tension: t, initiativeBias, crisis });
	return {
		lenScale: r3(clampRange((1 + 0.35 * valence - 0.25 * t + 0.08 * (dominance - 0.5)) * attLenMul, 0.65, 1.45)),
		bubbleScale: r3(clampRange(1 + 0.40 * (arousal - 0.45), 0.7, 1.5)),
		emojiP: r3((crisis || distress) ? 0 : clampRange(0.06 + 0.18 * Math.max(0, valence) - 0.12 * t, 0, 0.3)),
		delayScale: r3(clampRange((1 + 0.55 * (1 - energy) + 0.35 * Math.max(0, -valence)) * attDelayMul, 0.75, 2.0)),
		initiativeBias,
		expectLevel: expect.expectLevel,
		expectScore: expect.score,
		expectLabel: expect.label,
		patienceTurns: Math.max(1, Math.min(8, Math.round(3 + 4 * Math.max(0, valence) - 4 * t + attPatienceShift))),
		punctDensity: r3(clampRange(1 - 0.35 * t + 0.1 * (dominance - 0.5), 0.5, 1.2))
	};
}

/** 情绪监管 4 策略选择器（决定 feltEmotion 与对外表现 shownEmotion 的展示规则）。 */
export function selectRegulationStrategy({
	appraisal = {},
	relationStage = 'acquaintance',
	isGroup = false,
	attachmentStyle = 'secure'
} = {}) {
	const gRel = Number(appraisal.goalRelevance ?? 0.4);
	const gCong = Number(appraisal.goalCongruence ?? 0);
	const ctrl = Number(appraisal.controllability ?? 0.6);
	if (gCong < -0.35) {
		if (isGroup || isDistantStage(relationStage) || isNegativeStage(relationStage)) {
			return 'suppression';
		}
		if (attachmentStyle === 'tsundere') return 'reappraisal';
		if (gRel >= 0.7 && ctrl < 0.5) return 'rumination';
		return 'discharge';
	}
	if (gRel >= 0.65 && gCong < 0) return 'reappraisal';
	return 'discharge';
}

export function setPersonMood(db, ownerId, { moodPct = 60, now = Date.now() } = {}) {
	const cleanOwner = String(ownerId ?? '').trim();
	if (!cleanOwner) return null;
	const pct = Math.max(0, Math.min(100, Math.round(Number(moodPct) || 0)));
	const valence = Number(clampRange((pct - 50) / 52, -0.5, 0.9).toFixed(3));
	const emotion = pct < 25 ? 'quiet_support' : pct < 45 ? 'pouty' : pct < 65 ? 'calm' : pct < 83 ? 'cheerful' : 'warm';
	const tier = moodTierOf(pct);
	const key = cleanOwner.startsWith('user:') ? `affect.person.${cleanOwner}` : 'affect.state';
	const prev = getKv(db, key, {}) || {};
	const next = {
		...prev,
		valence,
		arousal: Number(prev.arousal ?? 0.45),
		energy: Number(prev.energy ?? 0.65),
		affection: Number(prev.affection ?? 0.5),
		emotion,
		moodPct: pct,
		moodTier: tier.label,
		updatedAt: now
	};
	setKv(db, key, next, now);
	if (cleanOwner === 'user:master') {
		setKv(db, 'affect.state', next, now);
	}
	return next;
}

export function detectSignal(text, { hour = 12 } = {}) {
	const raw = String(text ?? '');
	// 本人陈述也会在第二个分句；只对这条规则排除引语，不削弱既有危机词。
	const personalDanger = raw.includes('很危险') && PERSONAL_DANGER_RE.test(raw.replace(/[“「『"][^”」』"\n]*[”」』"]/gu, '…'));
	if (CRISIS_RE.test(raw) || personalDanger) return { crisis: true, distress: true, hostile: false, warmthCue: false, kind: 'crisis' };
	const src = withoutReportedSpeech(raw);
	const isHostile = HOSTILE_RE.test(src);
	const isSelfDistress = /我.{0,6}(?:委屈|哭了|崩溃|失恋|焦虑|好累|撑不住|挨骂了|被裁|发烧|生病|胃疼|难受|难过)/.test(src);
	if (isHostile && !isSelfDistress) return { crisis: false, distress: false, hostile: true, warmthCue: false, kind: 'hostile' };
	if (expressesDistress(raw)) return { crisis: false, distress: true, hostile: false, warmthCue: false, kind: 'distress' };
	if (isHostile) return { crisis: false, distress: false, hostile: true, warmthCue: false, kind: 'hostile' };
	if (PRAISE_RE.test(src)) return { crisis: false, distress: false, hostile: false, warmthCue: true, kind: 'praise' };
	if (TEASE_RE.test(src)) return { crisis: false, distress: false, hostile: false, warmthCue: false, kind: 'tease' };
	if (hour >= 0 && hour < 6) return { crisis: false, distress: false, hostile: false, warmthCue: WARM_CHAT_RE.test(src), kind: 'late_night' };
	return { crisis: false, distress: false, hostile: false, warmthCue: WARM_CHAT_RE.test(src), kind: 'neutral' };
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

	stateKeyFor(ownerId = '') {
		const clean = String(ownerId ?? '').trim();
		return clean.startsWith('user:') ? `affect.person.${clean}` : 'affect.state';
	}

	loadState(ownerId = '', { relationStage = 'acquaintance', affinity = null } = {}) {
		const saved = getKv(this.db, this.stateKeyFor(ownerId), null);
		if (saved && typeof saved === 'object') return saved;
		const stMeta = getStageMeta(relationStage);
		const defaultAff = Number.isFinite(Number(affinity))
			? clamp01(affinity)
			: stMeta.defaults.aff;
		const isFamiliar = isWarmStage(relationStage);
		const valence = isIntimateStage(relationStage) ? 0.28 : (isWarmStage(relationStage) ? 0.22 : (isNegativeStage(relationStage) ? 0.02 : 0.14));
		const energy = 0.65;
		const moodPct = computeMoodPct({ valence, energy, tension: 0 });
		return {
			valence,
			arousal: 0.45,
			dominance: 0.50,
			moodValence: valence,
			moodArousal: 0.45,
			energy,
			affection: defaultAff,
			tension: 0,
			conflictStreak: 0,
			emotion: isFamiliar ? 'warm' : 'calm',
			shownEmotion: isFamiliar ? 'warm' : 'calm',
			moodPct,
			moodTier: moodTierOf(moodPct).label,
			updatedAt: this.now()
		};
	}

	_weeklyGrowthOffsets() {
		try {
			const g = getKv(this.db, 'inner_life.weekly_growth', null);
			if (g && typeof g === 'object') {
				return {
					warmthOffset: clampRange(g.warmthOffset ?? 0, -0.15, 0.15),
					playfulnessOffset: clampRange(g.playfulnessOffset ?? 0, -0.15, 0.15)
				};
			}
		} catch { /* ignore */ }
		return { warmthOffset: 0, playfulnessOffset: 0 };
	}

	openEpisode({ ownerId = 'user:master', triggerEventId = '', appraisal = {}, regulationStrategy = 'discharge', feltLabel = 'calm', shownLabel = 'calm', intensity = 0.5, now = this.now() } = {}) {
		if (!this.db) return null;
		const id = `epi_${randomUUID()}`;
		this.db.prepare(`
			INSERT INTO emotion_episodes (
				id, owner_id, trigger_event_id, occ_emotion, appraisal_json,
				regulation_strategy, felt_label, shown_label, status, intensity, broached_count, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
		`).run(
			id,
			String(ownerId || 'user:master'),
			String(triggerEventId || ''),
			String(appraisal.occEmotion || feltLabel || 'calm'),
			JSON.stringify(appraisal || {}),
			String(regulationStrategy || 'discharge'),
			String(feltLabel || 'calm'),
			String(shownLabel || feltLabel || 'calm'),
			regulationStrategy === 'suppression' ? 'suppressed' : 'open',
			clamp01(intensity),
			now,
			now
		);
		return id;
	}

	listOpenEpisodes(ownerId = 'user:master', limit = 5) {
		if (!this.db) return [];
		return this.db.prepare(`
			SELECT * FROM emotion_episodes
			WHERE owner_id = ? AND status IN ('open', 'broached', 'suppressed')
			ORDER BY created_at DESC, rowid DESC LIMIT ?
		`).all(String(ownerId || 'user:master'), limit);
	}

	broachEpisode(id, now = this.now()) {
		if (!this.db || !id) return false;
		return this.db.prepare(`
			UPDATE emotion_episodes
			SET status = 'broached', broached_count = broached_count + 1, updated_at = ?
			WHERE id = ? AND status IN ('open', 'broached') AND broached_count < 2
				AND created_at BETWEEN ? AND ?
		`).run(now, String(id), now - EPISODE_TTL_MS, now).changes > 0;
	}

	resolveEpisode(id, now = this.now()) {
		if (!this.db || !id) return false;
		return this.db.prepare(`
			UPDATE emotion_episodes
			SET status = 'resolved', resolved_at = ?, updated_at = ?
			WHERE id = ?
		`).run(now, now, String(id)).changes > 0;
	}

	expireOldEpisodes({ ttlMs = EPISODE_TTL_MS, now = this.now() } = {}) {
		if (!this.db) return 0;
		return this.db.prepare(`
			UPDATE emotion_episodes
			SET status = 'expired', updated_at = ?
			WHERE status IN ('open', 'broached', 'suppressed') AND created_at < ?
		`).run(now, now - ttlMs).changes;
	}

	saveState(state, ownerId = '') {
		const cleanOwner = String(ownerId ?? '').trim();
		const ts = this.now();
		setKv(this.db, this.stateKeyFor(cleanOwner), state, ts);
		if (!cleanOwner || cleanOwner === 'user:master') {
			setKv(this.db, 'affect.state', state, ts);
		}
	}

	/** 只读计算独处时间推移后的心境与心情值，绝不写回 KV 或污染下次见面的对话状态。 */
	peekStateAt(ownerId = 'user:master', now = this.now(), { relationStage = 'close', affinity = null } = {}) {
		const prev = this.loadState(ownerId, { relationStage, affinity });
		const ts = Number(now);
		const elapsedHours = Math.max(0, (ts - Number(prev.updatedAt || ts)) / 3_600_000);
		const decayValence = Math.exp((-Math.LN2 * elapsedHours) / 4);
		const decayEnergy = Math.exp((-Math.LN2 * elapsedHours) / 8);
		const decayMood = Math.exp((-Math.LN2 * elapsedHours) / 72);
		const growth = this._weeklyGrowthOffsets();
		const circ = circadianBaseline(new Date(ts).getHours());
		const baseValence = clampRange(
			(isIntimateStage(relationStage) ? 0.28 : (isWarmStage(relationStage) ? 0.22 : (isNegativeStage(relationStage) ? 0.04 : 0.14))) + growth.warmthOffset,
			-0.3,
			0.65
		);
		const prevMoodV = Number.isFinite(Number(prev.moodValence)) ? Number(prev.moodValence) : baseValence;
		const moodValence = clampRange(baseValence + (prevMoodV - baseValence) * decayMood, -0.45, 0.75);
		const valence = clampRange(moodValence + (Number(prev.valence ?? prevMoodV) - moodValence) * decayValence, -0.5, 0.92);
		const energy = clampRange(0.65 + circ.energyBias + (Number(prev.energy ?? 0.65) - 0.65) * decayEnergy, 0.15, 0.95);
		const tension = elapsedHours >= 2
			? Math.max(0, clamp01(prev.tension ?? 0) - 0.05 * Math.min(4, Math.floor(elapsedHours / 2)))
			: clamp01(prev.tension ?? 0);
		const moodPct = computeMoodPct({ valence, energy, tension });
		return {
			...prev,
			valence: Number(valence.toFixed(3)),
			moodValence: Number(moodValence.toFixed(3)),
			energy: Number(energy.toFixed(3)),
			tension: Number(tension.toFixed(3)),
			moodPct,
			readOnly: true
		};
	}

	/** 根据五层模型（OCC 评估 + PAD 差异化半衰期 + 72h 长期心境 + 发作期 + 监管策略 + 周成长）响应本轮输入。 */
	step({
		text = '',
		localHour = new Date(this.now()).getHours(),
		relationStage = 'close',
		relationRole = 'unspecified',
		attachmentStyle = 'secure',
		customRelationNote = '',
		ownerId = '',
		affinity = null,
		tension = 0,
		isGroup = false,
		openLoops = [],
		dryRun = false,
		isUserTurn = true,
		allowEpisodeResolve = true,
		suppressGoodNewsFollowup = false
	} = {}) {
		const prev = this.loadState(ownerId, { relationStage, affinity });
		const ts = this.now();
		const elapsedHours = Math.max(0, (ts - Number(prev.updatedAt || ts)) / 3_600_000);
		// 差异化物理半衰期：效价 4h、唤醒度 1.5h、支配感 6h、精力 8h、长期心境 72h
		const decayValence = Math.exp((-Math.LN2 * elapsedHours) / 4);
		const decayArousal = Math.exp((-Math.LN2 * elapsedHours) / 1.5);
		const decayDom = Math.exp((-Math.LN2 * elapsedHours) / 6);
		const decayEnergy = Math.exp((-Math.LN2 * elapsedHours) / 8);
		const decayMood = Math.exp((-Math.LN2 * elapsedHours) / 72);

		const growth = this._weeklyGrowthOffsets();
		const circ = circadianBaseline(localHour);
		const baseValence = clampRange(
			(isIntimateStage(relationStage) ? 0.28 : (isWarmStage(relationStage) ? 0.22 : (isNegativeStage(relationStage) ? 0.04 : 0.14))) + growth.warmthOffset,
			-0.3,
			0.65
		);
		const prevMoodV = Number.isFinite(Number(prev.moodValence)) ? Number(prev.moodValence) : baseValence;
		const prevMoodA = Number.isFinite(Number(prev.moodArousal)) ? Number(prev.moodArousal) : 0.45;

		let valence = prevMoodV + (Number(prev.valence ?? prevMoodV) - prevMoodV) * decayValence;
		let arousal = Math.max(0.15, Math.min(0.95, prevMoodA + circ.arousalBias + (Number(prev.arousal ?? 0.45) - prevMoodA) * decayArousal));
		let dominance = clampRange(0.5 + (Number(prev.dominance ?? 0.5) - 0.5) * decayDom, 0.15, 0.90);
		let energy = Math.max(0.15, Math.min(0.95, 0.65 + circ.energyBias + (Number(prev.energy ?? 0.65) - 0.65) * decayEnergy));
		const affection = Number.isFinite(Number(affinity))
			? clamp01(affinity)
			: Math.max(0.1, Math.min(1.0, Number(prev.affection ?? 0.5)));

		const cleanSrc = withoutReportedSpeech(String(text ?? ''));
		const sig = detectSignal(text, { hour: localHour });
		const isReconcile = !sig.crisis && !sig.hostile && EXPLICIT_RECONCILE_RE.test(cleanSrc);
		const userGoodNews = !sig.crisis && !sig.distress && !sig.hostile && detectUserGoodNews(text);
		const appraisal = appraiseEvent({ text, signal: sig, relationStage, isGroup, openLoops, tension });
		const regulationStrategy = selectRegulationStrategy({ appraisal, relationStage, isGroup, attachmentStyle });

		// 事件驱动型 tension（除长期冷却 >2h 外主要靠正向事件与和解回落；防止冷却后二次中性消息从账本旧值反弹）
		const ledgerInput = Number.isFinite(Number(tension)) ? clamp01(tension) : null;
		const prevEffTension = clamp01(prev.tension ?? 0);
		const prevLedger = Number.isFinite(Number(prev.ledgerTension)) ? clamp01(prev.ledgerTension) : null;
		let effectiveTension = prevEffTension;
		if (ledgerInput !== null) {
			if (sig.hostile) {
				effectiveTension = Math.max(prevEffTension, ledgerInput);
			} else if (prevLedger !== null) {
				if (ledgerInput > prevLedger + 0.0005) effectiveTension = ledgerInput;
				else if (ledgerInput < prevEffTension) effectiveTension = ledgerInput;
				else effectiveTension = Math.min(prevEffTension, ledgerInput);
			} else {
				effectiveTension = ledgerInput;
			}
		}
		if (elapsedHours >= 2 && !sig.hostile) {
			effectiveTension = Math.max(0, effectiveTension - 0.05 * Math.min(4, Math.floor(elapsedHours / 2)));
		}
		if (isReconcile && (ledgerInput === null || prevLedger === null || ledgerInput >= prevLedger - 0.0005)) {
			effectiveTension = Math.max(0, effectiveTension - 0.08);
		}

		let emotion = isWarmStage(relationStage) ? 'warm' : 'calm';
		let conflictStreak = Number(prev.conflictStreak) || 0;

		if (sig.crisis) {
			emotion = 'crisis_calm';
			arousal = 0.4;
			valence = 0.05;
			dominance = 0.58;
			conflictStreak = 0;
		} else if (sig.distress) {
			emotion = isIntimateStage(relationStage) ? 'protective' : (isWarmStage(relationStage) ? 'caring' : 'empathetic');
			valence = Math.max(-0.25, valence - 0.15);
			conflictStreak = 0;
		} else if (sig.hostile) {
			conflictStreak += 1;
			emotion = effectiveTension >= 0.45 ? 'alert' : (isIntimateStage(relationStage) ? 'pouty' : 'annoyed_light');
			valence = Math.max(-0.5, valence - 0.25);
			arousal = Math.min(0.85, arousal + 0.15);
			dominance = clampRange(dominance + appraisal.deltas.dominance, 0.15, 0.85);
		} else if (userGoodNews) {
			conflictStreak = 0;
			emotion = 'cheerful';
			valence = Math.min(0.92, valence + 0.16);
			arousal = Math.min(0.9, arousal + 0.14);
		} else if (sig.kind === 'praise') {
			conflictStreak = 0;
			emotion = isWarmStage(relationStage) ? (valence > 0.45 ? 'touched' : 'shy') : 'grateful';
			valence = Math.min(0.9, valence + 0.18);
		} else if (sig.kind === 'tease') {
			conflictStreak = 0;
			emotion = isWarmStage(relationStage) ? 'teasing' : 'amused';
			arousal = Math.min(0.85, arousal + 0.12);
		} else if (circ.period === 'late_night') {
			conflictStreak = Math.max(0, conflictStreak - 1);
			emotion = 'sleepy';
		} else if (text.length <= 12) {
			conflictStreak = 0;
			emotion = (energy + growth.playfulnessOffset) > 0.62 ? 'cheerful' : 'cozy';
		} else if (/[?？]/.test(text)) {
			conflictStreak = 0;
			emotion = 'attentive';
		} else {
			conflictStreak = 0;
			emotion = (isIntimateStage(relationStage) && affection >= 0.72)
				? 'affectionate'
				: ((isWarmStage(relationStage) && affection >= 0.52) ? 'warm' : 'calm');
		}

		// OCC 增量与双人情绪共调
		if (!sig.crisis) {
			valence = clampRange(valence + appraisal.deltas.valence * 0.4, -0.5, 0.92);
			dominance = clampRange(dominance + appraisal.deltas.dominance, 0.15, 0.90);
			const userValence = userGoodNews ? 0.75 : (sig.kind === 'praise' ? 0.60 : (sig.warmthCue ? 0.35 : (sig.distress ? -0.55 : (sig.hostile ? -0.70 : 0))));
			if (userValence !== 0) {
				const cUh = Math.min(0.30, 0.08 + 0.22 * affection);
				const asym = userValence > valence ? 1.0 : 0.6;
				valence = clampRange(valence + cUh * (userValence - valence) * asym * 0.35, -0.5, 0.92);
			}
		}

		// Display Rules（群聊或疏远关系下抑制负面情绪外泄：felt != shown）
		let shownEmotion = emotion;
		if (regulationStrategy === 'suppression' && ['annoyed_light', 'pouty', 'alert'].includes(emotion)) {
			shownEmotion = emotion === 'annoyed_light' || emotion === 'alert' ? 'defensive_mild' : 'calm';
		}

		// 长期心境慢牵引（72h 半衰期）
		const nextMoodV = clampRange(baseValence + (prevMoodV - baseValence) * decayMood + (valence - prevMoodV) * 0.10, -0.45, 0.75);
		const nextMoodA = clampRange(0.45 + (prevMoodA - 0.45) * decayMood + (arousal - prevMoodA) * 0.08, 0.2, 0.75);

		// 缓解之前的冲突和记录当下的强正面情绪可同时发生。仅明确和解或直指我的感谢/夸赞才核销旧冲突。
		const episodeOwner = ownerId || 'user:master';
		const canResolveConflict = !dryRun && isUserTurn && allowEpisodeResolve && !sig.crisis && !sig.hostile &&
			(isReconcile || DIRECT_PRAISE_TO_BOT_RE.test(cleanSrc));
		if (canResolveConflict && this.db) {
			for (const ep of this.listOpenEpisodes(episodeOwner, isReconcile ? 10 : 3)) {
				if (['annoyed_light', 'pouty', 'alert', 'defensive_mild'].includes(ep.felt_label)) {
					this.resolveEpisode(ep.id, ts);
				}
			}
		}
		if (!dryRun && isUserTurn && Math.abs(appraisal.goalCongruence) >= 0.5 && appraisal.goalRelevance >= 0.65 && this.db) {
			this.openEpisode({
				ownerId: episodeOwner,
				appraisal,
				regulationStrategy,
				feltLabel: emotion,
				shownLabel: shownEmotion,
				intensity: Math.abs(appraisal.goalCongruence) * appraisal.goalRelevance,
				now: ts
			});
		}

		const moodPct = computeMoodPct({
			valence,
			energy,
			tension: effectiveTension,
			crisis: sig.crisis,
			distress: sig.distress,
			hostile: Boolean(sig.hostile)
		});
		const tierObj = moodTierOf(moodPct, {
			prevTierLabel: String(prev.moodTier || ''),
			allowHysteresis: !sig.crisis && !sig.hostile
		});
		const nextState = {
			valence: Number(valence.toFixed(3)),
			arousal: Number(arousal.toFixed(3)),
			dominance: Number(dominance.toFixed(3)),
			moodValence: Number(nextMoodV.toFixed(3)),
			moodArousal: Number(nextMoodA.toFixed(3)),
			energy: Number(energy.toFixed(3)),
			affection: Number(affection.toFixed(3)),
			tension: Number(effectiveTension.toFixed(3)),
			ledgerTension: Number((ledgerInput ?? prevLedger ?? effectiveTension).toFixed(3)),
			conflictStreak,
			emotion: shownEmotion,
			feltEmotion: emotion,
			shownEmotion,
			regulationStrategy,
			appraisal,
			moodPct,
			moodTier: tierObj.label,
			period: circ.period,
			crisis: sig.crisis,
			distress: sig.distress,
			hostile: Boolean(sig.hostile),
			userGoodNews,
			updatedAt: ts
		};
		const params = this.toParams(nextState, { tension: effectiveTension, attachmentStyle });
		nextState.conflictEscalated = Boolean(sig.hostile && conflictStreak >= params.patienceTurns);
		if (!dryRun) {
			this.saveState(nextState, ownerId);
		}
		return {
			state: nextState,
			directives: this.renderBehavioralConstraints(nextState, {
				ownerId,
				relationStage,
				relationRole,
				attachmentStyle,
				customRelationNote,
				isGroup,
				tension: effectiveTension,
				growth,
				suppressGoodNewsFollowup
			}),
			params
		};
	}

	toParams(state, { tension = 0, attachmentStyle = 'secure' } = {}) {
		return computeAffectParams(state, { tension, attachmentStyle });
	}

	/** 严禁吐出数字或状态名，只返回自然语言行为约束。 */
	renderBehavioralConstraints(state, {
		ownerId = '',
		relationStage = 'close',
		relationRole = 'unspecified',
		attachmentStyle = 'secure',
		customRelationNote = '',
		isGroup = false,
		tension = 0,
		growth = null,
		suppressGoodNewsFollowup = false
	} = {}) {
		const displayEmotion = state.shownEmotion || state.emotion;
		const main = EMOTION_DIRECTIVES[displayEmotion] ?? EMOTION_DIRECTIVES.warm;
		const lines = [main];
		if (state.conflictEscalated) {
			lines.push('对方连续冲撞超过耐心边界，直接收住热乎气并简短划清底线，不要讨好也别长篇讲道理');
		}
		if (state.regulationStrategy === 'suppression' && state.feltEmotion && state.feltEmotion !== displayEmotion) {
			lines.push('心里其实有点在意刚才的话，但当面保持克制体面不直接发作');
		}
		if (!state.crisis && (Number(state.valence) < -0.1 || Number(state.arousal) >= 0.68 || state.regulationStrategy === 'suppression')) {
			lines.push('自己的情绪只落在自己说话的语气节奏里，别把自己的烦躁或惦记猜成对方的心情');
		}
		const pct = Number.isFinite(Number(state.moodPct))
			? Number(state.moodPct)
			: computeMoodPct({ valence: state.valence, energy: state.energy, tension, crisis: state.crisis, distress: state.distress, hostile: state.hostile });
		const moodCue = moodTierOf(pct).cue;
		if (!state.crisis && moodCue) {
			lines.push(moodCue);
		}
		if (!state.crisis && state.period === 'late_night') {
			lines.push(isGroup ? '现在是深夜，语速更轻更短' : '现在是深夜，语速更轻更短，顺手提醒对方别熬太晚，但别啰嗦');
		}
		const g = growth || this._weeklyGrowthOffsets();
		if (!state.crisis && !state.distress && (!ownerId || ownerId === 'user:master') && isWarmStage(relationStage) && g.warmthOffset >= 0.04) {
			lines.push('这段时间相处下来比以前更松弛熟稔，语气里带一点顺手的惦记');
		}
		if (!state.crisis && !state.distress && !state.hostile && state.affection >= 0.75 && isWarmStage(relationStage)) {
			lines.push('熟人之间有不同看法可以直接说，不必句句附和');
		}
		if (!state.crisis) {
			const relCue = buildRelationBehavioralDirective({
				relationStage,
				relationRole,
				attachmentStyle,
				customRelationNote,
				tension
			});
			if (relCue) lines.push(relCue);
		} else if (isDistantStage(relationStage)) {
			lines.push('保持稳重克制的礼貌距离');
		}
		if (!state.crisis && state.userGoodNews) {
			lines.push(suppressGoodNewsFollowup
				? '对方正在分享好消息，真诚替他开心即可，不要追问细节或额外挽留'
				: '对方正在分享好消息，真诚替他开心并顺嘴追问一个具体细节');
		}
		return lines.join('；');
	}
}

const URGENT_COOLDOWN_MS = 10_000;
const CONFLICT_TENSION = 0.18;

function shiftTension(base, delta, isMaster) {
	return Number(clampRange(base + delta, 0, isMaster ? 0.45 : 1).toFixed(4));
}

// 回复尚未送达时仅给本轮看冲突幅度，不占用账本冷却或增加双边往返。
export function previewConflictTension(current, isMaster, lastAutoAt, now) {
	return lastAutoAt > 0 && now - lastAutoAt < URGENT_COOLDOWN_MS
		? current : shiftTension(current, CONFLICT_TENSION, isMaster);
}

/** 根据私聊与群聊真实互动按五维账本（含依赖/尊重/回应度）与 close 防速通限幅自动演化人物关系。 */
export function evolvePersonRelation(db, {
	ownerId = '',
	channel = 'dsh',
	scope = 'private',
	text = '',
	signal = null,
	isReplyToBot = false,
	now = Date.now()
} = {}) {
	const cleanOwner = String(ownerId ?? '').trim();
	if (!cleanOwner.startsWith('user:')) return null;
	const canonicalId = cleanOwner.slice('user:'.length);
	const person = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(canonicalId);
	if (!person) return null;
	const rel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(cleanOwner) || null;

	const isMaster = person.is_master === 1 || person.canonical_id === 'master';
	const curStage = normalizeRelationStage(rel?.stage || person.relation_stage, isMaster ? 'close' : 'acquaintance');
	const stDefaults = getStageMeta(curStage).defaults;
	const curAff = Number.isFinite(Number(rel?.affinity)) ? Number(rel.affinity) : Number(person.intimacy_score ?? (isMaster ? 0.85 : stDefaults.aff));
	const curTrust = Number.isFinite(Number(rel?.trust)) ? Number(rel.trust) : Number(person.trust_score ?? (isMaster ? 0.9 : stDefaults.trust));
	const curDep = Number.isFinite(Number(rel?.dependence)) ? Number(rel.dependence) : (isMaster ? 0.65 : stDefaults.dep);
	const curResp = Number.isFinite(Number(rel?.respect)) ? Number(rel.respect) : (isMaster ? 0.85 : stDefaults.resp);
	const curTension = Number.isFinite(Number(rel?.tension)) ? Number(rel.tension) : 0;

	let params = {};
	try {
		const parsed = JSON.parse(String(rel?.behavior_params_json || '{}'));
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed;
	} catch { /* ignore */ }
	const relationRole = normalizeRelationRole(params.relationRole, { isMaster });
	const attachmentStyle = normalizeAttachmentStyle(params.attachmentStyle);
	const customRelationNote = String(params.customRelationNote || '');

	const sig = signal ?? detectSignal(text, { hour: new Date(now).getHours() });
	const cleanSrc = withoutReportedSpeech(String(text ?? ''));
	const isReconcile = !sig.crisis && !sig.hostile && EXPLICIT_RECONCILE_RE.test(cleanSrc);
	const isStrongSignal = sig.kind === 'praise' || isReconcile || sig.distress || sig.crisis || sig.hostile || sig.kind === 'tease';
	const isUrgentSignal = sig.hostile || sig.crisis || isReconcile;
	const cooldownMs = isUrgentSignal ? URGENT_COOLDOWN_MS : (isStrongSignal ? 25_000 : 45_000);
	const lastAutoAt = Number(params.lastAutoUpdateAt) || 0;
	const idleHours = lastAutoAt > 0 && now > lastAutoAt ? (now - lastAutoAt) / 3_600_000 : 0;
	const cooledBaseTension = (!sig.hostile && idleHours >= 2)
		? Math.max(0, curTension - 0.05 * Math.min(4, Math.floor(idleHours / 2)))
		: curTension;
	if (lastAutoAt > 0 && now - lastAutoAt < cooldownMs) {
		return {
			ownerId: cleanOwner,
			relationStage: curStage,
			relationRole,
			attachmentStyle,
			customRelationNote,
			affinity: curAff,
			trust: curTrust,
			dependence: curDep,
			respect: curResp,
			tension: curTension,
			stageChanged: false,
			deltaAffinity: 0,
			deltaTension: 0,
			updated: false,
			cooldown: true
		};
	}

	const isPrivate = scope === 'private' || channel === 'qq_private' || channel === 'dsh';
	const w = isPrivate ? 1.0 : 0.6;
	let dAff = 0;
	let dTrust = 0;
	let dDep = 0;
	let dResp = 0;
	let dTension = -0.01;
	let reason = '';

	if (isReconcile) {
		dAff = 0.015 * w;
		dTrust = 0.015 * w;
		dResp = 0.01 * w;
		dTension = -0.08;
		reason = '明确和解翻篇';
	} else if (sig.kind === 'praise') {
		dAff = 0.025 * w;
		dTrust = 0.015 * w;
		dDep = 0.01 * w;
		dResp = 0.015 * w;
		dTension = -0.06;
		reason = '夸奖认可';
	} else if (sig.distress || sig.crisis) {
		dAff = 0.015 * w;
		dTrust = 0.020 * w;
		dDep = 0.025 * w;
		dResp = 0.01 * w;
		dTension = -0.04;
		reason = '情绪倾诉信任';
	} else if (sig.kind === 'tease') {
		dAff = 0.010 * w;
		dTrust = 0.005 * w;
		dTension = -0.02;
		reason = '轻松调侃互动';
	} else if (sig.hostile) {
		dAff = -0.045 * (isPrivate ? 1.0 : 0.7);
		dTrust = -0.035 * (isPrivate ? 1.0 : 0.7);
		dResp = -0.04 * (isPrivate ? 1.0 : 0.7);
		dTension = CONFLICT_TENSION;
		reason = '语气冲撞摩擦';
	} else if (sig.warmthCue || ([...String(cleanSrc || '').replace(/[\s\p{P}\p{S}]+/gu, '')].length >= 4 && !LOW_SUBSTANCE_ACK_RE.test(String(cleanSrc || '').replace(/[\s\p{P}\p{S}]+/gu, '')))) {
		dAff = (sig.warmthCue ? 0.014 : 0.006) * w;
		dTrust = (sig.warmthCue ? 0.006 : 0.003) * w;
		dDep = (sig.warmthCue ? 0.004 : 0.002) * w;
		dResp = (sig.warmthCue ? 0.005 : 0.003) * w;
		dTension = -0.02;
		reason = sig.warmthCue ? '温和日常互动' : '日常聊天累积';
		// 纯中性日常频率只能累积熟络，不可单靠刷句突破亲密门槛
		if (!sig.warmthCue && curAff >= 0.56) {
			dAff = 0;
			dDep = 0;
		}
	}

	// 问候属于接触频率。倾诉得到当轮支持，不能用低谷、危机或礼貌重复换取信任与依赖。
	const compact = cleanSrc.replace(/[\s\p{P}\p{S}]+/gu, '');
	const courtesy = /^(?:小鱼|鱼鱼)?(?:早安|早上好|早呀|晚安|下午好|晚上好|谢谢你?|多谢|辛苦了?|收到|你好|哈哈+)(?:呀|啦|哦|啊|呢|了|哇)*$/u.test(compact);
	const feedback = /(?:办法|方法|上次|折角|贴标签|夹纸签|按.{2}排).{0,12}(?:有用|管用|帮上忙|有效)/u.test(compact);
	const support = sig.distress || sig.crisis || /只想说说|就想说说|先听我说|别出主意/u.test(compact);
	if (!sig.hostile && !isReconcile && (courtesy || support || feedback)) {
		dAff = support && !sig.crisis ? Math.min(0.004 * w, Math.max(0, 0.44 - curAff)) : 0;
		dDep = dTrust = dResp = 0;
		reason = support ? '当轮倾听' : feedback ? '做法反馈' : '日常问候';
	}
	const isSubstantiveWarm = Boolean(isReconcile || (!courtesy && !support && !feedback && (sig.kind === 'praise' || sig.warmthCue)));
	// 普通接触不会自行把信任、依赖和尊重刷满。更深阶段须有不同种类的双向证据。
	if (!sig.hostile && !isReconcile) {
		const warmth = isSubstantiveWarm && compact.length >= 5;
		const reciprocal = warmth && /陪(?:着|伴|我)|一起|帮我|记得我|你上次|照顾|咱俩/u.test(compact);
		// 不设“必须夸鱼”的门槛。两类往返要各有依据，同一句重复不同时充当两类证据。
		if (reciprocal) params.reciprocal = true;
		else if (warmth || (sig.kind === 'tease' && !support && !feedback)) params.otherWarmExchange = true;
		const varied = Boolean(params.reciprocal && params.otherWarmExchange);
		const limit = (delta, current, ceiling) => Math.min(delta, Math.max(0, ceiling - current));
		dAff = limit(dAff, curAff, varied ? 0.90 : warmth ? 0.67 : 0.56);
		dTrust = limit(dTrust, curTrust, varied ? 0.90 : warmth ? 0.63 : 0.55);
		dDep = limit(dDep, curDep, warmth ? 0.48 : 0.30);
		dResp = limit(dResp, curResp, warmth ? 0.85 : 0.62);
	}
	params.warmTurns = (Number(params.warmTurns) || 0) + (isSubstantiveWarm ? 1 : 0);

	// 回应度追踪 + friend -> close 单日亲密增速防速通限幅（不阻碍 acquaintance -> friend）
	const todayKey = dateKeyOf(now);
	const activeDates = Array.isArray(params.activeDates) ? [...params.activeDates] : [];
	if (!activeDates.includes(todayKey)) {
		activeDates.push(todayKey);
		if (activeDates.length > 60) activeDates.shift();
	}
	const prevDayDelta = params.dailyDateKey === todayKey ? (Number(params.dailyDeltaAff) || 0) : 0;
	let nextDailyDelta = prevDayDelta;
	if (!isMaster && dAff > 0 && (curStage === 'friend' || curAff >= 0.60)) {
		const dailyCap = 0.06;
		const room = Math.max(0, dailyCap - prevDayDelta);
		dAff = Math.min(dAff, room);
	}
	nextDailyDelta = Number((nextDailyDelta + Math.max(0, dAff)).toFixed(4));
	const prevRespEma = Number.isFinite(Number(params.responsiveness)) ? Number(params.responsiveness) : 0.5;
	const responsiveness = Number((0.85 * prevRespEma + 0.15 * (isReplyToBot ? 1 : 0.5)).toFixed(4));

	const round4 = (n) => Number(n.toFixed(4));
	// 所有权(isMaster)与情感亲密度解耦：尊重用户手动修改与 stranger 起点
	const nextAff = round4(clampRange(curAff + dAff, 0.05, 1.0));
	const nextTrust = round4(clampRange(curTrust + dTrust, 0.05, 1.0));
	const nextDep = round4(clampRange(curDep + dDep, 0.05, 1.0));
	const nextResp = round4(clampRange(curResp + dResp, 0.1, 1.0));
	const nextTension = shiftTension(cooledBaseTension, dTension, isMaster);

	let nextStage = curStage;
	if (isMaster && (curStage === 'close' || curStage === 'romantic')) {
		nextStage = curStage;
	} else if (curStage === 'guarded') {
		if (nextTension < 0.45 && nextTrust >= 0.35 && nextAff >= 0.22) nextStage = 'acquaintance';
	} else if (curStage === 'strained') {
		if (nextTension < 0.32 && nextAff >= 0.52) nextStage = 'friend';
		else if (nextTension < 0.28) nextStage = 'acquaintance';
	} else if (nextTension >= 0.62) {
		nextStage = isWarmStage(curStage) ? 'strained' : 'guarded';
	} else if (curStage === 'romantic') {
		if (nextAff < 0.72 || nextTension >= 0.48) nextStage = 'close';
	} else if (curStage === 'close') {
		if (nextAff < 0.74 || nextTension >= 0.45) {
			nextStage = nextAff >= 0.58 ? 'friend' : (nextAff >= 0.24 ? 'acquaintance' : 'stranger');
		}
	} else if (curStage === 'confidant') {
		if (nextAff >= 0.78 && nextTrust >= 0.65 && nextResp >= 0.50 && nextTension < 0.30 && activeDates.length >= 7 && Number(params.warmTurns || 0) >= 3) {
			nextStage = 'close';
		} else if (nextAff < 0.66) {
			nextStage = 'friend';
		}
	} else if (curStage === 'friend') {
		if (nextAff >= 0.78 && nextTrust >= 0.65 && nextResp >= 0.50 && nextTension < 0.30 && activeDates.length >= 7 && Number(params.warmTurns || 0) >= 3) {
			nextStage = 'close';
		} else if (nextAff >= 0.72 && nextTrust >= 0.66 && nextResp >= 0.52 && nextTension < 0.30 && activeDates.length >= 4 && Number(params.warmTurns || 0) >= 3) {
			nextStage = 'confidant';
		} else if (nextAff < 0.48) {
			nextStage = nextAff >= 0.24 ? 'acquaintance' : 'stranger';
		}
	} else if (curStage === 'buddy') {
		if (nextAff >= 0.64 && nextTrust >= 0.60 && nextTension < 0.35 && activeDates.length >= 2) nextStage = 'friend';
		else if (nextAff < 0.42) nextStage = 'acquaintance';
	} else if (curStage === 'acquaintance') {
		if (nextAff >= 0.58 && nextTrust >= 0.56 && nextTension < 0.40 && activeDates.length >= 2) nextStage = 'friend';
		else if (nextAff >= 0.48 && Number(params.groupTurns || 0) >= 6 && activeDates.length >= 3) nextStage = 'buddy';
		else if (nextAff < 0.20) nextStage = 'stranger';
	} else if (curStage === 'nodding') {
		if (nextAff >= 0.35 && (Number(params.privateTurns || 0) + Number(params.groupTurns || 0)) >= 4) nextStage = 'acquaintance';
		else if (nextAff < 0.16) nextStage = 'stranger';
	} else if (curStage === 'stranger') {
		if (nextAff >= 0.28 && Number(params.groupTurns || 0) >= 2 && Number(params.privateTurns || 0) === 0) nextStage = 'nodding';
		else if (nextAff >= 0.32) nextStage = 'acquaintance';
	}

	// 六维解耦：熟悉度仅由接触频率/活跃天数累积，绝不购买情感亲密；并受非层级陪伴原型上限保护
	const archetype = params.archetype && COMPANION_ARCHETYPES[params.archetype] ? params.archetype : 'emotional_companion';
	const totalTurnsAfter = (Number(params.privateTurns) || 0) + (Number(params.groupTurns) || 0) + 1;
	const nextFamiliarity = Number(Math.min(1, Math.max(Number(params.familiarity) || 0, activeDates.length * 0.04 + totalTurnsAfter * 0.01)).toFixed(4));
	params.familiarity = nextFamiliarity;
	params.archetype = archetype;
	const prevStageIdx = STAGE_ORDER.indexOf(curStage);
	const rawNextIdx = STAGE_ORDER.indexOf(nextStage);
	if (rawNextIdx > prevStageIdx && (courtesy || support || feedback)) nextStage = curStage;
	if (rawNextIdx > prevStageIdx && ['confidant','close'].includes(nextStage)
		&& !(params.reciprocal && params.otherWarmExchange)) nextStage = curStage;
	if (rawNextIdx > prevStageIdx && params.archetype) {
		nextStage = capStageByArchetype(nextStage, archetype);
	}
	if (nextStage !== curStage && STAGE_ORDER.indexOf(nextStage) > prevStageIdx) {
		const stageLabel = getStageMeta(nextStage)?.label || nextStage;
		recordGrowthMilestone(db, {
			ownerId: cleanOwner,
			kind: 'stage_shift',
			title: `关系自然走近到了「${stageLabel}」`,
			detail: `共同走过 ${activeDates.length} 个活跃日子`,
			refId: `stage:${nextStage}`,
			now
		});
	}

	params.lastAutoUpdateAt = now;
	params.activeDates = activeDates;
	params.dailyDateKey = todayKey;
	params.dailyDeltaAff = nextDailyDelta;
	params.responsiveness = responsiveness;
	params.privateTurns = (Number(params.privateTurns) || 0) + (isPrivate ? 1 : 0);
	params.groupTurns = (Number(params.groupTurns) || 0) + (isPrivate ? 0 : 1);

	db.prepare('UPDATE person SET relation_stage = ?, intimacy_score = ?, trust_score = ?, updated_at = ? WHERE canonical_id = ?')
		.run(nextStage, nextAff, nextTrust, now, canonicalId);
	db.prepare(`
		INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id) DO UPDATE SET
			stage = excluded.stage,
			affinity = excluded.affinity,
			trust = excluded.trust,
			dependence = excluded.dependence,
			respect = excluded.respect,
			tension = excluded.tension,
			behavior_params_json = excluded.behavior_params_json,
			updated_at = excluded.updated_at
	`).run(cleanOwner, nextStage, nextAff, nextTrust, nextDep, nextResp, nextTension, JSON.stringify(params), now);

	const deltaAffinity = round4(nextAff - curAff);
	const deltaTrust = round4(nextTrust - curTrust);
	const deltaTension = round4(nextTension - curTension);
	if (Math.abs(deltaAffinity) >= 0.003 || Math.abs(deltaTrust) >= 0.0025 || Math.abs(deltaTension) >= 0.02 || nextStage !== curStage) {
		const evReason = `${isPrivate ? '私聊·' : '群聊·'}${reason || '关系更新'}${nextStage !== curStage ? ` [${curStage}→${nextStage}]` : ''}`;
		db.prepare(`
			INSERT INTO relation_events (id, owner_id, delta_affinity, delta_trust, delta_tension, reason, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(randomUUID(), cleanOwner, deltaAffinity, deltaTrust, deltaTension, evReason, now);
		db.prepare(`
			DELETE FROM relation_events
			WHERE owner_id = ? AND id NOT IN (
				SELECT id FROM relation_events WHERE owner_id = ? ORDER BY created_at DESC LIMIT 100
			)
		`).run(cleanOwner, cleanOwner);
	}

	return {
		ownerId: cleanOwner,
		relationStage: nextStage,
		relationRole,
		attachmentStyle,
		customRelationNote,
		affinity: nextAff,
		trust: nextTrust,
		dependence: nextDep,
		respect: nextResp,
		tension: nextTension,
		activeDaysCount: activeDates.length,
		stageChanged: nextStage !== curStage,
		deltaAffinity,
		deltaTension,
		updated: true
	};
}

/** §5.11 关系破裂后的人工/行为和解入口（降张力 + 恢复可用互动阶段 + 留痕事件）。 */
export function reconcilePersonRelation(db, ownerId, { note = '沟通和解，放下刚才的别扭', now = Date.now() } = {}) {
	const cleanOwner = String(ownerId ?? '').trim();
	if (!cleanOwner.startsWith('user:')) return { ok: false, error: '无效 ownerId' };
	const canonicalId = cleanOwner.slice('user:'.length);
	const person = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(canonicalId);
	if (!person) return { ok: false, error: `人物不存在: ${cleanOwner}` };
	const rel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(cleanOwner) || null;

	const prevStage = normalizeRelationStage(rel?.stage || person.relation_stage, person.is_master === 1 ? 'close' : 'acquaintance');
	const prevAff = Number.isFinite(Number(rel?.affinity)) ? Number(rel.affinity) : Number(person.intimacy_score ?? 0.35);
	const prevTrust = Number.isFinite(Number(rel?.trust)) ? Number(rel.trust) : Number(person.trust_score ?? 0.5);
	const prevTension = Number.isFinite(Number(rel?.tension)) ? Number(rel.tension) : 0;

	const nextTension = Number(Math.max(0, prevTension - 0.30).toFixed(4));
	const nextAff = Number(Math.min(1, prevAff + 0.04).toFixed(4));
	const nextTrust = Number(Math.min(1, prevTrust + 0.04).toFixed(4));
	let nextStage = prevStage;
	if ((prevStage === 'strained' || prevStage === 'guarded') && nextTension < 0.42) {
		nextStage = nextAff >= 0.56 ? 'friend' : 'acquaintance';
	}

	db.prepare('UPDATE person SET relation_stage = ?, intimacy_score = ?, trust_score = ?, updated_at = ? WHERE canonical_id = ?')
		.run(nextStage, nextAff, nextTrust, now, canonicalId);
	db.prepare(`
		INSERT INTO relation_ledger (owner_id, stage, affinity, trust, tension, behavior_params_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id) DO UPDATE SET
			stage = excluded.stage,
			affinity = excluded.affinity,
			trust = excluded.trust,
			tension = excluded.tension,
			updated_at = excluded.updated_at
	`).run(cleanOwner, nextStage, nextAff, nextTrust, nextTension, rel?.behavior_params_json ?? '{}', now);

	db.prepare(`
		INSERT INTO relation_events (id, owner_id, delta_affinity, delta_trust, delta_tension, reason, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`).run(
		randomUUID(),
		cleanOwner,
		Number((nextAff - prevAff).toFixed(4)),
		Number((nextTrust - prevTrust).toFixed(4)),
		Number((nextTension - prevTension).toFixed(4)),
		String(note || '关系和解').slice(0, 80) + (nextStage !== prevStage ? ` [${prevStage}→${nextStage}]` : ''),
		now
	);

	return {
		ok: true,
		ownerId: cleanOwner,
		relationStage: nextStage,
		affinity: nextAff,
		trust: nextTrust,
		tension: nextTension
	};
}

/** 写入/更新人物关系网显式边（knows/group_mate/likes/dislikes/rival/family）。 */
export function upsertPersonEdge(db, { a, b, kind = 'knows', weight = 0.5, evidence = '', now = Date.now() } = {}) {
	const pa = String(a ?? '').trim();
	const pb = String(b ?? '').trim();
	if (!pa || !pb || pa === pb) return false;
	const k = VALID_PERSON_EDGE_KINDS.has(kind) ? kind : 'knows';
	db.prepare(`
		INSERT INTO person_edges (a, b, kind, weight, evidence, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(a, b, kind) DO UPDATE SET
			weight = MAX(0.05, MIN(1.0, excluded.weight)),
			evidence = CASE WHEN excluded.evidence <> '' THEN excluded.evidence ELSE person_edges.evidence END,
			updated_at = excluded.updated_at
	`).run(pa, pb, k, Math.max(0.05, Math.min(1.0, Number(weight) || 0.5)), String(evidence ?? '').slice(0, 120), now);
	return true;
}

export function listPersonEdges(db, personId, limit = 12) {
	const pid = String(personId ?? '').trim();
	if (!pid) return [];
	return db.prepare('SELECT * FROM person_edges WHERE a = ? OR b = ? ORDER BY weight DESC, updated_at DESC LIMIT ?').all(pid, pid, limit);
}
