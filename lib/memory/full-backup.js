/**
 * full-backup.js —— 基于 SQLite VACUUM INTO 的零依赖真·整库热备份与 AAD 认证加密恢复。
 *
 * 与 backup.js（9 张核心表轻量快照）和 soul-capsule.js（不含记忆的人设分享包）不同，
 * 本模块完整导出全部 SQLite 表、索引与 user_version，并严格剥离所有 API Key / QQ 密钥。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_VERSION } from './db.js';

export const FULL_BACKUP_FORMAT = 'dsh-fish-full-backup';
export const FULL_BACKUP_VERSION = 1;
const DEFAULT_SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1 });
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const REQUIRED_TABLES = ['person', 'memory_atoms', 'relation_ledger', 'kv', 'event_ledger'];
const SECRET_KEY_RE = /(?:token|secret|apikey|api_key|devicekey|device_key|password|passphrase|cookie|authorization|credential)/i;
const SAFE_CONFIG_SECTIONS = [
	'persona', 'workspace', 'runtime', 'budget', 'hibernation',
	'models', 'expression', 'life', 'proactive', 'memewiki', 'cognitionLoop'
];

function sha256Hex(input) {
	return createHash('sha256').update(input).digest('hex');
}

// 隔离区不在候选快照目录中。只留原始备份和无正文的旁注，绝不移动/改名来源文件。
// 目录只能由宿主或本地调用方指定，不能从待恢复内容读取。纯内存检查不隐式写盘。
export function quarantineSnapshot(raw, dir, kind, reason) {
	if (!dir) return { saved:false, reason:'no_directory' };
	try {
		const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(typeof raw === 'string' ? raw : JSON.stringify(raw));
		const digest = sha256Hex(bytes);
		const file = randomUUID() + '.rejected';
		mkdirSync(dir, { recursive:true, mode:0o700 });
		const opts = { flag:'wx', mode:0o600 };
		writeFileSync(join(dir,file), bytes, opts);
		if (sha256Hex(readFileSync(join(dir,file))) !== digest) return { saved:false, reason:'copy_mismatch' };
		const meta = { kind, reason, bytes:bytes.length, sha256:digest, inspectedAt:Date.now() };
		writeFileSync(join(dir,file + '.meta'), JSON.stringify(meta), opts);
		return { saved:true, file };
	} catch {
		return { saved:false, reason:'isolation_failed' };
	}
}

function stripSecrets(val) {
	if (Array.isArray(val)) return val.map(stripSecrets);
	if (!val || typeof val !== 'object') return val;
	const out = {};
	for (const [k, v] of Object.entries(val)) {
		if (SECRET_KEY_RE.test(k)) continue;
		out[k] = stripSecrets(v);
	}
	return out;
}

export function scrubConfigForBackup(config) {
	if (!config || typeof config !== 'object') return null;
	const out = {};
	for (const section of SAFE_CONFIG_SECTIONS) {
		if (config[section] && typeof config[section] === 'object') {
			out[section] = stripSecrets(config[section]);
		}
	}
	return Object.keys(out).length > 0 ? out : null;
}

function canonicalHeader(header) {
	return Buffer.from(JSON.stringify({
		format: header.format,
		version: header.version,
		createdAt: header.createdAt,
		encrypted: true,
		kdf: header.kdf,
		kdfParams: header.kdfParams,
		cipher: header.cipher,
		tableCount: header.tableCount
	}), 'utf8');
}

function unlinkQuiet(filePath) {
	try {
		if (filePath && existsSync(filePath)) rmSync(filePath, { force: true });
	} catch { /* ignore */ }
}

function inspectSqliteBuffer(dbBuf) {
	if (!Buffer.isBuffer(dbBuf) || dbBuf.length < 100 || !dbBuf.subarray(0, 16).equals(SQLITE_MAGIC)) {
		return { ok: false, error: '无效的 SQLite 数据库文件头' };
	}
	const tmpPath = join(tmpdir(), `fish-full-inspect-${randomUUID()}.db`);
	let verifyDb = null;
	try {
		writeFileSync(tmpPath, dbBuf);
		verifyDb = new DatabaseSync(tmpPath, { readOnly: true });
		const check = verifyDb.prepare('PRAGMA quick_check').get();
		const status = String(Object.values(check || {})[0] || '');
		if (status.toLowerCase() !== 'ok') {
			return { ok: false, error: `SQLite 完整性校验失败: ${status || 'unknown'}` };
		}
		const tables = new Set(
			verifyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name)
		);
		const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
		if (missing.length > 0) {
			return { ok: false, error: `备份库缺少核心表: ${missing.join(', ')}` };
		}
		const schemaVersion = Number(verifyDb.prepare('PRAGMA user_version').get()?.user_version ?? 0);
		return { ok: true, tableCount: tables.size, schemaVersion };
	} catch (err) {
		return { ok: false, error: `备份库读取失败: ${err?.message ?? String(err)}` };
	} finally {
		try { verifyDb?.close(); } catch { /* ignore */ }
		unlinkQuiet(tmpPath);
	}
}

export function exportFullBackup(db, { config = null, passphrase = '', now = Date.now() } = {}) {
	if (!db) throw new Error('exportFullBackup 需要有效的 SQLite 数据库连接');
	const tmpPath = join(tmpdir(), `fish-full-export-${randomUUID()}.db`);
	let dbBuf;
	let tableCount = 0;
	let schemaVersion = 0;
	try {
		try {
			db.prepare('VACUUM INTO ?').run(tmpPath);
		} catch {
			const escaped = tmpPath.replace(/'/g, "''");
			db.exec(`VACUUM INTO '${escaped}'`);
		}
		dbBuf = readFileSync(tmpPath);
		tableCount = Number(
			db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get()?.n ?? 0
		);
		schemaVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
	} finally {
		unlinkQuiet(tmpPath);
	}

	const payload = {
		exportedAt: now,
		schemaVersion,
		tableCount,
		dbBytes: dbBuf.length,
		dbBase64: dbBuf.toString('base64'),
		config: scrubConfigForBackup(config)
	};
	const canonical = JSON.stringify(payload);
	const pwd = String(passphrase || '');

	if (pwd) {
		const salt = randomBytes(16);
		const iv = randomBytes(12);
		const kdfParams = { ...DEFAULT_SCRYPT_PARAMS };
		const header = {
			format: FULL_BACKUP_FORMAT,
			version: FULL_BACKUP_VERSION,
			createdAt: now,
			encrypted: true,
			kdf: 'scrypt',
			kdfParams,
			cipher: 'aes-256-gcm',
			tableCount
		};
		const key = scryptSync(pwd, salt, 32, kdfParams);
		const cipher = createCipheriv('aes-256-gcm', key, iv);
		cipher.setAAD(canonicalHeader(header));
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
		format: FULL_BACKUP_FORMAT,
		version: FULL_BACKUP_VERSION,
		createdAt: now,
		encrypted: false,
		tableCount,
		sha256: sha256Hex(canonical),
		payload
	};
}

function inspectEnvelope(rawBackup, passphrase) {
	let backup = rawBackup;
	if (typeof rawBackup === 'string') {
		try { backup = JSON.parse(rawBackup); } catch { return { ok: false, error: '整库备份 JSON 格式错误' }; }
	}
	if (!backup || typeof backup !== 'object' || backup.format !== FULL_BACKUP_FORMAT) {
		return { ok: false, error: '无效的整库备份格式标识' };
	}
	if (backup.version !== FULL_BACKUP_VERSION || typeof backup.encrypted !== 'boolean') {
		return { ok:false, error:'不支持的备份版本或不完整的信封' };
	}

	let canonical = '';
	let payload = null;
	if (backup.encrypted) {
		const params = backup.kdfParams;
		if (backup.kdf !== 'scrypt' || backup.cipher !== 'aes-256-gcm' || 'payload' in backup || 'sha256' in backup ||
			!params || Object.keys(params).length !== 3 || Object.keys(DEFAULT_SCRYPT_PARAMS).some(k => params[k] !== DEFAULT_SCRYPT_PARAMS[k]) ||
			!validBase64(backup.salt,16) || !validBase64(backup.iv,12) || !validBase64(backup.tag,16) || !validBase64(backup.ciphertext)) {
			return { ok:false, encrypted:true, error:'整库备份加密信封不完整' };
		}
		const pwd = String(passphrase || '');
		if (!pwd) return { ok: false, encrypted: true, needsPassphrase:true, error: '该整库备份已加密，请提供口令 passphrase' };
		try {
			const salt = Buffer.from(String(backup.salt || ''), 'base64');
			const iv = Buffer.from(String(backup.iv || ''), 'base64');
			const tag = Buffer.from(String(backup.tag || ''), 'base64');
			const ciphertext = Buffer.from(String(backup.ciphertext || ''), 'base64');
			const kdfParams = backup.kdfParams;
			const key = scryptSync(pwd, salt, 32, kdfParams);
			const decipher = createDecipheriv('aes-256-gcm', key, iv);
			decipher.setAAD(canonicalHeader({ ...backup, kdfParams }));
			decipher.setAuthTag(tag);
			canonical = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
			payload = JSON.parse(canonical);
		} catch {
			return { ok: false, encrypted: true, authFailed:true, error: '口令错误或备份信封/密文已被篡改' };
		}
	} else {
		payload = backup.payload;
		if (!payload || typeof payload !== 'object') {
			return { ok: false, error: '整库备份缺少 payload 数据体' };
		}
		canonical = JSON.stringify(payload);
		if (!backup.sha256 || sha256Hex(canonical) !== backup.sha256 || 'ciphertext' in backup) {
			return { ok: false, encrypted: false, error: 'SHA-256 校验未通过：备份内容可能已损坏或被篡改' };
		}
	}

	if (!payload?.dbBase64 || typeof payload.dbBase64 !== 'string') {
		return { ok: false, error: '整库备份缺少 dbBase64 数据库载荷' };
	}
	const dbBuf = Buffer.from(payload.dbBase64, 'base64');
	if (dbBuf.toString('base64') !== payload.dbBase64 || dbBuf.length !== payload.dbBytes ||
		!Number.isSafeInteger(payload.exportedAt) || payload.exportedAt < 0) {
		return { ok:false, error:'整库备份载荷不完整' };
	}
	const check = inspectSqliteBuffer(dbBuf);
	if (!check.ok) return { ok: false, encrypted: Boolean(backup.encrypted), error: check.error };
	if (check.schemaVersion > CURRENT_SCHEMA_VERSION || payload.schemaVersion !== check.schemaVersion ||
		payload.tableCount !== check.tableCount) return { ok:false, error:'库版本或表清单与实际数据库不一致' };

	// 只重建未认证的展示元数据；绝不为坏载荷补算哈希，绝不修复 AAD 后重试解密。
	const metadata = { tableCount:check.tableCount, createdAt:payload.exportedAt };
	const repairedFields = Object.keys(metadata).filter(k => backup[k] !== metadata[k]);
	if (backup.encrypted && repairedFields.length) return { ok:false, error:'加密信封与载荷不一致' };

	return {
		ok: true,
		format: backup.format,
		version: backup.version || FULL_BACKUP_VERSION,
		encrypted: Boolean(backup.encrypted),
		verified: true,
		createdAt: metadata.createdAt,
		repairedFields,
		tableCount: check.tableCount,
		schemaVersion: check.schemaVersion,
		dbBytes: dbBuf.length,
		hasConfig: Boolean(payload.config && typeof payload.config === 'object'),
		payload
	};
}

function validBase64(value, length) {
	if (!value || typeof value !== 'string') return false;
	const bytes = Buffer.from(value,'base64');
	return (!length || bytes.length === length) && bytes.toString('base64') === value;
}

export function inspectFullBackup(rawBackup, { passphrase = '', quarantineDir = '' } = {}) {
	let result;
	try {
		result = inspectEnvelope(Buffer.isBuffer(rawBackup) ? rawBackup.toString('utf8') : rawBackup, passphrase);
	} catch {
		result = { ok:false, error:'无法读取整库备份' };
	}
	if (!result.ok && !result.needsPassphrase) {
		result.quarantine = quarantineSnapshot(rawBackup, quarantineDir, 'full', result.authFailed ? 'authentication_failed' : 'invalid_snapshot');
	}
	return result;
}

export function importFullBackup(rawBackup, {
	targetDbPath = '',
	passphrase = '',
	dryRun = true,
	quarantineDir = !dryRun && targetDbPath && targetDbPath !== ':memory:' ? join(dirname(targetDbPath),'quarantine') : '',
	saveConfig = null,
	now = Date.now()
} = {}) {
	const inspected = inspectFullBackup(rawBackup, { passphrase, quarantineDir });
	if (!inspected.ok) return inspected;
	if (dryRun) {
		return {
			ok: true,
			dryRun: true,
			encrypted: inspected.encrypted,
			verified: inspected.verified,
			repairedFields: inspected.repairedFields,
			tableCount: inspected.tableCount,
			schemaVersion: inspected.schemaVersion,
			dbBytes: inspected.dbBytes,
			hasConfig: inspected.hasConfig
		};
	}

	const dest = String(targetDbPath || '').trim();
	if (!dest || dest === ':memory:') {
		return { ok: false, error: '请提供有效的目标数据库文件路径（不能为 :memory:）' };
	}
	const dbBuf = Buffer.from(inspected.payload.dbBase64, 'base64');
	mkdirSync(dirname(dest), { recursive: true });
	const tmpPath = `${dest}.restore-${now}.tmp`;
	const rollbackPath = existsSync(dest) ? `${dest}.pre-restore-${now}.bak` : '';
	try {
		writeFileSync(tmpPath, dbBuf);
		if (rollbackPath) copyFileSync(dest, rollbackPath);
		renameSync(tmpPath, dest);
		unlinkQuiet(`${dest}-wal`);
		unlinkQuiet(`${dest}-shm`);
	} catch (err) {
		unlinkQuiet(tmpPath);
		return { ok: false, error: `恢复数据库文件失败: ${err?.message ?? String(err)}` };
	}

	let configRestored = false;
	const safeCfg = scrubConfigForBackup(inspected.payload.config);
	if (typeof saveConfig === 'function' && safeCfg) {
		saveConfig(safeCfg);
		configRestored = true;
	}
	return {
		ok: true,
		dryRun: false,
		repairedFields: inspected.repairedFields,
		tableCount: inspected.tableCount,
		schemaVersion: inspected.schemaVersion,
		restoredBytes: dbBuf.length,
		rollbackPath,
		configRestored,
		restartRequired: true
	};
}
