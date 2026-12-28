/**
 * deep-learner.js —— L2 分层深度学习引擎（v4p 日/周深度复盘与跨频道反哺）。
 *
 * 分层职责：
 * - L1 (v41f / deepseek-flash)：日常实时群学习、黑话提炼、对话记忆消化、日常日记。
 * - L2 (v4p / deepseek-v4-pro)：每日 24h / 每周 7d 低峰深度学习，从真实多长度人类语料（短/中/长+神人反差）
 *   中提纯风格总纲与高保真口语范本，清洗 v41f 白天残留噪声，并用近期自身回复做红蓝自检纠偏，
 *   最后脱敏反哺群聊（v41f）与私聊（v4p）。
 */
import { exitHandoffFrom } from '../memory/chunker.js';
import { addNote, updateNote, mergeSources, guideSources, bindGuideSources, invalidateDerivedSources, setDeepNoteChatPolicy } from '../memory/notes.js';
import { getKv, setKv, withTransaction } from '../memory/db.js';
import { mayProjectEvent } from '../memory/projection.js';
import { bigramDice, isLiveEvent } from '../memory/store.js';
import { MemeWikiStore } from '../memory/memewiki.js';
import { dateKeyOf, isPeakBeijing, ROOMY_TOKENS } from '../models/router.js';
import { parseLlmJson } from '../models/llm-caller.js';
import { isCleanLearningLine, scoreFishStyle } from '../channels/fish-shield.js';
import { scoreSlop } from '../expression/slop-gate.js';
import { SOCIAL_SAMPLES_KV_KEY } from './social-feed.js';
import { blockedGroupIds, blockedGroupKeys, learningQqId } from './learning-sources.js';

// 单独撤销某条复盘授权时，不动原始聊天；来源仍在也不能在下一轮重新采入。
export function invalidateDeepLearningSources(db, { eventId, now = Date.now(), ...scope } = {}) {
	return withTransaction(db, () => {
		if (!eventId && scope.memoryId) {
			eventId = db.prepare('SELECT source_event_id FROM memory_atoms WHERE id = ?').get(scope.memoryId)?.source_event_id;
		}
		const event = eventId && db.prepare('SELECT owner_id FROM event_ledger WHERE id = ?').get(eventId);
		if (event) setKv(db, `companion:${JSON.stringify(event.owner_id)}:deep-skip:${eventId}`, true, now);
		return invalidateDerivedSources(db, { ...scope, eventId, now, deepOnly: true });
	});
}

function reviewable(db, row, now) {
	return !(row.role === 'user' && !row.channel_id.startsWith('group:') && exitHandoffFrom(row.content)) &&
		isLiveEvent(db, row, now) && mayProjectEvent(db, row.id, { now, group: row.channel_id.startsWith('group:') });
}

const EVENT_SOURCE = `SELECT e.id, e.role, e.channel_id, e.owner_id, e.content, e.created_at,
	p.created_at AS person_created, p.qq_uin FROM event_ledger e
	LEFT JOIN person p ON e.owner_id LIKE 'user:%' AND p.canonical_id = substr(e.owner_id, 6)
	LEFT JOIN kv revoked ON revoked.key = 'companion:' || json_quote(e.owner_id) || ':deep-skip:' || e.id
	WHERE revoked.key IS NULL`;

export const DEEP_SAMPLES_KV_KEY = 'learning.samples.deep';
export const DEEP_STYLE_KV_KEY = 'learning.deep.style_guide';
export const DEEP_EXPR_KV_KEY = 'learning.expr.deep';
export const DEEP_REPORTS_KV_KEY = 'learning.deep.reports';
export const DEEP_STATE_KV_KEY = 'learning.deep.state';

// 全局键只供复盘管理。聊天只用来源单一的成品，不能按最后一份总纲猜整个旧池的来源。
const localKey = gid => `learning.deep.local:${gid}`;
const personalKey = (owner, channel) => `learning.deep.local:private:${JSON.stringify([owner, channel])}`;
function singleGroup(refs) {
	return !refs?.privateChat && refs?.groupIds?.length === 1 ? refs.groupIds[0] : '';
}

function singlePerson(refs) {
	return refs?.privateChat && refs.groupIds?.length === 0 && refs.ownerIds?.length === 1 && refs.eventIds?.length
		? refs.ownerIds[0] : '';
}

function personalReviewKey(db, refs) {
	const owner = singlePerson(refs);
	if (!owner) return '';
	const sources = db.prepare(`SELECT channel_id, count(*) n FROM event_ledger WHERE owner_id = ?
		AND id IN (SELECT value FROM json_each(?)) GROUP BY channel_id`).all(owner, JSON.stringify(refs.eventIds));
	if (sources.length !== 1 || sources[0].n !== refs.eventIds.length) return '';
	const channel = sources[0].channel_id;
	if (channel.startsWith('private:')) return personalKey(owner, 'qq_private');
	return channel.startsWith('dsh:') ? personalKey(owner, 'dsh') : '';
}

export function localReview(db, groupId, { ownerId, channel } = {}) {
	if (!groupId && (!ownerId || !['qq_private', 'dsh'].includes(channel))) return null;
	const key = groupId ? localKey(groupId) : personalKey(ownerId, channel);
	const refs = guideSources(db, key);
	if (groupId ? singleGroup(refs) !== groupId : singlePerson(refs) !== ownerId) return null;
	return getKv(db, key);
}

// 复盘模型可能把别群的事件写进一个公认词的释义。公共含义只取随包词典精确词头，不读个人教学层。
function publicMeanings(terms) {
	const result = new Map();
	if (!terms.length) return result;
	const wiki = new MemeWikiStore();
	try {
		for (const { term } of terms) {
			const row = wiki.get(term);
			if (row?.title === term) result.set(term, String(row.usage || row.summary || '').trim().slice(0, 120));
		}
	} catch { /* 缺少本地词典时不提升到公共作用域 */ }
	finally { wiki.close(); }
	return result;
}

const MAX_DEEP_SAMPLES = 24;
const SAMPLE_TEXT_LIMIT = 160;
const PROMPT_EXPRESSION_LIMIT = 14;
const MAX_DEEP_EXPRESSIONS = 30;
const MAX_DEEP_REPORTS = 12;

const EXPR_META_PREFIX_RE = /^(?:(?:嘴硬|反问|自嘲|吐槽|调侃|夸张|迷糊|打赌|装傻)(?:[+＋/／](?:嘴硬|反问|自嘲|吐槽|调侃|夸张|迷糊|打赌|装傻|重复))?)[：:]\s*/;
const PRIVACY_LEAK_RE = /https?:\/\/|\b\d{6,13}\b|[@＠]\S/;
const VALID_EFFORTS = new Set(['max', 'high', 'medium', 'low', 'off']);

/** 计算时间戳对应北京时间（UTC+8）的 ISO-8601 周键 YYYY-Www。 */
export function isoWeekKeyOf(ts = Date.now()) {
	const bj = new Date(Number(ts) + 8 * 3600_000);
	const d = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()));
	const dayNum = d.getUTCDay() || 7;
	d.setUTCDate(d.getUTCDate() + 4 - dayNum);
	const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
	const weekNo = Math.ceil((((d - yearStart) / 86_400_000) + 1) / 7);
	return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function bjCalendarParts(ts = Date.now()) {
	const bj = new Date(Number(ts) + 8 * 3600_000);
	return {
		year: bj.getUTCFullYear(),
		month: bj.getUTCMonth() + 1,
		day: bj.getUTCDate(),
		dow: bj.getUTCDay(),
		hour: bj.getUTCHours(),
		dateKey: `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}-${String(bj.getUTCDate()).padStart(2, '0')}`
	};
}

function lengthBucket(text) {
	const len = [...String(text ?? '').trim()].length;
	if (len <= 14) return 'short';
	if (len <= 45) return 'medium';
	return 'long';
}

function isSafeDeepOutput(text, { minLen = 4, maxLen = 180, checkFishStyle = true } = {}) {
	const s = String(text ?? '').trim();
	if (!s) return false;
	const len = [...s].length;
	if (len < minLen || len > maxLen) return false;
	if (PRIVACY_LEAK_RE.test(s)) return false;
	if (!isCleanLearningLine(s).clean) return false;
	if (scoreSlop(s, { scene: 'casual_chat', userLength: 16 }).score > 0) return false;
	if (checkFishStyle && scoreFishStyle(s).score > 0) return false;
	return true;
}

function parseGroupIdFromChannel(channelId) {
	const cid = String(channelId ?? '');
	if (!cid.startsWith('group:')) return '';
	return cid.slice('group:'.length).trim();
}

function normalizeTextNorm(s) {
	return String(s ?? '').replace(/[\s，。！？、；："'“”‘’()（）\[\]【】~～!?,.;:\-]+/g, '').toLowerCase();
}

function buildStratifiedCorpus(candidates, { cap = 90 } = {}) {
	// 按短/中/长比例挑选，确保 v4p 看到真实的多长度分布（避免只剩短+短）
	const buckets = { short: [], medium: [], long: [] };
	const selected = [];
	const selectedNorms = [];
	const isDup = (txt) => {
		const norm = normalizeTextNorm(txt);
		if (!norm) return true;
		for (const prev of selectedNorms) {
			if (prev === norm) return true;
			if (bigramDice(prev, norm) >= 0.72) return true;
		}
		return false;
	};

	const sorted = [...candidates].sort((a, b) => {
		const va = a.verified ? 1 : 0;
		const vb = b.verified ? 1 : 0;
		if (vb !== va) return vb - va;
		return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
	});

	for (const item of sorted) {
		const b = lengthBucket(item.text);
		if (buckets[b].length < cap) buckets[b].push(item);
	}

	const quotas = {
		short: Math.max(4, Math.floor(cap * 0.30)),
		medium: Math.max(6, Math.floor(cap * 0.45)),
		long: Math.max(4, Math.floor(cap * 0.25))
	};

	for (const key of ['medium', 'long', 'short']) {
		let count = 0;
		for (const item of buckets[key]) {
			if (count >= quotas[key] || selected.length >= cap) break;
			if (isDup(item.text)) continue;
			selected.push(item);
			selectedNorms.push(normalizeTextNorm(item.text));
			count += 1;
		}
	}

	if (selected.length < cap) {
		for (const item of sorted) {
			if (selected.length >= cap) break;
			if (selected.includes(item) || isDup(item.text)) continue;
			selected.push(item);
			selectedNorms.push(normalizeTextNorm(item.text));
		}
	}

	return selected.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
}

function retainBalancedDeepSamples(samples, maxKeep = MAX_DEEP_SAMPLES) {
	if (samples.length <= maxKeep) return samples;
	const buckets = { short: [], medium: [], long: [] };
	for (const s of samples) {
		buckets[lengthBucket(s.text)].push(s);
	}
	const quota = {
		short: Math.floor(maxKeep * 0.30),
		medium: Math.floor(maxKeep * 0.42),
		long: Math.floor(maxKeep * 0.28)
	};
	const picked = [];
	const used = new Set();
	for (const b of ['medium', 'long', 'short']) {
		const arr = [...buckets[b]].sort((x, y) => (Number(y.at) || 0) - (Number(x.at) || 0));
		for (const item of arr.slice(0, quota[b])) {
			picked.push(item);
			used.add(item);
		}
	}
	if (picked.length < maxKeep) {
		const rest = samples.filter((x) => !used.has(x)).sort((x, y) => (Number(y.at) || 0) - (Number(x.at) || 0));
		for (const item of rest) {
			if (picked.length >= maxKeep) break;
			picked.push(item);
		}
	}
	return picked;
}

/** 构造 v4p 日/周深度学习复盘提示词（静态前缀在前利于缓存）。 */
export function buildDeepLearnPromptParts({
	period = 'daily',
	scopeLabel = '全群跨群脱敏总结',
	personaName = '小鱼',
	corpusLines = [],
	ownReplies = [],
	existingStyle = '',
	existingDeepStyle = '',
	existingExpressions = [],
	existingTerms = []
}) {
	const isWeekly = period === 'weekly';
	const systemPrompt = [
		`你是「${personaName || '小鱼'}」的后台深层语感导师与复盘分析器（L2）。`,
		'平时白天已由轻量模型做过流水摘要；你现在负责做更深一层的风格提纯、长短节奏校准与自我红蓝纠偏。',
		'请对照不同来源的口语片段与小鱼自己近期的回复，看人们何时接茬、改口、转弯或停住，别只统计流行词。',
		'未核验内容仅参考语气，不推定身份；评论或弹幕不是看过视频的证据。humanSamples 是匿名改写的语感原型，不是真人原话或亲身经历。',
		'',
		'输出严格合法的单个 JSON 对象，字段如下：',
		'{',
		'  "styleGuide": "一条不超过150字的全局脱敏口语总纲，重点写清真实说话该怎么把短/中/长句揉在一起（短掺中长/中长掺长）、以及偶发跳脱神人反差的分寸",',
		'  "groupStyle": "如果输入绑定了特定群，写一句不超过90字的该群氛围与节奏侧重，否则空字符串",',
		'  "cadenceNotes": ["2-4条关于人类长短混搭或吐槽接茬的具体观察"],',
		'  "humanSamples": ["8-14条高质量跨长度口语原型（短句2-4条、中长展开4-6条、带具体细节的长句/神人反差3-4条；必须彻底匿名脱敏，绝不含人名、QQ号、群号、链接或AI客服腔）"],',
		'  "refinedExpressions": [{ "situation": "具体聊天场景", "style": "自然可学的接话路数（不含动作标签前缀）" }],',
		'  "pruneExpressions": ["从既有白天表达里挑出空泛/重复/带AI味的垃圾关键词列表（最多8个，每项2-10字；没有则空数组）"],',
		'  "terms": [{ "term": "高价值流行词或群梗", "meaning": "一句话白话释义", "confidence": 0.78 }],',
		'  "selfCritique": {',
		'    "roboticHabits": ["从我方近期回复中揪出的2-4个呆板起手式、短+短复读或伪人习惯"],',
		'    "correctionAdvice": "一句具体可执行的改掉这些毛病的提醒"',
		'  },',
		`  "weeklyNote": "${isWeekly ? '一段120-260字的本周语感与交流复盘周记（纯干货洞察，不含私聊隐私）' : ''}"`,
		'}',
		'',
		'硬性约束：',
		'- 严格匿名脱敏，禁止在输出里出现具体群名、个人昵称、QQ号、网址或时间戳。',
		'- terms 只提取本次群聊、评论或弹幕中确实出现过的原词；私聊、旧词表和己方回复不能作为新证据。',
		'- humanSamples 绝不能写成“我认了/算你赢/我记下了/作为AI/建议您可以”等任何客服味或鱼八股句式。',
		'- 只返回合法 JSON，不要附加 Markdown 以外的多余解释。'
	].join('\n');

	const existingExprText = existingExpressions.length > 0
		? existingExpressions.slice(0, PROMPT_EXPRESSION_LIMIT).map((e) => `- ${e.situation} => ${e.style}`).join('\n')
		: '（暂无）';
	const existingTermText = existingTerms.length > 0
		? existingTerms.slice(0, 16).map((t) => `${t.term}(${t.meaning})`).join('、')
		: '（暂无）';
	const ownReplyText = ownReplies.length > 0
		? ownReplies.map((r, i) => `${i + 1}. ${r}`).join('\n')
		: '（本周期暂无己方回复记录）';
	const sourceLabel = item => String(item.groupId || '').startsWith('social:') ? '评论或弹幕'
		: item.sourceKind === 'dm' ? '桌面或授权私聊' : item.verified ? '群聊·已确认' : '群聊·未核验';
	const corpusText = corpusLines
		.map((item, i) => `${i + 1}. [${lengthBucket(item.text)}][${sourceLabel(item)}] ${item.text}`)
		.join('\n');

	const prompt = [
		`[复盘周期] ${isWeekly ? '每周完整深度学习 (7天)' : '每日深度反思学习 (24小时)'} | 作用域=${scopeLabel}`,
		`[既有全局总纲] ${existingDeepStyle || '（暂无）'}`,
		`[既有本群风格] ${existingStyle || '（暂无）'}`,
		`[已有热门黑话参考] ${existingTermText}`,
		`[白天轻量模型积累的表达样本(供去重/提纯/剔除低质)]\n${existingExprText}`,
		`[我方近期实际回复(红蓝自检找毛病用)]\n${ownReplyText}`,
		`[多来源口语片段(共${corpusLines.length}条)]\n${corpusText}`
	].join('\n\n');

	return { systemPrompt, prompt };
}

export class DeepLearner {
	constructor({
		db,
		slangStore = null,
		fishShield = null,
		pipeline = null,
		groupLearner = null,
		completeFn = null,
		router = null,
		getConfig,
		now = () => Date.now(),
		log = () => {}
	}) {
		this.db = db;
		this.slangStore = slangStore;
		this.fishShield = fishShield;
		this.pipeline = pipeline;
		this.groupLearner = groupLearner;
		this.completeFn = completeFn;
		this.router = router;
		this.getConfig = getConfig;
		if (db) setDeepNoteChatPolicy(db, () => {
			const cfg = getConfig?.()?.learning?.deepLearning;
			return cfg?.enabled !== false && cfg?.injectIntoChat !== false;
		});
		this.now = now;
		this.log = typeof log === 'function' ? log : () => {};
		this.running = false;
	}

	_cfg() {
		const raw = this.getConfig?.()?.learning?.deepLearning ?? {};
		const num = (v, d, lo, hi) => {
			const n = Number(v);
			return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d;
		};
		return {
			enabled: raw.enabled !== false,
			usePro: raw.usePro === true,
			effort: VALID_EFFORTS.has(raw.effort) ? raw.effort : 'high',
			dailyEnabled: raw.dailyEnabled !== false,
			weeklyEnabled: raw.weeklyEnabled !== false,
			dailyHour: num(raw.dailyHour, 22, 0, 23),
			weeklyDay: num(raw.weeklyDay, 0, 0, 6),
			preferOffPeak: raw.preferOffPeak !== false,
			minMessagesDaily: num(raw.minMessagesDaily, 15, 3, 500),
			minMessagesWeekly: num(raw.minMessagesWeekly, 40, 5, 2000),
			injectIntoChat: raw.injectIntoChat !== false
		};
	}

	_getState() {
		return getKv(this.db, DEEP_STATE_KV_KEY, {
			lastDailyDate: '',
			lastDailyAt: 0,
			lastWeeklyKey: '',
			lastWeeklyAt: 0,
			lastModel: '',
			lastEffort: '',
			lastError: '',
			totalDailyRuns: 0,
			totalWeeklyRuns: 0
		}) || {};
	}

	_saveState(patch, ts = this.now()) {
		const next = { ...this._getState(), ...patch };
		setKv(this.db, DEEP_STATE_KV_KEY, next, ts);
		return next;
	}

	/** 从 event_ledger 收集干净的多长度群友发言与近期我方回复。 */
	collectCorpus(options = {}) {
		return this.#collectCorpus(options).corpus;
	}

	#collectCorpus({ period = 'daily', groupId = '', nowTs = this.now() }) {
		const isWeekly = period === 'weekly';
		const windowMs = isWeekly ? 7 * 86_400_000 : 86_400_000;
		const sinceTs = Number(nowTs) - windowMs;
		const targetGroup = String(groupId || '').trim();
		const fullCfg = this.getConfig?.() ?? {};
		const wasEnabled = fullCfg.learning?.deepLearning?.enabled !== false;
		const blockedGroups = blockedGroupIds(fullCfg);
		if (blockedGroups.has(targetGroup)) {
			return { corpus: { totalCleanCount: 0, bucketCounts: { short: 0, medium: 0, long: 0 },
				corpusLines: [], ownReplies: [], existingStyle: '', existingDeepStyle: '', existingExpressions: [], existingTerms: [] } };
		}
		// 只复核真正进入提示的来源。账号不附在语料上，也不写入报告。
		const sources = new Map(), selected = new Map(), privatePairs = new Set(), guides = [];
		const pair = row => JSON.stringify([row.channel_id, row.owner_id]);
		const usedGroups = new Set(), usedUsers = new Set();
		let usedPrivate = false, hasDesktop = false;
		const useSource = (row, uid) => {
			selected.set(row.id, row);
			const channel = row.channel_id;
			if (row.role === 'user' && !channel.startsWith('group:')) privatePairs.add(pair(row));
			if (channel.startsWith('private:')) usedPrivate = true;
			if (channel.startsWith('dsh:')) hasDesktop = true;
			if (channel.startsWith('group:')) usedGroups.add(parseGroupIdFromChannel(channel));
			if (uid) usedUsers.add(uid);
		};
		const stillAllowed = () => {
			const cfg = this.getConfig?.() ?? {};
			if (usedPrivate && cfg.learning?.learnInPrivate !== true) return false;
			const blocked = blockedGroupIds(cfg);
			if ([...usedGroups].some(gid => blocked.has(gid)) || [...usedUsers].some(uid => this.fishShield?.isShielded?.(uid))) return false;
			if (wasEnabled && cfg.learning?.deepLearning?.enabled === false) return false;
			for (const { key, text, refs } of guides) {
				if (JSON.stringify(text) !== JSON.stringify(getKv(this.db, key)) || JSON.stringify(refs) !== JSON.stringify(guideSources(this.db, key))) return false;
			}
			// 同号重建、拒记替换、删任一侧的事件或软删原子，均不能沿用在途结果。
			const read = this.db.prepare(`${EVENT_SOURCE} AND e.id = ?`);
			for (const original of selected.values()) {
				const row = read.get(original.id);
				if (!row || Object.keys(original).some(k => row[k] !== original[k]) || !reviewable(this.db, row, this.now())) return false;
			}
			return true;
		};
		// 允许交流（包括高拟人 AI）不等于核验过的真人，优先级与群口语样本一致。
		const verifiedHuman = uid => Boolean(uid && this.fishShield?._isVerifiedHuman?.(uid));
		const dmFilter = fullCfg.learning?.learnInPrivate === true
			? "(channel_id LIKE 'dsh:%' OR channel_id LIKE 'private:%')"
			: "channel_id LIKE 'dsh:%'";

		const sqlFilter = targetGroup ? 'channel_id = ?' : "channel_id LIKE 'group:%' AND channel_id NOT IN (SELECT value FROM json_each(?))";
		const channelFilter = targetGroup ? `group:${targetGroup}` : blockedGroupKeys(blockedGroups);
		const groupRows = this.db.prepare(`
			${EVENT_SOURCE}
			AND e.role = ? AND ${sqlFilter} AND e.created_at >= ?
			ORDER BY e.created_at DESC
			LIMIT ?
		`);
		const userRows = groupRows.all('user', channelFilter, sinceTs, isWeekly ? 1400 : 800);

		const candidates = [];
		const bucketCounts = { short: 0, medium: 0, long: 0 };
		for (const row of userRows) {
			const gid = parseGroupIdFromChannel(row.channel_id);
			if (!gid || blockedGroups.has(gid) || !reviewable(this.db, row, nowTs)) continue;
			const uid = learningQqId(row);
			if (uid && this.fishShield?.isShielded?.(uid)) continue;
			const text = String(row.content ?? '').trim();
			const len = [...text].length;
			if (len < 4 || len > 200) continue;
			if (!isCleanLearningLine(text).clean) continue;
			if (scoreSlop(text, { scene: 'casual_chat', userLength: 16 }).score > 0) continue;
			if (scoreFishStyle(text).score > 0) continue;
			const bucket = lengthBucket(text);
			bucketCounts[bucket] += 1;
			const candidate = {
				groupId: gid,
				text,
				createdAt: Number(row.created_at) || 0,
				verified: verifiedHuman(uid)
			};
			candidates.push(candidate);
			sources.set(candidate, { row, uid });
		}

		// 无 QQ 群或群语料不足时，自动补充桌面端 / 私聊真人发言语料，防止仅桌面使用者永远停在 insufficient_corpus
		const minTarget = isWeekly ? this._cfg().minMessagesWeekly : this._cfg().minMessagesDaily;
		if (!targetGroup && candidates.length < minTarget) {
			try {
				const dmRows = this.db.prepare(`
					${EVENT_SOURCE}
					AND e.role = 'user' AND ${dmFilter} AND e.created_at >= ?
					ORDER BY e.created_at DESC
					LIMIT ?
				`).all(sinceTs, isWeekly ? 400 : 200);
				for (const row of dmRows) {
					if (!reviewable(this.db, row, nowTs)) continue;
					const desktop = row.channel_id.startsWith('dsh:');
					const uid = desktop ? '' : row.channel_id.slice('private:'.length);
					if (uid && this.fishShield?.isShielded?.(uid)) continue;
					const text = String(row.content ?? '').trim();
					const len = [...text].length;
					if (len < 4 || len > 200) continue;
					if (!isCleanLearningLine(text).clean) continue;
					if (scoreSlop(text, { scene: 'casual_chat', userLength: 16 }).score > 0) continue;
					if (scoreFishStyle(text).score > 0) continue;
					const bucket = lengthBucket(text);
					bucketCounts[bucket] += 1;
					const candidate = {
						groupId: 'dm:private',
						sourceKind: 'dm',
						text,
						createdAt: Number(row.created_at) || 0,
						verified: desktop || verifiedHuman(uid)
					};
					candidates.push(candidate);
					sources.set(candidate, { row, uid });
				}
			} catch { /* ignore */ }
		}

		// 将 B站/抖音刷网攒下的活人语料也按补充语料并入 v4p 深度学习池（全局复盘时最多补 16 条）
		if (!targetGroup) {
			try {
				const socialRaw = getKv(this.db, SOCIAL_SAMPLES_KV_KEY, []);
				if (Array.isArray(socialRaw)) {
					for (const sp of socialRaw.slice(0, 16)) {
						const st = String(sp?.text ?? '').trim();
						if (!st || !isSafeDeepOutput(st, { minLen: 6, maxLen: 160 })) continue;
						bucketCounts[lengthBucket(st)] += 1;
						candidates.push({
							groupId: sp?.platform === 'douyin' ? 'social:douyin' : 'social:bilibili',
							text: st,
							createdAt: Number(sp?.at) || nowTs,
							verified: false
						});
					}
				}
			} catch { /* ignore */ }
		}

		const cap = isWeekly ? 180 : 90;
		const corpusLines = buildStratifiedCorpus(candidates, { cap });
		for (const item of corpusLines) {
			const source = sources.get(item);
			if (source) useSource(source.row, source.uid);
		}

		const ownReplies = [];
		const collectReplies = rows => {
			for (const row of rows) {
				if (!row.channel_id.startsWith('group:') && !privatePairs.has(pair(row))) continue;
				if (!reviewable(this.db, row, nowTs)) continue;
				const text = String(row.content ?? '').trim();
				if (text === '[本轮不记忆]' || /^\[表情包[:：].*\]$/u.test(text) || [...text].length < 4 || [...text].length > 180) continue;
				const uid = row.channel_id.startsWith('private:') ? row.channel_id.slice(8) : learningQqId(row);
				if (uid && this.fishShield?.isShielded?.(uid)) continue;
				useSource(row, uid);
				ownReplies.push(text);
				if (ownReplies.length >= (isWeekly ? 40 : 24)) break;
			}
		};
		collectReplies(groupRows.all('assistant', channelFilter, sinceTs, isWeekly ? 50 : 30));
		if (!targetGroup && privatePairs.size && !ownReplies.length) {
			collectReplies(this.db.prepare(`
				${EVENT_SOURCE}
				AND e.role = 'assistant' AND ${dmFilter} AND e.created_at >= ?
				ORDER BY e.created_at DESC
				LIMIT ?
			`).all(sinceTs, isWeekly ? 40 : 24));
		}
		ownReplies.reverse();

		// 总纲也会作为下一轮输入，继承它的依赖；超出预算后改从新语料独立生成，不能截断引用再沿用正文。
		const priorGuide = key => {
			const text = getKv(this.db, key);
			if (!text) return '';
			const refs = guideSources(this.db, key);
			if (targetGroup && (refs || key === localKey(targetGroup)) && singleGroup(refs) !== targetGroup) return '';
			if (key === DEEP_STYLE_KV_KEY && !refs) return '';
			if (refs?.eventIds?.length > 2048 || refs?.groupIds?.some(g => blockedGroups.has(g)) ||
				(refs?.privateChat && fullCfg.learning?.learnInPrivate !== true)) return '';
			if (refs?.privateChat) usedPrivate = true;
			for (const gid of refs?.groupIds ?? []) usedGroups.add(gid);
			guides.push({ key, text, refs });
			return String(key.startsWith('learning.deep.local:') ? text.styleGuide || '' : text);
		};
		// 只有显式全局复盘才能读上一次的混合总纲；继承全部上游依赖，不向单群降级。
		const existingDeepStyle = priorGuide(targetGroup ? localKey(targetGroup) : DEEP_STYLE_KV_KEY);
		const existingStyle = targetGroup ? priorGuide(`learning.style.group:${targetGroup}`) : '';
		const existingExpressions = [];
		try {
			const exprKey = targetGroup ? `learning.expr.group:${targetGroup}` : DEEP_EXPR_KV_KEY;
			// 全局旧表达池没有逐条来源，不能进入下一份可能属于单群的复盘。
			const primary = targetGroup ? getKv(this.db, exprKey, []) : [];
			if (Array.isArray(primary)) existingExpressions.push(...primary.filter(e => e?.source !== 'v4p_deep'));
			if (!targetGroup) {
				const rows = this.db.prepare(`SELECT key, value FROM kv WHERE key LIKE 'learning.expr.group:%'
					AND key NOT IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC LIMIT 4`)
					.all(blockedGroupKeys(blockedGroups, 'learning.expr.'));
				for (const r of rows) {
					try {
						const arr = JSON.parse(String(r.value || '[]'));
						if (!Array.isArray(arr) || !arr.length) continue;
						const gid = r.key.slice('learning.expr.group:'.length);
						const items = arr.filter(e => e?.source !== 'v4p_deep').slice(0, 5);
						if (items.length && existingExpressions.length < PROMPT_EXPRESSION_LIMIT) {
							usedGroups.add(gid);
							existingExpressions.push(...items);
						}
					} catch { /* ignore */ }
				}
			}
		} catch { /* ignore */ }

		let existingTerms = [];
		try {
			existingTerms = this.slangStore?.listScoped?.({
				scope: targetGroup ? `group:${targetGroup}` : 'global',
				limit: 16
			}) ?? [];
		} catch { existingTerms = []; }

		const corpus = {
			totalCleanCount: candidates.length,
			bucketCounts,
			corpusLines,
			ownReplies,
			existingStyle,
			existingDeepStyle,
			existingExpressions: existingExpressions.slice(0, 16),
			existingTerms
		};
		const sourceRefs = mergeSources(...guides.map(g => g.refs), {
			privateChat: usedPrivate || hasDesktop, ownerIds: [...selected.values()].map(row => row.owner_id), eventIds: [...selected.keys()], groupIds: [...usedGroups]
		});
		return { corpus, stillAllowed, sourceRefs };
	}

	_mergeSamples(newLines, ts = this.now(), originals = new Set(), batch = false) {
		const existing = batch ? [] : getKv(this.db, DEEP_SAMPLES_KV_KEY, []);
		const merged = Array.isArray(existing)
			? existing.filter((s) => s?.text && isSafeDeepOutput(s.text, { minLen: 4, maxLen: SAMPLE_TEXT_LIMIT }))
			: [];
		let added = 0;
		for (const raw of Array.isArray(newLines) ? newLines : []) {
			if (typeof raw !== 'string' || originals.has(normalizeTextNorm(raw))) continue;
			const text = raw.trim().slice(0, SAMPLE_TEXT_LIMIT);
			if (!isSafeDeepOutput(text, { minLen: 4, maxLen: SAMPLE_TEXT_LIMIT })) continue;
			const norm = normalizeTextNorm(text);
			if (!norm || originals.has(norm)) continue;
			const dup = merged.some((m) => {
				const mn = normalizeTextNorm(m.text);
				return mn === norm || bigramDice(mn, norm) >= 0.65;
			});
			if (dup) continue;
			merged.push({ text, bucket: lengthBucket(text), at: ts });
			added += 1;
		}
		const retained = retainBalancedDeepSamples(merged, MAX_DEEP_SAMPLES);
		if (batch) return retained;
		setKv(this.db, DEEP_SAMPLES_KV_KEY, retained, ts);
		return { added, total: retained.length };
	}

	_mergeExpressions(exprKey, refinedList, ts = this.now()) {
		const cur = exprKey ? getKv(this.db, exprKey, []) : [];
		const arr = Array.isArray(cur) ? cur : [];
		let added = 0;
		for (const item of Array.isArray(refinedList) ? refinedList : []) {
			const situation = String(item?.situation ?? '').trim().slice(0, 60);
			const style = String(item?.style ?? '').replace(EXPR_META_PREFIX_RE, '').trim().slice(0, 90);
			if (!situation || !style) continue;
			if (!isSafeDeepOutput(`${situation} ${style}`, { minLen: 6, maxLen: 160 })) continue;
			const normSt = normalizeTextNorm(style);
			const hit = arr.find((x) => {
				const sameSit = normalizeTextNorm(x.situation) === normalizeTextNorm(situation);
				const simStyle = bigramDice(normalizeTextNorm(x.style), normSt) >= 0.65;
				return sameSit || simStyle;
			});
			if (hit) {
				hit.count = Math.min(99, (Number(hit.count) || 1) + 1);
				hit.updatedAt = ts;
			} else {
				arr.unshift({ id: `deep_${ts}_${added}`, situation, style, count: 2, source: 'v4p_deep', updatedAt: ts });
				added += 1;
			}
		}
		const trimmed = arr
			.sort((a, b) => (Number(b.count) || 1) - (Number(a.count) || 1) || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
			.slice(0, MAX_DEEP_EXPRESSIONS);
		if (!exprKey) return trimmed;
		setKv(this.db, exprKey, trimmed, ts);
		return added;
	}

	_pruneExpressions(keywords, { groupId = '', ts = this.now() } = {}) {
		const cleanKeys = (Array.isArray(keywords) ? keywords : [])
			.map((k) => String(k ?? '').trim())
			.filter((k) => [...k].length >= 3 && [...k].length <= 20);
		if (cleanKeys.length === 0) return 0;

		const blocked = blockedGroupIds(this.getConfig?.());
		if (blocked.has(groupId)) return 0;
		const targetKeys = groupId
			? [`learning.expr.group:${groupId}`]
			: [
				DEEP_EXPR_KV_KEY,
				...this.db.prepare(`SELECT key FROM kv WHERE key LIKE 'learning.expr.group:%'
					AND key NOT IN (SELECT value FROM json_each(?))`).all(blockedGroupKeys(blocked, 'learning.expr.')).map(r => r.key)
			];

		let removed = 0;
		for (const kvKey of targetKeys) {
			const arr = getKv(this.db, kvKey, []);
			if (!Array.isArray(arr) || arr.length === 0) continue;
			const next = arr.filter((e) => {
				const hay = `${e?.situation || ''} ${e?.style || ''}`;
				const hit = cleanKeys.some((kw) => hay.includes(kw));
				if (hit) removed += 1;
				return !hit;
			});
			if (next.length !== arr.length) {
				setKv(this.db, kvKey, next, ts);
			}
		}
		return removed;
	}

	_upsertWeeklyNote(weekKey, bodyText, ts = this.now(), sources) {
		const clean = String(bodyText ?? '').trim().slice(0, 1200);
		if ([...clean].length < 20) return null;
		const title = `深度复盘周记 · ${weekKey}`;
		const tags = `deep_learn,weekly,${weekKey}`;
		const existing = this.db.prepare(`
			SELECT id, revision FROM memory_notes
			WHERE owner_id = 'user:master' AND archived = 0 AND (tags LIKE ? OR title = ?)
			ORDER BY updated_at DESC LIMIT 1
		`).get(`%deep_learn,weekly,${weekKey}%`, title);
		if (existing) {
			updateNote(this.db, {
				id: existing.id,
				title,
				summary: clean.slice(0, 90),
				tags,
				body: clean, sources,
				expectedRevision: existing.revision,
				now: ts
			});
			return { id: existing.id, updated: true };
		}
		const created = addNote(this.db, {
			ownerId: 'user:master',
			scope: 'private',
			title,
			summary: clean.slice(0, 90),
			tags,
			body: clean, sources,
			now: ts
		});
		return { id: created.id, updated: false };
	}

	/** 执行一次日或周 v4p 深度学习复盘。 */
	async runDeepLearn({ period = 'daily', groupId = '', force = false, trigger = 'manual' } = {}) {
		if (this.running) {
			return { ok: false, skipped: true, reason: 'already_running' };
		}
		if (typeof this.completeFn !== 'function') {
			return { ok: false, skipped: true, reason: 'llm_unavailable' };
		}
		const cfg = this._cfg();
		const normPeriod = period === 'weekly' ? 'weekly' : 'daily';
		const targetGroup = String(groupId || '').trim();
		const nowTs = this.now();
		const minRequired = force
			? 3
			: (normPeriod === 'weekly' ? cfg.minMessagesWeekly : cfg.minMessagesDaily);

		let pendingSources;
		const cancelled = { ok: true, skipped: true, reason: 'source_changed', period: normPeriod };
		this.running = true;
		try {
			const { corpus, stillAllowed, sourceRefs } = this.#collectCorpus({ period: normPeriod, groupId: targetGroup, nowTs });
			if (corpus.corpusLines.length < minRequired) {
				return {
					ok: true,
					skipped: true,
					reason: 'insufficient_corpus',
					period: normPeriod,
					count: corpus.corpusLines.length,
					minRequired
				};
			}

			const modelsCfg = this.getConfig?.()?.models ?? {};
			const privateModel = modelsCfg.privateModel || 'deepseek-flash';
			const flashModel = modelsCfg.flashModel || 'deepseek-flash';
			const proTarget = privateModel !== flashModel ? privateModel : 'deepseek-v4-pro';
			const route = this.router?.selectRoute?.({ taskType: 'deep_learn', channel: 'dsh' }) ?? {
				provider: 'deepseek',
				model: cfg.usePro ? proTarget : flashModel,
				reasoningEffort: cfg.effort,
				temperature: 0.35,
				maxTokens: ROOMY_TOKENS
			};

			const personaName = this.getConfig?.()?.persona?.name || '小鱼';
			const scopeLabel = targetGroup ? '指定群' : '全群跨群脱敏总结';
			const { systemPrompt, prompt } = buildDeepLearnPromptParts({
				period: normPeriod,
				scopeLabel,
				personaName,
				corpusLines: corpus.corpusLines,
				ownReplies: corpus.ownReplies,
				existingStyle: corpus.existingStyle,
				existingDeepStyle: corpus.existingDeepStyle,
				existingExpressions: corpus.existingExpressions,
				existingTerms: corpus.existingTerms
			});

			pendingSources = stillAllowed;
			const res = await this.completeFn({
				route,
				systemPrompt,
				prompt,
				taskType: 'deep_learn',
				maxTokens: Math.max(Number(route.maxTokens) || ROOMY_TOKENS, ROOMY_TOKENS),
				temperature: route.temperature ?? 0.35,
				reasoningEffort: route.reasoningEffort || cfg.effort,
				timeoutMs: normPeriod === 'weekly' ? 150_000 : 120_000
			});

			// 总纲、改写和周记无法按原句拆分，任一实际来源被撤销就放弃整轮结果。
			pendingSources = null;
			return withTransaction(this.db, () => {
				if (!stillAllowed()) return cancelled;
				return this.#persist({ res, route, normPeriod, nowTs, targetGroup, trigger, corpus, sourceRefs, cfg });
			});
		} catch (err) {
			if (pendingSources && !pendingSources()) return cancelled;
			const msg = String(err?.message ?? err).slice(0, 200);
			const errTs = this.now();
			this._saveState({ lastError: msg, lastErrorAt: errTs }, errTs);
			return { ok: false, period: normPeriod, error: msg };
		} finally {
			this.running = false;
		}
	}

	#persist({ res, route, normPeriod, nowTs, targetGroup, trigger, corpus, sourceRefs, cfg }) {
		const parsed = res?.ok !== false ? parseLlmJson(res?.text ?? res) : null;
		if (!parsed) {
			const errMsg = res?.error || 'deep_learn_parse_failed';
			this._saveState({ lastError: errMsg, lastErrorAt: nowTs, lastModel: route.model, lastEffort: route.reasoningEffort }, nowTs);
			this.log('warn', `[fish-core] ${route.model} ${normPeriod} 深度学习失败: ${errMsg}`);
			return { ok: false, period: normPeriod, model: route.model, error: errMsg };
		}

		const ts = this.now();
		let styleUpdated = false;
		const rawStyleGuide = String(parsed.styleGuide ?? '').trim().slice(0, 220);
		if (rawStyleGuide && isSafeDeepOutput(rawStyleGuide, { minLen: 8, maxLen: 220, checkFishStyle: false })) {
			setKv(this.db, DEEP_STYLE_KV_KEY, rawStyleGuide, ts);
			bindGuideSources(this.db, DEEP_STYLE_KV_KEY, sourceRefs, ts);
			styleUpdated = true;
		}
		if (targetGroup) {
			const rawGrpStyle = String(parsed.groupStyle ?? '').trim().slice(0, 140);
			if (rawGrpStyle && isSafeDeepOutput(rawGrpStyle, { minLen: 6, maxLen: 140, checkFishStyle: false })) {
				setKv(this.db, `learning.style.group:${targetGroup}`, rawGrpStyle, ts);
				bindGuideSources(this.db, `learning.style.group:${targetGroup}`, sourceRefs, ts);
			}
		}

		// 按完整输入和实际存储长度各核对一次，避免长原句截短后被当作匿名改写。
		const originals = new Set();
		for (const text of [...corpus.corpusLines.map(item => item.text), ...corpus.ownReplies]) {
			originals.add(normalizeTextNorm(text));
			if (text.length > SAMPLE_TEXT_LIMIT) originals.add(normalizeTextNorm(text.slice(0, SAMPLE_TEXT_LIMIT)));
		}
		const sampleStat = this._mergeSamples(parsed.humanSamples, ts, originals);
		const gid = singleGroup(sourceRefs);
		const key = gid ? localKey(gid) : personalReviewKey(this.db, sourceRefs);
		if (key) {
			setKv(this.db, key, {
				styleGuide: styleUpdated ? rawStyleGuide : '',
				samples: this._mergeSamples(parsed.humanSamples, ts, originals, true),
				expressions: this._mergeExpressions(null, parsed.refinedExpressions, ts)
			}, ts);
			bindGuideSources(this.db, key, sourceRefs, ts);
		}
		const exprTargetKey = targetGroup ? `learning.expr.group:${targetGroup}` : DEEP_EXPR_KV_KEY;
		const prunedExpressions = this._pruneExpressions(parsed.pruneExpressions, { groupId: targetGroup, ts });
		const expressionsAdded = this._mergeExpressions(exprTargetKey, parsed.refinedExpressions, ts);

		let termsLearned = 0;
		const evidence = corpus.corpusLines.filter(item => item.sourceKind !== 'dm');
		const candidates = (Array.isArray(parsed.terms) ? parsed.terms.slice(0, 10) : [])
			.map(t => ({ term: String(t?.term ?? '').trim(), meaning: String(t?.meaning ?? '').trim(), confidence: t?.confidence }))
			.filter(t => t.term && t.meaning && evidence.some(item => item.text.includes(t.term)));
		const publicTerms = !targetGroup && this.getConfig?.()?.memewiki?.enabled !== false ? publicMeanings(candidates) : new Map();
		const seenTerms = new Set();
		for (const t of candidates) {
			const { term } = t;
			if (seenTerms.has(term)) continue;
			const canonical = publicTerms.get(term);
			if (!canonical && !gid) continue;
			const meaning = canonical || t.meaning;
			const termScope = canonical ? 'global' : `group:${gid}`;
			if (PRIVACY_LEAK_RE.test(`${term} ${meaning}`) || !isCleanLearningLine(`${term} ${meaning}`).clean) continue;
			seenTerms.add(term);
			const out = this.slangStore?.learn?.({
				scope: termScope,
				term,
				meaning,
				confidence: Math.max(0.55, Math.min(0.95, Number(t?.confidence) || 0.78))
			});
			if (out?.ok) termsLearned += 1;
		}

		const rawCritique = parsed.selfCritique && typeof parsed.selfCritique === 'object' ? parsed.selfCritique : {};
		const roboticHabits = (Array.isArray(rawCritique.roboticHabits) ? rawCritique.roboticHabits : [])
			.map((h) => String(h ?? '').trim().slice(0, 24))
			.filter((h) => [...h].length >= 2 && !PRIVACY_LEAK_RE.test(h))
			.slice(0, 5);
		const correctionAdvice = String(rawCritique.correctionAdvice ?? '').trim().slice(0, 160);

		if (this.pipeline && typeof this.pipeline._recordSelfCliche === 'function') {
			for (const habit of roboticHabits) {
				const tag = `deep:${normalizeTextNorm(habit).slice(0, 12) || habit.slice(0, 10)}`;
				this.pipeline._recordSelfCliche(tag, habit, { ttlMs: 3 * 86_400_000 });
				this.pipeline._recordSelfCliche(tag, habit, { ttlMs: 3 * 86_400_000 }); // 触发 >=2 阈值，3天内温和提示避开
			}
		}

		const bj = bjCalendarParts(ts);
		const weekKey = isoWeekKeyOf(ts);
		let weeklyNoteId = '';
		if (normPeriod === 'weekly') {
			const noteRes = this._upsertWeeklyNote(weekKey, parsed.weeklyNote, ts, sourceRefs);
			weeklyNoteId = noteRes?.id || '';
		}

		const cadenceNotes = (Array.isArray(parsed.cadenceNotes) ? parsed.cadenceNotes : [])
			.map((x) => String(x ?? '').trim().slice(0, 100))
			.filter(Boolean)
			.slice(0, 4);

		const report = {
			id: `dl_${ts}`,
			at: ts,
			period: normPeriod,
			trigger,
			groupId: targetGroup || 'global',
			model: res?.model || route.model,
			reasoningEffort: route.reasoningEffort || cfg.effort,
			corpusCount: corpus.corpusLines.length,
			ownRepliesCount: corpus.ownReplies.length,
			bucketCounts: corpus.bucketCounts,
			styleUpdated,
			samplesAdded: sampleStat.added,
			samplesTotal: sampleStat.total,
			expressionsAdded,
			prunedExpressions,
			termsLearned,
			cadenceNotes,
			roboticHabits,
			correctionAdvice,
			weeklyNoteId
		};

		const prevReports = getKv(this.db, DEEP_REPORTS_KV_KEY, []);
		const nextReports = [report, ...(Array.isArray(prevReports) ? prevReports : [])].slice(0, MAX_DEEP_REPORTS);
		setKv(this.db, DEEP_REPORTS_KV_KEY, nextReports, ts);

		const prevState = this._getState();
		const statePatch = {
			lastModel: report.model,
			lastEffort: report.reasoningEffort,
			lastError: '',
			lastRunAt: ts,
			lastPeriod: normPeriod
		};
		if (normPeriod === 'daily') {
			statePatch.lastDailyDate = bj.dateKey;
			statePatch.lastDailyAt = ts;
			statePatch.totalDailyRuns = (Number(prevState.totalDailyRuns) || 0) + 1;
		} else {
			statePatch.lastWeeklyKey = weekKey;
			statePatch.lastWeeklyAt = ts;
			statePatch.totalWeeklyRuns = (Number(prevState.totalWeeklyRuns) || 0) + 1;
		}
		this._saveState(statePatch, ts);

		this.log(
			'info',
			`[fish-core] L2 ${normPeriod === 'weekly' ? '周度' : '每日'}深度学习完成 (${report.model}/${report.reasoningEffort})：语料=${report.corpusCount} 样本+${report.samplesAdded}(共${report.samplesTotal}) 表达+${report.expressionsAdded}/清理${report.prunedExpressions} 自检纠偏=${roboticHabits.length}项`
		);
		return { ok: true, report };
	}

	/** 后台周期检查：按谷价优先与日/周计划自动触发深度学习。 */
	async tickIfDue({ now = this.now() } = {}) {
		const cfg = this._cfg();
		if (!cfg.enabled || this.running) {
			return { ok: true, skipped: true, reason: cfg.enabled ? 'running' : 'disabled' };
		}
		if (cfg.preferOffPeak && isPeakBeijing(now)) {
			return { ok: true, skipped: true, reason: 'peak_hours_deferred' };
		}

		const bj = bjCalendarParts(now);
		const weekKey = isoWeekKeyOf(now);
		const state = this._getState();
		if (Number(state.lastErrorAt) > 0 && now - Number(state.lastErrorAt) < 2 * 3600_000) {
			return { ok: true, skipped: true, reason: 'error_cooldown' };
		}
		const weeklyOverdue = Number(state.lastWeeklyAt) > 0 && (now - Number(state.lastWeeklyAt) >= 7 * 86_400_000);
		const dueWeekly = cfg.weeklyEnabled && state.lastWeeklyKey !== weekKey && (
			(bj.dow === cfg.weeklyDay && bj.hour >= cfg.dailyHour) || weeklyOverdue
		);
		if (dueWeekly) {
			return await this.runDeepLearn({ period: 'weekly', force: false, trigger: 'auto_weekly' });
		}

		const dueDaily = cfg.dailyEnabled && state.lastDailyDate !== bj.dateKey && bj.hour >= cfg.dailyHour;
		if (dueDaily) {
			return await this.runDeepLearn({ period: 'daily', force: false, trigger: 'auto_daily' });
		}

		return { ok: true, skipped: true, reason: 'not_due' };
	}

	/** 启动补跑：若昨日未曾跑完日度深度学习且当前非高峰，安全补执行一次。 */
	async catchUpMissedNightly({ nowTs = this.now() } = {}) {
		const cfg = this._cfg();
		if (!cfg.enabled || !cfg.dailyEnabled || this.running) {
			return { ok: true, skipped: true, reason: 'disabled_or_running' };
		}
		if (cfg.preferOffPeak && isPeakBeijing(nowTs)) {
			return { ok: true, skipped: true, reason: 'peak_hours_deferred' };
		}
		const state = this._getState();
		const yesterdayKey = dateKeyOf(Number(nowTs) - 86_400_000);
		if (state.lastDailyDate && state.lastDailyDate >= yesterdayKey) {
			return { ok: true, skipped: true, reason: 'already_caught_up' };
		}
		return await this.runDeepLearn({ period: 'daily', force: false, trigger: 'startup_catchup' });
	}

	getStatus() {
		const cfg = this._cfg();
		const modelsCfg = this.getConfig?.()?.models ?? {};
		const samples = getKv(this.db, DEEP_SAMPLES_KV_KEY, []);
		const deepExprs = getKv(this.db, DEEP_EXPR_KV_KEY, []);
		const reports = getKv(this.db, DEEP_REPORTS_KV_KEY, []);
		const styleGuide = String(getKv(this.db, DEEP_STYLE_KV_KEY, '') || '');
		const nowTs = this.now();
		return {
			enabled: cfg.enabled,
			config: cfg,
			running: this.running,
			isPeakNow: isPeakBeijing(nowTs),
			todayDate: dateKeyOf(nowTs),
			weekKey: isoWeekKeyOf(nowTs),
			state: this._getState(),
			styleGuide,
			samplesCount: Array.isArray(samples) ? samples.length : 0,
			samplesPreview: Array.isArray(samples) ? samples.slice(0, 8) : [],
			deepExpressionsCount: Array.isArray(deepExprs) ? deepExprs.length : 0,
			reports: Array.isArray(reports) ? reports : [],
			modelSplit: (() => {
				const privateModel = modelsCfg.privateModel || 'deepseek-flash';
				const flashModel = modelsCfg.flashModel || 'deepseek-flash';
				const proTarget = privateModel !== flashModel ? privateModel : 'deepseek-v4-pro';
				return {
					privateChat: privateModel,
					groupChat: modelsCfg.useProInGroup ? privateModel : flashModel,
					routineSummary: flashModel,
					deepLearning: cfg.usePro ? proTarget : flashModel
				};
			})()
		};
	}
}
