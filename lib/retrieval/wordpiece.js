/**
 * wordpiece.js —— 零外部依赖纯 JS BERT WordPiece 分词器（兼容中文 CJK + 英文 subword）。
 *
 * 为 Kurolace / bge-reranker 类 BERT ONNX 模型提供 [CLS] query [SEP] doc [SEP] 张量输入。
 */
import { existsSync, readFileSync } from 'node:fs';

function isCjkChar(code) {
	return (
		(code >= 0x4E00 && code <= 0x9FFF) ||
		(code >= 0x3400 && code <= 0x4DBF) ||
		(code >= 0x20000 && code <= 0x2A6DF) ||
		(code >= 0xF900 && code <= 0xFAFF) ||
		(code >= 0x3000 && code <= 0x303F) ||
		(code >= 0xFF00 && code <= 0xFFEF)
	);
}

function isPunctOrSymbol(ch) {
	return /[\p{P}\p{S}]/u.test(ch);
}

export class BertWordPieceTokenizer {
	constructor(vocabTokens = []) {
		this.vocab = new Map();
		if (Array.isArray(vocabTokens)) {
			vocabTokens.forEach((tok, idx) => {
				const clean = String(tok ?? '');
				if (clean && !this.vocab.has(clean)) this.vocab.set(clean, idx);
			});
		}
		this.unkId = this.vocab.get('[UNK]') ?? 100;
		this.clsId = this.vocab.get('[CLS]') ?? 101;
		this.sepId = this.vocab.get('[SEP]') ?? 102;
		this.padId = this.vocab.get('[PAD]') ?? 0;
	}

	static fromTokens(tokens) {
		return new BertWordPieceTokenizer(tokens);
	}

	static fromVocabFile(vocabPath) {
		if (!vocabPath || !existsSync(vocabPath)) {
			throw new Error(`找不到 BERT vocab.txt: ${vocabPath}`);
		}
		const lines = readFileSync(vocabPath, 'utf8').split(/\r?\n/);
		if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
		return new BertWordPieceTokenizer(lines);
	}

	_basicTokenize(text) {
		const out = [];
		let cur = '';
		const flush = () => {
			if (cur) {
				out.push(cur);
				cur = '';
			}
		};
		for (const ch of String(text ?? '').toLowerCase()) {
			const code = ch.codePointAt(0) || 0;
			if (/\s/.test(ch)) {
				flush();
			} else if (isCjkChar(code) || isPunctOrSymbol(ch)) {
				flush();
				out.push(ch);
			} else {
				cur += ch;
			}
		}
		flush();
		return out;
	}

	_wordPieceWord(word) {
		if (!word) return [];
		if (this.vocab.has(word)) return [this.vocab.get(word)];
		if (word.length > 100) return [this.unkId];

		const chars = [...word];
		const subIds = [];
		let start = 0;
		while (start < chars.length) {
			let end = chars.length;
			let foundId = null;
			while (start < end) {
				let sub = chars.slice(start, end).join('');
				if (start > 0) sub = `##${sub}`;
				if (this.vocab.has(sub)) {
					foundId = this.vocab.get(sub);
					break;
				}
				end -= 1;
			}
			if (foundId === null) {
				return [this.unkId];
			}
			subIds.push(foundId);
			start = end;
		}
		return subIds;
	}

	tokenizeIds(text, maxTokens = 256) {
		const words = this._basicTokenize(text);
		const ids = [];
		for (const w of words) {
			const pieces = this._wordPieceWord(w);
			for (const id of pieces) {
				ids.push(id);
				if (ids.length >= maxTokens) return ids;
			}
		}
		return ids;
	}

	encodePair(query, doc, { maxLen = 384 } = {}) {
		const cap = Math.max(16, Number(maxLen) || 384);
		let qIds = this.tokenizeIds(query, Math.floor((cap - 3) / 2));
		let dIds = this.tokenizeIds(doc, cap - 3);
		while (qIds.length + dIds.length > cap - 3) {
			if (dIds.length >= qIds.length && dIds.length > 0) dIds.pop();
			else if (qIds.length > 0) qIds.pop();
			else break;
		}

		const ids = [this.clsId, ...qIds, this.sepId, ...dIds, this.sepId];
		const types = [
			0,
			...new Array(qIds.length).fill(0),
			0,
			...new Array(dIds.length).fill(1),
			1
		];
		const mask = new Array(ids.length).fill(1);
		return {
			inputIds: BigInt64Array.from(ids.map((n) => BigInt(n))),
			attentionMask: BigInt64Array.from(mask.map((n) => BigInt(n))),
			tokenTypeIds: BigInt64Array.from(types.map((n) => BigInt(n))),
			length: ids.length
		};
	}
}
