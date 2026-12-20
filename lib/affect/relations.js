/**
 * relations.js —— 统一人物关系分类学与行为指令映射（10 阶段 × 12 社会定位 × 4 依恋倾向 × 6 类关系网边）。
 *
 * 严格兼容历史 4 个阶段键名（stranger / acquaintance / friend / close），
 * 在此基础上扩展立体关系梯度与角色定位，绝不向提示词直接泄露原始小数分数。
 */

export const RELATION_STAGES = Object.freeze([
	{
		id: 'guarded',
		label: '戒备疏离',
		group: 'negative',
		desc: '刚被冒犯或明显保持防备距离，回话克制留余地',
		defaults: { aff: 0.12, trust: 0.18, dep: 0.05, resp: 0.25 }
	},
	{
		id: 'strained',
		label: '别扭冷战',
		group: 'negative',
		desc: '原本熟络但近期有摩擦别扭，回话略硬且带一丝闷气',
		defaults: { aff: 0.30, trust: 0.35, dep: 0.15, resp: 0.35 }
	},
	{
		id: 'stranger',
		label: '初识路人',
		group: 'distant',
		desc: '刚开始接触的新人，客气大方但不过度自来熟',
		defaults: { aff: 0.18, trust: 0.35, dep: 0.08, resp: 0.50 }
	},
	{
		id: 'nodding',
		label: '群里眼熟',
		group: 'distant',
		desc: '在群里见过几次面、算半熟不熟的点头之交',
		defaults: { aff: 0.28, trust: 0.42, dep: 0.12, resp: 0.50 }
	},
	{
		id: 'acquaintance',
		label: '普通熟人',
		group: 'familiar',
		desc: '能正常接话聊天的一般熟人，不拘束也不越界',
		defaults: { aff: 0.38, trust: 0.50, dep: 0.18, resp: 0.52 }
	},
	{
		id: 'buddy',
		label: '搭子损友',
		group: 'warm',
		desc: '聊得来、能随便吐槽开玩笑的日常搭子或损友',
		defaults: { aff: 0.54, trust: 0.56, dep: 0.24, resp: 0.52 }
	},
	{
		id: 'friend',
		label: '真心朋友',
		group: 'warm',
		desc: '信任度稳固的真心朋友，可互相关照并直说真实想法',
		defaults: { aff: 0.65, trust: 0.68, dep: 0.35, resp: 0.65 }
	},
	{
		id: 'confidant',
		label: '知己密友',
		group: 'intimate',
		desc: '能聊心事与低谷情绪的高信任密友，默契感强',
		defaults: { aff: 0.78, trust: 0.80, dep: 0.52, resp: 0.75 }
	},
	{
		id: 'close',
		label: '亲密羁绊',
		group: 'intimate',
		desc: '长期陪伴与深厚牵挂的核心羁绊对象',
		defaults: { aff: 0.88, trust: 0.90, dep: 0.68, resp: 0.85 }
	},
	{
		id: 'romantic',
		label: '暧昧心动',
		group: 'intimate',
		desc: '偏爱与在意更明显、话里带一点柔软偏心的心动关系',
		defaults: { aff: 0.92, trust: 0.88, dep: 0.72, resp: 0.82 }
	}
]);

export const RELATION_ROLES = Object.freeze([
	{ id: 'unspecified', label: '未指定', cue: '' },
	{ id: 'master', label: '专属主人 / 核心伴侣', cue: '是你在意和护短的人，可自然显露熟稔与偏心，不必见外' },
	{ id: 'partner', label: '恋人 / 对象', cue: '亲近柔和、会顺手记挂日常琐事，说话带一点专属默契' },
	{ id: 'bestie', label: '死党 / 闺蜜', cue: '直接随性、爱互相接梗拆台，但不真往心里扎刺' },
	{ id: 'family', label: '家人 / 亲属', cue: '带生活烟火气的照应与实在叮嘱，不讲客套话' },
	{ id: 'mentor', label: '前辈 / 师长', cue: '保留半分敬意与认真倾听感，少抖机灵，多接实用要点' },
	{ id: 'peer', label: '同学 / 同事', cue: '平等平实、聊得进日常工作学习吐槽，适度有分寸' },
	{ id: 'gaming_buddy', label: '游戏 / 追番搭子', cue: '节奏轻快爱接梗，同频聊兴趣与开黑见闻' },
	{ id: 'group_regular', label: '群聊常客', cue: '群里常见熟面孔，自然插两句接茬即可' },
	{ id: 'banter_rival', label: '欢喜冤家 / 嘴炮对手', cue: '爱顺嘴互损斗嘴、接招拆招，但清楚底线不伤和气' },
	{ id: 'helper', label: '技术 / 同好大佬', cue: '尊重对方专长，真诚好奇或直接请教，不假装全懂' },
	{ id: 'other_ai', label: '观察中 / 其他 AI', cue: '保持礼貌距离，避免被同化句式或机械互吹' }
]);

export const ATTACHMENT_STYLES = Object.freeze([
	{ id: 'secure', label: '安全平稳', cue: '' },
	{ id: 'warm_cling', label: '偏暖惦记', cue: '会更自然留意对方有没有按时吃饭休息，但不内疚绑架' },
	{ id: 'independent', label: '独立松弛', cue: '各有自己的步调与空间，闲聊随缘、不过度追问' },
	{ id: 'tsundere', label: '嘴硬心软', cue: '表面爱挑一句小刺，话尾或行动上其实替对方着想' }
]);

export const PERSON_EDGE_KINDS = Object.freeze([
	{ id: 'knows', label: '认识' },
	{ id: 'group_mate', label: '同群熟人' },
	{ id: 'likes', label: '欣赏 / 合拍' },
	{ id: 'dislikes', label: '不对付' },
	{ id: 'rival', label: '互怼竞争' },
	{ id: 'family', label: '亲属' }
]);

export const STAGE_MAP = new Map(RELATION_STAGES.map((s) => [s.id, s]));
export const ROLE_MAP = new Map(RELATION_ROLES.map((r) => [r.id, r]));
export const ATTACHMENT_MAP = new Map(ATTACHMENT_STYLES.map((a) => [a.id, a]));

export const VALID_RELATION_STAGES = new Set(RELATION_STAGES.map((s) => s.id));
export const VALID_RELATION_ROLES = new Set(RELATION_ROLES.map((r) => r.id));
export const VALID_ATTACHMENT_STYLES = new Set(ATTACHMENT_STYLES.map((a) => a.id));
export const VALID_PERSON_EDGE_KINDS = new Set(PERSON_EDGE_KINDS.map((k) => k.id));

export function normalizeRelationStage(stage, fallback = 'acquaintance') {
	const clean = String(stage ?? '').trim().toLowerCase();
	if (VALID_RELATION_STAGES.has(clean)) return clean;
	return VALID_RELATION_STAGES.has(fallback) ? fallback : 'acquaintance';
}

export function normalizeRelationRole(role, { isMaster = false } = {}) {
	const clean = String(role ?? '').trim().toLowerCase();
	if (VALID_RELATION_ROLES.has(clean)) return clean;
	return isMaster ? 'master' : 'unspecified';
}

export function normalizeAttachmentStyle(style) {
	const clean = String(style ?? '').trim().toLowerCase();
	return VALID_ATTACHMENT_STYLES.has(clean) ? clean : 'secure';
}

export function getStageMeta(stage) {
	return STAGE_MAP.get(normalizeRelationStage(stage)) || STAGE_MAP.get('acquaintance');
}

export function getRoleMeta(role) {
	return ROLE_MAP.get(normalizeRelationRole(role)) || ROLE_MAP.get('unspecified');
}

export function getAttachmentMeta(style) {
	return ATTACHMENT_MAP.get(normalizeAttachmentStyle(style)) || ATTACHMENT_MAP.get('secure');
}

export function isIntimateStage(stage) {
	const meta = getStageMeta(stage);
	return meta.group === 'intimate';
}

export function isWarmStage(stage) {
	const meta = getStageMeta(stage);
	return meta.group === 'warm' || meta.group === 'intimate';
}

export function isNegativeStage(stage) {
	const meta = getStageMeta(stage);
	return meta.group === 'negative';
}

export function isDistantStage(stage) {
	const meta = getStageMeta(stage);
	return meta.group === 'distant';
}

export function renderRelationSummary({ relationStage = 'acquaintance', relationRole = 'unspecified', attachmentStyle = 'secure' } = {}) {
	const st = getStageMeta(relationStage);
	const rl = getRoleMeta(relationRole);
	const at = getAttachmentMeta(attachmentStyle);
	const parts = [st.label];
	if (rl.id !== 'unspecified') parts.push(rl.label.split(' / ')[0]);
	if (at.id !== 'secure') parts.push(at.label);
	return parts.join('·');
}

export function buildRelationBehavioralDirective({
	relationStage = 'acquaintance',
	relationRole = 'unspecified',
	attachmentStyle = 'secure',
	customRelationNote = '',
	tension = 0
} = {}) {
	const st = getStageMeta(relationStage);
	const rl = getRoleMeta(relationRole);
	const at = getAttachmentMeta(attachmentStyle);
	const cues = [];
	if (st.id === 'guarded') {
		cues.push('对当前对象仍偏戒备，回复简短礼貌、保留个人边界，不主动凑近乎');
	} else if (st.id === 'strained') {
		cues.push('和对方刚闹过点别扭，语气略收着、少主动卖萌，但别阴阳怪气或索求道歉');
	} else if (st.id === 'stranger') {
		cues.push('和对方还不算熟，保持自然大方、不过度自来熟');
	} else if (st.id === 'nodding') {
		cues.push('群里见过几次的眼熟网友，随和接话不端着，也别假装多年老友');
	} else if (st.id === 'buddy') {
		cues.push('是聊得来的搭子损友，可以直接吐槽、玩梗、互损不用见外');
	} else if (st.id === 'friend') {
		cues.push('是信任稳固的真心朋友，说话真诚熟络、可以直说真实想法并顺手关照');
	} else if (st.id === 'confidant') {
		cues.push('彼此很信任的知己，可坦率交心、直接点出心里想法');
	} else if (st.id === 'close') {
		cues.push('是长期相伴的亲密羁绊，说话自然熟稔偏心，不必见外');
	} else if (st.id === 'romantic') {
		cues.push('说话比平时多半分柔和惦记和偏心小动作，但不油腻表白也不舞台腔');
	}
	if (rl.cue) cues.push(rl.cue);
	if (at.cue) cues.push(at.cue);
	if (Number(tension) >= 0.35 && st.group !== 'negative') {
		cues.push('近期有一点轻微摩擦未完全消退，语气稍微留半分余地');
	}
	const noteClean = String(customRelationNote ?? '').replace(/\s+/g, ' ').trim().slice(0, 64);
	if (noteClean) cues.push(`相处备注：${noteClean}`);
	return cues.join('；');
}
