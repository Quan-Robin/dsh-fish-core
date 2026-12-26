/**
 * soul-capsule.js —— 零依赖便携加密灵魂胶囊 (.fishsoul.json)（A13）：
 * - 打包：人设参数 (脱敏)、人格账本、安全作用域世界书 (排除 group:*)、共享手账与内部梗、主人关系记录；
 * - 校验与加密：强制附带 SHA-256 载荷完整性摘要，传入 passphrase 时启用 scrypt + AES-256-GCM 认证加密；
 * - 导入：支持 dryRun 预检与防重复合并，防篡改/密码错误时明确拒绝。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { withTransaction } from '../memory/db.js';
import { VALID_RELATION_STAGES } from '../affect/relations.js';

export const CAPSULE_FORMAT = 'dsh-fish-soul-capsule';
export const CAPSULE_VERSION = 2;
const DEFAULT_SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });

function capsuleCanonicalHeader(header) {
	return Buffer.from(JSON.stringify({
		format: header.format,
		version: header.version,
		createdAt: header.createdAt,
		encrypted: true,
		kdf: header.kdf,
		kdfParams: header.kdfParams,
		cipher: header.cipher
	}), 'utf8');
}

function clamp01(v, fallback) {
	const n = Number(v);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(0, Math.min(1, n));
}

function sha256Hex(text) {
	return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function buildSafePayload({ db = null, config = {}, identityStore = null, worldbookStore = null, sharedSpace = null, now = Date.now() } = {}) {
	const p = config?.persona && typeof config.persona === 'object' ? { ...config.persona } : {};
	const safeEntries = (worldbookStore?.listEntries?.() ?? [])
		.filter((e) => e && !String(e.scope || '').startsWith('group:'))
		.slice(0, 150)
		.map((e) => ({
			scope: String(e.scope || 'global'),
			name: String(e.name || '未命名条目'),
			keys: Array.isArray(e.keys) ? e.keys : [],
			secondaryKeys: Array.isArray(e.secondaryKeys) ? e.secondaryKeys : [],
			selectiveLogic: String(e.selective_logic || e.selectiveLogic || 'ANY'),
			constant: Boolean(e.constant),
			priority: Number(e.priority) || 100,
			enabled: e.enabled !== 0 && e.enabled !== false,
			content: String(e.content || '')
		}));

	const stances = (identityStore?.listStances?.(12) ?? []).map((s) => ({
		topic: s.topic,
		stance: s.stance,
		strength: Number(s.strength) || 0.7
	}));
	const quirks = (identityStore?.listQuirks?.(12) ?? []).map((q) => ({
		kind: q.kind,
		description: q.description,
		triggerCue: q.trigger_cue || ''
	}));

	const insideJokes = (sharedSpace?.listInsideJokes?.({ ownerId: 'user:master', limit: 60 }) ?? []).map((j) => ({
		phrase: j.phrase,
		meaning: j.meaning || '',
		originContext: j.origin_context || ''
	}));
	const artifacts = (sharedSpace?.listArtifacts?.({ ownerId: 'user:master', limit: 60 }) ?? []).map((a) => ({
		kind: a.kind || 'moment',
		title: a.title,
		detail: a.detail || '',
		moodTint: a.mood_tint || '',
		pinned: Boolean(a.pinned)
	}));

	const rel = db
		? db.prepare("SELECT stage, affinity, trust, dependence, respect, tension FROM relation_ledger WHERE owner_id = 'user:master'").get()
		: null;

	return {
		exportedAt: now,
		persona: {
			name: p.name || '小鱼',
			masterName: p.masterName || '',
			templateId: p.templateId || 'whale_girl',
			styleMode: p.styleMode || 'natural',
			corePrompt: p.corePrompt || '',
			voiceRules: p.voiceRules || '',
			forbiddenTopics: p.forbiddenTopics || ''
		},
		identity: { stances, quirks },
		worldbookEntries: safeEntries,
		sharedSpace: { insideJokes, artifacts },
		relation: rel || null
	};
}

export function exportSoulCapsule({
	db = null,
	config = {},
	identityStore = null,
	worldbookStore = null,
	sharedSpace = null,
	passphrase = '',
	now = Date.now()
} = {}) {
	const payload = buildSafePayload({ db, config, identityStore, worldbookStore, sharedSpace, now });
	const canonical = JSON.stringify(payload);
	const sha256 = sha256Hex(canonical);
	const pwd = String(passphrase || '');

	if (pwd) {
		const salt = randomBytes(16);
		const iv = randomBytes(12);
		const kdfParams = { ...DEFAULT_SCRYPT_PARAMS };
		const header = {
			format: CAPSULE_FORMAT,
			version: CAPSULE_VERSION,
			createdAt: now,
			encrypted: true,
			kdf: 'scrypt',
			kdfParams,
			cipher: 'aes-256-gcm'
		};
		const key = scryptSync(pwd, salt, 32, kdfParams);
		const cipher = createCipheriv('aes-256-gcm', key, iv);
		cipher.setAAD(capsuleCanonicalHeader(header));
		const encrypted = Buffer.concat([cipher.update(canonical, 'utf8'), cipher.final()]);
		const tag = cipher.getAuthTag();
		return {
			...header,
			salt: salt.toString('base64'),
			iv: iv.toString('base64'),
			tag: tag.toString('base64'),
			ciphertext: encrypted.toString('base64')
		};
	}

	return {
		format: CAPSULE_FORMAT,
		version: CAPSULE_VERSION,
		createdAt: now,
		encrypted: false,
		sha256,
		payload
	};
}

export function inspectSoulCapsule(rawCapsule, { passphrase = '' } = {}) {
	let capsule = rawCapsule;
	if (typeof rawCapsule === 'string') {
		try {
			capsule = JSON.parse(rawCapsule);
		} catch {
			return { ok: false, error: '胶囊 JSON 格式错误' };
		}
	}
	if (!capsule || typeof capsule !== 'object' || capsule.format !== CAPSULE_FORMAT) {
		return { ok: false, error: '无效的灵魂胶囊格式标识' };
	}

	let canonical = '';
	let payload = null;
	if (capsule.encrypted) {
		const pwd = String(passphrase || '');
		if (!pwd) return { ok: false, encrypted: true, error: '该灵魂胶囊已加密，请提供口令 passphrase' };
		try {
			const salt = Buffer.from(String(capsule.salt || ''), 'base64');
			const iv = Buffer.from(String(capsule.iv || ''), 'base64');
			const tag = Buffer.from(String(capsule.tag || ''), 'base64');
			const ciphertext = Buffer.from(String(capsule.ciphertext || ''), 'base64');
			const isV2 = Number(capsule.version) >= 2 && capsule.kdfParams && typeof capsule.kdfParams === 'object';
			const key = isV2
				? scryptSync(pwd, salt, 32, capsule.kdfParams)
				: scryptSync(pwd, salt, 32);
			const decipher = createDecipheriv('aes-256-gcm', key, iv);
			if (isV2) {
				decipher.setAAD(capsuleCanonicalHeader({
					format: capsule.format,
					version: capsule.version,
					createdAt: capsule.createdAt,
					kdf: capsule.kdf || 'scrypt',
					kdfParams: capsule.kdfParams,
					cipher: capsule.cipher || 'aes-256-gcm'
				}));
			}
			decipher.setAuthTag(tag);
			canonical = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
			payload = JSON.parse(canonical);
		} catch {
			return { ok: false, encrypted: true, error: '口令错误或胶囊密文已被篡改' };
		}
	} else {
		payload = capsule.payload;
		if (!payload || typeof payload !== 'object') {
			return { ok: false, error: '胶囊缺少 payload 数据体' };
		}
		canonical = JSON.stringify(payload);
	}

	const computed = sha256Hex(canonical);
	if (capsule.sha256 && computed !== capsule.sha256) {
		return { ok: false, encrypted: Boolean(capsule.encrypted), error: 'SHA-256 校验未通过：胶囊内容可能已损坏或被篡改' };
	}

	return {
		ok: true,
		format: capsule.format,
		version: capsule.version || CAPSULE_VERSION,
		encrypted: Boolean(capsule.encrypted),
		verified: Boolean(!capsule.sha256 || computed === capsule.sha256),
		sha256: computed,
		summary: {
			personaName: payload.persona?.name || '',
			stances: payload.identity?.stances?.length || 0,
			quirks: payload.identity?.quirks?.length || 0,
			worldbookEntries: payload.worldbookEntries?.length || 0,
			insideJokes: payload.sharedSpace?.insideJokes?.length || 0,
			artifacts: payload.sharedSpace?.artifacts?.length || 0,
			hasRelation: Boolean(payload.relation && typeof payload.relation === 'object'),
			includesMemories: false
		},
		payload
	};
}

export function importSoulCapsule({
	capsule,
	passphrase = '',
	dryRun = true,
	db = null,
	restoreRelation = true,
	saveConfig = null,
	worldbookStore = null,
	identityStore = null,
	sharedSpace = null
} = {}) {
	const check = inspectSoulCapsule(capsule, { passphrase });
	if (!check.ok) return check;
	const pl = check.payload;

	const existingWb = new Set(
		(worldbookStore?.listEntries?.() ?? []).map((e) => `${e.name}::${String(e.content || '').slice(0, 80)}`)
	);
	let wbAdded = 0;
	let wbSkipped = 0;
	for (const e of pl.worldbookEntries || []) {
		if (!e?.content) continue;
		const sig = `${e.name}::${String(e.content || '').slice(0, 80)}`;
		if (existingWb.has(sig)) {
			wbSkipped += 1;
			continue;
		}
		if (!dryRun && worldbookStore?.addEntry) {
			worldbookStore.addEntry(e);
		}
		existingWb.add(sig);
		wbAdded += 1;
	}

	const existingJokes = new Set(
		(sharedSpace?.listInsideJokes?.({ ownerId: 'user:master', limit: 100 }) ?? []).map((j) => j.phrase)
	);
	let jokesAdded = 0;
	for (const j of pl.sharedSpace?.insideJokes || []) {
		if (!j?.phrase || existingJokes.has(j.phrase)) continue;
		if (!dryRun && sharedSpace?.addInsideJoke) {
			sharedSpace.addInsideJoke({ ownerId: 'user:master', phrase: j.phrase, meaning: j.meaning, originContext: j.originContext });
		}
		existingJokes.add(j.phrase);
		jokesAdded += 1;
	}

	const existingArts = new Set(
		(sharedSpace?.listArtifacts?.({ ownerId: 'user:master', limit: 100 }) ?? []).map((a) => `${a.kind}::${a.title}`)
	);
	let artifactsAdded = 0;
	for (const a of pl.sharedSpace?.artifacts || []) {
		if (!a?.title) continue;
		const key = `${a.kind || 'moment'}::${a.title}`;
		if (existingArts.has(key)) continue;
		if (!dryRun && sharedSpace?.addArtifact) {
			sharedSpace.addArtifact({ ownerId: 'user:master', kind: a.kind || 'moment', title: a.title, detail: a.detail || '', moodTint: a.moodTint || '', pinned: Boolean(a.pinned) });
		}
		existingArts.add(key);
		artifactsAdded += 1;
	}

	let identityAdded = 0;
	if (!dryRun && identityStore) {
		for (const s of pl.identity?.stances || []) {
			if (s?.topic && s?.stance) {
				identityStore.upsertStance({ topic: s.topic, stance: s.stance, strength: Number(s.strength) || 0.7 });
				identityAdded += 1;
			}
		}
		for (const q of pl.identity?.quirks || []) {
			if (q?.description) {
				identityStore.upsertQuirk({ kind: q.kind || 'habit', description: q.description, triggerCue: q.triggerCue || '' });
				identityAdded += 1;
			}
		}
	} else {
		identityAdded = (pl.identity?.stances?.length || 0) + (pl.identity?.quirks?.length || 0);
	}

	let relationRestored = false;
	if (!dryRun && db && restoreRelation && pl.relation && typeof pl.relation === 'object') {
		const rel = pl.relation;
		const stage = VALID_RELATION_STAGES?.has?.(rel.stage) ? rel.stage : 'acquaintance';
		const affinity = clamp01(rel.affinity, 0.5);
		const trust = clamp01(rel.trust, 0.5);
		const dependence = clamp01(rel.dependence, 0.2);
		const respect = clamp01(rel.respect, 0.5);
		const tension = clamp01(rel.tension, 0.0);
		const ts = Date.now();
		withTransaction(db, () => {
			db.prepare(`
				INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
				VALUES ('user:master', ?, ?, ?, ?, ?, ?, '{}', ?)
				ON CONFLICT(owner_id) DO UPDATE SET
					stage = excluded.stage,
					affinity = excluded.affinity,
					trust = excluded.trust,
					dependence = excluded.dependence,
					respect = excluded.respect,
					tension = excluded.tension,
					updated_at = excluded.updated_at
			`).run(stage, affinity, trust, dependence, respect, tension, ts);
			db.prepare(`
				UPDATE person SET relation_stage = ?, trust_score = ?, intimacy_score = ?, updated_at = ?
				WHERE canonical_id = 'master'
			`).run(stage, trust, affinity, ts);
		});
		relationRestored = true;
	}

	if (!dryRun && typeof saveConfig === 'function' && pl.persona && Object.keys(pl.persona).length > 0) {
		saveConfig({ persona: pl.persona });
	}

	return {
		ok: true,
		dryRun: Boolean(dryRun),
		verified: check.verified,
		encrypted: check.encrypted,
		sha256: check.sha256,
		imported: {
			personaName: pl.persona?.name || '',
			worldbookAdded: wbAdded,
			worldbookSkipped: wbSkipped,
			jokesAdded,
			artifactsAdded,
			identityAdded,
			relationRestored,
			includesMemories: false
		}
	};
}
