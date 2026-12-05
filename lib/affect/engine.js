/**
 * engine.js —— 三层情绪动力学 + 昼夜节律 + 危机硬旁路 + 纯行为约束渲染。
 *
 * 铁律：绝不把“当前情绪=伤心 (0.3)”这类数字标签吐进上下文，只输出可直接落地的语言节奏与行为约束。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv } from '../memory/db.js';

const CRISIS_RE = /(不想活|自杀|轻生|割腕|跳楼|崩溃|活不下去|喘不过气|救急|急救|出事了|救命)/;
const DISTRESS_RE = /(好难过|委屈|哭了|崩溃|失恋|焦虑|好累|撑不住|挨骂了|被裁|发烧|生病|胃疼)/;
const HOSTILE_RE = /(滚啊?|闭嘴|傻逼|\bsb\b|有病|烦死了|别烦我|智障|垃圾|蠢货|真恶心|讨厌你|拉黑|神经病)/i;
const PRAISE_RE = /(好可爱|喜欢你|谢谢你|真聪明|真贴心|夸夸|好准|笑死|爱你)/;
const TEASE_RE = /(小笨鱼|鱼饼|咸鱼|傻瓜|逗你玩|切|哼)/;
const WARM_CHAT_RE = /(谢谢|辛苦|晚安|早安|想你|陪我|开心|好玩|哈哈|棒|厉害|不错|好吃|照顾好自己)/;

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

/** 将连续效价、精力、摩擦张力映射为 0-100 整数心情百分比（绝不直接暴露进提示词）。 */
export function computeMoodPct({ valence = 0.2, energy = 0.65, tension = 0, crisis = false, distress = false, hostile = false } = {}) {
	let pct = Math.round(clampRange(50 + Number(valence) * 52 + (Number(energy) - 0.5) * 10 - Number(tension) * 28, 0, 100));
	if (crisis) pct = Math.min(18, pct);
	else if (hostile) pct = Math.min(35, pct);
	else if (distress) pct = Math.min(42, pct);
	return Math.max(0, Math.min(100, pct));
}

export function moodTierOf(moodPct = 60) {
	const pct = Math.max(0, Math.min(100, Math.round(Number(moodPct) || 0)));
	if (pct < 25) return { tier: 'low', label: '低落敏感', cue: '情绪偏低，收起玩梗，稳稳接话或轻声回应' };
	if (pct < 45) return { tier: 'guarded', label: '有点闷/小别扭', cue: '带一点闷或轻防备，语气略收着、不硬凑热乎' };
	if (pct < 65) return { tier: 'steady', label: '平静松弛', cue: '' };
	if (pct < 83) return { tier: 'bright', label: '心情不错', cue: '节奏轻快自然，聊到具体的点可以顺手接两句' };
	return { tier: 'high', label: '特别开心', cue: '兴致明亮温热，但别用浮夸感叹号或模板套话' };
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
	const src = String(text ?? '');
	if (CRISIS_RE.test(src)) return { crisis: true, distress: true, hostile: false, warmthCue: false, kind: 'crisis' };
	if (DISTRESS_RE.test(src)) return { crisis: false, distress: true, hostile: false, warmthCue: false, kind: 'distress' };
	if (HOSTILE_RE.test(src)) return { crisis: false, distress: false, hostile: true, warmthCue: false, kind: 'hostile' };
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
		const defaultAff = Number.isFinite(Number(affinity))
			? clamp01(affinity)
			: (relationStage === 'close' ? 0.85 : relationStage === 'friend' ? 0.62 : relationStage === 'stranger' ? 0.15 : 0.35);
		const isFamiliar = relationStage === 'close' || relationStage === 'friend';
		const valence = isFamiliar ? 0.28 : 0.14;
		const energy = 0.65;
		const moodPct = computeMoodPct({ valence, energy, tension: 0 });
		return {
			valence,
			arousal: 0.45,
			energy,
			affection: defaultAff,
			emotion: isFamiliar ? 'warm' : 'calm',
			moodPct,
			moodTier: moodTierOf(moodPct).label,
			updatedAt: this.now()
		};
	}

	saveState(state, ownerId = '') {
		const cleanOwner = String(ownerId ?? '').trim();
		const ts = this.now();
		setKv(this.db, this.stateKeyFor(cleanOwner), state, ts);
		if (!cleanOwner || cleanOwner === 'user:master') {
			setKv(this.db, 'affect.state', state, ts);
		}
	}

	/** 根据物理钟半衰期衰减并响应本轮输入，返回分人隔离后的纯行为约束描述。 */
	step({ text = '', localHour = new Date(this.now()).getHours(), relationStage = 'close', ownerId = '', affinity = null, tension = 0, isGroup = false } = {}) {
		const prev = this.loadState(ownerId, { relationStage, affinity });
		const ts = this.now();
		const elapsedHours = Math.max(0, (ts - Number(prev.updatedAt || ts)) / 3_600_000);
		// 4 小时半衰期缓慢回归关系基线
		const decay = Math.exp((-Math.LN2 * elapsedHours) / 4);
		const circ = circadianBaseline(localHour);
		const baseValence = relationStage === 'close' ? 0.28 : (relationStage === 'friend' ? 0.22 : 0.14);

		let valence = baseValence + (Number(prev.valence ?? baseValence) - baseValence) * decay;
		let arousal = Math.max(0.15, Math.min(0.95, 0.45 + circ.arousalBias + (Number(prev.arousal ?? 0.45) - 0.45) * decay));
		let energy = Math.max(0.15, Math.min(0.95, 0.65 + circ.energyBias + (Number(prev.energy ?? 0.65) - 0.65) * decay));
		const affection = Number.isFinite(Number(affinity))
			? clamp01(affinity)
			: Math.max(0.1, Math.min(1.0, Number(prev.affection ?? 0.5)));

		const sig = detectSignal(text, { hour: localHour });
		let emotion = relationStage === 'close' || relationStage === 'friend' ? 'warm' : 'calm';

		if (sig.crisis) {
			emotion = 'crisis_calm';
			arousal = 0.4;
			valence = 0.05;
		} else if (sig.distress) {
			emotion = relationStage === 'close' ? 'protective' : (relationStage === 'friend' ? 'caring' : 'empathetic');
			valence = Math.max(-0.25, valence - 0.15);
		} else if (sig.hostile) {
			emotion = Number(tension) >= 0.45 ? 'alert' : (relationStage === 'close' ? 'pouty' : 'annoyed_light');
			valence = Math.max(-0.5, valence - 0.25);
			arousal = Math.min(0.85, arousal + 0.15);
		} else if (sig.kind === 'praise') {
			emotion = (relationStage === 'close' || relationStage === 'friend') ? (valence > 0.45 ? 'touched' : 'shy') : 'grateful';
			valence = Math.min(0.9, valence + 0.18);
		} else if (sig.kind === 'tease') {
			emotion = (relationStage === 'close' || relationStage === 'friend') ? 'teasing' : 'amused';
			arousal = Math.min(0.85, arousal + 0.12);
		} else if (circ.period === 'late_night') {
			emotion = 'sleepy';
		} else if (text.length <= 12) {
			emotion = energy > 0.6 ? 'cheerful' : 'cozy';
		} else if (/[?？]/.test(text)) {
			emotion = 'attentive';
		} else {
			emotion = (relationStage === 'close' && affection >= 0.72)
				? 'affectionate'
				: ((relationStage === 'friend' && affection >= 0.55) ? 'warm' : 'calm');
		}

		const moodPct = computeMoodPct({
			valence,
			energy,
			tension,
			crisis: sig.crisis,
			distress: sig.distress,
			hostile: Boolean(sig.hostile)
		});
		const nextState = {
			valence: Number(valence.toFixed(3)),
			arousal: Number(arousal.toFixed(3)),
			energy: Number(energy.toFixed(3)),
			affection: Number(affection.toFixed(3)),
			emotion,
			moodPct,
			moodTier: moodTierOf(moodPct).label,
			period: circ.period,
			crisis: sig.crisis,
			distress: sig.distress,
			hostile: Boolean(sig.hostile),
			updatedAt: ts
		};
		this.saveState(nextState, ownerId);
		return {
			state: nextState,
			directives: this.renderBehavioralConstraints(nextState, { relationStage, isGroup, tension })
		};
	}

	/** 严禁吐出数字或状态名，只返回自然语言行为约束。 */
	renderBehavioralConstraints(state, { relationStage = 'close', isGroup = false, tension = 0 } = {}) {
		const main = EMOTION_DIRECTIVES[state.emotion] ?? EMOTION_DIRECTIVES.warm;
		const lines = [main];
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
		if (!state.crisis && !state.distress && !state.hostile && state.affection >= 0.75 && (relationStage === 'close' || relationStage === 'friend')) {
			lines.push('熟人之间有不同看法可以直接说，不必句句附和');
		}
		if (!state.crisis && relationStage === 'stranger') {
			lines.push('和对方还不算熟，保持自然大方、不过度自来熟');
		}
		if (!state.crisis && Number(tension) >= 0.35) {
			lines.push('刚被冲撞过有点小别扭，语气略微收着一点');
		}
		return lines.join('；');
	}
}

/** 根据私聊与群聊真实互动按防刷冷却与滞回阈值自动演化人物亲密度、信任与阶段。 */
export function evolvePersonRelation(db, {
	ownerId = '',
	channel = 'dsh',
	scope = 'private',
	text = '',
	signal = null,
	now = Date.now()
} = {}) {
	const cleanOwner = String(ownerId ?? '').trim();
	if (!cleanOwner.startsWith('user:')) return null;
	const canonicalId = cleanOwner.slice('user:'.length);
	const person = db.prepare('SELECT * FROM person WHERE canonical_id = ?').get(canonicalId);
	if (!person) return null;
	const rel = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(cleanOwner) || null;

	const isMaster = person.is_master === 1 || person.canonical_id === 'master';
	const curStage = String(rel?.stage || person.relation_stage || (isMaster ? 'close' : 'acquaintance'));
	const curAff = Number.isFinite(Number(rel?.affinity)) ? Number(rel.affinity) : Number(person.intimacy_score ?? (isMaster ? 0.85 : 0.35));
	const curTrust = Number.isFinite(Number(rel?.trust)) ? Number(rel.trust) : Number(person.trust_score ?? (isMaster ? 0.9 : 0.5));
	const curTension = Number.isFinite(Number(rel?.tension)) ? Number(rel.tension) : 0;

	let params = {};
	try {
		const parsed = JSON.parse(String(rel?.behavior_params_json || '{}'));
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed;
	} catch { /* ignore */ }

	const sig = signal ?? detectSignal(text, { hour: new Date(now).getHours() });
	const isStrongSignal = sig.kind === 'praise' || sig.distress || sig.crisis || sig.hostile || sig.kind === 'tease';
	const cooldownMs = isStrongSignal ? 30_000 : 90_000;
	const lastAutoAt = Number(params.lastAutoUpdateAt) || 0;
	if (lastAutoAt > 0 && now - lastAutoAt < cooldownMs) {
		return {
			ownerId: cleanOwner,
			relationStage: curStage,
			affinity: curAff,
			trust: curTrust,
			tension: curTension,
			stageChanged: false,
			deltaAffinity: 0,
			updated: false,
			cooldown: true
		};
	}

	const isPrivate = scope === 'private' || channel === 'qq_private' || channel === 'dsh';
	const w = isPrivate ? 1.0 : 0.45;
	let dAff = 0;
	let dTrust = 0;
	let dTension = -0.01;
	let reason = '';

	if (sig.kind === 'praise') {
		dAff = 0.025 * w;
		dTrust = 0.015 * w;
		dTension = -0.06;
		reason = '夸奖认可';
	} else if (sig.distress || sig.crisis) {
		dAff = 0.015 * w;
		dTrust = 0.020 * w;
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
		dTension = 0.18;
		reason = '语气冲撞摩擦';
	} else if ([...String(text ?? '').trim()].length >= 6) {
		dAff = (sig.warmthCue ? 0.014 : 0.008) * w;
		dTrust = 0.005 * w;
		dTension = -0.03;
		reason = sig.warmthCue ? '温和日常互动' : '日常聊天累积';
	}

	const round4 = (n) => Number(n.toFixed(4));
	const nextAff = round4(clampRange(curAff + dAff, isMaster ? 0.75 : 0.05, 1.0));
	const nextTrust = round4(clampRange(curTrust + dTrust, isMaster ? 0.80 : 0.05, 1.0));
	const nextTension = round4(clampRange(curTension + dTension, 0.0, isMaster ? 0.45 : 1.0));

	let nextStage = curStage;
	if (isMaster) {
		nextStage = 'close';
	} else {
		if (curStage === 'close') {
			if (nextAff < 0.74 || nextTension >= 0.45) {
				nextStage = nextAff >= 0.52 && nextTension < 0.65 ? 'friend' : (nextAff >= 0.22 ? 'acquaintance' : 'stranger');
			}
		} else if (nextAff >= 0.78 && nextTrust >= 0.65 && nextTension < 0.30) {
			nextStage = 'close';
		} else if (curStage === 'friend') {
			if (nextAff < 0.48 || nextTension >= 0.65) {
				nextStage = nextAff >= 0.22 ? 'acquaintance' : 'stranger';
			}
		} else if (nextAff >= 0.52 && nextTension < 0.55) {
			nextStage = 'friend';
		} else if (nextAff < 0.18 || (nextTension >= 0.65 && nextAff < 0.35)) {
			nextStage = 'stranger';
		} else if (nextAff >= 0.22) {
			nextStage = 'acquaintance';
		}
	}

	params.lastAutoUpdateAt = now;
	params.privateTurns = (Number(params.privateTurns) || 0) + (isPrivate ? 1 : 0);
	params.groupTurns = (Number(params.groupTurns) || 0) + (isPrivate ? 0 : 1);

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
			behavior_params_json = excluded.behavior_params_json,
			updated_at = excluded.updated_at
	`).run(cleanOwner, nextStage, nextAff, nextTrust, nextTension, JSON.stringify(params), now);

	const deltaAffinity = round4(nextAff - curAff);
	const deltaTrust = round4(nextTrust - curTrust);
	if (Math.abs(deltaAffinity) >= 0.004 || Math.abs(deltaTrust) >= 0.004 || nextStage !== curStage) {
		const evReason = `${isPrivate ? '私聊·' : '群聊·'}${reason || '关系更新'}${nextStage !== curStage ? ` [${curStage}→${nextStage}]` : ''}`;
		db.prepare(`
			INSERT INTO relation_events (id, owner_id, delta_affinity, delta_trust, reason, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(randomUUID(), cleanOwner, deltaAffinity, deltaTrust, evReason, now);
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
		affinity: nextAff,
		trust: nextTrust,
		tension: nextTension,
		stageChanged: nextStage !== curStage,
		deltaAffinity,
		updated: true
	};
}
