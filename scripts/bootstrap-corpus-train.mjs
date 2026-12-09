#!/usr/bin/env node
/**
 * bootstrap-corpus-train.mjs —— 现代都市口语高质语料库获取与第一轮基础训练脚本。
 *
 * 数据来源（开源免鉴权）：
 * 1. hysi-lab/lccc_large (MIT): lccc_base_valid.jsonl / lccc_base_test.jsonl —— 微博真实口语多轮对话；
 * 2. thu-coai/kdconv (Apache-2.0): film/dev.json + music/dev.json —— 自然话题中长对话；
 * 3. xywang1/NaturalConv: dialog_release.json (Range 3.5MB) —— 腾讯 AI Lab 日常话题多轮对话。
 *
 * 严格过滤：
 * - 拒绝农村/土味方言、小说体旁白/星号动作、繁体字段、AI八股与广告噪声；
 * - 允许真实都市口语与适度成人/损友调侃；
 * - 经 Kurolace INT8 ONNX 本地交叉精排打分过滤，按 短(25%) / 中(45%) / 长(30%) 均衡入库，
 *   同步冷启动补齐 style_exemplars、learning.samples.deep、learning.expr.deep、memory_sentences、episode_blocks、rituals。
 */
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { openDatabase, getKv, setKv } from '../lib/memory/db.js';
import { resolveDataDir, DEFAULT_CONFIG, deepMerge, readConfigFile } from '../lib/host/config.js';
import { bigramDice } from '../lib/memory/store.js';
import { isCleanLearningLine, scoreFishStyle, scoreHumanlikeness } from '../lib/channels/fish-shield.js';
import { scoreSlop } from '../lib/expression/slop-gate.js';
import { detectLanguageProfile } from '../lib/expression/pragmatics.js';
import { KurolaceReranker } from '../lib/retrieval/kurolace-reranker.js';
import { indexMemorySentences } from '../lib/retrieval/sentences.js';
import { chunkEventLedgerToBlocks } from '../lib/memory/chunker.js';
import { detectAndCrystallizeRituals } from '../lib/persona/inner-life.js';
import { DEEP_EXPR_KV_KEY, DEEP_SAMPLES_KV_KEY, DEEP_STYLE_KV_KEY } from '../lib/dialogue/deep-learner.js';

// 拒绝农村地方方言/土味语料、新闻官腔与小说体
const RURAL_OR_ARCHAIC_DIALECT_RE = /(?:俺们|俺娘|俺爹|俺村|(?<![你我他她它])俺(?![的们])|(?<![我你他她])恁(?![的])|弄啥嘞|咋整咧|中不中|咱村|村口|老汉儿|婆姨|嘎哈呢|老鼻子|忒好|掰扯|瞎咧咧|甭提了|锤子哟|莫得事|老铁们双击|老少爷们|乡亲们|俺老乡|庄稼地|锄头|生产队)/;
const BOOKISH_OR_SPAM_RE = /(?:综上所述|总而言之|首先.*其次|尊敬的|阁下|在下认为|同志们|请问您|免费领|点击链接|扫码|加微信|微信同号|微信号|公众号关注|转发抽奖|欢迎光临|客服热线|人工服务|为您解答)/;
const STAGE_NARRATION_RE = /\*[^*\n]{2,}\*|（[^）\n]{2,}）|\([^)\n]{4,}\)|^#{1,4}\s|^\s*[-*]\s+|^\s*\d+[.、]\s+/m;
const PRIVACY_NOISE_RE = /https?:\/\/|www\.|\b\d{6,13}\b|[@＠]\S/;
const GIBBERISH_PUNCT_RE = /^[…\.\-~～!！?？\s]+$/;

/** 归一化语料分词空格（如 LCCC 字词空格）与多余空白。 */
export function normalizeCorpusText(raw = '') {
	let s = String(raw ?? '').replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim();
	// 去除 CJK 字符及中文标点之间的多余空格
	s = s
		.replace(/(?<=[\u4E00-\u9FFF，。！？、；：……“”‘’~～])\s+(?=[\u4E00-\u9FFF，。！？、；：……“”‘’~～])/g, '')
		.replace(/\s+([，。！？、；：,.!?])/g, '$1')
		.trim();
	return s;
}

/** 严格判断是否符合“现代都市日常中文口语”（拒绝农村土话、繁体段、小说旁白与 AI 味）。 */
export function isModernUrbanColloquialZh(raw = '', { minChars = 8, maxChars = 115 } = {}) {
	const s = normalizeCorpusText(raw);
	if (!s || GIBBERISH_PUNCT_RE.test(s)) return false;
	const chars = [...s];
	if (chars.length < minChars || chars.length > maxChars) return false;
	if (!/[\u4E00-\u9FFF]/.test(s)) return false;
	if (PRIVACY_NOISE_RE.test(s)) return false;
	if (STAGE_NARRATION_RE.test(s)) return false;
	if (RURAL_OR_ARCHAIC_DIALECT_RE.test(s)) return false;
	if (BOOKISH_OR_SPAM_RE.test(s)) return false;
	const lang = detectLanguageProfile(s);
	if (lang.hasTraditional || lang.script === 'en') return false;
	if (!isCleanLearningLine(s).clean) return false;
	if (scoreSlop(s, { scene: 'casual_chat', userLength: 18 }).score > 0) return false;
	if (scoreFishStyle(s).score > 0) return false;
	if (scoreHumanlikeness(s).score < 52) return false;
	return true;
}

export function classifyCorpusScene(cue = '', reply = '') {
	const combined = `${cue} ${reply}`;
	if (/(难过|委屈|压力|累|哭|失眠|烦死了|安慰|抱抱|头疼|熬夜|崩溃)/.test(combined)) return 'emotional_support';
	if (/(哈哈|笑死|离谱|坑|傻|怼|吐槽|笨|嘴硬|好家伙|草|绝了)/.test(combined)) return 'teasing';
	if (/(怎么弄|推荐|哪个|好用|价格|买|吃什么|去哪|电影|歌)/.test(combined)) return 'practical_help';
	return 'casual_chat';
}

function lengthBucketOf(text = '') {
	const len = [...String(text || '')].length;
	if (len <= 18) return 'short';
	if (len <= 48) return 'medium';
	return 'long';
}

/** 按短(25%) / 中(45%) / 长(30%)均衡抽样并去重（彻底防短+短塌缩）。 */
export function stratifyPairsByLength(pairs = [], { total = 42 } = {}) {
	const clean = [];
	for (const p of Array.isArray(pairs) ? pairs : []) {
		const cue = normalizeCorpusText(p.userCue || p.cue || '');
		const reply = normalizeCorpusText(p.replyText || p.reply || '');
		if (!isModernUrbanColloquialZh(cue, { minChars: 6, maxChars: 110 })) continue;
		if (!isModernUrbanColloquialZh(reply, { minChars: 8, maxChars: 115 })) continue;
		if (bigramDice(cue, reply) >= 0.65) continue;
		clean.push({
			userCue: cue,
			replyText: reply,
			sceneTag: p.sceneTag || classifyCorpusScene(cue, reply),
			sourceName: p.sourceName || 'corpus',
			coherence: Number.isFinite(Number(p.coherence)) ? Number(p.coherence) : 0.5,
			humanScore: scoreHumanlikeness(reply).score,
			bucket: lengthBucketOf(reply)
		});
	}

	const buckets = { short: [], medium: [], long: [] };
	for (const item of clean) buckets[item.bucket].push(item);
	for (const k of ['short', 'medium', 'long']) {
		buckets[k].sort((a, b) => (b.coherence * 10 + b.humanScore) - (a.coherence * 10 + a.humanScore));
	}

	const quotas = {
		short: Math.max(4, Math.round(total * 0.25)),
		medium: Math.max(6, Math.round(total * 0.45)),
		long: Math.max(4, total - Math.max(4, Math.round(total * 0.25)) - Math.max(6, Math.round(total * 0.45)))
	};

	const picked = [];
	const seenNorms = [];
	const tryAdd = (item) => {
		const norm = item.replyText.replace(/[\s，。！？、~～!?,.;:\-]+/g, '').toLowerCase();
		if (seenNorms.some((prev) => prev === norm || bigramDice(prev, norm) >= 0.55)) return false;
		seenNorms.push(norm);
		picked.push(item);
		return true;
	};

	for (const k of ['medium', 'long', 'short']) {
		let count = 0;
		for (const item of buckets[k]) {
			if (count >= quotas[k] || picked.length >= total) break;
			if (tryAdd(item)) count += 1;
		}
	}
	if (picked.length < total) {
		const rest = [...buckets.medium, ...buckets.long, ...buckets.short]
			.sort((a, b) => (b.coherence * 10 + b.humanScore) - (a.coherence * 10 + a.humanScore));
		for (const item of rest) {
			if (picked.length >= total) break;
			tryAdd(item);
		}
	}
	return picked;
}

async function fetchToFileIfMissing(url, destPath, { fetchImpl = fetch, maxBytes = 0 } = {}) {
	if (existsSync(destPath)) return destPath;
	const headers = maxBytes > 0 ? { Range: `bytes=0-${maxBytes - 1}` } : {};
	const res = await fetchImpl(url, { headers, redirect: 'follow' });
	if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
	const tmp = `${destPath}.part`;
	if (maxBytes > 0 || !res.body) {
		const buf = Buffer.from(await res.arrayBuffer());
		writeFileSync(tmp, buf);
	} else {
		await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
	}
	renameSync(tmp, destPath);
	return destPath;
}

function parsePairsFromLcccJsonl(filePath, sourceName, maxPairs = 1500) {
	const raw = readFileSync(filePath, 'utf8');
	const out = [];
	for (const line of raw.split(/\r?\n/)) {
		if (out.length >= maxPairs) break;
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const turns = JSON.parse(trimmed);
			if (!Array.isArray(turns) || turns.length < 2) continue;
			for (let i = 0; i < turns.length - 1; i++) {
				const u = String(turns[i] || '');
				const a = String(turns[i + 1] || '');
				if (u && a) out.push({ userCue: u, replyText: a, sourceName });
				if (out.length >= maxPairs) break;
			}
		} catch { /* ignore malformed line */ }
	}
	return out;
}

function parsePairsFromKdconvJson(filePath, sourceName, maxPairs = 1200) {
	const raw = readFileSync(filePath, 'utf8');
	const out = [];
	try {
		const items = JSON.parse(raw);
		if (!Array.isArray(items)) return out;
		for (const conv of items) {
			if (out.length >= maxPairs) break;
			const msgs = Array.isArray(conv?.messages) ? conv.messages : [];
			for (let i = 0; i < msgs.length - 1; i++) {
				const u = String(msgs[i]?.message || '');
				const a = String(msgs[i + 1]?.message || '');
				if (u && a) out.push({ userCue: u, replyText: a, sourceName });
				if (out.length >= maxPairs) break;
			}
		}
	} catch { /* ignore */ }
	return out;
}

function parsePairsFromNaturalConvPartial(filePath, sourceName = 'naturalconv', maxPairs = 1500) {
	const raw = readFileSync(filePath, 'utf8');
	const out = [];
	const objRe = /\{"dialog_id"\s*:\s*"[^"]*"\s*,\s*"document_id"\s*:\s*\d+\s*,\s*"content"\s*:\s*\[[^\]]*\]\}/g;
	let m;
	while ((m = objRe.exec(raw)) !== null && out.length < maxPairs) {
		try {
			const parsed = JSON.parse(m[0]);
			const turns = Array.isArray(parsed?.content) ? parsed.content : [];
			for (let i = 0; i < turns.length - 1; i++) {
				const u = String(turns[i] || '');
				const a = String(turns[i + 1] || '');
				if (u && a) out.push({ userCue: u, replyText: a, sourceName });
				if (out.length >= maxPairs) break;
			}
		} catch { /* ignore partial item */ }
	}
	return out;
}

export async function downloadAndExtractCorpora({
	dataDir = resolveDataDir(),
	mirror = 'hf-mirror',
	fetchImpl = fetch,
	log = () => {}
} = {}) {
	const corporaDir = join(dataDir, 'corpora');
	mkdirSync(corporaDir, { recursive: true });
	const base = mirror === 'hf' ? 'https://huggingface.co' : 'https://hf-mirror.com';

	const sources = [
		{ name: 'lccc_valid.jsonl', url: `${base}/datasets/hysi-lab/lccc_large/resolve/main/lccc_base_valid.jsonl`, type: 'lccc', maxBytes: 0 },
		{ name: 'lccc_test.jsonl', url: `${base}/datasets/hysi-lab/lccc_large/resolve/main/lccc_base_test.jsonl`, type: 'lccc', maxBytes: 0 },
		{ name: 'kdconv_film_dev.json', url: `${base}/datasets/thu-coai/kdconv/resolve/main/film/dev.json`, type: 'kdconv', maxBytes: 0 },
		{ name: 'kdconv_music_dev.json', url: `${base}/datasets/thu-coai/kdconv/resolve/main/music/dev.json`, type: 'kdconv', maxBytes: 0 },
		{ name: 'naturalconv_sample.json', url: `${base}/datasets/xywang1/NaturalConv/resolve/main/dialog_release.json`, type: 'naturalconv', maxBytes: 3_670_016 }
	];

	const rawPairs = [];
	const downloaded = [];
	for (const src of sources) {
		const dest = join(corporaDir, src.name);
		try {
			await fetchToFileIfMissing(src.url, dest, { fetchImpl, maxBytes: src.maxBytes });
			downloaded.push(src.name);
			if (src.type === 'lccc') rawPairs.push(...parsePairsFromLcccJsonl(dest, src.name, 1400));
			else if (src.type === 'kdconv') rawPairs.push(...parsePairsFromKdconvJson(dest, src.name, 1200));
			else if (src.type === 'naturalconv') rawPairs.push(...parsePairsFromNaturalConvPartial(dest, src.name, 1400));
		} catch (err) {
			log('warn', `[bootstrap-train] 拉取或解析 ${src.name} 失败: ${err?.message ?? err}`);
		}
	}
	return { corporaDir, downloaded, rawPairs };
}

/** 对候选语料运行 Kurolace ONNX 语义连贯筛选 + 分层采样并写入数据库。 */
export async function runBootstrapTraining({
	db,
	dataDir = resolveDataDir(),
	pairs = [],
	useOnnx = true,
	reranker = null,
	targetExemplars = 42,
	now = Date.now()
} = {}) {
	// 1. 先按现代都市口语严格清洗并取一个充裕的候选池（最多 180 条交给 ONNX 打分）
	const filteredPool = stratifyPairsByLength(pairs, { total: 180 });
	let onnxScored = 0;
	let activeReranker = reranker;
	let ownsReranker = false;

	if (useOnnx && !activeReranker && filteredPool.length > 0) {
		const cfgFile = readConfigFile();
		const cfg = deepMerge(DEFAULT_CONFIG, cfgFile.ok ? cfgFile.value : {});
		activeReranker = new KurolaceReranker({
			dataDir,
			getConfig: () => ({ ...cfg.reranker, enabled: true, backend: 'onnx', topN: 15, marginTop1: 99 })
		});
		ownsReranker = true;
	}

	if (useOnnx && activeReranker && filteredPool.length > 0) {
		for (const item of filteredPool.slice(0, 90)) {
			try {
				const res = await activeReranker.rerank(
					item.userCue,
					[{ mem: { id: 'p', kind: 'fact', content: item.replyText }, finalScore: 0.5, normalizedScore: 0.5 }],
					{ allowFpGate: false }
				);
				if (res?.backend === 'onnx' && Number.isFinite(res.maxLogit)) {
					item.onnxLogit = res.maxLogit;
					item.coherence = Math.max(0.1, Math.min(1, 0.5 + res.maxLogit * 0.25));
					onnxScored += 1;
				}
			} catch { /* fail open */ }
		}
		if (ownsReranker) {
			await activeReranker.dispose().catch(() => {});
		}
	}

	// 若经过 ONNX 打分，淘汰明显答非所问的候选（logit < -1.8）
	const coherentPool = onnxScored > 0
		? filteredPool.filter((x) => x.onnxLogit === undefined || x.onnxLogit >= -1.8)
		: filteredPool;
	const chosen = stratifyPairsByLength(coherentPool, { total: targetExemplars });

	// 2. 写入 style_exemplars（保留已有手动/高赞样例，去重插入）
	let insertedExemplars = 0;
	const existingEx = db.prepare('SELECT reply_text FROM style_exemplars ORDER BY created_at DESC LIMIT 120').all();
	const existingReplies = existingEx.map((e) => String(e.reply_text || ''));
	const insEx = db.prepare(`
		INSERT INTO style_exemplars (id, scene_tag, user_cue, reply_text, score, source, created_at)
		VALUES (?, ?, ?, ?, ?, 'seed', ?)
	`);
	for (const item of chosen) {
		if (existingReplies.some((prev) => bigramDice(prev, item.replyText) >= 0.6)) continue;
		insEx.run(
			`ex_${randomUUID()}`,
			item.sceneTag,
			item.userCue.slice(0, 120),
			item.replyText.slice(0, 140),
			Number((1.05 + (item.bucket === 'medium' ? 0.15 : item.bucket === 'long' ? 0.2 : 0)).toFixed(2)),
			now
		);
		existingReplies.push(item.replyText);
		insertedExemplars += 1;
	}

	// 3. 混合更新 learning.samples.deep（保证短/中/长三档均衡）
	const prevSamples = getKv(db, DEEP_SAMPLES_KV_KEY, []);
	const safePrev = (Array.isArray(prevSamples) ? prevSamples : []).map((x) => (typeof x === 'string' ? { text: x, at: now - 86_400_000 } : x)).filter((x) => x?.text);
	const candSamples = chosen.map((c) => ({ text: c.replyText, bucket: c.bucket, at: now, source: `corpus:${c.sourceName}` }));
	const mergedSamples = [...safePrev];
	for (const cs of candSamples) {
		if (mergedSamples.length >= 24) break;
		if (mergedSamples.some((m) => bigramDice(m.text, cs.text) >= 0.58)) continue;
		mergedSamples.push(cs);
	}
	// 重新按短(7)/中(10)/长(7)封顶保留
	const bMap = { short: [], medium: [], long: [] };
	for (const ms of mergedSamples) bMap[lengthBucketOf(ms.text)].push(ms);
	const balancedSamples = [
		...bMap.medium.slice(-10),
		...bMap.long.slice(-7),
		...bMap.short.slice(-7)
	].slice(-24);
	setKv(db, DEEP_SAMPLES_KV_KEY, balancedSamples, now);

	// 4. 补齐 learning.expr.deep（生活接话模式，绝不替代真人口癖）
	const prevExprs = getKv(db, DEEP_EXPR_KV_KEY, []);
	const exprList = Array.isArray(prevExprs) ? [...prevExprs] : [];
	const seedExprs = [
		{ situation: '聊到平时吃喝摸鱼或吐槽琐事', style: '先一两句直给吐槽起手，紧接着顺手带出具体画面或小对比（短掺中长），不端着不总结', count: 3 },
		{ situation: '熟人发一句很短的消息或抛梗', style: '不每次都用三个字顶回去，有时接一句俏皮反问或顺手唠两句相关脑洞，长短错落有呼吸感', count: 3 },
		{ situation: '遇到对方犹豫拿不定主意', style: '站在自己偏好立场给一句实在判断，带一点小理由，不用首先其次清单体', count: 3 },
		{ situation: '对方正烦躁或加班很累', style: '收起玩笑和连环追问，短而稳地接住眼前这件事，带一句实在微小的关心', count: 3 }
	];
	for (const se of seedExprs) {
		if (!exprList.some((e) => e?.situation === se.situation)) exprList.push(se);
	}
	setKv(db, DEEP_EXPR_KV_KEY, exprList.slice(0, 30), now);

	const curGuide = String(getKv(db, DEEP_STYLE_KV_KEY, '') || '').trim();
	if (curGuide.length < 40) {
		setKv(
			db,
			DEEP_STYLE_KV_KEY,
			'现代都市自然口语：有兴致就顺着具体细节展开两三句（短掺中长、中长掺长），犯懒时干脆短回；在场接话不写旁白，绝不农村土话也绝不客服说教腔。',
			now
		);
	}

	// 5. 零成本冷启动回填 memory_sentences / episode_blocks / rituals
	let backfilledSentences = 0;
	const atomsMissingSent = db.prepare(`
		SELECT m.id, m.content FROM memory_atoms m
		WHERE m.status = 'active'
		  AND NOT EXISTS (SELECT 1 FROM memory_sentences s WHERE s.memory_id = m.id)
		LIMIT 3000
	`).all();
	for (const row of atomsMissingSent) {
		const res = indexMemorySentences(db, { memoryId: row.id, content: row.content, now });
		backfilledSentences += Number(typeof res === 'number' ? res : res?.count) || 0;
	}

	const blockMaster = chunkEventLedgerToBlocks(db, { ownerId: 'user:master', scope: 'private', now });
	const crystallizedRituals = detectAndCrystallizeRituals(db, { ownerId: 'user:master', now });

	const dist = {
		short: chosen.filter((c) => c.bucket === 'short').length,
		medium: chosen.filter((c) => c.bucket === 'medium').length,
		long: chosen.filter((c) => c.bucket === 'long').length
	};
	const summary = {
		ok: true,
		trainedAt: now,
		rawCandidateCount: pairs.length,
		cleanPoolCount: filteredPool.length,
		onnxScored,
		chosenCount: chosen.length,
		lengthDistribution: dist,
		insertedExemplars,
		balancedDeepSamples: balancedSamples.length,
		backfilledSentenceAtoms: atomsMissingSent.length,
		backfilledSentences,
		createdEpisodeBlocks: blockMaster.created,
		crystallizedRituals: crystallizedRituals.length
	};
	setKv(db, 'learning.bootstrap.v1', summary, now);
	return summary;
}

async function main() {
	const args = new Set(process.argv.slice(2));
	const dataDir = resolveDataDir();
	const useOnnx = !args.has('--no-onnx');
	const mirror = args.has('--hf') ? 'hf' : 'hf-mirror';
	const log = (_lvl, msg) => console.error(msg);

	const { corporaDir, downloaded, rawPairs } = await downloadAndExtractCorpora({ dataDir, mirror, log });
	const db = openDatabase();
	try {
		const res = await runBootstrapTraining({ db, dataDir, pairs: rawPairs, useOnnx });
		console.log(JSON.stringify({ corporaDir, downloaded, ...res }, null, 2));
	} finally {
		db.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err) => {
		console.error(JSON.stringify({ ok: false, error: err?.stack ?? String(err) }));
		process.exitCode = 1;
	});
}
