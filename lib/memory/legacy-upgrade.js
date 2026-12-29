/**
 * legacy-upgrade.js —— 全量利用插件最新架构对历史存量数据的幂等升级与回填引擎。
 *
 * 覆盖模块：
 * 1. 10 阶段 × 12 社会定位 × 5 维关系账本校准（relation_ledger + person）
 * 2. DualMem 第一人称主观印象摘要回填（memory_atoms.persona_note）
 * 3. PASB 写门控存量审计（拦截注入、加壳强迫性外源断言）
 * 4. 3B-Sent 句级切分 + SQ8 INT8 对称量化向量回填（memory_sentences.vec_sq8）
 * 5. 四图边补全（memory_edges）与可选 5 档星级重平衡（rebalanceMemoryTiers）
 * 6. 对话流切分话题记忆块（event_ledger -> episode_blocks）
 * 7. 日/周/月分层记忆时间骨架滚压（episode_rollups <= 1200 字）
 * 8. 历史发言 12 维表面风格趋同基线与分人口癖推断（style_profiles + person_dialect）
 * 9. 同群/共现社交关系网边构建（person_edges）
 * 10. 固定时段默契习惯结晶（rituals）、断点续接（session_checkpoints）、挂念扫描（open_loops）与内心独白（private_thoughts）
 * 11. 黑话与语感样本库 S1–S20 反 AI 味净水清洗（slang_entries + style_exemplars）
 * 12. self_identity + style_fingerprint + 13 项失效红绿灯（metric_daily）实时刷新
 */
import { randomUUID } from 'node:crypto';
import { getKv, readVecMeta, setKv, withTransaction } from './db.js';
import { backfillGraphEdges } from './graph.js';
import { chunkEventLedgerToBlocks, saveSessionCheckpoint } from './chunker.js';
import { detectUserOpenLoop } from './open-loops.js';
import { EpisodeRollupStore } from './rollups.js';
import { rebalanceMemoryTiers } from './tiers.js';
import { assessMemoryWriteSafety } from './write-gate.js';
import { dateKeyOf } from '../models/router.js';
import { indexMemorySentences, quantizeSQ8 } from '../retrieval/sentences.js';
import { EntrainmentEngine, PersonDialectStore, extractStyleVector } from '../expression/entrainment.js';
import { scoreSlop } from '../expression/slop-gate.js';
import { detectAndCrystallizeRituals, ensureSelfEntity, recordNocturnalThought } from '../persona/inner-life.js';
import { MetricsAggregator, computeReplyEntropy } from '../eval/metrics.js';
import { upsertPersonEdge } from '../affect/engine.js';
import { getStageMeta, normalizeRelationRole, normalizeRelationStage } from '../affect/relations.js';

const NOISY_PREFIX_RE = /^(?:[0-9]{5,}|\[[^\]]+\]|对方|用户|主人|朋友)[：:\s]+/;

function trimClean(s, maxLen = 44) {
	return String(s ?? '').replace(/\s+/g, ' ').replace(NOISY_PREFIX_RE, '').trim().slice(0, maxLen);
}

/** 根据记忆类型与内容生成克制、无八股的第一人称主观印象摘要（DualMem persona_note）。 */
export function buildPersonaNoteFallback(row = {}) {
	const core = trimClean(row.content || '', 36);
	if (!core) return '';
	const kind = String(row.kind || 'fact');
	if (kind === 'correction') return `得记牢这条，之前记岔过：${core}`.slice(0, 48);
	if (kind === 'boundary') return `这条是底线，平时聊天绝不踩：${core}`.slice(0, 48);
	if (kind === 'promise') return `记着这件答应过的事：${core}`.slice(0, 48);
	if (kind === 'preference') return `对方好恶算有数了：${core}`.slice(0, 48);
	if (kind === 'event' || kind === 'episode') return `当时留下挺深印象：${core}`.slice(0, 48);
	return `记下一笔，之后聊到能接上：${core}`.slice(0, 48);
}

function collectSnapshot(db) {
	const countOf = (sql) => {
		try {
			return Number(db.prepare(sql).get()?.c || 0);
		} catch {
			return 0;
		}
	};
	return {
		persons: countOf('SELECT COUNT(*) AS c FROM person'),
		relationLedger: countOf('SELECT COUNT(*) AS c FROM relation_ledger'),
		personaNoteFilled: countOf("SELECT COUNT(*) AS c FROM memory_atoms WHERE status = 'active' AND COALESCE(persona_note, '') != ''"),
		activeMemories: countOf("SELECT COUNT(*) AS c FROM memory_atoms WHERE status = 'active'"),
		sentences: countOf('SELECT COUNT(*) AS c FROM memory_sentences'),
		sentencesSq8: countOf('SELECT COUNT(*) AS c FROM memory_sentences WHERE vec_sq8 IS NOT NULL'),
		memoryEdges: countOf('SELECT COUNT(*) AS c FROM memory_edges'),
		episodeBlocks: countOf('SELECT COUNT(*) AS c FROM episode_blocks'),
		episodeRollups: countOf('SELECT COUNT(*) AS c FROM episode_rollups'),
		styleProfiles: countOf('SELECT COUNT(*) AS c FROM style_profiles'),
		personDialect: countOf('SELECT COUNT(*) AS c FROM person_dialect'),
		personEdges: countOf('SELECT COUNT(*) AS c FROM person_edges'),
		rituals: countOf('SELECT COUNT(*) AS c FROM rituals'),
		sessionCheckpoints: countOf('SELECT COUNT(*) AS c FROM session_checkpoints'),
		openLoops: countOf("SELECT COUNT(*) AS c FROM open_loops WHERE status = 'open'"),
		privateThoughts: countOf('SELECT COUNT(*) AS c FROM private_thoughts'),
		metricDaily: countOf('SELECT COUNT(*) AS c FROM metric_daily')
	};
}

function median(nums) {
	if (!nums || nums.length === 0) return 0;
	const sorted = [...nums].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function safeFloat32FromBlob(blob) {
	if (!blob || blob.length < 4) return null;
	const count = Math.floor(blob.length / 4);
	const copy = Buffer.allocUnsafe(count * 4);
	Buffer.from(blob).copy(copy, 0, 0, count * 4);
	return new Float32Array(copy.buffer, copy.byteOffset, count);
}

/** 对现有数据库执行全量幂等升级与回填。 */
export async function runLegacyDataUpgrade(db, {
	config = {},
	reranker = null,
	dryRun = false,
	rebalanceTiers = false,
	now = Date.now()
} = {}) {
	if (!db) throw new Error('runLegacyDataUpgrade requires an open SQLite db');
	const before = collectSnapshot(db);
	const report = {
		ok: true,
		dryRun: Boolean(dryRun),
		before,
		actions: {
			relationsCalibrated: 0,
			relationLedgersBackfilled: 0,
			personaNotesFilled: 0,
			pasbSuperseded: 0,
			pasbFramed: 0,
			sentencesIndexed: 0,
			sentencesSq8Quantized: 0,
			graphEdgesCreated: 0,
			tiersRebalanced: 0,
			episodeBlocksCreated: 0,
			rollupsUpserted: 0,
			styleProfilesUpdated: 0,
			dialectsInferred: 0,
			personEdgesCreated: 0,
			ritualsCrystallized: 0,
			checkpointsSaved: 0,
			openLoopsCaptured: 0,
			privateThoughtsAdded: 0,
			slangDemoted: 0,
			exemplarsPruned: 0,
			kurolaceVerified: false
		}
	};

	const shieldedIds = new Set(
		db.prepare("SELECT user_id FROM shielded_bots WHERE status = 'shielded'").all().map((r) => String(r.user_id || ''))
	);

	// 预读取人物互动统计
	const persons = db.prepare('SELECT * FROM person').all();
	const memCountByOwner = new Map(
		db.prepare("SELECT owner_id, COUNT(*) AS c FROM memory_atoms WHERE status = 'active' GROUP BY owner_id").all().map((r) => [r.owner_id, Number(r.c) || 0])
	);
	const privCountByOwner = new Map(
		db.prepare("SELECT owner_id, COUNT(*) AS c FROM memory_atoms WHERE status = 'active' AND scope = 'private' GROUP BY owner_id").all().map((r) => [r.owner_id, Number(r.c) || 0])
	);
	const evtStatsByOwner = new Map();
	for (const row of db.prepare("SELECT owner_id, channel_id, COUNT(*) AS c FROM event_ledger WHERE role = 'user' GROUP BY owner_id, channel_id").all()) {
		const oid = String(row.owner_id || '');
		if (!oid) continue;
		const cur = evtStatsByOwner.get(oid) || { privateTurns: 0, groupTurns: 0 };
		if (String(row.channel_id || '').startsWith('group:')) cur.groupTurns += Number(row.c) || 0;
		else cur.privateTurns += Number(row.c) || 0;
		evtStatsByOwner.set(oid, cur);
	}

	// 1) 人物与 10 阶段 / 12 定位 / 5 维关系账本校准
	const stagePriority = new Map([
		['guarded', 0], ['strained', 0], ['stranger', 1], ['nodding', 2],
		['acquaintance', 3], ['buddy', 4], ['friend', 5], ['confidant', 6], ['close', 7], ['romantic', 8]
	]);
	const updatePersonStmt = db.prepare('UPDATE person SET relation_stage = ?, intimacy_score = ?, trust_score = ?, updated_at = ? WHERE canonical_id = ?');
	const upsertLedgerStmt = db.prepare(`
		INSERT INTO relation_ledger (owner_id, stage, affinity, trust, dependence, respect, tension, behavior_params_json, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(owner_id) DO UPDATE SET
			stage = excluded.stage,
			affinity = excluded.affinity,
			trust = excluded.trust,
			dependence = excluded.dependence,
			respect = excluded.respect,
			tension = excluded.tension,
			behavior_params_json = excluded.behavior_params_json,
			updated_at = excluded.updated_at
	`);

	if (!dryRun) {
		withTransaction(db, () => {
			for (const p of persons) {
				const ownerId = `user:${p.canonical_id}`;
				const isMaster = p.is_master === 1 || p.canonical_id === 'master';
				const rawQq = p.qq_uin || (String(p.canonical_id).startsWith('qq_') ? String(p.canonical_id).slice(3) : '');
				const isBot = Boolean(rawQq && shieldedIds.has(rawQq));
				const ledger = db.prepare('SELECT * FROM relation_ledger WHERE owner_id = ?').get(ownerId) || null;
				if (!ledger) report.actions.relationLedgersBackfilled += 1;

				let params = {};
				try {
					const parsed = JSON.parse(String(ledger?.behavior_params_json || '{}'));
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed;
				} catch { /* ignore */ }

				const memCnt = memCountByOwner.get(ownerId) || 0;
				const privMem = privCountByOwner.get(ownerId) || 0;
				const evt = evtStatsByOwner.get(ownerId) || { privateTurns: 0, groupTurns: 0 };
				const curStage = normalizeRelationStage(ledger?.stage || p.relation_stage, isMaster ? 'close' : 'acquaintance');
				let nextStage = curStage;
				let nextRole = normalizeRelationRole(params.relationRole, { isMaster });

				if (isMaster) {
					nextStage = curStage === 'romantic' ? 'romantic' : 'close';
					nextRole = 'master';
				} else if (isBot) {
					if (nextRole === 'unspecified') nextRole = 'other_ai';
					if ((stagePriority.get(curStage) || 0) <= 3 && privMem === 0) nextStage = 'guarded';
				} else {
					const aff = Number(ledger?.affinity ?? p.intimacy_score ?? 0.35);
					const trust = Number(ledger?.trust ?? p.trust_score ?? 0.5);
					if (curStage === 'acquaintance') {
						if (evt.privateTurns >= 12 || privMem >= 15 || (aff >= 0.72 && trust >= 0.68)) nextStage = 'friend';
						else if (memCnt >= 40 && evt.groupTurns >= 10) nextStage = 'buddy';
						else if (memCnt < 3 && evt.privateTurns === 0 && evt.groupTurns <= 2) nextStage = 'nodding';
					}
					if (nextRole === 'unspecified') {
						if (nextStage === 'buddy') nextRole = 'group_regular';
						else if (nextStage === 'nodding' && evt.groupTurns > 0) nextRole = 'group_regular';
					}
				}

				const stMeta = getStageMeta(nextStage);
				const baseAff = Number.isFinite(Number(ledger?.affinity)) ? Number(ledger.affinity) : Number(p.intimacy_score ?? stMeta.defaults.aff);
				const baseTrust = Number.isFinite(Number(ledger?.trust)) ? Number(ledger.trust) : Number(p.trust_score ?? stMeta.defaults.trust);
				const baseDep = Number.isFinite(Number(ledger?.dependence)) ? Number(ledger.dependence) : stMeta.defaults.dep;
				const baseResp = Number.isFinite(Number(ledger?.respect)) ? Number(ledger.respect) : stMeta.defaults.resp;
				const baseTension = Number.isFinite(Number(ledger?.tension)) ? Number(ledger.tension) : (isBot ? 0.25 : 0);

				const nextAff = Math.max(baseAff, isMaster ? 0.85 : stMeta.defaults.aff * 0.85);
				const nextTrust = Math.max(baseTrust, isMaster ? 0.90 : stMeta.defaults.trust * 0.85);
				const nextDep = Math.max(baseDep, isMaster ? 0.65 : stMeta.defaults.dep);
				const nextResp = Math.max(baseResp, isMaster ? 0.85 : stMeta.defaults.resp);

				params.relationRole = nextRole;
				if (!params.attachmentStyle) params.attachmentStyle = 'secure';
				if (!params.privateTurns && evt.privateTurns > 0) params.privateTurns = evt.privateTurns;
				if (!params.groupTurns && evt.groupTurns > 0) params.groupTurns = evt.groupTurns;

				if (nextStage !== curStage || !ledger || params.relationRole !== (JSON.parse(String(ledger?.behavior_params_json || '{}')).relationRole || 'unspecified')) {
					report.actions.relationsCalibrated += 1;
				}
				updatePersonStmt.run(nextStage, Number(nextAff.toFixed(4)), Number(nextTrust.toFixed(4)), now, p.canonical_id);
				upsertLedgerStmt.run(
					ownerId,
					nextStage,
					Number(nextAff.toFixed(4)),
					Number(nextTrust.toFixed(4)),
					Number(nextDep.toFixed(4)),
					Number(nextResp.toFixed(4)),
					Number(baseTension.toFixed(4)),
					JSON.stringify(params),
					now
				);
			}
		});
	} else {
		report.actions.relationLedgersBackfilled = db.prepare("SELECT COUNT(*) AS c FROM person WHERE ('user:' || canonical_id) NOT IN (SELECT owner_id FROM relation_ledger)").get().c;
	}

	// 2) & 3) PASB 写门控审计 + DualMem persona_note 回填
	const activeMems = db.prepare("SELECT id, owner_id, scope, kind, content, persona_note, importance FROM memory_atoms WHERE status = 'active'").all();
	const supersedeStmt = db.prepare("UPDATE memory_atoms SET status = 'superseded', updated_at = ? WHERE id = ?");
	const frameStmt = db.prepare('UPDATE memory_atoms SET content = ?, importance = MIN(importance, ?), persona_note = ?, updated_at = ? WHERE id = ?');
	const noteStmt = db.prepare('UPDATE memory_atoms SET persona_note = ?, updated_at = ? WHERE id = ?');

	if (!dryRun) {
		withTransaction(db, () => {
			for (const m of activeMems) {
				const gate = assessMemoryWriteSafety({ content: m.content, kind: m.kind, ownerId: m.owner_id, scope: m.scope });
				if (gate.action === 'reject') {
					supersedeStmt.run(now, m.id);
					report.actions.pasbSuperseded += 1;
					continue;
				}
				if (gate.action === 'frame_opinion' && gate.framedContent && gate.framedContent !== m.content) {
					const note = m.persona_note || buildPersonaNoteFallback({ ...m, content: gate.framedContent });
					frameStmt.run(gate.framedContent, gate.maxImportance ?? 0.35, note, now, m.id);
					report.actions.pasbFramed += 1;
					if (!m.persona_note && note) report.actions.personaNotesFilled += 1;
					continue;
				}
				if (!String(m.persona_note || '').trim()) {
					const note = buildPersonaNoteFallback(m);
					if (note) {
						noteStmt.run(note, now, m.id);
						report.actions.personaNotesFilled += 1;
					}
				}
			}
		});
	} else {
		report.actions.personaNotesFilled = activeMems.filter((m) => !String(m.persona_note || '').trim()).length;
	}

	// 4) 3B-Sent 句切分补漏 + SQ8 INT8 向量量化回填
	if (!dryRun) {
		const missingSent = db.prepare(`
			SELECT id, content FROM memory_atoms
			WHERE status = 'active' AND id NOT IN (SELECT DISTINCT memory_id FROM memory_sentences)
		`).all();
		withTransaction(db, () => {
			for (const m of missingSent) {
				report.actions.sentencesIndexed += indexMemorySentences(db, { memoryId: m.id, content: m.content, now });
			}
		});

		const vecMeta = readVecMeta(db);
		const genId = Number(vecMeta?.generation_id || 1);
		const needSq8 = db.prepare(`
			SELECT s.id, v.blob, v.generation_id
			FROM memory_sentences s
			JOIN vec v ON v.memory_id = s.memory_id
			WHERE s.vec_sq8 IS NULL AND v.blob IS NOT NULL
		`).all();
		const updSq8 = db.prepare('UPDATE memory_sentences SET vec_sq8 = ?, vec_scale = ?, generation_id = ?, updated_at = ? WHERE id = ?');
		withTransaction(db, () => {
			for (const row of needSq8) {
				const f32 = safeFloat32FromBlob(row.blob);
				if (!f32 || f32.length === 0) continue;
				const q = quantizeSQ8(f32);
				if (q.blob.length > 0 && q.scale > 0) {
					updSq8.run(q.blob, q.scale, Number(row.generation_id) || genId, now, row.id);
					report.actions.sentencesSq8Quantized += 1;
				}
			}
		});
	} else {
		report.actions.sentencesSq8Quantized = db.prepare(`
			SELECT COUNT(*) AS c FROM memory_sentences s JOIN vec v ON v.memory_id = s.memory_id WHERE s.vec_sq8 IS NULL
		`).get().c;
	}

	// 5) 四图边补全 + 可选星级重平衡
	if (!dryRun) {
		const gRes = backfillGraphEdges(db, { limit: 600, now });
		report.actions.graphEdgesCreated = Number(gRes?.edgesCreated || 0);
		if (rebalanceTiers) {
			const reb = rebalanceMemoryTiers(db);
			report.actions.tiersRebalanced = Number(reb?.updated || 0);
		}
	}

	// 6) event_ledger -> episode_blocks 话题切分 + session_checkpoints 断点保存
	const activeChannels = db.prepare(`
		SELECT channel_id, owner_id, MAX(created_at) AS last_ts, COUNT(*) AS cnt
		FROM event_ledger
		WHERE channel_id != ''
		GROUP BY channel_id
		ORDER BY last_ts DESC
		LIMIT 24
	`).all();
	if (!dryRun) {
		for (const ch of activeChannels) {
			const cid = String(ch.channel_id || '');
			const isGrp = cid.startsWith('group:');
			const grpId = isGrp ? cid.slice('group:'.length) : '';
			const oid = isGrp ? 'user:master' : (String(ch.owner_id || 'user:master'));
			const blkRes = chunkEventLedgerToBlocks(db, {
				ownerId: oid,
				channelId: cid,
				scope: isGrp ? 'group' : 'private',
				groupId: grpId,
				maxBlocks: 16,
				now
			});
			report.actions.episodeBlocksCreated += Number(blkRes?.created || 0);

			const latestRow = db.prepare(`
				SELECT session_id, owner_id, content, role, created_at
				FROM event_ledger
				WHERE channel_id = ?
				ORDER BY created_at DESC LIMIT 1
			`).get(cid);
			if (latestRow) {
				saveSessionCheckpoint(db, {
					channelId: cid,
					sessionId: latestRow.session_id || '',
					ownerId: latestRow.owner_id || oid,
					lastTopic: trimClean(latestRow.content || '', 48),
					lastUserText: latestRow.role === 'user' ? trimClean(latestRow.content || '', 64) : '',
					lastTone: '平稳',
					now
				});
				report.actions.checkpointsSaved += 1;
			}
		}
	}

	// 7) 历史日期 -> episode_rollups 日/周/月时间骨架
	if (!dryRun) {
		const rollupStore = new EpisodeRollupStore(db, { now: () => now });
		const dayScopes = [{ ownerId: 'user:master', scope: 'private', groupId: '' }];
		const topGroups = db.prepare(`
			SELECT REPLACE(channel_id, 'group:', '') AS gid, COUNT(*) AS c
			FROM event_ledger
			WHERE channel_id LIKE 'group:%'
			GROUP BY channel_id
			ORDER BY c DESC LIMIT 5
		`).all();
		for (const g of topGroups) {
			if (g.gid) dayScopes.push({ ownerId: 'user:master', scope: 'group', groupId: g.gid });
		}
		for (const sc of dayScopes) {
			// SQLite 的 localtime 和 Node 的宿主时区可能不同，按在线日结的同一日历取最近 21 天。
			const history = sc.scope === 'group'
				? db.prepare('SELECT created_at FROM event_ledger WHERE channel_id = ? ORDER BY created_at DESC').iterate(`group:${sc.groupId}`)
				: db.prepare("SELECT created_at FROM event_ledger WHERE owner_id = ? AND channel_id NOT LIKE 'group:%' ORDER BY created_at DESC").iterate(sc.ownerId);
			const dayKeys = new Set();
			for (const row of history) {
				dayKeys.add(dateKeyOf(row.created_at));
				if (dayKeys.size >= 21) break;
			}
			for (const dateKey of dayKeys) {
				const r = await rollupStore.rollupDayFromLedger({ ...sc, dateKey });
				if (r?.written) report.actions.rollupsUpserted += 1;
			}
			rollupStore.compactHierarchy(sc);
		}
	}

	// 8) EMA style_profiles + person_dialect 分人口癖推断
	if (!dryRun) {
		const entrainment = new EntrainmentEngine(db, { now: () => now });
		const dialectStore = new PersonDialectStore(db, { now: () => now });
		const activeSpeakers = db.prepare(`
			SELECT owner_id, COUNT(*) AS c
			FROM event_ledger
			WHERE role = 'user' AND owner_id LIKE 'user:%'
			GROUP BY owner_id
			HAVING c >= 4
			ORDER BY c DESC
			LIMIT 40
		`).all();
		for (const sp of activeSpeakers) {
			const oid = String(sp.owner_id);
			const qq = oid.startsWith('user:qq_') ? oid.slice('user:qq_'.length) : '';
			if (qq && shieldedIds.has(qq)) continue;

			const pRow = db.prepare('SELECT intimacy_score FROM person WHERE canonical_id = ?').get(oid.slice('user:'.length));
			const msgs = db.prepare(`
				SELECT content FROM event_ledger
				WHERE owner_id = ? AND role = 'user' AND LENGTH(TRIM(content)) >= 2
				ORDER BY created_at DESC LIMIT 30
			`).all(oid).reverse();
			const existingProf = entrainment.getProfile(oid);
			if (!existingProf || existingProf.samples < 4) {
				for (const msg of msgs) {
					entrainment.observeUserMessage({ ownerId: oid, text: msg.content, intimacy: pRow?.intimacy_score ?? 0.4 });
				}
				report.actions.styleProfilesUpdated += 1;
			}

			const existingDial = dialectStore.get(oid);
			if (!existingDial) {
				const lens = msgs.map((m) => [...String(m.content || '').trim()].length);
				const med = median(lens);
				const lengthPref = med <= 11 ? 'short' : (med >= 32 ? 'detailed' : 'balanced');
				dialectStore.upsert(oid, { lengthPref });
				report.actions.dialectsInferred += 1;
			}
		}
	}

	// 9) 同群/共现社交关系网边（person_edges）
	if (!dryRun) {
		const coRows = db.prepare(`
			SELECT DISTINCT e.channel_id, e.owner_id
			FROM event_ledger e
			WHERE e.channel_id LIKE 'group:%' AND e.owner_id LIKE 'user:%'
			ORDER BY e.created_at DESC
			LIMIT 240
		`).all();
		const byGroup = new Map();
		for (const r of coRows) {
			const oid = String(r.owner_id || '');
			const qq = oid.startsWith('user:qq_') ? oid.slice('user:qq_'.length) : '';
			if (qq && shieldedIds.has(qq)) continue;
			if (!byGroup.has(r.channel_id)) byGroup.set(r.channel_id, new Set());
			byGroup.get(r.channel_id).add(oid);
		}
		for (const [cid, memberSet] of byGroup.entries()) {
			const members = [...memberSet].slice(0, 8);
			for (let i = 0; i < members.length; i++) {
				for (let j = i + 1; j < members.length; j++) {
					const ok = upsertPersonEdge(db, {
						a: members[i],
						b: members[j],
						kind: 'group_mate',
						weight: 0.45,
						evidence: `同在 ${cid} 活跃发言`,
						now
					});
					if (ok) report.actions.personEdgesCreated += 1;
				}
			}
		}
	}

	// 10) rituals + open_loops + private_thoughts 补全
	if (!dryRun) {
		const rits = detectAndCrystallizeRituals(db, { ownerId: 'user:master', now });
		report.actions.ritualsCrystallized += rits.length;

		const recentSince = now - 14 * 86_400_000;
		const existingTopics = new Set(
			db.prepare("SELECT topic FROM open_loops WHERE status = 'open'").all().map((r) => String(r.topic || '').trim())
		);
		const candidateMsgs = db.prepare(`
			SELECT owner_id, channel_id, content, created_at
			FROM event_ledger
			WHERE role = 'user' AND created_at >= ? AND channel_id NOT LIKE 'group:%'
			ORDER BY created_at DESC LIMIT 80
		`).all(recentSince);
		const insLoop = db.prepare(`
			INSERT INTO open_loops (id, owner_id, scope, group_id, topic, detail, due_at, timing_window, pickup_strategy, status, created_at, updated_at)
			VALUES (?, ?, 'private', '', ?, ?, ?, ?, ?, 'open', ?, ?)
		`);
		for (const m of candidateMsgs) {
			const hit = detectUserOpenLoop(m.content, Number(m.created_at) || now);
			if (!hit.matched || existingTopics.has(hit.topic)) continue;
			existingTopics.add(hit.topic);
			insLoop.run(randomUUID(), m.owner_id || 'user:master', hit.topic, hit.detail, hit.dueAt, hit.timingWindow, hit.pickupStrategy, now, now);
			report.actions.openLoopsCaptured += 1;
			if (report.actions.openLoopsCaptured >= 5) break;
		}

		if (before.privateThoughts === 0) {
			const notes = db.prepare("SELECT title, summary FROM memory_notes WHERE archived = 0 ORDER BY updated_at DESC LIMIT 2").all();
			for (const n of notes) {
				const snippet = trimClean(n.summary || n.title, 72);
				if (snippet && scoreSlop(snippet, { scene: 'casual_chat' }).score === 0) {
					recordNocturnalThought(db, { kind: 'diary_echo', content: `最近记起过：${snippet}`, now });
					report.actions.privateThoughtsAdded += 1;
				}
			}
		}
	}

	// 11) slang_entries & style_exemplars 净水清洗 + Kurolace 探活
	if (!dryRun) {
		const slangs = db.prepare("SELECT id, term, meaning, example_reply, confidence FROM slang_entries WHERE confidence > 0.2").all();
		const demoteSlang = db.prepare('UPDATE slang_entries SET confidence = MIN(confidence, 0.15), updated_at = ? WHERE id = ?');
		withTransaction(db, () => {
			for (const sl of slangs) {
				const combined = `${sl.term} ${sl.meaning} ${sl.example_reply}`.trim();
				const slop = scoreSlop(combined, { scene: 'casual_chat' });
				const gate = assessMemoryWriteSafety({ content: combined, kind: 'fact' });
				if (!slop.pass || gate.action === 'reject') {
					demoteSlang.run(now, sl.id);
					report.actions.slangDemoted += 1;
				}
			}
		});

		const exemplars = db.prepare('SELECT id, reply_text FROM style_exemplars').all();
		const delEx = db.prepare('DELETE FROM style_exemplars WHERE id = ?');
		withTransaction(db, () => {
			for (const ex of exemplars) {
				const slop = scoreSlop(ex.reply_text, { scene: 'casual_chat' });
				if (!slop.pass) {
					delEx.run(ex.id);
					report.actions.exemplarsPruned += 1;
				}
			}
		});
	}

	if (reranker && typeof reranker.status === 'function') {
		const rrSt = reranker.status();
		if (rrSt?.onnxReady && rrSt?.vocabReady) {
			report.actions.kurolaceVerified = true;
		}
	}

	// 12) self_identity + style_fingerprint + 13 项健康灯持久化
	if (!dryRun) {
		ensureSelfEntity(db, config?.persona || {}, now);
		const assistantReplies = db.prepare(`
			SELECT content FROM event_ledger WHERE role = 'assistant' ORDER BY created_at DESC LIMIT 40
		`).all().map((r) => String(r.content || '').trim()).filter(Boolean);
		const fallbackReplies = assistantReplies.length >= 3
			? assistantReplies
			: db.prepare('SELECT reply_text FROM style_exemplars ORDER BY score DESC LIMIT 30').all().map((r) => String(r.reply_text || '').trim()).filter(Boolean);
		if (fallbackReplies.length >= 3) {
			const ent = computeReplyEntropy(fallbackReplies);
			const avgVec = new Array(12).fill(0);
			for (const txt of fallbackReplies) {
				const v = extractStyleVector(txt);
				for (let i = 0; i < 12; i++) avgVec[i] += v[i];
			}
			for (let i = 0; i < 12; i++) avgVec[i] = Number((avgVec[i] / fallbackReplies.length).toFixed(4));
			db.prepare(`
				INSERT INTO style_fingerprint (key, value_json, updated_at)
				VALUES ('baseline.surface', ?, ?)
				ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
			`).run(JSON.stringify({ samples: fallbackReplies.length, entropy: ent, meanVec: avgVec }), now);
		}
		const metrics = new MetricsAggregator(db, { now: () => now });
		const snap = metrics.persistDaily({
			dateKey: dateKeyOf(now),
			rerankerStatus: reranker?.status?.() ?? null
		});
		report.healthSummary = snap.summary;
		setKv(db, 'system.last_legacy_upgrade_at', now, now);
	}

	report.after = collectSnapshot(db);
	return report;
}
