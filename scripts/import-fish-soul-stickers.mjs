#!/usr/bin/env node
/**
 * import-fish-soul-stickers.mjs —— 将本地原 dsh-fish-soul 表情包导入到 ~/.dsh/fish-core/stickers 并批量写入标签。
 *
 * 用法：
 *   node scripts/import-fish-soul-stickers.mjs --apply
 *   node scripts/import-fish-soul-stickers.mjs --apply --source <dir> --tag-map <tags.json>
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from '../lib/host/config.js';
import { StickerPackStore } from '../lib/media/stickers.js';

const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

function parseArgs(argv) {
	const out = { apply: false, source: '', target: '', tagMapPath: '' };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--apply') out.apply = true;
		else if (a === '--source') out.source = String(argv[++i] || '').trim();
		else if (a === '--target') out.target = String(argv[++i] || '').trim();
		else if (a === '--tag-map') out.tagMapPath = String(argv[++i] || '').trim();
	}
	return out;
}

function main() {
	const opts = parseArgs(process.argv.slice(2));
	const dshHome = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh');
	const srcDir = opts.source ? resolve(opts.source) : join(dshHome, 'fish-soul', 'workspace', '_stickers');
	const userDir = opts.target ? resolve(opts.target) : join(resolveDataDir(), 'stickers');

	let tagMap = null;
	if (opts.tagMapPath) {
		const fp = resolve(opts.tagMapPath);
		if (!existsSync(fp)) {
			console.error(JSON.stringify({ ok: false, error: `标签映射文件不存在: ${fp}` }));
			process.exitCode = 1;
			return;
		}
		tagMap = JSON.parse(readFileSync(fp, 'utf8'));
	}

	const store = new StickerPackStore({
		bundledDir: join(ROOT_DIR, 'assets', 'stickers'),
		userDir
	});

	if (!opts.apply) {
		console.log(JSON.stringify({
			ok: true,
			dryRun: true,
			sourceDir: srcDir,
			sourceExists: existsSync(srcDir),
			targetDir: userDir,
			tagMapEntries: tagMap ? Object.keys(tagMap).length : 0,
			currentStats: store.getStats(),
			hint: '添加 --apply 参数以正式导入本地表情包目录'
		}, null, 2));
		return;
	}

	const res = store.importFromDirectory(srcDir, { copyFiles: true, tagMap });
	console.log(JSON.stringify(res, null, 2));
	if (!res.ok) process.exitCode = 1;
}

main();
