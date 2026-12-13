/**
 * keepsake.js —— 基于真实数据库事实的关系里程碑编年与 SVG/HTML 明信片导出（零记忆编造）。
 *
 * 严格约束：所有条目标题、情绪心情、阶段与聊天计数全部直接读取 SQLite 真实记录；
 * 若记录稀疏，诚实呈现当前进度而绝不填充虚拟往事。
 */
import { getKv } from '../memory/db.js';
import { computeMoodPct } from '../affect/engine.js';
import { getStageMeta, normalizeRelationRole, RELATION_ROLES } from '../affect/relations.js';

function escXml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

function clipText(str, maxLen = 36) {
	const chars = [...String(str ?? '').replace(/\s+/g, ' ').trim()];
	if (chars.length <= maxLen) return chars.join('');
	return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

function formatDateYmd(ts) {
	const d = new Date(ts);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

export function buildRelationshipChronicle(db, sharedSpace, {
	ownerId = 'user:master',
	days = 7,
	personaName = '小鱼',
	masterName = '你',
	now = Date.now()
} = {}) {
	const owner = String(ownerId || 'user:master');
	const windowDays = Math.max(1, Math.min(90, Math.floor(Number(days) || 7)));
	const sinceTs = now - windowDays * 86_400_000;

	const rel = db.prepare('SELECT stage, affinity, trust, tension, behavior_params_json FROM relation_ledger WHERE owner_id = ?').get(owner);
	let params = {};
	try { params = JSON.parse(rel?.behavior_params_json || '{}'); } catch { params = {}; }
	const stageId = String(rel?.stage || 'acquaintance');
	const stageMeta = getStageMeta(stageId);
	const roleId = normalizeRelationRole(params?.role || '');
	const roleObj = RELATION_ROLES.find((r) => r.id === roleId);

	const affKv = getKv(db, `affect.person.${owner}`, null);
	const moodPct = Number.isFinite(Number(affKv?.moodPct))
		? Math.round(Number(affKv.moodPct))
		: computeMoodPct({ valence: Number(affKv?.valence ?? 0.25), arousal: Number(affKv?.arousal ?? 0.4) });

	const allArtifacts = sharedSpace?.listArtifacts?.({ ownerId: owner, limit: 30 }) ?? [];
	const windowArtifacts = allArtifacts.filter((a) => Number(a.created_at || 0) >= sinceTs);
	const featuredArtifacts = (windowArtifacts.length > 0 ? windowArtifacts : allArtifacts).slice(0, 4);

	const insideJokes = sharedSpace?.listInsideJokes?.({ ownerId: owner, limit: 12 }) ?? [];
	const coplayTotalRow = db.prepare('SELECT COUNT(*) AS cnt FROM coplay_sessions WHERE owner_id = ?').get(owner);
	const turnCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM event_ledger WHERE owner_id = ? AND created_at >= ?').get(owner, sinceTs);

	const turnCount = Number(turnCountRow?.cnt || 0);
	const coplayCount = Number(coplayTotalRow?.cnt || 0);
	const isSparse = allArtifacts.length === 0 && insideJokes.length === 0 && turnCount === 0;

	const summaryLine = isSparse
		? '这本手账刚刚翻开第一页，目前还没有记录下的对话或共同物件，之后每一次聊天、共听或玩一局小游戏都会真实留在这里。'
		: `近 ${windowDays} 天记录到 ${turnCount} 条对话、累计 ${allArtifacts.length} 件共享物件、${insideJokes.length} 个专属暗号与 ${coplayCount} 次共玩。`;

	return {
		ownerId: owner,
		personaName: String(personaName || '小鱼'),
		masterName: String(masterName || '你'),
		days: windowDays,
		generatedAt: now,
		dateLabel: formatDateYmd(now),
		stageId,
		stageLabel: stageMeta?.label || stageId,
		roleLabel: roleObj?.label || '朋友',
		moodPct,
		affinityPct: Math.round(Math.max(0, Math.min(1, Number(rel?.affinity ?? 0.4))) * 100),
		trustPct: Math.round(Math.max(0, Math.min(1, Number(rel?.trust ?? 0.5))) * 100),
		turnCount,
		coplayCount,
		totalArtifacts: allArtifacts.length,
		totalJokes: insideJokes.length,
		artifacts: featuredArtifacts.map((a) => ({
			id: a.id,
			kind: a.kind,
			title: String(a.title || ''),
			detail: String(a.detail || ''),
			createdAt: Number(a.created_at || 0)
		})),
		insideJokes: insideJokes.slice(0, 5).map((j) => ({
			id: j.id,
			phrase: String(j.phrase || ''),
			meaning: String(j.meaning || '')
		})),
		isSparse,
		summaryLine
	};
}

export function renderKeepsakeCardSvg(chronicle) {
	const c = chronicle || {};
	const width = 720;
	const height = 440;
	const jokes = Array.isArray(c.insideJokes) ? c.insideJokes.slice(0, 4) : [];
	const artifacts = Array.isArray(c.artifacts) ? c.artifacts.slice(0, 4) : [];

	const jokeSvg = jokes.length === 0
		? `<text x="42" y="218" fill="#8aa6c9" font-size="12">尚未收录专属暗号</text>`
		: jokes.map((j, idx) => {
			const x = 42 + idx * 158;
			const label = escXml(clipText(j.phrase, 10));
			return `<g transform="translate(${x}, 200)">
  <rect width="148" height="28" rx="14" fill="rgba(56,189,248,0.16)" stroke="rgba(125,211,252,0.45)" />
  <text x="12" y="18" fill="#e0f2fe" font-size="12">「${label}」</text>
</g>`;
		}).join('\n');

	const artifactSvg = artifacts.length === 0
		? `<text x="42" y="294" fill="#8aa6c9" font-size="13">${escXml(clipText(c.summaryLine || '暂无真实手账记录', 46))}</text>`
		: artifacts.map((a, idx) => {
			const y = 276 + idx * 28;
			const line = escXml(clipText(`[${a.kind}] ${a.title}${a.detail ? ' · ' + a.detail : ''}`, 48));
			return `<g transform="translate(42, ${y})">
  <circle cx="5" cy="-4" r="3" fill="#60a5fa" />
  <text x="16" y="0" fill="#dbeafe" font-size="12.5">${line}</text>
</g>`;
		}).join('\n');

	return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <linearGradient id="seaGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0f1f3a" />
      <stop offset="55%" stop-color="#132a4f" />
      <stop offset="100%" stop-color="#0b1528" />
    </linearGradient>
    <linearGradient id="accentGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#38bdf8" />
      <stop offset="100%" stop-color="#818cf8" />
    </linearGradient>
  </defs>
  <rect width="${width}" height="${height}" rx="20" fill="url(#seaGrad)" />
  <rect x="16" y="16" width="${width - 32}" height="${height - 32}" rx="16" fill="none" stroke="rgba(147,197,253,0.28)" stroke-width="1.2" />
  <circle cx="645" cy="76" r="64" fill="rgba(56,189,248,0.08)" />
  <text x="42" y="58" fill="#f8fafc" font-size="22" font-weight="700">${escXml(c.personaName || '小鱼')} × ${escXml(c.masterName || '你')} · 记忆手账明信片</text>
  <text x="42" y="84" fill="#93c5fd" font-size="13">近 ${Number(c.days || 7)} 天真实轨迹 · ${escXml(c.dateLabel || '')}</text>
  <rect x="42" y="104" width="636" height="58" rx="12" fill="rgba(15,23,42,0.52)" stroke="rgba(148,163,184,0.2)" />
  <text x="60" y="128" fill="#9fb7d6" font-size="12">关系阶段</text>
  <text x="60" y="148" fill="#f8fafc" font-size="15" font-weight="600">${escXml(c.stageLabel || '熟人')} · ${escXml(c.roleLabel || '朋友')}</text>
  <text x="275" y="128" fill="#9fb7d6" font-size="12">此刻心情</text>
  <text x="275" y="148" fill="#7dd3fc" font-size="15" font-weight="600">${Number(c.moodPct ?? 62)}%</text>
  <text x="415" y="128" fill="#9fb7d6" font-size="12">近窗对话</text>
  <text x="415" y="148" fill="#f8fafc" font-size="15" font-weight="600">${Number(c.turnCount || 0)} 条</text>
  <text x="535" y="128" fill="#9fb7d6" font-size="12">共玩 / 物件</text>
  <text x="535" y="148" fill="#f8fafc" font-size="15" font-weight="600">${Number(c.coplayCount || 0)} 局 / ${Number(c.totalArtifacts || 0)} 件</text>
  <text x="42" y="188" fill="#93c5fd" font-size="12.5" font-weight="600">专属暗号</text>
  ${jokeSvg}
  <text x="42" y="254" fill="#93c5fd" font-size="12.5" font-weight="600">近期真实足迹</text>
  ${artifactSvg}
  <rect x="42" y="388" width="636" height="3" rx="1.5" fill="url(#accentGrad)" opacity="0.7" />
  <text x="42" y="408" fill="#7e97b8" font-size="11.5">dsh-fish-core · 所有记录均来自真实数据库，绝不虚构往事</text>
</svg>`;
}

export function renderKeepsakeCardHtml(chronicle, { apiBase = '/api/plugins/fish-core' } = {}) {
	const svg = renderKeepsakeCardSvg(chronicle);
	const safeApi = String(apiBase || '/api/plugins/fish-core').replace(/\/+$/, '');
	const safeTitle = `${chronicle?.personaName || '小鱼'} × ${chronicle?.masterName || '你'} · 记忆明信片`;
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escXml(safeTitle)}</title>
<style>
  body { margin: 0; padding: 24px 16px; background: #09101d; color: #e2e8f0; font-family: "Segoe UI", "Microsoft YaHei", sans-serif; display: flex; flex-direction: column; align-items: center; gap: 16px; }
  .card-wrap { width: min(740px, 100%); background: #0d182b; border: 1px solid rgba(125,211,252,0.22); border-radius: 22px; padding: 14px; box-shadow: 0 20px 48px rgba(0,0,0,0.45); }
  svg { width: 100%; height: auto; display: block; border-radius: 16px; }
  .bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; justify-content: center; }
  .btn { appearance: none; border: 1px solid rgba(125,211,252,0.35); background: rgba(37,99,235,0.25); color: #e0f2fe; border-radius: 10px; padding: 8px 14px; font-size: 13px; text-decoration: none; cursor: pointer; }
  .sticker { width: 42px; height: 42px; border-radius: 999px; border: 1px solid rgba(125,211,252,0.35); }
</style>
</head>
<body>
  <div class="bar">
    <img class="sticker" src="${escXml(safeApi)}/stickers/image/whale-happy" alt="小鱼" />
    <strong>${escXml(safeTitle)}</strong>
    <a class="btn" href="${escXml(safeApi)}/shared/chronicle/card?format=svg&days=${Number(chronicle?.days || 7)}" download="fish-keepsake-${escXml(chronicle?.dateLabel || 'card')}.svg">下载 SVG 明信片</a>
    <button class="btn" type="button" onclick="window.print()">打印 / 存为 PDF</button>
  </div>
  <div class="card-wrap">${svg}</div>
</body>
</html>`;
}
