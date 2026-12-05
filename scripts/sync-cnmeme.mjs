#!/usr/bin/env node
/**
 * sync-cnmeme.mjs —— 从 cnmeme.wiki 公开 API 增量同步词库到本地 data/memes.db。
 * 移植自 MIT 开源项目 github:thawline/dsh-memewiki (UPSTREAM-MEMEWIKI-LICENSE.txt)。
 *
 * 用法：
 *   node scripts/sync-cnmeme.mjs                      # 增量更新（新增 + 站点更新时间晚于 built_at）
 *   node scripts/sync-cnmeme.mjs --no-existing        # 仅补全本地缺失词条，不动已有词条（默认面板模式）
 *   node scripts/sync-cnmeme.mjs --dry-run            # 只统计不写库
 *   node scripts/sync-cnmeme.mjs --db <path>          # 指定目标 memes.db 路径
 */
import { existsSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const API = 'https://cnmeme.wiki/api/v1/public/memes';

const argv = process.argv.slice(2);
const flags = new Set();
let customDb = '';
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === '--db' && i + 1 < argv.length) {
		customDb = argv[++i];
	} else {
		flags.add(argv[i]);
	}
}
const dbFile = customDb || join(ROOT_DIR, 'data', 'memes.db');
const dryRun = flags.has('--dry-run');
const noExisting = flags.has('--no-existing');

function decodeEntities(s) {
	return String(s)
		.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
		.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
		.replace(/&nbsp;/g, ' ')
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&');
}

function inlineText(html) {
	return decodeEntities(String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
		.replace(/\u00a0/g, ' ')
		.replace(/[ \t]+\n/g, '\n')
		.trim();
}

function blocksToText(html) {
	const out = [];
	const re = /<(p|ul|ol|blockquote|pre)[^>]*>([\s\S]*?)<\/\1>/gi;
	let m;
	while ((m = re.exec(html))) {
		const tag = m[1].toLowerCase();
		if (tag === 'ul' || tag === 'ol') {
			const items = [...m[2].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
				.map((x) => inlineText(x[1]).replace(/\s*\n\s*/g, ' ').trim())
				.filter(Boolean);
			if (items.length) out.push(items.map((t) => `- ${t}`).join('\n\n'));
		} else if (tag === 'blockquote') {
			const inner = blocksToText(m[2]) || inlineText(m[2]);
			if (inner) out.push(inner);
		} else {
			const text = inlineText(m[2]);
			if (text) out.push(text);
		}
	}
	return out.join('\n\n');
}

function splitSections(html) {
	const sections = [];
	const re = /<h2[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2|$)/gi;
	for (const m of String(html || '').matchAll(re)) {
		const title = inlineText(m[1]).trim();
		const content = blocksToText(m[2]).trim();
		if (title) sections.push({ title, content });
	}
	return sections;
}

function toRow(item) {
	const sections = splitSections(item.content_html);
	const pick = (name) => (sections.find((s) => s.title === name)?.content || '').trim();
	const other = sections
		.filter((s) => s.title !== '来源' && s.title !== '用法')
		.map((s) => (s.content ? `${s.title}\n${s.content}` : s.title))
		.join('\n\n');
	const str = (v) => (v == null ? '' : String(v));
	return {
		title: str(item.title).trim(),
		slug: str(item.slug).trim() || str(item.title).trim(),
		tags: Array.isArray(item.tags) ? item.tags.map(str).join('、') : str(item.tags),
		usage: pick('用法'),
		origin: pick('来源'),
		other,
		summary: str(item.summary),
		aliases: Array.isArray(item.aliases) ? item.aliases.map(str).join(',') : str(item.aliases),
		updated_at: str(item.updated_at)
	};
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(path, retries = 4) {
	for (let i = 0; i < retries; i++) {
		try {
			const res = await fetch(API + path, {
				headers: { 'user-agent': 'dsh-fish-core-memewiki-sync/1.0' },
				signal: AbortSignal.timeout(20_000)
			});
			if (res.status === 429 || res.status >= 500) {
				const delay = Math.min(15_000, 1500 * 2 ** i);
				console.log(`  HTTP ${res.status}，${(delay / 1000).toFixed(1)}s 后重试（${i + 1}/${retries}）`);
				await wait(delay);
				continue;
			}
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return await res.json();
		} catch (e) {
			if (i === retries - 1) throw e;
			await wait(1500 * (i + 1));
		}
	}
	throw new Error('重试次数用尽');
}

async function scanList() {
	const all = [];
	let offset = 0;
	let page = 0;
	const started = Date.now();
	for (;;) {
		const data = await fetchJson(`?limit=30&offset=${offset}`);
		const items = data.items || [];
		if (!items.length) break;
		for (const it of items) all.push({ slug: it.slug, title: it.title, updated_at: it.updated_at });
		offset += items.length;
		page += 1;
		if (page % 25 === 0) {
			console.log(`  已扫描 ${page} 页 / ${all.length} 条（${((Date.now() - started) / 1000).toFixed(0)}s）`);
		}
		if (!data.has_more) break;
		await wait(120);
	}
	return all;
}

const t0 = Date.now();
if (!existsSync(dbFile)) {
	console.error(`找不到词库：${dbFile}`);
	process.exit(1);
}

const db = new DatabaseSync(dbFile);
db.exec('PRAGMA busy_timeout = 8000');

const localRows = db.prepare('SELECT title, slug FROM memes').all();
const localTitles = new Set(localRows.map((r) => r.title));
const localSlugs = new Set(localRows.map((r) => r.slug));
const localCount = localRows.length;

let builtAt = '';
try {
	builtAt = String(db.prepare("SELECT value FROM meta WHERE key = 'built_at'").get()?.value || '');
} catch { /* meta 可选 */ }
const cutoff = builtAt ? Date.parse(builtAt.replace(' ', 'T')) : 0;

console.log(`本地词库 ${localCount} 条${builtAt ? `，上次构建 ${builtAt}` : ''}`);
console.log('扫描 cnmeme.wiki 公开词条列表…');
const remote = await scanList();
console.log(`站点公开词条 ${remote.length} 条`);

const toAdd = [];
const toUpdate = [];
for (const it of remote) {
	const exists = localTitles.has(it.title) || localSlugs.has(it.slug);
	if (!exists) {
		toAdd.push(it);
	} else if (!noExisting && cutoff && it.updated_at && Date.parse(it.updated_at) > cutoff) {
		toUpdate.push(it);
	}
}

console.log(`待新增 ${toAdd.length} 条，待更新 ${toUpdate.length} 条`);
if (!toAdd.length && !toUpdate.length) {
	console.log(`完成：${localCount} → ${localCount} 条（新增 0，更新 0）`);
	db.close();
	process.exit(0);
}

const targets = [...toAdd, ...toUpdate];
const details = [];
let failed = 0;
for (let i = 0; i < targets.length; i++) {
	const it = targets[i];
	try {
		const body = await fetchJson('/' + encodeURIComponent(it.slug));
		details.push(body && body.item && typeof body.item === 'object' ? body.item : body);
	} catch (e) {
		failed += 1;
		console.log(`  获取失败：${it.title}（${e.message}）`);
	}
	if ((i + 1) % 10 === 0) console.log(`  详情拉取 ${i + 1}/${targets.length}`);
	await wait(250);
}

if (dryRun) {
	console.log(`[dry-run] 新增=${toAdd.length}, 更新=${toUpdate.length}, 失败=${failed}`);
	db.close();
	process.exit(0);
}

const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000)
	.toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backupFile = join(dirname(dbFile), `memes.db.bak-${stamp}`);
copyFileSync(dbFile, backupFile);

let inserted = 0;
let updated = 0;

db.exec('BEGIN');
try {
	for (const item of details) {
		const row = toRow(item);
		if (!row.title) continue;
		const old = db.prepare('SELECT * FROM memes WHERE title = ?').get(row.title);
		if (!old) {
			db.prepare(
				'INSERT OR REPLACE INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?,?,?,?,?,?,?,?)'
			).run(row.title, row.slug, row.tags, row.usage, row.origin, row.other, row.summary, row.aliases);
			inserted += 1;
		} else {
			const merged = {
				slug: row.slug || old.slug,
				tags: row.tags || old.tags,
				usage: row.usage || old.usage,
				origin: row.origin || old.origin,
				other: row.other || old.other,
				summary: row.summary || old.summary,
				aliases: row.aliases || old.aliases || ''
			};
			const changed = ['slug', 'tags', 'usage', 'origin', 'other', 'summary', 'aliases']
				.some((k) => String(old[k] ?? '') !== String(merged[k] ?? ''));
			if (changed) {
				db.prepare('UPDATE memes SET slug=?, tags=?, usage=?, origin=?, other=?, summary=?, aliases=? WHERE title=?')
					.run(merged.slug, merged.tags, merged.usage, merged.origin, merged.other, merged.summary, merged.aliases, row.title);
				updated += 1;
			}
		}
	}
	const total = db.prepare('SELECT COUNT(*) AS n FROM memes').get().n;
	const nowStr = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000)
		.toISOString().replace('T', ' ').slice(0, 19);
	db.prepare("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)").run();
	db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('built_at', ?)").run(nowStr);
	db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('count', ?)").run(String(total));
	db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('source', ?)").run('cnmeme.wiki /api/v1/public/memes');
	db.exec('COMMIT');
	console.log(`完成：${localCount} → ${total} 条（新增 ${inserted}，更新 ${updated}${failed ? `，失败 ${failed}` : ''}）`);
	console.log(`备份：${backupFile} · 耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
} catch (e) {
	db.exec('ROLLBACK');
	console.error(`写库失败已回滚：${e?.message ?? e}`);
	process.exitCode = 1;
} finally {
	db.close();
}
