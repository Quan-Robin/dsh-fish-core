#!/usr/bin/env node
/**
 * scripts/fishd.mjs —— 可选独立 24 小时仿生生活守护进程（与 DSH 插件共用同一 fish-core.db WAL 与 config.json）。
 *
 * 用法：
 *   node scripts/fishd.mjs --once
 *   node scripts/fishd.mjs --replay-day 2026-12-12 --seed 42
 *   node scripts/fishd.mjs --status
 *   node scripts/fishd.mjs --interval-min 15
 */
import { pathToFileURL } from 'node:url';
import { ensureMasterPerson, openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG, deepMerge, readConfigFile } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { dateKeyOf } from '../lib/models/router.js';

export function parseFishdArgs(argv = []) {
	const out = { mode: 'daemon', dayKey: dateKeyOf(), seed: 42, intervalMin: 15 };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--once') out.mode = 'once';
		else if (a === '--status') out.mode = 'status';
		else if (a === '--replay-day') {
			out.mode = 'replay';
			if (argv[i + 1] && !argv[i + 1].startsWith('--')) out.dayKey = argv[++i];
		} else if (a === '--seed' && argv[i + 1]) {
			out.seed = Number(argv[++i]) || 42;
		} else if (a === '--interval-min' && argv[i + 1]) {
			out.intervalMin = Math.max(1, Math.min(60, Number(argv[++i]) || 15));
		}
	}
	return out;
}

export async function runFishdCli(argv = process.argv.slice(2), { env = process.env } = {}) {
	const args = parseFishdArgs(argv);
	const fileCfg = readConfigFile(env);
	const cfg = deepMerge(DEFAULT_CONFIG, fileCfg.ok ? fileCfg.value : {});
	const db = (args.mode === 'replay' && !env.FISH_CORE_DATA_DIR)
		? openDatabase({ filePath: ':memory:' })
		: openDatabase({ env });
	ensureMasterPerson(db, Date.now(), { masterName: cfg.persona?.masterName, masterQqUin: cfg.qq?.masterQqUin });
	const affect = new AffectEngine(db);
	const life = new BiomimeticLifeEngine({ db, affectEngine: affect, getConfig: () => cfg });

	if (args.mode === 'status') {
		const st = life.status();
		db.close();
		return { ok: true, mode: 'status', ...st };
	}
	if (args.mode === 'replay') {
		const rep = life.replay({ dayKey: args.dayKey, seed: args.seed, stepMin: 15 });
		db.close();
		return { ok: true, mode: 'replay', ...rep };
	}
	if (args.mode === 'once') {
		const tick = life.tick({ dtMinutes: args.intervalMin, seed: args.seed });
		db.close();
		return { ok: true, mode: 'once', state: tick.state, competition: tick.competition, dmn: tick.dmn };
	}

	life.startLoop(args.intervalMin * 60_000);
	const shutdown = () => {
		life.stopLoop();
		try { db.close(); } catch { /* ignore */ }
		process.exit(0);
	};
	process.once('SIGINT', shutdown);
	process.once('SIGTERM', shutdown);
	return { ok: true, mode: 'daemon', intervalMin: args.intervalMin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const res = await runFishdCli(process.argv.slice(2));
	if (res.mode !== 'daemon') {
		console.log(JSON.stringify(res, null, 2));
	}
}
