/**
 * peripheral-probe.js —— FBC-Loop 2.0 模块 3：绕过主阈值的外围试接通道。
 *
 * 原则（受 B03 repeat_main_cut 定理与 B02 k > d 留存窗约束启发，独立实现）：
 * - 主召回通道（hybridRecall + Kurolace fpGate）与外围试接槽完全解耦，避免用主问题原阈值把外围线索 100% 抹除。
 * - 首版严格限定私聊（scope === 'private'），且严禁纯随机抽取；候选仅来自：
 *   1) 活跃且通过溯源存活检查的 DMN private_thoughts（status = 'active', used_count < 2）
 *   2) 未入选主召回池、处于 tagTtlHours 留存窗内的突触标记原子（memory_synaptic_tags）
 * - absent-site 安全：候选源原子或目标洞察失效/撤回时静默跳过，绝不改写状态。
 */
import { getKv, setKv } from '../memory/db.js';
import { isLiveAtom } from '../memory/store.js';
import { mayProject } from '../memory/projection.js';
import { tokenizeForBm25 } from '../retrieval/segment.js';
import { hasPolarityTension, reopenInsight } from './assumption-reopen.js';
import { computeBridgeScore } from './synaptic-tag.js';

const PERIPHERAL_STATE_KV = 'cognition.v2.peripheral_state';
const HOUR_MS = 3_600_000;
const DEFAULT_COOLDOWN_MS = 20 * 60_000;

function overlapRatio(textA = '', textB = '') {
	const tA = new Set(tokenizeForBm25(String(textA ?? '')).map((t) => t.term).filter((x) => x.length >= 2));
	const tB = new Set(tokenizeForBm25(String(textB ?? '')).map((t) => t.term).filter((x) => x.length >= 2));
	if (tA.size === 0 || tB.size === 0) return 0;
	let hit = 0;
	for (const t of tA) {
		if (tB.has(t)) hit += 1;
	}
	return hit / Math.min(tA.size, tB.size);
}

/**
 * 局部兼容性评分 J(candidate, activeInsights, openLoops, currentText)（零额外 LLM 调用）。
 */
export function scoreLocalCompatibility(db, {
	candidateText = '',
	candidateAtom = null,
	activeInsights = [],
	openLoops = [],
	currentText = '',
	ownerId = 'user:master',
	scope = 'private',
	groupId = ''
} = {}) {
	const text = String(candidateText ?? '').trim();
	if (!text) return { score: 0, matchedInsight: null, matchedLoop: null, reason: 'empty', tension: false };

	let bestInsight = null;
	let bestInsightScore = 0;
	let bestInsightTension = false;
	for (const ins of (Array.isArray(activeInsights) ? activeInsights : [])) {
		if (!ins || Number(ins.refuted) === 1 || ins.state !== 'assumed') continue;
		const tRes = hasPolarityTension(ins.statement, text);
		const ov = overlapRatio(ins.statement, text);
		// 撞上旧假设的极性张力或限定词偏移获得高优先级（可直接触发重审）
		const score = tRes.tension ? Math.min(1, 0.62 + ov * 0.38) : ov * 0.72;
		if (score > bestInsightScore) {
			bestInsightScore = score;
			bestInsight = ins;
			bestInsightTension = tRes.tension;
		}
	}

	let bestLoop = null;
	let bestLoopScore = 0;
	for (const lp of (Array.isArray(openLoops) ? openLoops : [])) {
		if (!lp || (lp.status && lp.status !== 'open')) continue;
		const lpText = `${lp.topic || ''} ${lp.detail || ''}`.trim();
		const ov = overlapRatio(lpText, text);
		const curOv = currentText ? overlapRatio(lpText, currentText) : 0;
		const score = Math.min(1, ov * 0.78 + curOv * 0.22);
		if (score > bestLoopScore) {
			bestLoopScore = score;
			bestLoop = lp;
		}
	}

	let bridgeScore = 0;
	if (candidateAtom && currentText) {
		try {
			const br = computeBridgeScore(db, {
				tagAtom: candidateAtom,
				triggerAtom: { id: '__cur__', owner_id: ownerId, scope, group_id: groupId, content: currentText, keywords: '' },
				ownerId,
				scope,
				groupId
			});
			bridgeScore = Number(br?.score) || 0;
		} catch {
			bridgeScore = 0;
		}
	}

	const curOverlap = currentText ? overlapRatio(text, currentText) : 0;
	const cueScore = Math.max(curOverlap * 0.85, bridgeScore);

	if (bestInsightTension && bestInsightScore >= bestLoopScore && bestInsightScore >= cueScore) {
		return {
			score: Number(bestInsightScore.toFixed(4)),
			matchedInsight: bestInsight,
			matchedLoop: null,
			reason: 'insight_tension',
			tension: true
		};
	}
	if (bestLoop && bestLoopScore >= cueScore && bestLoopScore >= bestInsightScore) {
		return {
			score: Number(bestLoopScore.toFixed(4)),
			matchedInsight: null,
			matchedLoop: bestLoop,
			reason: 'open_loop_bridge',
			tension: false
		};
	}
	return {
		score: Number(Math.max(cueScore, bestInsightScore).toFixed(4)),
		matchedInsight: bestInsightTension ? bestInsight : null,
		matchedLoop: null,
		reason: cueScore >= bestInsightScore ? 'cue_bridge' : 'insight_overlap',
		tension: false
	};
}

function loadLiveCandidates(db, { ownerId, recalledIds, tagTtlHours, now }) {
	const excluded = new Set(Array.isArray(recalledIds) ? recalledIds.map(String) : []);
	const candidates = [];

	// 1) DMN private_thoughts（严格校验 source_atom_ids_json 全部存活，防 absent_site 鬼影）
	try {
		const thoughts = db.prepare(`
			SELECT id, kind, content, source_atom_ids_json, used_count, created_at
			FROM private_thoughts
			WHERE status = 'active' AND owner_id = ? AND scope = 'private' AND used_count < 2
			ORDER BY created_at DESC LIMIT 6
		`).all(String(ownerId));
		for (const th of thoughts) {
			let srcIds = [];
			try {
				const parsed = JSON.parse(String(th.source_atom_ids_json || '[]'));
				if (Array.isArray(parsed)) srcIds = parsed;
			} catch { continue; }
			let allLive = true;
			let firstAtom = null;
			for (const aid of srcIds) {
				const atom = db.prepare('SELECT * FROM memory_atoms WHERE id = ?').get(String(aid));
				if (!atom || atom.owner_id !== String(ownerId) || atom.scope !== 'private' || atom.group_id || !mayProject(atom) || !isLiveAtom(db, atom, { now })) {
					allLive = false;
					break;
				}
				if (!firstAtom) firstAtom = atom;
			}
			if (!allLive) continue;
			candidates.push({
				kind: 'dmn_thought',
				id: th.id,
				text: String(th.content || '').trim(),
				atom: firstAtom
			});
		}
	} catch { /* table or column absent */ }

	// 2) 窗口内未进入主召回池的突触标记原子（严格 k > d 留存窗）
	try {
		const ttlMs = Math.max(1, Number(tagTtlHours) || 6) * HOUR_MS;
		const rows = db.prepare(`
			SELECT t.id AS tag_id, t.atom_id, t.created_at AS tag_created_at, t.expires_at, t.salience, m.*
			FROM memory_synaptic_tags t
			JOIN memory_atoms m ON m.id = t.atom_id
			WHERE t.owner_id = ? AND t.scope = 'private' AND t.group_id = ''
				AND t.status IN ('tagged', 'captured')
				AND t.created_at >= ? AND t.expires_at >= ?
			ORDER BY t.salience DESC, t.created_at DESC
			LIMIT 12
		`).all(String(ownerId), now - ttlMs, now);
		for (const row of rows) {
			if (excluded.has(String(row.atom_id))) continue;
			if (row.owner_id !== String(ownerId) || row.scope !== 'private' || row.group_id || !mayProject(row) || !isLiveAtom(db, row, { now })) continue;
			candidates.push({
				kind: 'synaptic_tag',
				id: String(row.atom_id),
				tagId: String(row.tag_id),
				text: String(row.content || '').trim(),
				atom: row
			});
		}
	} catch { /* table absent */ }

	return candidates;
}

function readPeripheralState(db, ownerId) {
	try {
		const all = getKv(db, PERIPHERAL_STATE_KV, {}) || {};
		const st = all[String(ownerId)] || {};
		return {
			turnSeq: Number(st.turnSeq) || 0,
			lastHitTurn: Number(st.lastHitTurn) || -999,
			lastHitAt: Number(st.lastHitAt) || 0
		};
	} catch {
		return { turnSeq: 0, lastHitTurn: -999, lastHitAt: 0 };
	}
}

function writePeripheralState(db, ownerId, next, now) {
	try {
		const all = getKv(db, PERIPHERAL_STATE_KV, {}) || {};
		all[String(ownerId)] = next;
		setKv(db, PERIPHERAL_STATE_KV, all, now);
	} catch { /* ignore */ }
}

/**
 * 执行外围试接（绕过主 query fpGate）。
 * 返回：{ tried, hit, action, score, reason, hint, reopenedInsightId, candidateId }
 */
export function probePeripheralCandidate(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	userText = '',
	recalledIds = [],
	activeInsights = [],
	openLoops = [],
	allowTrial = true,
	onAccept = null,
	minCompat = 0.58,
	cooldownTurns = 6,
	cooldownMs = DEFAULT_COOLDOWN_MS,
	tagTtlHours = 6,
	now = Date.now()
} = {}) {
	if (!db) return { tried: false, hit: false, action: 'none', score: 0, reason: 'no_db', hint: '' };
	if (scope !== 'private' || String(groupId || '') !== '') {
		return { tried: false, hit: false, action: 'none', score: 0, reason: 'group_disabled', hint: '' };
	}
	if (!allowTrial) {
		return { tried: false, hit: false, action: 'none', score: 0, reason: 'suppressed', hint: '' };
	}

	const st = readPeripheralState(db, ownerId);
	const nextTurn = st.turnSeq + 1;
	// 桌面端只预选，等宿主提交本条输入才消费轮次和候选。其他入口保持同步。
	const commit = onAccept || (fn => fn());
	let admittedTurn = nextTurn;
	commit(() => {
		const current = onAccept ? readPeripheralState(db, ownerId) : st;
		admittedTurn = current.turnSeq + 1;
		writePeripheralState(db, ownerId, { ...current, turnSeq: admittedTurn }, now);
	});

	const candidates = loadLiveCandidates(db, { ownerId, recalledIds, tagTtlHours, now });
	if (candidates.length === 0) {
		return { tried: false, hit: false, action: 'none', score: 0, reason: 'no_candidates', hint: '' };
	}

	const threshold = Math.max(0.35, Math.min(0.95, Number(minCompat) || 0.58));
	let best = null;
	for (const cand of candidates) {
		const res = scoreLocalCompatibility(db, {
			candidateText: cand.text,
			candidateAtom: cand.atom,
			activeInsights,
			openLoops,
			currentText: userText,
			ownerId,
			scope: 'private',
			groupId: ''
		});
		if (!best || res.score > best.res.score) {
			best = { cand, res };
		}
	}

	if (!best || best.res.score < threshold) {
		return {
			tried: true,
			hit: false,
			action: 'none',
			score: best?.res?.score ?? 0,
			reason: 'below_compat',
			hint: ''
		};
	}

	const stillLive = () => !onAccept || loadLiveCandidates(db, { ownerId, recalledIds, tagTtlHours, now })
		.some(c => c.kind === best.cand.kind && c.id === best.cand.id && c.text === best.cand.text);

	// 路径 A：撞上活跃 assumed 洞察并存在张力 → 温和标为 reopened（不直接当既定事实注入）
	if (best.res.tension && best.res.matchedInsight?.id) {
		const reopen = () => stillLive() && reopenInsight(db, best.res.matchedInsight.id, {
			reason: `peripheral:${best.cand.text.slice(0, 32)}`,
			cueId: String(best.cand.id),
			now
		});
		if (onAccept) onAccept(reopen);
		if (onAccept || reopen()) {
			return {
				tried: true,
				hit: true,
				action: 'reopened_insight',
				score: best.res.score,
				reason: best.res.reason,
				reopenedInsightId: best.res.matchedInsight.id,
				candidateId: best.cand.id,
				hint: ''
			};
		}
		return {
			tried: true,
			hit: false,
			action: 'none',
			score: best.res.score,
			reason: 'absent_site',
			hint: ''
		};
	}

	// 路径 B：轻量联想闪念（严格冷却 + <=72 字硬预算）
	const cdTurns = Math.max(1, Number(cooldownTurns) || 6);
	const cdMs = Math.max(60_000, Number(cooldownMs) || DEFAULT_COOLDOWN_MS);
	const coolReady = (nextTurn - st.lastHitTurn) >= cdTurns || (now - st.lastHitAt) >= cdMs;
	if (!coolReady) {
		return {
			tried: true,
			hit: false,
			action: 'none',
			score: best.res.score,
			reason: 'cooldown',
			hint: ''
		};
	}

	commit(() => {
		if (!stillLive()) return;
		writePeripheralState(db, ownerId, { turnSeq: admittedTurn, lastHitTurn: admittedTurn, lastHitAt: now }, now);
		if (best.cand.kind === 'dmn_thought') {
			try {
				db.prepare('UPDATE private_thoughts SET used_count = used_count + 1 WHERE id = ?').run(best.cand.id);
			} catch { /* ignore */ }
		}
	});
	const snippet = best.cand.text.replace(/\s+/g, ' ').trim().slice(0, 48);
	const hint = `[余光闪念(可忽略)] ${snippet}`.slice(0, 72);
	return {
		tried: true,
		hit: true,
		action: 'trial_cue',
		score: best.res.score,
		reason: best.res.reason,
		candidateId: best.cand.id,
		hint
	};
}
