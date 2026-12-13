export function blockedGroupIds(config) {
	const ids = config?.qq?.groupBlockList;
	return new Set((Array.isArray(ids) ? ids : []).map(id => String(id ?? '').trim()).filter(Boolean));
}

// 用一个绑定参数在 SQL 的 LIMIT 之前排除整个群，避免屏蔽群占满候选名额。
export function blockedGroupKeys(ids, prefix = '') {
	return JSON.stringify(Array.from(ids, id => `${prefix}group:${id}`));
}

// 优先按人物卡取 QQ；没有卡片时只认明确的 QQ 键，不截取昵称或其他标识里的数字。
export function learningQqId(row) {
	return String(row.qq_uin || '').trim() || /^(?:user:)?qq[_:](\d{5,13})$/u.exec(row.owner_id)?.[1] || '';
}
