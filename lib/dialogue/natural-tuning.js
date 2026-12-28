/**
 * natural-tuning.js —— 自然聊天偏好磨合：
 * 允许用户直接用人话调整称呼、语风、温和陪伴模式、记忆静默策略与永久保留标记，
 * 无需钻进 16 个后台调参面板。仅在私聊主人会话生效。
 */
import { namedFact } from '../memory/projection.js';
import { getKv, setKv } from '../memory/db.js';
import { setMemoryImmortal } from '../memory/temporal-forgetting.js';
import { setMemoryPolicy } from '../memory/policy-gate.js';

const NO_MASTER_CALL_RE = /(?:以后|别|不要|不许)(?:再)?叫我\s*["“「]?主人["”」]?/;
const RENAME_CALL_RE = /以后叫我\s*["“「]?([\p{L}\p{N}_·-]{1,12})["”」]?/u;
const LESS_MEME_RE = /(?:少用(?:点|些)?梗|别玩(?:那么多)?梗|别阴阳怪气|正常(?:点)?说话)/;
const GENTLE_MODE_RE = /(?:今天(?:很|太|有点)?累了?|温柔(?:一)?点|温和(?:陪伴)?(?:一)?点|别毒舌了?)/;
const ANTI_ROBOT_RE = /(?:刚才那段|这句|说话)?太像(?:机器人|AI|客服)了?/;
const SILENT_MEMORY_RE = /(?:记住|留着|别忘)[^。！!]{0,10}(?:别|不要)(?:主动)?(?:提|问|提起|说)/;
const PRIVATE_ONLY_RE = /(?:只在|仅限)私聊(?:里)?(?:说|用|提)|别带(?:进|到)群里?/;
const IMMORTAL_PIN_RE = /(?:这条|这件事|这个)?(?:永远)?别(?:忘|忘记|遗忘)(?:了|掉)?/;

export const GENTLE_MODE_KV = 'tuning.gentle_mode_until';
export const LESS_MEME_KV = 'tuning.less_meme_mode';
export const ANTI_ROBOT_KV = 'tuning.last_anti_robot_at';

function tuningTarget(db, ownerId, text, now) {
	const rows = db.prepare(`
		SELECT id, content, keywords FROM memory_atoms
		WHERE owner_id = ? AND scope = 'private' AND status = 'active'
			AND valid_from <= ? AND (valid_to = 0 OR valid_to > ?)
		ORDER BY created_at DESC, rowid DESC LIMIT 500
	`).all(ownerId, now, now);
	const clauses = text.split(/[，。；,;]/u).map(s => s.trim()).filter(Boolean);
	const index = clauses.findIndex(s => SILENT_MEMORY_RE.test(s) || PRIVATE_ONLY_RE.test(s) || IMMORTAL_PIN_RE.test(s));
	const subject = clauses[index] || text;
	if (/^(?:刚才那条|最近那条|上一条)/u.test(subject)) return rows[0] || null;
	if (/^(?:这条|这个|这件事|那条)?(?:记住|留着|永远|别忘|只在|仅限|别带)/u.test(subject)) {
		// “用纸那条，记住但别提”的停顿并不表示切换到最新事实。
		const previous = clauses[index - 1];
		if (previous && !/^(?:这条|这个|这件事)/u.test(subject)) {
			return namedFact(rows, previous, { setting:true });
		}
		return rows.length === 1 ? rows[0] : null;
	}
	return namedFact(rows, subject, { setting:true });
}

export function isGentleModeActive(db, now = Date.now()) {
	if (!db) return false;
	const until = Number(getKv(db, GENTLE_MODE_KV, 0)) || 0;
	return until > now;
}

export function detectAndApplyNaturalTuning(db, {
	ownerId = 'user:master',
	scope = 'private',
	isMaster = true,
	onAccept = fn => fn(),
	text = '',
	now = Date.now()
} = {}) {
	if (!db || scope !== 'private' || !isMaster) {
		return { matched: false, actions: [], confirmHint: '' };
	}
	const raw = String(text ?? '').trim();
	if (!raw) return { matched: false, actions: [], confirmHint: '' };

	const actions = [];
	const hints = [];

	const renameMatch = raw.match(RENAME_CALL_RE);
	if (renameMatch && renameMatch[1] && renameMatch[1] !== '主人') {
		const nextName = renameMatch[1].trim();
		try {
			onAccept(() => {
				db.prepare('UPDATE person SET display_name = ?, updated_at = ? WHERE canonical_id = ?')
					.run(nextName, now, 'master');
				setKv(db, 'tuning.preferred_address', nextName, now);
			});
			actions.push({ kind: 'rename_call', value: nextName });
			hints.push(`称呼已改成「${nextName}」`);
		} catch { /* ignore */ }
	} else if (NO_MASTER_CALL_RE.test(raw)) {
		try {
			onAccept(() => {
				db.prepare("UPDATE person SET display_name = CASE WHEN display_name = '主人' THEN '你' ELSE display_name END, updated_at = ? WHERE canonical_id = 'master'")
					.run(now);
				setKv(db, 'tuning.preferred_address', '你', now);
			});
			actions.push({ kind: 'no_master_call' });
			hints.push('不再叫“主人”，改成平辈自然称呼');
		} catch { /* ignore */ }
	}

	if (LESS_MEME_RE.test(raw)) {
		onAccept(() => setKv(db, LESS_MEME_KV, { enabled: true, updatedAt: now }, now));
		actions.push({ kind: 'less_meme' });
		hints.push('本轮及近期减少玩梗和阴阳怪气，正常清爽说话');
	}

	if (GENTLE_MODE_RE.test(raw)) {
		onAccept(() => setKv(db, GENTLE_MODE_KV, now + 12 * 3600_000, now));
		actions.push({ kind: 'gentle_mode', until: now + 12 * 3600_000 });
		hints.push('已切到 12 小时温和陪伴模式，收起嘴硬和打趣，说话柔和踏实');
	}

	if (ANTI_ROBOT_RE.test(raw)) {
		onAccept(() => setKv(db, ANTI_ROBOT_KV, now, now));
		actions.push({ kind: 'anti_robot' });
		hints.push('对方觉得刚才太像机器人了，立刻收起模板腔和客服语气，短句坦率接住');
	}

	const target = SILENT_MEMORY_RE.test(raw) || PRIVATE_ONLY_RE.test(raw) || IMMORTAL_PIN_RE.test(raw)
		? tuningTarget(db, ownerId, raw, now) : null;
	// “上一条”按获准准备时的来源绑定；真正接纳前撤回或编辑，不能换目标。
	const onTarget = fn => onAccept(() => {
		const row = db.prepare("SELECT content FROM memory_atoms WHERE id = ? AND owner_id = ? AND status = 'active'").get(target.id, ownerId);
		if (row && row.content === target.content) fn();
	});
	if (SILENT_MEMORY_RE.test(raw)) {
		const latest = target;
		if (latest) {
			onTarget(() => setMemoryPolicy(db, {
				memoryId: latest.id,
				ownerId,
				scope: 'private',
				patch: { canProactivelyMention: false },
				now
			}));
			actions.push({ kind: 'silent_memory', memoryId: latest.id });
			hints.push('已将对应那条记忆设为“记住但别主动提”');
		}
	}

	if (PRIVATE_ONLY_RE.test(raw)) {
		const latest = target;
		if (latest) {
			onTarget(() => setMemoryPolicy(db, {
				memoryId: latest.id,
				ownerId,
				scope: 'private',
				patch: { allowInGroup: false },
				now
			}));
			actions.push({ kind: 'private_only', memoryId: latest.id });
			hints.push('已限制仅在私聊中使用，绝不带进群聊');
		}
	}

	if (IMMORTAL_PIN_RE.test(raw)) {
		const latest = target;
		if (latest) {
			onTarget(() => setMemoryImmortal(db, { memoryId: latest.id, immortal: true, ownerId, scope: 'private', now }));
			actions.push({ kind: 'immortal_pin', memoryId: latest.id });
			hints.push('已设为“永远记得”，不会参与自然遗忘');
		}
	}

	if (actions.length === 0) return { matched: false, actions: [], confirmHint: '' };
	return {
		matched: true,
		actions,
		confirmHint: `[自然磨合已生效] ${hints.join('；')}。顺手轻声应一句，不用报参数名或说“已写入设置”。`
	};
}
