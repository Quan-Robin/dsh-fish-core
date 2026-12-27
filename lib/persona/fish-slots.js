/**
 * 一个宿主在一个 dataDir 下持有一个管理器。除当前指针外，人设、账本与快照全在各自
 * 的 fish.db。切换前宿主应停掉旧定时器，异步回调只持有当轮 lease，不重新取当前库写回。
 */
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
	renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_CONFIG, resolveDataDir } from '../host/config.js';
import { ensureMasterPerson, getKv, openDatabase, setKv, withTransaction } from '../memory/db.js';
import { scrubConfigForBackup } from '../memory/full-backup.js';
import { PersonaIdentityStore } from './identity.js';
import { ensureSelfEntity } from './inner-life.js';

const META = 'fish.slot.v1';
const HISTORY = 'fish.lifecycle.v1';

// 只保留最近 31 步与真正的初始卡片/来源。跨缸撤销留下的返回指针只能显式使用。
function recordLifecycleSnapshot(db, snapshot, now) {
	const history = [snapshot, ...getKv(db, HISTORY, [])];
	const anchor = history.findLast(s => s.mode !== 'restore_original');
	const keep = history.slice(0, 32);
	if (anchor && !keep.includes(anchor)) keep[31] = anchor;
	setKv(db, HISTORY, keep, now);
}

const liveRoots = new Set();
const stat = path => lstatSync(path, { throwIfNoEntry: false });

export function assertFishId(id) {
	// 单一大小写，拒绝 Windows 设备、路径分隔符、ADS 与短文件名别名。
	if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(id) ||
		/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id)) throw new Error('非法 fish_id');
	return id;
}

function checkPath(path, directory = false, optional = false) {
	const s = stat(path);
	if (!s && optional) return false;
	if (!s || s.isSymbolicLink() || !(directory ? s.isDirectory() : s.isFile() && s.nlink === 1)) {
		throw new Error('鱼缸路径缺失或不是独立的本地文件/目录');
	}
	return true;
}

export function normalizePersonaPatch(patch) {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('无效人格');
	const allowed = {};
	for (const k of Object.keys(DEFAULT_CONFIG.persona)) {
		if (!Object.hasOwn(patch, k)) continue;
		const v = patch[k];
		if (v === null || Array.isArray(v) || typeof v !== typeof DEFAULT_CONFIG.persona[k]) {
			throw new Error('无效人格字段');
		}
		allowed[k] = k === 'name' || k === 'masterName' ? v.trim() : v;
	}
	if (allowed.name === '') throw new Error('人格名不能为空');
	return scrubConfigForBackup({ persona: allowed }).persona;
}

function readMeta(db, id) {
	const m = getKv(db, META);
	const entity = db.prepare("SELECT continuity_key FROM self_identity WHERE self_id = 'self:primary'").get();
	if (!m || m.id !== id || !m.identity || m.identity !== entity?.continuity_key || !m.persona) {
		throw new Error('鱼缸与身份不匹配');
	}
	return m;
}

function updateMasterName(db, before, after, now) {
	if (after.masterName === before.masterName) return;
	db.prepare("UPDATE person SET display_name = ?, updated_at = ? WHERE canonical_id = 'master' AND display_name = ?")
		.run(after.masterName?.trim() || '你', now, before.masterName?.trim() || '你');
}

function installCard(db, meta, now) {
	ensureSelfEntity(db, meta.persona, now);
	db.prepare("UPDATE self_identity SET persona_revision = ? WHERE self_id = 'self:primary'").run(meta.revision);
	setKv(db, META, meta, now);
}

export class FishSlotManager {
	#current;
	#root;
	#pointer;
	#clock;
	#closed = false;

	constructor({ dataDir = join(resolveDataDir(), 'data'), now = Date.now } = {}) {
		const data = resolve(dataDir);
		mkdirSync(data, { recursive: true, mode: 0o700 });
		checkPath(data, true);
		const root = join(realpathSync.native(data), 'fishes');
		if (!stat(root)) mkdirSync(root, { mode: 0o700 });
		checkPath(root, true);
		this.#root = realpathSync.native(root);
		if (liveRoots.has(this.#root)) throw new Error('鱼缸管理器已打开');
		liveRoots.add(this.#root);
		this.#pointer = join(this.#root, '.current.json');
		this.#clock = now;
	}

	#ready() {
		if (this.#closed) throw new Error('鱼缸管理器已关闭');
		checkPath(this.#root, true);
		if (realpathSync.native(this.#root) !== this.#root) throw new Error('鱼缸根目录已变化');
	}

	#path(id) {
		this.#ready();
		const dir = join(this.#root, assertFishId(id));
		checkPath(dir, true);
		const file = join(dir, 'fish.db');
		checkPath(file);
		for (const ext of ['-wal', '-shm', '-journal']) checkPath(file + ext, false, true);
		return file;
	}

	#read(id, fn) {
		const file = this.#path(id);
		const active = this.#current?.id === id;
		// SQLite 的 readOnly 连接退出后会遗留 WAL/SHM；普通连接的最后一次 close 负责收尾。
		const db = active ? this.#current.db : new DatabaseSync(file);
		try { return fn(readMeta(db, id), db); } finally { if (!active) db.close(); }
	}

	list() {
		this.#ready();
		return readdirSync(this.#root, { withFileTypes: true })
			.filter(d => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map(d => this.#read(d.name, ({ id, name, createdAt, revision }) =>
				({ id, name, createdAt, revision, active: id === this.#current?.id })));
	}

	create(id, options = {}) { return this.#create(id, options); }

	clone(sourceId, id, options = {}) {
		return this.#create(id, options, assertFishId(sourceId));
	}

	#create(id, { persona = {}, name, snapshot } = {}, sourceId = null) {
		this.#ready();
		const target = join(this.#root, assertFishId(id));
		if (stat(target)) throw new Error('鱼缸已存在');
		const patch = normalizePersonaPatch(persona);
		if (name != null && (typeof name !== 'string' || !name.trim())) throw new Error('无效鱼缸名称');
		const now = this.#clock();
		const staging = mkdtempSync(join(this.#root, '.create-'));
		const file = join(staging, 'fish.db');
		try {
			// VACUUM INTO 一并采集 WAL 中已提交的记录；绝不复制打开着的裸 db 文件。
			const base = sourceId ? this.#read(sourceId, (meta, source) => {
				source.prepare('VACUUM INTO ?').run(file);
				return meta.persona;
			}) : DEFAULT_CONFIG.persona;
			const card = { ...base, ...patch };
			const label = name?.trim().slice(0, 60) || card.name || id;
			const db = openDatabase({ filePath: file });
			try {
				withTransaction(db, () => {
					if (sourceId) {
						// 分支继承经历，不继承身份凭证、体检/撤销目标或原鱼待发任务。
						db.exec(`DELETE FROM self_identity;
							DELETE FROM kv WHERE key = 'fish.lifecycle.v1' OR key LIKE 'persona.checkup:%';
							DELETE FROM outbox; DELETE FROM bookings; DELETE FROM proactive_alarms;
							DELETE FROM life_draftbox WHERE status IN ('held','ready','rephrase');
							DELETE FROM timeline_signals; DELETE FROM her_sessions; DELETE FROM session_checkpoints;`);
					}
					ensureMasterPerson(db, now, card);
					if (sourceId) updateMasterName(db, base, card, now);
					new PersonaIdentityStore(db, { now: () => now }).seedIfEmpty(card.seedIdentity);
					const identity = ensureSelfEntity(db, card, now).continuity_key;
					setKv(db, META, { id, identity, name: label, persona: card, revision: 1, createdAt: now }, now);
					if (snapshot) recordLifecycleSnapshot(db, snapshot, now);
				});
			} finally { db.close(); }
			renameSync(staging, target);
			return { id, name: label, createdAt: now, revision: 1 };
		} catch (error) {
			rmSync(staging, { recursive: true, force: true });
			throw error;
		}
	}

	get active() {
		if (!this.#current) return null;
		const { id, db, lease } = this.#current;
		return { ...readMeta(db, id), db, lease, dataDir: join(this.#root, id) };
	}

	isCurrent(lease) { return Boolean(lease && this.#current?.lease === lease); }

	switch(id, { expectedIdentity, snapshot } = {}) {
		const file = this.#path(id);
		const meta = this.#read(id, m => m);
		if (expectedIdentity && meta.identity !== expectedIdentity) throw new Error('原鱼身份已变更');
		if (this.#current?.id === id) return this.active;
		if (this.#current?.db.isTransaction) throw new Error('请先结束当前鱼缸事务');
		const next = openDatabase({ filePath: file });
		const tmp = join(this.#root, `.pointer-${randomUUID()}`);
		let previous, switched = false;
		try {
			if (checkPath(this.#pointer, false, true)) previous = readFileSync(this.#pointer);
			const { identity } = readMeta(next, id);
			if (identity !== meta.identity) throw new Error('切换期间身份发生变化');
			writeFileSync(tmp, JSON.stringify({ id, identity }), { flag: 'wx', mode: 0o600 });
			if (snapshot) {
				withTransaction(next, () => {
					recordLifecycleSnapshot(next, snapshot, snapshot.at);
					renameSync(tmp, this.#pointer);
					switched = true;
				});
			} else renameSync(tmp, this.#pointer);
		} catch (error) {
			next.close();
			// SQLite 提交失败时，补偿已经完成的文件指针切换。
			if (switched && previous) {
				writeFileSync(tmp, previous, { flag: 'wx', mode: 0o600 });
				renameSync(tmp, this.#pointer);
			} else if (switched) unlinkSync(this.#pointer);
			throw error;
		} finally { rmSync(tmp, { force: true }); }
		this.#current?.db.close();
		this.#current = { id, db: next, lease: randomUUID() };
		return this.active;
	}

	resume() {
		this.#ready();
		if (!checkPath(this.#pointer, false, true)) return null;
		const { id, identity } = JSON.parse(readFileSync(this.#pointer, 'utf8'));
		if (!identity) throw new Error('当前身份无效');
		return this.switch(id, { expectedIdentity: identity });
	}

	// 仅改当前槽位的人格层；不覆盖主人关系、已生成的信念或经历。
	revisePersona(patch, { lease, snapshot } = {}) {
		if (!this.isCurrent(lease)) throw new Error('过期的鱼缸会话');
		const { db, id } = this.#current;
		if (db.isTransaction) throw new Error('请先结束当前鱼缸事务');
		const now = this.#clock();
		withTransaction(db, () => {
			const m = readMeta(db, id);
			const persona = { ...m.persona, ...normalizePersonaPatch(patch) };
			if (snapshot) recordLifecycleSnapshot(db, snapshot, now);
			updateMasterName(db, m.persona, persona, now);
			const name = m.name === m.persona.name ? persona.name : m.name;
			installCard(db, { ...m, name, revision: m.revision + 1, persona }, now);
		});
		this.#current.lease = randomUUID();
		return this.active;
	}

	delete(id) {
		const file = this.#path(id);
		if (this.#current?.id === id || (checkPath(this.#pointer, false, true) &&
			JSON.parse(readFileSync(this.#pointer, 'utf8')).id === id)) throw new Error('不可删除当前鱼缸');
		this.#read(id, () => {});
		const dir = join(this.#root, id);
		// 不递归吞掉用户文件、未关闭的 WAL 或本地同步前快照。
		if (readdirSync(dir).some(f => f !== 'fish.db')) throw new Error('请先关闭连接并移出附属文件');
		unlinkSync(file);
		rmdirSync(dir);
		return { deleted: true, id };
	}

	close() {
		if (this.#closed) return;
		this.#current?.db.close();
		this.#current = null;
		this.#closed = true;
		liveRoots.delete(this.#root);
	}
}
