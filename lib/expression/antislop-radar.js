// One vote per reply, not per occurrence: a long message is not a habit.
function features(text) {
	const grams = new Set();
	for (const phrase of text.match(/[\p{Script=Han}]{3,}/gu) || []) {
		const chars = [...phrase];
		for (let n = 3; n <= 6; n++) {
			for (let i = 0; i + n <= chars.length; i++) grams.add(chars.slice(i, i + n).join(''));
		}
	}
	const shape = /[?？]$/u.test(text) ? '反问收尾' : /[!！]$/u.test(text) ? '感叹收尾' :
		text.includes('\n') ? '分行' : text.split(/[，,。；;]/u).filter(Boolean).length >= 3 ? '多分句' : '短直句';
	return { grams, shape };
}

function frequencies(replies) {
	const counts = new Map();
	for (const text of replies) {
		const { grams, shape } = features(text);
		grams.add(`:${shape}`);
		for (const term of grams) counts.set(term, (counts.get(term) || 0) + 1);
	}
	return counts;
}

export function analyzeReplies(replies, { minSamples = 24, minShare = 0.2, minLift = 0.15 } = {}) {
	const sample = replies.slice(-200);
	const result = { samples: sample.length, phrases: [], shapes: [], hint: '' };
	if (sample.length < Math.max(12, minSamples)) return result;
	const n = Math.min(50, Math.floor(sample.length / 2));
	const prior = frequencies(sample.slice(0, -n)), recent = frequencies(sample.slice(-n));
	const signals = [];
	for (const [term, hits] of recent) {
		const share = hits / n, baseline = (prior.get(term) || 0) / (sample.length - n);
		const shape = term.startsWith(':');
		if (hits < 4 || share < (shape ? Math.max(0.55, minShare) : minShare)) continue;
		if (share - baseline < minLift && (shape || share < 0.5)) continue;
		signals.push({ term, hits, share, baseline, lift: share - baseline });
	}
	signals.sort((a, b) => b.lift - a.lift || b.hits - a.hits || b.term.length - a.term.length);
	for (const item of signals) {
		if (item.term.startsWith(':')) {
			if (!result.shapes.length) result.shapes.push({ ...item, term: item.term.slice(1) });
		} else if (result.phrases.length < 3 && !result.phrases.some(p => p.term.includes(item.term) || item.term.includes(p.term))) {
			result.phrases.push(item);
		}
	}
	const habits = [...result.phrases, ...result.shapes].map(s => `「${s.term}」`);
	if (habits.length) result.hint = `最近常用${habits.join('、')}，这次顺着眼前的细节换个讲法，必要的事实照说。`;
	return result;
}

const byDatabase = new WeakMap();
export function radarFor(db) {
	if (!byDatabase.has(db)) byDatabase.set(db, new AntislopRadar());
	return byDatabase.get(db);
}

// Bounded per-process cache, keyed by channel and identity generation. Only finishTurn may feed it.
export class AntislopRadar {
	#buffers = new Map();

	record(key, text, ownerId) {
		if (!key || typeof text !== 'string' || !text.trim()) return;
		const bucket = this.#buffers.get(key) || { entries: [] };
		bucket.entries.push({ text: text.trim().slice(0, 256), ownerId });
		if (bucket.entries.length > 200) bucket.entries.shift();
		bucket.report = null;
		this.#buffers.delete(key);
		this.#buffers.set(key, bucket);
		if (this.#buffers.size > 128) this.#buffers.delete(this.#buffers.keys().next().value);
	}

	forget(ownerId) {
		for (const [key, bucket] of this.#buffers) {
			bucket.entries = bucket.entries.filter(row => row.ownerId !== ownerId);
			bucket.report = null;
			if (!bucket.entries.length) this.#buffers.delete(key);
		}
	}

	read(key, config = {}) {
		const bucket = this.#buffers.get(key);
		if (!bucket || config.enabled === false) return analyzeReplies([]);
		const settings = JSON.stringify(config);
		if (!bucket.report || settings !== bucket.settings) {
			bucket.report = analyzeReplies(bucket.entries.map(row => row.text), config);
			bucket.settings = settings;
		}
		return bucket.report;
	}
}
