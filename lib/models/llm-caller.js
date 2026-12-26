/**
 * llm-caller.js —— 对接 DSH 宿主 ctx.llm.stream 的轻量后台模型调用器 + 容错 JSON 提取。
 *
 * 借鉴 dsh-fish-soul/lib/llm.js 在 DSH Next 0.2.x 上验证过的契约：
 * - 从 listProviders / agentDefaultModel / models 解析可用模型，避免硬编码不存在的 provider；
 * - 推理模型正文为空时自动持久化 llm.roomy 并在 ROOMY_TOKENS(8000) 下重放一次；
 * - 每次流式调用都会把真实（或估算）Token 用量记入 usage_daily。
 */
import { getKv, setKv } from '../memory/db.js';
import { ROOMY_TOKENS } from './router.js';

/** 判别取消/关窗中止（Abort），严格排除超时（TimeoutError），避免把取消记为故障告警或触发重试。 */
export function isAbortError(err) {
	if (!err) return false;
	const name = String(err.name ?? '');
	const code = String(err.code ?? err.failure?.code ?? '');
	if (name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'TIMEOUT') return false;
	if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'ABORTED') return true;
	return /\bABORTED\b|ABORT_ERR/i.test(String(err.message ?? ''));
}

export function estimateTokens(text) {
	const s = String(text ?? '');
	let cjk = 0;
	for (const ch of s) {
		if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk += 1;
	}
	return Math.ceil(cjk + (s.length - cjk) / 4);
}

function repairJson(src) {
	let out = '';
	let inStr = false;
	for (let i = 0; i < src.length; i += 1) {
		const c = src[i];
		if (!inStr) {
			out += c;
			if (c === '"') inStr = true;
			continue;
		}
		if (c === '\\') {
			out += c + (src[i + 1] ?? '');
			i += 1;
			continue;
		}
		if (c === '"') {
			const rest = src.slice(i + 1).match(/^\s*(.)/);
			if (!rest || /[,}\]:]/.test(rest[1])) {
				out += c;
				inStr = false;
			} else {
				out += '\\"';
			}
			continue;
		}
		if (c === '\n') out += '\\n';
		else if (c === '\r') out += '';
		else if (c === '\t') out += '\\t';
		else out += c;
	}
	return out;
}

function scanJsonCandidates(rawText) {
	const cands = [];
	const fence = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence) cands.push(fence[1]);

	// 括号平衡扫描所有合法对象区间，避免尾部混入杂散 } 导致 lastIndexOf 截错
	for (let i = 0; i < rawText.length; i++) {
		if (rawText[i] !== '{') continue;
		let depth = 0;
		let inStr = false;
		let escaped = false;
		let matchedEnd = -1;
		for (let j = i; j < rawText.length; j++) {
			const ch = rawText[j];
			if (inStr) {
				if (escaped) escaped = false;
				else if (ch === '\\') escaped = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') {
				inStr = true;
			} else if (ch === '{') {
				depth += 1;
			} else if (ch === '}') {
				depth -= 1;
				if (depth === 0) {
					matchedEnd = j;
					break;
				}
			}
		}
		if (matchedEnd > i) {
			cands.push(rawText.slice(i, matchedEnd + 1));
		}
	}

	const end = rawText.lastIndexOf('}');
	if (end >= 0) {
		for (let i = rawText.indexOf('{'); i >= 0 && i < end; i = rawText.indexOf('{', i + 1)) {
			const tailSlice = rawText.slice(i, end + 1);
			if (!cands.includes(tailSlice)) cands.push(tailSlice);
		}
	}
	for (const c of cands) {
		for (const candidate of [c, repairJson(c)]) {
			try {
				const parsed = JSON.parse(candidate);
				if (parsed && typeof parsed === 'object') return parsed;
			} catch { /* try next candidate */ }
		}
	}
	return null;
}

export function parseLlmJson(text) {
	const cleanClosed = String(text ?? '')
		.replace(/<think>[\s\S]*?<\/think>/gi, '')
		.replace(/^[\s\S]*<\/think>/i, '');
	const strippedTailThink = cleanClosed.replace(/<think>[\s\S]*$/i, '');
	const primary = scanJsonCandidates(strippedTailThink);
	if (primary) return primary;
	if (strippedTailThink !== cleanClosed) {
		return scanJsonCandidates(cleanClosed.replace(/<\/?think>/gi, ''));
	}
	return null;
}

function loadRoomySet(db) {
	if (!db) return new Set();
	try {
		const arr = getKv(db, 'llm.roomy', []);
		return new Set(Array.isArray(arr) ? arr : []);
	} catch {
		return new Set();
	}
}

function saveRoomySet(db, set) {
	if (!db) return;
	try {
		setKv(db, 'llm.roomy', [...set]);
	} catch { /* ignore */ }
}

export function createHostLlmCaller({ ctx, router, usage, db, log = () => {}, now = () => Date.now() }) {
	const getLlmService = () => {
		const svc = ctx?.get?.('llm') ?? ctx?.llm;
		return svc && typeof svc.stream === 'function' ? svc : null;
	};

	const getHostDefault = () => {
		try {
			const sel = ctx?.get?.('agentDefaultModel')?.currentSelection?.();
			if (sel && typeof sel.provider === 'string' && sel.provider && typeof sel.model === 'string' && sel.model) {
				return { provider: String(sel.provider), model: String(sel.model) };
			}
		} catch { /* ignore */ }
		return null;
	};

	const resolveTarget = async (llm, route) => {
		let providers = [];
		try {
			providers = (llm.listProviders?.() ?? []).map((p) => String(p.id ?? p.name ?? '')).filter(Boolean);
		} catch {
			providers = [];
		}
		const known = (p) => providers.length === 0 || providers.includes(p);

		if (route?.provider && route?.model && known(route.provider)) {
			return { provider: route.provider, model: route.model };
		}
		const hostDef = getHostDefault();
		if (hostDef && known(hostDef.provider)) {
			return hostDef;
		}
		for (const pid of providers) {
			try {
				const models = await llm.listModels?.(pid);
				const first = Array.isArray(models) && models[0] ? String(models[0].id ?? models[0]) : '';
				if (first) return { provider: pid, model: first };
			} catch { /* ignore */ }
		}
		return route?.model ? { provider: route.provider || undefined, model: route.model } : { provider: undefined, model: undefined };
	};

	const invokeOnce = async ({ llm, target, prompt, taskType, maxTokens, temperature, reasoningEffort = 'off', timeoutMs, imageParts, signal, _tried, _effortStepped = false }) => {
		const key = `${target?.provider ?? ''}/${target?.model ?? 'host-default'}`;
		const roomy = loadRoomySet(db);
		const budget = !imageParts && roomy.has(key) ? Math.max(maxTokens, ROOMY_TOKENS) : maxTokens;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), Math.max(3000, Number(timeoutMs) || 45_000));
		timer.unref?.();

		let out = '';
		let blockText = '';
		let think = '';
		let streamUsage = null;
		let finishKind = '';
		let errorMsg = '';
		let aborted = false;
		const isExternalAbort = () => Boolean(signal?.aborted);

		try {
			const req = {
				messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt ?? '') }, ...(imageParts || [])] }],
				maxTokens: budget,
				temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2,
				reasoningEffort: reasoningEffort || 'off',
				signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
			};
			if (target?.provider && target?.model) {
				req.provider = target.provider;
				req.model = target.model;
			}
			for await (const chunk of llm.stream(req)) {
				if (isExternalAbort()) {
					aborted = true;
					errorMsg = 'aborted';
					break;
				}
				if (req.signal.aborted) {
					errorMsg = 'timeout';
					break;
				}
				const type = String(chunk?.type ?? '');
				if (type === 'text-delta') {
					out += String(chunk.text ?? chunk.delta ?? '');
				} else if (/reason|think/i.test(type)) {
					think += String(chunk.text ?? chunk.delta ?? chunk.reasoning ?? '');
				} else if (type === 'block-end') {
					const b = chunk.block ?? {};
					if (b.type === 'text') blockText += String(b.text ?? '');
					else if ((b.type === 'reasoning' || b.type === 'thinking') && !think) {
						think = String(b.text ?? b.reasoning ?? '');
					}
				} else if (type === 'usage' && chunk.usage) {
					streamUsage = chunk.usage;
				} else if (type === 'finish' || type === 'done') {
					const r = chunk.reason ?? chunk.finishReason;
					finishKind = typeof r === 'string' ? r : String(r?.kind ?? r?.unified ?? r?.type ?? '');
					if (finishKind === 'error' || finishKind === 'aborted') {
						const fl = r?.failure ?? {};
						if (fl.code === 'ABORTED' || isExternalAbort()) {
							aborted = true;
							errorMsg = 'aborted';
							break;
						}
						if (fl.code !== 'EMPTY_RESPONSE') {
							throw new Error(String(fl.message || fl.code || finishKind));
						}
					}
				} else if (type === 'error' || type === 'failure') {
					throw new Error(String(chunk.error?.message ?? chunk.message ?? 'stream_error'));
				}
			}
		} catch (err) {
			if (isExternalAbort() || (!controller.signal.aborted && isAbortError(err))) {
				aborted = true;
				errorMsg = 'aborted';
			} else {
				errorMsg = controller.signal.aborted ? 'timeout' : String(err?.message ?? err).slice(0, 200);
			}
		} finally {
			clearTimeout(timer);
		}

		const text = out.trim() || blockText.trim();
		const usedModel = target?.model || 'deepseek-flash';
		const isHostStreamUsage = Boolean(streamUsage && typeof streamUsage === 'object');
		const recordedUsage = isHostStreamUsage ? streamUsage : {
			inputTokens: estimateTokens(prompt),
			outputTokens: estimateTokens(text || think)
		};
		if (usage && typeof usage.record === 'function') {
			try {
				usage.record({
					model: usedModel,
					taskType,
					usage: recordedUsage,
					inputExcludesCache: isHostStreamUsage ? true : false
				});
			} catch { /* ignore */ }
		}

		if (aborted) {
			return { ok: false, aborted: true, text: '', model: usedModel, usage: recordedUsage, usageRecorded: true, error: 'aborted' };
		}

		// 网页画面限已确认的 provider/model 一次请求；禁止换供应商或用无图重试冒充观看。
		if (imageParts) {
			const ok = Boolean(text && !errorMsg && !controller.signal.aborted && !signal?.aborted && !['error', 'aborted', 'length', 'max_tokens'].includes(finishKind));
			return { ok, text: ok ? text : '', model: usedModel, usage: recordedUsage, usageRecorded: true, error: ok ? '' : 'vision_unavailable' };
		}
		if (!text && !errorMsg && !controller.signal.aborted && budget < ROOMY_TOKENS) {
			roomy.add(key);
			saveRoomySet(db, roomy);
			return invokeOnce({ llm, target, prompt, taskType, maxTokens: ROOMY_TOKENS, temperature, reasoningEffort, timeoutMs, _tried, _effortStepped });
		}

		if (!text && !errorMsg && !controller.signal.aborted && !_effortStepped && reasoningEffort && reasoningEffort !== 'off' && reasoningEffort !== 'low') {
			log('warn', `[fish-core] ${taskType} 模型 ${key} 思考正文为空 (effort=${reasoningEffort})，降档至 low 重试`);
			return invokeOnce({
				llm,
				target,
				prompt,
				taskType,
				maxTokens: Math.max(budget, ROOMY_TOKENS),
				temperature,
				reasoningEffort: 'low',
				timeoutMs,
				_tried,
				_effortStepped: true
			});
		}

		if (text) {
			return { ok: true, text, model: usedModel, usage: recordedUsage, usageRecorded: true, error: '' };
		}

		if (errorMsg && /UNSUPPORTED_REASONING_EFFORT|does not support reasoning effort/i.test(errorMsg) && !_effortStepped) {
			const nextEffort = reasoningEffort === 'medium' ? 'low' : (reasoningEffort === 'max' ? 'high' : 'off');
			if (nextEffort !== reasoningEffort) {
				log('warn', `[fish-core] ${taskType} 模型 ${key} 拒收 reasoningEffort=${reasoningEffort}，回退 ${nextEffort}`);
				return invokeOnce({
					llm,
					target,
					prompt,
					taskType,
					maxTokens: budget,
					temperature,
					reasoningEffort: nextEffort,
					timeoutMs,
					_tried,
					_effortStepped: true
				});
			}
		}

		if (!errorMsg) {
			errorMsg = think ? `empty_body(think=${think.length})` : `empty_response(${finishKind || 'none'})`;
		}
		if (!controller.signal.aborted) {
			const tried = _tried ?? new Set([key]);
			const hostDef = getHostDefault();
			const hostKey = hostDef ? `${hostDef.provider}/${hostDef.model}` : '';
			if (hostDef && hostKey && !tried.has(hostKey)) {
				tried.add(hostKey);
				log('warn', `[fish-core] ${taskType} 模型 ${key} 返回异常 (${errorMsg})，回退宿主默认模型 ${hostKey}`);
				return invokeOnce({ llm, target: hostDef, prompt, taskType, maxTokens, temperature, reasoningEffort, timeoutMs, _tried: tried, _effortStepped });
			}
		}

		return { ok: false, aborted: false, text: '', model: usedModel, usage: recordedUsage, usageRecorded: true, error: errorMsg };
	};

	return async function completeFn({
		route = null,
		systemPrompt = '',
		prompt = '',
		taskType = 'digest',
		maxTokens = 1800,
		temperature,
		reasoningEffort,
		imageParts = null, signal,
		timeoutMs = 45_000
	} = {}) {
		const llm = getLlmService();
		if (!llm) return { ok: false, text: '', error: 'llm_unavailable', usageRecorded: true };
		const effectiveRoute = route ?? router?.selectRoute?.({ taskType }) ?? { model: 'deepseek-flash', temperature: 0.2 };
		if (imageParts !== null && (!Array.isArray(imageParts) || !imageParts.length || imageParts.length > 3 ||
			imageParts.some(p => p?.type !== 'image' || !p.attachment?.attachmentId) || !route?.provider || !route.model || signal?.aborted)) {
			return { ok: false, text: '', error: 'invalid_video_frames' };
		}
		const target = imageParts ? route : await resolveTarget(llm, effectiveRoute);
		const staticPrefix = String(systemPrompt ?? '').trim();
		const bodyPrompt = String(prompt ?? '');
		const mergedPrompt = staticPrefix
			? (bodyPrompt ? `${staticPrefix}\n\n---\n\n${bodyPrompt}` : staticPrefix)
			: bodyPrompt;
		const effectiveEffort = reasoningEffort ?? effectiveRoute.reasoningEffort ?? 'off';
		return invokeOnce({
			llm,
			target,
			prompt: mergedPrompt, imageParts, signal,
			taskType,
			maxTokens,
			temperature: temperature ?? effectiveRoute.temperature ?? 0.2,
			reasoningEffort: effectiveEffort,
			timeoutMs,
			_tried: new Set([`${target?.provider ?? ''}/${target?.model ?? 'host-default'}`])
		});
	};
}
