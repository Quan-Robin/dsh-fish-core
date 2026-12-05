#!/usr/bin/env node
/**
 * install-embedding.mjs —— 跨平台 (Windows / Linux / macOS / Android DSH-GO) 向量模型可选安装与切换向导。
 *
 * 零外部依赖，所有平台均支持纯 BM25 + Cue + 实体 + 四图边（无需额外模型）；
 * 需要语义向量检索时，可按端选择本地 llama-server / 本地 Ollama / 远程 OpenAI 兼容 API。
 *
 * 用法：
 *   node scripts/install-embedding.mjs --check
 *   node scripts/install-embedding.mjs --mode bm25
 *   node scripts/install-embedding.mjs --mode ollama [--model bge-m3]
 *   node scripts/install-embedding.mjs --mode remote --url https://api.example.com/v1 --model text-embedding-3-small --api-key sk-...
 *   node scripts/install-embedding.mjs --mode local-llama [--model qwen3|bge-m3] [--download]
 */
import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { detectPlatform } from '../lib/host/platform.js';
import { DEFAULT_CONFIG, deepMerge, readConfigFile, resolveDataDir, saveConfigFile } from '../lib/host/config.js';
import { resolveEmbedModelPath, resolveLlamaServerBin } from '../lib/runtime/supervisor.js';

const MODEL_CATALOG = {
	qwen3: {
		fileName: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
		preset: 'qwen3',
		sizeHint: '~640 MB',
		dim: 1024,
		url: 'https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf'
	},
	'bge-m3': {
		fileName: 'bge-m3-Q8_0.gguf',
		preset: 'bge-m3',
		sizeHint: '~610 MB',
		dim: 1024,
		url: 'https://huggingface.co/gpustack/bge-m3-GGUF/resolve/main/bge-m3-Q8_0.gguf'
	}
};

function parseArgs(argv) {
	const out = { check: false, download: false, mode: '', model: '', url: '', apiKey: '', port: 18082 };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === '--check') out.check = true;
		else if (a === '--download') out.download = true;
		else if (a === '--mode') out.mode = String(argv[++i] ?? '').trim();
		else if (a === '--model') out.model = String(argv[++i] ?? '').trim();
		else if (a === '--url') out.url = String(argv[++i] ?? '').trim();
		else if (a === '--api-key') out.apiKey = String(argv[++i] ?? '').trim();
		else if (a === '--port') out.port = Math.max(1024, Math.min(65535, Number(argv[++i]) || 18082));
	}
	return out;
}

async function downloadModel(url, destPath) {
	const dir = join(destPath, '..');
	mkdirSync(dir, { recursive: true });
	const tmp = `${destPath}.part`;
	const res = await fetch(url, { redirect: 'follow' });
	if (!res.ok || !res.body) {
		throw new Error(`下载失败 HTTP ${res.status} (${url})`);
	}
	await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
	const { renameSync } = await import('node:fs');
	renameSync(tmp, destPath);
	return statSync(destPath).size;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const platform = detectPlatform();
	const dataDir = resolveDataDir();
	const modelsDir = join(dataDir, 'models', 'embeddings');
	const curFile = readConfigFile();
	const cfg = deepMerge(DEFAULT_CONFIG, curFile.ok ? curFile.value : {});
	const binFound = resolveLlamaServerBin(cfg);
	const modelFound = resolveEmbedModelPath(cfg);

	if (opts.check || !opts.mode) {
		const installHints = [];
		if (platform.id === 'win32') {
			installHints.push('Windows: 可选安装 llama.cpp Vulkan 发行版放入 ~/.dsh/fish-core/bin/llama-server.exe，或运行 node scripts/install-embedding.mjs --mode ollama');
		} else if (platform.id === 'darwin') {
			installHints.push('macOS: brew install llama.cpp 后运行 node scripts/install-embedding.mjs --mode local-llama --download');
		} else if (platform.id === 'linux') {
			installHints.push('Linux: 安装 llama-server 到 PATH / ~/.dsh/fish-core/bin/，或运行 --mode ollama / --mode remote');
		} else {
			installHints.push('Android (DSH-GO): 推荐 --mode bm25（零额外进程），或 --mode remote 接入电脑端/云端向量接口');
		}
		console.log(JSON.stringify({
			ok: true,
			platform,
			dataDir,
			modelsDir,
			currentEmbedding: {
				enabled: cfg.embedding?.enabled !== false,
				mode: cfg.embedding?.mode || 'auto',
				baseURL: cfg.embedding?.baseURL || '',
				model: cfg.embedding?.model || '',
				preset: cfg.embedding?.preset || 'qwen3'
			},
			detected: {
				llamaServerBin: binFound || null,
				embedModelPath: modelFound || null
			},
			installHints
		}, null, 2));
		return;
	}

	if (opts.mode === 'bm25' || opts.mode === 'disabled') {
		saveConfigFile({ embedding: { enabled: false, mode: 'disabled' } });
		console.log(JSON.stringify({ ok: true, mode: 'disabled', message: '已切换为纯 BM25 + Cue + 四图边轻量模式，无需任何向量模型。' }, null, 2));
		return;
	}

	if (opts.mode === 'ollama') {
		const modelName = opts.model || 'bge-m3';
		const preset = /qwen3/i.test(modelName) ? 'qwen3' : (/bge-m3/i.test(modelName) ? 'bge-m3' : 'raw');
		saveConfigFile({
			embedding: { enabled: true, mode: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: modelName, preset, apiKey: '' },
			sidecars: { embedAutoStart: false }
		});
		console.log(JSON.stringify({ ok: true, mode: 'ollama', model: modelName, hint: `请确认已执行 ollama pull ${modelName}` }, null, 2));
		return;
	}

	if (opts.mode === 'remote') {
		if (!opts.url || !opts.model) {
			console.error('remote 模式需要传 --url <baseURL> 与 --model <modelName>');
			process.exit(1);
		}
		saveConfigFile({
			embedding: {
				enabled: true,
				mode: 'remote_api',
				baseURL: opts.url,
				model: opts.model,
				apiKey: opts.apiKey || '',
				preset: /qwen3/i.test(opts.model) ? 'qwen3' : (/bge-m3/i.test(opts.model) ? 'bge-m3' : 'raw')
			},
			sidecars: { embedAutoStart: false }
		});
		console.log(JSON.stringify({ ok: true, mode: 'remote_api', baseURL: opts.url, model: opts.model }, null, 2));
		return;
	}

	if (opts.mode === 'local-llama') {
		const key = opts.model === 'bge-m3' ? 'bge-m3' : 'qwen3';
		const entry = MODEL_CATALOG[key];
		const destPath = join(modelsDir, entry.fileName);
		let downloadedBytes = 0;
		if (opts.download && !existsSync(destPath)) {
			console.error(`[install-embedding] 正在下载 ${entry.fileName} (${entry.sizeHint}) 到 ${destPath}...`);
			downloadedBytes = await downloadModel(entry.url, destPath);
		}
		saveConfigFile({
			embedding: {
				enabled: true,
				mode: 'local_llama',
				baseURL: `http://127.0.0.1:${opts.port}/v1`,
				model: entry.fileName,
				preset: entry.preset,
				apiKey: ''
			},
			sidecars: {
				embedModelPath: existsSync(destPath) ? destPath : (modelFound || '')
			}
		});
		console.log(JSON.stringify({
			ok: true,
			mode: 'local_llama',
			model: entry.fileName,
			modelPath: existsSync(destPath) ? destPath : (modelFound || destPath),
			modelExists: existsSync(destPath) || Boolean(modelFound),
			llamaServerBin: binFound || null,
			downloadedBytes,
			downloadUrl: entry.url
		}, null, 2));
		return;
	}

	console.error(`未知模式: ${opts.mode}（可选: bm25 | ollama | remote | local-llama）`);
	process.exit(1);
}

main().catch((err) => {
	console.error('[install-embedding] 失败:', err?.message ?? err);
	process.exit(1);
});
