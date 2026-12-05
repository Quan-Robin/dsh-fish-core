/**
 * CLI：只读精选导入原 dsh-fish-soul 记忆、人设、世界书与防污染名单到 dsh-fish-core。
 * 用法：node scripts/import-fish-soul.mjs [--dry-run]
 */
import { DEFAULT_CONFIG, deepMerge, readConfigFile, saveConfigFile } from '../lib/host/config.js';
import { openDatabase } from '../lib/memory/db.js';
import { importFishSoulData } from '../lib/memory/import-fish-soul.js';
import { FishShield } from '../lib/channels/fish-shield.js';

const dryRun = process.argv.includes('--dry-run');
const db = openDatabase();
try {
	const fileCfg = readConfigFile();
	const cfg = deepMerge(DEFAULT_CONFIG, fileCfg.ok ? fileCfg.value : {});
	const shield = new FishShield({ db, getConfig: () => cfg });
	const report = importFishSoulData({
		targetDb: db,
		saveConfig: dryRun ? null : (patch) => saveConfigFile(patch),
		fishShield: shield,
		dryRun
	});
	console.log(JSON.stringify(report, null, 2));
} finally {
	db.close();
}
