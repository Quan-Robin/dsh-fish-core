/**
 * stickers.js —— 鲸鱼娘原创表情包与本地收藏表情管理、意图桥接、标签补全与安全发送控制。
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { FACE_NAMES, findFaceIdsByTag } from '../channels/onebot.js';
import { isDistantStage } from '../affect/relations.js';

const IMAGE_MIME_BY_EXT = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.gif': 'image/gif'
};

const MAX_STICKER_BYTES = 4 * 1024 * 1024;
const MIN_INBOUND_STICKER_BYTES = 256;
const INBOUND_MAX_ITEMS = 500;
const INBOUND_MAX_TOTAL_BYTES = 200 * 1024 * 1024;
const AUTO_MACHINE_NAME_RE = /^(?:whale-\d+|img[_-]?\d+|dsc[_-]?\d+|pxl[_-]?\d+|screenshot|[0-9a-f]{8,}|\d{5,})$/i;

/** 纯 JS 零依赖 64-bit 图像感知指纹（基于图片主体分段能量差分生成 16 位十六进制 pHash）。 */
export function computeStickerPhash(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 16) return '0000000000000000';
	const start = Math.min(32, Math.floor(buffer.length * 0.1));
	const body = buffer.subarray(start);
	const buckets = new Float64Array(64);
	const step = Math.max(1, body.length / 64);
	for (let i = 0; i < 64; i++) {
		const lo = Math.floor(i * step);
		const hi = Math.max(lo + 1, Math.min(body.length, Math.floor((i + 1) * step)));
		let sum = 0;
		for (let j = lo; j < hi; j++) sum += body[j];
		buckets[i] = sum / (hi - lo);
	}
	const sorted = Float64Array.from(buckets).sort();
	const median = (sorted[31] + sorted[32]) / 2;
	let hiHex = 0n;
	for (let i = 0; i < 64; i++) {
		if (buckets[i] >= median) hiHex |= (1n << BigInt(63 - i));
	}
	return hiHex.toString(16).padStart(16, '0');
}

export function phashDistanceHex(a, b) {
	if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
	try {
		let x = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
		let dist = 0;
		while (x > 0n) {
			dist += Number(x & 1n);
			x >>= 1n;
		}
		return dist;
	} catch {
		return 64;
	}
}

const INTENT_SIGNAL_RULES = [
	{ re: /(?:哈哈+|笑死|好笑|乐了|草|偷笑|嘻嘻|嘿嘿|坏笑|得意)/i, tags: ['偷笑', '笑死', '开心', '坏笑'], emotions: ['playful', 'amused', 'happy'] },
	{ re: /(?:晚安|好梦|睡了|困死|困了|哈欠|好困|熬夜|早点睡|睡觉)/i, tags: ['晚安', '困', '困困', '睡觉'], emotions: ['sleepy', 'calm'] },
	{ re: /(?:哼|气鼓鼓|生气|烦死|讨厌|过分|傲娇|哄我|不理你)/i, tags: ['气鼓鼓', '哼', '生气', '傲娇'], emotions: ['pout', 'annoyed', 'playful'] },
	{ re: /(?:委屈|难过|哭哭|呜+|抱抱|心疼|emo|好累|安慰|求抱抱|贴贴)/i, tags: ['委屈', '抱抱', '安慰', '贴贴', '哭哭'], emotions: ['sad', 'empathetic', 'affectionate'] },
	{ re: /(?:害羞|脸红|捂脸|不好意思|社死|夸|谢谢|喜欢|爱你|爱你哟)/i, tags: ['害羞', '捂脸', '贴贴', '喜欢', '开心'], emotions: ['shy', 'warm', 'affectionate'] },
	{ re: /(?:无语|沉默|服了|麻了|盯+|emmm?|裂开|绝了|无言)/i, tags: ['无语', '盯', '沉默', 'emm'], emotions: ['deadpan', 'speechless'] },
	{ re: /(?:震惊|离谱|卧槽|真的吗|尊嘟假嘟|吓死|懵|惊讶|吃一鲸|什么鬼)/i, tags: ['惊讶', '震惊', '吃一鲸', '懵', '问号'], emotions: ['surprised', 'shocked'] },
	{ re: /(?:加油|冲鸭|牛啊|厉害|稳|真棒|点赞|比心|打call|好耶)/i, tags: ['加油', '赞', '开心', '打call'], emotions: ['encouraging', 'excited', 'happy'] },
	{ re: /(?:摸鱼|下班|躺平|摆烂|周末|休息|好饿|饿了|奶茶|干饭)/i, tags: ['摸鱼', '躺平', '摆烂', '奶茶', '饿'], emotions: ['relaxed', 'chill', 'lazy'] }
];

const FILENAME_SEMANTIC_HINTS = {
	'乖鲸': { tags: ['乖巧', '乖鲸', '可爱', '贴贴'], emotions: ['warm', 'happy'], scenes: ['casual', 'bonding'], safeInDistress: true },
	'压压鲸': { tags: ['压压惊', '抱抱', '安慰', '冷静'], emotions: ['empathetic', 'calm'], scenes: ['comfort', 'shock'], safeInDistress: true },
	'吃一鲸': { tags: ['吃惊', '震惊', '惊讶', '吃瓜'], emotions: ['surprised', 'shocked'], scenes: ['reaction', 'banter'], safeInDistress: false },
	'吃白饭': { tags: ['干饭', '吃饭', '吃白饭', '日常'], emotions: ['relaxed', 'playful'], scenes: ['casual', 'daily'], safeInDistress: false },
	'吃鲸': { tags: ['惊讶', '震惊', '吃鲸', '哇'], emotions: ['surprised', 'amused'], scenes: ['reaction', 'group'], safeInDistress: false },
	'哼': { tags: ['哼', '气鼓鼓', '傲娇', '不满'], emotions: ['pout', 'playful'], scenes: ['banter', 'teasing'], safeInDistress: false },
	'喜欢': { tags: ['喜欢', '心动', '爱心', '贴贴', '开心'], emotions: ['affectionate', 'warm'], scenes: ['bonding', 'compliment'], safeInDistress: true },
	'困': { tags: ['困', '睡觉', '晚安', '哈欠'], emotions: ['sleepy', 'tired'], scenes: ['night', 'rest'], safeInDistress: true },
	'在': { tags: ['在吗', '冒头', '打卡', '回应'], emotions: ['happy', 'curious'], scenes: ['greeting', 'casual'], safeInDistress: true },
	'奶茶': { tags: ['奶茶', '开心', '快乐水', '摸鱼'], emotions: ['happy', 'relaxed'], scenes: ['casual', 'daily'], safeInDistress: true },
	'委屈': { tags: ['委屈', '难过', '哭哭', '蹭蹭', '安慰'], emotions: ['sad', 'vulnerable'], scenes: ['comfort', 'distress'], safeInDistress: true },
	'小鲸': { tags: ['小鲸鱼', '可爱', '日常', '乖巧'], emotions: ['warm', 'calm'], scenes: ['casual'], safeInDistress: true },
	'得意': { tags: ['得意', '偷笑', '骄傲', '坏笑'], emotions: ['smug', 'playful'], scenes: ['banter', 'achievement'], safeInDistress: false },
	'快动啊': { tags: ['催更', '快动啊', '着急', '摸鱼'], emotions: ['playful', 'impatient'], scenes: ['banter', 'group'], safeInDistress: false },
	'思考': { tags: ['思考', '认真', '想一想', '疑惑'], emotions: ['curious', 'thoughtful'], scenes: ['utility', 'casual'], safeInDistress: true },
	'抱鲸': { tags: ['抱抱', '贴贴', '安慰', '抱紧'], emotions: ['affectionate', 'empathetic'], scenes: ['comfort', 'bonding'], safeInDistress: true },
	'摆尾': { tags: ['开心', '摆尾', '俏皮', '好耶'], emotions: ['happy', 'playful'], scenes: ['casual', 'greeting'], safeInDistress: true },
	'摸摸': { tags: ['摸头', '摸摸', '安慰', '乖', '抱抱'], emotions: ['gentle', 'empathetic', 'warm'], scenes: ['comfort', 'bonding'], safeInDistress: true },
	'日常': { tags: ['日常', '发呆', '悠闲', '摸鱼'], emotions: ['calm', 'relaxed'], scenes: ['casual'], safeInDistress: true },
	'晕': { tags: ['晕', '头疼', '麻了', '无语'], emotions: ['dizzy', 'tired'], scenes: ['reaction', 'complaint'], safeInDistress: false },
	'晚安': { tags: ['晚安', '睡觉', '困', '好梦'], emotions: ['sleepy', 'calm'], scenes: ['night', 'goodbye'], safeInDistress: true },
	'来了': { tags: ['来了', '登场', '回应', '打招呼'], emotions: ['excited', 'happy'], scenes: ['greeting', 'group'], safeInDistress: true },
	'极度不适': { tags: ['极度不适', '无语', '离谱', '麻了'], emotions: ['deadpan', 'annoyed'], scenes: ['banter', 'absurd'], safeInDistress: false },
	'柠檬鲸': { tags: ['柠檬', '酸了', '羡慕', '吃醋'], emotions: ['jealous', 'playful'], scenes: ['banter', 'teasing'], safeInDistress: false },
	'气鲸': { tags: ['气鼓鼓', '生气', '哼', '闹脾气'], emotions: ['pout', 'annoyed'], scenes: ['banter', 'complaint'], safeInDistress: false },
	'海里': { tags: ['潜水', '海里', '摸鱼', '路过'], emotions: ['calm', 'chill'], scenes: ['casual', 'group'], safeInDistress: true },
	'游泳圈': { tags: ['悠闲', '躺平', '度假', '摸鱼'], emotions: ['relaxed', 'happy'], scenes: ['casual', 'rest'], safeInDistress: true },
	'炸毛': { tags: ['炸毛', '震惊', '慌张', '惊吓'], emotions: ['shocked', 'flustered'], scenes: ['reaction', 'teasing'], safeInDistress: false },
	'补脑': { tags: ['补脑', '头秃', '思考', '学不动'], emotions: ['tired', 'deadpan'], scenes: ['utility', 'complaint'], safeInDistress: false },
	'让我康康': { tags: ['让我康康', '吃瓜', '偷看', '好奇'], emotions: ['curious', 'playful'], scenes: ['group', 'banter'], safeInDistress: false },
	'辣鱼鱼': { tags: ['辣眼睛', '震惊', '无语', '离谱'], emotions: ['deadpan', 'shocked'], scenes: ['banter', 'absurd'], safeInDistress: false },
	'问号': { tags: ['问号', '疑惑', '真的吗', '不懂'], emotions: ['confused', 'curious'], scenes: ['reaction', 'casual'], safeInDistress: false },
	'饿': { tags: ['饿', '干饭', '想吃东西', '委屈'], emotions: ['hungry', 'playful'], scenes: ['daily', 'casual'], safeInDistress: true },
	'鲸骨开': { tags: ['惊讶', '震惊', '脑洞', '爆发'], emotions: ['excited', 'shocked'], scenes: ['reaction', 'meme'], safeInDistress: false }
};

export function normalizeStickerTags(input, maxItems = 24) {
	const raw = Array.isArray(input)
		? input
		: String(input ?? '').split(/[,，、;\s]+/);
	const seen = new Set();
	const out = [];
	for (const item of raw) {
		const clean = String(item ?? '').trim().slice(0, 32);
		if (!clean) continue;
		const key = clean.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(clean);
		if (out.length >= maxItems) break;
	}
	return out;
}

/** 根据中文文件名衍生语义标签；机器编号文件名返回需要补打标标记。 */
export function deriveTagsFromFilename(fileName) {
	const cleanName = basename(String(fileName ?? '').trim());
	const stem = cleanName.replace(/\.[^.]+$/, '').trim();
	if (!stem) return { title: '表情包', tags: [], emotions: [], scenes: [], safeInDistress: false, needsTagging: true };
	if (AUTO_MACHINE_NAME_RE.test(stem)) {
		return { title: stem, tags: [], emotions: [], scenes: [], safeInDistress: false, needsTagging: true };
	}
	const known = FILENAME_SEMANTIC_HINTS[stem];
	if (known) {
		return {
			title: stem,
			tags: normalizeStickerTags(known.tags),
			emotions: normalizeStickerTags(known.emotions, 8),
			scenes: normalizeStickerTags(known.scenes, 8),
			safeInDistress: Boolean(known.safeInDistress),
			needsTagging: false
		};
	}
	const hasCjk = /[\u4e00-\u9fff]/.test(stem);
	if (hasCjk) {
		return {
			title: stem,
			tags: normalizeStickerTags([stem]),
			emotions: ['playful'],
			scenes: ['casual'],
			safeInDistress: /抱|摸|安慰|晚安|睡|乖|喜欢/.test(stem),
			needsTagging: false
		};
	}
	return { title: stem, tags: [], emotions: [], scenes: [], safeInDistress: false, needsTagging: true };
}

/** 将口语文本中的情绪/意图线索映射为候选标签与情绪词。 */
export function inferStickerSignalsFromText(text, { emotion = '', tone = '', scene = '' } = {}) {
	const src = String(text ?? '');
	const tags = [];
	const emotions = [];
	for (const rule of INTENT_SIGNAL_RULES) {
		if (rule.re.test(src)) {
			tags.push(...rule.tags);
			emotions.push(...rule.emotions);
		}
	}
	const em = String(emotion ?? '').toLowerCase();
	if (/happy|warm|joy|开心|喜悦/.test(em)) { tags.push('开心', '贴贴'); emotions.push('happy', 'warm'); }
	if (/shy|羞/.test(em)) { tags.push('害羞', '捂脸'); emotions.push('shy'); }
	if (/sad|distress|低落|难过|委屈/.test(em)) { tags.push('委屈', '抱抱', '安慰'); emotions.push('sad', 'empathetic'); }
	if (/playful|tease|幽默|调皮/.test(em)) { tags.push('偷笑', '坏笑'); emotions.push('playful'); }
	if (/sleep|tired|困/.test(em) || scene === 'late_night') { tags.push('晚安', '困'); emotions.push('sleepy'); }
	const tn = String(tone ?? '').toLowerCase();
	if (/playful|teasing/.test(tn)) tags.push('偷笑', '摸鱼');
	if (/gentle|soft|warm/.test(tn)) tags.push('贴贴', '抱抱');
	return {
		tags: normalizeStickerTags(tags, 16),
		emotions: normalizeStickerTags(emotions, 8)
	};
}

/** 将关键词扩展至同一意图分类下的所有候选标签，释放 600+ 已打标表情包池。 */
export function expandStickerCategoryTags(query) {
	const raw = String(query ?? '').trim();
	if (!raw) return [];
	const qLower = raw.toLowerCase();
	const out = [...tokenizeQuery(raw)];
	for (const rule of INTENT_SIGNAL_RULES) {
		const matched = rule.re.test(raw) || rule.tags.some((t) => {
			const tl = String(t).toLowerCase();
			return tl === qLower || (qLower.length >= 2 && (tl.includes(qLower) || qLower.includes(tl)));
		});
		if (matched) out.push(...rule.tags);
	}
	return normalizeStickerTags(out, 16);
}

/**
 * 提取回复文本中的显式表情包指令，兼容：
 * - `[表情包:关键词]` / `【表情包：关键词】`
 * - `![描述](_stickers/@感觉)` / `![描述](_stickers/文件名)`
 * - `[收藏表情:名字|标签]`
 */
export function extractStickerTagDirective(text) {
	const src = String(text ?? '');
	let directive = '';
	let directiveCount = 0;
	const collectItems = [];

	let cleaned = src.replace(/[\[【]表情包\s*[:：]\s*([^\]】\r\n]{1,40})[\]】]/g, (_, tag) => {
		const cleanTag = String(tag ?? '').trim();
		if (cleanTag) {
			directiveCount += 1;
			if (!directive) directive = cleanTag;
		}
		return '';
	});
	cleaned = cleaned.replace(/!\[([^\]\r\n]*)\]\(\s*(?:\.?[\\/])?_stickers[\\/]@?([^)\r\n]{1,64})\s*\)/gi, (_, alt, target) => {
		const t = String(target ?? '').replace(/\.[^.]+$/, '').trim();
		const fallback = String(alt ?? '').trim();
		const resolved = t || fallback;
		if (resolved) {
			directiveCount += 1;
			if (!directive) directive = resolved;
		}
		return '';
	});
	cleaned = cleaned.replace(/[\[【](?:收藏表情|存表情)\s*[:：]\s*([^\]】\n|｜]{1,30})(?:[|｜]([^\]】\n]{1,60}))?[\]】]/g, (_, name, tags) => {
		const cleanName = String(name ?? '').trim();
		if (cleanName) collectItems.push({ name: cleanName, tags: normalizeStickerTags(tags, 8) });
		return '';
	});
	cleaned = cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

	return {
		hasDirective: Boolean(directive),
		directive,
		directiveCount,
		collectItems,
		cleanedText: cleaned
	};
}

function tokenizeQuery(str) {
	const raw = String(str ?? '').trim().toLowerCase();
	if (!raw) return [];
	return raw.split(/[\s,，。.!！?？、;；:：()（）\[\]【】]+/).map((s) => s.trim()).filter(Boolean);
}

/** 计算单张表情包与上下文/关键词的匹配分值。 */
export function scoreStickerMatch(sticker, criteria = {}) {
	if (!sticker || sticker.enabled === false) return 0;
	if (criteria.allowDistressOnly && !sticker.safeInDistress) return 0;

	const q = String(criteria.query ?? '').trim().toLowerCase();
	const text = String(criteria.text ?? '').trim().toLowerCase();
	const emotion = String(criteria.emotion ?? '').trim().toLowerCase();
	const tone = String(criteria.tone ?? '').trim().toLowerCase();
	const scene = String(criteria.scene ?? '').trim().toLowerCase();
	const queryTokens = tokenizeQuery(criteria.query);
	const extraTags = normalizeStickerTags(criteria.tags, 16).map((t) => t.toLowerCase());

	let score = 0;
	const tags = (sticker.tags ?? []).map((t) => String(t).toLowerCase());
	const emotions = (sticker.emotions ?? []).map((e) => String(e).toLowerCase());
	const tones = (sticker.tones ?? []).map((t) => String(t).toLowerCase());
	const scenes = (sticker.scenes ?? []).map((s) => String(s).toLowerCase());
	const title = String(sticker.title ?? '').toLowerCase();
	const caption = String(sticker.caption ?? '').toLowerCase();
	const idLower = String(sticker.id ?? '').toLowerCase();

	if (q) {
		if (idLower === q || title === q) score += 12;
		else if (title.includes(q) || caption.includes(q)) score += 6;
		for (const tag of tags) {
			if (tag === q) score += 10;
			else if (tag.includes(q) || q.includes(tag)) score += 5;
		}
		for (const tok of queryTokens) {
			if (tags.includes(tok)) score += 6;
			else if (tags.some((tag) => tag.includes(tok))) score += 3;
			if (emotions.includes(tok)) score += 4;
			if (title.includes(tok)) score += 3;
		}
	}

	for (const t of extraTags) {
		if (tags.includes(t)) score += 6;
		else if (tags.some((tag) => tag.includes(t) || t.includes(tag))) score += 3;
		if (title === t) score += 6;
	}

	if (text) {
		for (const tag of tags) {
			if (tag.length >= 2 && text.includes(tag)) score += 4;
		}
		if (title.length >= 2 && text.includes(title)) score += 4;
	}

	if (emotion) {
		if (emotions.includes(emotion)) score += 5;
		else if (emotions.some((e) => e.includes(emotion) || emotion.includes(e))) score += 2.5;
	}
	if (tone) {
		if (tones.includes(tone)) score += 3.5;
		else if (tones.some((t) => t.includes(tone) || tone.includes(t))) score += 1.5;
	}
	if (scene) {
		if (scenes.includes(scene)) score += 2.5;
		else if (scenes.some((s) => s.includes(scene) || scene.includes(s))) score += 1;
	}

	return score;
}

function atomicWriteJson(filePath, data) {
	const dir = resolve(filePath, '..');
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}`;
	writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
	renameSync(tmp, filePath);
}

function safeResolveChild(baseDir, fileName) {
	const base = resolve(String(baseDir ?? ''));
	const cleanName = basename(String(fileName ?? '').trim());
	if (!cleanName || cleanName === '.' || cleanName === '..') return '';
	const candidate = resolve(base, cleanName);
	if (candidate !== base && !candidate.startsWith(`${base}${process.platform === 'win32' ? '\\' : '/'}`)) {
		return '';
	}
	return candidate;
}

function parseVisionTagsOutput(rawText) {
	const txt = String(rawText ?? '').trim();
	if (!txt || /看不清|无法识别|看不到/.test(txt)) return [];
	return normalizeStickerTags(
		txt.replace(/^(?:标签|关键词|tags?)\s*[:：]/i, '').split(/[,，、;；\n]+/).map((s) => s.replace(/[。！!?.]+$/g, '').trim()).filter((s) => s.length >= 1 && s.length <= 12),
		8
	);
}

export class StickerPackStore {
	/**
	 * @param {{ bundledDir?: string, userDir?: string, log?: Function, now?: Function }} opts
	 */
	constructor(opts = {}) {
		this.bundledDir = opts.bundledDir ? resolve(opts.bundledDir) : '';
		this.userDir = opts.userDir ? resolve(opts.userDir) : '';
		this.log = typeof opts.log === 'function' ? opts.log : () => {};
		this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
		this.lastSentByChannel = new Map();
		this.recentIdsByChannel = new Map();
		this.recentTagsByChannel = new Map();
		this.hourHistoryByChannel = new Map();
	}

	_readManifestFile(dir) {
		if (!dir) return { items: [], overrides: {} };
		const fp = join(dir, 'manifest.json');
		if (!existsSync(fp)) return { items: [], overrides: {} };
		try {
			const parsed = JSON.parse(readFileSync(fp, 'utf8'));
			if (Array.isArray(parsed)) return { items: parsed, overrides: {} };
			return {
				items: Array.isArray(parsed?.items) ? parsed.items : (Array.isArray(parsed?.stickers) ? parsed.stickers : []),
				overrides: (parsed?.overrides && typeof parsed.overrides === 'object') ? parsed.overrides : {}
			};
		} catch (err) {
			this.log('warn', `[fish-core] 读取表情包清单失败 (${fp}): ${err?.message ?? err}`);
			return { items: [], overrides: {} };
		}
	}

	_normalizeEntry(raw, sourceDir, source, override = null) {
		const merged = { ...(raw ?? {}), ...(override ?? {}) };
		const id = String(merged.id ?? '').trim();
		let file = basename(String(merged.file ?? '').trim());
		if (!id || !file) return null;
		const userFile = override?.file && this.userDir && safeResolveChild(this.userDir, file);
		const resolvedDir = userFile && existsSync(userFile) ? this.userDir : sourceDir;
		// Old tag overrides can name the bundled PNG. A real user image still takes priority.
		if (source === 'bundled' && resolvedDir === sourceDir && file === `${id}.png` && raw.file === `${id}.webp`) {
			file = raw.file;
		}
		const fullPath = safeResolveChild(resolvedDir, file);
		const ext = extname(file).toLowerCase();
		const mimeType = IMAGE_MIME_BY_EXT[ext] ?? '';
		const imageExists = Boolean(fullPath && mimeType && existsSync(fullPath));
		return {
			id,
			file,
			filePath: fullPath,
			mimeType,
			imageExists,
			source,
			sha1: String(merged.sha1 ?? '').trim(),
			character: String(merged.character ?? '鲸鱼娘').trim() || '鲸鱼娘',
			style: String(merged.style ?? 'chibi').trim() || 'chibi',
			title: String(merged.title ?? id).trim() || id,
			caption: String(merged.caption ?? '').trim(),
			tags: normalizeStickerTags(merged.tags),
			emotions: normalizeStickerTags(merged.emotions, 12),
			tones: normalizeStickerTags(merged.tones, 12),
			scenes: normalizeStickerTags(merged.scenes, 12),
			safeInDistress: Boolean(merged.safeInDistress),
			enabled: merged.enabled !== false
		};
	}

	_loadAll() {
		const bundled = this._readManifestFile(this.bundledDir);
		const user = this._readManifestFile(this.userDir);
		const byId = new Map();

		for (const item of bundled.items) {
			const id = String(item?.id ?? '').trim();
			if (!id) continue;
			const entry = this._normalizeEntry(item, this.bundledDir, 'bundled', user.overrides?.[id] ?? null);
			if (entry) byId.set(entry.id, entry);
		}
		for (const item of user.items) {
			const id = String(item?.id ?? '').trim();
			if (!id) continue;
			const entry = this._normalizeEntry(item, this.userDir, 'custom', user.overrides?.[id] ?? null);
			if (entry) byId.set(entry.id, entry);
		}
		return [...byId.values()];
	}

	list({ query = '', tag = '', emotion = '', scene = '', filter = 'all', enabledOnly = false, offset = 0, limit = 0 } = {}) {
		const all = this._loadAll();
		const q = String(query ?? '').trim().toLowerCase();
		const tFilter = String(tag ?? '').trim().toLowerCase();
		const eFilter = String(emotion ?? '').trim().toLowerCase();
		const sFilter = String(scene ?? '').trim().toLowerCase();
		const mode = String(filter ?? 'all').toLowerCase();

		const filtered = all.filter((s) => {
			if (enabledOnly && !s.enabled) return false;
			if (mode === 'tagged' && s.tags.length === 0) return false;
			if (mode === 'untagged' && s.tags.length > 0) return false;
			if (mode === 'bundled' && s.source !== 'bundled') return false;
			if (mode === 'custom' && s.source !== 'custom') return false;
			if (tFilter && !s.tags.some((t) => t.toLowerCase().includes(tFilter))) return false;
			if (eFilter && !s.emotions.some((e) => e.toLowerCase().includes(eFilter))) return false;
			if (sFilter && !s.scenes.some((sc) => sc.toLowerCase().includes(sFilter))) return false;
			if (q) {
				const hay = [s.id, s.title, s.caption, s.character, ...s.tags, ...s.emotions, ...s.tones, ...s.scenes].join(' ').toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});

		const off = Math.max(0, Number(offset) || 0);
		const lim = Math.max(0, Number(limit) || 0);
		return lim > 0 ? filtered.slice(off, off + lim) : (off > 0 ? filtered.slice(off) : filtered);
	}

	getById(id) {
		const key = String(id ?? '').trim();
		if (!key) return null;
		return this._loadAll().find((s) => s.id === key) ?? null;
	}

	readImage(id) {
		const item = this.getById(id);
		if (!item || !item.imageExists || !item.filePath || !item.mimeType) {
			return { ok: false, error: 'sticker_not_found' };
		}
		try {
			const bytes = readFileSync(item.filePath);
			return {
				ok: true,
				id: item.id,
				title: item.title,
				filePath: item.filePath,
				mimeType: item.mimeType,
				bytes,
				base64: bytes.toString('base64')
			};
		} catch (err) {
			return { ok: false, error: err?.message ?? 'read_failed' };
		}
	}

	updateTags(id, patch = {}) {
		if (!this.userDir) throw new Error('未配置表情包用户覆盖目录');
		const existing = this.getById(id);
		if (!existing) throw new Error(`未找到表情包: ${id}`);

		const user = this._readManifestFile(this.userDir);
		const curOverride = user.overrides?.[existing.id] && typeof user.overrides[existing.id] === 'object'
			? { ...user.overrides[existing.id] }
			: {};

		if (patch.title !== undefined) curOverride.title = String(patch.title ?? '').trim().slice(0, 48) || existing.title;
		if (patch.caption !== undefined) curOverride.caption = String(patch.caption ?? '').trim().slice(0, 160);
		if (patch.character !== undefined) curOverride.character = String(patch.character ?? '').trim().slice(0, 32) || existing.character;
		if (patch.tags !== undefined) curOverride.tags = normalizeStickerTags(patch.tags);
		if (patch.emotions !== undefined) curOverride.emotions = normalizeStickerTags(patch.emotions, 12);
		if (patch.tones !== undefined) curOverride.tones = normalizeStickerTags(patch.tones, 12);
		if (patch.scenes !== undefined) curOverride.scenes = normalizeStickerTags(patch.scenes, 12);
		if (patch.safeInDistress !== undefined) curOverride.safeInDistress = Boolean(patch.safeInDistress);
		if (patch.enabled !== undefined) curOverride.enabled = Boolean(patch.enabled);

		const idx = user.items.findIndex((x) => x && x.id === existing.id);
		if (idx >= 0) {
			user.items[idx] = { ...user.items[idx], ...curOverride, id: existing.id };
		} else {
			user.overrides[existing.id] = curOverride;
		}
		atomicWriteJson(join(this.userDir, 'manifest.json'), {
			version: 2,
			updatedAt: this.now(),
			items: user.items,
			overrides: user.overrides
		});
		return this.getById(existing.id);
	}

	registerCustom({ id, fileName, buffer, title, caption = '', tags = [], emotions = [], tones = [], scenes = [], safeInDistress = false }) {
		if (!this.userDir) throw new Error('未配置表情包存储目录');
		const cleanId = String(id ?? '').trim().replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]/g, '-').slice(0, 48);
		if (!cleanId) throw new Error('无效表情包 ID');
		const dest = safeResolveChild(this.userDir, fileName);
		const ext = extname(dest).toLowerCase();
		if (!dest || !IMAGE_MIME_BY_EXT[ext]) throw new Error('仅支持 png/jpg/jpeg/webp/gif 图片');
		if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('图片内容为空');

		if (!existsSync(this.userDir)) mkdirSync(this.userDir, { recursive: true });
		writeFileSync(dest, buffer);
		const sha1 = createHash('sha1').update(buffer).digest('hex');

		const user = this._readManifestFile(this.userDir);
		const entry = {
			id: cleanId,
			file: basename(dest),
			sha1,
			title: String(title ?? cleanId).trim().slice(0, 48) || cleanId,
			character: '鲸鱼娘',
			style: 'chibi',
			caption: String(caption ?? '').trim().slice(0, 160),
			tags: normalizeStickerTags(tags),
			emotions: normalizeStickerTags(emotions, 12),
			tones: normalizeStickerTags(tones, 12),
			scenes: normalizeStickerTags(scenes, 12),
			safeInDistress: Boolean(safeInDistress),
			enabled: true
		};
		const idx = user.items.findIndex((x) => x && x.id === cleanId);
		if (idx >= 0) user.items[idx] = entry;
		else user.items.push(entry);
		atomicWriteJson(join(this.userDir, 'manifest.json'), {
			version: 2,
			updatedAt: this.now(),
			items: user.items,
			overrides: user.overrides
		});
		return this.getById(cleanId);
	}

	/**
	 * 从本地目录（如原 dsh-fish-soul/workspace/_stickers）批量导入表情包到 userDir，
	 * 自动按 SHA-1 去重、支持传入外部标签映射表或文件名语义派生标签。绝不改动源目录。
	 */
	importFromDirectory(srcDir, { copyFiles = true, tagMap = null, defaultCharacter = '鲸鱼娘', maxFiles = 1000 } = {}) {
		if (!this.userDir) throw new Error('未配置表情包用户存储目录');
		const resolvedSrc = resolve(String(srcDir ?? ''));
		if (!resolvedSrc || !existsSync(resolvedSrc)) {
			return { ok: false, error: `源目录不存在: ${resolvedSrc}` };
		}

		mkdirSync(this.userDir, { recursive: true });
		const user = this._readManifestFile(this.userDir);
		const byId = new Map();
		const bySha1 = new Map();
		for (const item of user.items) {
			if (!item?.id) continue;
			byId.set(item.id, item);
			if (item.sha1) bySha1.set(item.sha1, item);
		}

		const files = readdirSync(resolvedSrc).slice(0, maxFiles);
		let added = 0;
		let updatedTags = 0;
		let skipped = 0;
		let untaggedRemaining = 0;

		for (const fname of files) {
			const ext = extname(fname).toLowerCase();
			if (!IMAGE_MIME_BY_EXT[ext]) { skipped += 1; continue; }
			const srcPath = join(resolvedSrc, fname);
			let st;
			try { st = statSync(srcPath); } catch { skipped += 1; continue; }
			if (!st.isFile() || st.size <= 0 || st.size > MAX_STICKER_BYTES) { skipped += 1; continue; }

			const bytes = readFileSync(srcPath);
			const sha1 = createHash('sha1').update(bytes).digest('hex');
			const stem = fname.replace(/\.[^.]+$/, '').trim();
			const mapHit = (tagMap && (tagMap[stem] || tagMap[fname])) || null;
			const derived = deriveTagsFromFilename(fname);

			const targetFile = basename(fname);
			const existing = bySha1.get(sha1) || byId.get(stem) || null;
			if (copyFiles) {
				const dstPath = safeResolveChild(this.userDir, existing?.file || targetFile);
				if (dstPath && !existsSync(dstPath)) {
					copyFileSync(srcPath, dstPath);
				}
			}

			const mergedTags = normalizeStickerTags([
				...(existing?.tags ?? []),
				...(mapHit?.tags ?? []),
				...derived.tags
			]);
			const mergedEmotions = normalizeStickerTags([
				...(existing?.emotions ?? []),
				...(mapHit?.emotions ?? []),
				...derived.emotions
			], 12);
			const mergedScenes = normalizeStickerTags([
				...(existing?.scenes ?? []),
				...(mapHit?.scenes ?? []),
				...derived.scenes
			], 12);

			const nextTitle = String(mapHit?.title || existing?.title || (derived.title && !AUTO_MACHINE_NAME_RE.test(derived.title) ? derived.title : (mergedTags[0] || stem))).slice(0, 48);
			const nextSafeDistress = mapHit?.safeInDistress !== undefined
				? Boolean(mapHit.safeInDistress)
				: Boolean(existing?.safeInDistress || derived.safeInDistress);

			if (existing) {
				const prevLen = (existing.tags ?? []).length;
				existing.sha1 = sha1;
				existing.title = nextTitle;
				existing.tags = mergedTags;
				existing.emotions = mergedEmotions;
				existing.scenes = mergedScenes;
				existing.safeInDistress = nextSafeDistress;
				if (mapHit?.caption) existing.caption = String(mapHit.caption).slice(0, 160);
				if (mergedTags.length > prevLen) updatedTags += 1;
				else skipped += 1;
			} else {
				const safeIdBase = stem.replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]/g, '-') || sha1.slice(0, 10);
				let id = safeIdBase;
				if (byId.has(id)) id = `${safeIdBase}-${sha1.slice(0, 6)}`;
				const rec = {
					id,
					file: targetFile,
					sha1,
					title: nextTitle,
					character: String(mapHit?.character || defaultCharacter),
					style: 'chibi',
					caption: String(mapHit?.caption || '').slice(0, 160),
					tags: mergedTags,
					emotions: mergedEmotions,
					tones: normalizeStickerTags(mapHit?.tones ?? [], 12),
					scenes: mergedScenes,
					safeInDistress: nextSafeDistress,
					enabled: true
				};
				user.items.push(rec);
				byId.set(id, rec);
				bySha1.set(sha1, rec);
				added += 1;
			}
			if (mergedTags.length === 0) untaggedRemaining += 1;
		}

		atomicWriteJson(join(this.userDir, 'manifest.json'), {
			version: 2,
			updatedAt: this.now(),
			items: user.items,
			overrides: user.overrides
		});
		return {
			ok: true,
			added,
			updatedTags,
			skipped,
			untaggedRemaining,
			stats: this.getStats()
		};
	}

	/** 对仍无标签的表情包调用宿主视觉模型批量补齐标签。 */
	async tagUntaggedWithVision(visionFn, { limit = 24 } = {}) {
		if (typeof visionFn !== 'function') {
			return { ok: false, error: '当前未挂载视觉模型回调' };
		}
		const untagged = this._loadAll().filter((s) => s.imageExists && s.tags.length === 0).slice(0, Math.max(1, Number(limit) || 24));
		let tagged = 0;
		let failed = 0;
		const prompt = '这是一张聊天表情包（多为鲸鱼娘/二次元可爱风格）。请根据画面表情、动作和图片上文字，给出 3~6 个简短中文标签词（例如：开心, 贴贴, 无语, 气鼓鼓, 委屈, 晚安），仅输出用逗号分隔的词，不要多余解释。看不清只回复：看不清';
		for (const item of untagged) {
			const img = this.readImage(item.id);
			if (!img.ok || !img.base64) { failed += 1; continue; }
			try {
				const raw = await visionFn(prompt, [{ data: img.base64, mediaType: img.mimeType, name: item.file }]);
				const tags = parseVisionTagsOutput(raw);
				if (tags.length === 0) { failed += 1; continue; }
				this.updateTags(item.id, {
					title: tags[0],
					tags,
					emotions: tags.slice(0, 3),
					safeInDistress: tags.some((t) => /抱|摸|安慰|晚安|睡|乖|喜欢|暖/.test(t))
				});
				tagged += 1;
			} catch {
				failed += 1;
			}
		}
		return { ok: true, processed: untagged.length, tagged, failed, stats: this.getStats() };
	}

	match({ query = '', text = '', emotion = '', tone = '', scene = '', tags = [], allowDistressOnly = false, limit = 8 } = {}) {
		const candidates = this._loadAll().filter((s) => s.enabled && s.imageExists && s.tags.length > 0);
		const inferred = inferStickerSignalsFromText(text, { emotion, tone, scene });
		const combinedTags = normalizeStickerTags([...(Array.isArray(tags) ? tags : []), ...inferred.tags], 20);
		const combinedEmotion = emotion || inferred.emotions[0] || '';
		const scored = [];
		for (const item of candidates) {
			const score = scoreStickerMatch(item, {
				query,
				text,
				emotion: combinedEmotion,
				tone,
				scene,
				tags: combinedTags,
				allowDistressOnly
			});
			if (score > 0) scored.push({ sticker: item, score });
		}
		scored.sort((a, b) => b.score - a.score || a.sticker.id.localeCompare(b.sticker.id));
		return scored.slice(0, Math.max(1, Number(limit) || 8));
	}

	_recordSent(channelId, stickerId, now, db = null, { directiveTag = '' } = {}) {
		if (!channelId || !stickerId) return;
		const cid = String(channelId);
		this.lastSentByChannel.set(cid, { id: stickerId, at: now });
		const prevRecent = (this.recentIdsByChannel.get(cid) ?? []).filter((id) => id !== stickerId);
		prevRecent.unshift(stickerId);
		this.recentIdsByChannel.set(cid, prevRecent.slice(0, 8));
		const cleanTag = String(directiveTag ?? '').trim().toLowerCase();
		if (cleanTag) {
			const prevTags = (this.recentTagsByChannel.get(cid) ?? []).filter((t) => t !== cleanTag);
			prevTags.unshift(cleanTag);
			this.recentTagsByChannel.set(cid, prevTags.slice(0, 4));
		}
		const prevHours = (this.hourHistoryByChannel.get(cid) ?? []).filter((ts) => (now - ts) < 3600_000);
		prevHours.push(now);
		this.hourHistoryByChannel.set(cid, prevHours);
		try {
			db?.prepare('UPDATE sticker_items SET use_count = use_count + 1, last_used_at = ?, updated_at = ? WHERE id = ?')
				.run(now, now, stickerId);
		} catch { /* 统计不可用不改变送达结果 */ }
	}

	markSent(channelId, stickerId, now = this.now(), db = null, opts = {}) {
		return this._recordSent(channelId, stickerId, now, db, opts);
	}

	/** 同步当前清单至 SQLite sticker_items 表（供 Bandit 反馈与 7 天去重评分）。 */
	syncCatalogToDb(db) {
		if (!db) return 0;
		const ts = this.now();
		const all = this._loadAll();
		const stmt = db.prepare(`
			INSERT INTO sticker_items (
				id, file, source, origin_group, phash, title, caption,
				tags_json, emotions_json, tones_json, scenes_json,
				safe_in_distress, enabled, created_at, updated_at
			) VALUES (?, ?, ?, '', '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				file = excluded.file,
				source = excluded.source,
				title = excluded.title,
				caption = excluded.caption,
				tags_json = excluded.tags_json,
				emotions_json = excluded.emotions_json,
				tones_json = excluded.tones_json,
				scenes_json = excluded.scenes_json,
				safe_in_distress = excluded.safe_in_distress,
				updated_at = excluded.updated_at
		`);
		for (const s of all) {
			stmt.run(
				s.id, s.file, s.source, s.title, s.caption,
				JSON.stringify(s.tags), JSON.stringify(s.emotions), JSON.stringify(s.tones), JSON.stringify(s.scenes),
				s.safeInDistress ? 1 : 0, s.enabled ? 1 : 0, ts, ts
			);
		}
		return all.length;
	}

	/** 群聊入站表情包收集（含尺寸/隐私启发过滤、64 位 pHash <= 6 去重与 500 张 / 200MB 配额 LRU）。 */
	collectInboundSticker(db, {
		buffer,
		ext = '.png',
		groupId = '',
		senderId = '',
		title = '',
		tags = [],
		textHint = ''
	} = {}) {
		if (!this.userDir) return { ok: false, reason: 'no_user_dir' };
		if (!Buffer.isBuffer(buffer) || buffer.length < MIN_INBOUND_STICKER_BYTES || buffer.length > MAX_STICKER_BYTES) {
			return { ok: false, reason: 'invalid_size' };
		}
		const cleanHint = String(textHint ?? '');
		if (/(?:二维码|收款码|微信扫码|身份证|手机号|验证码|密码)/.test(cleanHint)) {
			return { ok: false, reason: 'privacy_filtered' };
		}
		const cleanExt = IMAGE_MIME_BY_EXT[String(ext).toLowerCase()] ? String(ext).toLowerCase() : '.png';
		const phash = computeStickerPhash(buffer);

		if (db) {
			const existingRows = db.prepare("SELECT id, phash FROM sticker_items WHERE phash <> ''").all();
			for (const row of existingRows) {
				if (phashDistanceHex(phash, row.phash) <= 6) {
					return { ok: false, duplicate: true, existingId: row.id, phash };
				}
			}
		}

		const gid = String(groupId || '').trim();
		const id = `in_${gid || 'priv'}_${phash.slice(0, 10)}`;
		const fileName = `${id}${cleanExt}`;
		const registered = this.registerCustom({
			id,
			fileName,
			buffer,
			title: title || `群收表情_${phash.slice(0, 4)}`,
			tags: tags.length > 0 ? tags : ['群表情', '梗图'],
			emotions: ['playful'],
			scenes: ['group', 'banter'],
			safeInDistress: false
		});

		const ts = this.now();
		if (db && registered) {
			db.prepare(`
				INSERT INTO sticker_items (
					id, file, source, origin_group, phash, title, caption,
					tags_json, emotions_json, tones_json, scenes_json,
					safe_in_distress, enabled, created_at, updated_at
				) VALUES (?, ?, 'inbound', ?, ?, ?, '', ?, '["playful"]', '[]', '["group","banter"]', 0, 1, ?, ?)
				ON CONFLICT(id) DO UPDATE SET origin_group = excluded.origin_group, phash = excluded.phash, updated_at = excluded.updated_at
			`).run(registered.id, registered.file, gid, phash, registered.title, JSON.stringify(registered.tags), ts, ts);

			const inboundRows = db.prepare("SELECT id, file, last_used_at, created_at FROM sticker_items WHERE source = 'inbound' ORDER BY COALESCE(NULLIF(last_used_at,0), created_at) ASC").all();
			let totalBytes = 0;
			const sizes = new Map();
			for (const r of inboundRows) {
				const fp = safeResolveChild(this.userDir, r.file);
				let sz = 0;
				try { if (fp && existsSync(fp)) sz = statSync(fp).size; } catch { sz = 0; }
				sizes.set(r.id, sz);
				totalBytes += sz;
			}
			let remCount = inboundRows.length;
			for (const r of inboundRows) {
				if (remCount <= INBOUND_MAX_ITEMS && totalBytes <= INBOUND_MAX_TOTAL_BYTES) break;
				const fp = safeResolveChild(this.userDir, r.file);
				try { if (fp && existsSync(fp)) rmSync(fp, { force: true }); } catch { /* ignore */ }
				db.prepare('DELETE FROM sticker_items WHERE id = ?').run(r.id);
				remCount -= 1;
				totalBytes -= sizes.get(r.id) || 0;
			}
		}
		return { ok: true, id: registered.id, phash, originGroup: gid };
	}

	clearByGroup(db, groupId) {
		const gid = String(groupId ?? '').trim();
		if (!db || !gid) return 0;
		const rows = db.prepare('SELECT id, file FROM sticker_items WHERE origin_group = ?').all(gid);
		for (const r of rows) {
			if (this.userDir) {
				const fp = safeResolveChild(this.userDir, r.file);
				try { if (fp && existsSync(fp)) rmSync(fp, { force: true }); } catch { /* ignore */ }
			}
		}
		return db.prepare('DELETE FROM sticker_items WHERE origin_group = ?').run(gid).changes;
	}

	/** Bandit 反馈记录：replied(+1), mimicked(+2), ignored(-0.5), complained(-3，满 3 次自动禁用)。 */
	recordOutcome(db, { stickerId, ownerId = '', channelId = '', outcome = 'ignored', now = this.now() } = {}) {
		if (!db || !stickerId) return { ok: false };
		const weights = { replied: 1.0, mimicked: 2.0, ignored: -0.5, complained: -3.0 };
		const reward = weights[outcome] ?? 0;
		db.prepare(`
			INSERT INTO sticker_events (id, sticker_id, owner_id, channel_id, outcome, reward, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(`stev_${randomUUID()}`, String(stickerId), String(ownerId), String(channelId), String(outcome), reward, now);

		const row = db.prepare('SELECT id, reward_alpha, reward_beta, complaint_count FROM sticker_items WHERE id = ?').get(String(stickerId));
		if (!row) return { ok: true, reward, syncedItem: false };

		let alpha = Number(row.reward_alpha ?? 1.0);
		let beta = Number(row.reward_beta ?? 1.0);
		if (reward > 0) alpha += reward;
		else if (reward < 0) beta += Math.abs(reward);
		const complaints = Number(row.complaint_count || 0) + (outcome === 'complained' ? 1 : 0);
		db.prepare(`
			UPDATE sticker_items
			SET reward_alpha = ?, reward_beta = ?, complaint_count = ?,
				enabled = CASE WHEN ? >= 3 THEN 0 ELSE enabled END, updated_at = ?
			WHERE id = ?
		`).run(Number(alpha.toFixed(3)), Number(beta.toFixed(3)), complaints, complaints, now, row.id);
		return { ok: true, stickerId: row.id, outcome, reward, complaintCount: complaints, autoDisabled: complaints >= 3 };
	}

	/**
	 * 结合语气、情绪、Bandit 期望分、7 天重复惩罚 (-6)、生疏关系降权与危机门控挑选合适表情包。
	 */
	pickAutoSticker({
		db = null,
		channelId = '',
		ownerId = '',
		userText = '',
		replyText = '',
		emotion = '',
		tone = '',
		scene = '',
		crisis = false,
		distress = false,
		emojiP = null,
		relationStage = '',
		isGroup = false,
		config = {},
		now = this.now(),
		random = Math.random
	} = {}) {
		if (crisis || scene === 'practical_help' || scene === 'conflict_repair') return null;
		if (config?.enabled === false || config?.autoSend === false) return null;

		const parsed = extractStickerTagDirective(replyText);
		const cid = String(channelId ?? '');
		const last = cid ? this.lastSentByChannel.get(cid) : null;
		// 指令只是模型的选图建议，也受自动发送额度约束。只在网关确认送达后记账。
		const maxPerHour = Math.max(1, Number(config?.maxPerHour ?? 20));
		const hourCount = (this.hourHistoryByChannel.get(cid) ?? []).filter((ts) => (now - ts) < 3600_000).length;
		if (hourCount >= maxPerHour) return null;
		const cooldownMs = Math.max(0, Number(config?.cooldownMinutes ?? 2)) * 60_000;
		if (last && cooldownMs > 0 && (now - last.at) < cooldownMs) return null;
		const recentIds = new Set(cid ? (this.recentIdsByChannel.get(cid) ?? []) : []);

		const banditMap = new Map();
		const recentlyUsed7d = new Set();
		if (db) {
			try {
				for (const r of db.prepare('SELECT id, enabled, reward_alpha, reward_beta, last_used_at FROM sticker_items').all()) {
					banditMap.set(r.id, r);
					if (r.last_used_at > 0 && now - Number(r.last_used_at) <= 7 * 86_400_000) {
						recentlyUsed7d.add(r.id);
					}
				}
			} catch { /* ignore */ }
		}
		const distantRel = Boolean(relationStage && isDistantStage(relationStage));
		// 复用七天重复窗口。只检查匹配到的候选；一次明确抱怨不替其他群友作决定。
		let complaint = null;
		if (db && cid && ownerId) {
			try {
				complaint = db.prepare(`SELECT 1 FROM sticker_events
					WHERE sticker_id = ? AND owner_id = ? AND channel_id = ? AND outcome = 'complained'
					  AND created_at BETWEEN ? AND ? LIMIT 1`);
			} catch { /* 旧库无反馈表时保留原选择逻辑 */ }
		}
		const adjustWithBandit = (list) => list
			.filter((h) => {
				const bi = banditMap.get(h.sticker.id);
				return bi?.enabled !== 0 && !complaint?.get(h.sticker.id, ownerId, cid, now - 7 * 86_400_000, now);
			})
			.map((h) => {
				let s = h.score;
				const bi = banditMap.get(h.sticker.id);
				if (bi) {
					const a = Number(bi.reward_alpha ?? 1);
					const b = Number(bi.reward_beta ?? 1);
					s += (a / (a + b) - 0.5) * 4;
				}
				if (recentlyUsed7d.has(h.sticker.id)) s -= 6;
				if (distantRel && ((h.sticker.scenes || []).includes('bonding') || (h.sticker.emotions || []).includes('affectionate'))) {
					s -= 5;
				}
				return { ...h, score: Number(s.toFixed(3)) };
			})
			.sort((a, b) => b.score - a.score);

		if (parsed.hasDirective) {
			const expandedTags = expandStickerCategoryTags(parsed.directive);
			const hits = adjustWithBandit(this.match({
				query: parsed.directive,
				tags: expandedTags,
				text: `${replyText} ${userText}`,
				emotion,
				tone,
				scene,
				allowDistressOnly: Boolean(distress),
				limit: 24
			}));
			const fresh = hits.filter((h) => !recentIds.has(h.sticker.id));
			const base = fresh.length > 0 ? fresh : hits;
			let categoryPool = base;
			if (base.length > 0) {
				const bestScore = base[0].score;
				const threshold = Math.max(4, bestScore * 0.45);
				const fair = base.filter((h) => h.score >= threshold).slice(0, 16);
				categoryPool = fair.length > 0 ? fair : base.slice(0, 8);
			}
			const lastTags = cid ? (this.recentTagsByChannel.get(cid) ?? []) : [];
			const directiveLower = parsed.directive.toLowerCase();
			let pool = categoryPool;
			if (lastTags[0] && lastTags[0] === directiveLower && categoryPool.length > 1) {
				const rotated = categoryPool.filter((h) => String(h.sticker.title ?? '').trim().toLowerCase() !== lastTags[0]);
				if (rotated.length > 0) pool = rotated;
			}
			const picked = pool[Math.floor(random() * pool.length)] ?? pool[0] ?? null;
			if (picked?.sticker) {
				return { sticker: picked.sticker, via: 'directive', score: picked.score, directiveTag: parsed.directive };
			}
			return null;
		}

		const baseProb = isGroup
			? Math.max(0, Math.min(1, Number(config?.groupAutoSendProb ?? 0.24)))
			: Math.max(0, Math.min(1, Number(config?.autoSendProb ?? 0.38)));
		const affectFactor = Number.isFinite(Number(emojiP)) && emojiP !== null
			? Math.max(0, Math.min(1.5, Number(emojiP) / 0.14))
			: 1.0;
		const effectiveProb = distress ? baseProb * 0.5 * affectFactor : Math.min(0.85, baseProb * affectFactor);
		if (random() >= effectiveProb) return null;

		const candidates = adjustWithBandit(this.match({
			text: `${replyText} ${userText}`,
			emotion,
			tone,
			scene,
			allowDistressOnly: Boolean(distress),
			limit: 12
		})).filter((h) => h.score >= 3 && !recentIds.has(h.sticker.id));

		const fallbackCandidates = candidates.length > 0
			? candidates
			: adjustWithBandit(this.match({
				text: `${replyText} ${userText}`,
				emotion,
				tone,
				scene,
				allowDistressOnly: Boolean(distress),
				limit: 8
			})).filter((h) => h.score >= 1 && (!last || h.sticker.id !== last.id));

		if (fallbackCandidates.length === 0) return null;
		const topPool = fallbackCandidates.slice(0, Math.min(6, fallbackCandidates.length));
		const chosen = topPool[Math.floor(random() * topPool.length)] ?? topPool[0];
		return { sticker: chosen.sticker, via: 'auto', score: chosen.score };
	}

	getStats() {
		const all = this._loadAll();
		const uniqueTags = new Set();
		let bundled = 0;
		let custom = 0;
		let enabled = 0;
		let taggedCount = 0;
		let untaggedCount = 0;
		for (const s of all) {
			if (s.source === 'custom') custom += 1;
			else bundled += 1;
			if (s.enabled) enabled += 1;
			if (s.tags.length > 0) taggedCount += 1;
			else untaggedCount += 1;
			for (const t of s.tags) uniqueTags.add(t);
		}
		return {
			total: all.length,
			enabled,
			bundled,
			custom,
			taggedCount,
			untaggedCount,
			uniqueTagsCount: uniqueTags.size,
			qqFaceLabelCount: Object.keys(FACE_NAMES).length
		};
	}

	searchQqFaces(query = '', limit = 16) {
		return findFaceIdsByTag(query, limit);
	}
}
