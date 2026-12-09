#!/usr/bin/env node
/**
 * install-kurolace.mjs —— Kurolace INT8 ONNX 本地微型精排模型检查与可选下载脚本。
 *
 * 模型资产：kurolace/kurolace-reranker-tiny-zh-v1 (~23.2 MB INT8, Apache-2.0 协议)。
 * 用法：
 *   node scripts/install-kurolace.mjs --check
 *   node scripts/install-kurolace.mjs --download [--mirror hf-mirror|hf]
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolveDataDir, deepMerge, readConfigFile, DEFAULT_CONFIG } from '../lib/host/config.js';

const REPO_ID = 'kurolace/kurolace-reranker-tiny-zh-v1';

function parseArgs(argv) {
	const out = { check: false, download: false, mirror: 'hf-mirror' };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--check') out.check = true;
		else if (a === '--download') out.download = true;
		else if (a === '--mirror') out.mirror = String(argv[++i] || 'hf-mirror').trim();
	}
	return out;
}

async function isOrtInstalled() {
	try {
		const mod = await import('onnxruntime-node');
		return Boolean((mod?.default ?? mod)?.InferenceSession);
	} catch {
		return false;
	}
}

async function downloadFile(url, dest) {
	const res = await fetch(url, { redirect: 'follow' });
	if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} (${url})`);
	const tmp = `${dest}.part`;
	await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
	renameSync(tmp, dest);
	return statSync(dest).size;
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const curFile = readConfigFile();
	const cfg = deepMerge(DEFAULT_CONFIG, curFile.ok ? curFile.value : {});
	const dataDir = resolveDataDir();
	const modelDir = cfg.reranker?.modelDir || join(dataDir, 'models', 'kurolace-reranker-tiny-zh-v1');
	const vocabPath = join(modelDir, 'vocab.txt');
	const onnxCandidates = [
		join(modelDir, 'onnx', 'model_quantized.onnx'),
		join(modelDir, 'model_quantized.onnx'),
		join(modelDir, 'model.onnx')
	];
	const onnxFound = onnxCandidates.find((p) => existsSync(p)) || '';
	const ortInstalled = await isOrtInstalled();

	if (opts.check || !opts.download) {
		console.log(JSON.stringify({
			ok: true,
			repo: REPO_ID,
			onnxRuntimeInstalled: ortInstalled,
			modelDir,
			vocabExists: existsSync(vocabPath),
			onnxExists: Boolean(onnxFound),
			onnxPath: onnxFound,
			ready: ortInstalled && existsSync(vocabPath) && Boolean(onnxFound),
			hints: [
				ortInstalled ? 'onnxruntime-node 已就绪' : '请运行 npm install onnxruntime-node (或 npm install --include=optional)',
				(existsSync(vocabPath) && onnxFound) ? 'Kurolace 权重文件已就绪' : '请运行 node scripts/install-kurolace.mjs --download'
			]
		}, null, 2));
		return;
	}

	mkdirSync(join(modelDir, 'onnx'), { recursive: true });
	const base = opts.mirror === 'hf' ? 'https://huggingface.co' : 'https://hf-mirror.com';
	const vocabUrl = `${base}/${REPO_ID}/resolve/main/vocab.txt`;
	const vocabBytes = await downloadFile(vocabUrl, vocabPath);

	let onnxBytes = 0;
	let savedOnnxPath = join(modelDir, 'onnx', 'model_quantized.onnx');
	try {
		onnxBytes = await downloadFile(`${base}/${REPO_ID}/resolve/main/onnx/model_quantized.onnx`, savedOnnxPath);
	} catch {
		savedOnnxPath = join(modelDir, 'model_quantized.onnx');
		onnxBytes = await downloadFile(`${base}/${REPO_ID}/resolve/main/model_quantized.onnx`, savedOnnxPath);
	}

	console.log(JSON.stringify({
		ok: true,
		repo: REPO_ID,
		modelDir,
		vocabBytes,
		onnxPath: savedOnnxPath,
		onnxBytes,
		onnxRuntimeInstalled: ortInstalled
	}, null, 2));
}

main().catch((err) => {
	console.error(JSON.stringify({ ok: false, error: err?.message ?? String(err) }));
	process.exitCode = 1;
});
