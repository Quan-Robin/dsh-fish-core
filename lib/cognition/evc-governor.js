/**
 * evc-governor.js —— FBC-Loop C3：伴侣前额叶 EVC 仲裁与跨轮结果信用。
 *
 * Build vs. Borrow 策略：
 * - 理论借鉴 Shenhav, Botvinick, & Cohen (2013) 期望控制价值（EVC）；
 * - 在线更新算法直接复用仓内 stickers.js 已验证的 Beta-Bernoulli / 有界 EMA Bandit 范式；
 * - 原创部分：面向陪伴与 QQ 群聊的四项非对称效用函数（w_rel/w_mem/w_int/w_tok 硬钳制防讨好漂移）
 *   与下轮自然隐式反馈信用。
 */
import { createHash } from 'node:crypto';
import { ensureCognitionLoopTables } from './synaptic-tag.js';
import { applyEpistemicErrorCalibration, classifyFeedbackAttribution, decayEpistemicCalibration } from './metacognition.js';

export const EVC_ACTIONS = Object.freeze([
	'brief_ack',
	'warm_engage',
	'deep_reflect',
	'gentle_dmn_mention',
	'quiet_space'
]);

const WEIGHT_BOUNDS = Object.freeze({
	w_rel: [0.60, 1.40],
	w_mem: [0.40, 1.35],
	w_int: [0.50, 1.80],
	w_tok: [0.15, 0.90]
});

const DEFAULT_WEIGHTS = Object.freeze({
	alpha: 2.0,
	beta: 2.0,
	w_rel: 1.0,
	w_mem: 0.85,
	w_int: 0.95,
	w_tok: 0.35
});

const INITIALIZED_DBS = new WeakSet();

const NEG_FEEDBACK_RE = /(记错了|记串了|记混了|我什么时候说过|我哪有说|我没说过|不是我说的|搞错了|理解错了|别瞎编|胡说|乱说|先别问|别问了|别再问|别提了|不想聊|少说点|说错了|不是这个意思|不对|烦死|吵死了|别烦我|闭嘴|滚|不用你管|打断|没问你)/;
const TERSE_BRUSH_OFF_RE = /^(?:哦+|嗯+|行吧|好吧|随便|算了|呵呵|哈+|行|哦哦|嗯嗯)[。！!?.？~～]*$/;
const POS_FEEDBACK_RE = /(谢谢|哈哈|真的吗|后来呢|我也觉得|挺好|喜欢|开心|不错|牛|有道理|懂我|说到点子)/;

function clamp(v, lo, hi) {
	const n = Number(v);
	if (!Number.isFinite(n)) return lo;
	return Math.max(lo, Math.min(hi, n));
}

function normPart({ ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	const s = scope === 'group' ? 'group' : 'private';
	const g = s === 'group' ? String(groupId ?? '').trim() : '';
	const o = String(ownerId ?? 'user:master').trim() || 'user:master';
	return { ownerId: o, scope: s, groupId: g };
}

function ensureEvcTables(db) {
	if (!db || INITIALIZED_DBS.has(db)) return;
	ensureCognitionLoopTables(db);
	try {
		db.exec(`
			CREATE TABLE IF NOT EXISTS cognition_evc_bandit (
				bucket_key TEXT NOT NULL,
				action     TEXT NOT NULL,
				alpha      REAL NOT NULL DEFAULT 2.0,
				beta       REAL NOT NULL DEFAULT 2.0,
				w_rel      REAL NOT NULL DEFAULT 1.0,
				w_mem      REAL NOT NULL DEFAULT 0.85,
				w_int      REAL NOT NULL DEFAULT 0.95,
				w_tok      REAL NOT NULL DEFAULT 0.35,
				trials     INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (bucket_key, action)
			);
			CREATE TABLE IF NOT EXISTS cognition_turn_decisions (
				turn_id       TEXT PRIMARY KEY,
				owner_id      TEXT NOT NULL,
				scope         TEXT NOT NULL DEFAULT 'private',
				group_id      TEXT NOT NULL DEFAULT '',
				bucket_key    TEXT NOT NULL,
				action        TEXT NOT NULL,
				evc_score     REAL NOT NULL DEFAULT 0,
				features_json TEXT NOT NULL DEFAULT '{}',
				credited      INTEGER NOT NULL DEFAULT 0,
				credit_reward REAL NOT NULL DEFAULT 0,
				created_at    INTEGER NOT NULL,
				credited_at   INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS idx_evc_dec_part ON cognition_turn_decisions(owner_id, scope, group_id, credited, created_at DESC);
		`);
		INITIALIZED_DBS.add(db);
	} catch { /* ignore */ }
}

function readActionRow(db, bucketKey, action) {
	if (!db) return { ...DEFAULT_WEIGHTS, trials: 0 };
	try {
		const row = db.prepare(`
			SELECT alpha, beta, w_rel, w_mem, w_int, w_tok, trials
			FROM cognition_evc_bandit
			WHERE bucket_key = ? AND action = ?
		`).get(bucketKey, action);
		if (!row) return { ...DEFAULT_WEIGHTS, trials: 0 };
		return {
			alpha: Math.max(0.5, Number(row.alpha) || 2.0),
			beta: Math.max(0.5, Number(row.beta) || 2.0),
			w_rel: clamp(row.w_rel, WEIGHT_BOUNDS.w_rel[0], WEIGHT_BOUNDS.w_rel[1]),
			w_mem: clamp(row.w_mem, WEIGHT_BOUNDS.w_mem[0], WEIGHT_BOUNDS.w_mem[1]),
			w_int: clamp(row.w_int, WEIGHT_BOUNDS.w_int[0], WEIGHT_BOUNDS.w_int[1]),
			w_tok: clamp(row.w_tok, WEIGHT_BOUNDS.w_tok[0], WEIGHT_BOUNDS.w_tok[1]),
			trials: Number(row.trials) || 0
		};
	} catch {
		return { ...DEFAULT_WEIGHTS, trials: 0 };
	}
}

function actionFeatures(action, ctx) {
	const { isGroup, isBrief, isSupport, isDeepScene, crisis, distress, stressActive, windDownActive, salience, hasDmnThought, textLen } = ctx;
	const longInput = textLen >= 28;
	const calmOpen = !crisis && !distress && !stressActive && !windDownActive && !isGroup;

	switch (action) {
		case 'brief_ack':
			return {
				bond: isBrief || isGroup ? 0.52 : 0.28,
				continuity: isBrief ? 0.35 : 0.18,
				intrude: 0.08,
				effort: 0.12
			};
		case 'warm_engage':
			return {
				bond: isSupport ? 0.88 : (longInput ? 0.68 : 0.56),
				continuity: 0.52 + 0.18 * salience,
				intrude: windDownActive ? 0.52 : (isBrief ? 0.34 : (isGroup ? 0.28 : 0.16)),
				effort: 0.36
			};
		case 'deep_reflect':
			return {
				bond: (isSupport || isDeepScene || longInput) ? 0.86 : 0.34,
				continuity: (isDeepScene || salience >= 0.55 || longInput) ? 0.84 : 0.28,
				intrude: (isBrief || windDownActive) ? 0.72 : (isGroup ? 0.68 : (stressActive ? 0.35 : 0.22)),
				effort: 0.74
			};
		case 'gentle_dmn_mention':
			return {
				bond: (hasDmnThought && calmOpen) ? 0.76 : 0.05,
				continuity: (hasDmnThought && calmOpen) ? 0.90 : 0.02,
				intrude: (!hasDmnThought || !calmOpen || isBrief) ? 1.15 : 0.34,
				effort: 0.44
			};
		case 'quiet_space':
		default:
			return {
				bond: (windDownActive || crisis) ? 0.62 : (stressActive ? 0.50 : 0.20),
				continuity: 0.22,
				intrude: 0.04,
				effort: 0.05
			};
	}
}

function directiveForAction(action, { isGroup, crisis, stressActive } = {}) {
	if (crisis) return '';
	if (action === 'quiet_space') {
		return '[节奏校准] 这会儿别急着铺开讲大道理或连着抛问题，简短安稳地留出呼吸感就够了。';
	}
	if (action === 'brief_ack' && !isGroup && !stressActive) {
		return '[节奏校准] 顺嘴轻接一两句就好，别硬把短话撑成小作文。';
	}
	if (action === 'deep_reflect' && !isGroup) {
		return '[节奏校准] 对方这句分量不轻，值得认真接住脉络、把前因后果贴心揉碎了聊。';
	}
	return '';
}

/** 计算本轮动作的伴侣期望控制价值（EVC）并选出最优动作。 */
export function evaluateCompanionEvc(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	scene = 'casual_chat',
	shape = '',
	affectState = {},
	salience = 0.25,
	hasDmnThought = false,
	stressActive = false,
	windDownActive = false,
	userText = '',
	now = Date.now()
} = {}) {
	if (db) ensureEvcTables(db);
	const part = normPart({ ownerId, scope, groupId });
	const cleanScene = String(scene || 'casual_chat').slice(0, 32);
	const bucketKey = part.scope === 'private'
		? `private:${part.ownerId === 'user:master' ? 'master' : createHash('sha256').update(part.ownerId).digest('hex').slice(0, 8)}:${cleanScene}`
		: `group:${cleanScene}`;
	const crisis = Boolean(affectState?.crisis);
	const distress = Boolean(affectState?.distress) || Number(affectState?.tension || 0) >= 0.45;
	const isGroup = part.scope === 'group';
	const isBrief = shape === 'brief_ack' || [...String(userText || '').trim()].length <= 6;
	const isSupport = cleanScene === 'emotional_support' || distress;
	const isDeepScene = cleanScene === 'conflict_repair' || cleanScene === 'emotional_support';
	const ctx = {
		isGroup,
		isBrief,
		isSupport,
		isDeepScene,
		crisis,
		distress,
		stressActive: Boolean(stressActive),
		windDownActive: Boolean(windDownActive),
		salience: clamp(salience, 0, 1),
		hasDmnThought: Boolean(hasDmnThought),
		textLen: [...String(userText || '').trim()].length
	};

	const candidates = [];
	for (const action of EVC_ACTIONS) {
		if (action === 'gentle_dmn_mention' && (!hasDmnThought || crisis || distress || stressActive || windDownActive || isGroup)) {
			continue;
		}
		if (action === 'deep_reflect' && isGroup && !isDeepScene && ctx.textLen < 40) {
			continue;
		}
		const w = readActionRow(db, bucketKey, action);
		const feat = actionFeatures(action, ctx);
		const mean = w.alpha / (w.alpha + w.beta);
		const banditPrior = clamp((mean - 0.5) * 0.36, -0.18, 0.18);
		const bondTerm = w.w_rel * feat.bond;
		const memTerm = w.w_mem * feat.continuity;
		const intrudeTerm = w.w_int * feat.intrude;
		const effortTerm = w.w_tok * feat.effort;
		const evcScore = Number((bondTerm + memTerm - intrudeTerm - effortTerm + banditPrior).toFixed(4));
		candidates.push({
			action,
			evcScore,
			features: feat,
			components: {
				bond: Number(bondTerm.toFixed(3)),
				continuity: Number(memTerm.toFixed(3)),
				intrude: Number(intrudeTerm.toFixed(3)),
				effort: Number(effortTerm.toFixed(3)),
				banditPrior: Number(banditPrior.toFixed(3))
			},
			weights: {
				w_rel: w.w_rel,
				w_mem: w.w_mem,
				w_int: w.w_int,
				w_tok: w.w_tok,
				alpha: Number(w.alpha.toFixed(3)),
				beta: Number(w.beta.toFixed(3)),
				trials: w.trials
			}
		});
	}

	candidates.sort((a, b) => b.evcScore - a.evcScore);
	const best = candidates[0];
	const allowDmnMention = Boolean(
		hasDmnThought && !crisis && !distress && !stressActive && !windDownActive && !isGroup &&
		(best.action === 'gentle_dmn_mention' || (best.action === 'warm_engage' && !isBrief && salience < 0.7))
	);

	return {
		bucketKey,
		chosenAction: best.action,
		evcScore: best.evcScore,
		components: best.components,
		features: best.features,
		weights: best.weights,
		allowDmnMention,
		directive: directiveForAction(best.action, { isGroup, crisis, stressActive }),
		at: now
	};
}

/** 仅在非取消、非拒记轮次落盘一条轻量决策回执，供下轮信用反哺。 */
export function recordTurnDecision(db, {
	turnId,
	sessionId = '',
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	decision = null,
	now = Date.now()
} = {}) {
	if (!db || !turnId || !decision?.chosenAction) return false;
	ensureEvcTables(db);
	const part = normPart({ ownerId, scope, groupId });
	try {
		const feats = { ...(decision.features || {}), ...(sessionId ? { _sessionId: String(sessionId) } : {}) };
		db.prepare(`
			INSERT OR REPLACE INTO cognition_turn_decisions (
				turn_id, owner_id, scope, group_id, bucket_key, action, evc_score,
				features_json, credited, credit_reward, created_at, credited_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0)
		`).run(
			String(turnId),
			part.ownerId,
			part.scope,
			part.groupId,
			String(decision.bucketKey || `${part.scope}:casual_chat`),
			String(decision.chosenAction),
			Number(decision.evcScore) || 0,
			JSON.stringify(feats),
			now
		);
		return true;
	} catch {
		return false;
	}
}

/** M2 因果归因分流：返回 { kind, reward, penalizeEvc, calibrateEpistemic }。 */
export function detectOutcomeAttribution({ userText = '', affectState = {}, prevAction = '', boundaryDeclined = false } = {}) {
	const clean = String(userText || '').trim();
	if (!clean && !boundaryDeclined && !affectState?.hostile) {
		return { kind: 'neutral', reward: 0, penalizeEvc: false, calibrateEpistemic: false };
	}

	const attr = classifyFeedbackAttribution({ userText: clean, affectState, boundaryDeclined });
	if (attr.kind !== 'none') return attr;

	if (TERSE_BRUSH_OFF_RE.test(clean)) {
		const reward = (prevAction === 'deep_reflect' || prevAction === 'gentle_dmn_mention')
			? -0.45
			: (prevAction === 'warm_engage' ? -0.32 : 0.12);
		return { kind: 'terse_brush_off', reward, penalizeEvc: true, calibrateEpistemic: false };
	}
	if (affectState?.userGoodNews || POS_FEEDBACK_RE.test(clean)) {
		return { kind: 'positive', reward: 0.58, penalizeEvc: true, calibrateEpistemic: false };
	}
	return { kind: 'neutral', reward: 0, penalizeEvc: false, calibrateEpistemic: false };
}

/** 基于下轮自然语言与情绪信号提取有界隐式反馈 r_t ∈ [-1, 1]；歧义回复返回 0 不盲奖。 */
export function detectImplicitOutcomeReward({ userText = '', affectState = {}, prevAction = '' } = {}) {
	return detectOutcomeAttribution({ userText, affectState, prevAction }).reward;
}

/**
 * 复用 Beta-Bernoulli（带轻遗忘因子 0.985）与有界 EMA（默认 eta=0.04）反哺上一轮未结转决策。
 * 硬钳制所有权重在安全区间内，防止越聊越讨好（sycophancy）或震荡越界。
 */
export function applyTurnOutcomeCredit(db, {
	ownerId = 'user:master',
	scope = 'private',
	groupId = '',
	sessionId = '',
	boundaryDeclined = false,
	userText = '',
	affectState = {},
	eta = 0.04,
	maxWindowMs = 4 * 3_600_000,
	rewardOverride = null,
	onAccept = null,
	expectedTurn = '',
	now = Date.now()
} = {}) {
	if (!db) return { credited: false, reason: 'no_db' };
	ensureEvcTables(db);
	const part = normPart({ ownerId, scope, groupId });
	const pending = db.prepare(`
		SELECT * FROM cognition_turn_decisions
		WHERE owner_id = ? AND scope = ? AND group_id = ? AND credited = 0 AND created_at >= ?
		ORDER BY created_at DESC LIMIT 1
	`).get(part.ownerId, part.scope, part.groupId, now - Math.max(60_000, Number(maxWindowMs) || 4 * 3_600_000));
	if (!pending || (expectedTurn && pending.turn_id !== expectedTurn)) return { credited: false, reason: 'no_pending' };
	if (onAccept) {
		// 等待期间若已由别的窗口结清，不能把本条反馈转记给别的回答。
		const result = { credited: false };
		onAccept(() => Object.assign(result, applyTurnOutcomeCredit(db, {
			ownerId, scope, groupId, sessionId, boundaryDeclined, userText, affectState, eta,
			maxWindowMs, rewardOverride, now, expectedTurn: pending.turn_id
		})));
		return result;
	}

	let features = { bond: 0.4, continuity: 0.4, intrude: 0.2, effort: 0.3 };
	try {
		const parsed = JSON.parse(pending.features_json || '{}');
		if (parsed && typeof parsed === 'object') features = { ...features, ...parsed };
	} catch { /* ignore */ }

	// 跨会话不再沿用上一会话的待结算决策，直接中性结清避免误归因
	if (features._sessionId && sessionId && String(features._sessionId) !== String(sessionId)) {
		db.prepare('UPDATE cognition_turn_decisions SET credited = 1, credit_reward = 0, credited_at = ? WHERE turn_id = ?')
			.run(now, pending.turn_id);
		return { credited: false, reason: 'session_changed', turnId: pending.turn_id };
	}

	const attribution = (rewardOverride !== null && rewardOverride !== undefined)
		? { kind: 'override', reward: clamp(rewardOverride, -1, 1), penalizeEvc: true, calibrateEpistemic: false }
		: detectOutcomeAttribution({ userText, affectState, prevAction: pending.action, boundaryDeclined });
	const reward = attribution.reward;

	db.prepare(`
		UPDATE cognition_turn_decisions
		SET credited = 1, credit_reward = ?, credited_at = ?
		WHERE turn_id = ?
	`).run(Number(reward.toFixed(4)), now, pending.turn_id);

	const cur = readActionRow(db, pending.bucket_key, pending.action);
	let epistemicCalibration = null;
	if (attribution.calibrateEpistemic) {
		epistemicCalibration = applyEpistemicErrorCalibration(db, {
			ownerId: part.ownerId,
			scope: part.scope,
			groupId: part.groupId,
			recalledIds: Array.isArray(features._recalledIds) ? features._recalledIds : [],
			scene: features._scene || 'casual_chat',
			highestTier: features._highestTier || '',
			now
		});
	}

	if (!attribution.penalizeEvc) {
		return {
			credited: true,
			neutral: Math.abs(reward) < 0.05,
			attribution: attribution.kind,
			evcUpdated: false,
			reward: Number(reward.toFixed(4)),
			action: pending.action,
			bucketKey: pending.bucket_key,
			weights: cur,
			...(epistemicCalibration ? { epistemicCalibration } : {})
		};
	}

	if (Math.abs(reward) < 0.05) {
		return { credited: true, neutral: true, attribution: attribution.kind, evcUpdated: false, reward: 0, action: pending.action, bucketKey: pending.bucket_key, weights: cur };
	}

	const step = clamp(eta, 0.005, 0.08);
	const posInc = reward > 0 ? reward : 0;
	const negInc = reward < 0 ? Math.abs(reward) : 0;
	const nextAlpha = Number(clamp(cur.alpha * 0.985 + posInc, 0.5, 40).toFixed(4));
	const nextBeta = Number(clamp(cur.beta * 0.985 + negInc, 0.5, 40).toFixed(4));
	const nextWRel = Number(clamp(cur.w_rel + step * reward * (Number(features.bond) || 0), WEIGHT_BOUNDS.w_rel[0], WEIGHT_BOUNDS.w_rel[1]).toFixed(4));
	const nextWMem = Number(clamp(cur.w_mem + step * reward * (Number(features.continuity) || 0), WEIGHT_BOUNDS.w_mem[0], WEIGHT_BOUNDS.w_mem[1]).toFixed(4));
	const nextWInt = Number(clamp(cur.w_int - step * reward * (Number(features.intrude) || 0), WEIGHT_BOUNDS.w_int[0], WEIGHT_BOUNDS.w_int[1]).toFixed(4));
	const nextWTok = Number(clamp(cur.w_tok - step * reward * (Number(features.effort) || 0), WEIGHT_BOUNDS.w_tok[0], WEIGHT_BOUNDS.w_tok[1]).toFixed(4));
	const nextTrials = cur.trials + 1;

	db.prepare(`
		INSERT INTO cognition_evc_bandit (bucket_key, action, alpha, beta, w_rel, w_mem, w_int, w_tok, trials, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(bucket_key, action) DO UPDATE SET
			alpha = excluded.alpha,
			beta = excluded.beta,
			w_rel = excluded.w_rel,
			w_mem = excluded.w_mem,
			w_int = excluded.w_int,
			w_tok = excluded.w_tok,
			trials = excluded.trials,
			updated_at = excluded.updated_at
	`).run(pending.bucket_key, pending.action, nextAlpha, nextBeta, nextWRel, nextWMem, nextWInt, nextWTok, nextTrials, now);

	if (attribution.kind === 'positive') {
		decayEpistemicCalibration(db, { ownerId: part.ownerId, scope: part.scope, groupId: part.groupId, now });
	}

	return {
		credited: true,
		neutral: false,
		attribution: attribution.kind,
		evcUpdated: true,
		turnId: pending.turn_id,
		bucketKey: pending.bucket_key,
		action: pending.action,
		reward: Number(reward.toFixed(4)),
		weights: { w_rel: nextWRel, w_mem: nextWMem, w_int: nextWInt, w_tok: nextWTok, alpha: nextAlpha, beta: nextBeta, trials: nextTrials },
		...(epistemicCalibration ? { epistemicCalibration } : {})
	};
}

/** 供 C4 遥测使用的脱敏 EVC 状态摘要。 */
export function getEvcTelemetry(db, { ownerId = 'user:master', scope = 'private', groupId = '' } = {}) {
	if (!db) return { lastDecision: null, lastCredit: null, trackedBuckets: 0 };
	ensureEvcTables(db);
	const part = normPart({ ownerId, scope, groupId });
	try {
		const lastDecision = db.prepare(`
			SELECT bucket_key, action, evc_score, credited, credit_reward, created_at
			FROM cognition_turn_decisions
			WHERE owner_id = ? AND scope = ? AND group_id = ?
			ORDER BY created_at DESC LIMIT 1
		`).get(part.ownerId, part.scope, part.groupId) || null;
		const lastCredit = db.prepare(`
			SELECT bucket_key, action, credit_reward, credited_at
			FROM cognition_turn_decisions
			WHERE owner_id = ? AND scope = ? AND group_id = ? AND credited = 1
			ORDER BY credited_at DESC LIMIT 1
		`).get(part.ownerId, part.scope, part.groupId) || null;
		const trackedBuckets = Number(db.prepare('SELECT COUNT(*) AS n FROM cognition_evc_bandit').get()?.n ?? 0);
		return { lastDecision, lastCredit, trackedBuckets };
	} catch {
		return { lastDecision: null, lastCredit: null, trackedBuckets: 0 };
	}
}
