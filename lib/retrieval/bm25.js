/**
 * bm25.js —— 纯 JS Okapi BM25 检索，支持关键词加权与单字降权。
 */
import { tokenizeForBm25 } from './segment.js';

export function bm25Search(docs, query, { k1 = 1.2, b = 0.75, keywordBoost = 1.6 } = {}) {
	if (!Array.isArray(docs) || docs.length === 0) return [];
	const qTokens = tokenizeForBm25(query);
	if (qTokens.length === 0) return [];

	const docStats = [];
	const df = new Map();
	let totalLen = 0;

	for (const doc of docs) {
		const tf = new Map();
		let len = 0;
		for (const { term, weight } of tokenizeForBm25(doc.content ?? '')) {
			tf.set(term, (tf.get(term) ?? 0) + weight);
			len += weight;
		}
		for (const { term, weight } of tokenizeForBm25(doc.keywords ?? '')) {
			const w = weight * keywordBoost;
			tf.set(term, (tf.get(term) ?? 0) + w);
			len += w * 0.5;
		}
		for (const term of tf.keys()) {
			df.set(term, (df.get(term) ?? 0) + 1);
		}
		totalLen += Math.max(1, len);
		docStats.push({ doc, tf, len: Math.max(1, len) });
	}

	const N = docs.length;
	const avgdl = totalLen / Math.max(1, N);
	const results = [];

	for (const { doc, tf, len } of docStats) {
		let score = 0;
		for (const { term, weight: qWeight } of qTokens) {
			const freq = tf.get(term) ?? 0;
			if (freq <= 0) continue;
			const docFreq = df.get(term) ?? 0;
			const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
			const denom = freq + k1 * (1 - b + b * (len / avgdl));
			score += qWeight * idf * ((freq * (k1 + 1)) / denom);
		}
		if (score > 0) {
			results.push({ id: doc.id, score, doc });
		}
	}

	results.sort((a, b) => b.score - a.score);
	return results;
}
