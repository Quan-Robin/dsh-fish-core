/**
 * ccv3-codec.js —— 零依赖 Character Card V3 (chara_card_v3 v3.0) 标准编解码与互通模块：
 * 1. 纯 Node PNG tEXt ('ccv3' / 'chara') 块无损读写与标准 IEEE CRC32 校验；
 * 2. 导出现有人设 + 安全范围世界书 (global/private) + 人格信念/小怪癖为 CCv3 JSON 或自包含 PNG 角色卡；
 * 3. 解析外部 SillyTavern/RisuAI CCv2/CCv3 JSON 或 PNG 角色卡并支持 dry-run 预览与防重复导入。
 */
import { readFileSync } from 'node:fs';
import { DEFAULT_WHALE_GIRL_PERSONA } from './presets.js';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
	const tbl = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
		}
		tbl[n] = c >>> 0;
	}
	return tbl;
})();

export function crc32(buf) {
	const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
	let c = 0xffffffff;
	for (let i = 0; i < b.length; i++) {
		c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

export function extractPngTextChunks(pngBuf) {
	const buf = Buffer.isBuffer(pngBuf) ? pngBuf : Buffer.from(pngBuf || []);
	if (buf.length < 16 || !buf.subarray(0, 8).equals(PNG_SIG)) {
		return null;
	}
	const chunks = {};
	let offset = 8;
	while (offset + 12 <= buf.length) {
		const len = buf.readUInt32BE(offset);
		const type = buf.toString('ascii', offset + 4, offset + 8);
		const dataStart = offset + 8;
		const dataEnd = dataStart + len;
		if (dataEnd + 4 > buf.length) break;
		if (type === 'tEXt') {
			const data = buf.subarray(dataStart, dataEnd);
			const nul = data.indexOf(0);
			if (nul > 0) {
				const key = data.subarray(0, nul).toString('latin1');
				const val = data.subarray(nul + 1).toString('utf8');
				chunks[key] = val;
			}
		}
		offset = dataEnd + 4;
		if (type === 'IEND') break;
	}
	return chunks;
}

function makePngChunk(type, dataBuf) {
	const typeBuf = Buffer.from(type, 'ascii');
	const lenBuf = Buffer.allocUnsafe(4);
	lenBuf.writeUInt32BE(dataBuf.length, 0);
	const crcInput = Buffer.concat([typeBuf, dataBuf]);
	const crcBuf = Buffer.allocUnsafe(4);
	crcBuf.writeUInt32BE(crc32(crcInput), 0);
	return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

export function injectPngTextChunks(pngBuf, chunksMap = {}) {
	const buf = Buffer.isBuffer(pngBuf) ? pngBuf : Buffer.from(pngBuf || []);
	if (buf.length < 16 || !buf.subarray(0, 8).equals(PNG_SIG)) {
		throw new Error('无效 PNG 图片头部');
	}
	const replaceKeys = new Set(Object.keys(chunksMap));
	const outParts = [PNG_SIG];
	let inserted = false;
	let offset = 8;

	const buildTextChunk = (k, v) => {
		const keyBuf = Buffer.from(String(k), 'latin1');
		const valBuf = Buffer.from(String(v ?? ''), 'utf8');
		return makePngChunk('tEXt', Buffer.concat([keyBuf, Buffer.from([0]), valBuf]));
	};

	while (offset + 12 <= buf.length) {
		const len = buf.readUInt32BE(offset);
		const type = buf.toString('ascii', offset + 4, offset + 8);
		const dataStart = offset + 8;
		const dataEnd = dataStart + len;
		const totalEnd = dataEnd + 4;
		if (totalEnd > buf.length) break;

		if (type === 'tEXt') {
			const nul = buf.subarray(dataStart, dataEnd).indexOf(0);
			const k = nul > 0 ? buf.subarray(dataStart, dataStart + nul).toString('latin1') : '';
			if (replaceKeys.has(k)) {
				offset = totalEnd;
				continue;
			}
		}

		if (type === 'IEND' && !inserted) {
			for (const [k, v] of Object.entries(chunksMap)) {
				outParts.push(buildTextChunk(k, v));
			}
			inserted = true;
		}
		outParts.push(buf.subarray(offset, totalEnd));
		offset = totalEnd;
		if (type === 'IEND') break;
	}

	if (!inserted) {
		throw new Error('PNG 缺少 IEND 结束块');
	}
	return Buffer.concat(outParts);
}

export function exportPersonaToCcv3({ config = {}, identityStore = null, worldbookStore = null, sharedSpace = null, now = Date.now() } = {}) {
	const p = { ...DEFAULT_WHALE_GIRL_PERSONA, ...(config?.persona || {}) };
	const safeEntries = (worldbookStore?.listEntries?.() ?? [])
		.filter((e) => e && !String(e.scope || '').startsWith('group:'))
		.slice(0, 80);

	const characterBook = {
		name: `${p.name || '小鱼'}的世界书`,
		entries: safeEntries.map((e, idx) => ({
			id: idx + 1,
			name: String(e.name || '条目'),
			keys: Array.isArray(e.keys) ? e.keys : [],
			secondary_keys: Array.isArray(e.secondaryKeys) ? e.secondaryKeys : [],
			selective: Array.isArray(e.secondaryKeys) && e.secondaryKeys.length > 0,
			constant: Boolean(e.constant),
			insertion_order: Number(e.priority) || 100,
			enabled: e.enabled !== 0 && e.enabled !== false,
			content: String(e.content || ''),
			extensions: { scope: String(e.scope || 'global') }
		}))
	};

	const stances = identityStore?.listStances?.(8) ?? [];
	const quirks = identityStore?.listQuirks?.(6) ?? [];
	const jokes = (sharedSpace?.listInsideJokes?.({ ownerId: 'user:master', limit: 20 }) ?? [])
		.map((j) => ({ phrase: j.phrase, meaning: j.meaning }));

	return {
		spec: 'chara_card_v3',
		spec_version: '3.0',
		data: {
			name: String(p.name || '小鱼'),
			nickname: String(p.name || '小鱼'),
			description: String(p.corePrompt || ''),
			personality: String(p.voiceRules || ''),
			scenario: `${p.name || '小鱼'}与${p.masterName || '主人'}的日常熟人陪伴空间（风格：${p.styleMode || 'natural'}）`,
			first_mes: `嗨，${p.masterName || '你'}在干嘛呢，我刚好冒泡看一眼。`,
			mes_example: '',
			creator_notes: 'Exported from dsh-fish-core v0.3 Track A CCv3 codec',
			system_prompt: '',
			post_history_instructions: '',
			alternate_greetings: [],
			group_only_greetings: ['路过瞄一眼你们在聊啥～'],
			tags: ['dsh-fish-core', String(p.templateId || 'whale_girl')],
			creator: 'dsh-fish-core',
			character_version: '0.3.0',
			creation_date: Math.floor(now / 1000),
			modification_date: Math.floor(now / 1000),
			assets: [{ type: 'icon', uri: 'ccdefault:', name: 'main', ext: 'png' }],
			character_book: characterBook,
			extensions: {
				dsh_fish_core: {
					templateId: p.templateId || 'whale_girl',
					masterName: p.masterName || '',
					styleMode: p.styleMode || 'natural',
					forbiddenTopics: p.forbiddenTopics || '',
					stances: stances.map((s) => ({ topic: s.topic, stance: s.stance, strength: s.strength })),
					quirks: quirks.map((q) => ({ kind: q.kind, description: q.description, triggerCue: q.trigger_cue || '' })),
					insideJokes: jokes
				}
			}
		}
	};
}

export function exportPersonaToCcv3Png({ card, basePngBytes = null } = {}) {
	if (!card || typeof card !== 'object') throw new Error('缺少 CCv3 卡片数据');
	const pngBase = basePngBytes
		? (Buffer.isBuffer(basePngBytes) ? basePngBytes : Buffer.from(basePngBytes))
		: readFileSync(new URL('../../assets/icon-180.png', import.meta.url));
	const b64 = Buffer.from(JSON.stringify(card), 'utf8').toString('base64');
	return injectPngTextChunks(pngBase, { ccv3: b64, chara: b64 });
}

export function parseCcv3Payload(input) {
	if (!input) return { ok: false, error: '空角色卡数据' };
	let obj = null;
	let sourceKind = 'json';

	if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
		const buf = Buffer.from(input);
		if (buf.length >= 16 && buf.subarray(0, 8).equals(PNG_SIG)) {
			sourceKind = 'png';
			const chunks = extractPngTextChunks(buf);
			const b64 = chunks?.ccv3 || chunks?.chara;
			if (!b64) return { ok: false, error: 'PNG 中未发现 ccv3 或 chara 角色卡数据块' };
			try {
				obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
			} catch {
				return { ok: false, error: 'PNG 角色卡 Base64 JSON 解析失败' };
			}
		} else {
			try {
				obj = JSON.parse(buf.toString('utf8'));
			} catch {
				return { ok: false, error: '二进制内容既不是有效 PNG 也不是 JSON' };
			}
		}
	} else if (typeof input === 'string') {
		const trimmed = input.trim();
		if (trimmed.startsWith('{')) {
			try { obj = JSON.parse(trimmed); } catch { return { ok: false, error: 'JSON 字符串解析失败' }; }
		} else {
			const cleanB64 = trimmed.replace(/^data:[^;]+;base64,/i, '');
			const decoded = Buffer.from(cleanB64, 'base64');
			if (decoded.length >= 16 && decoded.subarray(0, 8).equals(PNG_SIG)) {
				return parseCcv3Payload(decoded);
			}
			try {
				obj = JSON.parse(decoded.toString('utf8'));
			} catch {
				return { ok: false, error: '无法识别的字符串角色卡格式（需 JSON 或 Base64 PNG）' };
			}
		}
	} else if (typeof input === 'object') {
		obj = input;
	}

	if (!obj || typeof obj !== 'object') {
		return { ok: false, error: '角色卡对象无效' };
	}

	const spec = String(obj.spec || (obj.data ? 'chara_card_v2' : 'chara_card_v1'));
	const version = String(obj.spec_version || (spec === 'chara_card_v3' ? '3.0' : '2.0'));
	const data = obj.data && typeof obj.data === 'object' ? obj.data : obj;
	const name = String(data.name || data.nickname || '').trim().slice(0, 48);
	const corePrompt = String(data.description || data.system_prompt || '').trim().slice(0, 2400);
	const voiceRules = [data.personality, data.scenario].filter(Boolean).map((x) => String(x).trim()).join('\n').slice(0, 1200);
	const ext = data.extensions?.dsh_fish_core ?? {};

	const rawBook = data.character_book?.entries;
	const entriesArr = Array.isArray(rawBook) ? rawBook : (rawBook && typeof rawBook === 'object' ? Object.values(rawBook) : []);
	const worldbookEntries = entriesArr
		.map((e) => ({
			name: String(e?.name || e?.comment || '导入设定').trim().slice(0, 80),
			keys: Array.isArray(e?.keys) ? e.keys.map((x) => String(x).trim()).filter(Boolean) : [],
			secondaryKeys: Array.isArray(e?.secondary_keys) ? e.secondary_keys.map((x) => String(x).trim()).filter(Boolean) : [],
			constant: Boolean(e?.constant),
			priority: Number(e?.insertion_order ?? e?.priority) || 100,
			enabled: e?.enabled !== false,
			content: String(e?.content || '').trim().slice(0, 4000)
		}))
		.filter((e) => e.content.length > 0 && (e.constant || e.keys.length > 0));

	const warnings = [];
	if (!name) warnings.push('角色卡缺少 name 字段');
	if (!corePrompt) warnings.push('角色卡 description 为空');

	return {
		ok: Boolean(name || corePrompt),
		sourceKind,
		spec,
		version,
		card: obj,
		personaPatch: {
			...(name ? { name } : {}),
			...(corePrompt ? { corePrompt } : {}),
			...(voiceRules ? { voiceRules } : {}),
			...(ext.masterName ? { masterName: String(ext.masterName).slice(0, 32) } : {}),
			...(ext.styleMode ? { styleMode: String(ext.styleMode).slice(0, 24) } : {}),
			...(ext.forbiddenTopics ? { forbiddenTopics: String(ext.forbiddenTopics).slice(0, 500) } : {})
		},
		worldbookEntries,
		identityItems: {
			stances: Array.isArray(ext.stances) ? ext.stances : [],
			quirks: Array.isArray(ext.quirks) ? ext.quirks : []
		},
		warnings
	};
}

export function applyCcv3Import({
	parsed,
	saveConfig = null,
	worldbookStore = null,
	identityStore = null,
	scope = 'global',
	dryRun = false
} = {}) {
	if (!parsed || !parsed.ok) {
		return { ok: false, error: parsed?.error || '无效角色卡解析结果' };
	}
	const existing = new Set(
		(worldbookStore?.listEntries?.() ?? []).map((e) => `${e.name}::${String(e.content || '').slice(0, 80)}`)
	);
	let importedEntries = 0;
	let skippedEntries = 0;

	for (const entry of parsed.worldbookEntries || []) {
		const sig = `${entry.name}::${String(entry.content || '').slice(0, 80)}`;
		if (existing.has(sig)) {
			skippedEntries += 1;
			continue;
		}
		if (!dryRun && worldbookStore?.addEntry) {
			worldbookStore.addEntry({ ...entry, scope });
		}
		existing.add(sig);
		importedEntries += 1;
	}

	let importedIdentity = 0;
	if (!dryRun && identityStore) {
		for (const s of parsed.identityItems?.stances || []) {
			if (s?.topic && s?.stance) {
				identityStore.upsertStance({ topic: s.topic, stance: s.stance, strength: Number(s.strength) || 0.7 });
				importedIdentity += 1;
			}
		}
		for (const q of parsed.identityItems?.quirks || []) {
			if (q?.description) {
				identityStore.upsertQuirk({ kind: q.kind || 'habit', description: q.description, triggerCue: q.triggerCue || '' });
				importedIdentity += 1;
			}
		}
	} else {
		importedIdentity = (parsed.identityItems?.stances?.length || 0) + (parsed.identityItems?.quirks?.length || 0);
	}

	if (!dryRun && typeof saveConfig === 'function' && Object.keys(parsed.personaPatch || {}).length > 0) {
		saveConfig({ persona: parsed.personaPatch });
	}

	return {
		ok: true,
		dryRun: Boolean(dryRun),
		spec: parsed.spec,
		version: parsed.version,
		personaPatch: parsed.personaPatch,
		importedEntries,
		skippedEntries,
		importedIdentity,
		warnings: parsed.warnings || []
	};
}
