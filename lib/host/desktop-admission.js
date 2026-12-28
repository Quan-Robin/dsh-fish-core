import { randomUUID } from 'node:crypto';

// DSH 的 pre-step 决定“准备什么”，user/message 才决定“什么真的进了会话”。
// 一批可能包含数条用户输入，重试不再接纳。消息相同也必须逐个核对 ID 和顺序。
export function desktopAdmission(messages, readText, selection, onError = () => {}) {
	const batch = messages.filter(m => m?.source?.kind === 'user')
		.map(m => ({ id: m.id, text: readText(m.parts ?? m.content ?? m) }))
		.filter(m => m.text);
	if (!batch.length || batch.some(m => typeof m.id !== 'string' || !m.id) ||
		new Set(batch.map(m => m.id)).size !== batch.length) return null;
	let cursor = 0;
	let closed = false;
	const queue = [];
	const discard = () => { closed = true; queue.length = 0; };
	return {
		selection,
		text: batch.map(m => m.text).join('\n'),
		onAccept(fn) { if (!closed) queue.push(fn); },
		discard,
		match(id, text) {
			if (closed) return false;
			if (batch[cursor].id !== id || batch[cursor].text !== text) {
				discard();
				return false;
			}
			if (++cursor !== batch.length) return false;
			closed = true;
			for (const run of queue.splice(0)) {
				try { run(); } catch { onError(); }
			}
			return true;
		}
	};
}

const introductions = [
	'The following information describes your current session:',
	'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
];
const reminder = (header, sections) => {
	const body = sections.map(s => s.text).join('\n\n').replace(/<\/system-reminder\s*>/gi, tag => '<\\' + tag.slice(1));
	return '<system-reminder>\n' + header + '\n\n' + body + '\n</system-reminder>';
};

// 不动原始事件。只替换宿主仍在投影的、结构与正文逐字相符的具名动态快照。
// 不处理压缩摘要、旧格式、用户转述、消息片段或其他插件独有的段落。
export function retireDesktopSnapshots(session, step, dynamic, name = 'fish-core:dynamic') {
	const nodes = session?.surface?.nodes;
	if (!Array.isArray(nodes) || typeof session.eventAt !== 'function' ||
		typeof session.append !== 'function' || step.signal?.aborted || !dynamic) return 0;
	let replaced = 0, last = true;
	for (const seq of [...nodes].reverse()) {
		const event = session.eventAt(seq);
		const msg = event?.data, source = msg?.source;
		if (event?.seq !== seq || event.type !== 'user/message' || source?.kind !== 'runtime-context' || source.form !== 'snapshot') continue;
		const newest = last;
		last = false;
		const parts = source.sections;
		if (!Array.isArray(parts) || parts.some(p => typeof p?.name !== 'string' || typeof p.text !== 'string') ||
			msg.role !== 'user' || msg.content?.length !== 1 || msg.content[0]?.type !== 'text') continue;
		const fish = parts.filter(p => p.name === name);
		if (fish.length !== 1 || (newest && fish[0].text === dynamic)) continue;
		const header = introductions.find(h => reminder(h, parts) === msg.content[0].text);
		if (!header) continue;
		const rest = parts.filter(p => p.name !== name);
		const intent = { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] };
		if (rest.length) {
			session.append('user/message', {
				id: randomUUID(), role: 'user', source: { kind: 'other-instructions', form: 'instructions' },
				content: [{ type: 'text', text: reminder(header, rest) }]
			}, intent);
		} else {
			const message = { id: randomUUID(), role: 'system', source: { kind: 'system-prompt', sections: [] }, content: [] };
			session.append('system/message', { turn: step.turn, step: step.step, message }, intent);
		}
		replaced++;
	}
	return replaced;
}
