/**
 * deep-learner.js —— L2 分层深度学习引擎（v4p 日/周深度复盘与跨频道反哺）。
 *
 * 分层职责：
 * - L1 (v41f / deepseek-flash)：日常实时群学习、黑话提炼、对话记忆消化、日常日记。
 * - L2 (v4p / deepseek-v4-pro)：每日 24h / 每周 7d 低峰深度学习，从真实多长度人类语料（短/中/长+神人反差）
 *   中提纯风格总纲与高保真口语范本，清洗 v41f 白天残留噪声，并用近期自身回复做红蓝自检纠偏，
 *   最后脱敏反哺群聊（v41f）与私聊（v4p）。
 */
import { addNote, updateNote } from '../memory/notes.js';
import { getKv, setKv } from '../memory/db.js';
import { bigramDice } from '../memory/store.js';
import { dateKeyOf, isPeakBeijing, ROOMY_TOKENS } from '../models/router.js';
import { parseLlmJson } from '../models/llm-caller.js';
import { isCleanLearningLine, scoreFishStyle } from '../channels/fish-shield.js';
import { scoreSlop } from '../expression/slop-gate.js';
import { SOCIAL_SAMPLES_KV_KEY } from './social-feed.js';

export const DEEP_SAMPLES_KV_KEY = 'learning.samples.deep';
export const DEEP_STYLE_KV_KEY = 'learning.deep.style_guide';
export const DEEP_EXPR_KV_KEY = 'learning.expr.deep';
export const DEEP_REPORTS_KV_KEY = 'learning.deep.reports';
export const DEEP_STATE_KV_KEY = 'learning.deep.state';

const MAX_DEEP_SAMPLES = 24;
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

function extractUidFromOwner(ownerId) {
	const raw = String(ownerId ?? '').trim();
	if (!raw) return '';
	const m = raw.match(/(\d{5,13})/);
	return m ? m[1] : raw.replace(/^(?:user:|qq:)/i, '');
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
		'请仔细观察两份材料：1) 近期群聊中真正自然鲜活的多长度人类发言（涵盖短句、中长展开、长吐槽以及突发的“神人”跳脱接梗）；2) 小鱼自己近期发出的回复。',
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
		'- humanSamples 绝不能写成“我认了/算你赢/我记下了/作为AI/建议您可以”等任何客服味或鱼八股句式。',
		'- 只返回合法 JSON，不要附加 Markdown 以外的多余解释。'
	].join('\n');

	const existingExprText = existingExpressions.length > 0
		? existingExpressions.slice(0, 14).map((e) => `- ${e.situation} => ${e.style}`).join('\n')
		: '（暂无）';
	const existingTermText = existingTerms.length > 0
		? existingTerms.slice(0, 16).map((t) => `${t.term}(${t.meaning})`).join('、')
		: '（暂无）';
	const ownReplyText = ownReplies.length > 0
		? ownReplies.map((r, i) => `${i + 1}. ${r}`).join('\n')
		: '（本周期暂无己方回复记录）';
	const corpusText = corpusLines
		.map((item, i) => `${i + 1}. [${lengthBucket(item.text)}] ${item.text}`)
		.join('\n');

	const prompt = [
		`[复盘周期] ${isWeekly ? '每周完整深度学习 (7天)' : '每日深度反思学习 (24小时)'} | 作用域=${scopeLabel}`,
		`[既有全局总纲] ${existingDeepStyle || '（暂无）'}`,
		`[既有本群风格] ${existingStyle || '（暂无）'}`,
		`[已有热门黑话参考] ${existingTermText}`,
		`[白天轻量模型积累的表达样本(供去重/提纯/剔除低质)]\n${existingExprText}`,
		`[我方近期实际回复(红蓝自检找毛病用)]\n${ownReplyText}`,
		`[精选多长度群聊人类发言(共${corpusLines.length}条)]\n${corpusText}`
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
			usePro: raw.usePro !== false,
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
	collectCorpus({ period = 'daily', groupId = '', nowTs = this.now() } = {}) {
		const isWeekly = period === 'weekly';
		const windowMs = isWeekly ? 7 * 86_400_000 : 86_400_000;
		const sinceTs = Number(nowTs) - windowMs;
		const targetGroup = String(groupId || '').trim();
		const fullCfg = this.getConfig?.() ?? {};
		const blockedGroups = new Set(
			(Array.isArray(fullCfg.qq?.groupBlockList) ? fullCfg.qq.groupBlockList : []).map((g) => String(g).trim())
		);
		const verifiedWhitelist = new Set();
		try {
			for (const e of this.fishShield?.listEntries?.() ?? []) {
				if (e?.status === 'whitelisted') verifiedWhitelist.add(String(e.user_id));
			}
		} catch { /* ignore */ }

		const sqlFilter = targetGroup ? 'channel_id = ?' : "channel_id LIKE 'group:%'";
		const params = targetGroup ? [`group:${targetGroup}`, sinceTs, isWeekly ? 1400 : 800] : [sinceTs, isWeekly ? 1400 : 800];
		const userRows = this.db.prepare(`
			SELECT channel_id, owner_id, content, created_at
			FROM event_ledger
			WHERE role = 'user' AND ${sqlFilter} AND created_at >= ?
			ORDER BY created_at DESC
			LIMIT ?
		`).all(...params);

		const candidates = [];
		const bucketCounts = { short: 0, medium: 0, long: 0 };
		for (const row of userRows) {
			const gid = parseGroupIdFromChannel(row.channel_id);
			if (!gid || blockedGroups.has(gid)) continue;
			const uid = extractUidFromOwner(row.owner_id);
			if (uid && this.fishShield?.isShielded?.(uid)) continue;
			const text = String(row.content ?? '').trim();
			const len = [...text].length;
			if (len < 4 || len > 200) continue;
			if (!isCleanLearningLine(text).clean) continue;
			if (scoreSlop(text, { scene: 'casual_chat', userLength: 16 }).score > 0) continue;
			if (scoreFishStyle(text).score > 0) continue;
			const bucket = lengthBucket(text);
			bucketCounts[bucket] += 1;
			candidates.push({
				groupId: gid,
				text,
				createdAt: Number(row.created_at) || 0,
				verified: Boolean(uid && verifiedWhitelist.has(uid))
			});
		}

		// 无 QQ 群或群语料不足时，自动补充桌面端 / 私聊真人发言语料，防止仅桌面使用者永远停在 insufficient_corpus
		const minTarget = isWeekly ? this._cfg().minMessagesWeekly : this._cfg().minMessagesDaily;
		if (!targetGroup && candidates.length < minTarget) {
			try {
				const dmRows = this.db.prepare(`
					SELECT channel_id, owner_id, content, created_at
					FROM event_ledger
					WHERE role = 'user' AND (channel_id LIKE 'dsh:%' OR channel_id LIKE 'private:%') AND created_at >= ?
					ORDER BY created_at DESC
					LIMIT ?
				`).all(sinceTs, isWeekly ? 400 : 200);
				for (const row of dmRows) {
					const text = String(row.content ?? '').trim();
					const len = [...text].length;
					if (len < 4 || len > 200) continue;
					if (!isCleanLearningLine(text).clean) continue;
					if (scoreSlop(text, { scene: 'casual_chat', userLength: 16 }).score > 0) continue;
					if (scoreFishStyle(text).score > 0) continue;
					const bucket = lengthBucket(text);
					bucketCounts[bucket] += 1;
					candidates.push({
						groupId: 'dm:private',
						sourceKind: 'dm',
						text,
						createdAt: Number(row.created_at) || 0,
						verified: true
					});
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

		const ownParams = targetGroup ? [`group:${targetGroup}`, sinceTs, isWeekly ? 50 : 30] : [sinceTs, isWeekly ? 50 : 30];
		const ownSql = targetGroup ? 'channel_id = ?' : "channel_id LIKE 'group:%'";
		let ownRows = this.db.prepare(`
			SELECT content FROM event_ledger
			WHERE role = 'assistant' AND ${ownSql} AND created_at >= ?
			ORDER BY created_at DESC
			LIMIT ?
		`).all(...ownParams);
		if (!targetGroup && ownRows.length === 0) {
			ownRows = this.db.prepare(`
				SELECT content FROM event_ledger
				WHERE role = 'assistant' AND (channel_id LIKE 'dsh:%' OR channel_id LIKE 'private:%') AND created_at >= ?
				ORDER BY created_at DESC
				LIMIT ?
			`).all(sinceTs, isWeekly ? 40 : 24);
		}
		const ownReplies = ownRows
			.map((r) => String(r.content ?? '').trim())
			.filter((t) => [...t].length >= 4 && [...t].length <= 180)
			.slice(0, isWeekly ? 40 : 24)
			.reverse();

		const existingDeepStyle = String(getKv(this.db, DEEP_STYLE_KV_KEY, '') || '');
		const existingStyle = targetGroup ? String(getKv(this.db, `learning.style.group:${targetGroup}`, '') || '') : '';
		const existingExpressions = [];
		try {
			const exprKey = targetGroup ? `learning.expr.group:${targetGroup}` : DEEP_EXPR_KV_KEY;
			const primary = getKv(this.db, exprKey, []);
			if (Array.isArray(primary)) existingExpressions.push(...primary);
			if (!targetGroup) {
				const rows = this.db.prepare("SELECT value FROM kv WHERE key LIKE 'learning.expr.group:%' ORDER BY updated_at DESC LIMIT 4").all();
				for (const r of rows) {
					try {
						const arr = JSON.parse(String(r.value || '[]'));
						if (Array.isArray(arr)) existingExpressions.push(...arr.slice(0, 5));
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

		return {
			totalCleanCount: candidates.length,
			bucketCounts,
			corpusLines,
			ownReplies,
			existingStyle,
			existingDeepStyle,
			existingExpressions: existingExpressions.slice(0, 16),
			existingTerms
		};
	}

	_mergeSamples(newLines, ts = this.now()) {
		const existing = getKv(this.db, DEEP_SAMPLES_KV_KEY, []);
		const merged = Array.isArray(existing)
			? existing.filter((s) => s?.text && isSafeDeepOutput(s.text, { minLen: 4, maxLen: 160 }))
			: [];
		let added = 0;
		for (const raw of Array.isArray(newLines) ? newLines : []) {
			const text = String(raw ?? '').trim().slice(0, 160);
			if (!isSafeDeepOutput(text, { minLen: 4, maxLen: 160 })) continue;
			const norm = normalizeTextNorm(text);
			if (!norm) continue;
			const dup = merged.some((m) => {
				const mn = normalizeTextNorm(m.text);
				return mn === norm || bigramDice(mn, norm) >= 0.65;
			});
			if (dup) continue;
			merged.push({ text, bucket: lengthBucket(text), at: ts });
			added += 1;
		}
		const retained = retainBalancedDeepSamples(merged, MAX_DEEP_SAMPLES);
		setKv(this.db, DEEP_SAMPLES_KV_KEY, retained, ts);
		return { added, total: retained.length };
	}

	_mergeExpressions(exprKey, refinedList, ts = this.now()) {
		const cur = getKv(this.db, exprKey, []);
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
		setKv(this.db, exprKey, trimmed, ts);
		return added;
	}

	_pruneExpressions(keywords, { groupId = '', ts = this.now() } = {}) {
		const cleanKeys = (Array.isArray(keywords) ? keywords : [])
			.map((k) => String(k ?? '').trim())
			.filter((k) => [...k].length >= 3 && [...k].length <= 20);
		if (cleanKeys.length === 0) return 0;

		const targetKeys = groupId
			? [`learning.expr.group:${groupId}`]
			: [
				DEEP_EXPR_KV_KEY,
				...this.db.prepare("SELECT key FROM kv WHERE key LIKE 'learning.expr.group:%'").all().map((r) => r.key)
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

	_upsertWeeklyNote(weekKey, bodyText, ts = this.now()) {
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
				body: clean,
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
			body: clean,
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

		this.running = true;
		try {
			const corpus = this.collectCorpus({ period: normPeriod, groupId: targetGroup, nowTs });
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

			const route = this.router?.selectRoute?.({ taskType: 'deep_learn', channel: 'dsh' }) ?? {
				provider: 'deepseek',
				model: cfg.usePro ? 'deepseek-v4-pro' : 'deepseek-flash',
				reasoningEffort: cfg.effort,
				temperature: 0.35,
				maxTokens: ROOMY_TOKENS
			};

			const personaName = this.getConfig?.()?.persona?.name || '小鱼';
			const scopeLabel = targetGroup ? `指定群(${targetGroup})` : '全群跨群脱敏总结';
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

			const parsed = res?.ok !== false ? parseLlmJson(res?.text ?? res) : null;
			if (!parsed) {
				const errMsg = res?.error || 'deep_learn_parse_failed';
				this._saveState({ lastError: errMsg, lastErrorAt: nowTs, lastModel: route.model, lastEffort: route.reasoningEffort }, nowTs);
				this.log('warn', `[fish-core] v4p ${normPeriod} 深度学习失败: ${errMsg}`);
				return { ok: false, period: normPeriod, model: route.model, error: errMsg };
			}

			const ts = this.now();
			let styleUpdated = false;
			const rawStyleGuide = String(parsed.styleGuide ?? '').trim().slice(0, 220);
			if (rawStyleGuide && isSafeDeepOutput(rawStyleGuide, { minLen: 8, maxLen: 220, checkFishStyle: false })) {
				setKv(this.db, DEEP_STYLE_KV_KEY, rawStyleGuide, ts);
				styleUpdated = true;
			}
			if (targetGroup) {
				const rawGrpStyle = String(parsed.groupStyle ?? '').trim().slice(0, 140);
				if (rawGrpStyle && isSafeDeepOutput(rawGrpStyle, { minLen: 6, maxLen: 140, checkFishStyle: false })) {
					setKv(this.db, `learning.style.group:${targetGroup}`, rawGrpStyle, ts);
				}
			}

			const sampleStat = this._mergeSamples(parsed.humanSamples, ts);
			const exprTargetKey = targetGroup ? `learning.expr.group:${targetGroup}` : DEEP_EXPR_KV_KEY;
			const prunedExpressions = this._pruneExpressions(parsed.pruneExpressions, { groupId: targetGroup, ts });
			const expressionsAdded = this._mergeExpressions(exprTargetKey, parsed.refinedExpressions, ts);

			let termsLearned = 0;
			const termScope = targetGroup ? `group:${targetGroup}` : 'global';
			for (const t of Array.isArray(parsed.terms) ? parsed.terms.slice(0, 10) : []) {
				const term = String(t?.term ?? '').trim();
				const meaning = String(t?.meaning ?? '').trim();
				if (!term || !meaning || PRIVACY_LEAK_RE.test(`${term} ${meaning}`)) continue;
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
				const noteRes = this._upsertWeeklyNote(weekKey, parsed.weeklyNote, ts);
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
		} catch (err) {
			const msg = String(err?.message ?? err).slice(0, 200);
			const errTs = this.now();
			this._saveState({ lastError: msg, lastErrorAt: errTs }, errTs);
			return { ok: false, period: normPeriod, error: msg };
		} finally {
			this.running = false;
		}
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
			modelSplit: {
				privateChat: modelsCfg.privateModel || 'deepseek-v4-pro',
				groupChat: modelsCfg.useProInGroup ? (modelsCfg.privateModel || 'deepseek-v4-pro') : (modelsCfg.flashModel || 'deepseek-flash'),
				routineSummary: modelsCfg.flashModel || 'deepseek-flash',
				deepLearning: cfg.usePro ? (modelsCfg.privateModel || 'deepseek-v4-pro') : (modelsCfg.flashModel || 'deepseek-flash')
			}
		};
	}
}
