/**
 * snowluma-token.js —— 只读查找 SnowLuma 本地 OneBot 正向 WS 访问令牌。
 * 绝不写入或修改 SnowLuma 文件，绝不在日志/API 中输出令牌原文。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function candidateRoots(env = process.env) {
	const out = [];
	const push = (p) => {
		const v = String(p ?? '').trim();
		if (v && !out.includes(v)) out.push(v);
	};
	push(env.FISH_CORE_SNOWLUMA_ROOT);
	try {
		const home = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
		const rec = join(home, 'snowluma-control.json');
		if (existsSync(rec)) {
			const j = JSON.parse(readFileSync(rec, 'utf8'));
			push(j?.root);
		}
	} catch { /* 忽略 */ }
	return out;
}

export function tokenFromOnebotConfig(file, { port = 3001 } = {}) {
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(file, 'utf8'));
	} catch {
		return '';
	}
	const rows = parsed?.networks?.wsServers;
	if (!Array.isArray(rows) || rows.length === 0) return '';
	const exact = rows.find((r) => Number(r?.port) === Number(port) && typeof r?.accessToken === 'string' && r.accessToken !== '');
	const fallback = rows.find((r) => typeof r?.accessToken === 'string' && r.accessToken !== '');
	return String((exact ?? fallback)?.accessToken ?? '');
}

export function findSnowlumaToken({ env = process.env, port = 3001, roots } = {}) {
	for (const root of roots ?? candidateRoots(env)) {
		const cfgDir = join(root, 'config');
		if (!existsSync(cfgDir)) continue;
		let files = [];
		try {
			files = readdirSync(cfgDir)
				.filter((f) => /^onebot.*\.json$/i.test(f))
				.map((f) => join(cfgDir, f))
				.sort((a, b) => {
					try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
				});
		} catch {
			continue;
		}
		for (const file of files) {
			const token = tokenFromOnebotConfig(file, { port });
			if (token) return { token, from: file };
		}
	}
	return { token: '', from: '' };
}
