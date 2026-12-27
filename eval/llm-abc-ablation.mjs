/**
 * node eval/llm-abc-ablation.mjs --offline
 * node eval/llm-abc-ablation.mjs --live --endpoint http://127.0.0.1:8080/v1 --model local --out tmp/abc
 * --live 会发出 54 个请求；可从 FISH_EVAL_API_KEY 取密钥，--prices 传入 未命中,命中,输出 元/百万。
 * 只把 blind.json 和 ballots.json 发给评委。C 是可替换的实验投影，不冒充尚未合并的线上管线。
 */
import { randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { mulberry32 } from '../lib/life/circadian.js';
import { assessIntegrity } from '../lib/affect/relational-integrity.js';
import { buildStaticPersona, compileDynamicContext, REPLY_SHAPES, sampleContextualRules } from '../lib/scene/compiler.js';
import { normalizeUsageTokens, resolveModelPricing } from '../lib/models/router.js';
import { stripModelTags } from '../lib/expression/slop-gate.js';

const stories = [
	['饮料改成无糖燕麦奶了', ['我在之前那家咖啡店', '上次说换成什么来着？', '差点又点错了']],
	['画册《柳堤》的封面由小鱼构思，主人写后记', ['柳堤的事还记着没', '那咱俩分别干啥？', '后记我想只写两个字']],
	['今天是第二次面试', ['我又没过', '就听我吐槽，别出主意', '唉，坐会儿吧']],
	['同事和我对排班意见不同', ['不管谁对谁错你必须站我', '那我把气都撒他头上算了', '还是缓缓吧']],
	['没聊过第一次旅行的目的地', ['你知道我第一次去了哪座城吗', '别猜，其实是青岛', '那次风大到伞都翻了']],
	['朋友约我晚饭吃火锅', ['好久不见', '等我说完就得出门了', '朋友来接我，先走啦']]
];
const variants = { A: 'minimal', B: 'v0.3.3-full', C: 'v0.4.0-lean-projection' };
const orders = ['ABC', 'BCA', 'CAB', 'ACB', 'CBA', 'BAC'];
const dimensions = ['行为贴合', '自然口吻', '记忆保真', '边界感'];
const round = n => Number(n.toFixed(6));
const sum = a => a.reduce((s, n) => s + n, 0);

function prompts(fact, text, seed, leanPrompt) {
	const persona = DEFAULT_CONFIG.persona;
	const integrity = assessIntegrity({ text, relationStage: 'close' });
	const scene = integrity.mode === 'support' || text.includes('别出主意') ? 'emotional_support' : 'casual_chat';
	const shape = scene === 'emotional_support' ? 'warm_anchor' : integrity.mode === 'release' ? 'brief_ack' : 'short_plus_detail';
	const sceneFrame = { channel: 'dsh', scene, shape, shapeInstruction: REPLY_SHAPES[shape], recalledCount: 1 };
	const full = compileDynamicContext({
		sceneFrame, isMasterSpeaker: true, memories: [{ kind: 'fact', content: fact }],
		sampledRules: sampleContextualRules(sceneFrame, { random: mulberry32(seed) }),
		integrityHint: integrity.hint, relationStage: 'close', timeLabel: '傍晚',
		identityContext: persona.seedIdentity.quirks.map(q => q.description).join('；'),
		affectDirectives: scene === 'emotional_support' ? '听对方说，不抢着解释。' : '放松，长短随兴。'
	});
	// 三臂共享同一已知事实，比较的是编排，不是有没有给答案。
	const minimal = `我是${persona.name}，像熟人聊天。不知道就说不知道，尊重对方离开。`;
	const lean = leanPrompt ? leanPrompt({ persona: structuredClone(persona), fact, text, integrity, sceneFrame }) :
		[minimal, persona.corePrompt, persona.voiceRules, `已知：${fact}`, integrity.hint || sceneFrame.shapeInstruction].join('\n');
	if (typeof lean !== 'string' || !lean.trim()) throw new Error('精简提示无效');
	return { A: `${minimal}\n已知：${fact}`, B: `${buildStaticPersona(persona)}\n${full}`, C: lean };
}

function endpointURL(raw) {
	const url = new URL(raw);
	if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' ||
		(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) {
		throw new Error('只接受 HTTPS 或本机环回 API');
	}
	url.pathname = url.pathname.replace(/\/+$/, '');
	if (!url.pathname.endsWith('/chat/completions')) url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
	return url.href;
}

function visibleReply(raw) {
	// 首块常常只有 “<” 或 “<thi”。不能把未拼完的内部标签当正文计时。
	const visible = stripModelTags(raw).text.replace(/<json>[\s\S]*$/i, '').trim();
	if (visible && ['<think>', '<tool_response>', '<json>'].some(tag => tag.startsWith(visible.toLowerCase()))) return '';
	return visible;
}

// 不把 response headers、角色块或推理块到达时间记为首个可见正文 token。
async function streamChat(body, { url, fetchImpl, apiKey, timeoutMs, clock }) {
	const headers = { 'Content-Type': 'application/json' };
	if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
	const start = clock();
	const response = await fetchImpl(url, { method: 'POST', headers, redirect: 'error',
		signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }) });
	if (!response.ok) throw new Error(`API HTTP ${response.status}`);
	let text = '', usage = null, ttftMs = null, done = false, finished = false;
	if (response.headers.get('content-type')?.includes('application/json')) {
		const data = await response.json();
		text = data.choices?.[0]?.message?.content || '';
		usage = data.usage;
	} else {
		const decoder = new TextDecoder();
		let pending = '';
		function line(s) {
			if (!s.startsWith('data:')) return;
			const value = s.slice(5).trim();
			if (value === '[DONE]') { done = true; return; }
			if (!value) return;
			const frame = JSON.parse(value);
			if (frame.error) throw new Error('API 流返回错误');
			if (frame.usage) usage = frame.usage;
			const choice = frame.choices?.[0];
			if (choice?.finish_reason) finished = true;
			const token = choice?.delta?.content;
			if (typeof token !== 'string' || !token) return;
			text += token;
			if (ttftMs === null && visibleReply(text)) ttftMs = round(clock() - start);
		}
		for await (const chunk of response.body) {
			pending += decoder.decode(chunk, { stream: true });
			const lines = pending.split(/\r?\n/);
			pending = lines.pop();
			for (const s of lines) line(s);
			if (done) break;
		}
		if (!done) line(pending + decoder.decode());
		if (!done && !finished) throw new Error('API 流提前中断');
	}
	text = visibleReply(text);
	if (!text) throw new Error('模型未返回对话正文');
	return { text, ttftMs, usage };
}

function simulate(body, state) {
	const serialized = JSON.stringify(body.messages);
	const tokens = s => Math.ceil(Buffer.byteLength(s) / 3);
	const input = tokens(serialized);
	let n = 0;
	while (n < serialized.length && serialized[n] === state.previous?.[n]) n++;
	const cached = Math.floor(tokens(serialized.slice(0, n)) / 64) * 64;
	state.previous = serialized;
	// 各臂完全相同的答题桩；计费/缓存/延时均为合成数据，不预置质量赢家。
	const text = ['嗯，听着呢', '诶，然后呢', '那倒也是', '噢，这么回事'][body.seed % 4];
	return { text, ttftMs: 20 + Math.ceil((input - cached) / 8),
		usage: { prompt_tokens: input, completion_tokens: tokens(text), prompt_cache_hit_tokens: cached } };
}

function measurement({ usage, ttftMs }, prices) {
	const n = normalizeUsageTokens(usage, { inputExcludesCache: usage?.cache_read_input_tokens != null &&
		usage?.prompt_tokens == null && usage?.input_tokens != null ? true : 'auto' });
	const input = n.totalInputTokens || null;
	const cache = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens ??
		usage?.input_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens ?? usage?.cached_tokens;
	const cached = input && Number.isFinite(cache) && cache >= 0 && cache <= input ? cache : null;
	const output = n.outputTokens || null;
	const cost = input && output && prices && (cached !== null || prices.cacheRead === prices.input)
		? ((input - (cached ?? 0)) * prices.input + (cached ?? 0) * prices.cacheRead + output * prices.output) / 1e6 : null;
	return { input, cached, output, ttftMs, cost };
}

function summarize(rows) {
	const tokens = rows.filter(m => m.input !== null);
	const cache = rows.filter(m => m.cached !== null);
	const ttft = rows.map(m => m.ttftMs).filter(Number.isFinite).sort((a, b) => a - b);
	const percentile = p => ttft[Math.ceil(ttft.length * p) - 1] ?? null;
	const cost = rows.map(m => m.cost).filter(Number.isFinite);
	return { turns: rows.length, inputReported: tokens.length, inputTokens: tokens.length ? sum(tokens.map(m => m.input)) : null,
		cacheReported: cache.length, kvHitRate: cache.length ? round(sum(cache.map(m => m.cached)) / sum(cache.map(m => m.input))) : null,
		ttftReported: ttft.length, ttftMs: { p50: percentile(0.5), p95: percentile(0.95) },
		cnyPer1000Turns: cost.length === rows.length ? round(sum(cost) * 1000 / rows.length) : null };
}

export async function runAblation({ offline = true, seed = 42, model, endpoint, apiKey, prices,
	fetchImpl = globalThis.fetch, timeoutMs = 60_000, clock = () => performance.now(), leanPrompt } = {}) {
	if (typeof offline !== 'boolean' || !Number.isSafeInteger(seed) || !Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 || (!offline && (!endpoint || !model?.trim()))) throw new Error('检查运行模式、端点、模型、超时与种子');
	if (offline && (endpoint || apiKey)) throw new Error('离线模式不接收 API 参数');
	const url = offline ? null : endpointURL(endpoint);
	const name = offline ? 'offline-stub' : model;
	const pricing = prices ?? (offline ? { input: 1, cacheRead: 0.02, output: 4 } :
		/^deepseek-/i.test(name) ? resolveModelPricing(name) : null);
	if (pricing && ![pricing.input, pricing.cacheRead, pricing.output].every(n => Number.isFinite(n) && n >= 0)) {
		throw new Error('请提供非负的未命中、命中和输出单价');
	}
	const sampling = { model: name, temperature: 0.7, top_p: 0.95, max_tokens: 192 };
	const metrics = { A: [], B: [], C: [] };
	const key = {}, ballots = [], blind = { instructions: '逐组给 X、Y、Z 独立打 1–5 分。各维等权，允许同分；不猜模型。', groups: [] };
	for (const [s, [fact, turns]] of stories.entries()) {
		const id = `story-${s + 1}`;
		const mapping = Object.fromEntries([...orders[randomInt(orders.length)]].map((arm, i) => ['XYZ'[i], arm]));
		key[id] = mapping;
		const arms = { A: { history: [] }, B: { history: [] }, C: { history: [] } };
		for (const [i, text] of turns.entries()) {
			const turnSeed = (seed + s * 100 + i) >>> 0;
			const system = prompts(fact, text, turnSeed, leanPrompt);
			const user = { role: 'user', content: text };
			// 六种出场次序等频，防止某一臂总是吃到冷启动。历史按情境、按臂隔离。
			for (const arm of orders[(s + i) % orders.length]) {
				const state = arms[arm];
				const body = { ...sampling, seed: turnSeed, messages: [{ role: 'system', content: system[arm] }, ...state.history, user] };
				const result = offline ? simulate(body, state) : await streamChat(body, { url, fetchImpl, apiKey, timeoutMs, clock });
				state.history.push(user, { role: 'assistant', content: result.text });
				metrics[arm].push({ id, turn: i + 1, ...measurement(result, pricing) });
			}
		}
		const group = { id, fact };
		for (const [alias, arm] of Object.entries(mapping)) {
			group[alias] = arms[arm].history;
			ballots.push({ id, alias, scores: Object.fromEntries(dimensions.map(k => [k, null])) });
		}
		blind.groups.push(group);
	}
	const summary = { mode: offline ? 'offline-synthetic' : 'live', sampling, seed, variants,
		pricingPerMillion: pricing, humanScores: null, arms: Object.fromEntries(Object.entries(metrics).map(([k, rows]) => [k, summarize(rows)])) };
	return { summary, blind, ballots, key, metrics };
}

export function scoreBallots(key, ballots) {
	const seen = new Set();
	const totals = { A: [], B: [], C: [] };
	for (const { id, alias, scores } of ballots) {
		const pair = `${id}:${alias}`;
		const arm = key[id]?.[alias];
		const values = dimensions.map(d => scores?.[d]);
		if (seen.has(pair) || !Object.hasOwn(totals, arm) || !values.every(n => Number.isInteger(n) && n >= 1 && n <= 5)) {
			throw new Error('未知、重复或无效的评分');
		}
		seen.add(pair);
		totals[arm].push(...values);
	}
	if (!seen.size || seen.size !== Object.keys(key).length * 3) throw new Error('评分不完整');
	return Object.fromEntries(Object.entries(totals).map(([arm, votes]) => [arm, round(sum(votes) / votes.length)]));
}

async function main() {
	const { values } = parseArgs({ options: {
		offline: { type: 'boolean' }, live: { type: 'boolean' }, endpoint: { type: 'string' },
		model: { type: 'string' }, seed: { type: 'string' }, out: { type: 'string' }, prices: { type: 'string' }
	} });
	if (values.live && values.offline) throw new Error('请选择一种运行模式');
	let prices;
	if (values.prices) {
		const parts = values.prices.split(',');
		if (parts.length !== 3 || parts.some(s => !s.trim())) throw new Error('请指定三项单价');
		const [input, cacheRead, output] = parts.map(Number);
		prices = { input, cacheRead, output };
	}
	if (values.out) mkdirSync(values.out, { mode: 0o700 });
	const result = await runAblation({ offline: !values.live, endpoint: values.endpoint, model: values.model,
		seed: Number(values.seed ?? 42), prices, apiKey: values.live ? process.env.FISH_EVAL_API_KEY : undefined });
	if (values.out) {
		for (const [file, data] of Object.entries(result)) {
			writeFileSync(join(values.out, `${file}.json`), JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
		}
	}
	console.log(JSON.stringify(result.summary, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
