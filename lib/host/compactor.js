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
