/**
 * kurolace-reranker.js —— Kurolace INT8 ONNX 本地交叉编码精排器与 FP-Gate 拒答闸门。
 *
 * 特性：
 * 1. Top-15 精排 + Margin-Gated Skip（粗排置信度足够高时直接跳过，省 ~45% 推理）；
 * 2. 校准 logit FP-Gate 拒答闸门（maxLogit < -2.0 拒绝注入陈旧无关记忆）；
 * 3. 可选加载 onnxruntime-node + micro-batch=4 + 120s 空闲自动卸载，缺失时 100% 安全 Fail-Open。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BertWordPieceTokenizer } from './wordpiece.js';

export function sigmoid(x) {
	const v = Number(x);
	if (!Number.isFinite(v)) return 0.5;
	if (v >= 0) {
		const z = Math.exp(-v);
		return 1 / (1 + z);
	}
	const z = Math.exp(v);
	return z / (1 + z);
}

/** Margin-Gated Skip：若粗排 Top1 >= 0.78 且领先 Top2 >= 0.14，直接跳过精排。 */
export function shouldMarginSkip(candidates = [], { top1Threshold = 0.78, gapThreshold = 0.14 } = {}) {
	if (!Array.isArray(candidates) || candidates.length === 0) return false;
	const top1 = Number(candidates[0]?.normalizedScore ?? 0);
	if (top1 < top1Threshold) return false;
	if (candidates.length === 1) return true;
	const top2 = Number(candidates[1]?.normalizedScore ?? 0);
	return (top1 - top2) >= gapThreshold;
}

function resolveModelFiles(modelDir) {
	if (!modelDir) return { vocabPath: '', onnxPath: '' };
	const vocabPath = existsSync(join(modelDir, 'vocab.txt')) ? join(modelDir, 'vocab.txt') : '';
	const candidates = [
		join(modelDir, 'onnx', 'model_quantized.onnx'),
		join(modelDir, 'model_quantized.onnx'),
		join(modelDir, 'onnx', 'model_fp16.onnx'),
		join(modelDir, 'model.onnx')
	];
	const onnxPath = candidates.find((p) => existsSync(p)) || '';
	return { vocabPath, onnxPath };
}

export class KurolaceReranker {
	constructor({
		getConfig = () => ({}),
		dataDir = '',
		log = () => {},
		now = () => Date.now(),
		fetchImpl = globalThis.fetch,
		ortLoader = null,
		scorePairsFn = null
	} = {}) {
		this.getConfig = getConfig;
		this.dataDir = String(dataDir || '');
		this.log = log;
		this.now = now;
		this.fetchImpl = fetchImpl;
		this.ortLoader = ortLoader;
		this.scorePairsFn = scorePairsFn;
		this._ort = null;
		this._session = null;
		this._tokenizer = null;
		this._loadedPaths = null;
		this._idleTimer = null;
		this.lastStatus = { backend: 'uninitialized', ok: false };
	}

	_cfg() {
		const raw = this.getConfig?.() ?? {};
		const defaultDir = this.dataDir ? join(this.dataDir, 'models', 'kurolace-reranker-tiny-zh-v1') : '';
		return {
			enabled: raw.enabled !== false,
			backend: String(raw.backend || 'auto'),
			modelDir: String(raw.modelDir || defaultDir),
			baseURL: String(raw.baseURL || '').trim().replace(/\/+$/, ''),
			apiKey: String(raw.apiKey || '').trim(),
			model: String(raw.model || 'kurolace-reranker-tiny-zh-v1'),
			topN: Math.max(1, Math.min(30, Number(raw.topN ?? 15) || 15)),
			fpGateThreshold: Number.isFinite(Number(raw.fpGateThreshold)) ? Number(raw.fpGateThreshold) : -2.0,
			marginTop1: Number.isFinite(Number(raw.marginTop1)) ? Number(raw.marginTop1) : 0.78,
			marginGap: Number.isFinite(Number(raw.marginGap)) ? Number(raw.marginGap) : 0.14,
			idleUnloadMs: Math.max(5000, Number(raw.idleUnloadMs ?? 120_000) || 120_000),
			timeoutMs: Math.max(100, Number(raw.timeoutMs ?? 1500) || 1500)
		};
	}

	_resetIdleTimer(idleUnloadMs) {
		if (this._idleTimer !== null) clearTimeout(this._idleTimer);
		this._idleTimer = setTimeout(() => {
			void this.dispose();
		}, idleUnloadMs);
		this._idleTimer.unref?.();
	}

	async dispose() {
		if (this._idleTimer !== null) {
			clearTimeout(this._idleTimer);
			this._idleTimer = null;
		}
		if (this._session && typeof this._session.release === 'function') {
			try { await this._session.release(); } catch { /* ignore */ }
		}
		this._session = null;
		this._tokenizer = null;
		this._loadedPaths = null;
	}

	async _ensureOnnxLoaded(cfg) {
		const { vocabPath, onnxPath } = resolveModelFiles(cfg.modelDir);
		if (!vocabPath || !onnxPath) {
			return { ok: false, reason: 'model_files_missing' };
		}
		if (this._session && this._tokenizer && this._loadedPaths === `${vocabPath}|${onnxPath}`) {
			this._resetIdleTimer(cfg.idleUnloadMs);
			return { ok: true };
		}
		let ortMod;
		try {
			ortMod = typeof this.ortLoader === 'function' ? await this.ortLoader() : await import('onnxruntime-node');
			ortMod = ortMod?.default ?? ortMod;
		} catch {
			return { ok: false, reason: 'onnxruntime_not_installed' };
		}
		if (!ortMod?.InferenceSession || !ortMod?.Tensor) {
			return { ok: false, reason: 'onnxruntime_invalid' };
		}
		try {
			this._tokenizer = BertWordPieceTokenizer.fromVocabFile(vocabPath);
			this._session = await ortMod.InferenceSession.create(onnxPath, { executionProviders: ['cpu'] });
			this._ort = ortMod;
			this._loadedPaths = `${vocabPath}|${onnxPath}`;
			this._resetIdleTimer(cfg.idleUnloadMs);
			return { ok: true };
		} catch (err) {
			return { ok: false, reason: `onnx_load_failed:${err?.message ?? err}` };
		}
	}

	async _scoreViaOnnx(query, docs, cfg) {
		const load = await this._ensureOnnxLoaded(cfg);
		if (!load.ok) return { ok: false, reason: load.reason };
		const Tensor = this._ort.Tensor;
		const session = this._session;
		const inputNames = new Set(session.inputNames || []);
		const logits = [];
		const batchSize = 4;

		for (let i = 0; i < docs.length; i += batchSize) {
			const chunk = docs.slice(i, i + batchSize);
			const encoded = chunk.map((d) => this._tokenizer.encodePair(query, d, { maxLen: 384 }));
			const maxL = Math.max(...encoded.map((e) => e.length), 1);
			const bs = encoded.length;
			const ids = new BigInt64Array(bs * maxL).fill(BigInt(this._tokenizer.padId));
			const mask = new BigInt64Array(bs * maxL).fill(0n);
			const types = new BigInt64Array(bs * maxL).fill(0n);
			for (let r = 0; r < bs; r++) {
				const off = r * maxL;
				ids.set(encoded[r].inputIds, off);
				mask.set(encoded[r].attentionMask, off);
				types.set(encoded[r].tokenTypeIds, off);
			}
			const feeds = {
				input_ids: new Tensor('int64', ids, [bs, maxL]),
				attention_mask: new Tensor('int64', mask, [bs, maxL])
			};
			if (inputNames.has('token_type_ids')) {
				feeds.token_type_ids = new Tensor('int64', types, [bs, maxL]);
			}
			const res = await session.run(feeds);
			const firstKey = session.outputNames?.[0] || Object.keys(res)[0];
			const outTensor = res[firstKey];
			const data = outTensor?.data || [];
			const stride = Math.max(1, Math.floor(data.length / bs));
			for (let r = 0; r < bs; r++) {
				logits.push(Number(data[r * stride]) || 0);
			}
		}
		this._resetIdleTimer(cfg.idleUnloadMs);
		return { ok: true, backend: 'onnx', logits };
	}

	async _scoreViaHttp(query, docs, cfg) {
		if (!cfg.baseURL) return { ok: false, reason: 'http_not_configured' };
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
		timer.unref?.();
		try {
			const headers = { 'content-type': 'application/json' };
			if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
			const res = await this.fetchImpl(`${cfg.baseURL}/rerank`, {
				method: 'POST',
				headers,
				body: JSON.stringify({ model: cfg.model, query, documents: docs, return_documents: false }),
				signal: controller.signal
			});
			if (!res.ok) return { ok: false, reason: `http_${res.status}` };
			const body = await res.json();
			const rows = Array.isArray(body?.results) ? body.results : [];
			const logits = new Array(docs.length).fill(-3.0);
			for (const r of rows) {
				const idx = Number(r?.index);
				if (Number.isInteger(idx) && idx >= 0 && idx < docs.length) {
					logits[idx] = Number(r.logit ?? r.relevance_score ?? r.score ?? 0);
				}
			}
			return { ok: true, backend: 'http', logits };
		} catch (err) {
			return { ok: false, reason: `http_err:${err?.message ?? err}` };
		} finally {
			clearTimeout(timer);
		}
	}

	async rerank(query, candidates = [], { biWeight = 0.4, rrWeight = 0.6, allowFpGate = true } = {}) {
		const cfg = this._cfg();
		const q = String(query ?? '').trim();
		if (!cfg.enabled || cfg.backend === 'disabled' || !q || !Array.isArray(candidates) || candidates.length === 0) {
			return { ok: true, skipped: true, reason: 'disabled_or_empty', gate: 'pass', items: candidates };
		}

		if (shouldMarginSkip(candidates, { top1Threshold: cfg.marginTop1, gapThreshold: cfg.marginGap })) {
			this.lastStatus = { backend: 'margin_skip', ok: true, at: this.now() };
			return { ok: true, skipped: true, marginSkipped: true, reason: 'margin_gated_skip', gate: 'pass', items: candidates };
		}

		const topSlice = candidates.slice(0, cfg.topN);
		const restSlice = candidates.slice(cfg.topN);
		const docs = topSlice.map((c) => String(c.matchedSpan || c.mem?.content || c.content || '').slice(0, 512));

		const t0 = performance.now();
		let scoredRes = null;
		if (typeof this.scorePairsFn === 'function') {
			try {
				const rawLogits = await this.scorePairsFn(q, docs);
				scoredRes = { ok: true, backend: 'custom', logits: rawLogits.map(Number) };
			} catch (err) {
				scoredRes = { ok: false, reason: `custom_err:${err?.message ?? err}` };
			}
		} else if (cfg.backend === 'http') {
			scoredRes = await this._scoreViaHttp(q, docs, cfg);
		} else {
			scoredRes = await this._scoreViaOnnx(q, docs, cfg);
			if (!scoredRes.ok && cfg.baseURL && cfg.backend === 'auto') {
				scoredRes = await this._scoreViaHttp(q, docs, cfg);
			}
		}
		const latencyMs = Number((performance.now() - t0).toFixed(2));

		if (!scoredRes?.ok || !Array.isArray(scoredRes.logits) || scoredRes.logits.length !== topSlice.length) {
			this.lastStatus = { backend: 'fail_open', ok: false, reason: scoredRes?.reason || 'unavailable', latencyMs, at: this.now() };
			return { ok: false, skipped: true, reason: scoredRes?.reason || 'unavailable', latencyMs, gate: 'pass', items: candidates };
		}

		const maxLogit = Math.max(...scoredRes.logits);
		// 拒绝会清空整批，未参加精排的尾部也可能有必须保留的纠错或边界。
		const hasProtected = candidates.some((c) => c.mem?.kind === 'correction' || c.mem?.kind === 'boundary');
		if (allowFpGate && !hasProtected && maxLogit < cfg.fpGateThreshold) {
			this.lastStatus = { backend: scoredRes.backend, ok: true, gate: 'reject', maxLogit, latencyMs, at: this.now() };
			return { ok: true, skipped: false, fpGated: true, gate: 'reject', maxLogit: Number(maxLogit.toFixed(4)), latencyMs, backend: scoredRes.backend, items: [] };
		}

		// normalizedScore 已含时效、来源和重要性，逐条再乘原分会让粗排重复投票。
		// 按整批峰值还原分数尺度，保持与未精排的尾部及 MMR 多样性惩罚可比。
		const peak = Math.max(0, ...topSlice.map(c => Number(c.finalScore) || 0));
		const rerankedTop = topSlice.map((cand, idx) => {
			const logit = Number(scoredRes.logits[idx]) || 0;
			const rrProb = sigmoid(logit);
			const relative = peak > 0 ? (Number(cand.finalScore) || 0) / peak : 0;
			const biScore = Math.max(0, Math.min(1, Number(cand.normalizedScore ?? relative)));
			const fused = biWeight * biScore + rrWeight * rrProb;
			return {
				...cand,
				rerankLogit: Number(logit.toFixed(4)),
				rerankProb: Number(rrProb.toFixed(4)),
				finalScore: fused
			};
		});
		rerankedTop.sort((a, b) => b.finalScore - a.finalScore);
		const best = rerankedTop[0].finalScore;
		// 显式给出的零分也是尺度；只有未提供原分的独立调用才直接使用融合分。
		if (best > 0 && (peak > 0 || topSlice.every(c => c.finalScore === 0))) {
			for (const item of rerankedTop) item.finalScore = Number((peak * item.finalScore / best).toFixed(6));
		}

		this.lastStatus = { backend: scoredRes.backend, ok: true, gate: 'pass', maxLogit, latencyMs, at: this.now() };
		return {
			ok: true,
			skipped: false,
			fpGated: false,
			gate: 'pass',
			maxLogit: Number(maxLogit.toFixed(4)),
			latencyMs,
			backend: scoredRes.backend,
			items: [...rerankedTop, ...restSlice]
		};
	}

	status() {
		const cfg = this._cfg();
		const files = resolveModelFiles(cfg.modelDir);
		return {
			enabled: cfg.enabled,
			backend: cfg.backend,
			modelDir: cfg.modelDir,
			vocabReady: Boolean(files.vocabPath),
			onnxReady: Boolean(files.onnxPath),
			sessionLoaded: Boolean(this._session),
			lastStatus: this.lastStatus
		};
	}
}
