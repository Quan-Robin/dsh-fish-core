/**
 * embedded-snowluma.js —— 插件内嵌 SnowLuma v2.4.2 源码托管、原生组件定位与补丁完整性校验。
 *
 * 合规说明：
 * - 上游仓库 https://github.com/TomyJan/SnowLuma.git (Commit f2ea3354f8bbe8672cbb4ae6a2b4e1fbeff44faf)
 * - 完整源码位于 ../../vendor/snowluma/，已原样保留 LICENSE 与 EULA.md，仅供个人非商业自托管使用。
 * - 原生组件（snowluma-win32-x64.node / .dll）须来自 SnowLuma 官方发行包（支持 sidecars.snowlumaNativeDir 或 SNOWLUMA_NATIVE_DIR）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyPatchesToDir } from './snowluma-patches.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
export const EMBEDDED_SNOWLUMA_ROOT = resolve(join(THIS_DIR, '..', '..', 'vendor', 'snowluma'));
export const TARGET_QQ_VERSION = '9.9.19.34740';

export function readEmbeddedSnowlumaManifest(rootDir = EMBEDDED_SNOWLUMA_ROOT) {
	const manifestPath = join(rootDir, 'UPSTREAM-SOURCE.json');
	if (!existsSync(manifestPath)) return null;
	try {
		return JSON.parse(readFileSync(manifestPath, 'utf8'));
	} catch {
		return null;
	}
}

export function resolveNativeAddonDir(customDir = '', rootDir = EMBEDDED_SNOWLUMA_ROOT, env = process.env) {
	const candidates = [
		String(customDir ?? '').trim(),
		String(env?.SNOWLUMA_NATIVE_DIR ?? '').trim(),
		join(rootDir, 'runtime', 'native'),
		join(rootDir, 'dist', 'native')
	].filter(Boolean);

	const nodeName = `snowluma-${process.platform}-${process.arch}.node`;
	const dllName = process.platform === 'win32'
		? `snowluma-${process.platform}-${process.arch}.dll`
		: (process.platform === 'darwin'
			? `snowluma-${process.platform}-${process.arch}.dylib`
			: `snowluma-${process.platform}-${process.arch}.so`);

	for (const dir of candidates) {
		const resolved = resolve(dir);
		if (existsSync(join(resolved, nodeName))) {
			return {
				dir: resolved,
				hasNodeAddon: true,
				hasInjectLib: existsSync(join(resolved, dllName)),
				nodeName,
				dllName
			};
		}
	}
	return {
		dir: candidates[0] ? resolve(candidates[0]) : join(rootDir, 'runtime', 'native'),
		hasNodeAddon: false,
		hasInjectLib: false,
		nodeName,
		dllName
	};
}

export function inspectEmbeddedSnowluma({ customRoot = '', customNativeDir = '' } = {}) {
	const root = String(customRoot ?? '').trim() ? resolve(String(customRoot)) : EMBEDDED_SNOWLUMA_ROOT;
	const manifest = readEmbeddedSnowlumaManifest(root);
	const hasSource = existsSync(join(root, 'packages', 'core', 'src', 'index.ts'));
	const hasLicense = existsSync(join(root, 'LICENSE'));
	const hasEula = existsSync(join(root, 'EULA.md'));
	const distEntry = join(root, 'dist', 'index.mjs');
	const rootEntry = join(root, 'index.mjs');
	const entryPath = existsSync(distEntry) ? distEntry : existsSync(rootEntry) ? rootEntry : '';
	const native = resolveNativeAddonDir(customNativeDir, root);
	const patchReport = hasSource ? applyPatchesToDir(root, { dryRun: true }) : [];
	const allPatched = patchReport.length === 8 && patchReport.every((p) => p.status === 'already_applied');

	return {
		embedded: root === EMBEDDED_SNOWLUMA_ROOT,
		root,
		targetQqVersion: manifest?.targetQqVersion ?? TARGET_QQ_VERSION,
		upstream: manifest ? {
			name: manifest.name,
			repository: manifest.repository,
			version: manifest.version,
			commit: manifest.commit,
			license: manifest.license
		} : null,
		hasSource,
		hasLicense,
		hasEula,
		compiled: Boolean(entryPath),
		entryPath,
		native,
		patchCount: patchReport.length,
		allPatched,
		patches: patchReport
	};
}
