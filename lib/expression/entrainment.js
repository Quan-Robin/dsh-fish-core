/**
 * entrainment.js —— 词汇/表面节奏趋同（EMA，仅调长度、标点、语气词与缩写频率，绝不篡改立场观点）
 * 与分人语言习惯档案（PersonDialectStore）。
 */

const SLANG_PARTICLE_RE = /(哈哈|hhh|草|绝了|笑死|离谱|嘶|呃|呜|emmm|确实|懂|啊这|好家伙)/gi;
const EN_CODE_SWITCH_RE = /\b[a-zA-Z]{2,14}\b/g;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]|\([╥╯^▽°Д▽<>_]+\)/gu;

function clamp01(v) {
	const n = Number(v);
	if (!Number.isFinite(n)) return 0;
	return Math.max(0, Math.min(1, n));
}

function round4(v) {
	return Number(Number(v || 0).toFixed(4));
}

export const BASE_STYLE_VECTOR = Object.freeze([
	0.25, // 0 charLenNorm (textLen / 120, capped at 1)
	0.12, // 1 punctDensity
	0.06, // 2 exclamRate
	0.08, // 3 questionRate
	0.04, // 4 ellipsisRate
	0.04, // 5 tildeRate
	0.08, // 6 laughRate
	0.04, // 7 emojiRate
	0.06, // 8 lineBreakRate
	0.10, // 9 slangParticleRate
	0.04, // 10 enCodeSwitchRate
	0.08  // 11 commaDensity
]);

/** 从单句提取 12 维表面风格特征向量（各维归一化至 [0, 1]）。 */
export function extractStyleVector(text = '') {
	const clean = String(text ?? '').trim();
	if (!clean) return [...BASE_STYLE_VECTOR];
	const chars = [...clean];
	const len = Math.max(1, chars.length);
	const invLen = 1 / len;

	const countMatches = (re) => {
		const m = clean.match(re);
		return m ? m.length : 0;
	};

	const charLenNorm = clamp01(len / 120);
	const allPunct = countMatches(/[，。！？、；：,.!?~…—]/g);
	const punctDensity = clamp01(allPunct * invLen * 4);
	const exclamRate = clamp01(countMatches(/[!！]/g) * 0.35);
	const questionRate = clamp01(countMatches(/[?？]/g) * 0.35);
	const ellipsisRate = clamp01(countMatches(/(\.\.\.|…+|。。。)/g) * 0.45);
	const tildeRate = clamp01(countMatches(/[~～]/g) * 0.4);
	const laughRate = clamp01(countMatches(/(哈哈+|嘿嘿|hhh+|233+|笑死|xswl)/gi) * 0.45);
	const emojiRate = clamp01(countMatches(EMOJI_RE) * 0.4);
	const lineBreakRate = clamp01(countMatches(/\n+/g) * 0.35);
	const slangParticleRate = clamp01(countMatches(SLANG_PARTICLE_RE) * 0.35);
	const enCodeSwitchRate = clamp01(countMatches(EN_CODE_SWITCH_RE) * 0.3);
	const commaDensity = clamp01(countMatches(/[，,]/g) * invLen * 6);

	return [
		round4(charLenNorm),
		round4(punctDensity),
		round4(exclamRate),
		round4(questionRate),
		round4(ellipsisRate),
		round4(tildeRate),
		round4(laughRate),
		round4(emojiRate),
		round4(lineBreakRate),
		round4(slangParticleRate),
		round4(enCodeSwitchRate),
		round4(commaDensity)
	];
}

export class EntrainmentEngine {
	constructor(db, { now = () => Date.now(), decay = 0.15 } = {}) {
		this.db = db;
		this.now = now;
		this.decay = Math.max(0.05, Math.min(0.4, Number(decay) || 0.15));
	}

	/** 观测对方一句的表面风格并做日内 EMA 更新；绝不触碰立场/事实表。 */
	observeUserMessage({ ownerId = 'user:master', text = '', intimacy = 0.35 } = {}) {
		const oid = String(ownerId || '').trim();
		const clean = String(text ?? '').trim();
		if (!oid || [...clean].length < 2) return null;

		const observed = extractStyleVector(clean);
		const alpha = round4(Math.min(0.35, 0.10 + 0.25 * clamp01(intimacy)));
		const row = this.db.prepare('SELECT vector_json, samples FROM style_profiles WHERE owner_id = ?').get(oid);
		let prevVec = [...BASE_STYLE_VECTOR];
		let prevSamples = 0;
		if (row) {
			prevSamples = Number(row.samples) || 0;
			try {
				const parsed = JSON.parse(row.vector_json);
				if (Array.isArray(parsed) && parsed.length === 12) {
					prevVec = parsed.map((x) => clamp01(x));
				}
			} catch { /* ignore */ }
		}

		const partnerVec = prevVec.map((p, i) => round4((1 - this.decay) * p + this.decay * observed[i]));
		const targetVec = BASE_STYLE_VECTOR.map((b, i) => round4(b + alpha * (partnerVec[i] - b)));
		const samples = prevSamples + 1;
		const ts = this.now();

		this.db.prepare(`
			INSERT INTO style_profiles (owner_id, vector_json, alpha, samples, updated_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(owner_id) DO UPDATE SET
				vector_json = excluded.vector_json,
				alpha = excluded.alpha,
				samples = excluded.samples,
				updated_at = excluded.updated_at
		`).run(oid, JSON.stringify(partnerVec), alpha, samples, ts);

		return { ownerId: oid, alpha, samples, partnerVec, targetVec };
	}

	getProfile(ownerId = 'user:master') {
		const oid = String(ownerId || '').trim();
		if (!oid) return null;
		const row = this.db.prepare('SELECT * FROM style_profiles WHERE owner_id = ?').get(oid);
		if (!row) return null;
		let partnerVec = [...BASE_STYLE_VECTOR];
		try {
			const parsed = JSON.parse(row.vector_json);
			if (Array.isArray(parsed) && parsed.length === 12) partnerVec = parsed.map(Number);
		} catch { /* ignore */ }
		const alpha = Math.min(0.35, Math.max(0.10, Number(row.alpha) || 0.15));
		const targetVec = BASE_STYLE_VECTOR.map((b, i) => round4(b + alpha * (partnerVec[i] - b)));
		return {
			ownerId: oid,
			alpha,
			samples: Number(row.samples) || 0,
			partnerVec,
			targetVec,
			updatedAt: Number(row.updated_at) || 0
		};
	}

	/** 生成单行表面节律微调提示（样本不足或接近基线时返回空字符串）。 */
	buildEntrainmentHint(ownerId = 'user:master', { minSamples = 3 } = {}) {
		const prof = this.getProfile(ownerId);
		if (!prof || prof.samples < minSamples) return '';
		const v = prof.targetVec;
		const cues = [];
		if (v[0] >= 0.34) cues.push('对方常发略长段落，可顺手展开具体细节');
		else if (v[0] <= 0.16) cues.push('对方说话简短利落，别一次堆太长');
		if (v[6] >= 0.16) cues.push('接话节奏可以更松弛带点笑意');
		if (v[1] <= 0.10) cues.push('标点偏少，少用正式句号分号');
		if (v[10] >= 0.12) cues.push('顺其自然夹带常用英文简词即可');
		if (cues.length === 0) return '';
		return `[对方表面节奏默契] ${cues.slice(0, 2).join('；')}（只微调表面节奏，保持原本立场与判断）。`;
	}
}

export class PersonDialectStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	get(ownerId = 'user:master') {
		const oid = String(ownerId || '').trim();
		if (!oid) return null;
		const row = this.db.prepare('SELECT * FROM person_dialect WHERE owner_id = ?').get(oid);
		if (!row) return null;
		let catchphrases = [];
		let insideJokes = [];
		try { catchphrases = JSON.parse(row.catchphrases_json || '[]'); } catch { catchphrases = []; }
		try { insideJokes = JSON.parse(row.inside_jokes_json || '[]'); } catch { insideJokes = []; }
		return {
			ownerId: oid,
			nickname: String(row.nickname || ''),
			lengthPref: String(row.length_pref || 'balanced'),
			catchphrases: Array.isArray(catchphrases) ? catchphrases : [],
			insideJokes: Array.isArray(insideJokes) ? insideJokes : [],
			updatedAt: Number(row.updated_at) || 0
		};
	}

	upsert(ownerId = 'user:master', { nickname, lengthPref, catchphrases, insideJokes } = {}) {
		const oid = String(ownerId || '').trim();
		if (!oid) return null;
		const prev = this.get(oid) || {
			nickname: '',
			lengthPref: 'balanced',
			catchphrases: [],
			insideJokes: []
		};
		const nextNick = nickname !== undefined ? String(nickname).trim().slice(0, 24) : prev.nickname;
		const allowedLen = ['short', 'balanced', 'detailed'];
		const nextLen = lengthPref && allowedLen.includes(String(lengthPref)) ? String(lengthPref) : prev.lengthPref;
		const normList = (arr, cap = 8) => [...new Set((Array.isArray(arr) ? arr : []).map((x) => String(x || '').trim().slice(0, 24)).filter(Boolean))].slice(0, cap);
		const nextCatch = catchphrases !== undefined ? normList(catchphrases, 8) : prev.catchphrases;
		const nextJokes = insideJokes !== undefined ? normList(insideJokes, 6) : prev.insideJokes;
		const ts = this.now();

		this.db.prepare(`
			INSERT INTO person_dialect (owner_id, nickname, length_pref, catchphrases_json, inside_jokes_json, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(owner_id) DO UPDATE SET
				nickname = excluded.nickname,
				length_pref = excluded.length_pref,
				catchphrases_json = excluded.catchphrases_json,
				inside_jokes_json = excluded.inside_jokes_json,
				updated_at = excluded.updated_at
		`).run(oid, nextNick, nextLen, JSON.stringify(nextCatch), JSON.stringify(nextJokes), ts);

		return this.get(oid);
	}

	observePhrase(ownerId = 'user:master', phrase = '', { asJoke = false } = {}) {
		const clean = String(phrase ?? '').trim().slice(0, 24);
		if (!clean || [...clean].length < 2) return null;
		const prev = this.get(ownerId) || { catchphrases: [], insideJokes: [] };
		if (asJoke) {
			return this.upsert(ownerId, { insideJokes: [clean, ...prev.insideJokes] });
		}
		return this.upsert(ownerId, { catchphrases: [clean, ...prev.catchphrases] });
	}

	renderDialectHint(ownerId = 'user:master') {
		const d = this.get(ownerId);
		if (!d) return '';
		const parts = [];
		if (d.nickname) parts.push(`称呼=${d.nickname}`);
		if (d.lengthPref === 'short') parts.push('偏好简短少废话');
		else if (d.lengthPref === 'detailed') parts.push('喜欢聊透细节');
		if (d.catchphrases.length > 0) parts.push(`常挂嘴边=${d.catchphrases.slice(0, 3).join('/')}`);
		if (d.insideJokes.length > 0) parts.push(`默契梗=${d.insideJokes.slice(0, 2).join('/')}`);
		if (parts.length === 0) return '';
		return `[对这位熟人的口癖] ${parts.join(' · ')}`.slice(0, 96);
	}
}
