/**
 * onebot.js —— OneBot 11 消息段 / CQ 码与入站事件纯函数转换。
 */

/** 中和用户正文中的【】和 []，防止通过伪造插件提示词结构进行提示注入。 */
export function sanitizeUserText(text) {
	return String(text ?? '')
		.replace(/【/g, '〔')
		.replace(/】/g, '〕')
		.replace(/\[/g, '［')
		.replace(/\]/g, '］')
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}

export function sanitizeName(name, fallback = '朋友') {
	const clean = sanitizeUserText(name).replace(/[\r\n:：]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
	return clean || fallback;
}

export const FACE_NAMES = {
	0: '惊讶', 1: '撇嘴', 2: '色', 3: '发呆', 4: '得意', 5: '流泪', 6: '害羞', 7: '闭嘴',
	8: '睡', 9: '大哭', 10: '尴尬', 11: '发怒', 12: '调皮', 13: '呲牙', 14: '微笑', 15: '难过',
	16: '酷', 17: '非典', 18: '抓狂', 19: '吐', 20: '偷笑', 21: '可爱', 22: '白眼', 23: '傲慢',
	24: '饥饿', 25: '困', 26: '惊恐', 27: '流汗', 28: '憨笑', 29: '悠闲', 30: '奋斗', 31: '咒骂',
	32: '疑问', 33: '嘘', 34: '晕', 35: '折磨', 36: '衰', 37: '骷髅', 38: '敲打', 39: '再见',
	41: '发抖', 42: '爱情', 43: '跳跳', 46: '猪头', 49: '拥抱', 53: '蛋糕', 54: '闪电', 55: '炸弹',
	56: '刀', 57: '足球', 59: '便便', 60: '咖啡', 61: '饭', 63: '玫瑰', 64: '凋谢', 66: '爱心',
	67: '心碎', 69: '礼物', 74: '太阳', 75: '月亮', 76: '赞', 77: '踩', 78: '握手', 79: '胜利',
	85: '飞吻', 86: '怄火', 89: '西瓜', 96: '冷汗', 97: '擦汗', 98: '抠鼻', 99: '鼓掌', 100: '糗大了',
	101: '坏笑', 102: '左哼哼', 103: '右哼哼', 104: '哈欠', 105: '鄙视', 106: '委屈', 107: '快哭了', 108: '阴险',
	109: '亲亲', 110: '吓', 111: '可怜', 112: '菜刀', 113: '啤酒', 114: '篮球', 115: '乒乓', 116: '示爱',
	118: '抱拳', 119: '勾引', 120: '拳头', 121: '差劲', 122: '爱你', 123: 'NO', 124: 'OK', 125: '转圈',
	126: '磕头', 127: '回头', 128: '跳绳', 129: '挥手', 130: '激动', 131: '街舞', 132: '献吻', 133: '左太极',
	134: '右太极', 137: '鞭炮', 138: '灯笼', 140: 'K歌', 144: '喝彩', 145: '祈祷', 146: '爆筋', 147: '棒棒糖',
	148: '喝奶', 168: '药', 169: '手枪', 171: '茶', 172: '眨眼睛', 173: '泪奔', 174: '无奈', 175: '卖萌',
	176: '小纠结', 177: '喷血', 178: '斜眼笑', 179: 'doge', 180: '惊喜', 181: '骚扰', 182: '笑哭', 183: '我最美',
	184: '河蟹', 185: '羊驼', 187: '幽灵', 188: '蛋', 190: '菊花', 192: '红包', 193: '大笑', 194: '不开心',
	197: '冷漠', 198: '呃', 199: '好棒', 200: '拜托', 201: '点赞', 202: '无聊', 203: '托脸', 204: '吃',
	205: '送花', 206: '害怕', 207: '花痴', 208: '小样儿', 210: '飙泪', 211: '我不看', 212: '托腮',
	214: '啵啵', 215: '糊脸', 216: '拍头', 217: '扯一扯', 218: '舔一舔', 219: '蹭一蹭', 220: '拽炸天', 221: '顶呱呱',
	222: '抱抱', 223: '暴击', 224: '开枪', 225: '撩一撩', 226: '拍桌', 227: '拍手', 228: '恭喜', 229: '干杯',
	230: '嘲讽', 231: '哼', 232: '佛系', 233: '掐一掐', 234: '惊呆', 235: '颤抖', 236: '啃头', 237: '偷看',
	238: '扇脸', 239: '原谅', 240: '喷脸', 241: '生日快乐', 242: '头撞击', 243: '甩头', 244: '扔狗', 245: '加油必胜',
	246: '加油抱抱', 247: '口罩护体', 260: '搬砖中', 261: '忙到飞起', 262: '脑阔疼', 263: '沧桑', 264: '捂脸', 265: '辣眼睛',
	266: '哦哟', 267: '头秃', 268: '问号脸', 269: '暗中观察', 270: 'emm', 271: '吃糖', 272: '哦', 273: '泛酸',
	274: '太南了', 276: '蝴蝶结', 277: '汪汪', 278: '汗', 279: '打脸', 280: '击掌', 281: '无眼笑', 282: '敬礼',
	283: '狂笑', 284: '面无表情', 285: '摸鱼', 286: '魔鬼笑', 287: '哦', 289: '睁眼', 293: '摸锦鲤', 294: '期待',
	295: '拿到红包', 297: '拜谢', 298: '元宝', 299: '牛啊', 300: '胖三斤', 301: '好闪', 302: '左拜年', 303: '右拜年',
	304: '红包多多', 305: '右亲亲', 306: '牛气冲天', 307: '喵喵', 308: '求红包', 309: '谢墨镜', 310: '新年烟花',
	311: '打call', 312: '变形', 313: '嗑到了', 314: '仔细分析', 315: '加油', 316: '我没事', 317: '菜汪', 318: '崇拜',
	319: '比心', 320: '庆祝', 321: '老色痞', 322: '拒绝', 323: '嫌弃', 324: '吃瓜', 325: '惊吓', 326: '生气',
	332: '举牌牌', 333: '烟花', 334: '虎虎生威', 336: '豹富', 337: '花朵脸', 338: '我想开了', 339: '舔屏',
	341: '打招呼', 342: '酸Q', 343: '我方了', 344: '大怨种', 345: '红包拿来', 346: '你真棒棒', 347: '大展宏兔',
	348: '福到了', 349: '坚强', 350: '贴贴', 351: '敲敲', 352: '咦', 353: '拜托了', 354: '尊嘟假嘟', 355: '耶',
	356: '666', 357: '裂开', 358: '咸鱼翻身', 359: '笑死', 360: '生病', 361: '红脸', 362: '好累',
	363: '求饶', 364: '开心', 365: '哭哭', 366: '吸猫', 367: '摸头', 368: '干杯', 369: '摆烂', 370: '社死',
	371: '溜了', 372: '干饭', 373: '喝奶茶', 374: '加班', 375: '麻了', 376: '早安', 377: '比耶', 378: '不对劲',
	379: '让我康康', 380: '敲开心', 381: '震惊', 382: 'emo', 383: '请', 384: '晚安', 385: '花花', 386: '冷笑',
	387: '抱紧', 388: '无语', 389: '离谱', 390: '真的吗', 391: '滑稽', 392: '躺平', 393: '冲鸭', 394: '摸摸',
	395: '贴贴抱抱', 396: '吃惊', 397: '期待星星眼', 398: '困困', 399: '气鼓鼓', 400: '盯', 401: '点赞棒', 402: '心心'
};

export function faceLabel(id) {
	const key = Number(id);
	if (Number.isInteger(key) && FACE_NAMES[key]) return FACE_NAMES[key];
	return `表情(${String(id ?? '')})`;
}

export function findFaceIdsByTag(query, limit = 8) {
	const q = String(query ?? '').trim().toLowerCase();
	const out = [];
	for (const [idStr, label] of Object.entries(FACE_NAMES)) {
		if (!q || label.toLowerCase().includes(q) || idStr === q) {
			out.push({ id: Number(idStr), label });
			if (out.length >= Math.max(1, Number(limit) || 8)) break;
		}
	}
	return out;
}

export function parseCqString(raw) {
	const out = [];
	const unescape = (s) => s.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&#44;/g, ',').replace(/&amp;/g, '&');
	const re = /\[CQ:([a-zA-Z_]+)((?:,[^\]]*)?)\]/g;
	let last = 0;
	let m;
	const src = String(raw ?? '');
	while ((m = re.exec(src)) !== null) {
		if (m.index > last) out.push({ type: 'text', data: { text: unescape(src.slice(last, m.index)) } });
		const data = {};
		for (const kv of m[2].split(',').slice(1)) {
			const i = kv.indexOf('=');
			if (i > 0) data[kv.slice(0, i)] = unescape(kv.slice(i + 1));
		}
		out.push({ type: m[1], data });
		last = m.index + m[0].length;
	}
	if (last < src.length) out.push({ type: 'text', data: { text: unescape(src.slice(last)) } });
	return out;
}

export function segmentsToText(segments, { selfId = '' } = {}) {
	const parts = [];
	const images = [];
	const records = [];
	const videos = [];
	const forwards = [];
	const mentionedUsers = [];
	let replyId = null;
	let atSelf = false;

	for (const seg of Array.isArray(segments) ? segments : []) {
		if (!seg || typeof seg !== 'object') continue;
		const d = seg.data ?? {};
		switch (seg.type) {
			case 'text':
				parts.push(sanitizeUserText(d.text));
				break;
			case 'at': {
				const qq = String(d.qq ?? '').trim();
				if (qq === 'all') parts.push('@全体成员');
				else if (qq && String(selfId) && qq === String(selfId)) atSelf = true;
				else if (qq) {
					if (/^\d{5,13}$/.test(qq) && !mentionedUsers.includes(qq)) mentionedUsers.push(qq);
					parts.push(`@${sanitizeName(d.name ?? qq, qq)}`);
				}
				break;
			}
			case 'reply':
				if (d.id !== undefined && d.id !== null) replyId = String(d.id);
				break;
			case 'image': {
				const isSticker = d.sub_type === 1 || d.sub_type === '1';
				const rawSummary = String(d.summary ?? '').replace(/^\[|\]$/g, '').trim();
				const cleanSummary = rawSummary && rawSummary !== '动画表情' && rawSummary !== '图片'
					? sanitizeName(rawSummary, '')
					: '';
				images.push({ url: d.url, file: d.file, sticker: isSticker, summary: cleanSummary });
				parts.push(isSticker ? `【表情图${cleanSummary ? `：${cleanSummary}` : ''}】` : '【图片】');
				break;
			}
			case 'mface':
				images.push({ url: d.url, file: d.file, sticker: true });
				parts.push(`【表情${d.summary ? `：${sanitizeName(d.summary, '')}` : ''}】`);
				break;
			case 'face':
				parts.push(`【表情：${faceLabel(d.id)}】`);
				break;
			case 'record':
				records.push({ file: d.file, url: d.url });
				parts.push('【语音】');
				break;
			case 'video':
				// 只让本轮附件处理器接触签名地址；持久化正文仍然只是占位符。
				videos.push({ url: d.url, file: d.file, fileId: d.file_id, resourceId: d.resource_id, base64: d.base64 });
				parts.push('【视频】');
				break;
			case 'file':
				parts.push(`【文件${d.name ? `：${sanitizeName(d.name, '')}` : ''}】`);
				break;
			case 'forward': {
				const fid = String(d.id ?? d.resid ?? d.res_id ?? '').trim();
				const content = Array.isArray(d.content) ? d.content : null;
				if (fid || content) forwards.push({ id: fid, content });
				parts.push('【合并转发】');
				break;
			}
			case 'poke':
				parts.push('【戳一戳】');
				break;
			case 'json':
				parts.push(`【卡片消息${d.prompt ? `：${sanitizeName(d.prompt, '')}` : ''}】`);
				break;
			case 'xml':
				parts.push('【XML消息】');
				break;
			case 'markdown':
				parts.push(sanitizeUserText(d.content ?? d.text ?? '【Markdown消息】'));
				break;
			case 'music':
				parts.push(`【音乐分享${d.title ? `：${sanitizeName(d.title, '')}` : ''}】`);
				break;
			case 'share':
				parts.push(`【链接分享${d.title ? `：${sanitizeName(d.title, '')}` : ''}】`);
				break;
			case 'location':
				parts.push(`【位置${d.title || d.content ? `：${sanitizeName(d.title || d.content, '')}` : ''}】`);
				break;
			case 'contact':
				parts.push(`【推荐${d.type === 'group' ? '群聊' : '联系人'}：${sanitizeName(d.id, '')}】`);
				break;
			case 'rps':
				parts.push('【猜拳】');
				break;
			case 'dice':
				parts.push('【掷骰子】');
				break;
			case 'shake':
				parts.push('【窗口抖动】');
				break;
			default:
				parts.push(`【${sanitizeName(seg.type, '消息')}】`);
		}
	}

	return {
		text: parts.join('').replace(/[ \t]+\n/g, '\n').trim(),
		images,
		records,
		videos,
		forwards,
		replyId,
		atSelf,
		mentionedUsers
	};
}

/**
 * 解析并格式化 OneBot / NapCat / SnowLuma get_forward_msg 返回的合并转发节点数组。
 * 兼容 { messages }, { message }, { data: { messages } } 或裸节点数组。
 */
export function formatForwardNodes(rawNodesOrResp, {
	selfId = '',
	maxNodes = 24,
	maxChars = 1600,
	maxDepth = 3,
	depth = 0
} = {}) {
	const list = Array.isArray(rawNodesOrResp)
		? rawNodesOrResp
		: (Array.isArray(rawNodesOrResp?.messages)
			? rawNodesOrResp.messages
			: (Array.isArray(rawNodesOrResp?.message)
				? rawNodesOrResp.message
				: (Array.isArray(rawNodesOrResp?.data?.messages)
					? rawNodesOrResp.data.messages
					: (Array.isArray(rawNodesOrResp?.data?.message) ? rawNodesOrResp.data.message : []))));
	if (list.length === 0) {
		return { text: '', count: 0, totalCount: 0, images: [], nestedForwardIds: [] };
	}

	const indent = depth > 0 ? '  '.repeat(depth) : '';
	const lines = [];
	const images = [];
	const nestedForwardIds = [];
	let totalLen = 0;
	let usedNodes = 0;

	for (const node of list) {
		if (!node || typeof node !== 'object') continue;
		if (usedNodes >= maxNodes) break;
		const nd = (node.data && typeof node.data === 'object') ? node.data : node;
		const sender = nd.sender || node.sender || {};
		const rawNick = nd.nickname ?? nd.name ?? sender.card ?? sender.nickname ?? node.nickname ?? nd.user_id ?? node.user_id ?? '群友';
		const nick = sanitizeName(rawNick, '群友');
		const rawContent = nd.content ?? nd.message ?? node.content ?? node.message ?? nd.raw_message ?? node.raw_message ?? '';

		let bodyText = '';
		if (Array.isArray(rawContent)) {
			const parsed = segmentsToText(rawContent, { selfId });
			bodyText = parsed.text;
			for (const img of parsed.images) {
				if (images.length < 2) images.push(img);
			}
			for (const nf of parsed.forwards) {
				if (Array.isArray(nf.content) && depth + 1 < maxDepth) {
					const sub = formatForwardNodes(nf.content, { selfId, maxNodes: 8, maxChars: 600, maxDepth, depth: depth + 1 });
					if (sub.text) {
						bodyText = bodyText.replace('【合并转发】', `\n${sub.text}`).trim();
					}
				} else if (nf.id && !nestedForwardIds.includes(nf.id)) {
					nestedForwardIds.push(nf.id);
				}
			}
		} else {
			const segs = parseCqString(String(rawContent ?? ''));
			const parsed = segmentsToText(segs, { selfId });
			bodyText = parsed.text;
			for (const img of parsed.images) {
				if (images.length < 2) images.push(img);
			}
			for (const nf of parsed.forwards) {
				if (nf.id && !nestedForwardIds.includes(nf.id)) nestedForwardIds.push(nf.id);
			}
		}

		bodyText = String(bodyText || '').replace(/\s*\n\s*/g, ' ').trim();
		if (!bodyText) bodyText = '【空消息】';
		const line = `${indent}- ${nick}: ${bodyText.slice(0, 220)}`;
		if (lines.length > 0 && totalLen + line.length + 1 > maxChars) break;
		lines.push(line);
		totalLen += line.length + 1;
		usedNodes += 1;
	}

	if (list.length > usedNodes && lines.length > 0) {
		lines.push(`${indent}…（合并转发共 ${list.length} 条，已展示前 ${usedNodes} 条）`);
	}

	return {
		text: lines.join('\n'),
		count: usedNodes,
		totalCount: list.length,
		images,
		nestedForwardIds
	};
}

export function buildTextSegments(text, { replyId = '' } = {}) {
	const segs = [];
	if (replyId) segs.push({ type: 'reply', data: { id: String(replyId) } });
	segs.push({ type: 'text', data: { text: String(text ?? '') } });
	return segs;
}

export function buildGroupAtTextSegments(text, { replyId = '', atUserId = '' } = {}) {
	const segs = [];
	if (replyId) segs.push({ type: 'reply', data: { id: String(replyId) } });
	if (atUserId) {
		segs.push({ type: 'at', data: { qq: String(atUserId) } });
		segs.push({ type: 'text', data: { text: ' ' } });
	}
	segs.push({ type: 'text', data: { text: String(text ?? '') } });
	return segs;
}

export function buildFaceSegment(faceId) {
	return [{ type: 'face', data: { id: String(faceId) } }];
}

export function buildImageSegment(file, { summary = '' } = {}) {
	const data = { file: String(file ?? '') };
	if (summary) data.summary = String(summary);
	return { type: 'image', data };
}

export function buildRecordSegment(file) {
	return { type: 'record', data: { file: String(file ?? '') } };
}

export function buildVideoSegment(file, { thumb = '' } = {}) {
	const data = { file: String(file ?? '') };
	if (thumb) data.thumb = String(thumb);
	return { type: 'video', data };
}

export function buildForwardNode({ userId = '10000', nickname = '小鱼', content }) {
	return {
		type: 'node',
		data: {
			user_id: String(userId),
			nickname: String(nickname),
			content
		}
	};
}

export function buildJsonSegment(data) {
	return { type: 'json', data: { data: typeof data === 'string' ? data : JSON.stringify(data ?? {}) } };
}

export function buildMusicSegment({ type = 'qq', id = '', url = '', audio = '', title = '' } = {}) {
	return { type: 'music', data: { type, id: String(id), url, audio, title } };
}

export function buildDiceSegment() {
	return { type: 'dice', data: {} };
}

export function buildRpsSegment() {
	return { type: 'rps', data: {} };
}

/** 归一化 OneBot 11 消息、私聊自发回显（message_sent）及私聊/群聊通知事件（recall / poke / ban / input_status）。 */
export function normalizeNoticeEvent(ev, { selfId = '' } = {}) {
	if (!ev || ev.post_type !== 'notice') return null;
	const self = String(selfId || ev.self_id || '');
	if (ev.notice_type === 'friend_recall') {
		const uid = String(ev.user_id ?? '');
		if (!uid) return null;
		return {
			kind: 'friend_recall',
			channelId: `private:${uid}`,
			userId: uid,
			messageId: String(ev.message_id ?? '')
		};
	}
	if (ev.notice_type === 'group_recall') {
		const gid = String(ev.group_id ?? '');
		if (!gid) return null;
		return {
			kind: 'group_recall',
			channelId: `group:${gid}`,
			groupId: gid,
			userId: String(ev.user_id ?? ''),
			messageId: String(ev.message_id ?? '')
		};
	}
	if (ev.notice_type === 'group_ban') {
		const gid = String(ev.group_id ?? '');
		const uid = String(ev.user_id ?? '');
		if (!gid || !uid) return null;
		return {
			kind: 'group_ban',
			channelId: `group:${gid}`,
			groupId: gid,
			userId: uid,
			operatorId: String(ev.operator_id ?? ''),
			subType: String(ev.sub_type ?? ''),
			duration: Number(ev.duration) || 0,
			targetsSelf: self !== '' && uid === self
		};
	}
	if (ev.notice_type === 'friend_input_status' || (ev.notice_type === 'notify' && ev.sub_type === 'input_status')) {
		const uid = String(ev.user_id ?? '');
		if (!uid) return null;
		return {
			kind: 'friend_input_status',
			channelId: `private:${uid}`,
			userId: uid,
			status: Number(ev.status ?? ev.event_type ?? 0)
		};
	}
	if (ev.notice_type === 'notify' && ev.sub_type === 'poke') {
		const gid = ev.group_id ? String(ev.group_id) : null;
		const target = String(ev.target_id ?? '');
		const sender = String(ev.sender_id ?? ev.user_id ?? '');
		if (!sender || sender === self || (self && target && target !== self)) return null;
		return {
			kind: gid ? 'group_poke' : 'friend_poke',
			channel: 'qq',
			chatType: gid ? 'group' : 'private',
			channelId: gid ? `group:${gid}` : `private:${sender}`,
			targetId: gid || sender,
			groupId: gid,
			userId: sender,
			subType: gid ? 'normal' : 'friend',
			mentioned: Boolean(gid),
			messageId: `poke-${Date.now()}`,
			text: '【戳了你一下】',
			images: [],
			timeMs: Number.isFinite(Number(ev.time)) && Number(ev.time) > 0 ? Number(ev.time) * 1000 : Date.now()
		};
	}
	if (ev.notice_type === 'bot_offline') {
		return {
			kind: 'bot_offline',
			reason: String(ev.message || ev.reason || ev.tag || 'QQ 账号离线或被风控下线'),
			timeMs: Number.isFinite(Number(ev.time)) && Number(ev.time) > 0 ? Number(ev.time) * 1000 : Date.now()
		};
	}
	if (ev.notice_type === 'group_increase' || ev.notice_type === 'group_decrease') {
		const gid = String(ev.group_id ?? '');
		return gid ? {
			kind: ev.notice_type,
			channelId: `group:${gid}`,
			groupId: gid,
			userId: String(ev.user_id ?? ''),
			operatorId: String(ev.operator_id ?? ''),
			subType: String(ev.sub_type ?? ''),
			targetsSelf: self !== '' && String(ev.user_id ?? '') === self
		} : null;
	}
	if (ev.notice_type === 'group_admin' || ev.notice_type === 'group_upload' || ev.notice_type === 'group_card' || ev.notice_type === 'essence' || ev.notice_type === 'group_msg_emoji_like') {
		const gid = String(ev.group_id ?? '');
		return gid ? {
			kind: ev.notice_type,
			channelId: `group:${gid}`,
			groupId: gid,
			userId: String(ev.user_id ?? ev.sender_id ?? ''),
			operatorId: String(ev.operator_id ?? ''),
			messageId: String(ev.message_id ?? ''),
			subType: String(ev.sub_type ?? ''),
			cardNew: String(ev.card_new ?? ''),
			file: ev.file ?? null,
			likes: ev.likes ?? null
		} : null;
	}
	if (ev.notice_type === 'friend_add') {
		const uid = String(ev.user_id ?? '');
		return uid ? { kind: 'friend_add', channelId: `private:${uid}`, userId: uid } : null;
	}
	if (ev.notice_type === 'notify') {
		const sub = String(ev.sub_type ?? '');
		if (sub === 'profile_like' || sub === 'title' || sub === 'group_name') {
			const gid = ev.group_id ? String(ev.group_id) : null;
			return {
				kind: `notify_${sub}`,
				channelId: gid ? `group:${gid}` : `private:${String(ev.operator_id ?? ev.user_id ?? '')}`,
				groupId: gid,
				userId: String(ev.operator_id ?? ev.user_id ?? ''),
				subType: sub,
				title: String(ev.title ?? ''),
				nameNew: String(ev.name_new ?? ''),
				times: Number(ev.times) || 1
			};
		}
	}
	return null;
}

export function normalizeRequestEvent(ev) {
	if (!ev || ev.post_type !== 'request') return null;
	const flag = String(ev.flag ?? '');
	if (!flag) return null;
	if (ev.request_type === 'friend') {
		return {
			kind: 'request_friend',
			requestType: 'friend',
			userId: String(ev.user_id ?? ''),
			comment: sanitizeUserText(ev.comment ?? ''),
			flag,
			timeMs: Number.isFinite(Number(ev.time)) && Number(ev.time) > 0 ? Number(ev.time) * 1000 : Date.now()
		};
	}
	if (ev.request_type === 'group') {
		return {
			kind: 'request_group',
			requestType: 'group',
			subType: String(ev.sub_type ?? 'add'),
			groupId: String(ev.group_id ?? ''),
			userId: String(ev.user_id ?? ''),
			comment: sanitizeUserText(ev.comment ?? ''),
			flag,
			timeMs: Number.isFinite(Number(ev.time)) && Number(ev.time) > 0 ? Number(ev.time) * 1000 : Date.now()
		};
	}
	return null;
}

export function normalizeMessageEvent(ev, { selfId = '' } = {}) {
	if (!ev) return null;
	if (ev.post_type === 'notice') return normalizeNoticeEvent(ev, { selfId });
	if (ev.post_type === 'request') return normalizeRequestEvent(ev);
	if (ev.post_type !== 'message' && ev.post_type !== 'message_sent') return null;

	const chatType = ev.message_type === 'group' ? 'group' : ev.message_type === 'private' ? 'private' : null;
	if (!chatType) return null;

	// 部分桥接端只在 raw_message 提供 CQ 码，同时把 message 留成空数组/空串。
	const segments = Array.isArray(ev.message) && ev.message.length ? ev.message
		: parseCqString(typeof ev.message === 'string' && ev.message.trim() ? ev.message : ev.raw_message ?? '');
	const self = String(selfId || ev.self_id || '');
	const { text, images, records, videos, forwards, replyId, atSelf, mentionedUsers } = segmentsToText(segments, { selfId: self });
	const rawUserId = String(ev.user_id ?? ev.sender?.user_id ?? '');
	const peerId = ev.post_type === 'message_sent' && chatType === 'private'
		? String(ev.target_id ?? rawUserId)
		: rawUserId;
	const groupId = chatType === 'group' ? String(ev.group_id ?? '') : null;
	const sender = ev.sender ?? {};

	return {
		kind: ev.post_type === 'message_sent' ? 'message_sent' : 'message',
		channel: 'qq',
		chatType,
		channelId: chatType === 'group' ? `group:${groupId}` : `private:${peerId}`,
		targetId: chatType === 'group' ? groupId : peerId,
		groupId,
		userId: rawUserId,
		nickname: String(sender.card || sender.nickname || ev.nickname || ''),
		senderIsBot: [sender.is_bot, sender.robot, ev.is_bot].some(v => /^(?:1|true)$/i.test(String(v).trim())),
		subType: String(ev.sub_type ?? ''),
		messageId: String(ev.message_id ?? ''),
		replyId,
		mentioned: chatType === 'private' ? true : atSelf,
		mentionedUsers,
		text,
		images,
		records,
		videos,
		forwards,
		timeMs: Number.isFinite(Number(ev.time)) && Number(ev.time) > 0 ? Number(ev.time) * 1000 : Date.now()
	};
}
