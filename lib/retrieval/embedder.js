/**
 * embedder.js —— 本地 Vulkan llama-server.exe / OpenAI 兼容 /v1/embeddings 客户端与后台向量 Worker。
 *
 * 特性与本地适配契约：
 * 1. localhost / 127.0.0.1 / [::1] 端点允许空 apiKey（无需伪造 Bearer token）。
 * 2. 支持 Qwen3-Embedding 指令前缀（仅 query 加 Instruct，文档保持原文）与 BGE-M3 原文直传。
 * 3. L2 归一化 + Float32 小端序 BLOB 写入 vec 表，检索时纯点积计算。
 * 4. 800ms 硬超时 Fail-Open 降级：超时或离线绝不阻塞对话。
 * 5. generation_id 世代锁：模型、端点或维度变化时原子递增清空旧向量，写库前校验世代。
 */
import { bumpVecGeneration, readVecMeta } from '../memory/db.js';
import { buildPrivacyWhereClause } from '../memory/store.js';
import { linkSemanticAndCheckDuplicate } from '../memory/graph.js';
import { quantizeSQ8 } from './sentences.js';

const DEFAULT_QWEN3_INSTRUCT = 'Instruct: 检索与当前对话问题或情绪直接相关的长期记忆\nQuery: ';

export function isLoopbackUrl(rawUrl) {
	try {
		const u = new URL(String(rawUrl));
		return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
	} catch {
		return false;
	}
}

export function normalizeBaseUrl(rawUrl) {
	const clean = String(rawUrl ?? '').trim().replace(/\/+$/, '');
	if (!clean) return '';
	return clean.endsWith('/v1') ? clean : `${clean}/v1`;
}

export function resolvePreset(cfg) {
	const explicit = String(cfg?.preset ?? '').toLowerCase().trim();
	if (explicit === 'qwen3' || explicit === 'bge-m3' || explicit === 'raw') return explicit;
	const model = String(cfg?.model ?? '');
	if (/qwen3.*embed/i.test(model)) return 'qwen3';
	if (/bge-m3/i.test(model)) return 'bge-m3';
	return 'raw';
}

export function formatInputsForModel(inputs, { mode = 'document', preset = 'raw', queryPrefix = '' } = {}) {
	if (mode !== 'query') return inputs.map((x) => String(x ?? ''));
	if (preset === 'qwen3') {
		const prefix = queryPrefix || DEFAULT_QWEN3_INSTRUCT;
		return inputs.map((x) => `${prefix}${String(x ?? '')}`);
	}
	return inputs.map((x) => String(x ?? ''));
}

export function normalizeToBlob(vec) {
	let sumSq = 0;
	for (let i = 0; i < vec.length; i++) sumSq += vec[i] * vec[i];
	const norm = Math.sqrt(sumSq) || 1;
	const f32 = new Float32Array(vec.length);
	for (let i = 0; i < vec.length; i++) f32[i] = vec[i] / norm;
	return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function blobToF32(blob) {
	if (blob instanceof Uint8Array && blob.byteOffset % 4 === 0) {
		return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
	}
	const buf = Buffer.from(blob);
	return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

export function dot(a, b) {
	if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i] * b[i];
	return s;
}

export class EmbeddingClient {
	constructor(getConfig, { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
		this.getConfig = getConfig;
		this.fetchImpl = fetchImpl;
		this.now = now;
		this.queryCache = new Map();
		this.lastProbe = null;
		this.consecutiveFailures = 0;
		this.circuitOpenUntil = 0;
		this.circuitThreshold = 3;
		this.circuitCooldownMs = 5 * 60_000;
	}

	async embedDetailed(inputs, { mode = 'document', timeoutMs, useCache = false, bypassCircuit = false } = {}) {
		const cfg = this.getConfig?.() ?? {};
		const started = Date.now();
		if (cfg.enabled === false) return { ok: false, error: 'DISABLED', latencyMs: 0 };

		const baseURL = normalizeBaseUrl(cfg.baseURL);
		const model = String(cfg.model ?? '').trim();
		const apiKey = String(cfg.apiKey ?? '').trim();
		if (!baseURL || !model) {
			return { ok: false, error: 'NOT_CONFIGURED', latencyMs: 0 };
		}
		if (!apiKey && !isLoopbackUrl(baseURL)) {
			return { ok: false, error: 'REMOTE_KEY_REQUIRED', latencyMs: 0 };
		}

		const preset = resolvePreset(cfg);
		const prepared = formatInputsForModel(inputs, { mode, preset, queryPrefix: cfg.queryPrefix });
		const cacheKey = useCache && prepared.length === 1
			? `${baseURL}\0${model}\0${preset}\0${prepared[0]}`
			: null;

		if (cacheKey && this.queryCache.has(cacheKey)) {
			const hit = this.queryCache.get(cacheKey);
			this.queryCache.delete(cacheKey);
			this.queryCache.set(cacheKey, hit);
			return { ok: true, vectors: [hit], dim: hit.length, latencyMs: 0, cached: true };
		}

		const tsNow = this.now();
		if (!bypassCircuit && tsNow < this.circuitOpenUntil) {
			return { ok: false, error: 'CIRCUIT_OPEN', latencyMs: 0 };
		}

		const recordFailure = () => {
			this.consecutiveFailures += 1;
			if (this.consecutiveFailures >= this.circuitThreshold) {
				this.circuitOpenUntil = this.now() + this.circuitCooldownMs;
			}
		};

		const limit = Math.max(50, Number(timeoutMs ?? cfg.timeoutMs ?? 800));
		const controller = new AbortController();
		let timer = null;

		const headers = { 'content-type': 'application/json' };
		if (apiKey) headers.authorization = `Bearer ${apiKey}`;

		try {
			const timeoutPromise = new Promise((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					const err = new Error('Embedding request timed out');
					err.name = 'AbortError';
					reject(err);
				}, limit);
				timer.unref?.();
			});
			const res = await Promise.race([
				this.fetchImpl(`${baseURL}/embeddings`, {
					method: 'POST',
					headers,
					body: JSON.stringify({ model, input: prepared }),
					signal: controller.signal
				}),
				timeoutPromise
			]);
			const latencyMs = Date.now() - started;
			if (!res.ok) {
				recordFailure();
				return { ok: false, error: `HTTP_${res.status}`, latencyMs };
			}
			const data = await res.json();
			const rows = Array.isArray(data?.data) ? data.data : [];
			if (rows.length !== prepared.length || !Array.isArray(rows[0]?.embedding)) {
				recordFailure();
				return { ok: false, error: 'BAD_RESPONSE', latencyMs };
			}
			rows.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
			const vectors = rows.map((r) => r.embedding);
			const dim = vectors[0]?.length ?? 0;

			this.consecutiveFailures = 0;
			this.circuitOpenUntil = 0;

			if (cacheKey) {
				if (this.queryCache.size >= 128) {
					this.queryCache.delete(this.queryCache.keys().next().value);
				}
				this.queryCache.set(cacheKey, vectors[0]);
			}

			return { ok: true, vectors, dim, latencyMs };
		} catch (err) {
			recordFailure();
			const latencyMs = Date.now() - started;
			const isAbort = err?.name === 'AbortError' || /abort/i.test(String(err?.message ?? ''));
			const errCode = err?.cause?.code || err?.code || '';
			const error = isAbort ? 'TIMEOUT' : (errCode ? `NET_${errCode}` : 'NET_ERR');
			const detail = isAbort
				? `请求超时 (${limit}ms)`
				: (errCode === 'ECONNREFUSED'
					? `连接被拒绝 (${baseURL})：本地向量服务尚未启动`
					: String(err?.cause?.message || err?.message || error));
			return { ok: false, error, detail, latencyMs };
		} finally {
			clearTimeout(timer);
		}
	}

	async probe() {
		const cfg = this.getConfig?.() ?? {};
		const res = await this.embedDetailed(['连接探测：小鱼记忆向量服务'], {
			mode: 'document',
			timeoutMs: Math.max(2500, Number(cfg.timeoutMs ?? 800)),
			useCache: false,
			bypassCircuit: true
		});
		this.lastProbe = {
			...res,
			baseURL: normalizeBaseUrl(cfg.baseURL),
			model: cfg.model ?? '',
			preset: resolvePreset(cfg),
			at: Date.now()
		};
		return this.lastProbe;
	}
}

/**
 * 串行双优先级向量构建 Worker（高优实时新记忆 + 低优存量回填）。
 */
export class VectorWorker {
	constructor({ db, embedder, log = () => {}, now = () => Date.now() }) {
		this.db = db;
		this.embedder = embedder;
		this.log = log;
		this.now = now;
		this.realtimeQueue = [];
		this.backfillHistory = [];
		this.running = false;
		this.flushTimer = null;
		this.failStreak = 0;
		this.backoffUntil = 0;
	}

	_getBackfillRateBudget(cfg, nowTs) {
		this.backfillHistory = this.backfillHistory.filter((entry) => nowTs - entry.ts < 60_000);
		const rawRate = cfg?.rebuildRatePerMin;
		const parsedRate = rawRate === undefined || rawRate === null ? 32 : Number(rawRate);
		const ratePerMin = Number.isFinite(parsedRate) && parsedRate > 0 ? Math.max(1, Math.floor(parsedRate)) : 0;
		const used = this.backfillHistory.reduce((sum, entry) => sum + entry.count, 0);
		const remaining = ratePerMin > 0 ? Math.max(0, ratePerMin - used) : Infinity;
		return { ratePerMin, used, remaining };
	}

	stop() {
		if (this.flushTimer !== null) {
			clearTimeout(this.flushTimer);
			this.flushTimer = null;
		}
	}

	coverage() {
		const meta = readVecMeta(this.db);
		const gen = meta?.generation_id ?? 1;
		const activeAtoms = Number(this.db.prepare("SELECT COUNT(*) AS n FROM memory_atoms WHERE status = 'active'").get()?.n ?? 0);
		const vecIndexed = Number(this.db.prepare(`
			SELECT COUNT(*) AS n
			FROM vec v
			JOIN memory_atoms m ON m.id = v.memory_id
			WHERE m.status = 'active' AND v.generation_id = ?
		`).get(gen)?.n ?? 0);
		return {
			activeAtoms,
			vecIndexed,
			generationId: gen,
			pendingRealtime: this.realtimeQueue.length
		};
	}

	/** 校验世代锁：若端点/模型/维度变动则清表重建，防止混合不同空间向量。 */
	ensureGeneration({ baseUrl = '', model = '', preset = 'qwen3', dim = 0 } = {}) {
		const cur = readVecMeta(this.db);
		const normBase = normalizeBaseUrl(baseUrl);
		const sameSpace = cur &&
			cur.base_url === normBase &&
			cur.model === model &&
			cur.preset === preset &&
			(dim === 0 || cur.dim === 0 || cur.dim === dim);
		if (sameSpace) {
			if (dim > 0 && cur.dim === 0) {
				this.db.prepare('UPDATE vec_meta SET dim = ?, updated_at = ? WHERE id = 1').run(dim, this.now());
			}
			return cur.generation_id;
		}
		const nextGen = bumpVecGeneration(this.db, {
			baseUrl: normBase,
			model: String(model ?? ''),
			preset: String(preset ?? 'qwen3'),
			dim: Number(dim) || 0,
			now: this.now()
		});
		this.log('info', `[fish-core] 向量空间切换，generation_id -> ${nextGen}`);
		return nextGen;
	}

	enqueueRealtime(memoryId) {
		const id = String(memoryId ?? '').trim();
		if (id && !this.realtimeQueue.includes(id)) {
			this.realtimeQueue.push(id);
			if (this.flushTimer === null) {
				const waitMs = Math.max(1500, (this.backoffUntil || 0) - this.now());
				this.flushTimer = setTimeout(() => {
					this.flushTimer = null;
					void this.processBatch({ limit: 16, includeBackfill: false }).catch(() => {});
				}, waitMs);
				this.flushTimer.unref?.();
			}
		}
	}

	/** 执行一轮索引（支持单测同步调用），写入前严格复核 generation_id。 */
	async processBatch({ limit = 16, includeBackfill = true, respectRateLimit = true } = {}) {
		if (this.running) return { processed: 0, skipped: 'busy' };
		const nowTs = this.now();
		if (this.backoffUntil > nowTs) {
			return { processed: 0, skipped: 'backoff' };
		}
		this.running = true;
		try {
			const cfg = this.embedder.getConfig?.() ?? {};
			if (cfg.enabled === false) return { processed: 0, skipped: 'disabled' };

			const existingMeta = readVecMeta(this.db);
			const genBefore = existingMeta?.generation_id ?? 1;

			const batchIds = this.realtimeQueue.splice(0, limit);
			const realtimeSet = new Set(batchIds);
			let rows = [];
			if (batchIds.length > 0) {
				const placeholders = batchIds.map(() => '?').join(',');
				rows = this.db.prepare(`SELECT id, owner_id, scope, group_id, kind, importance, content, keywords FROM memory_atoms WHERE status = 'active' AND id IN (${placeholders})`)
					.all(...batchIds);
			}
			let backfillRowsCount = 0;
			let backfillThrottled = false;
			let backfillRatePerMin = 0;
			let backfillNeed = 0;
			if (includeBackfill && rows.length < limit) {
				const need = limit - rows.length;
				if (respectRateLimit) {
					const budget = this._getBackfillRateBudget(cfg, nowTs);
					backfillRatePerMin = budget.ratePerMin;
					backfillNeed = Number.isFinite(budget.remaining) ? Math.min(need, budget.remaining) : need;
					backfillThrottled = Number.isFinite(budget.remaining) && backfillNeed < need;
				} else {
					backfillNeed = need;
				}
				if (backfillNeed > 0) {
					const sqlLimit = backfillNeed + rows.length;
					const extra = existingMeta
						? this.db.prepare(`
							SELECT m.id, m.owner_id, m.scope, m.group_id, m.kind, m.importance, m.content, m.keywords
							FROM memory_atoms m
							LEFT JOIN vec v ON v.memory_id = m.id AND v.generation_id = ?
							WHERE m.status = 'active' AND v.memory_id IS NULL
							ORDER BY m.updated_at DESC
							LIMIT ?
						`).all(genBefore, sqlLimit)
						: this.db.prepare(`
							SELECT m.id, m.owner_id, m.scope, m.group_id, m.kind, m.importance, m.content, m.keywords
							FROM memory_atoms m
							WHERE m.status = 'active'
							ORDER BY m.updated_at DESC
							LIMIT ?
						`).all(sqlLimit);
					const seen = new Set(rows.map((r) => r.id));
					for (const r of extra) {
						if (!seen.has(r.id)) {
							seen.add(r.id);
							rows.push(r);
							backfillRowsCount += 1;
							if (backfillRowsCount >= backfillNeed) break;
						}
					}
				}
			}

			if (rows.length === 0) {
				if (backfillThrottled && backfillNeed === 0) {
					return { processed: 0, skipped: 'rate_limited', generationId: genBefore, rateLimitPerMin: backfillRatePerMin };
				}
				return { processed: 0, generationId: genBefore };
			}

			const inputs = rows.map((r) => r.keywords ? `${r.content}\n关键词: ${r.keywords}` : r.content);
			const res = await this.embedder.embedDetailed(inputs, {
				mode: 'document',
				timeoutMs: cfg.writeTimeoutMs ?? 10_000,
				useCache: false
			});
			if (!res.ok) {
				// 失败按指数退避延后重试，绝不在离线时 1.5s 无限自旋也不提前污染 vec_meta
				this.failStreak += 1;
				const backoffMs = Math.min(300_000, 15_000 * (2 ** Math.min(4, this.failStreak - 1)));
				this.backoffUntil = this.now() + backoffMs;
				for (const id of batchIds) {
					if (!this.realtimeQueue.includes(id)) this.realtimeQueue.push(id);
				}
				return { processed: 0, error: res.error, backoffMs };
			}
			this.failStreak = 0;
			this.backoffUntil = 0;
			if (backfillRowsCount > 0) {
				this.backfillHistory.push({ ts: this.now(), count: backfillRowsCount });
			}

			const genChecked = this.ensureGeneration({
				baseUrl: cfg.baseURL,
				model: cfg.model,
				preset: resolvePreset(cfg),
				dim: res.dim
			});
			const genAfter = genChecked;
			if (existingMeta && genAfter !== genBefore) {
				return { processed: 0, generationChanged: true, generationId: genAfter };
			}

			const upsert = this.db.prepare(`
				INSERT INTO vec (memory_id, generation_id, dim, blob, updated_at)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(memory_id) DO UPDATE SET
					generation_id = excluded.generation_id,
					dim = excluded.dim,
					blob = excluded.blob,
					updated_at = excluded.updated_at
			`);
			const ts = this.now();
			let semanticEdgesLinked = 0;
			let semanticDeduped = 0;
			for (let i = 0; i < rows.length; i++) {
				const blob = normalizeToBlob(res.vectors[i]);
				upsert.run(rows[i].id, genAfter, res.dim, blob, ts);
				const gRes = linkSemanticAndCheckDuplicate(this.db, {
					memoryId: rows[i].id,
					vecF32: blobToF32(blob),
					generationId: genAfter,
					allowDedupe: realtimeSet.has(rows[i].id),
					now: ts
				});
				semanticEdgesLinked += gRes.linked;
				if (gRes.deduplicatedInto) semanticDeduped += 1;

				// 若该记忆存在 >=2 条自然句拆分，批量算一次句级向量并 SQ8 INT8 压缩落盘
				try {
					const sentRows = this.db.prepare('SELECT id, text, generation_id FROM memory_sentences WHERE memory_id = ? ORDER BY idx ASC').all(rows[i].id);
					if (sentRows.length >= 2 && sentRows.some((s) => Number(s.generation_id) !== genAfter)) {
						const sRes = await this.embedder.embedDetailed(sentRows.map((s) => s.text), {
							mode: 'document',
							timeoutMs: cfg.writeTimeoutMs ?? 10_000,
							useCache: false
						});
						if (sRes.ok && Array.isArray(sRes.vectors) && sRes.vectors.length === sentRows.length) {
							const updSent = this.db.prepare('UPDATE memory_sentences SET vec_sq8 = ?, vec_scale = ?, generation_id = ?, updated_at = ? WHERE id = ?');
							for (let j = 0; j < sentRows.length; j++) {
								const v = Float32Array.from(sRes.vectors[j]);
								let sq = 0;
								for (let k = 0; k < v.length; k++) sq += v[k] * v[k];
								const nrm = Math.sqrt(sq) || 1;
								for (let k = 0; k < v.length; k++) v[k] /= nrm;
								const q = quantizeSQ8(v);
								updSent.run(q.blob, q.scale, genAfter, ts, sentRows[j].id);
							}
						}
					}
				} catch { /* 句向量回填异常不阻塞主流程 */ }
			}
			return {
				processed: rows.length,
				backfillCount: backfillRowsCount,
				...(backfillThrottled ? { rateLimited: true } : {}),
				generationId: genAfter,
				dim: res.dim,
				latencyMs: res.latencyMs,
				semanticEdgesLinked,
				semanticDeduped
			};
		} finally {
			this.running = false;
		}
	}

	/** 仅在 SQL 隐私预过滤后的合法记忆集内进行向量点积排名。 */
	searchVectorsScoped({ ownerId, scope = 'private', groupId = '', queryVec, topK = 30 }) {
		const meta = readVecMeta(this.db);
		if (!meta || !queryVec) return [];
		const qF32 = Float32Array.from(queryVec);
		// 对 query 向量 L2 归一化保证点积即余弦相似度
		let sq = 0;
		for (let i = 0; i < qF32.length; i++) sq += qF32[i] * qF32[i];
		const norm = Math.sqrt(sq) || 1;
		for (let i = 0; i < qF32.length; i++) qF32[i] /= norm;

		const where = buildPrivacyWhereClause({ ownerId, scope, groupId, alias: 'm' });
		const rows = this.db.prepare(`
			SELECT v.memory_id, v.blob
			FROM vec v
			JOIN memory_atoms m ON m.id = v.memory_id
			WHERE ${where.sql} AND v.generation_id = ?
		`).all(...where.params, meta.generation_id);

		const scored = [];
		for (const row of rows) {
			const vF32 = blobToF32(row.blob);
			const sim = dot(qF32, vF32);
			if (sim > 0) scored.push({ id: row.memory_id, score: sim });
		}
		scored.sort((a, b) => b.score - a.score);
		return scored.slice(0, topK);
	}
}
