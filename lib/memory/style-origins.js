import { createHash } from 'node:crypto';
import { replyScope } from '../expression/repetition.js';

// 旧式人工录入和陪练仍只信任当前连接，不从旧库内容推断归属。
const localByDb = new WeakMap();
const dataVersion = db => db.prepare('PRAGMA data_version').get().data_version;
const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const validOwner = owner => typeof owner === 'string' && /^user:[^:\s\0]+$/u.test(owner);
export const sampleHash = (scene, cue, reply) => hash([scene, cue, reply]);

export function validStyleScope(scope) {
	if (!validOwner(scope?.owner_id)) return false;
	if (scope.channel === 'qq_group') return typeof scope.group_id === 'string' && /^[^:\s\0]+$/u.test(scope.group_id);
	return (scope.channel === 'qq_private' || scope.channel === 'dsh') && scope.group_id === '';
}

// 完整问答决定是否同一条；另一个摘要绑定实际存下的截断文本、身份、行和反馈状态。
function rowHash(row, origin) {
	return hash([row.id, origin.owner_id, origin.channel, origin.group_id, origin.full_hash,
		row.scene_tag, row.user_cue, row.reply_text, row.score, row.source, row.created_at]);
}

function verified(row, origin, owner) {
	return row.source !== 'seed' && validStyleScope(origin) && owner === origin.owner_id &&
		typeof origin.full_hash === 'string' && /^[a-f0-9]{64}$/.test(origin.full_hash) &&
		origin.row_hash === rowHash(row, origin);
}

function insertOrigin(db, id, origin) {
	const res = db.prepare(`
		INSERT INTO style_exemplar_origins (exemplar_id, owner_id, channel, group_id, full_hash, row_hash)
		VALUES (?, ?, ?, ?, ?, ?)
	`).run(id, origin.owner_id, origin.channel, origin.group_id, origin.full_hash, origin.row_hash);
	if (res.changes !== 1) throw new Error('口吻样例来源未写入');
}

export function restoreOrigin(db, row, origin, owner) {
	// 即使 ID 和文本都一样，恢复的新行也不能继承裁剪前的本连接标记。
	localByDb.get(db)?.delete(row.id);
	if (origin && verified(row, origin, owner)) insertOrigin(db, row.id, origin);
}

export function recordOrigin(db, row, scope, fullHash) {
	if (row.source === 'seed') return;
	if (validStyleScope(scope)) {
		const origin = { ...scope, full_hash: fullHash };
		insertOrigin(db, row.id, { ...origin, row_hash: rowHash(row, origin) });
		return;
	}
	const manual = scope === undefined && row.source === 'praise';
	if (manual) scope = 'qq_private';
	if (!scope || typeof scope !== 'string') return;
	const local = localByDb.get(db) ?? new Map();
	local.set(row.id, { scope, manual, fullHash, version: dataVersion(db),
		stored: sampleHash(row.scene_tag, row.user_cue, row.reply_text) });
	if (local.size > 256) local.delete(local.keys().next().value);
	localByDb.set(db, local);
}

export function promoteExemplar(db, row, score) {
	const promoted = db.prepare(`
		UPDATE style_exemplars SET source = 'praise', score = ? WHERE id = ? AND source = 'distill' RETURNING *
	`).get(score, row.id);
	if (!promoted) return false;
	if (row.origin) {
		const res = db.prepare('UPDATE style_exemplar_origins SET row_hash = ? WHERE exemplar_id = ?')
			.run(rowHash(promoted, row.origin), row.id);
		if (res.changes !== 1) throw new Error('口吻样例来源缺失');
	}
	return true;
}

function personalRows(db, owner, scope) {
	const params = scope ? [owner, scope.channel, scope.group_id] : [owner];
	return db.prepare(`
		SELECT e.*, o.owner_id, o.channel, o.group_id, o.full_hash, o.row_hash
		FROM style_exemplar_origins o JOIN style_exemplars e ON e.id = o.exemplar_id
		WHERE o.owner_id = ? ${scope ? 'AND o.channel = ? AND o.group_id = ?' : ''}
		ORDER BY e.created_at DESC, e.rowid DESC
	`).all(...params).flatMap(({ owner_id, channel, group_id, full_hash, row_hash, ...row }) => {
		const origin = { owner_id, channel, group_id, full_hash, row_hash };
		return verified(row, origin, owner) ? [{ ...row, origin }] : [];
	});
}

function localRows(db, accept) {
	const local = localByDb.get(db);
	if (!local) return [];
	const ids = [];
	for (const [id, item] of local) if (accept(item)) ids.push(id);
	if (!ids.length) return [];
	const rows = db.prepare(`
		SELECT * FROM style_exemplars e WHERE id IN (${ids.map(() => '?').join(',')}) AND source <> 'seed'
		AND NOT EXISTS (SELECT 1 FROM style_exemplar_origins o WHERE o.exemplar_id = e.id)
		ORDER BY created_at DESC, rowid DESC
	`).all(...ids);
	// 另一连接的提交可能包含裁剪和恢复。临时条目无法证明连续性，个人旁表不受影响。
	const version = dataVersion(db);
	return rows.filter(row => {
		const item = local.get(row.id);
		return item.version === version && item.stored === sampleHash(row.scene_tag, row.user_cue, row.reply_text);
	});
}

export function learningRows(db, scope) {
	if (validStyleScope(scope)) return personalRows(db, scope.owner_id, scope);
	if (!scope) return [];
	return localRows(db, item => item.scope === scope)
		.map(row => ({ ...row, localHash: localByDb.get(db).get(row.id).fullHash }));
}

export function praisedRows(db, scope) {
	if (!validStyleScope(scope)) return [];
	const rows = personalRows(db, scope.owner_id, scope).map(({ origin, ...row }) => row);
	if (scope.channel !== 'qq_group') {
		const key = replyScope(scope.channel, scope.owner_id, '');
		rows.push(...localRows(db, item => item.scope === key));
	}
	return rows.filter(row => row.source === 'praise');
}

// 仅由 forgetPerson 在原事务中调用。同号重建会复用 owner，不能让旧好评随之恢复。
export function forgetPersonalExemplars(db, owner) {
	if (!validOwner(owner)) return;
	const remove = db.prepare('DELETE FROM style_exemplars WHERE id = ?');
	for (const row of personalRows(db, owner)) {
		if (remove.run(row.id).changes !== 1) throw new Error('个人口吻样例未清除');
	}
	// 无持久凭证的旧式调用只撤销本连接引用，不按相似内容清除原文。
	const local = localByDb.get(db);
	if (!local) return;
	const keys = [replyScope('qq_private', owner, ''), replyScope('dsh', owner, '')];
	for (const [id, item] of local) if (keys.includes(item.scope)) local.delete(id);
}

export function exportExemplars(db, owner) {
	const rows = personalRows(db, owner);
	// 保留旧式主人私聊入口的 v1 往返：仅当前连接可导出原行，不随快照授予持久归属。
	if (owner === 'user:master') {
		rows.push(...localRows(db, item => !item.manual && (item.scope === 'qq_private' || item.scope === 'dsh')));
	}
	const seeds = db.prepare(`
		SELECT * FROM style_exemplars e WHERE source = 'seed'
		AND NOT EXISTS (SELECT 1 FROM style_exemplar_origins o WHERE o.exemplar_id = e.id)
	`).all();
	return rows.concat(seeds).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
