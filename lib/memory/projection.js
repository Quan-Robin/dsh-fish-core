// 存活、理解、提及、无期限派生是四件不同的事。此层不依赖 store，供读写两侧共用。
export const DEFAULT_MEMORY_POLICY = Object.freeze({
	canUnderstand: true,
	canProactivelyMention: true,
	canAnswerDirectQuery: true,
	allowInGroup: false,
	allowInLearning: true,
	validScope: 'permanent', // 'permanent' | 'temporary_foresight' | 'valid_until'
	validUntil: 0
});

export function normalizeMemoryPolicy(raw = {}, { scope = 'private' } = {}) {
	let parsed = raw;
	if (typeof raw === 'string') {
		try { parsed = JSON.parse(raw); } catch { parsed = null; }
		// 旧库无此字段时沿用默认值；已有但无法解码的策略不可自动变成公开许可。
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = { canUnderstand:false, allowInLearning:false };
	}
	const src = parsed && typeof parsed === 'object' ? parsed : {};
	const defaultGroup = scope === 'group' || scope === 'shared';
	const validScope = src.validScope === undefined ? 'permanent' : src.validScope;
	const validUntil = Number(src.validUntil);
	const validWindow = ['permanent', 'temporary_foresight'].includes(validScope) ||
		(validScope === 'valid_until' && Number.isSafeInteger(validUntil) && validUntil > 0);
	// 缺字段兼容旧库；显式写坏的字段不能通过 truthy 或默认值变成许可。
	const flag = (key, fallback = true) => src[key] === undefined ? fallback : src[key] === true;
	return {
		canUnderstand: validWindow && !Array.isArray(src) && flag('canUnderstand'),
		canProactivelyMention: flag('canProactivelyMention'),
		canAnswerDirectQuery: flag('canAnswerDirectQuery'),
		allowInGroup: flag('allowInGroup', defaultGroup),
		allowInLearning: validWindow && flag('allowInLearning'),
		validScope: validWindow ? validScope : 'permanent',
		validUntil: Number.isSafeInteger(validUntil) && validUntil > 0 ? validUntil : 0
	};
}

// 无法携带时限/用途的副本只接受可长期使用的事实。限时事实仍可经当轮策略门读取。
export function mayProject(row, { group = false, learning = true } = {}) {
	if (!row || Number(row.valid_to)) return false;
	const p = normalizeMemoryPolicy(row.policy_json, { scope:row.scope });
	return p.canUnderstand && p.canProactivelyMention && p.canAnswerDirectQuery && p.validScope === 'permanent' &&
		(!group || p.allowInGroup) && (!learning || p.allowInLearning);
}

export function mayProjectEvent(db, id, options = {}) {
	if (!id) return true;
	const now = options.now ?? Date.now();
	return db.prepare("SELECT scope, policy_json, status, valid_from, valid_to FROM memory_atoms WHERE source_event_id <> '' AND source_event_id = ?")
		.all(id).every(row => row.status === 'active' && Number(row.valid_from || 0) <= now &&
			mayProject(row, options));
}

// 仅供固定别名 m 的 SQL 子查询使用；先过滤再 LIMIT，避免受限行挤掉独立来源。
export const GROUP_USE_SQL = `CASE WHEN json_valid(m.policy_json)
	THEN coalesce(json_type(m.policy_json, '$.allowInGroup') = 'true', m.scope IN ('group','shared')) ELSE 0 END`;
export const DURABLE_ATOM_SQL = `CASE WHEN m.valid_to = 0 AND json_valid(m.policy_json) THEN (
	json_type(m.policy_json) = 'object' AND
	(m.source_event_id = '' OR m.source_event_id GLOB 'fish-soul:*' OR m.source_event_id GLOB 'edit:*' OR EXISTS (
		SELECT 1 FROM event_ledger source WHERE source.id = m.source_event_id AND source.owner_id = m.owner_id
		  AND source.role = m.speaker_role AND trim(source.content) NOT IN ('','[本轮不记忆]')
		  AND ((m.scope = 'private' AND source.channel_id NOT GLOB 'group:*') OR
		       (m.scope = 'group' AND source.channel_id = 'group:' || m.group_id
		        AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'group:withdrawn:' || source.id)))
	)) AND
	coalesce(json_type(m.policy_json, '$.canUnderstand') = 'true', 1) AND
	coalesce(json_type(m.policy_json, '$.canProactivelyMention') = 'true', 1) AND
	coalesce(json_type(m.policy_json, '$.canAnswerDirectQuery') = 'true', 1) AND
	coalesce(json_type(m.policy_json, '$.allowInLearning') = 'true', 1) AND
	(json_type(m.policy_json, '$.validScope') IS NULL OR json_extract(m.policy_json, '$.validScope') IS 'permanent')
) ELSE 0 END`;

// 升级前已存在的混合稿也要在读时复核。只沿引用的两个索引查找，不扫全文、也不回写。
export function restrictedRefKeys(db, refs, now, { note = false } = {}) {
	if (!Object.keys(refs).length) return new Set();
	const blocked = `m.status <> 'active' OR m.valid_from > ? OR NOT ${DURABLE_ATOM_SQL}
		OR (m.scope = 'group' AND NOT ${GROUP_USE_SQL})`;
	// 笔记在原处编辑之后也可以按事件挂靠。旧版本不是该笔记的来源，
	// 但若另有同源的在用版本，它仍须通过完整权限判断；直接引用旧 ID 的一律失效。
	const skipEdited = note ? `AND NOT (m.status = 'superseded' AND EXISTS (
		SELECT 1 FROM memory_atoms n WHERE n.id = m.superseded_by AND n.source_event_id = e.value
			AND n.owner_id = m.owner_id AND n.status = 'active'))` : '';
	const rows = db.prepare(`
		WITH deps AS (SELECT key, value FROM json_each(?))
		SELECT d.key FROM deps d, json_each(d.value, '$.memoryIds') a
			LEFT JOIN memory_atoms m ON m.id = a.value
			WHERE m.id IS NULL OR ${blocked}
		UNION SELECT d.key FROM deps d, json_each(d.value, '$.eventIds') e
			LEFT JOIN memory_atoms m ON m.source_event_id <> '' AND m.source_event_id = e.value
			WHERE (m.id IS NOT NULL ${skipEdited} AND (${blocked}))
				OR EXISTS (SELECT 1 FROM kv WHERE key = 'group:withdrawn:' || e.value)
				OR (e.value NOT GLOB 'fish-soul:*' AND e.value NOT GLOB 'edit:*' AND NOT EXISTS (
					SELECT 1 FROM event_ledger source WHERE source.id = e.value
					AND trim(source.content) NOT IN ('','[本轮不记忆]')))
	`).all(JSON.stringify(refs), now, now);
	return new Set(rows.map(r => r.key));
}

export function inheritedPolicy(rows) {
	if (!rows.length) return '{}';
	const [p, ...others] = rows.map(row => normalizeMemoryPolicy(row.policy_json, { scope:row.scope }));
	for (const next of others) {
		for (const key of Object.keys(p)) if (typeof p[key] === 'boolean') p[key] &&= next[key];
		if (next.validScope === 'valid_until' && (p.validScope !== 'valid_until' ||
			!p.validUntil || (next.validUntil && next.validUntil < p.validUntil))) {
			p.validScope = next.validScope;
			p.validUntil = next.validUntil;
		} else if (p.validScope === 'permanent' && next.validScope === 'temporary_foresight') p.validScope = next.validScope;
	}
	return JSON.stringify(p);
}

// 作品名/对象 + 属性都要对上。把问词拆掉而非整轮“记得”解禁；不按相似度、更新时间破平局。
export function namedFact(rows, text, { setting = false } = {}) {
	const raw = String(text || '').trim();
	if (!setting && (!/[?？]|(?:吗|呢)$|什么|多少|哪[个种天]|谁/u.test(raw) ||
		/说[：:“”]|转述|别提|别问|不用答/u.test(raw))) return null;
	const focus = (setting ? raw.split(/(?:那条|这条|记住|留着|永远|别忘|只在私聊|仅限私聊|别带)/u)[0] : raw)
		.replace(/^(?:你还?|我)?(?:记得|记不记得|知道|记住|记起|还记得)?/u, '')
		.replace(/[《》「」]/gu,'').trim();
	const terms = focus.split(/(?:用的?是?|什么|多少|哪[个种天]|是谁|是|的|吗|呢|[\s，。！？、,?!])/u).filter(Boolean);
	if (focus.length > 120 || !terms.length || !terms.some(w => w.length >= 2)) return null;
	const hits = rows.filter(row => {
		const full = row.content + ' ' + (row.keywords || '');
		// 标题与字段可连写。只问“记得《薄荷岛》吗”时，即使只有一条命中也不能推断具体要问的属性。
		const labels = String(row.keywords || '').split(/[，、,;；\s]+/u).filter(Boolean);
		const title = raw.match(/《([^《》]+)》/u)?.[1] || labels[0];
		if (title && terms.length === 1 && terms[0] === title) return false;
		const names = [...terms, ...labels].filter(t => t.length > 1 && focus.includes(t));
		return terms.every(w => {
			// 标题里的单字不能同时充当属性（例如“纸月亮画册”里的“纸”）。
			const haystack = w.length === 1 ? names.reduce((s, t) => s.replaceAll(t, ' '), full) : full;
			if (haystack.includes(w)) return true;
			const reachable = new Set([0]);
			for (const start of reachable) {
				for (let end = start + 2; end <= w.length; end++) {
					if (haystack.includes(w.slice(start, end))) reachable.add(end);
				}
			}
			return reachable.has(w.length);
		});
	});
	return hits.length === 1 ? hits[0] : null;
}
