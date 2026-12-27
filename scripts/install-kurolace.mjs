#!/usr/bin/env node
/** Kurolace INT8: --check or --download [--mirror hf|hf-mirror]. Overrides are per file. */
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveDataDir, deepMerge, readConfigFile, DEFAULT_CONFIG } from '../lib/host/config.js';
import { expectedSha256, installVerifiedFiles, sha256File } from './install-memewiki.mjs';

const REPO_ID = 'kurolace/kurolace-reranker-tiny-zh-v1';
const REVISION = 'f243d9b047af0a2fc88b69db9260237ddc04c7de';
const MODEL_SHA256 = 'cfb9a598cdf921019b8a49457b40d8f67b8ab46ec2ff7fa2bbc874c0ef2e9961';
const VOCAB_SHA256 = '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c';

async function isOrtInstalled() {
	try {
		const mod = await import('onnxruntime-node');
		return Boolean((mod?.default ?? mod)?.InferenceSession);
	} catch {
		return false;
	}
}

async function main() {
	const { values: opts } = parseArgs({ options: {
		check: { type: 'boolean' }, download: { type: 'boolean' }, mirror: { type: 'string', default: 'hf-mirror' },
		'expected-sha256': { type: 'string' }, 'expected-vocab-sha256': { type: 'string' }
	} });
	if (opts.check && opts.download) throw new Error('--check 与 --download 不能同时使用');
	if (!['hf', 'hf-mirror'].includes(opts.mirror)) throw new Error('--mirror 应为 hf 或 hf-mirror');
	const modelHash = expectedSha256(opts['expected-sha256'] ?? MODEL_SHA256);
	const vocabHash = expectedSha256(opts['expected-vocab-sha256'] ?? VOCAB_SHA256);
	const curFile = readConfigFile();
	const cfg = deepMerge(DEFAULT_CONFIG, curFile.ok ? curFile.value : {});
	const modelDir = cfg.reranker?.modelDir || join(resolveDataDir(), 'models', 'kurolace-reranker-tiny-zh-v1');
	const vocabPath = join(modelDir, 'vocab.txt');
	const onnxPath = join(modelDir, 'onnx', 'model_quantized.onnx');
	const ortInstalled = await isOrtInstalled();
	const info = { ok: true, repo: REPO_ID, revision: REVISION, modelDir, onnxRuntimeInstalled: ortInstalled };
	if (!opts.download) {
		const onnxFound = [onnxPath, join(modelDir, 'model_quantized.onnx'), join(modelDir, 'model.onnx')].find(existsSync) || '';
		const vocabExists = existsSync(vocabPath);
		if (vocabExists && await sha256File(vocabPath) !== vocabHash) throw new Error('词表 SHA-256 校验失败');
		if (onnxFound && await sha256File(onnxFound) !== modelHash) throw new Error('ONNX SHA-256 校验失败');
		const verified = vocabExists && Boolean(onnxFound);
		console.log(JSON.stringify({ ...info, vocabExists, onnxExists: Boolean(onnxFound), onnxPath: onnxFound,
			verified, ready: ortInstalled && verified, hints: [
				ortInstalled ? 'onnxruntime-node 已就绪' : '请运行 npm install onnxruntime-node',
				verified ? 'Kurolace SHA-256 校验通过' : '缺少文件，请运行 node scripts/install-kurolace.mjs --download'
			] }, null, 2));
		return;
	}
	const base = opts.mirror === 'hf' ? 'https://huggingface.co' : 'https://hf-mirror.com';
	const root = `${base}/${REPO_ID}/resolve/${REVISION}`;
	await installVerifiedFiles([
		{ url: `${root}/vocab.txt`, dest: vocabPath, sha256: vocabHash },
		{ url: `${root}/onnx/model_quantized.onnx`, dest: onnxPath, sha256: modelHash }
	]);
	console.log(JSON.stringify({ ...info, onnxPath, verified: true, vocabBytes: statSync(vocabPath).size, onnxBytes: statSync(onnxPath).size }, null, 2));
}

main().catch(err => {
	console.error(JSON.stringify({ ok: false, error: err.message }));
	process.exitCode = 1;
});
