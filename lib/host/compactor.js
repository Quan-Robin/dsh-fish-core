/**
 * compactor.js —— DSH 0.2.2-rc.5 中文双轨关系压缩器。
 *
 * 目标：在宿主默认英文软件工程压缩器（compaction-basic）触发之前，
 * 按 DSH 0.2.x surfaceOp 硬校验规范预抢占压缩，生成中文双轨关系墓碑，同时严保：
 *  1. 绝不覆盖 seq 0、system/message、developer/message 及 source.kind === 'runtime-context'；
 *  2. 墓碑事件角色固定为 user/message（宿主禁止 assistant/message 携带 sourceEventSeqs）；
 *  3. 被遮蔽区间内的每个 surface 节点 seq 都完整列入 sourceEventSeqs。
 */

export const COMPACT_TOMBSTONE_MARKER = '[fish-core relationship-compaction]';

// dsh-compaction-basic 的 frameSummary() 会在中文总结外层拼接英文 checkpoint preamble，此处 2 轮衔接锚点用于对冲其工程语气。
export const COMPACTION_POST_ANCHOR_HINT = '[记忆衔接] 刚才已把较早的聊天整理收起，直接接着眼前的话题和原本的熟人语气自然往下聊，绝不提“压缩/检查点/摘要/继续任务”等词。';

/** 生成用于替换 DSH 宿主英文软件工程压缩指令的中文伴侣关系压缩提示词。 */
export function buildCompanionCompactionInstruction({
	personaName = '小鱼',
	speakerName = '主人',
	relationStage = 'close',
	isGroup = false
} = {}) {
	const who = isGroup ? '群友' : (String(speakerName || '主人').trim() || '主人');
	const self = String(personaName || '小鱼').trim() || '小鱼';
	return [
		`你正在帮「${self}」整理她与「${who}」较早的日常聊天记录（当前关系阶段：${relationStage || 'close'}），供后面的熟人对话无缝接续。`,
		'请用简体中文写一份极简、准确的记忆收束笔记，严禁调用任何工具，也不要使用任何英文编程交接模板（不要写 progress / next steps / task / handoff / resume）。',
		'严格按以下四栏输出，总字数明显短于原文：',
		'【事实与已纠正信息】记下确定无疑的事实、偏好、时间、人名、地点；若某件事已被【已纠正】或改口，只保留最新版本，绝不脑补。',
		'【约定、挂念与话题边界】记下未完结的约定/计划，以及对方明确不想再继续或避讳的话题边界。',
		'【关系温度与高情感原话】简要概括这段聊天的情绪起伏与氛围，摘录 1～3 句关键原话、昵称或双方熟梗。',
		'【当前聊天落点】一句话说明收束前正在聊的具体事情，让接下来的日常对话自然接茬；不要列待办任务或行动清单。',
		'如果前文已经包含 <compacted-summary> 或 <recent-messages> 块，请只保留仍然有效的事实并与新信息合并精简，不要原样照抄旧摘要。'
	].join('\n');
}

/**
 * 拦截并改写伴侣会话的 dsh-compaction-basic 压缩请求：
 * 严格原样保留 messages[0..-2]（保护 DeepSeek KV 前缀缓存），仅将末尾 user 压缩指令替换为中文关系压缩指令。
 */
export function rewriteCompactionStreamOptions(options, meta = {}) {
	if (!options || options.purpose !== 'compaction' || !Array.isArray(options.messages) || options.messages.length < 2) {
		return { rewritten: false, options };
	}
	const lastIdx = options.messages.length - 1;
	const lastMsg = options.messages[lastIdx];
	if (!lastMsg || lastMsg.role !== 'user') {
		return { rewritten: false, options };
	}
	const instruction = buildCompanionCompactionInstruction(meta);
	const nextLast = {
		...lastMsg,
		content: [{ type: 'text', text: instruction }]
	};
	const nextMessages = [...options.messages.slice(0, lastIdx), nextLast];
	return {
		rewritten: true,
		options: {
			...options,
			messages: nextMessages
		}
	};
}

export const SURFACE_EVENT_TYPES = Object.freeze([
	'system/message',
	'developer/message',
	'user/message',
	'assistant/message',
	'tool/result'
]);

const SURFACE_SET = new Set(SURFACE_EVENT_TYPES);

export function isSurfaceEvent(event) {
	return Boolean(event) && SURFACE_SET.has(String(event.type ?? '')) && event.surfaceOp !== undefined;
}

function isProtectedBoundary(event) {
	if (!event) return true;
	const seq = Number(event.seq);
	if (!Number.isSafeInteger(seq) || seq <= 0) return true;
	const type = String(event.type ?? '');
	if (type === 'system/message' || type === 'developer/message') return true;
	if (type === 'user/message' && event?.data?.source?.kind === 'runtime-context') return true;
	return false;
}

export function extractEventText(event) {
	const content = event?.data?.content ?? event?.content;
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		return content
			.filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
			.map((b) => String(b.text ?? ''))
			.join('\n')
			.trim();
	}
	return '';
}

function charLengthOf(event) {
	const t = extractEventText(event);
	if (t) return [...t].length;
	try {
		return JSON.stringify(event?.data ?? '').length;
	} catch {
		return 0;
	}
}

/** 从将被折叠的历史段落提取双轨摘要（事实账本 + 关系与高情感原话）。 */
export function buildDualTrackSummaryText(events, { relationStage = 'acquaintance' } = {}) {
	const facts = [];
	const emotionalQuotes = [];

	for (const ev of events) {
		const txt = extractEventText(ev).replace(/\s+/g, ' ').trim();
		if (!txt || txt.startsWith(COMPACT_TOMBSTONE_MARKER)) continue;

		const roleLabel = ev.type === 'user/message' ? '对方' : ev.type === 'assistant/message' ? '小鱼' : '记录';
		if (/(记住|约定|承诺|改掉|不喜欢|喜欢|明天|下周|生日|住|养|叫|名字|其实|不是)/.test(txt) && facts.length < 5) {
			facts.push(`- ${roleLabel}: ${txt.slice(0, 56)}`);
		}
		if (/(难过|开心|想你|抱|生气|委屈|谢谢|陪|孤单|吓|担心|哈哈|感动|讨厌|紧张|累)/.test(txt) && emotionalQuotes.length < 3) {
			emotionalQuotes.push(`「${txt.slice(0, 48)}」`);
		}
	}

	const trackA = facts.length > 0 ? facts.join('\n') : '- 暂未出现需要单独记账的新事实/约定变化';
	const trackB = [
		`- 阶段判断: ${relationStage}`,
		emotionalQuotes.length > 0 ? `- 情绪原话摘录: ${emotionalQuotes.join(' / ')}` : '- 情绪氛围平稳日常对话'
	].join('\n');

	return [
		`${COMPACT_TOMBSTONE_MARKER} 以下为早期对话的双轨收起摘要（原事件仍在会话流水账中）：`,
		'【轨道A·事实与约定变化】',
		trackA,
		'【轨道B·关系脉络与高情感片段】',
		trackB
	].join('\n');
}

/**
 * 规划关系压缩替换区间（纯函数）。
 * 跳过受保护边界与保留的尾部最近 `keepTailCount` 条 surface 消息，按连续区间切分 `runs`。
 */
export function planRelationshipCompaction(events = [], { keepTailCount = 12, minChars = 600, relationStage = 'acquaintance' } = {}) {
	if (!Array.isArray(events) || events.length === 0) return null;

	const sorted = [...events]
		.filter((e) => Number.isSafeInteger(Number(e?.seq)))
		.sort((a, b) => Number(a.seq) - Number(b.seq));

	const surfaceEvents = sorted.filter(isSurfaceEvent);
	if (surfaceEvents.length <= keepTailCount + 2) return null;

	const cutoffSeq = Number(surfaceEvents[surfaceEvents.length - keepTailCount].seq);
	const candidateWindow = sorted.filter((e) => Number(e.seq) < cutoffSeq);

	const runs = [];
	let cur = null;
	for (const ev of candidateWindow) {
		if (isProtectedBoundary(ev)) {
			cur = null;
			continue;
		}
		if (!isSurfaceEvent(ev)) continue;

		if (!cur) {
			cur = { nodes: [], events: [], chars: 0 };
			runs.push(cur);
		}
		cur.nodes.push(Number(ev.seq));
		cur.events.push(ev);
		cur.chars += charLengthOf(ev);
	}

	const picked = runs.filter((r) => r.chars >= minChars && r.nodes.length >= 2);
	if (picked.length === 0) return null;

	return {
		runs: picked.map((r) => ({
			startSeq: r.nodes[0],
			endSeq: r.nodes[r.nodes.length - 1],
			sourceEventSeqs: r.nodes,
			chars: r.chars,
			tombstoneEvent: {
				type: 'user/message',
				surfaceOp: {
					op: 'replace',
					startSeq: r.nodes[0],
					endSeq: r.nodes[r.nodes.length - 1]
				},
				sourceEventSeqs: [...r.nodes],
				data: {
					role: 'user',
					source: { kind: 'fish-core/compaction' },
					content: [{
						type: 'text',
						text: buildDualTrackSummaryText(r.events, { relationStage })
					}]
				}
			}
		}))
	};
}

/** 会话过长准备新开替代会话时的交接摘要，确保关系不失忆。 */
export function buildHandoff({ personName = '对方', relationStage = 'acquaintance', openLoops = [], recentSummary = '' } = {}) {
	const loops = openLoops.slice(0, 3).map((l) => `- ${l.topic}${l.detail ? `: ${l.detail}` : ''}`).join('\n');
	return [
		`[会话无缝交接·对象=${personName}·阶段=${relationStage}]`,
		recentSummary ? `上一段对话主线：${recentSummary}` : '',
		loops ? `未完结挂念：\n${loops}` : ''
	].filter(Boolean).join('\n');
}

export const SILENT_WAKE_TOMBSTONE_MARKER = '[fish-core silent wake]';

/**
 * 静默唤醒折叠（借鉴 dsh-fish/lib/compact.js）：
 * 当主动唤醒检查后决定"什么都不说"，将该静默轮里的冗余空转折叠为约 70B 的 user/message 墓碑，
 * 严保不越过宿主投影/runtime-context/人类发言边界。
 */
export function planSilentWakeCompaction(events = [], { startSeq, endSeq, wakeAt = Date.now(), minChars = 160 } = {}) {
	if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || endSeq < startSeq) return null;
	const inRange = events
		.filter((e) => Number.isSafeInteger(Number(e?.seq)) && Number(e.seq) >= startSeq && Number(e.seq) <= endSeq)
		.sort((a, b) => Number(a.seq) - Number(b.seq));
	if (inRange.length === 0) return null;

	const owned = (e) => {
		if (!isSurfaceEvent(e) || isProtectedBoundary(e)) return false;
		if (e.type === 'user/message') {
			return e?.data?.source?.kind === 'fish-core/wake';
		}
		return true;
	};

	const runs = [];
	let cur = null;
	for (const e of inRange) {
		if (isProtectedBoundary(e) || (e.type === 'user/message' && !owned(e))) {
			cur = null;
			continue;
		}
		if (!owned(e)) continue;
		if (!cur) {
			cur = { nodes: [], chars: 0 };
			runs.push(cur);
		}
		cur.nodes.push(Number(e.seq));
		cur.chars += charLengthOf(e);
	}

	const picked = runs.filter((r) => r.chars >= minChars);
	if (picked.length === 0) return null;

	const d = new Date(wakeAt);
	const p = (x) => String(x).padStart(2, '0');
	const stamp = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;

	return {
		runs: picked.map((r) => ({
			startSeq: r.nodes[0],
			endSeq: r.nodes[r.nodes.length - 1],
			sourceEventSeqs: r.nodes,
			tombstoneEvent: {
				type: 'user/message',
				surfaceOp: { op: 'replace', startSeq: r.nodes[0], endSeq: r.nodes[r.nodes.length - 1] },
				sourceEventSeqs: [...r.nodes],
				data: {
					role: 'user',
					source: { kind: 'fish-core/silent-wake' },
					content: [{ type: 'text', text: `${SILENT_WAKE_TOMBSTONE_MARKER} ${stamp} 看了一圈没有开口（已省篇幅收起）。` }]
				}
			}
		}))
	};
}
