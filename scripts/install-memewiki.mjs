#!/usr/bin/env node
/** Optional, editable copy of the v0.3.2 public dictionary. No postinstall or implicit network access. */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { resolveDataDir } from '../lib/host/config.js';

const REVISION = 'd71519277cba06985d9e0c9d8381513bc8388da8';
const SHA256 = '6dea5bffd26e471f0e38527dba6fbddd441eb09a4d76617926fcce7e6fb4a879';

// Shared by all three installers. Importing this module never runs the dictionary CLI.
export function expectedSha256(value) {
	if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) throw new Error('SHA-256 应为 64 位十六进制值');
	return value.toLowerCase();
}

export async function sha256File(path) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest('hex');
}

/** Stage the whole set before publishing even the first file (e.g. Kurolace vocabulary + weights). */
export async function installVerifiedFiles(files) {
	const staged = [];
	try {
		for (const { url, dest, sha256, preserveExisting = false } of files) {
			const expected = expectedSha256(sha256);
			if (existsSync(dest)) {
				if (await sha256File(dest) === expected) continue;
				if (preserveExisting) throw new Error('本地词库 SHA-256 不同，可能有自定义编辑。请先备份并移走原文件。');
			}
			mkdirSync(dirname(dest), { recursive: true });
			let res;
			try {
				res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30 * 60_000) });
			} catch (err) {
				throw new Error(`无法下载 ${new URL(url).hostname} 的文件：${err.cause?.code || err.name}`, { cause: err });
			}
			if (!res.ok || !res.body) {
				await res.body?.cancel();
				throw new Error(`下载失败 HTTP ${res.status}`);
			}
			const tmp = `${dest}.${randomUUID()}.part`;
			staged.push({ tmp, dest, preserveExisting });
			const output = createWriteStream(tmp, { flags: 'wx' });
			// Node 22 can reject pipeline while the asynchronous open is still pending.
			const closed = new Promise(resolve => output.once('close', resolve));
			try {
				await pipeline(res.body, output);
			} finally {
				output.destroy();
				await closed;
			}
			const actual = await sha256File(tmp);
			if (actual !== expected) throw new Error(`SHA-256 校验失败：预期 ${expected}，实际 ${actual}`);
		}
		let bytes = 0;
		for (const { tmp, dest, preserveExisting } of staged) {
			if (preserveExisting && existsSync(dest)) throw new Error('下载期间目标文件已出现，未替换');
			bytes += statSync(tmp).size;
			renameSync(tmp, dest);
		}
		return bytes;
	} finally {
		for (const { tmp } of staged) rmSync(tmp, { force: true });
	}
}

function dictionaryUrl(mirror) {
	if (mirror === 'jsdelivr') return `https://cdn.jsdelivr.net/gh/Quan-Robin/dsh-fish-core@${REVISION}/data/memes.db`;
	const base = new URL(mirror === 'github' ? 'https://raw.githubusercontent.com/' : mirror);
	if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
		throw new Error('--mirror 应为 github、jsdelivr 或 HTTPS 镜像根地址');
	}
	return `${base.href.replace(/\/+$/, '')}/Quan-Robin/dsh-fish-core/${REVISION}/data/memes.db`;
}

async function main() {
	const { values } = parseArgs({ options: {
		check: { type: 'boolean' }, download: { type: 'boolean' }, mirror: { type: 'string', default: 'github' },
		'expected-sha256': { type: 'string' }
	} });
	if (values.check && values.download) throw new Error('--check 与 --download 不能同时使用');
	const dest = join(resolveDataDir(), 'data', 'memes.db');
	const sha256 = expectedSha256(values['expected-sha256'] ?? SHA256);
	if (values.download) await installVerifiedFiles([{ url: dictionaryUrl(values.mirror), dest, sha256, preserveExisting: true }]);
	const available = existsSync(dest);
	const matchesSnapshot = available && await sha256File(dest) === sha256;
	console.log(JSON.stringify({ ok: true, revision: REVISION, available, matchesSnapshot,
		hint: !available ? '可选词库未安装；运行 npm run setup:memewiki 下载，本地教梗不受影响' :
			(matchesSnapshot ? '与固定快照一致' : '本地词库与快照不同（可能已编辑或同步），不会自动覆盖') }, null, 2));
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === import.meta.filename) {
	main().catch(err => {
		console.error(JSON.stringify({ ok: false, error: err.message }));
		process.exitCode = 1;
	});
}
