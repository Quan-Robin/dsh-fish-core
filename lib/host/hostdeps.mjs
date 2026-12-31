/**
 * hostdeps.mjs —— 从 DSH Next / DSH 宿主节点树动态解析 @deepseek-ai/* 可选依赖。
 *
 * 桌面版 profile 常关闭 autoInstallPeers，直接顶层静态 import @deepseek-ai/schemastery
 * 或 @deepseek-ai/dsh-tools 会导致整条插件加载失败。本模块提供宿主树优先解析与本地轻量兜底。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const SELF_MODULES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', '@deepseek-ai');

/** 列出可能包含宿主 @deepseek-ai/* 包的候选目录。 */
export function candidateHostRoots(env = process.env) {
	const out = [];
	const push = (p) => {
		const val = String(p ?? '').trim();
		if (val && !out.includes(val)) out.push(val);
	};

	push(env.DSH_HOST_MODULES);

	const installDir = String(env.DSH_INSTALL_DIR ?? '').trim();
	if (installDir) {
		push(join(installDir, 'node_modules', '@deepseek-ai'));
		push(join(installDir, 'app.asar', 'node_modules', '@deepseek-ai'));
		push(join(installDir, 'resources', 'app.asar', 'node_modules', '@deepseek-ai'));
		push(join(installDir, 'app.asar.unpacked', 'node_modules', '@deepseek-ai'));
		push(join(installDir, 'resources', 'app.asar.unpacked', 'node_modules', '@deepseek-ai'));
		push(dirname(installDir));
		push(join(dirname(installDir), '..', 'node_modules', '@deepseek-ai'));
	}

	const profileDir = String(env.DSH_PROFILE_DIR ?? '').trim();
	if (profileDir) {
		push(join(profileDir, 'node_modules', '@deepseek-ai'));
	}

	const appdata = env.APPDATA;
	if (appdata) {
		const npm = join(appdata, 'npm', 'node_modules');
		push(join(npm, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'));
		push(join(npm, '@deepseek-ai', 'dsh-next', 'node_modules', '@deepseek-ai'));
		push(join(npm, '@deepseek-ai', 'dsh-desktop', 'node_modules', '@deepseek-ai'));
		push(join(npm, '@deepseek-ai'));
		try {
			for (const entry of readdirSync(join(npm, '@deepseek-ai'))) {
				push(join(npm, '@deepseek-ai', entry, 'node_modules', '@deepseek-ai'));
			}
		} catch { /* 目录不存在忽略 */ }
	}

	// 支持 DSH_HOME profiles 目录（包含 dsh-next / desktop 等 profile）
	try {
		const dshHome = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
		const profilesDir = join(dshHome, 'profiles');
		for (const p of readdirSync(profilesDir)) {
			push(join(profilesDir, p, 'node_modules', '@deepseek-ai'));
		}
	} catch { /* 目录不存在忽略 */ }

	push('/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
	push('/opt/homebrew/lib/node_modules/@deepseek-ai');
	push('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
	push('/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai');
	push('/usr/local/lib/node_modules/@deepseek-ai');
	push('/usr/lib/node_modules/@deepseek-ai');
	if (env.PREFIX) {
		push(join(env.PREFIX, 'lib', 'node_modules', '@deepseek-ai'));
	}
	if (env.HOME) {
		push(join(env.HOME, '.local', 'lib', 'node_modules', '@deepseek-ai'));
	}
	push(SELF_MODULES);
	return out;
}

function resolvePackageEntryUrl(root, pkgShortName) {
	try {
		const dir = join(root, pkgShortName);
		const pkgFile = join(dir, 'package.json');
		if (!existsSync(pkgFile)) return null;
		const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
		const dot = pkg.exports?.['.'];
		const rel = typeof dot === 'string'
			? dot
			: (dot?.import || dot?.default || pkg.module || pkg.main);
		if (!rel) return null;
		const entry = join(dir, String(rel).replace(/^\.\//, ''));
		return existsSync(entry) ? pathToFileURL(entry).href : null;
	} catch {
		return null;
	}
}

async function importFromRoots(roots, pkgShortName, note) {
	const fails = [];
	for (const root of roots) {
		if (!root || root === SELF_MODULES) continue;
		const url = resolvePackageEntryUrl(root, pkgShortName);
		if (!url) continue;
		try {
			const mod = await import(url);
			note(`@deepseek-ai/${pkgShortName}: 从宿主目录加载 (${root})`);
			return mod;
		} catch (err) {
			fails.push(`${err?.code || 'ERR'}:${root}`);
		}
	}
	if (fails.length > 0) {
		note(`@deepseek-ai/${pkgShortName}: 宿主候选均不可用 (${fails.slice(0, 3).join(', ')})`);
	}
	return null;
}

async function resolveHostPkg(pkgShortName, note, env = process.env) {
	const liveRoots = [];
	const pushLive = (p) => {
		const val = String(p ?? '').trim();
		if (val && !liveRoots.includes(val)) liveRoots.push(val);
	};
	pushLive(env.DSH_HOST_MODULES);
	const installDir = String(env.DSH_INSTALL_DIR ?? '').trim();
	if (installDir) {
		pushLive(join(installDir, 'node_modules', '@deepseek-ai'));
		pushLive(join(installDir, 'app.asar', 'node_modules', '@deepseek-ai'));
		pushLive(join(installDir, 'resources', 'app.asar', 'node_modules', '@deepseek-ai'));
		pushLive(join(installDir, 'app.asar.unpacked', 'node_modules', '@deepseek-ai'));
		pushLive(join(installDir, 'resources', 'app.asar.unpacked', 'node_modules', '@deepseek-ai'));
		pushLive(dirname(installDir));
		pushLive(join(dirname(installDir), '..', 'node_modules', '@deepseek-ai'));
	}
	if (liveRoots.length > 0) {
		const liveMod = await importFromRoots(liveRoots, pkgShortName, note);
		if (liveMod) return liveMod;
	}
	try {
		const mod = await import(`@deepseek-ai/${pkgShortName}`);
		note(`@deepseek-ai/${pkgShortName}: 从运行中宿主包解析加载`);
		return mod;
	} catch (err) {
		const liveSet = new Set(liveRoots);
		const fallbackRoots = candidateHostRoots(env).filter((r) => !liveSet.has(r));
		const fallbackMod = await importFromRoots(fallbackRoots, pkgShortName, note);
		if (fallbackMod) return fallbackMod;
		note(`@deepseek-ai/${pkgShortName} 未找到 (${err?.code || 'ERR'})`);
		return null;
	}
}

function validateJsonSchemaObject(schema, path) {
	if (!schema || typeof schema !== 'object') return;
	if (schema.type === 'object' && schema.additionalProperties === undefined) {
		throw new Error(`${path} 为 object 类型时必须显式声明 additionalProperties`);
	}
	for (const [key, child] of Object.entries(schema.properties ?? {})) {
		validateJsonSchemaObject(child, `${path}.properties.${key}`);
	}
	if (schema.items) validateJsonSchemaObject(schema.items, `${path}.items`);
}

/** 本地等价 defineTool 兜底：保留严格的 JSON Schema additionalProperties 检查。 */
export function localDefineTool(options, note) {
	if (!options || typeof options !== 'object' || !options.name) {
		throw new Error('defineTool: 缺少工具定义 name');
	}
	validateJsonSchemaObject(options.parameters, `defineTool(${options.name}).parameters`);
	validateJsonSchemaObject(options.output?.schema, `defineTool(${options.name}).output.schema`);
	note?.(`dsh-tools 使用本地兜底校验 (${options.name})`);
	return options;
}

export function wrapHostDefineTool(hostDefineTool, note) {
	if (typeof hostDefineTool !== 'function') {
		return (options) => localDefineTool(options, note);
	}
	return (options) => {
		try {
			return hostDefineTool(options);
		} catch (err) {
			if (!/value schema|unsupported JSON schema/i.test(String(err?.message ?? err))) {
				throw err;
			}
			return localDefineTool(options, note);
		}
	};
}

/**
 * 动态加载宿主依赖；任何依赖缺失均优雅降级，不阻塞插件激活。
 * @returns {Promise<{ z: any, defineTool: Function, createUserMessage: Function, notes: string[] }>}
 */
export async function loadHostDeps() {
	const notes = [];
	const note = (msg) => notes.push(msg);

	const zMod = await resolveHostPkg('schemastery', note);
	if (!zMod) note('@deepseek-ai/schemastery 未加载，跳过 Config schema 导出');
	const z = zMod?.default ?? zMod ?? null;

	const dtMod = await resolveHostPkg('dsh-tools', note);
	if (!dtMod) note('@deepseek-ai/dsh-tools 未加载，启用本地 defineTool 兜底');
	const defineTool = wrapHostDefineTool(dtMod?.defineTool, note);

	const llmMod = await resolveHostPkg('dsh-llm', note);
	if (!llmMod) note('@deepseek-ai/dsh-llm 未加载，启用本地 createUserMessage 兜底');
	const createUserMessage = llmMod?.createUserMessage ?? ((payload) => {
		const p = payload && typeof payload === 'object' ? payload : {};
		const msg = {
			id: randomUUID(),
			role: 'user',
			content: Array.isArray(p.content) ? p.content : []
		};
		if (p.source !== undefined) msg.source = p.source;
		return msg;
	});

	return { z, defineTool, createUserMessage, notes };
}
