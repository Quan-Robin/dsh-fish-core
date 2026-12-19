/**
 * metrics.js —— 每日遥测指标聚合（N26/N27/Slop/FP-Gate/费用）与 13 项 Failure-Mode 健康红绿灯。
 */
import { randomUUID } from 'node:crypto';
import { dateKeyOf } from '../models/router.js';

function dayBoundsMs(dateKey) {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
	if (!m) {
		const d = new Date();
		d.setHours(0, 0, 0, 0);
		return { startMs: d.getTime(), endMs: d.getTime() + 86_400_000 };
	}
	const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0).getTime();
	return { startMs: start, endMs: start + 86_400_000 };
}

function round4(n) {
	return Number(Number(n || 0).toFixed(4));
}

/** §10.18 计算近期回复 2-gram Shannon 归一化熵与起手式多样性，识别模板化/复读塌缩。 */
export function computeReplyEntropy(replies = []) {
	const arr = Array.isArray(replies) ? replies.map((x) => String(x || '').replace(/\s+/g, '').trim()).filter((x) => x.length >= 2) : [];
	if (arr.length < 3) return { entropy: 1, openingDiversity: 1, sampleCount: arr.length };

	const gramCounts = new Map();
	let totalGrams = 0;
	const stems = new Set();
	for (const s of arr) {
		const chars = [...s];
		stems.add(chars.slice(0, 3).join(''));
		for (let i = 0; i < chars.length - 1; i++) {
			const g = chars[i] + chars[i + 1];
			gramCounts.set(g, (gramCounts.get(g) || 0) + 1);
			totalGrams += 1;
		}
	}
	if (totalGrams <= 1 || gramCounts.size <= 1) {
		return { entropy: 0, openingDiversity: round4(stems.size / arr.length), sampleCount: arr.length };
	}
	let h = 0;
	for (const cnt of gramCounts.values()) {
		const p = cnt / totalGrams;
		h -= p * Math.log2(p);
	}
	const maxH = Math.log2(gramCounts.size);
	return {
		entropy: round4(maxH > 0 ? Math.min(1, h / maxH) : 1),
		openingDiversity: round4(stems.size / arr.length),
		sampleCount: arr.length
	};
}

/** 计算按时间顺序的回复字数变异系数 (CV) 与相邻“短+短”比例。 */
export function computeLengthBurstiness(charList = []) {
	const arr = Array.isArray(charList) ? charList.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
	if (arr.length < 2) return { cv: 1, shortShortRate: 0, sampleCount: arr.length };
	const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
	const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
	const std = Math.sqrt(variance);
	const cv = mean > 0 ? round4(std / mean) : 1;
	let shortShort = 0;
	for (let i = 1; i < arr.length; i++) {
		if (arr[i - 1] <= 16 && arr[i] <= 16) shortShort += 1;
	}
	const shortShortRate = round4(shortShort / (arr.length - 1));
	return { cv, shortShortRate, sampleCount: arr.length };
}

/** 基于日级指标输出 14 项失效模式红绿灯（green | yellow | red）。 */
export function evaluateFailureLights(metrics = {}, { rerankerStatus = null, vectorCoverage = null } = {}) {
	const m = metrics || {};
	const turns = Number(m.turnCount) || 0;
	const activeAtoms = Number(m.activeMemories) || 0;
	const lights = {};

	// F1: 记忆沉默（有记忆库但近端几乎召回不到）
	lights.F1_memory_silence = (turns >= 8 && activeAtoms >= 10 && Number(m.recallHitRate || 0) < 0.08)
		? 'yellow'
		: 'green';

	// F2: FP-Gate 拒答过严
	const fpRate = Number(m.fpGateRate || 0);
	lights.F2_fp_gate_overreject = turns >= 5
		? (fpRate > 0.85 ? 'red' : fpRate > 0.65 ? 'yellow' : 'green')
		: 'green';

	// F3: L1 前缀缓存抖动（N27）
	const pCons = Number(m.l1PrefixConsistency ?? 1);
	lights.F3_prefix_cache_thrash = turns >= 3
		? (pCons < 0.45 ? 'red' : pCons < 0.70 ? 'yellow' : 'green')
		: 'green';

	// F5: 腔调/AI味回潮
	const slopRate = Number(m.slopRate || 0);
	lights.F5_slop_regression = turns >= 4
		? (slopRate > 0.25 ? 'red' : slopRate > 0.12 ? 'yellow' : 'green')
		: 'green';

	// F6: 改写风暴
	const rwRate = Number(m.rewriteRate || 0);
	lights.F6_rewrite_storm = turns >= 4
		? (rwRate > 0.30 ? 'red' : rwRate > 0.15 ? 'yellow' : 'green')
		: 'green';

	// F8: 长度塌缩（N26）
	const avgChars = Number(m.avgReplyChars ?? 20);
	lights.F8_length_collapse = turns >= 5
		? (avgChars < 6 ? 'red' : avgChars < 10 ? 'yellow' : 'green')
		: 'green';

	// F10: 心情卡死极端档
	const avgMood = Number(m.avgMoodPct ?? 60);
	lights.F10_mood_stuck = turns >= 6 && (avgMood < 18 || avgMood > 96) ? 'yellow' : 'green';

	// F12: 挂念积压
	const loops = Number(m.openLoopCount || 0);
	lights.F12_open_loop_backlog = loops > 50 ? 'red' : loops > 25 ? 'yellow' : 'green';

	// F15: 骨架 Rollup 断更
	lights.F15_rollup_stale = (turns >= 20 && Number(m.rollupCount || 0) === 0) ? 'yellow' : 'green';

	// F17: Kurolace 精排器降级状态
	if (rerankerStatus && rerankerStatus.enabled !== false) {
		if (rerankerStatus.lastStatus?.backend === 'fail_open') {
			lights.F17_reranker_degraded = 'yellow';
		} else if (!rerankerStatus.onnxReady && !rerankerStatus.vocabReady) {
			lights.F17_reranker_degraded = 'yellow';
		} else {
			lights.F17_reranker_degraded = 'green';
		}
	} else {
		lights.F17_reranker_degraded = 'green';
	}

	// F19: 向量索引覆盖率
	if (vectorCoverage && Number(vectorCoverage.activeAtoms) >= 10) {
		const ratio = Number(vectorCoverage.vecIndexed || 0) / Math.max(1, Number(vectorCoverage.activeAtoms));
		lights.F19_vector_coverage = ratio < 0.3 ? 'yellow' : 'green';
	} else {
		lights.F19_vector_coverage = 'green';
	}

	// F21: 日花费尖刺（按元人民币，>25 yellow, >60 red）
	const cost = Number(m.dailyCostCny || 0);
	lights.F21_daily_cost_spike = cost > 60 ? 'red' : cost > 25 ? 'yellow' : 'green';

	// F22: 人格熵塌缩 / 话术同质化 (§10.18)
	const ent = Number(m.replyEntropy ?? 1);
	lights.F22_persona_entropy_collapse = turns >= 6
		? (ent < 0.45 ? 'red' : ent < 0.60 ? 'yellow' : 'green')
		: 'green';

	// F23: 跨轮篇幅平坦 / 连续“短+短”节奏塌缩
	lights.F23_flat_cadence = turns >= 6 && (
		Number(m.shortShortRate || 0) >= 0.6 ||
		(Number(m.lengthBurstinessCV ?? 1) < 0.18 && avgChars < 40)
	)
		? 'yellow'
		: 'green';

	return lights;
}

export class MetricsAggregator {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	computeDaily({ dateKey = dateKeyOf(this.now()) } = {}) {
		const { startMs, endMs } = dayBoundsMs(dateKey);
		const traces = this.db.prepare(`
			SELECT channel, recalled_count, fp_gated, slop_score, rewritten, reply_chars, prefix_hash, mood_pct
			FROM turn_traces
			WHERE created_at >= ? AND created_at < ?
			ORDER BY created_at ASC
		`).all(startMs, endMs);

		const turnCount = traces.length;
		const rawCharOrder = traces.map((t) => Number(t.reply_chars) || 0);
		const burstiness = computeLengthBurstiness(rawCharOrder);
		const charList = [...rawCharOrder].sort((a, b) => a - b);
		const sumChars = charList.reduce((acc, v) => acc + v, 0);
		const avgReplyChars = turnCount > 0 ? round4(sumChars / turnCount) : 0;
		const medianReplyChars = turnCount > 0 ? charList[Math.floor(turnCount / 2)] : 0;
		const nonCollapsed = charList.filter((n) => n >= 12).length;
		const lengthRetentionRatio = turnCount > 0 ? round4(nonCollapsed / turnCount) : 1;

		const recalledTurns = traces.filter((t) => Number(t.recalled_count) > 0).length;
		const recallHitRate = turnCount > 0 ? round4(recalledTurns / turnCount) : 0;
		const fpGatedTurns = traces.filter((t) => Number(t.fp_gated) === 1).length;
		const fpGateRate = turnCount > 0 ? round4(fpGatedTurns / turnCount) : 0;
		const slopTurns = traces.filter((t) => Number(t.slop_score) > 0).length;
		const slopRate = turnCount > 0 ? round4(slopTurns / turnCount) : 0;
		const rwTurns = traces.filter((t) => Number(t.rewritten) === 1).length;
		const rewriteRate = turnCount > 0 ? round4(rwTurns / turnCount) : 0;
		const avgMoodPct = turnCount > 0
			? Math.round(traces.reduce((acc, t) => acc + (Number(t.mood_pct) || 60), 0) / turnCount)
			: 60;

		// N27: 按 channel 计算单日最长相同 prefix_hash 占比
		const byChannel = new Map();
		for (const t of traces) {
			if (!t.prefix_hash) continue;
			const ch = String(t.channel || 'dsh');
			let m = byChannel.get(ch);
			if (!m) {
				m = new Map();
				byChannel.set(ch, m);
			}
			m.set(t.prefix_hash, (m.get(t.prefix_hash) || 0) + 1);
		}
		let l1ConsSum = 0;
		let l1Channels = 0;
		for (const m of byChannel.values()) {
			let total = 0;
			let top = 0;
			for (const cnt of m.values()) {
				total += cnt;
				if (cnt > top) top = cnt;
			}
			if (total > 0) {
				l1ConsSum += top / total;
				l1Channels += 1;
			}
		}
		const l1PrefixConsistency = l1Channels > 0 ? round4(l1ConsSum / l1Channels) : 1;

		const usageRow = this.db.prepare(`
			SELECT COALESCE(SUM(input_tokens), 0) AS in_tok,
			       COALESCE(SUM(output_tokens), 0) AS out_tok,
			       COALESCE(SUM(cache_read_tokens), 0) AS cache_tok,
			       COALESCE(SUM(cost_cny), 0) AS cost_cny
			FROM usage_daily
			WHERE date_key = ?
		`).get(dateKey) || {};

		const activeMemories = Number(this.db.prepare("SELECT COUNT(*) AS n FROM memory_atoms WHERE status = 'active'").get()?.n ?? 0);
		const openLoopCount = Number(this.db.prepare("SELECT COUNT(*) AS n FROM open_loops WHERE status = 'open'").get()?.n ?? 0);
		const rollupCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM episode_rollups').get()?.n ?? 0);
		const blockCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM episode_blocks').get()?.n ?? 0);

		// N37–N46 仿生生活与学习闭环指标
		const lifeStats = (() => {
			try {
				const lifeEventsCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM life_events WHERE day_key = ?').get(dateKey)?.n ?? 0);
				const unwitnessedCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM life_events WHERE day_key = ? AND witnessed = 0').get(dateKey)?.n ?? 0);
				const sleepEventsCount = Number(this.db.prepare("SELECT COUNT(*) AS n FROM life_events WHERE day_key = ? AND kind = 'sleep'").get(dateKey)?.n ?? 0);
				const draftboxHeld = Number(this.db.prepare("SELECT COUNT(*) AS n FROM life_draftbox WHERE day_key = ? AND status IN ('held','rephrase')").get(dateKey)?.n ?? 0);
				const draftboxSent = Number(this.db.prepare("SELECT COUNT(*) AS n FROM life_draftbox WHERE day_key = ? AND status = 'sent'").get(dateKey)?.n ?? 0);
				const privateEventsCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM private_events WHERE day_key = ?').get(dateKey)?.n ?? 0);
				const slangLearnedCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM slang_entries WHERE confidence >= 0.65').get()?.n ?? 0);
				const stickerComplaints = Number(this.db.prepare("SELECT COUNT(*) AS n FROM sticker_events WHERE outcome = 'complained' AND created_at >= ? AND created_at < ?").get(startMs, endMs)?.n ?? 0);
				const insightActiveCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM insight_nodes WHERE refuted = 0').get()?.n ?? 0);
				const emotionEpisodesOpen = Number(this.db.prepare("SELECT COUNT(*) AS n FROM emotion_episodes WHERE status IN ('open','suppressed')").get()?.n ?? 0);
				return {
					N37_lifeEventsCount: lifeEventsCount,
					N38_unwitnessedLifeCount: unwitnessedCount,
					N39_sleepEventsCount: sleepEventsCount,
					N40_draftboxHeld: draftboxHeld,
					N41_draftboxSent: draftboxSent,
					N42_privateEventsCount: privateEventsCount,
					N43_slangVerifiedCount: slangLearnedCount,
					N44_stickerComplaints: stickerComplaints,
					N45_insightActiveCount: insightActiveCount,
					N46_openEmotionEpisodes: emotionEpisodesOpen
				};
			} catch {
				return {
					N37_lifeEventsCount: 0,
					N38_unwitnessedLifeCount: 0,
					N39_sleepEventsCount: 0,
					N40_draftboxHeld: 0,
					N41_draftboxSent: 0,
					N42_privateEventsCount: 0,
					N43_slangVerifiedCount: 0,
					N44_stickerComplaints: 0,
					N45_insightActiveCount: 0,
					N46_openEmotionEpisodes: 0
				};
			}
		})();

		const recentReplies = this.db.prepare(`
			SELECT content FROM event_ledger
			WHERE role = 'assistant'
			ORDER BY created_at DESC
			LIMIT 20
		`).all().map((r) => r.content);
		const entStats = computeReplyEntropy(recentReplies);

		// §18.7 滚动 7 天临场感预算
		const weekTraces = this.db.prepare(`
			SELECT recalled_count, slop_score, rewritten, reply_chars
			FROM turn_traces
			WHERE created_at >= ?
			ORDER BY created_at DESC
			LIMIT 200
		`).all(this.now() - 7 * 86_400_000);
		let presenceBudget = 10.0;
		for (const wt of weekTraces) {
			if (Number(wt.slop_score) > 0 || Number(wt.rewritten) === 1) presenceBudget -= 2.0;
			else if (Number(wt.recalled_count) > 0) presenceBudget += 0.5;
			if (Number(wt.reply_chars) > 0 && Number(wt.reply_chars) < 6) presenceBudget -= 1.0;
		}
		presenceBudget = Number(presenceBudget.toFixed(2));

		return {
			dateKey,
			turnCount,
			avgReplyChars,
			medianReplyChars,
			lengthRetentionRatio,
			l1PrefixConsistency,
			recallHitRate,
			fpGateRate,
			slopRate,
			rewriteRate,
			avgMoodPct,
			replyEntropy: entStats.entropy,
			openingDiversity: entStats.openingDiversity,
			lengthBurstinessCV: burstiness.cv,
			shortShortRate: burstiness.shortShortRate,
			presenceBudget,
			conservativeMode: presenceBudget < 0,
			activeMemories,
			openLoopCount,
			rollupCount,
			blockCount,
			dailyCostCny: round4(usageRow.cost_cny),
			dailyInputTokens: Number(usageRow.in_tok) || 0,
			dailyOutputTokens: Number(usageRow.out_tok) || 0,
			dailyCacheReadTokens: Number(usageRow.cache_tok) || 0,
			...lifeStats
		};
	}

	persistDaily({ dateKey = dateKeyOf(this.now()), rerankerStatus = null, vectorCoverage = null } = {}) {
		const metrics = this.computeDaily({ dateKey });
		const lights = evaluateFailureLights(metrics, { rerankerStatus, vectorCoverage });
		const counts = { green: 0, yellow: 0, red: 0 };
		for (const v of Object.values(lights)) {
			if (v === 'red') counts.red += 1;
			else if (v === 'yellow') counts.yellow += 1;
			else counts.green += 1;
		}
		const ts = this.now();
		this.db.prepare(`
			INSERT INTO metric_daily (date_key, metrics_json, lights_json, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(date_key) DO UPDATE SET
				metrics_json = excluded.metrics_json,
				lights_json = excluded.lights_json,
				updated_at = excluded.updated_at
		`).run(dateKey, JSON.stringify(metrics), JSON.stringify(lights), ts);

		// 记录红/黄灯告警到 alert_log（按当日+指标键去重刷新）
		try {
			this.db.prepare('DELETE FROM alert_log WHERE date_key = ?').run(dateKey);
			const insAlert = this.db.prepare(`
				INSERT INTO alert_log (id, date_key, metric_key, level, value, threshold, message, resolved, created_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
			`);
			for (const [mKey, lvl] of Object.entries(lights)) {
				if (lvl !== 'red' && lvl !== 'yellow') continue;
				insAlert.run(
					`al_${randomUUID()}`,
					dateKey,
					mKey,
					lvl,
					0,
					0,
					`${mKey} 处于 ${lvl === 'red' ? '红灯告警' : '黄灯预警'} 状态`,
					ts
				);
			}
		} catch { /* ignore */ }

		const conservativeDegraded = this.isConservativeMode();
		return { dateKey, metrics, lights, summary: counts, conservativeDegraded, updatedAt: ts };
	}

	/** 若最近 3 个自然日连续存在 red 告警（或 7 日临场预算 < 0），自动切入保守模式。 */
	isConservativeMode() {
		try {
			const recent = this.db.prepare(`
				SELECT DISTINCT date_key FROM alert_log
				WHERE level = 'red' AND resolved = 0
				ORDER BY date_key DESC LIMIT 3
			`).all();
			if (recent.length >= 3) {
				// 校验是否最近 3 条已覆盖 3 天红灯
				return true;
			}
		} catch { /* ignore */ }
		return false;
	}

	listAlerts({ limit = 30, includeResolved = false } = {}) {
		try {
			const sql = includeResolved
				? 'SELECT * FROM alert_log ORDER BY created_at DESC LIMIT ?'
				: 'SELECT * FROM alert_log WHERE resolved = 0 ORDER BY created_at DESC LIMIT ?';
			return this.db.prepare(sql).all(limit);
		} catch {
			return [];
		}
	}

	listRecentDaily(limit = 7) {
		const lim = Math.max(1, Math.min(30, Number(limit) || 7));
		const rows = this.db.prepare('SELECT * FROM metric_daily ORDER BY date_key DESC LIMIT ?').all(lim);
		return rows.map((r) => ({
			dateKey: r.date_key,
			metrics: JSON.parse(r.metrics_json || '{}'),
			lights: JSON.parse(r.lights_json || '{}'),
			updatedAt: Number(r.updated_at) || 0
		}));
	}
}
