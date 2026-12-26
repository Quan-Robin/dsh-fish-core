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
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { expectedSha256, installVerifiedFiles, sha256File } from './install-memewiki.mjs';
import { detectPlatform } from '../lib/host/platform.js';
import { DEFAULT_CONFIG, deepMerge, readConfigFile, resolveDataDir, saveConfigFile } from '../lib/host/config.js';
import { resolveEmbedModelPath, resolveLlamaServerBin } from '../lib/runtime/supervisor.js';

const MODEL_CATALOG = {
	qwen3: {
		fileName: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
		preset: 'qwen3',
		dim: 1024,
		url: 'https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/370f27d7550e0def9b39c1f16d3fbaa13aa67728/Qwen3-Embedding-0.6B-Q8_0.gguf',
		sha256: '06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439'
	},
	'bge-m3': {
		fileName: 'bge-m3-Q8_0.gguf',
		preset: 'bge-m3',
		dim: 1024,
		url: 'https://huggingface.co/gpustack/bge-m3-GGUF/resolve/2d48f1737679ad900d5c26c5aad5410e9c70fdca/bge-m3-Q8_0.gguf',
		sha256: '950f4a8e5e19477a6d3c26d2f162233c20002c601f75e4b002e3239997821167'
	}
};

async function main() {
	const { values: opts } = parseArgs({ options: {
		check: { type: 'boolean' }, download: { type: 'boolean' }, mode: { type: 'string' },
		model: { type: 'string' }, url: { type: 'string' }, 'api-key': { type: 'string' },
		port: { type: 'string' }, 'expected-sha256': { type: 'string' }
	} });
	if (opts.download && (opts.check || opts.mode !== 'local-llama')) throw new Error('--download 必须单独配合 --mode local-llama');
	opts.port = Math.max(1024, Math.min(65535, Number(opts.port) || 18082));
	const platform = detectPlatform();
	const dataDir = resolveDataDir();
	const modelsDir = join(dataDir, 'models', 'embeddings');
	const curFile = readConfigFile();
	const cfg = deepMerge(DEFAULT_CONFIG, curFile.ok ? curFile.value : {});
	const binFound = resolveLlamaServerBin(cfg);

	if (opts.check || !opts.mode) {
		const modelFound = resolveEmbedModelPath(cfg);
		const known = Object.values(MODEL_CATALOG).find(entry => entry.fileName === basename(modelFound));
		const digest = opts['expected-sha256'] ?? known?.sha256;
		const expected = digest === undefined ? null : expectedSha256(digest);
		const verified = modelFound && expected ? await sha256File(modelFound) === expected : null;
		if (verified === false) throw new Error('检测到的本地模型 SHA-256 校验失败');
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
				embedModelPath: modelFound || null,
				verified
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
				apiKey: opts['api-key'] || '',
				preset: /qwen3/i.test(opts.model) ? 'qwen3' : (/bge-m3/i.test(opts.model) ? 'bge-m3' : 'raw')
			},
			sidecars: { embedAutoStart: false }
		});
		console.log(JSON.stringify({ ok: true, mode: 'remote_api', baseURL: opts.url, model: opts.model }, null, 2));
		return;
	}

	if (opts.mode === 'local-llama') {
		const key = opts.model || 'qwen3';
		if (!Object.hasOwn(MODEL_CATALOG, key)) throw new Error('本地模型应为 qwen3 或 bge-m3');
		const entry = MODEL_CATALOG[key];
		const sha256 = expectedSha256(opts['expected-sha256'] ?? entry.sha256);
		const destPath = join(modelsDir, entry.fileName);
		// Check the exact file that will be bound, including a preconfigured sidecar path.
		const selected = opts.download || existsSync(destPath) ? destPath
			: resolveEmbedModelPath({ ...cfg, embedding: { model: entry.fileName } });
		let downloadedBytes = 0;
		if (opts.download) {
			downloadedBytes = await installVerifiedFiles([{ url: entry.url, dest: destPath, sha256 }]);
		} else if (selected && await sha256File(selected) !== sha256) {
			throw new Error('本地模型 SHA-256 校验失败，未更改配置');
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
				embedModelPath: selected
			}
		});
		console.log(JSON.stringify({
			ok: true,
			mode: 'local_llama',
			model: entry.fileName,
			modelPath: selected || destPath,
			modelExists: Boolean(selected),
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
