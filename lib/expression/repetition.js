/** 群内共享节奏，私聊按渠道与规范身份区分；保留主人原来的渠道键。 */
export function replyScope(channel, ownerId, groupId) {
	if (groupId) return `group:${groupId}`;
	return !ownerId || ownerId === 'user:master' ? channel : `${channel}:${ownerId}`;
}

// 删除整句比提示模型换个开头的代价高。这里保留疑问、正负号、小数、大小写等语义差异。
export function paragraphKey(text) {
	const src = String(text ?? '').trim();
	if (src.includes('```')) return src;
	return src.replace(/[。！!～~]+$/u, '').replace(/[？?]+$/u, '?').trim() || src;
}

export function repeatsParagraph(a, b) {
	if (a === b) return true;
	if (a.length < 12 || b.length < 12) return false;
	return a.replace(/[啊呀啦哦]$/u, '') === b.replace(/[啊呀啦哦]$/u, '');
}
