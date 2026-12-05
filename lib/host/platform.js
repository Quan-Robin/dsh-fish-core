/**
 * platform.js —— Win / Linux / macOS / Android (DSH-GO) 四端运行环境识别与能力探测。
 *
 * 零外部依赖，仅基于 process.platform / arch / env / 文件系统检测，用于：
 * - 自适应桌面端与移动端（DSH-GO）能力矩阵；
 * - 跨端查找可选本地向量引擎（llama-server / ollama）或平滑退回纯 BM25；
 * - 为前端工作台提供四端提示与环境诊断。
 */
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/** 识别当前宿主的运行平台：'win32' | 'linux' | 'darwin' | 'android' */
export function detectPlatform({
	platform = process.platform,
	arch = process.arch,
	env = process.env
} = {}) {
	const p = String(platform || '').toLowerCase();
	const a = String(arch || '').toLowerCase();
	const dshPlat = String(env?.DSH_PLATFORM ?? '').toLowerCase().trim();
	const home = String(env?.HOME ?? '').trim();
	const isAndroid =
		p === 'android' ||
		dshPlat === 'android' ||
		dshPlat === 'dsh-go' ||
		Boolean(env?.ANDROID_ROOT || env?.ANDROID_DATA || env?.TERMUX_VERSION || env?.DSH_GO) ||
		home.includes('/data/data/') ||
		home.includes('/data/user/');

	let id = p;
	if (isAndroid) id = 'android';
	else if (p === 'win32') id = 'win32';
	else if (p === 'darwin') id = 'darwin';
	else id = 'linux';

	const labelMap = {
		win32: 'Windows',
		linux: 'Linux',
		darwin: 'macOS',
		android: 'Android (DSH-GO)'
	};

	const isMobile = id === 'android';
	const llamaServerBinName = id === 'win32' ? 'llama-server.exe' : 'llama-server';
	const nativeLibExt = id === 'win32' ? '.dll' : (id === 'darwin' ? '.dylib' : '.so');

	const tips = id === 'android'
		? [
			'Android (DSH-GO) 默认推荐使用纯 BM25 + 实体 + 四图边（零额外安装），或连接局域网/云端 Embedding API。',
			'QQ 通道与 ComfyUI/TTS 推荐在电脑或局域网运行，由 DSH-GO 通过 WebSocket / HTTP URL 远程接入。'
		]
		: id === 'darwin'
			? [
				'macOS 可选通过 Homebrew 安装 llama.cpp (`brew install llama.cpp`) 或 Ollama 启动本地向量服务。',
				'内嵌 SnowLuma 需使用对应 darwin 原生组件，或连接远程/局域网 SnowLuma WS。'
			]
			: id === 'linux'
				? [
					'Linux 可选安装系统 `llama-server` / Ollama 或配置远程 Embedding API，不安装时自动退回纯 BM25。',
					'请配置 `sidecars.llamaServerBin` 与 `sidecars.embedModelPath` 或将二进制放入 `~/.dsh/fish-core/bin/`。'
				]
				: [
					'Windows 支持开箱启用 18082 本地 llama-server 向量、内嵌 SnowLuma、ComfyUI 与本地语音网关（均按需可选）。'
				];

	return {
		id,
		osPlatform: p,
		arch: a,
		nodeVersion: process.version,
		label: labelMap[id] || id,
		isMobile,
		isDesktop: !isMobile,
		llamaServerBinName,
		nativeLibExt,
		recommendedVectorMode: isMobile ? 'disabled' : 'auto',
		capabilities: {
			pureBm25Fallback: true,
			remoteEmbeddingApi: true,
			remoteOneBotWs: true,
			remoteMediaHttp: true,
			localLlamaServer: !isMobile,
			localOllama: !isMobile,
			localSnowlumaNative: !isMobile,
			localComfySidecar: id === 'win32' || id === 'linux'
		},
		tips
	};
}

/** 跨平台在 PATH 及常见包管理器目录中查找可执行文件。 */
export function findBinaryInPath(binName, env = process.env, { extraDirs = [] } = {}) {
	const name = String(binName ?? '').trim();
	if (!name) return '';
	const pathEntries = String(env?.PATH ?? '').split(delimiter).filter(Boolean);
	const commonDirs = [
		...extraDirs,
		...pathEntries,
		'/opt/homebrew/bin',
		'/usr/local/bin',
		'/usr/bin',
		env?.PREFIX ? join(env.PREFIX, 'bin') : ''
	].filter(Boolean);

	const seen = new Set();
	for (const dir of commonDirs) {
		if (seen.has(dir)) continue;
		seen.add(dir);
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return '';
}
