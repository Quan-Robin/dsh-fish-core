/**
 * batch-learner.js —— 两遍三明治上下文批量热梗学习器 + 统一贝叶斯置信度 + 3 批次 KV 回滚。
 */
import { randomUUID } from 'node:crypto';
import { getKv, setKv, withTransaction } from '../memory/db.js';
import { parseLlmJson } from '../models/llm-caller.js';
import { isCleanLearningLine } from '../channels/fish-shield.js';

export const SLANG_ROLLBACK_KV = 'slang.rollback_stack';
const AUDIT_KV = 'slang.batch_audit.v1';

// 和撤销栈分开：只记录时间、固定分类和计数，不记批次名、账号、词条、异常消息和对话。
export function listSlangAudit(db) {
	const rows = getKv(db, AUDIT_KV, []);
	return Array.isArray(rows) ? rows.slice(0, 40) : [];
}

function screenSamples(lines, stats) {
	if (!Array.isArray(lines)) {
		stats.invalid++;
		return [];
	}
	const identities = new Map(), ambiguous = new Set(), seen = new Set();
	const rows = lines.map(line => {
		if (!line || typeof line !== 'object') { stats.invalid++; return null; }
		const ids = [...new Set([line.msgId,line.msg_id,line.id,line.eventId].map(x => String(x ?? '').trim()).filter(Boolean))];
		const timeKey = ['at','ts','created_at','timestamp'].find(k => Object.hasOwn(line,k));
		const time = timeKey && line[timeKey];
		const bad = timeKey !== undefined && (!['number','string'].includes(typeof time) || !Number.isSafeInteger(Number(time)) ||
			Number(time) <= 0 || Number(time) > 8640000000000000);
		if (bad) stats.invalidTime++;
		const key = JSON.stringify([String(line.userId || line.nickname || ''),typeof line.text === 'string' ? line.text : null,
			!!line.isSelf, bad ? 'invalid' : time == null ? null : Number(time)]);
		// 先判所有身份（包括被拒的行），再剔除。否则歧义的第一条仍可作为上下文流入模型。
		for (const id of ids) {
			if (identities.has(id) && identities.get(id) !== key) ambiguous.add(id);
			else identities.set(id,key);
		}
		return { line, ids, bad, time };
	});
	const accepted = [];
	for (const row of rows) {
		if (!row) continue;
		const { line, ids, bad, time } = row;
		if (ids.some(id => ambiguous.has(id))) { stats.ambiguous++; continue; }
		if (bad) continue;
		if (line.isSelf || typeof line.text !== 'string' || !isCleanLearningLine(line.text).clean) { stats.invalid++; continue; }
		if (ids.some(id => seen.has(id))) { stats.duplicates++; continue; }
		for (const id of ids) seen.add(id);
		accepted.push(time === undefined ? line : { ...line, at:Number(time) });
	}
	return accepted;
}

export function bayesianConfidence(oldConf, newConf = 0.7) {
	const hasOld = oldConf !== null && oldConf !== undefined && Number.isFinite(Number(oldConf));
	const blended = hasOld
		? 0.6 * Number(oldConf) + 0.4 * (Number(newConf) || 0.7)
		: (Number(newConf) || 0.7);
	return Number(Math.max(0.55, Math.min(0.95, blended)).toFixed(4));
}

/**
 * 自适应话题感知滑窗切分（目标 ~1800 字，20-40 行，窗口间重叠 10 行；时间断层 >30min 自动切断）。
 */
export function sliceAdaptiveWindows(lines = [], {
	targetChars = 1800,
	minLines = 20,
	maxLines = 40,
	overlapLines = 10,
	gapMs = 30 * 60_000
} = {}) {
	const arr = Array.isArray(lines) ? lines.filter((l) => l && l.text) : [];
	if (arr.length === 0) return [];
	const timeOf = l => Number(l.at || l.ts || 0);
	const gapBefore = i => i > 0 && i < arr.length && timeOf(arr[i - 1]) > 0 &&
		timeOf(arr[i]) - timeOf(arr[i - 1]) > gapMs;
	const windows = [];
	let start = 0;
	let safety = 0;
	while (start < arr.length && safety++ < 200) {
		let end = start;
		let charSum = 0;
		while (end < arr.length && (end - start) < maxLines) {
			if (end > start && gapBefore(end)) break;
			const nextLen = String(arr[end].text || '').length + 12;
			if ((end - start) >= minLines && charSum + nextLen > targetChars) break;
			charSum += nextLen;
			end += 1;
		}
		if (end === start) end = Math.min(arr.length, start + minLines);
		windows.push({
			index: windows.length,
			startLine: start,
			endLine: end - 1,
			lines: arr.slice(start, end)
		});
		if (end >= arr.length) break;
		// 只有因长度截断的同一段对话才需要重叠，不能跨时间断层。
		start = gapBefore(end) ? end : Math.max(start + 1, end - overlapLines);
	}
	return windows;
}

const SLANG_STOPWORDS = new Set([
	'哈哈', '哈哈哈', '好的', '可以', '什么', '怎么', '为什么', '今天', '明天', '没有', '不是', '这个', '那个',
	'真的', '觉得', '感觉', '意思', '知道', '时候', '问题', '一个', '现在', '已经', '确实', '还是', '就是'
]);

/** Pass 1：零成本快速扫描窗口里的候选热梗/习惯用语跨度。 */
export function detectCandidateSpans(windowLines = [], existingTerms = []) {
	const knownSet = new Set((existingTerms || []).map((t) => String(t?.term || t || '').toLowerCase()));
	const termMap = new Map(); // term -> { term, lineIndices: number[], speakers: Set<string>, hits: number }

	const addCandidate = (rawTerm, lineIdx, speaker, quoted = false) => {
		const term = String(rawTerm ?? '').trim();
		if (!term || term.length < 2 || term.length > 16) return;
		if (SLANG_STOPWORDS.has(term) || knownSet.has(term.toLowerCase())) return;
		// 两字短梗只在明确引用时进入候选，不把任意两字切片当成新词。
		if (!isCleanLearningLine(term).clean && !(quoted && /^\p{Script=Han}{2}$/u.test(term))) return;
		let rec = termMap.get(term);
		if (!rec) {
			rec = { term, lineIndices: [], speakers: new Set(), hits: 0 };
			termMap.set(term, rec);
		}
		if (rec.lineIndices.includes(lineIdx)) return;
		rec.lineIndices.push(lineIdx);
		if (speaker) rec.speakers.add(speaker);
		rec.hits += 1;
	};

	for (let i = 0; i < windowLines.length; i++) {
		const line = windowLines[i];
		const text = String(line?.text ?? '');
		const speaker = String(line?.userId || line?.nickname || `u${i}`);

		for (const m of text.matchAll(/[「“]([^」”]{2,12})[」”]/g)) {
			addCandidate(m[1], i, speaker, true);
		}
		for (const m of text.matchAll(/\b([A-Za-z][A-Za-z0-9]{1,10})\b/g)) {
			addCandidate(m[1], i, speaker);
		}
		for (const m of text.matchAll(/([\u4e00-\u9fff]{2,5}(?:了|梗|人|麻|死|头|批|哥|姐|味|流))/g)) {
			addCandidate(m[1], i, speaker);
		}
		// 相邻两字词高频共振（2..4字 CJK chunk）
		const chunks = text.match(/[\u4e00-\u9fff]{2,4}/g) || [];
		for (const ck of chunks) {
			addCandidate(ck, i, speaker);
		}
	}

	return [...termMap.values()]
		.filter((c) => c.speakers.size >= 2 || (c.hits >= 2 && /[A-Za-z「“]/.test(c.term)))
		.sort((a, b) => (b.speakers.size * 3 + b.hits) - (a.speakers.size * 3 + a.hits))
		.slice(0, 12);
}

/** Pass 2：为每个候选跨度构建 [前3 / 命中 / 后2] 三明治上下文卡。 */
export function buildSandwichCards(windowLines = [], candidates = []) {
	const cards = [];
	for (const cand of candidates) {
		const anchor = cand.lineIndices[0] ?? 0;
		const from = Math.max(0, anchor - 3);
		const to = Math.min(windowLines.length - 1, anchor + 2);
		const prevLines = [];
		const nextLines = [];
		let hitLine = '';
		for (let i = from; i <= to; i++) {
			const row = windowLines[i];
			const sp = String(row?.nickname || row?.userId || '群友');
			const formatted = `[${i + 1}] ${sp}: ${String(row?.text || '').slice(0, 160)}`;
			if (i < anchor) prevLines.push(formatted);
			else if (i === anchor) hitLine = formatted;
			else nextLines.push(formatted);
		}
		cards.push({
			term: cand.term,
			anchorIndex: anchor,
			speakersCount: cand.speakers.size,
			hits: cand.hits,
			prevLines,
			hitLine,
			nextLines,
			evidenceLines: [anchor + 1, ...cand.lineIndices.slice(1, 3).map((x) => x + 1)]
		});
	}
	return cards;
}

export function listSlangBatches(db) {
	const stack = getKv(db, SLANG_ROLLBACK_KV, []);
	return Array.isArray(stack) ? stack : [];
}

/** 撤销指定批次（默认最新一批）对 slang_entries 的新增与修改，最多保留最近 3 批历史。 */
export function rollbackSlangBatch(db, batchId = '', now = Date.now()) {
	const stack = listSlangBatches(db);
	if (stack.length === 0) return { ok: false, error: '没有可回滚的梗学习批次' };
	const idx = batchId ? stack.findIndex((b) => b.batchId === String(batchId)) : 0;
	if (idx < 0) return { ok: false, error: `未找到批次: ${batchId}` };
	const target = stack[idx];

	let deleted = 0;
	let restored = 0;
	withTransaction(db, () => {
		for (const item of target.changes || []) {
			if (item.kind === 'insert') {
				deleted += db.prepare('DELETE FROM slang_entries WHERE id = ?').run(String(item.id)).changes;
			} else if (item.kind === 'update' && item.before) {
				const b = item.before;
				restored += db.prepare(`
					UPDATE slang_entries
					SET scope_kind = ?, meaning = ?, example_reply = ?, situation = ?, register = ?,
					    evidence_json = ?, learned_batch = ?, confidence = ?, use_count = ?, updated_at = ?
					WHERE id = ?
				`).run(
					String(b.scope_kind || 'group'),
					String(b.meaning || ''),
					String(b.example_reply || ''),
					String(b.situation || ''),
					String(b.register || 'casual'),
					String(b.evidence_json || '[]'),
					String(b.learned_batch || ''),
					Number(b.confidence ?? 0.7),
					Number(b.use_count ?? 1),
					Number(b.updated_at || now),
					String(item.id)
				).changes;
			}
		}
		const remaining = stack.filter((_, i) => i !== idx);
		setKv(db, SLANG_ROLLBACK_KV, remaining, now);
	});
	return { ok: true, batchId: target.batchId, deleted, restored };
}

/** 记录一次真实命中与反馈，写实 last_hit_at / hit_count / good_count。 */
export function recordSlangHit(db, { scope = 'global', term, positive = true, now = Date.now() } = {}) {
	const cleanTerm = String(term ?? '').trim();
	if (!db || !cleanTerm) return false;
	const scopes = scope && scope !== 'global' ? [String(scope), 'global'] : ['global'];
	const ph = scopes.map(() => '?').join(',');
	const row = db.prepare(`SELECT id FROM slang_entries WHERE term = ? AND scope IN (${ph}) ORDER BY (scope = ?) DESC LIMIT 1`)
		.get(cleanTerm, ...scopes, String(scope));
	if (!row) return false;
	const res = db.prepare(`
		UPDATE slang_entries
		SET last_hit_at = ?, hit_count = hit_count + 1, good_count = good_count + ?, updated_at = ?
		WHERE id = ?
	`).run(now, positive ? 1 : 0, now, row.id);
	return res.changes > 0;
}

export class BatchSlangLearner {
	constructor({ db, slangStore, completeFn = null, router = null, now = () => Date.now(), log = () => {}, canCommit = null }) {
		this.db = db;
		this.slangStore = slangStore;
		this.completeFn = completeFn;
		this.router = router;
		this.now = now;
		this.log = log;
		this.canCommit = canCommit;
	}

	async learnFromMessages(options = {}) {
		const stats = { at:this.now(), ambiguous:0, invalidTime:0, invalid:0, duplicates:0, rejectedTerms:0, learned:0 };
		let status = 'failed';
		try {
			const lines = screenSamples(options.lines === undefined ? [] : options.lines,stats);
			const result = await this._learnScreened({ ...options, lines }, stats);
			stats.learned = result.learned;
			status = result.auditStatus || (stats.ambiguous || stats.invalidTime || stats.invalid || stats.rejectedTerms
				? stats.learned ? 'partial' : 'rejected' : stats.learned ? 'accepted' : 'empty');
			return { ...result, auditStatus:status };
		} finally {
			// 异常仍按原契约交给调用者，落盘的只有脱敏摘要。
			if (this.db && this.db.isOpen !== false) {
				withTransaction(this.db, () => {
					setKv(this.db,AUDIT_KV,[{ status, ...stats },...listSlangAudit(this.db)].slice(0,40),stats.at);
				});
			}
		}
	}

	async _learnScreened({
		scope = 'global',
		lines:eligible,
		batchId = `batch_${randomUUID().slice(0, 8)}`,
		extractCardsFn = null
	}, stats) {
		const ts = stats.at;
		const windows = sliceAdaptiveWindows(eligible);
		stats.accepted = eligible.length;
		const existing = this.slangStore?.listScoped?.({ scope, limit: 60 }) ?? [];
		const allCards = [];
		const seenTerms = new Set();

		for (const w of windows) {
			const cands = detectCandidateSpans(w.lines, existing);
			const cards = buildSandwichCards(w.lines, cands);
			for (const c of cards) {
				if (seenTerms.has(c.term.toLowerCase())) continue;
				seenTerms.add(c.term.toLowerCase());
				allCards.push({ ...c, evidenceLines: c.evidenceLines.map(i => i + w.startLine) });
			}
		}

		if (allCards.length === 0) {
			return { ok: true, batchId, windows: windows.length, candidates: 0, learned: 0 };
		}

		let extracted;
		const candidates = allCards.slice(0, typeof extractCardsFn === 'function' ? 12 : 10);
		const evidence = new Map(candidates.map(c => [c.term, c.evidenceLines]));
		if (typeof extractCardsFn === 'function') {
			extracted = await extractCardsFn(candidates);
		} else if (typeof this.completeFn === 'function') {
			const cardPrompt = candidates.map((c, idx) => [
				`[候选 ${idx + 1}] 词条=${c.term} (共${c.speakersCount}人/${c.hits}次)`,
				...c.prevLines.map((x) => `  前情 ${x}`),
				`  命中 ${c.hitLine}`,
				...c.nextLines.map((x) => `  后续 ${x}`)
			].join('\n')).join('\n\n');
			const route = this.router?.selectRoute?.({ taskType: 'digest', channel: 'qq_group' }) ?? { model: 'deepseek-flash', temperature: 0.2 };
			const llmRes = await this.completeFn({
				route,
				systemPrompt: '你是现代中文社群热梗与语境分析器。根据三明治上下文卡提炼词条含义，严格返回 JSON {"terms":[{"term":"","meaning":"","exampleReply":"","situation":"","register":"casual|meme|teasing|formal","confidence":0.72,"evidenceLines":[1]}]}。拒绝无依据脑补。',
				prompt: cardPrompt,
				taskType: 'slang_sandwich',
				maxTokens: 1200,
				temperature: 0.2
			});
			const parsed = parseLlmJson(llmRes?.text ?? llmRes);
			if (llmRes?.ok !== false && Array.isArray(parsed?.terms)) extracted = parsed.terms;
		} else {
			extracted = allCards.slice(0, 8).map((c) => {
				const bodyOnly = String(c.hitLine || '').replace(/^\[\d+\]\s*[^:]+:\s*/, '').slice(0, 60);
				return {
					term: c.term,
					meaning: `多人在群聊语境中高频使用（例句：${bodyOnly.slice(0, 28)}）`,
					exampleReply: bodyOnly,
					situation: c.prevLines.length > 0 ? '接前文群聊起哄或吐槽时' : '群聊日常接茬时',
					register: /[A-Za-z]/.test(c.term) ? 'meme' : 'casual',
					confidence: Math.min(0.85, 0.58 + c.speakersCount * 0.08),
					evidenceLines: c.evidenceLines
				};
			});
		}

		const batchChanges = [];
		let learned = 0;
		const cleanScope = String(scope || 'global');
		const scopeKind = cleanScope.startsWith('group:') ? 'group' : (cleanScope.startsWith('private:') ? 'dm' : 'both');

		// 释义还依赖前后文。等待模型时若来源失效，不只删掉命中行，而是放弃这批二次提炼。
		if (this.canCommit && !this.canCommit(cleanScope, eligible)) {
			return { ok: true, batchId, windows: windows.length, candidates: allCards.length, learned: 0, auditStatus:'source_revoked' };
		}
		if (!Array.isArray(extracted)) {
			return { ok:false, batchId, windows:windows.length, candidates:allCards.length, learned:0, auditStatus:'malformed' };
		}
		stats.rejectedTerms = extracted.length;
		withTransaction(this.db, () => {
			for (const item of extracted) {
				if (typeof item?.term !== 'string' || typeof item.meaning !== 'string' ||
					(item.confidence != null && !Number.isFinite(Number(item.confidence)))) continue;
				const term = String(item?.term ?? '').trim().slice(0, 32);
				const meaning = String(item?.meaning ?? '').trim().slice(0, 120);
				if (!evidence.has(term) || !meaning) continue;
				const exReply = String(item?.exampleReply ?? item?.example_reply ?? '').trim().slice(0, 80);
				const sit = String(item?.situation ?? '').trim().slice(0, 80);
				if (!isCleanLearningLine([term,meaning,exReply,sit].join(' ')).clean) continue;
				const prev = this.db.prepare('SELECT * FROM slang_entries WHERE scope = ? AND term = ?').get(cleanScope, term);
				const nextConf = bayesianConfidence(prev?.confidence ?? null, item?.confidence ?? 0.7);
				const reg = ['casual', 'meme', 'teasing', 'formal'].includes(item?.register) ? item.register : 'casual';
				const evJson = JSON.stringify(evidence.get(term));
				evidence.delete(term);

				if (prev) {
					batchChanges.push({ kind: 'update', id: prev.id, before: prev });
					this.db.prepare(`
						UPDATE slang_entries
						SET scope_kind = ?, meaning = ?,
							example_reply = CASE WHEN ? <> '' THEN ? ELSE example_reply END,
							situation = CASE WHEN ? <> '' THEN ? ELSE situation END,
							register = ?, evidence_json = ?, learned_batch = ?,
							confidence = ?, use_count = use_count + 1, updated_at = ?
						WHERE id = ?
					`).run(scopeKind, meaning, exReply, exReply, sit, sit, reg, evJson, batchId, nextConf, ts, prev.id);
				} else {
					const newId = randomUUID();
					batchChanges.push({ kind: 'insert', id: newId });
					this.db.prepare(`
						INSERT INTO slang_entries (
							id, scope, scope_kind, term, meaning, example_reply, situation, register,
							evidence_json, learned_batch, confidence, use_count, updated_at
						) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
					`).run(newId, cleanScope, scopeKind, term, meaning, exReply, sit, reg, evJson, batchId, nextConf, ts);
				}
				learned += 1;
				stats.rejectedTerms--;
			}
			if (batchChanges.length > 0) {
				const curStack = listSlangBatches(this.db);
				const nextStack = [
					{ batchId, scope: cleanScope, count: learned, createdAt: ts, changes: batchChanges },
					...curStack
				].slice(0, 3);
				setKv(this.db, SLANG_ROLLBACK_KV, nextStack, ts);
			}
		});

		return {
			ok: true,
			batchId,
			windows: windows.length,
			candidates: allCards.length,
			learned
		};
	}
}
