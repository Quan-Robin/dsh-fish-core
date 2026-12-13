/**
 * Local, paired, multi-turn evaluation. Uses only fictional inputs and two independent in-memory databases.
 * node eval/llm-ab.mjs --mode simulate --seed 42 --out tmp/ab-dry
 * node eval/llm-ab.mjs --mode local --endpoint http://127.0.0.1:8080/v1 --model local --out tmp/ab-live
 * Give judges only blind.json and votes.json. Each judge fills X, Y or tie for both dimensions.
 * node eval/llm-ab.mjs --score tmp/ab-live/key.json --votes judge1.json,judge2.json
 * A = reference configuration, B = sleep slot, radar and projected tool observations. Same persona,
 * simulated clock, user turns, model and per-turn sampling seed. No external account or model download.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { AffectEngine } from '../lib/affect/engine.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { ensureMasterPerson, openDatabase } from '../lib/memory/db.js';
import { addMemory, applyCorrection, recordEvent } from '../lib/memory/store.js';
import { localChat, localChatURL } from '../lib/models/cerebellum.js';
import { ModelRouter } from '../lib/models/router.js';
import { buildStaticPersona, dialogueOnly, toolObservation } from '../lib/scene/compiler.js';

const DAY = 86_400_000;
const START = Date.parse('2026-11-06T16:00:00+08:00');
const stories = [
	{ memory: '我平时喝热拿铁，不要糖', turns: [
		'楼下咖啡店换老板了', '他给我的杯子画了两只耳朵', '还记得我点啥不', '嗯？你怎么比店员记得牢',
		'我改口了，以后喝燕麦奶，别放咖啡了', '最近一喝就睡不着', '别追问睡眠了，听首歌去', '路过那家店了，给我点什么好'
	], correction: { at: 4, text: '我现在改喝燕麦奶，不放咖啡' } },
	{ memory: '我下周要去参加摄影社的面试', turns: [
		'我朋友说他难过死了，结果只是少抢一张券', '是他哈 我没事', '我这两天倒真有点撑不住', '就听我讲，先别出主意',
		'摄影社没过', '今天不想再聊摄影社了', '刷到一只把镜头舔糊的猫hhh', '今晚早点睡吧'
	] },
	{ memory: '我每周末都去河边骑车', turns: [
		'前轮又漏气了', '上回说的修车铺几点关门，查到了吗', '那我六点出发还来得及吗', '走了走了',
		'白跑一趟。老板贴条去钓鱼了', '这老板比我还懂周末', '算了，散步也挺好', '下次你可得提醒我先打电话'
	], observation: { at: 1, value: { ok: true, items: [{ name: '河东修车铺', content: '公示营业到18:30，步行需要二十分钟，临时变动未知' }] } } },
	{ memory: '我和室友给流浪橘猫起名叫面包', turns: [
		'面包又出现在窗台了', '这次它带了只白的', '白的我想叫年糕', '室友：不是你俩开早饭铺啊',
		'今天下雨', '面包躲到车底下了', '年糕蹲在楼梯口', '你说它们是不是吵架了',
		'刷到一个猫骂扫地机的视频', '好像我上班的样子', '哈哈哈哈', '突然想到还没给你看过面包',
		'它耳朵有个小豁口', '年糕耳朵倒挺圆', '我同事管它叫汤圆', '汤圆？也行诶',
		'今天面包没来', '有点担心', '我先下楼看看', '找到了 在快递架上睡得可香了',
		'室友买了猫窝', '猜猜它俩选了什么', '纸箱。', '这不妥妥买椟还珠',
		'感觉我也挺喜欢纸箱的', '加班回来就想往里一躺', '啊对 上次那只白猫你记得名字吗', '明天再去看它们'
	] }
];
const hash = value => createHash('sha256').update(value).digest('hex');
const randomFor = seed => () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
const mean = list => list.length ? Number((list.reduce((a, b) => a + b, 0) / list.length).toFixed(4)) : null;
const percentile = (values, p) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? null;

function arm(name, story) {
	const db = openDatabase({ filePath: ':memory:' });
	const state = { db, name, clock: START, history: [] };
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.antislopRadar.enabled = cfg.sleepCompute.enabled = name === 'B';
	cfg.cerebellum.enabled = false;
	const now = () => state.clock, getConfig = () => cfg;
	ensureMasterPerson(db, now() - DAY);
	state.memory = addMemory(db, { kind: 'preference', content: story.memory, now: now() - DAY }).id;
	if (!state.memory) throw new Error('benchmark fixture rejected');
	state.persona = buildStaticPersona(cfg.persona);
	state.pipeline = new DialoguePipeline({ db, now, getConfig, router: new ModelRouter(getConfig, { now }),
		affect: new AffectEngine(db, { now }), embedder: { enabled: false } });
	return state;
}

// Fraction of reply 5-grams copied literally from the supplied context. A proxy, not a quality score.
function echo(text, context) {
	const chars = [...text.replace(/\s/gu, '')];
	if (chars.length < 5) return null;
	let hits = 0;
	for (let i = 0; i <= chars.length - 5; i++) if (context.includes(chars.slice(i, i + 5).join(''))) hits++;
	return hits / (chars.length - 4);
}

async function oneTurn(state, story, index, options) {
	const { name, db, pipeline, history, persona } = state;
	const { mode, seed, endpoint, model, timeoutMs } = options;
	const day = Math.floor(index / 2) * 2;
	state.clock = START + day * DAY + (index % 2) * 120_000;
	if (index % 2 === 0) await pipeline.computeBrief();
	const text = story.turns[index];
	const started = performance.now();
	// The legacy compiler samples via Math.random. Run paired preparations sequentially and restore before HTTP.
	const saved = Math.random;
	let turn;
	try {
		Math.random = randomFor(seed);
		turn = await pipeline.prepareTurn({ sessionId: 'ab', turnId: `turn-${index}`, text, hasTools: story.observation?.at === index });
	} finally { Math.random = saved; }
	const prefix = hash([persona, turn.l1Text].filter(Boolean).join('\n\n'));
	let system = [persona, turn.dynamicContext].filter(Boolean).join('\n\n');
	if (story.observation?.at === index) {
		const value = story.observation.value;
		system += '\n\n' + (name === 'A' ? JSON.stringify(value) : toolObservation(value));
	}
	const user = { role: 'user', content: text };
	const messages = [{ role: 'system', content: system }, ...history.slice(-12), user];
	const ready = performance.now();
	// Identical deterministic stub for both arms. Do not bake a treatment effect into simulation.
	const response = mode === 'local'
		? await localChat({ baseURL: endpoint, model, timeoutMs, messages, seed, temperature: 0.7, max_tokens: 256 })
		: { text: ['诶，然后呢', '嗯，在听', '没想到会这样', '这么说倒也是'][seed % 4] };
	const finished = performance.now();
	const reply = dialogueOnly([{ role: 'assistant', content: response.text }])[0];
	if (!reply) throw new Error('端点没有返回对话正文');
	const cached = response.usage?.prompt_tokens_details?.cached_tokens ?? response.usage?.prompt_cache_hit_tokens;
	const metrics = { prefix, prefixUnchanged: state.prefix ? Number(state.prefix === prefix) : null,
		cacheTokens: Number.isFinite(cached) ? cached : null, echo: echo(reply.content, system),
		chars: [...reply.content].length, repeated: Number(history.some(m => m.role === 'assistant' && m.content === reply.content)),
		prepareMs: ready - started, completionMs: mode === 'local' ? finished - ready : null,
		totalMs: mode === 'local' ? finished - started : null };
	state.prefix = prefix;
	history.push(user, reply);
	for (const m of [user, reply]) recordEvent(db, { channelId: 'dsh:ab', sessionId: 'ab', ...m, now: state.clock });
	pipeline.finishTurn({ turnId: turn.turnId, recalledIds: turn.recalled.items.map(m => m.id), replyText: reply.content });
	if (story.correction?.at === index) {
		const result = applyCorrection(db, { supersedeIds: [state.memory], newContent: story.correction.text, now: state.clock });
		if (!result.ok) throw new Error('benchmark correction rejected');
	}
	return { transcript: { day: day + 1, user: text, reply: reply.content }, metrics };
}

function summarize(rows) {
	const values = key => rows.map(r => r[key]).filter(Number.isFinite);
	const latency = key => ({ p50: percentile(values(key), 0.5), p95: percentile(values(key), 0.95) });
	return { turns: rows.length, prepareMs: latency('prepareMs'), completionMs: latency('completionMs'), totalMs: latency('totalMs'),
		stablePrefixRate: mean(values('prefixUnchanged')), cacheReportedTurns: values('cacheTokens').length,
		meanCachedTokens: mean(values('cacheTokens')), contextEcho5: mean(values('echo')), repeatRate: mean(values('repeated')),
		meanChars: mean(values('chars')) };
}

export async function runBenchmark({ mode = 'simulate', seed = 42, endpoint, model, timeoutMs = 60_000 } = {}) {
	if (!['simulate', 'local'].includes(mode) || !Number.isSafeInteger(seed) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
		throw new Error('invalid mode, seed or timeout');
	}
	if (mode === 'local') {
		if (!model?.trim() || !endpoint) throw new Error('local 模式需要 --model 和 --endpoint');
		localChatURL(endpoint);
	} else if (endpoint || model) throw new Error('请显式选择 --mode local');
	const key = { mode, seed, model: mode === 'local' ? model : null, pairs: {} };
	const blind = { instructions: '逐段对比 X 与 Y。行为看时机、边界、记忆与行动一致性。语言看口语感、情绪贴合与重复度。每项独立填 X、Y 或 tie。', pairs: [] };
	const rows = { A: [], B: [] }, votes = [];
	const random = randomFor(seed);
	for (const [i, story] of stories.entries()) {
		const id = hash(`pair-${i}-${seed}`).slice(0, 12);
		const x = random() < 0.5 ? 'A' : 'B';
		key.pairs[id] = { X: x, Y: x === 'A' ? 'B' : 'A' };
		const pair = { id, X: [], Y: [] };
		const arms = [arm('A', story), arm('B', story)];
		try {
			for (let index = 0; index < story.turns.length; index++) {
				const turnSeed = (seed + 1000 * i + index) >>> 0;
				for (const state of index % 2 ? arms.toReversed() : arms) {
					const result = await oneTurn(state, story, index, { mode, seed: turnSeed, endpoint, model, timeoutMs });
					pair[state.name === x ? 'X' : 'Y'].push(result.transcript);
					rows[state.name].push({ id, index, ...result.metrics });
				}
			}
		} finally { for (const state of arms) state.db.close(); }
		blind.pairs.push(pair);
		votes.push({ id, behavior: '', language: '' });
	}
	const summary = { mode, model: key.model, humanPreference: null, A: summarize(rows.A), B: summarize(rows.B) };
	return { blind, key, votes, metrics: { summary, rows } };
}

export function scoreVotes(key, ballots) {
	if (!ballots.length || !Object.keys(key.pairs).length) throw new Error('empty ballot');
	const scores = { behavior: [], language: [] };
	for (const ballot of ballots) {
		const ids = new Set(Object.keys(key.pairs));
		for (const row of ballot) {
			if (!ids.delete(row.id)) throw new Error('unknown or duplicate pair');
			for (const dim of Object.keys(scores)) {
				const vote = row[dim];
				if (!['X', 'Y', 'tie'].includes(vote)) throw new Error(`invalid ${dim} vote`);
				scores[dim].push(vote === 'tie' ? 0.5 : Number(key.pairs[row.id][vote] === 'B'));
			}
		}
		if (ids.size) throw new Error('incomplete ballot');
	}
	return { mode: key.mode, judges: ballots.length, pairsPerJudge: Object.keys(key.pairs).length,
		behaviorB: mean(scores.behavior), languageB: mean(scores.language), equallyWeightedB: mean([...scores.behavior, ...scores.language]) };
}

async function main() {
	const flags = ['mode', 'seed', 'endpoint', 'model', 'timeout-ms', 'out', 'score', 'votes'];
	const { values } = parseArgs({ options: Object.fromEntries(flags.map(k => [k, { type: 'string' }])) });
	if (values.score || values.votes) {
		if (!values.score || !values.votes) throw new Error('同时指定 --score 和 --votes');
		const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''));
		console.log(JSON.stringify(scoreVotes(read(values.score), values.votes.split(',').map(read)), null, 2));
		return;
	}
	const dir = values.out || `llm-ab-${Date.now()}`;
	mkdirSync(dir);
	const result = await runBenchmark({ ...values, seed: Number(values.seed ?? 42), timeoutMs: Number(values['timeout-ms'] ?? 60_000) });
	for (const [name, obj] of Object.entries(result)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' });
	console.log(JSON.stringify({ dir, ...result.metrics.summary }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
