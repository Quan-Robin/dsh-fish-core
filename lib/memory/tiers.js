/**
 * 5 档记忆重要度分级体系（1★ 轻印象 ~ 5★ 核心边界）与存量重评校准工具。
 * 统一规范重要度数值区间，避免写入端默认扎堆在 0.60~0.75 导致 3★ 起步失真。
 */

export const MEMORY_TIERS = Object.freeze([
	Object.freeze({
		tier: 1,
		code: 'L1',
		label: '轻印象',
		shortLabel: '轻印象',
		min: 0.0,
		max: 0.35,
		canonical: 0.22,
		tone: 'mute',
		desc: '一次性闲聊碎片、群内随口一提，检索权重低且优先自然淡化'
	}),
	Object.freeze({
		tier: 2,
		code: 'L2',
		label: '日常动态',
		shortLabel: '日常',
		min: 0.35,
		max: 0.55,
		canonical: 0.44,
		tone: 'default',
		desc: '普通群聊事件、近期动态与生活片段，仅在相关话题时召回'
	}),
	Object.freeze({
		tier: 3,
		code: 'L3',
		label: '稳定事实',
		shortLabel: '稳定',
		min: 0.55,
		max: 0.75,
		canonical: 0.64,
		tone: 'accent',
		desc: '长期稳定的个人事实、习惯与兴趣偏好，常驻常规检索'
	}),
	Object.freeze({
		tier: 4,
		code: 'L4',
		label: '重要节点',
		shortLabel: '重要',
		min: 0.75,
		max: 0.88,
		canonical: 0.80,
		tone: 'warn',
		desc: '重要约定/承诺、关键人生节点与核心关系事件，高优先级召回'
	}),
	Object.freeze({
		tier: 5,
		code: 'L5',
		label: '核心边界',
		shortLabel: '核心',
		min: 0.88,
		max: 1.01,
		canonical: 0.94,
		tone: 'err',
		desc: '显式纠错、底线/忌讳/称呼边界与主人核心身份，最高优先级且免受衰减'
	})
]);

const BOUNDARY_CORE_RE = /(不要|别叫|别给|禁止|忌口|过敏|底线|雷区|叫我|称呼|人设|原则)/;
const PROMISE_DETAIL_RE = /(答应|约定|一起|明天|后天|周末|下周|记得|别忘|承诺|说好)/;
const TRANSIENT_EPISODE_RE = /(刚才|刚刚|今天吃|聊了|刷到|随口|吐槽|打了一把|困了|发呆)/;
const MAJOR_EVENT_RE = /(生日|考试|高考|考研|面试|入职|离职|毕业|搬家|生病|住院|手术|旅游|表白|分手|结婚|纪念日|获奖|上线|发布)/;
const TRANSIENT_EVENT_RE = /(讨论|聊到|调侃|吐槽|报错|排错|测试|发图|接龙|摸鱼|吃瓜|问了|提到|刚刚|刚才|今天)/;
const STRONG_PREF_RE = /(过敏|忌口|绝对不吃|不吃|永远)/;
const TRANSIENT_PREF_RE = /(今天想|刚才想|临时|偶尔)/;
const MASTER_IDENTITY_RE = /(名字|叫我|昵称|生日)/;
const MASTER_CORE_FACT_RE = /(职业|专业|学校|公司|工作|住在|城市|老家|家人|宠物|猫咪|狗狗|性别|年龄|主业|作息)/;
const TRANSIENT_FACT_RE = /(正在|刚才|刚刚|今天|临时|顺便|目前卡在|报错|调试)/;
const GROUP_STABLE_FACT_RE = /(擅长|负责|常用|喜欢|主玩|开发者|群主|管理|职业|专业)/;

/** 将浮点 importance 映射到 1..5 档位定义（0.50 明确归为 2★，不再四舍五入进 3★）。 */
export function importanceToTier(importance) {
	const raw = Number(importance);
	const val = Number.isFinite(raw) ? raw : 0.44;
	if (val < 0.35) return MEMORY_TIERS[0];
	if (val < 0.55) return MEMORY_TIERS[1];
	if (val < 0.75) return MEMORY_TIERS[2];
	if (val < 0.88) return MEMORY_TIERS[3];
	return MEMORY_TIERS[4];
}

/**
 * SurfCore 式 4 档记忆清晰度判定（vivid -> clear -> fuzzy -> trace）：
 * - 永不遗忘特区：主人 importance >= 0.65、correction/boundary/promise 或频繁命中 (>=3次) 保持 vivid/clear；
 * - 全量事实永不物理删除，仅随时间按清晰度投影。
 */
export function computeMemoryClarity(mem = {}, now = Date.now()) {
	const owner = String(mem.owner_id ?? '');
	const kind = String(mem.kind ?? 'fact');
	const imp = Number(mem.importance) || 0.44;
	const hits = Number(mem.access_count) || 0;
	const isProtected =
		(owner === 'user:master' && imp >= 0.65) ||
		kind === 'correction' ||
		kind === 'boundary' ||
		kind === 'promise' ||
		hits >= 3;
	const lastTs = Number(mem.last_used_at) || Number(mem.updated_at) || Number(mem.created_at) || now;
	const ageDays = Math.max(0, (Number(now) - lastTs) / 86_400_000);
	const halfLifeBoost = (0.6 + imp * 1.4) * (1 + Math.min(3, hits) * 0.35);
	const effDays = ageDays / halfLifeBoost;

	if (isProtected) {
		return effDays <= 30 ? 'vivid' : 'clear';
	}
	if (effDays <= 3) return 'vivid';
	if (effDays <= 14) return 'clear';
	if (effDays <= 45) return 'fuzzy';
	return 'trace';
}

export function formatClarityLabel(clarity = 'vivid') {
	if (clarity === 'vivid') return '鲜活';
	if (clarity === 'clear') return '清晰';
	if (clarity === 'fuzzy') return '模糊印象';
	return '远期淡影';
}

/** 将星级 1..5 转为标准 canonical 重要度浮点值。 */
export function tierToImportance(tier) {
	const n = Math.round(Number(tier));
	const found = MEMORY_TIERS.find((t) => t.tier === n);
	return found ? found.canonical : 0.64;
}

/** 生成按星级筛选的 SQL 边界条件与绑定参数。 */
export function tierSqlBounds(tier, col = 'm.importance') {
	const n = Math.round(Number(tier));
	const found = MEMORY_TIERS.find((t) => t.tier === n);
	if (!found) return null;
	if (found.tier === 1) return { sql: `${col} < ?`, params: [found.max] };
	if (found.tier === 5) return { sql: `${col} >= ?`, params: [found.min] };
	return { sql: `${col} >= ? AND ${col} < ?`, params: [found.min, found.max] };
}

/** 按 kind + scope 计算合理默认重要度，避免所有写入都默认 3★ 起步。 */
export function defaultImportanceFor({ kind = 'fact', scope = 'private', ownerId: _ownerId = '' } = {}) {
	const k = String(kind || 'fact');
	const s = String(scope || 'private');
	if (k === 'correction') return 0.95;
	if (k === 'boundary') return s === 'private' ? 0.90 : 0.80;
	if (k === 'promise') return 0.80;
	if (k === 'preference') return s === 'group' ? 0.56 : 0.64;
	if (k === 'fact') return s === 'group' ? 0.48 : 0.62;
	if (k === 'event') return s === 'group' ? 0.40 : 0.56;
	if (k === 'episode') return s === 'group' ? 0.26 : 0.42;
	return 0.44;
}

/** 基于类型、作用域、归属人与内容特征重评存量记忆重要度。 */
export function inferCalibratedImportance(row = {}) {
	const kind = String(row.kind || 'fact');
	const scope = String(row.scope || 'private');
	const ownerId = String(row.owner_id ?? row.ownerId ?? '');
	const content = String(row.content ?? '');
	const accessCount = Math.max(0, Number(row.access_count ?? row.accessCount ?? 0) || 0);

	if (kind === 'correction') return 0.95;

	let base = defaultImportanceFor({ kind, scope, ownerId });
	const isGroup = scope === 'group';
	const isMaster = ownerId === 'user:master';

	if (kind === 'boundary') {
		base = !isGroup || BOUNDARY_CORE_RE.test(content) ? 0.92 : 0.80;
	} else if (kind === 'promise') {
		base = PROMISE_DETAIL_RE.test(content) ? 0.82 : 0.76;
	} else if (kind === 'episode') {
		if (isGroup) {
			base = accessCount >= 2 ? 0.42 : 0.26;
		} else {
			base = TRANSIENT_EPISODE_RE.test(content) ? 0.28 : 0.44;
		}
	} else if (kind === 'event') {
		if (MAJOR_EVENT_RE.test(content)) {
			base = isGroup ? 0.62 : 0.80;
		} else if (TRANSIENT_EVENT_RE.test(content)) {
			base = isGroup ? 0.28 : 0.44;
		} else {
			base = isGroup ? 0.44 : 0.58;
		}
	} else if (kind === 'preference') {
		if (isMaster && STRONG_PREF_RE.test(content)) {
			base = 0.82;
		} else if (isGroup && TRANSIENT_PREF_RE.test(content)) {
			base = 0.44;
		} else if (isGroup) {
			base = 0.60;
		} else {
			base = 0.66;
		}
	} else if (kind === 'fact') {
		if (isMaster && MASTER_IDENTITY_RE.test(content)) {
			base = 0.90;
		} else if (isMaster && MASTER_CORE_FACT_RE.test(content)) {
			base = 0.78;
		} else if (TRANSIENT_FACT_RE.test(content)) {
			base = isGroup ? 0.28 : 0.44;
		} else if (isGroup && GROUP_STABLE_FACT_RE.test(content)) {
			base = 0.60;
		} else if (isGroup) {
			base = 0.46;
		} else {
			base = 0.62;
		}
	}

	if (accessCount >= 8) {
		base = Math.min(0.94, base + 0.12);
	} else if (accessCount >= 3) {
		base = Math.min(0.94, base + 0.06);
	}

	return Number(Math.max(0.15, Math.min(0.96, base)).toFixed(2));
}

function emptyTierHistogram() {
	return { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
}

/** 扫描并校准存量记忆重要度（保留原 updated_at，支持 dryRun 预览）。 */
export function rebalanceMemoryTiers(db, {
	whereSql = "m.status = 'active'",
	whereParams = [],
	dryRun = false
} = {}) {
	const rows = db.prepare(`
		SELECT m.id, m.owner_id, m.scope, m.kind, m.content, m.importance, m.access_count
		FROM memory_atoms m
		WHERE ${whereSql}
	`).all(...whereParams);

	const before = emptyTierHistogram();
	const after = emptyTierHistogram();
	const updates = [];

	for (const r of rows) {
		const oldImp = Number(r.importance);
		const oldTier = importanceToTier(oldImp).tier;
		before[oldTier] += 1;

		const nextImp = inferCalibratedImportance(r);
		const nextTier = importanceToTier(nextImp).tier;
		after[nextTier] += 1;

		if (Math.abs(nextImp - oldImp) >= 0.03 || nextTier !== oldTier) {
			updates.push({ id: r.id, importance: nextImp });
		}
	}

	if (!dryRun && updates.length > 0) {
		db.exec('BEGIN IMMEDIATE');
		try {
			const stmt = db.prepare('UPDATE memory_atoms SET importance = ? WHERE id = ?');
			for (const u of updates) {
				stmt.run(u.importance, u.id);
			}
			db.exec('COMMIT');
		} catch (err) {
			try {
				db.exec('ROLLBACK');
			} catch { /* ignore */ }
			throw err;
		}
	}

	return {
		ok: true,
		dryRun: Boolean(dryRun),
		total: rows.length,
		changed: updates.length,
		before,
		after
	};
}
