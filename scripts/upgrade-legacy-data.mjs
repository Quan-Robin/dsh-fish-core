#!/usr/bin/env node
/**
 * upgrade-legacy-data.mjs —— 一键对本机存量 fish-core.db 运行全量最新特性升级与回填。
 *
 * 用法：
 *   node scripts/upgrade-legacy-data.mjs --dry-run   # 仅预览各表状态，不改库
 *   node scripts/upgrade-legacy-data.mjs --apply     # 自动备份 fish-core.db 后执行幂等全量升级
 *   node scripts/upgrade-legacy-data.mjs --apply --rebalance-tiers
 */
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openDatabase } from '../lib/memory/db.js';
import { resolveDataDir } from '../lib/host/config.js';
import { runLegacyDataUpgrade } from '../lib/memory/legacy-upgrade.js';
import { KurolaceReranker } from '../lib/retrieval/kurolace-reranker.js';

const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const rebalanceTiers = args.has('--rebalance-tiers');
const dataDir = resolveDataDir();
const dbPath = join(dataDir, 'fish-core.db');
const cfgPath = join(dataDir, 'config.json');

if (!existsSync(dbPath)) {
	console.error(JSON.stringify({ ok: false, error: `未找到数据库: ${dbPath}` }, null, 2));
	process.exit(1);
}

let config = {};
if (existsSync(cfgPath)) {
	try {
		config = JSON.parse(readFileSync(cfgPath, 'utf8'));
	} catch { /* ignore */ }
}

let backupPath = '';
if (apply) {
	backupPath = `${dbPath}.bak-${Math.floor(Date.now() / 1000)}`;
	copyFileSync(dbPath, backupPath);
}

const db = apply ? openDatabase({ filePath: dbPath }) : new DatabaseSync(dbPath, { readOnly: true });
const reranker = new KurolaceReranker({
	dataDir,
	config: config.reranker || {}
});

try {
	const result = await runLegacyDataUpgrade(db, {
		config,
		reranker,
		dryRun: !apply,
		rebalanceTiers
	});
	const stageBreakdown = db.prepare('SELECT relation_stage, COUNT(*) AS count FROM person GROUP BY relation_stage ORDER BY count DESC').all();
	console.log(JSON.stringify({
		ok: true,
		mode: apply ? 'applied' : 'dry_run',
		backupCreated: Boolean(backupPath),
		...result,
		stageBreakdown
	}, null, 2));
} finally {
	db.close();
}
