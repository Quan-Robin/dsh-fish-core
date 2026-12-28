/**
 * dmn.js —— 默认模式网络（Default Mode Network，FBC-Loop C2）：
 * - 严格只在 idleMs > 90s 且无活跃任务/睡眠时蓄能，借鉴 Generative Agents 以近期高显著性加速反思触发；
 * - 蓄满后仅在主人私域（user:master + private）执行双锚点（近锚 + >=3天远锚，复用 2-hop 阻尼 PPR）建构性重组；
 * - 默认完全零 LLM，可选每日至多 1 次 Flash 润色（失败自动回退模板）；
 * - 所有基于记忆的衍生念头绑定 source_atom_ids_json，源记忆删除/失效时可精确级联吊销。
 */
import { recordNocturnalThought } from '../persona/inner-life.js';
import { getRecentPeakSalience } from '../cognition/synaptic-tag.js';
import { expandDistantPprCandidates } from '../memory/graph.js';
import { listDistantRollupAnchors } from '../memory/rollups.js';
import { extractCues } from '../retrieval/segment.js';
import { getKv, setKv } from '../memory/db.js';
import { dateKeyOf } from '../models/router.js';
import { DURABLE_ATOM_SQL } from '../memory/projection.js';

const DAY = 86_400_000;

function trimCue(text, maxLen = 28) {
	return String(text || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function findDistantSharedCueAtom(db, { cueText, excludeId = '', minAgeMs = 3 * DAY, now = Date.now() }) {
	const cues = new Set(extractCues(cueText, 8).filter((c) => c && c.length >= 2));
	if (cues.size === 0) return null;
	try {
		const olds = db.prepare(`
			SELECT id, content, keywords, created_at
			FROM memory_atoms m
			WHERE owner_id = 'user:master' AND scope = 'private' AND group_id = ''
				AND status = 'active' AND valid_from <= ? AND ${DURABLE_ATOM_SQL}
				AND created_at <= ? AND id <> ?
			ORDER BY importance DESC, created_at DESC
			LIMIT 40
		`).all(now, now - minAgeMs, excludeId || '');
		let best = null;
		let bestHits = 0;
		for (const row of olds) {
			const rowCues = extractCues(`${row.keywords || ''} ${row.content || ''}`, 10);
			let hits = 0;
			let matched = '';
			for (const rc of rowCues) {
				if (cues.has(rc)) {
					hits += 1;
					if (!matched) matched = rc;
				}
			}
			if (hits > bestHits) {
				bestHits = hits;
				best = { ...row, bridgeReason: `shared_cue:${matched}`, hop: 0 };
			}
		}
		return bestHits > 0 ? best : null;
	} catch {
		return null;
	}
}

export function stepDmn({
	db = null,
	prevCharge = 0,
	idleMs = 0,
	hasActiveTask = false,
	isAsleep = false,
	dtMinutes = 15,
	hour = 14,
	now = Date.now(),
	recentSalience = null,
	config = {},
	polishFn = null
} = {}) {
	if (isAsleep || hasActiveTask || Number(idleMs) <= 90_000) {
		return {
			charge: Number(Math.max(0, Number(prevCharge) || 0).toFixed(4)),
			fired: false,
			reason: isAsleep ? 'asleep' : (hasActiveTask ? 'active_task' : 'not_idle_90s'),
			thought: ''
		};
	}

	const peakSalience = recentSalience !== null && recentSalience !== undefined
		? Math.max(0, Math.min(1, Number(recentSalience) || 0))
		: (db ? getRecentPeakSalience(db, { ownerId: 'user:master', scope: 'private', groupId: '', now }) : 0);
	const impBoost = Math.max(0, Math.min(1.2, Number(config?.dmnImportanceBoost ?? 0.45)));
	const baseGain = (Math.max(1, Number(dtMinutes) || 15) / 60) * 1.15;
	const gain = Math.min(0.85, baseGain * (1 + impBoost * peakSalience));
	const nextCharge = Number(prevCharge || 0) + gain;
	if (nextCharge < 1.0) {
		return {
			charge: Number(nextCharge.toFixed(4)),
			fired: false,
			reason: 'charging',
			thought: '',
			peakSalience
		};
	}

	let fromAtom = false;
	let anchorA = null;
	let anchorB = null;
	let bridgeReason = '';
	let anchorSpanDays = 0;
	const sourceAtomIds = [];

	if (db) {
		try {
			const loop = db.prepare(`
				SELECT id, topic, detail FROM open_loops
				WHERE owner_id = 'user:master' AND scope = 'private' AND group_id = '' AND status = 'open'
				ORDER BY updated_at DESC LIMIT 1
			`).get();
			if (loop?.topic) {
				anchorA = { kind: 'open_loop', id: loop.id, text: trimCue(loop.topic, 32), rawText: `${loop.topic} ${loop.detail || ''}`, createdAt: now };
			} else {
				let capturedAtom = null;
				try {
					capturedAtom = db.prepare(`
						SELECT m.id, m.content, m.keywords, m.created_at
						FROM memory_capture_ledger c
						JOIN memory_atoms m ON m.id = c.captured_by_atom_id
						WHERE c.owner_id = 'user:master' AND c.scope = 'private' AND c.group_id = '' AND c.status = 'active'
							AND m.owner_id = c.owner_id AND m.scope = c.scope AND m.group_id = c.group_id
							AND m.status = 'active' AND m.valid_from <= ? AND ${DURABLE_ATOM_SQL}
						ORDER BY c.created_at DESC LIMIT 1
					`).get(now);
				} catch { /* ignore */ }
				const mem = capturedAtom || db.prepare(`
					SELECT id, content, keywords, created_at FROM memory_atoms m
					WHERE owner_id = 'user:master' AND scope = 'private' AND group_id = ''
						AND status = 'active' AND valid_from <= ? AND ${DURABLE_ATOM_SQL}
					ORDER BY updated_at DESC LIMIT 1
				`).get(now);
				if (mem?.id) {
					fromAtom = true;
					anchorA = { kind: 'memory_atom', id: mem.id, text: trimCue(mem.content, 32), rawText: `${mem.keywords || ''} ${mem.content || ''}`, createdAt: Number(mem.created_at) || now };
					sourceAtomIds.push(mem.id);
				}
			}

			if (anchorA) {
				if (anchorA.kind === 'memory_atom') {
					const pprHits = expandDistantPprCandidates(db, {
						seedAtomId: anchorA.id,
						ownerId: 'user:master',
						scope: 'private',
						groupId: '',
						minAgeMs: 3 * DAY,
						limit: 4,
						now
					});
					const find = db.prepare(`SELECT * FROM memory_atoms m WHERE id = ? AND owner_id = 'user:master'
						AND scope = 'private' AND group_id = '' AND status = 'active' AND valid_from <= ? AND ${DURABLE_ATOM_SQL}`);
					const hit = pprHits.find(h => trimCue(h.content, 24) !== trimCue(anchorA.text, 24) && find.get(h.id, now));
					if (hit) {
						anchorB = { kind: 'memory_atom', id: hit.id, text: trimCue(hit.content, 24), createdAt: hit.created_at };
						bridgeReason = `ppr_${hit.hop}hop:${hit.bridgeReason}`;
						sourceAtomIds.push(hit.id);
					}
				}
				if (!anchorB) {
					const cueHit = findDistantSharedCueAtom(db, {
						cueText: anchorA.rawText || anchorA.text,
						excludeId: anchorA.kind === 'memory_atom' ? anchorA.id : '',
						minAgeMs: 3 * DAY,
						now
					});
					if (cueHit && trimCue(cueHit.content, 24) !== trimCue(anchorA.text, 24)) {
						anchorB = { kind: 'memory_atom', id: cueHit.id, text: trimCue(cueHit.content, 24), createdAt: Number(cueHit.created_at) || now };
						bridgeReason = cueHit.bridgeReason;
						sourceAtomIds.push(cueHit.id);
					}
				}
				if (!anchorB) {
					const aCues = new Set(extractCues(anchorA.rawText || anchorA.text, 8).filter((c) => c && c.length >= 2));
					if (aCues.size > 0) {
						const rollups = listDistantRollupAnchors(db, { ownerId: 'user:master', minAgeDays: 3, limit: 6, now });
						for (const r of rollups) {
							if (!r?.summary || trimCue(r.summary, 24) === trimCue(anchorA.text, 24)) continue;
							const matched = extractCues(r.summary, 10).find((c) => aCues.has(c));
							if (matched) {
								anchorB = { kind: 'episode_rollup', id: r.id, text: trimCue(r.summary, 24), createdAt: Number(r.createdAt) || now };
								bridgeReason = `rollup_cue:${matched}`;
								// episode_rollup 不是 memory_atoms ID，不写入 sourceAtomIds，避免读时误吊销。
								break;
							}
						}
					}
				}
				if (anchorB) {
					anchorSpanDays = Number(Math.max(0, (now - Number(anchorB.createdAt || now)) / DAY).toFixed(1));
				}
			}
		} catch { /* ignore */ }
	}

	const seedCue = anchorA?.text || '';
	const dualAnchor = Boolean(anchorA && anchorB);
	let thought = dualAnchor
		? `发呆走神时把「${anchorA.text}」和前阵子的「${anchorB.text}」串到一块去了，改天顺嘴提半句`
		: (seedCue
			? `发呆走神时又顺带想起了「${seedCue}」，改天找个顺嘴的时机问一句`
			: '放空发呆了一会儿，突然意识到最近熬夜比想象中多');

	// 可选每日至多 N 次轻量 Flash 润色（默认 dmnFlashPolishDailyCap = 0，完全零 LLM）
	const polishCap = Math.max(0, Math.floor(Number(config?.dmnFlashPolishDailyCap) || 0));
	if (db && dualAnchor && polishCap >= 1 && typeof polishFn === 'function') {
		try {
			const dk = dateKeyOf(now);
			const qKey = `dmn.polish_count.${dk}`;
			const used = Number(getKv(db, qKey, 0)) || 0;
			if (used < polishCap) {
				const polished = polishFn({ anchorA: anchorA.text, anchorB: anchorB.text, bridgeReason, draft: thought });
				if (typeof polished === 'string' && polished.trim()) {
					thought = polished.trim().slice(0, 120);
					setKv(db, qKey, used + 1, now);
				}
			}
		} catch { /* 润色失败自动回退零 LLM 模板 */ }
	}

	const uniqueSourceIds = [...new Set(sourceAtomIds.filter(Boolean))];
	let thoughtId = '';
	// 联想不代表用户承诺：不凭普通事实新建挂念，也不因重复想起而推迟已有截止时间。
	if (db) {
		// 日摘可能由多条原话拼成，private_thoughts 只能追踪原子，不能持久化不可级联的远锚。
		const shouldSaveDual = dualAnchor && anchorB.kind === 'memory_atom' && uniqueSourceIds.length > 0;
		const shouldSaveNight = !dualAnchor && !fromAtom && (hour >= 22 || hour < 5);
		if (shouldSaveDual || shouldSaveNight) {
			try {
				let dup = false;
				if (shouldSaveDual) {
					const recent = db.prepare(`
						SELECT content FROM private_thoughts
						WHERE status = 'active' AND owner_id = 'user:master' AND created_at >= ?
						ORDER BY created_at DESC LIMIT 8
					`).all(now - 6 * 3_600_000);
					dup = recent.some((r) => String(r.content || '') === thought);
				}
				if (!dup) {
					const saved = recordNocturnalThought(db, {
						kind: dualAnchor ? 'dmn_dual' : 'dmn_wander',
						content: thought,
						ownerId: 'user:master',
						scope: 'private',
						sourceAtomIds: uniqueSourceIds,
						now
					});
					thoughtId = saved?.id || '';
				}
			} catch { /* ignore */ }
		}
	}

	return {
		charge: 0,
		fired: true,
		reason: 'dmn_triggered',
		thought,
		seedCue,
		anchorA: anchorA ? { kind: anchorA.kind, id: anchorA.id } : null,
		anchorB: anchorB ? { kind: anchorB.kind, id: anchorB.id } : null,
		dualAnchor,
		bridgeReason,
		anchorSpanDays,
		sourceAtomIds: uniqueSourceIds,
		thoughtId,
		peakSalience
	};
}
