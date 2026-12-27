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

export function inspectFullBackup(rawBackup, { passphrase = '' } = {}) {
	let backup = rawBackup;
	if (typeof rawBackup === 'string') {
		try { backup = JSON.parse(rawBackup); } catch { return { ok: false, error: '整库备份 JSON 格式错误' }; }
	}
	if (!backup || typeof backup !== 'object' || backup.format !== FULL_BACKUP_FORMAT) {
		return { ok: false, error: '无效的整库备份格式标识' };
	}

	let canonical = '';
	let payload = null;
	if (backup.encrypted) {
		const pwd = String(passphrase || '');
		if (!pwd) return { ok: false, encrypted: true, error: '该整库备份已加密，请提供口令 passphrase' };
		try {
			const salt = Buffer.from(String(backup.salt || ''), 'base64');
			const iv = Buffer.from(String(backup.iv || ''), 'base64');
			const tag = Buffer.from(String(backup.tag || ''), 'base64');
			const ciphertext = Buffer.from(String(backup.ciphertext || ''), 'base64');
			const kdfParams = backup.kdfParams && typeof backup.kdfParams === 'object'
				? backup.kdfParams
				: DEFAULT_SCRYPT_PARAMS;
			const key = scryptSync(pwd, salt, 32, kdfParams);
			const decipher = createDecipheriv('aes-256-gcm', key, iv);
			decipher.setAAD(canonicalHeader({ ...backup, kdfParams }));
			decipher.setAuthTag(tag);
			canonical = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
			payload = JSON.parse(canonical);
		} catch {
			return { ok: false, encrypted: true, error: '口令错误或备份信封/密文已被篡改' };
		}
	} else {
		payload = backup.payload;
		if (!payload || typeof payload !== 'object') {
			return { ok: false, error: '整库备份缺少 payload 数据体' };
		}
		canonical = JSON.stringify(payload);
		if (backup.sha256 && sha256Hex(canonical) !== backup.sha256) {
			return { ok: false, encrypted: false, error: 'SHA-256 校验未通过：备份内容可能已损坏或被篡改' };
		}
	}

	if (!payload?.dbBase64 || typeof payload.dbBase64 !== 'string') {
		return { ok: false, error: '整库备份缺少 dbBase64 数据库载荷' };
	}
	const dbBuf = Buffer.from(payload.dbBase64, 'base64');
	const check = inspectSqliteBuffer(dbBuf);
	if (!check.ok) return { ok: false, encrypted: Boolean(backup.encrypted), error: check.error };

	return {
		ok: true,
		format: backup.format,
		version: backup.version || FULL_BACKUP_VERSION,
		encrypted: Boolean(backup.encrypted),
		verified: true,
		tableCount: check.tableCount,
		schemaVersion: check.schemaVersion,
		dbBytes: dbBuf.length,
		hasConfig: Boolean(payload.config && typeof payload.config === 'object'),
		payload
	};
}

export function importFullBackup(rawBackup, {
	targetDbPath = '',
	passphrase = '',
	dryRun = true,
	saveConfig = null,
	now = Date.now()
} = {}) {
	const inspected = inspectFullBackup(rawBackup, { passphrase });
	if (!inspected.ok) return inspected;
	if (dryRun) {
		return {
			ok: true,
			dryRun: true,
			encrypted: inspected.encrypted,
			verified: inspected.verified,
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
		tableCount: inspected.tableCount,
		schemaVersion: inspected.schemaVersion,
		restoredBytes: dbBuf.length,
		rollbackPath,
		configRestored,
		restartRequired: true
	};
}
