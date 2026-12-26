#!/usr/bin/env node
/**
 * diagnose-host.mjs —— 纯只读、零副作用宿主与记忆健康体检雷达。
 *
 * 铁律：
 * - 只读打开已有 SQLite 库（绝不新建、不写入、不删改任何文件、不发起网络请求）。
 * - 用法：node scripts/diagnose-host.mjs [--data-dir <dir>] [--json]
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveDataDir } from '../lib/host/config.js';

function parseArgs(argv) {
	let dataDir = '';
	let asJson = false;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--data-dir' && argv[i + 1]) {
			dataDir = String(argv[++i]);
		} else if (argv[i] === '--json') {
			asJson = true;
		}
	}
	return { dataDir: dataDir || resolveDataDir(), asJson };
}

function safeScalar(db, sql, params = [], fallback = 0) {
	try {
		const row = db.prepare(sql).get(...params);
		return row ? (Object.values(row)[0] ?? fallback) : fallback;
	} catch {
		return fallback;
	}
}

export function runReadOnlyDiagnosis(dataDir) {
	const dbPath = join(String(dataDir || ''), 'fish-core.db');
	const warnings = [];
	const report = {
		ok: true,
		readOnly: true,
		dataDir,
		dbPath,
		dbPresent: existsSync(dbPath),
		counts: {
			activeMemories: 0,
			vecIndexed: 0,
			vecCoveragePct: 0,
			insightsByState: {},
			pendingDreams: 0,
			cognitionV2: { rawBackreads: 0, peripheralTrials: 0, peripheralHits: 0 }
		},
		cacheHealth: { totalCalls: 0, avgCacheHitPct: null, cliffTurns: 0 },
		injectionAudit: { sampledTurns: 0, avgPromptToUserRatio: null },
		warnings
	};

	if (!report.dbPresent) {
		warnings.push('未发现 fish-core.db（尚未启用或目录不同），跳过数据库检查。');
		return report;
	}

	let db = null;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		const activeMemories = Number(safeScalar(db, "SELECT COUNT(*) FROM memory_atoms WHERE status = 'active'")) || 0;
		const genId = Number(safeScalar(db, 'SELECT generation_id FROM vec_meta WHERE id = 1', [], 1)) || 1;
		const vecIndexed = Number(safeScalar(db, "SELECT COUNT(*) FROM vec v JOIN memory_atoms m ON m.id = v.memory_id WHERE m.status = 'active' AND v.generation_id = ?", [genId])) || 0;
		const vecCoveragePct = activeMemories > 0 ? Number(((vecIndexed / activeMemories) * 100).toFixed(1)) : 100;

		const insightsByState = {};
		try {
			for (const r of db.prepare('SELECT state, COUNT(*) AS n FROM insight_nodes GROUP BY state').all()) {
				insightsByState[String(r.state || 'unknown')] = Number(r.n) || 0;
			}
		} catch { /* old schema */ }

		const pendingDreams = Number(safeScalar(db, "SELECT COUNT(*) FROM dream_proposals WHERE status = 'pending'")) || 0;
		let cognitionV2 = { rawBackreads: 0, peripheralTrials: 0, peripheralHits: 0 };
		try {
			const kvRow = db.prepare("SELECT value FROM kv WHERE key = 'cognition.v2.telemetry'").get();
			if (kvRow?.value) {
				const parsed = JSON.parse(kvRow.value);
				cognitionV2 = {
					rawBackreads: Number(parsed.rawBackreads) || 0,
					peripheralTrials: Number(parsed.peripheralTrials) || 0,
					peripheralHits: Number(parsed.peripheralHits) || 0
				};
			}
		} catch { /* ignore */ }

		report.counts = { activeMemories, vecIndexed, vecCoveragePct, insightsByState, pendingDreams, cognitionV2 };
		if (activeMemories >= 10 && vecCoveragePct < 60) {
			warnings.push(`向量索引覆盖率偏低 (${vecCoveragePct}%)，可检查本地 embedding 服务或触发存量回填。`);
		}
		if (pendingDreams >= 5) {
			warnings.push(`存在 ${pendingDreams} 条待审阅梦境提案，建议到面板确认或驳回。`);
		}

		// 缓存命中健康检查（若 usage_daily / turn_traces 存在）
		try {
			const cols = new Set(db.prepare('PRAGMA table_info(usage_daily)').all().map((c) => c.name));
			if (cols.has('cache_hit_tokens') && cols.has('prompt_tokens')) {
				const row = db.prepare('SELECT COUNT(*) AS n, SUM(cache_hit_tokens) AS hit, SUM(prompt_tokens) AS total FROM usage_daily').get();
				const total = Number(row?.total) || 0;
				const hit = Number(row?.hit) || 0;
				report.cacheHealth = {
					totalCalls: Number(row?.n) || 0,
					avgCacheHitPct: total > 0 ? Number(((hit / total) * 100).toFixed(1)) : null,
					cliffTurns: 0
				};
				if (total > 20_000 && report.cacheHealth.avgCacheHitPct !== null && report.cacheHealth.avgCacheHitPct < 50) {
					warnings.push(`累计缓存命中率偏低 (${report.cacheHealth.avgCacheHitPct}%)，排查是否频繁切换模型或变动静态前缀。`);
				}
			}
		} catch { /* ignore */ }

		// 注入占比审计（若 turn_traces 含相关列）
		try {
			const traceCols = new Set(db.prepare('PRAGMA table_info(turn_traces)').all().map((c) => c.name));
			if (traceCols.has('l2_bytes') && traceCols.has('user_text')) {
				const rows = db.prepare('SELECT l2_bytes, LENGTH(user_text) AS ulen FROM turn_traces ORDER BY created_at DESC LIMIT 30').all();
				if (rows.length > 0) {
					const ratios = rows.map((r) => (Number(r.l2_bytes) || 0) / Math.max(1, Number(r.ulen) || 1));
					const avgRatio = Number((ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(1));
					report.injectionAudit = { sampledTurns: rows.length, avgPromptToUserRatio: avgRatio };
					if (avgRatio > 12) {
						warnings.push(`最近动态注入字节/用户字数比偏高 (${avgRatio}x)，可检查 sessionDedupeTurns 与记忆预算。`);
					}
				}
			}
		} catch { /* ignore */ }
	} catch (err) {
		report.ok = false;
		warnings.push(`只读打开数据库失败: ${err?.message ?? err}`);
	} finally {
		try { db?.close(); } catch { /* ignore */ }
	}
	return report;
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('diagnose-host.mjs')) {
	const { dataDir, asJson } = parseArgs(process.argv.slice(2));
	const res = runReadOnlyDiagnosis(dataDir);
	if (asJson) {
		console.log(JSON.stringify(res, null, 2));
	} else {
		console.log(`[fish-core diagnose] readOnly=true dbPresent=${res.dbPresent} dataDir=${res.dataDir}`);
		console.log(`  activeMemories=${res.counts.activeMemories} vecCoverage=${res.counts.vecCoveragePct}% pendingDreams=${res.counts.pendingDreams}`);
		console.log(`  cognitionV2=${JSON.stringify(res.counts.cognitionV2)}`);
		console.log(`  cacheHealth=${JSON.stringify(res.cacheHealth)}`);
		console.log(`  warnings=${res.warnings.length ? res.warnings.join(' | ') : 'none'}`);
	}
}
