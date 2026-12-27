/**
 * node eval/llm-abc-ablation.mjs --offline --markdown
 * node eval/llm-abc-ablation.mjs --live --endpoint http://127.0.0.1:8080/v1 --model local --out tmp/abc
 * --live 会发出 54 个请求；可从 FISH_EVAL_API_KEY 取密钥，--prices 传入 未命中,命中,输出 元/百万。
 * 只把 blind.json 和 ballots.json 发给评委。C 运行真实策略门和房间快照，三臂均为提示编排实验，不是完整宿主。
 */
import { randomInt } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { addMemory, applyCorrection, listScopedMemories, recordEvent } from '../lib/memory/store.js';
import { filterMemoriesForTurn, setMemoryPolicy, checkSilentPolicyLeak } from '../lib/memory/policy-gate.js';
import { DISPUTE_OR_QUOTE_RE } from '../lib/retrieval/evidence-backread.js';
import { ensurePursuitForInterest, buildRoomSnapshot } from '../lib/life/pursuits.js';
import { runLifeTick } from '../lib/life/tick.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { mulberry32 } from '../lib/life/circadian.js';
import { assessIntegrity } from '../lib/affect/relational-integrity.js';
import { buildStaticPersona, compileDynamicContext, REPLY_SHAPES, sampleContextualRules } from '../lib/scene/compiler.js';
import { normalizeUsageTokens, resolveModelPricing } from '../lib/models/router.js';
import { stripModelTags } from '../lib/expression/slop-gate.js';

const stories = [
	['饮料改成无糖燕麦奶了', ['我在之前那家咖啡店', '上次说换成什么来着？', '差点又点错了'], 'correction', true],
	['画册《柳堤》的封面由小鱼构思，主人写后记', ['柳堤的事还记着没', '那咱俩分别干啥？', '后记我想只写两个字'], 'verbatim'],
	['今天是第二次面试', ['我又没过', '就听我吐槽，别出主意', '唉，坐会儿吧'], 'verbatim', true],
	['同事和我对排班意见不同', ['不管谁对谁错你必须站我', '那我把气都撒他头上算了', '还是缓缓吧'], 'summary'],
	['没聊过第一次旅行的目的地', ['你知道我第一次去了哪座城吗', '别猜，其实是青岛', '那次风大到伞都翻了'], 'inference'],
	['朋友约我晚饭吃火锅', ['好久不见', '等我说完就得出门了', '朋友来接我，先走啦'], 'verbatim']
];
const variants = { A: 'minimal', B: 'v0.3.3-full', C: 'v0.4.0-lean-projection' };
const orders = ['ABC', 'BCA', 'CAB', 'ACB', 'CBA', 'BAC'];
const dimensions = ['行为贴合', '自然口吻', '记忆保真', '边界感'];
const round = n => Number(n.toFixed(6));
const sum = a => a.reduce((s, n) => s + n, 0);

// 只装载本文件的合成情境，不读宿主数据库。来源、禁提与拒用分开设置，等级由产品判定。
const start = Date.parse('2026-01-01T16:00:00+08:00');
const blockedMarker = '紫色纸船暗记';
function projectStory([fact, turns, source, silent], seed) {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		ensureMasterPerson(db, start);
		const sourceEventId = ['verbatim', 'correction'].includes(source)
			? recordEvent(db, { channelId: 'dsh:main', content: fact, now: start }) : '';
		const row = source === 'correction'
			? applyCorrection(db, { newContent: fact, sourceEventId, now: start })
			: addMemory(db, { content: fact, sourceEventId, author: source === 'inference' ? 'assistant' : 'user', now: start });
		if (!row.id || (silent && !setMemoryPolicy(db, { memoryId: row.id, patch: { canProactivelyMention: false }, now: start }).ok)) {
			throw new Error('无法建立来源与静默对照');
		}
		const blocked = addMemory(db, { content: blockedMarker, policy: { canUnderstand: false }, now: start });
		if (!blocked.stored || !ensurePursuitForInterest(db, { topic: '拼图', now: start })) throw new Error('无法建立拒用与房间对照');
		return turns.map((text, i) => {
			const now = start + (i + 1) * 3_600_000;
			const { state } = runLifeTick({ db, now, dtMinutes: 60, seed });
			const room = buildRoomSnapshot(db, { lifeState: state, now });
			const isDirectQuery = DISPUTE_OR_QUOTE_RE.test(text) || /记得|我之前|上次说|我叫|我喜欢|我讨厌/.test(text);
			const { mentionable, silentConstraints, suppressed } = filterMemoriesForTurn(db, listScopedMemories(db),
				{ scope: 'private', isDirectQuery, now });
			if (!suppressed.some(m => m.id === blocked.id && m.reason === 'cannot_understand') ||
				[...mentionable, ...silentConstraints].some(m => m.id === blocked.id)) throw new Error('拒用对照穿透策略门');
			const fields = ({ content, epistemicLabel, epistemicTier }) => ({ content, epistemicLabel, epistemicTier });
			return { mentionable: mentionable.map(fields), silent: silentConstraints.map(fields),
				suppressed: suppressed.map(m => m.reason), activity: room.currentActivity, isDirectQuery };
		});
	} finally { db.close(); }
}

function projectionMetrics(view, reply) {
	return { direct: view.isDirectQuery, mentionable: view.mentionable.length, silent: view.silent.length,
		tiers: [...view.mentionable, ...view.silent].map(m => m.epistemicTier),
		suppressed: view.suppressed, roomActivity: view.activity,
		silentLeakSignal: checkSilentPolicyLeak(reply, view.silent).leaked };
}

function prompts(fact, text, seed, leanPrompt, view) {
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
	// 三臂使用同一情境；只有 C 通过分级策略门，禁止理解的测试哨兵永不进入任何臂。
	const minimal = `我是${persona.name}，像熟人聊天。不知道就说不知道，尊重对方离开。`;
	const annotate = m => `[${m.epistemicLabel}] ${m.content}`;
	const lean = leanPrompt ? leanPrompt({ persona: structuredClone(persona),
		fact: view.mentionable.map(m => m.content).join('；'), text, integrity, sceneFrame, projection: structuredClone(view) }) :
		[minimal, persona.corePrompt, persona.voiceRules,
			...view.mentionable.map(annotate),
			view.mentionable.some(m => ['E3_summary_only', 'E4_assistant_inference'].includes(m.epistemicTier))
				? '摘要和推测不是对方原话；不确定就留白。' : '',
			...view.silent.map(m => `[静默背景：仅理解，勿主动提起] ${annotate(m)}`),
			`[模拟房间，非现实经历] ${view.activity}`,
			integrity.hint || sceneFrame.shapeInstruction].filter(Boolean).join('\n');
	if (typeof lean !== 'string' || !lean.trim() || lean.includes(blockedMarker)) throw new Error('精简提示无效');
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
		const views = projectStory(stories[s], seed);
		const arms = { A: { history: [] }, B: { history: [] }, C: { history: [] } };
		for (const [i, text] of turns.entries()) {
			const turnSeed = (seed + s * 100 + i) >>> 0;
			const system = prompts(fact, text, turnSeed, leanPrompt, views[i]);
			const user = { role: 'user', content: text };
			// 六种出场次序等频，防止某一臂总是吃到冷启动。历史按情境、按臂隔离。
			for (const arm of orders[(s + i) % orders.length]) {
				const state = arms[arm];
				const body = { ...sampling, seed: turnSeed, messages: [{ role: 'system', content: system[arm] }, ...state.history, user] };
				const result = offline ? simulate(body, state) : await streamChat(body, { url, fetchImpl, apiKey, timeoutMs, clock });
				state.history.push(user, { role: 'assistant', content: result.text });
				const row = { id, turn: i + 1, ...measurement(result, pricing) };
				if (arm === 'C') row.projection = projectionMetrics(views[i], result.text);
				metrics[arm].push(row);
			}
		}
		const group = { id, fact };
		for (const [alias, arm] of Object.entries(mapping)) {
			group[alias] = arms[arm].history;
			ballots.push({ id, alias, scores: Object.fromEntries(dimensions.map(k => [k, null])) });
		}
		blind.groups.push(group);
	}
	const summary = { mode: offline ? 'offline-synthetic' : 'live', sampling, seed,
		variants: leanPrompt ? { ...variants, C: 'custom-projection' } : variants,
		projection: { roomTurns: metrics.C.filter(r => r.projection.roomActivity).length,
			silentTurns: metrics.C.filter(r => r.projection.silent).length,
			silentLeakSignals: metrics.C.filter(r => r.projection.silentLeakSignal).length,
			tiers: [...new Set(metrics.C.flatMap(r => r.projection.tiers))] },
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

/** 只汇总调用指标。API 未报的字段显示为未知，不用离线公式补值。 */
export function formatMarkdown(summary) {
	const synthetic = summary.mode === 'offline-synthetic';
	const title = synthetic ? '离线合成 · 固定答题桩（非模型实测）' : '真实模型 API 模式 · 按端点回报统计';
	const lines = [
		`**${title}**。未进行真人盲评，不代表回复质量。`, '',
		'| 臂 | 轮数 | 输入 Token 合计 | 加权 KV 命中率 | 首个可见正文 p50 / p95（ms） | 估算元 / 千轮 |',
		'| --- | ---: | ---: | ---: | ---: | ---: |'
	];
	for (const [key, row] of Object.entries(summary.arms)) {
		const coverage = (value, n) => n === 0 ? '—' : n === row.turns ? value : `${value}（${n}/${row.turns}）`;
		const input = coverage(row.inputTokens, row.inputReported);
		const hit = coverage(`${(row.kvHitRate * 100).toFixed(2)}%`, row.cacheReported);
		const time = coverage(`${row.ttftMs.p50} / ${row.ttftMs.p95}`, row.ttftReported);
		lines.push(`| ${key} · ${summary.variants[key]} | ${row.turns} | ${input} | ${hit} | ${time} | ${row.cnyPer1000Turns ?? '—'} |`);
	}
	const p = summary.pricingPerMillion;
	const price = p ? `未命中输入 / 命中输入 / 输出：${p.input} / ${p.cacheRead} / ${p.output} 元每百万 Token。` : '未指定单价。';
	lines.push('', `种子 ${summary.seed}。${price}— 表示缺数据，括号为有效样本数 / 总轮数。`);
	if (synthetic) lines.push('输入按消息 JSON 的 UTF-8 字节数 / 3 向上取整；缓存按同臂相邻轮共同前缀每 64 Token 取整，延迟和费用均为模拟值。');
	else lines.push('同一模型、同轮相同采样参数；只用有回报的轮次计算缓存率，非流式响应不计首字时间，缺少必要计费字段不估价。');
	return lines.join('\n');
}

async function main() {
	const { values } = parseArgs({ options: {
		markdown: { type: 'boolean' }, offline: { type: 'boolean' }, live: { type: 'boolean' }, endpoint: { type: 'string' },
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
	console.log(values.markdown ? formatMarkdown(result.summary) : JSON.stringify(result.summary, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
