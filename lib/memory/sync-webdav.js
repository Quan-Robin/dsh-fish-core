/**
 * 单资源 WebDAV/LAN：URL 指向一个文件，不分两次上传清单和密文。服务端须支持
 * If-None-Match / 强 ETag + If-Match。先暂停宿主并关闭槽位；不合并活库或删除 WAL。
 * push / pull 只传整库加密信封；同步基点和加密回滚副本留在本机，绝不上传配置凭据。
 */
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { getKv } from './db.js';
import { exportFullBackup, inspectFullBackup, FULL_BACKUP_VERSION } from './full-backup.js';

const MAX_BYTES = 128 * 1024 * 1024;
const FORMAT = 'fish-sync-v1';
const busy = new Set();
const conflict = detail => ({ ok: false, reason: 'conflict', detail });
const stat = file => lstatSync(file, { throwIfNoEntry: false });

function resource(raw, authorization) {
	const url = new URL(raw);
	const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
	const lan = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d+(?:\.\d+){1,2}$/.test(url.hostname);
	if (url.username || url.password || url.hash || url.search || url.pathname.endsWith('/') ||
		!(url.protocol === 'https:' || (url.protocol === 'http:' && (local || (lan && !authorization))))) {
		throw new Error('请指定 HTTPS 文件地址或可信局域网的无凭据端点');
	}
	return url.href;
}

function regular(file) {
	const s = stat(file);
	if (s && (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1)) throw new Error('同步目标不是独立文件');
	return Boolean(s);
}

// 仅在本地用于检查未同步编辑和传输期间的变化，绝不进入 manifest 或上传体。
function localStamp(file) {
	if (['-wal', '-shm', '-journal'].some(ext => stat(file + ext))) throw new Error('请先关闭数据库连接并完成 WAL 检查点');
	return regular(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
}

function atomicWrite(file, bytes) {
	const tmp = file + '.stage-' + randomUUID();
	try {
		writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
		renameSync(tmp, file);
	} finally { rmSync(tmp, { force: true }); }
}

function validateManifest(manifest) {
	if (manifest?.format !== FORMAT || !Number.isSafeInteger(manifest.version) || manifest.version < 1 ||
		!Number.isSafeInteger(manifest.updatedAt) || manifest.updatedAt <= 0 ||
		![manifest.series, manifest.id].every(v => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v))) {
		throw new Error('同步 manifest 无效');
	}
}

function bindingOf(db) {
	const slot = getKv(db, 'fish.slot.v1');
	if (!slot) return null;
	const self = db.prepare("SELECT continuity_key FROM self_identity WHERE self_id = 'self:primary'").get();
	if (!slot.id || !slot.identity || self?.continuity_key !== slot.identity) throw new Error('鱼缸身份无效');
	return { id: slot.id, identity: slot.identity };
}

// 正向上传、恢复和回滚共用同一判据。相同路径、相同同步基点都不能证明是同一条鱼。
function bindingConflict(path, stamp, expected) {
	const parent = dirname(path), root = dirname(parent);
	const reserved = basename(root).toLowerCase() === 'fishes' && basename(path).toLowerCase() === 'fish.db';
	if (reserved && [root, parent].some(d => stat(d)?.isSymbolicLink())) return conflict('wrong_slot');
	let local = null;
	if (stamp) {
		const db = new DatabaseSync(path);
		try { local = bindingOf(db); } finally { db.close(); }
	}
	const binding = expected === undefined ? local : expected;
	if (binding ? basename(path) !== 'fish.db' || binding.id !== basename(parent) : reserved) {
		return conflict('wrong_slot');
	}
	if (stamp && !isDeepStrictEqual(local, binding)) return conflict('wrong_identity');
	return null;
}

// 利用整库原语的加密 config 分区认证 manifest，明文副本只能用作显示，不可独立决策。
function seal(path, passphrase, sync, now) {
	const db = new DatabaseSync(path);
	try {
		const config = { runtime: { sync: { ...sync, binding: bindingOf(db) } } };
		return exportFullBackup(db, { config, passphrase, now });
	} finally { db.close(); }
}

function unseal(backup, passphrase, kind) {
	// 不把网络提供的任意 scrypt 参数转交给本地解密器，也不接受未加密降级。
	if (backup?.encrypted !== true || backup.version !== FULL_BACKUP_VERSION ||
		backup.cipher !== 'aes-256-gcm' || backup.kdf !== 'scrypt' ||
		!isDeepStrictEqual(backup.kdfParams, { N: 16384, r: 8, p: 1 }) ||
		!['salt', 'iv', 'tag', 'ciphertext'].every(k => typeof backup[k] === 'string') ||
		Buffer.from(backup.tag, 'base64').length !== 16 || Buffer.from(backup.salt, 'base64').length !== 16 ||
		Buffer.from(backup.iv, 'base64').length !== 12 || 'sha256' in backup || 'payload' in backup) {
		throw new Error('不接受此同步信封');
	}
	const check = inspectFullBackup(backup, { passphrase });
	const sync = check.payload?.config?.runtime?.sync;
	if (!check.ok || !check.verified || sync?.kind !== kind) throw new Error('同步口令或密文校验失败');
	return { sync, bytes: Buffer.from(check.payload.dbBase64, 'base64') };
}

async function readPacket(response) {
	if (Number(response.headers?.get('content-length')) > MAX_BYTES) throw new Error('同步文件过大');
	const chunks = [];
	let length = 0;
	for await (const chunk of response.body) {
		length += chunk.length;
		if (length > MAX_BYTES) throw new Error('同步文件过大');
		chunks.push(chunk);
	}
	try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
	catch { throw new Error('同步文件格式错误'); }
}

function stageDatabase(path, bytes, binding, expectedStamp) {
	const tmp = path + '.stage-' + randomUUID();
	try {
		writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
		// inspectFullBackup 已检查 SQLite 完整性和核心表。提前恢复 WAL 模式，
		// 避免第一次正常打开就被误判为本地编辑。
		const db = new DatabaseSync(tmp);
		try {
			if (!isDeepStrictEqual(binding, bindingOf(db))) throw new Error('身份绑定无效');
			db.exec('PRAGMA journal_mode = WAL');
		} finally { db.close(); }
		if (localStamp(path) !== expectedStamp) throw new Error('安装前数据库已变更');
		renameSync(tmp, path);
	} finally { rmSync(tmp, { force: true }); }
}

export class WebDavSync {
	#url;
	#path;
	#state;
	#passphrase;
	#headers;
	#fetch;
	#clock;
	#timeout;

	constructor({ url, dbPath, passphrase, authorization = '', fetchImpl = globalThis.fetch,
		now = Date.now, timeoutMs = 30_000 } = {}) {
		if (typeof passphrase !== 'string' || !passphrase.trim()) throw new Error('必须提供非空加密口令');
		if (!dbPath || dbPath === ':memory:') throw new Error('需要独立的 SQLite 文件路径');
		this.#url = resource(url, authorization);
		this.#path = resolve(dbPath);
		this.#state = this.#path + '.sync.json';
		this.#passphrase = passphrase;
		this.#headers = authorization ? { Authorization: authorization } : {};
		this.#fetch = fetchImpl;
		this.#clock = now;
		this.#timeout = timeoutMs;
	}

	async #request(method, headers = {}, body) {
		try {
			return await this.#fetch(this.#url, { method, headers: { ...this.#headers, ...headers }, body,
				cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(this.#timeout) });
		} catch { throw new Error(method === 'PUT' ? '上传结果未知，请先核对远端版本' : '无法读取同步资源'); }
	}

	async #remote() {
		const response = await this.#request('GET');
		if (response.status !== 200) {
			await response.body?.cancel?.();
			if (response.status === 404) return null;
			throw new Error(`读取同步资源失败 (${response.status})`);
		}
		const packet = await readPacket(response);
		validateManifest(packet?.manifest);
		const { sync, bytes } = unseal(packet.backup, this.#passphrase, 'remote');
		if (!isDeepStrictEqual(packet.manifest, sync.manifest) || packet.manifest.updatedAt !== packet.backup.createdAt) {
			throw new Error('同步 manifest 认证失败');
		}
		return { manifest: sync.manifest, binding: sync.binding, bytes, etag: response.headers.get('etag') };
	}

	#snapshot(stamp, now) {
		if (!stamp) return null;
		const file = this.#path + '.rollback-' + randomUUID() + '.json';
		const backup = seal(this.#path, this.#passphrase, { kind: 'rollback', file: basename(file) }, now);
		writeFileSync(file, JSON.stringify(backup), { flag: 'wx', mode: 0o600 });
		return file;
	}

	#save(manifest, stamp) {
		atomicWrite(this.#state, JSON.stringify({ manifest, local: { stamp } }));
	}

	async push() { return this.#sync('push'); }
	async pull({ replaceLocal = false } = {}) { return this.#sync('pull', replaceLocal === true); }

	async #sync(direction, replaceLocal = false) {
		if (busy.has(this.#path)) return conflict('busy');
		busy.add(this.#path);
		let rollbackPath = null;
		try {
			const stamp = localStamp(this.#path);
			const state = regular(this.#state) ? JSON.parse(readFileSync(this.#state, 'utf8')) : null;
			const base = state?.manifest;
			if (state) validateManifest(base);
			if (direction === 'push' && !stamp) throw new Error('没有可上传的本地数据库');
			const remote = await this.#remote();
			if (localStamp(this.#path) !== stamp) return conflict('local_changed');
			const head = remote?.manifest;
			if (base && (!head || head.series !== base.series || head.version < base.version ||
				(head.version > base.version && head.updatedAt <= base.updatedAt) ||
				(head.version === base.version && !isDeepStrictEqual(head, base)))) return conflict('remote_diverged');
			if (!head && direction === 'pull') return { ok: false, reason: 'not_found' };
			const mismatch = bindingConflict(this.#path, stamp, remote?.binding);
			if (mismatch) return mismatch;
			const now = this.#clock();
			if (direction === 'push') {
				if (head && !isDeepStrictEqual(head, base)) return conflict('remote_ahead');
				if (head && !/^"[^"]*"$/.test(remote.etag)) return conflict('strong_etag_required');
				if (head && now <= head.updatedAt) return conflict('clock');
				const manifest = { format: FORMAT, version: (head?.version ?? 0) + 1, updatedAt: now,
					series: head?.series ?? randomUUID(), id: randomUUID() };
				validateManifest(manifest);
				rollbackPath = this.#snapshot(stamp, now);
				const backup = seal(this.#path, this.#passphrase, { kind: 'remote', manifest }, now);
				const body = JSON.stringify({ manifest, backup });
				if (Buffer.byteLength(body) > MAX_BYTES) throw new Error('同步文件过大');
				if (localStamp(this.#path) !== stamp) return { ...conflict('local_changed'), rollbackPath };
				const condition = head ? { 'If-Match': remote.etag } : { 'If-None-Match': '*' };
				const response = await this.#request('PUT', { ...condition, 'Content-Type': 'application/json' }, body);
				await response.body?.cancel?.().catch(() => {});
				if ([409, 412].includes(response.status)) return { ...conflict('concurrent_write'), rollbackPath };
				if (![200, 201, 204].includes(response.status)) throw new Error(`上传失败 (${response.status})`);
				// 如等待 PUT 时本地被修改，记录的仍是上传时的指纹；下次拉取必须解决冲突。
				this.#save(manifest, stamp);
				return { ok: true, manifest, rollbackPath };
			}

			if (stamp && !replaceLocal && state?.local?.stamp !== stamp) return conflict('local_dirty');
			if (stamp && !replaceLocal && isDeepStrictEqual(base, head)) return { ok: true, manifest: head, unchanged: true };
			mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
			rollbackPath = this.#snapshot(stamp, now);
			stageDatabase(this.#path, remote.bytes, remote.binding, stamp);
			this.#save(head, localStamp(this.#path));
			return { ok: true, manifest: head, rollbackPath, restartRequired: true };
		} catch (error) {
			if (rollbackPath) error.rollbackPath = rollbackPath;
			throw error;
		} finally { busy.delete(this.#path); }
	}

	// 只回滚本机，不倒退上次已验证的服务端版本。下次 pull 会按本地已编辑处理。
	rollback(rollbackPath) {
		if (busy.has(this.#path)) return conflict('busy');
		const path = resolve(rollbackPath);
		if (!path.startsWith(this.#path + '.rollback-') || dirname(path) !== dirname(this.#path) ||
			!regular(path)) throw new Error('不是当前库的回滚副本');
		const { sync, bytes } = unseal(JSON.parse(readFileSync(path, 'utf8')), this.#passphrase, 'rollback');
		if (sync.file !== basename(path)) throw new Error('回滚快照不匹配');
		const stamp = localStamp(this.#path);
		const mismatch = bindingConflict(this.#path, stamp, sync.binding);
		if (mismatch) return mismatch;
		const undo = this.#snapshot(stamp, this.#clock());
		stageDatabase(this.#path, bytes, sync.binding, stamp);
		return { ok: true, rollbackPath: undo, restartRequired: true };
	}
}
