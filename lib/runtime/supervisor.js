/**
 * supervisor.js —— 统一边车进程管家（本地 Vulkan llama-server 18082 + 已修补 SnowLuma 实例）。
 */
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EMBEDDED_SNOWLUMA_ROOT, inspectEmbeddedSnowluma, resolveNativeAddonDir } from '../channels/embedded-snowluma.js';
import { buildSidecarProxyEnv } from '../channels/media-fetch.js';
import { applyPatchesToDir } from '../channels/snowluma-patches.js';
import { resolveDataDir } from '../host/config.js';
import { detectPlatform, findBinaryInPath } from '../host/platform.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
function resolveWorkspaceRoot() {
	const fromEnv = String(process.env.FISH_CORE_WORKSPACE_ROOT ?? '').trim();
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	try {
		const realDir = realpathSync(THIS_DIR);
		const cand = join(realDir, '..', '..', '..', '..');
		if (existsSync(join(cand, 'backend', 'bin')) || existsSync(join(cand, 'models', 'embeddings'))) return cand;
	} catch { /* ignore */ }
	return join(THIS_DIR, '..', '..', '..', '..');
}
const WORKSPACE_ROOT = resolveWorkspaceRoot();

export const DEFAULT_LLAMA_SERVER_BIN = join(WORKSPACE_ROOT, 'backend', 'bin', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
export const DEFAULT_QWEN3_MODEL_PATH = join(WORKSPACE_ROOT, 'models', 'embeddings', 'Qwen3-Embedding-0.6B-Q8_0.gguf');

/** 跨平台查找可选本地 llama-server 可执行文件（允许完全未安装，自动退回 BM25）。 */
export function resolveLlamaServerBin(cfg = {}, env = process.env) {
	const plat = detectPlatform({ env });
	const dataDir = resolveDataDir(env);
	const custom = String(cfg?.sidecars?.llamaServerBin ?? env.LLAMA_SERVER_BIN ?? '').trim();
	const candidates = [
		custom,
		join(dataDir, 'bin', plat.llamaServerBinName),
		join(WORKSPACE_ROOT, 'backend', 'bin', plat.llamaServerBinName)
	].filter(Boolean);
	for (const p of candidates) {
		if (existsSync(p)) return p;
	}
	return findBinaryInPath(plat.llamaServerBinName, env);
}

/** 跨平台查找可选本地 GGUF 向量模型（允许未安装）。 */
export function resolveEmbedModelPath(cfg = {}, env = process.env) {
	const dataDir = resolveDataDir(env);
	const modelName = String(cfg?.embedding?.model ?? '').trim() || 'Qwen3-Embedding-0.6B-Q8_0.gguf';
	const fileName = modelName.endsWith('.gguf') ? modelName : 'Qwen3-Embedding-0.6B-Q8_0.gguf';
	const custom = String(cfg?.sidecars?.embedModelPath ?? env.FISH_CORE_EMBED_MODEL ?? '').trim();
	const candidates = [
		custom,
		join(dataDir, 'models', 'embeddings', fileName),
		join(dataDir, 'models', 'embeddings', 'Qwen3-Embedding-0.6B-Q8_0.gguf'),
		join(WORKSPACE_ROOT, 'models', 'embeddings', fileName),
		join(WORKSPACE_ROOT, 'models', 'embeddings', 'Qwen3-Embedding-0.6B-Q8_0.gguf')
	].filter(Boolean);
	for (const p of candidates) {
		if (existsSync(p)) return p;
	}
	return '';
}

export class SidecarSupervisor {
	constructor({ getConfig, blocklistFilePath = '', log = () => {}, spawnImpl = spawn, fetchImpl = globalThis.fetch }) {
		this.getConfig = getConfig;
		this.blocklistFilePath = blocklistFilePath;
		this.log = log;
		this.spawnImpl = spawnImpl;
		this.fetchImpl = fetchImpl;
		this.embedProc = null;
		this.embedLastError = '';
		this.embedStderrTail = [];
		this.snowlumaProc = null;
	}

	async probeEmbedHttp(port = 18082) {
		try {
			const res = await this.fetchImpl(`http://127.0.0.1:${port}/health`, {
				signal: AbortSignal.timeout(1200)
			});
			return { ok: res.ok, status: res.status };
		} catch (err) {
			return { ok: false, error: String(err?.cause?.code || err?.message || err) };
		}
	}

	_pushEmbedLog(chunk) {
		for (const raw of String(chunk ?? '').split(/\r?\n/)) {
			const line = raw.trimEnd();
			if (!line) continue;
			this.embedStderrTail.push(line);
			if (this.embedStderrTail.length > 30) {
				this.embedStderrTail.splice(0, this.embedStderrTail.length - 30);
			}
		}
	}

	effectiveSnowlumaRoot() {
		const custom = String(this.getConfig?.()?.sidecars?.snowlumaRoot ?? '').trim();
		return custom || EMBEDDED_SNOWLUMA_ROOT;
	}

	embeddedInfo() {
		const sc = this.getConfig?.()?.sidecars ?? {};
		return inspectEmbeddedSnowluma({
			customRoot: sc.snowlumaRoot || '',
			customNativeDir: sc.snowlumaNativeDir || ''
		});
	}

	status() {
		const cfg = this.getConfig?.() ?? {};
		const emb = this.embeddedInfo();
		const plat = detectPlatform();
		const binPath = resolveLlamaServerBin(cfg);
		const modelPath = resolveEmbedModelPath(cfg);
		return {
			platform: plat,
			embedServer: {
				binaryExists: Boolean(binPath),
				binPath,
				modelExists: Boolean(modelPath),
				modelPath,
				optional: true,
				mode: cfg?.embedding?.mode || 'auto',
				running: Boolean(this.embedProc && !this.embedProc.killed && this.embedProc.exitCode === null),
				pid: this.embedProc?.pid ?? null,
				port: 18082,
				lastError: this.embedLastError,
				stderrTail: this.embedStderrTail.slice(-10)
			},
			snowluma: {
				root: emb.root,
				embedded: emb.embedded,
				version: emb.upstream?.version ?? '2.4.2',
				targetQqVersion: emb.targetQqVersion,
				allPatched: emb.allPatched,
				patchCount: emb.patchCount,
				entryExists: emb.compiled,
				nativeReady: emb.native?.hasNodeAddon ?? false,
				running: Boolean(this.snowlumaProc && !this.snowlumaProc.killed && this.snowlumaProc.exitCode === null),
				pid: this.snowlumaProc?.pid ?? null,
				blocklistFile: this.blocklistFilePath
			}
		};
	}

	checkSnowlumaPatches() {
		const root = this.effectiveSnowlumaRoot();
		const emb = this.embeddedInfo();
		return { ok: true, root, patches: emb.patches ?? [], allPatched: emb.allPatched };
	}

	async applySnowlumaPatches({ dryRun = true } = {}) {
		const root = this.effectiveSnowlumaRoot();
		if (existsSync(root)) {
			return { ok: true, root, patches: applyPatchesToDir(root, { dryRun }) };
		}
		const emb = this.embeddedInfo();
		return { ok: true, root, patches: emb.patches ?? [], allPatched: emb.allPatched };
	}

	startEmbedServer({ port = 18082, modelPath = '' } = {}) {
		if (this.embedProc && this.embedProc.exitCode === null) {
			return { started: false, alreadyRunning: true, pid: this.embedProc.pid };
		}
		const cfg = this.getConfig?.() ?? {};
		const plat = detectPlatform();
		if (!plat.capabilities.localLlamaServer) {
			throw new Error(`${plat.label} 不内置本地 llama-server 进程，请使用纯 BM25 模式或配置远程 Embedding API`);
		}
		const binPath = resolveLlamaServerBin(cfg);
		const resolvedModel = modelPath || resolveEmbedModelPath(cfg);
		if (!binPath) throw new Error(`未安装可选组件 ${plat.llamaServerBinName}（可运行 node scripts/install-embedding.mjs --check 或直接开启纯 BM25 模式）`);
		if (!resolvedModel || !existsSync(resolvedModel)) throw new Error(`未找到可选向量模型 GGUF（可运行 node scripts/install-embedding.mjs --mode local-llama --download）`);

		const preset = String(cfg?.embedding?.preset ?? '').toLowerCase();
		const isBge = preset === 'bge-m3' || /bge-m3/i.test(resolvedModel);
		const ngl = Number(cfg?.sidecars?.embedGpuLayers ?? 99);

		this.embedLastError = '';
		this.embedStderrTail = [];
		const hasProxyEnv = Boolean(
			process.env.HTTP_PROXY || process.env.http_proxy ||
			process.env.HTTPS_PROXY || process.env.https_proxy ||
			process.env.ALL_PROXY || process.env.all_proxy
		);
		const spawnOpts = { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
		if (hasProxyEnv || cfg?.network?.proxyMode === 'custom') {
			spawnOpts.env = buildSidecarProxyEnv(process.env, cfg?.network);
		}
		const proc = this.spawnImpl(binPath, [
			'-m', resolvedModel,
			'--embeddings', '--pooling', isBge ? 'cls' : 'last', '--embd-normalize', '2',
			'-c', isBge ? '8192' : '4096', '-b', '512', '-ub', '512',
			'-ngl', String(Number.isFinite(ngl) ? ngl : 99),
			'--host', '127.0.0.1', '--port', String(port)
		], spawnOpts);
		this.embedProc = proc;
		proc.stdout?.on?.('data', (c) => this._pushEmbedLog(c));
		proc.stderr?.on?.('data', (c) => this._pushEmbedLog(c));
		proc.on?.('error', (err) => {
			this.embedLastError = String(err?.message ?? err);
			if (this.embedProc === proc) this.embedProc = null;
		});
		proc.on?.('exit', (code, signal) => {
			if (code !== 0 && code !== null) {
				this.embedLastError = `llama-server 退出码 ${code}${signal ? ` (${signal})` : ''}`;
			}
			if (this.embedProc === proc) this.embedProc = null;
		});
		this.log('info', `[fish-core] 已拉起本地 Vulkan 向量服务 (pid=${proc.pid}, port=${port})`);
		return { started: true, pid: proc.pid };
	}

	async ensureEmbedServer({ port = 18082, timeoutMs = 20_000, modelPath = DEFAULT_QWEN3_MODEL_PATH } = {}) {
		const initial = await this.probeEmbedHttp(port);
		if (initial.ok) {
			return { ok: true, started: false, external: !this.embedProc, pid: this.embedProc?.pid ?? null, port };
		}
		let startRes;
		try {
			startRes = this.startEmbedServer({ port, modelPath });
		} catch (err) {
			return { ok: false, error: String(err?.message ?? err), stderrTail: this.embedStderrTail.slice(-10) };
		}
		const deadline = Date.now() + Math.max(1000, Number(timeoutMs) || 20_000);
		while (Date.now() < deadline) {
			if (!this.embedProc || this.embedProc.exitCode !== null) {
				return {
					ok: false,
					error: this.embedLastError || 'llama-server 进程提前退出',
					stderrTail: this.embedStderrTail.slice(-10)
				};
			}
			const probe = await this.probeEmbedHttp(port);
			if (probe.ok) {
				return { ok: true, started: Boolean(startRes.started), pid: this.embedProc?.pid ?? startRes.pid ?? null, port };
			}
			await new Promise((r) => setTimeout(r, 500));
		}
		return {
			ok: false,
			error: this.embedLastError || '向量服务启动等待超时',
			stderrTail: this.embedStderrTail.slice(-10)
		};
	}

	startSnowluma() {
		if (this.snowlumaProc && this.snowlumaProc.exitCode === null) {
			return { started: false, alreadyRunning: true, pid: this.snowlumaProc.pid };
		}
		const fullCfg = this.getConfig?.() ?? {};
		const sc = fullCfg.sidecars ?? {};
		const root = this.effectiveSnowlumaRoot();
		const distEntry = join(root, 'dist', 'index.mjs');
		const rootEntry = join(root, 'index.mjs');
		const entry = existsSync(distEntry) ? distEntry : rootEntry;
		if (!existsSync(entry)) throw new Error(`找不到内嵌 SnowLuma 编译产物 ${entry}，请先执行 node scripts/build-embedded-snowluma.mjs 编译，或配置已编译目录`);

		const env = buildSidecarProxyEnv(process.env, fullCfg.network);
		if (this.blocklistFilePath) env.SNOWLUMA_GROUP_BLOCKLIST_FILE = this.blocklistFilePath;
		const nat = resolveNativeAddonDir(sc.snowlumaNativeDir || '', root, env);
		if (nat.hasNodeAddon) env.SNOWLUMA_NATIVE_DIR = nat.dir;
		const proc = this.spawnImpl(process.execPath, [entry], { cwd: root, env, windowsHide: true, stdio: 'ignore' });
		this.snowlumaProc = proc;
		this.log('info', `[fish-core] 已拉起内嵌 SnowLuma 协议边车 (pid=${proc.pid}, root=${root})`);
		return { started: true, pid: proc.pid };
	}

	stopEmbedServer() {
		if (this.embedProc && this.embedProc.exitCode === null) {
			try { this.embedProc.kill(); } catch { /* 忽略 */ }
			this.embedProc = null;
			return true;
		}
		return false;
	}

	stopSnowluma() {
		if (this.snowlumaProc && this.snowlumaProc.exitCode === null) {
			try { this.snowlumaProc.kill(); } catch { /* 忽略 */ }
			this.snowlumaProc = null;
			return true;
		}
		return false;
	}

	stopAll() {
		this.stopEmbedServer();
		this.stopSnowluma();
	}
}
