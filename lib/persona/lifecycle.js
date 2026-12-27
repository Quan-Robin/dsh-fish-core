/**
 * 身份变更两阶段：planLifecycle 只读预览，applyLifecycle 显式执行。
 * 在原鱼上只回退人格卡，不抹去其后发生的共同经历；跨缸回退是切回，不是覆盖数据库。
 */
import { randomUUID } from 'node:crypto';
import { getKv } from '../memory/db.js';
import { assertFishId, normalizePersonaPatch } from './fish-slots.js';

export const LIFECYCLE_MODES = Object.freeze([
	'style_only', 'grow_together', 'new_fish', 'branch_from_now', 'restore_original'
]);
const HISTORY = 'fish.lifecycle.v1';
const STYLE = ['styleMode', 'voiceRules', 'presenceMode', 'firstPersonStatic'];

function current(slots) {
	const fish = slots.active;
	if (!fish) throw new Error('请先选择鱼缸');
	return fish;
}

export function lifecycleSnapshots(slots) {
	return getKv(current(slots).db, HISTORY, []);
}

export function planLifecycle(slots, { mode, targetId, name, persona = {}, snapshotId } = {}) {
	if (!LIFECYCLE_MODES.includes(mode)) throw new Error('未知身份选项');
	const { id, identity, revision, db, lease } = current(slots);
	const source = { id, identity, revision };
	const plan = { mode, source, targetId: id, memory: 'keep', lease };
	if (mode === 'restore_original') {
		const history = getKv(db, HISTORY, []);
		const previous = snapshotId ? history.find(s => s.id === snapshotId) : history.findLast(s => s.mode !== 'restore_original');
		if (!previous) throw new Error('没有可还原的身份快照');
		return { ...plan, targetId: previous.from.id, snapshotId: previous.id,
			memory: previous.from.id === id ? 'keep' : 'switch' };
	}
	persona = normalizePersonaPatch(persona);
	if (mode === 'style_only') {
		persona = Object.fromEntries(STYLE.filter(k => Object.hasOwn(persona, k)).map(k => [k, persona[k]]));
	}
	if (mode === 'new_fish' || mode === 'branch_from_now') {
		plan.targetId = assertFishId(targetId);
		if (slots.list().some(f => f.id === targetId)) throw new Error('目标鱼缸已存在');
		plan.memory = mode === 'new_fish' ? 'empty' : 'fork';
		plan.name = name;
	} else if (!Object.keys(persona).length) throw new Error('没有可应用的人格变更');
	return { ...plan, persona };
}

export function applyLifecycle(slots, plan, { now = Date.now() } = {}) {
	const before = current(slots);
	if (before.db.isTransaction) throw new Error('请先结束当前鱼缸事务');
	if (!slots.isCurrent(plan?.lease) || plan.source?.identity !== before.identity ||
		plan.source.revision !== before.revision) throw new Error('身份变更计划已过期');
	// 重做预检，不信任可变预览中声明的保留范围、目标和样式字段。
	const { mode, source, targetId, memory, name, persona, snapshotId } = planLifecycle(slots, plan);
	const snapshot = { id: randomUUID(), at: now, mode, from: source };
	let fish;
	if (memory === 'empty' || memory === 'fork') {
		const options = { name, persona, snapshot };
		if (memory === 'empty') slots.create(targetId, options);
		else slots.clone(before.id, targetId, options);
		fish = slots.switch(targetId);
	} else {
		const previous = snapshotId && lifecycleSnapshots(slots).find(s => s.id === snapshotId);
		if (memory === 'switch') {
			// 不把另一条鱼的人格卡或任何经历放进目标库，仅记可逆指针。
			fish = slots.switch(targetId, { expectedIdentity: previous.from.identity, snapshot });
		} else {
			if (previous && (!previous.card || previous.from.identity !== before.identity)) {
				throw new Error('快照不属于当前身份');
			}
			snapshot.card = before.persona;
			fish = slots.revisePersona(previous ? previous.card : persona, { lease: before.lease, snapshot });
		}
	}
	return { id: fish.id, identity: fish.identity, revision: fish.revision, mode, memory,
		snapshotId: snapshot.id, undo: { mode: 'restore_original', snapshotId: snapshot.id } };
}
