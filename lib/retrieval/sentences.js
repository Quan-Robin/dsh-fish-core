/**
 * sentences.js —— Kurolace 3B-Sent 自然句切分、SQ8 INT8 对称量化与句级 MaxSim 聚合。
 *
 * 解决长段多事实记忆被整段均值向量稀释造成的“中间失忆”问题。
 */
import { randomUUID } from 'node:crypto';
import { tokenizeForBm25 } from './segment.js';
import { bigramDice } from '../memory/store.js';

/** 3B-Sent 自然句末切分：只在句末标点切分，过短碎片向邻句合并，最多保留 maxSpans 段。 */
export function splitSentences3B(text, { minChars = 8, maxSpans = 8 } = {}) {
	const src = String(text ?? '');
	if (!src.trim()) return [];

	const rawParts = [];
	const re = /[^。！？；;\n!?]+(?:[。！？；;\n!?]+|$)/g;
	let m;
	while ((m = re.exec(src)) !== null) {
		const chunk = m[0];
		if (!chunk || !chunk.trim()) continue;
		const leadTrim = chunk.length - chunk.trimStart().length;
		const trimmed = chunk.trim();
		const start = m.index + leadTrim;
		rawParts.push({
			spanStart: start,
			spanEnd: start + trimmed.length,
			text: trimmed
		});
	}

	if (rawParts.length === 0) {
		return [{ idx: 0, spanStart: 0, spanEnd: src.trim().length, text: src.trim() }];
	}

	// 合并过短碎片（< minChars）
	const merged = [];
	for (const part of rawParts) {
		if (merged.length > 0 && [...part.text].length < minChars) {
			const prev = merged[merged.length - 1];
			prev.text = src.slice(prev.spanStart, part.spanEnd).trim();
			prev.spanEnd = part.spanEnd;
		} else {
			merged.push({ ...part });
		}
	}
	if (merged.length > 1 && [...merged[0].text].length < minChars) {
		const first = merged.shift();
		merged[0] = {
			spanStart: first.spanStart,
			spanEnd: merged[0].spanEnd,
			text: src.slice(first.spanStart, merged[0].spanEnd).trim()
		};
	}

	// 若超过 maxSpans，尾段合并收敛
	while (merged.length > maxSpans) {
		const tail = merged.pop();
		const prev = merged[merged.length - 1];
		prev.spanEnd = tail.spanEnd;
		prev.text = src.slice(prev.spanStart, tail.spanEnd).trim();
	}

	return merged.map((s, idx) => ({ idx, ...s }));
}

/** 对称 INT8 (SQ8) 量化：压缩 Float32 向量体积约 4×，MAE < 0.001。 */
export function quantizeSQ8(vec) {
	if (!vec || typeof vec.length !== 'number' || vec.length === 0) {
		return { blob: Buffer.alloc(0), scale: 0 };
	}
	let maxAbs = 0;
	for (let i = 0; i < vec.length; i++) {
		const a = Math.abs(Number(vec[i]) || 0);
		if (a > maxAbs) maxAbs = a;
	}
	const scale = maxAbs > 1e-9 ? maxAbs / 127 : 0;
	const i8 = new Int8Array(vec.length);
	if (scale > 0) {
		for (let i = 0; i < vec.length; i++) {
			const q = Math.round((Number(vec[i]) || 0) / scale);
			i8[i] = Math.max(-127, Math.min(127, q));
		}
	}
	return {
		blob: Buffer.from(i8.buffer, i8.byteOffset, i8.byteLength),
		scale
	};
}

/** 计算 Float32 查询向量与 SQ8 INT8 存储向量的点积。 */
export function dotSQ8(queryF32, blob, scale) {
	if (!queryF32 || !blob || !scale || blob.length === 0) return 0;
	const n = Math.min(queryF32.length, blob.length);
	const i8 = new Int8Array(blob.buffer, blob.byteOffset, n);
	let acc = 0;
	for (let i = 0; i < n; i++) {
		acc += queryF32[i] * i8[i];
	}
	return acc * Number(scale);
}

/** 为单条记忆索引自然句切分段落进 memory_sentences 表。 */
export function indexMemorySentences(db, { memoryId, content, now = Date.now(), minChars = 8, maxSpans = 8 } = {}) {
	const mid = String(memoryId ?? '').trim();
	const text = String(content ?? '').trim();
	if (!mid || !text) return 0;
	const spans = splitSentences3B(text, { minChars, maxSpans });
	db.prepare('DELETE FROM memory_sentences WHERE memory_id = ?').run(mid);
	const ins = db.prepare(`
		INSERT INTO memory_sentences (id, memory_id, idx, span_start, span_end, text, vec_sq8, vec_scale, generation_id, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, NULL, 0, 0, ?)
	`);
	for (const s of spans) {
		ins.run(randomUUID(), mid, s.idx, s.spanStart, s.spanEnd, s.text, now);
	}
	return spans.length;
}

/**
 * 句级 MaxSim 评分（优先使用 SQ8 句向量点积，离线自动退回词法+二元切分跨度匹配）。
 * @returns {Map<string, { score: number, matchedSpan: string, spanStart: number, spanEnd: number, mode: string }>}
 */
export function scoreSentenceMaxSim(db, { memoryIds = [], query = '', queryVec = null, generationId = 0 } = {}) {
	const out = new Map();
	const ids = [...new Set((Array.isArray(memoryIds) ? memoryIds : []).map((x) => String(x || '')).filter(Boolean))];
	const q = String(query ?? '').trim();
	if (ids.length === 0 || !q) return out;

	const ph = ids.map(() => '?').join(',');
	const rows = db.prepare(`
		SELECT memory_id, idx, span_start, span_end, text, vec_sq8, vec_scale, generation_id
		FROM memory_sentences
		WHERE memory_id IN (${ph})
		ORDER BY memory_id, idx ASC
	`).all(...ids);
	if (rows.length === 0) return out;

	const qTerms = [...new Set(tokenizeForBm25(q).map((t) => t.term).filter(Boolean))];
	for (const r of rows) {
		let score = 0;
		let mode = 'lexical';
		if (queryVec && generationId > 0 && Number(r.generation_id) === generationId && r.vec_sq8 && Number(r.vec_scale) > 0) {
			score = Math.max(0, dotSQ8(queryVec, r.vec_sq8, Number(r.vec_scale)));
			mode = 'sq8';
		} else {
			const sTerms = new Set(tokenizeForBm25(r.text).map((t) => t.term));
			let hits = 0;
			for (const qt of qTerms) {
				if (sTerms.has(qt)) hits += 1;
			}
			const coverage = qTerms.length > 0 ? hits / qTerms.length : 0;
			const dice = bigramDice(q, r.text);
			score = Math.min(1.0, 0.7 * coverage + 0.3 * dice);
		}
		const prev = out.get(r.memory_id);
		if (!prev || score > prev.score) {
			out.set(r.memory_id, {
				score: Number(score.toFixed(4)),
				matchedSpan: r.text,
				spanStart: r.span_start,
				spanEnd: r.span_end,
				mode
			});
		}
	}
	return out;
}
