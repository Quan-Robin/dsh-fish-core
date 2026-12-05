#!/usr/bin/env node
/**
 * build-embedded-snowluma.mjs —— 拉取官方上游 SnowLuma v2.4.2 并在本地私下合入 8 项补丁与编译构建。
 *
 * 合规说明：因 SnowLuma 许可协议第 3(d) 与第 5 条限制不得公开再分发修改版源码及专有原生二进制，
 * 本仓库仅开源补丁脚本与说明；个人非商业自托管用户在本地执行本脚本即可自动拉取官方源码并应用补丁。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EMBEDDED_SNOWLUMA_ROOT, inspectEmbeddedSnowluma } from '../lib/channels/embedded-snowluma.js';
import { applyPatchesToDir } from '../lib/channels/snowluma-patches.js';

const UPSTREAM_REPO = 'https://github.com/TomyJan/SnowLuma.git';
const UPSTREAM_MIRROR_REPO = 'https://ghfast.top/https://github.com/TomyJan/SnowLuma.git';
const UPSTREAM_COMMIT = 'f2ea3354f8bbe8672cbb4ae6a2b4e1fbeff44faf';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check-only');

if (!existsSync(join(EMBEDDED_SNOWLUMA_ROOT, 'packages', 'core', 'src', 'index.ts'))) {
	if (checkOnly) {
		console.log(JSON.stringify({
			phase: 'check-only',
			present: false,
			message: '本地尚无 vendor/snowluma/（依据上游许可，本公开仓库不随仓分发 SnowLuma 源码或原生二进制）。如需本机使用，请运行 node scripts/build-embedded-snowluma.mjs 自动拉取官方上游并打补丁，或直接连接已部署的 OneBot 11 WebSocket。',
			info: inspectEmbeddedSnowluma()
		}, null, 2));
		process.exit(0);
	}

	mkdirSync(dirname(EMBEDDED_SNOWLUMA_ROOT), { recursive: true });
	let cloned = false;
	for (const url of [UPSTREAM_MIRROR_REPO, UPSTREAM_REPO]) {
		try { rmSync(EMBEDDED_SNOWLUMA_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
		console.log(`[build-embedded-snowluma] 正在拉取上游 SnowLuma (${url})...`);
		const res = spawnSync('git', ['clone', '--no-checkout', url, EMBEDDED_SNOWLUMA_ROOT], { stdio: 'inherit' });
		if (res.status === 0) {
			const co = spawnSync('git', ['-C', EMBEDDED_SNOWLUMA_ROOT, 'checkout', UPSTREAM_COMMIT], { stdio: 'inherit' });
			if (co.status === 0) {
				cloned = true;
				break;
			}
		}
	}
	if (!cloned) {
		console.error('[build-embedded-snowluma] 自动拉取上游 SnowLuma 失败，请检查网络后重试，或在 config.json 指定 sidecars.snowlumaRoot / qq.wsUrl。');
		process.exit(2);
	}
}

// 1. 确保 8 项补丁已完整合入本地源码
const patchRes = applyPatchesToDir(EMBEDDED_SNOWLUMA_ROOT, { dryRun: checkOnly });
const bad = patchRes.filter((r) => r.status === 'missing_file' || r.status === 'pattern_not_found');
if (bad.length > 0) {
	console.error('[build-embedded-snowluma] 补丁状态异常:', JSON.stringify(bad, null, 2));
	process.exit(2);
}

const infoBefore = inspectEmbeddedSnowluma();
console.log(JSON.stringify({ phase: 'pre-build', info: infoBefore }, null, 2));

if (checkOnly) {
	process.exit(0);
}

// 2. 安装依赖并编译 dist/index.mjs（仅当需要从本地 TS 源码编译出运行产物时触发）
const hasNodeModules = existsSync(join(EMBEDDED_SNOWLUMA_ROOT, 'node_modules'));
const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

if (!hasNodeModules) {
	const inst = spawnSync(pnpmCmd, ['install', '--frozen-lockfile'], { cwd: EMBEDDED_SNOWLUMA_ROOT, stdio: 'inherit' });
	if (inst.status !== 0) process.exit(inst.status ?? 1);
}

const built = spawnSync(pnpmCmd, ['run', 'build'], { cwd: EMBEDDED_SNOWLUMA_ROOT, stdio: 'inherit' });
if (built.status !== 0) process.exit(built.status ?? 1);

console.log(JSON.stringify({ phase: 'post-build', info: inspectEmbeddedSnowluma() }, null, 2));
