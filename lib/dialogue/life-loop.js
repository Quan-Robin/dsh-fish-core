/**
 * life-loop.js —— 群聊/私聊自然梗学习（SlangStore）、每晚精简日记（DiaryWriter）
 * 与实时批处理 + 历史回溯群聊学习器（GroupLearner）。
 */
import { exitHandoffFrom } from '../memory/chunker.js';
import { randomUUID } from 'node:crypto';
import { addNote, updateNote } from '../memory/notes.js';
import { mayProjectEvent, DURABLE_ATOM_SQL } from '../memory/projection.js';
import { addMemory, bigramDice, defaultImportanceFor, isLiveAtom, isLiveEvent } from '../memory/store.js';
import { groupName, unavailableQuote } from '../memory/group-turns.js';
import { getKv, resolveOrCreateQqPerson, setKv } from '../memory/db.js';
import { dateKeyOf } from '../models/router.js';
import { localDay } from '../memory/local-day.js';
import { parseLlmJson } from '../models/llm-caller.js';
import { isCleanLearningLine, scoreFishStyle } from '../channels/fish-shield.js';
import { scoreSlop } from '../expression/slop-gate.js';
import { BatchSlangLearner, bayesianConfidence, listSlangBatches, recordSlangHit, rollbackSlangBatch } from './batch-learner.js';
import { blockedGroupIds, learningQqId } from './learning-sources.js';

const MAX_LEARNED_EXPRESSIONS = 40;
const MAX_HUMAN_SAMPLES = 24;
const normExprText = (s) => String(s ?? '').replace(/[\s，。！？、；："'“”‘’()（）\[\]【】~～!?,.;:\-]+/g, '').toLowerCase();
const EXPR_META_PREFIX_RE = /^(?:(?:嘴硬|反问|自嘲|吐槽|调侃|夸张|迷糊|打赌|装傻)(?:[+＋/／](?:嘴硬|反问|自嘲|吐槽|调侃|夸张|迷糊|打赌|装傻|重复))?)[：:]\s*/;
const TRANSIENT_TECH_STYLE_RE = /(?:JSON|花括号|序列化|报错|接口|字段|调试)/i;

export class SlangStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	learn({
		scope = 'global',
		term,
		meaning,
		confidence = 0.7,
		scopeKind = '',
		exampleReply = '',
		situation = '',
		register = 'casual',
		evidenceJson = '[]',
		learnedBatch = ''
	}) {
		const cleanTerm = String(term ?? '').trim().slice(0, 32);
		const cleanMeaning = String(meaning ?? '').trim().slice(0, 120);
		if (!cleanTerm || !cleanMeaning) return { ok: false, reason: 'empty' };
		if (!/^[A-Za-z0-9_\-\s]{2,16}$/.test(cleanTerm) && [...cleanTerm].length > 10) {
			return { ok: false, reason: 'term_too_long' };
		}
		if (!isCleanLearningLine(cleanTerm).clean && [...cleanTerm].length >= 3) {
			return { ok: false, reason: 'polluted_term' };
		}
		const cleanScope = String(scope || 'global');
		const inferredKind = scopeKind || (cleanScope.startsWith('group:') ? 'group' : (cleanScope.startsWith('private:') ? 'dm' : 'both'));
		const cleanExample = String(exampleReply ?? '').trim().slice(0, 80);
		const cleanSituation = String(situation ?? '').trim().slice(0, 80);
		const cleanRegister = ['casual', 'meme', 'teasing', 'formal'].includes(register) ? register : 'casual';
		const cleanEvJson = typeof evidenceJson === 'string' ? evidenceJson : JSON.stringify(evidenceJson ?? []);
		const ts = this.now();
		const prev = this.db.prepare('SELECT id, confidence FROM slang_entries WHERE scope = ? AND term = ?').get(cleanScope, cleanTerm);
		const nextConf = bayesianConfidence(prev?.confidence ?? null, confidence);
		this.db.prepare(`
			INSERT INTO slang_entries (
				id, scope, scope_kind, term, meaning, example_reply, situation, register,
				evidence_json, learned_batch, confidence, use_count, updated_at
			)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
			ON CONFLICT(scope, term) DO UPDATE SET
				scope_kind = excluded.scope_kind,
				meaning = excluded.meaning,
				example_reply = CASE WHEN excluded.example_reply <> '' THEN excluded.example_reply ELSE slang_entries.example_reply END,
				situation = CASE WHEN excluded.situation <> '' THEN excluded.situation ELSE slang_entries.situation END,
				register = excluded.register,
				evidence_json = CASE WHEN excluded.evidence_json <> '[]' THEN excluded.evidence_json ELSE slang_entries.evidence_json END,
				learned_batch = CASE WHEN excluded.learned_batch <> '' THEN excluded.learned_batch ELSE slang_entries.learned_batch END,
				confidence = excluded.confidence,
				use_count = slang_entries.use_count + 1,
				updated_at = excluded.updated_at
		`).run(
			randomUUID(), cleanScope, inferredKind, cleanTerm, cleanMeaning, cleanExample,
			cleanSituation, cleanRegister, cleanEvJson, String(learnedBatch || ''), nextConf, ts
		);
		return { ok: true, term: cleanTerm, scopeKind: inferredKind, confidence: nextConf };
	}

	recordHit({ scope = 'global', term, positive = true } = {}) {
		return recordSlangHit(this.db, { scope, term, positive, now: this.now() });
	}

	listBatches() {
		return listSlangBatches(this.db);
	}

	rollbackBatch(batchId = '') {
		return rollbackSlangBatch(this.db, batchId, this.now());
	}

	removeById(id) {
		const clean = String(id ?? '').trim();
		if (!clean) return false;
		return this.db.prepare('DELETE FROM slang_entries WHERE id = ?').run(clean).changes > 0;
	}

	listAllScopes() {
		return this.db.prepare('SELECT scope, COUNT(*) AS count FROM slang_entries GROUP BY scope ORDER BY count DESC, scope ASC').all();
	}

	/** 仅读取 global + 当前精确作用域（group:<id> 绝不混合别的群或私聊黑话）。 */
	listScoped({ scope = 'global', limit = 6 } = {}) {
		const scopes = scope && scope !== 'global' ? ['global', String(scope)] : ['global'];
		const ph = scopes.map(() => '?').join(',');
		return this.db.prepare(`
			SELECT * FROM slang_entries
			WHERE scope IN (${ph}) AND confidence >= 0.45
			ORDER BY use_count DESC, updated_at DESC
			LIMIT ?
		`).all(...scopes, limit);
	}

	// 聊天候选先看原话，再看热度。旧词留在管理列表里，不主动凑数；直接提到仍能唤回。
	_turnCandidates(scope, text, since) {
		return this.db.prepare(`
			SELECT * FROM slang_entries AS s
			WHERE scope IN (?, 'global') AND confidence >= 0.45
			  AND (instr(?, term) > 0 OR updated_at BETWEEN ? AND ?)
			  AND (scope = ? OR NOT EXISTS (
				SELECT 1 FROM slang_entries AS local
				WHERE local.scope = ? AND local.term = s.term AND local.confidence >= 0.45
			  ))
			ORDER BY (instr(?, term) > 0) DESC, (scope = ?) DESC, use_count DESC, updated_at DESC
			LIMIT 16
		`).all(scope, text, since, this.now(), scope, scope, text, scope);
	}
}

export class DiaryWriter {
	constructor(db, { now = () => Date.now(), completeFn = null, router = null, getConfig = null, log = () => {} } = {}) {
		this.db = db;
		this.now = now;
		this.completeFn = completeFn;
		this.router = router;
		this.getConfig = getConfig;
		this.log = log;
	}

	_findExistingDiary(ownerId, dateKey) {
		try {
			return this.db.prepare(`
				SELECT id, revision, title FROM memory_notes
				WHERE owner_id = ? AND scope = 'private' AND archived = 0 AND (tags LIKE ? OR title = ?)
				ORDER BY updated_at DESC LIMIT 1
			`).get(String(ownerId), `%diary,${dateKey}%`, `日常日记 · ${dateKey}`) || null;
		} catch {
			return null;
		}
	}

	_collectDayContext({ ownerId = 'user:master', dateKey }) {
		const now = this.now();
		const day = localDay(dateKey);
		if (!day) return null;
		const dayStart = day.start;
		const dayEnd = Math.min(day.end, now + 1);
		const eligible = row => !(row.role === 'user' && !row.channel_id.startsWith('group:') && exitHandoffFrom(row.content)) && isLiveEvent(this.db, row, now) &&
			mayProjectEvent(this.db, row.id, { now, group: row.channel_id.startsWith('group:') });
		const rows = this.db.prepare(`
			SELECT id, owner_id, role, content, channel_id, created_at FROM event_ledger
			WHERE owner_id = ? AND channel_id NOT LIKE 'group:%' AND content <> '[本轮不记忆]'
			  AND created_at >= ? AND created_at < ?
			ORDER BY created_at ASC
			LIMIT 60
		`).all(String(ownerId), dayStart, dayEnd).filter(eligible);
		const groupRows = this.db.prepare(`
			SELECT id, owner_id, role, content, channel_id, created_at FROM event_ledger
			WHERE owner_id = ? AND channel_id LIKE 'group:%' AND role IN ('user', 'assistant')
			  AND content <> '[本轮不记忆]' AND created_at >= ? AND created_at < ?
			ORDER BY created_at ASC
			LIMIT 25
		`).all(String(ownerId), dayStart, dayEnd).filter(eligible);
		const memoryRows = this.db.prepare(`
			SELECT * FROM memory_atoms m
			WHERE owner_id = ? AND scope IN ('private','shared') AND status = 'active' AND ${DURABLE_ATOM_SQL}
			  AND created_at >= ? AND created_at < ?
			  AND valid_from < ? AND valid_to = 0
			ORDER BY importance DESC, created_at DESC
			LIMIT 10
		`).all(String(ownerId), dayStart, dayEnd, dayEnd).filter(row => isLiveAtom(this.db, row, { now }));
		return {
			sources: {
				privateChat: Boolean(rows.length || memoryRows.length),
				ownerIds: [ownerId],
				eventIds: [...rows, ...groupRows].map(r => r.id),
				memoryIds: memoryRows.map(m => m.id),
				groupIds: groupRows.map(r => r.channel_id.slice(6))
			},
			rows,
			groupRows,
			memoryRows,
			totalCount: rows.length + groupRows.length
		};
	}

	_saveOrUpdateDiary({ ownerId, dateKey, title, summary, body, sources, force = false, count = 0, narrative = false }) {
		const existing = this._findExistingDiary(ownerId, dateKey);
		if (existing && !force) {
			return { written: false, reason: 'already_exists', noteId: existing.id, dateKey, count };
		}
		if (existing && force) {
			updateNote(this.db, {
				id: existing.id,
				title,
				summary,
				tags: `diary,${dateKey}`,
				body, sources,
				now: this.now()
			});
			return { written: true, updated: true, narrative, noteId: existing.id, dateKey, count };
		}
		const note = addNote(this.db, {
			ownerId,
			scope: 'private',
			title,
			summary,
			tags: `diary,${dateKey}`,
			body, sources,
			now: this.now()
		});
		return { written: true, updated: false, narrative, noteId: note.id, dateKey, count };
	}

	/** 从当日 event_ledger 与记忆提炼一条精简日记存入 Tier 2 memory_notes（同步离线版本）。 */
	writeDailyDiary({ ownerId = 'user:master', dateKey = dateKeyOf(this.now()), force = false, allowQuietDay = false } = {}) {
		const existing = this._findExistingDiary(ownerId, dateKey);
		if (existing && !force) {
			return { written: false, reason: 'already_exists', noteId: existing.id, dateKey };
		}
		const ctx = this._collectDayContext({ ownerId, dateKey });
		if (!ctx) return { written: false, reason: 'invalid_date', dateKey };
		if (ctx.totalCount === 0 && ctx.memoryRows.length === 0) {
			if (!allowQuietDay) return { written: false, reason: 'no_events', dateKey };
			const personaName = String(this.getConfig?.()?.persona?.name || '小鱼').trim();
			const quietBody = `${dateKey} 今天海面很安静，没有太多正经对话。${personaName}在海底晃悠发了一会儿呆，等着明天再一起冒泡。`;
			return this._saveOrUpdateDiary({
				ownerId, sources: ctx.sources,
				dateKey,
				title: `日常日记 · ${dateKey}`,
				summary: `${dateKey} 安静日常小记`,
				body: quietBody,
				force,
				count: 0,
				narrative: false
			});
		}

		const personaName = String(this.getConfig?.()?.persona?.name || '小鱼').trim();
		const masterName = String(this.getConfig?.()?.persona?.masterName || '主人').trim();
		const highlights = ctx.rows
			.filter((r) => String(r.content ?? '').trim().length >= 4)
			.slice(0, 10)
			.map((r) => `- ${r.role === 'user' ? masterName : personaName}: ${String(r.content).replace(/\s+/g, ' ').slice(0, 80)}`);
		const groupHighlights = ctx.groupRows
			.filter((r) => String(r.content ?? '').trim().length >= 4)
			.slice(0, 5)
			.map((r) => `- [群聊] ${r.role === 'user' ? masterName : personaName}: ${String(r.content).replace(/\s+/g, ' ').slice(0, 80)}`);
		const memHighlights = ctx.memoryRows
			.slice(0, 5)
			.map((m) => `- [记下的事] ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 80)}`);

		const title = `日常日记 · ${dateKey}`;
		const bodyParts = [
			`日期：${dateKey}，今天共记下 ${ctx.totalCount} 条互动片段${ctx.memoryRows.length ? `、${ctx.memoryRows.length} 条重要沉淀` : ''}。`,
			...highlights,
			...groupHighlights,
			...memHighlights
		];
		return this._saveOrUpdateDiary({
			ownerId, sources: ctx.sources,
			dateKey,
			title,
			summary: `${dateKey} 对话 ${ctx.totalCount} 条要点摘录`,
			body: bodyParts.join('\n'),
			force,
			count: ctx.totalCount,
			narrative: false
		});
	}

	/** 优先调用低成本非思考 LLM 生成第一人称连贯叙事日记；无模型或失败时自动回退精简摘录。 */
	async writeDailyDiaryAsync({ ownerId = 'user:master', dateKey = dateKeyOf(this.now()), force = false, allowQuietDay = false } = {}) {
		const existing = this._findExistingDiary(ownerId, dateKey);
		if (existing && !force) {
			return { written: false, reason: 'already_exists', noteId: existing.id, dateKey };
		}
		const ctx = this._collectDayContext({ ownerId, dateKey });
		if (!ctx) return { written: false, reason: 'invalid_date', dateKey };
		if (ctx.totalCount === 0 && ctx.memoryRows.length === 0) {
			return this.writeDailyDiary({ ownerId, dateKey, force, allowQuietDay });
		}

		if (typeof this.completeFn === 'function') {
			const personaName = String(this.getConfig?.()?.persona?.name || '小鱼').trim();
			const masterName = String(this.getConfig?.()?.persona?.masterName || '主人').trim();
			const lines = [
				...ctx.rows.slice(0, 24).map((r) => `${r.role === 'user' ? masterName : personaName}: ${String(r.content || '').replace(/\s+/g, ' ').slice(0, 110)}`),
				...ctx.groupRows.slice(0, 10).map((r) => `[群聊(${String(r.channel_id || '').slice(6)})] ${r.role === 'user' ? masterName : personaName}: ${String(r.content || '').replace(/\s+/g, ' ').slice(0, 100)}`)
			];
			const memLines = ctx.memoryRows.slice(0, 8).map((m) => `- (${m.kind}) ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 100)}`);
			const prompt = [
				`你是「${personaName}」，正在写给「${masterName}」看的每日睡前叙事日记（日期：${dateKey}）。`,
				'请严格根据以下真实聊天碎片与记忆写成一篇 120–320 字的自然第一人称叙事日记：',
				'- 像真实女孩子写手账/日记那样有温度、有画面感，禁止列清单或流水账编号；',
				'- 只能写素材里确实发生过的事与心情感受，严禁编造未出现的事件；',
				'- 输出 JSON：{"title":"日常日记 · ' + dateKey + '","summary":"一句<=30字概括今日","body":"完整日记正文"}',
				'',
				'【今日互动碎片】',
				lines.join('\n') || '（无详细对话内容）',
				memLines.length > 0 ? '\n【今日记下的事】\n' + memLines.join('\n') : ''
			].filter(Boolean).join('\n');

			try {
				const route = this.router?.selectRoute?.({ taskType: 'digest', channel: 'dsh' }) ?? { model: 'deepseek-flash', reasoningEffort: 'off', temperature: 0.7 };
				const res = await this.completeFn({
					route,
					prompt,
					taskType: 'diary',
					maxTokens: 700,
					temperature: 0.7
				});
				// 异步期间删人/撤回/更改许可时，不能把混合旧稿继续保存为日记。
				if (JSON.stringify(ctx) !== JSON.stringify(this._collectDayContext({ ownerId, dateKey }))) {
					return this.writeDailyDiary({ ownerId, dateKey, force, allowQuietDay: false });
				}
				if (res?.ok && res.text) {
					const parsed = parseLlmJson(res.text);
					let title = `日常日记 · ${dateKey}`;
					let summary = `${dateKey} 叙事日记`;
					let body = '';
					if (parsed && typeof parsed === 'object' && String(parsed.body || '').trim().length >= 20) {
						title = String(parsed.title || title).trim().slice(0, 60) || title;
						summary = String(parsed.summary || summary).trim().slice(0, 90) || summary;
						body = String(parsed.body).trim();
					} else {
						const raw = String(res.text).replace(/```json|```/gi, '').trim();
						if (raw.length >= 20 && !raw.startsWith('{')) {
							body = raw.slice(0, 800);
						}
					}
					if (body) {
						return this._saveOrUpdateDiary({
							ownerId, sources: ctx.sources,
							dateKey,
							title,
							summary,
							body,
							force,
							count: ctx.totalCount,
							narrative: true
						});
					}
				}
			} catch (err) {
				this.log?.('warn', `[fish-core] LLM 叙事日记生成失败，回退精简摘录 (${dateKey}): ${err?.message ?? err}`);
			}
		}

		return this.writeDailyDiary({ ownerId, dateKey, force, allowQuietDay: false });
	}

	/** 每天自动检查并补齐过去 lookbackDays 天（仅首次使用之后有互动日/昨天）以及今晚到达时段后的今日日记。 */
	async ensureDailyDiaries({ ownerId = 'user:master', lookbackDays = 7, dailyHour = 22, includeQuietToday = true } = {}) {
		const nowTs = this.now();
		const writtenDates = [];
		const skippedDates = [];
		let earliestAt = 0;
		try {
			const row = this.db.prepare(`SELECT MIN(created_at) AS min_at FROM event_ledger
				WHERE owner_id = ? AND content <> '[本轮不记忆]'`).get(String(ownerId));
			earliestAt = Number(row?.min_at || 0);
		} catch { /* ignore */ }

		const days = Math.min(30, Math.max(1, Math.floor(Number(lookbackDays) || 7)));
		const todayKey = dateKeyOf(nowTs);
		for (let d = days; d >= 1; d--) {
			const { key: dayKey, end: dayEnd } = localDay(todayKey, -d);
			if (!earliestAt || dayEnd <= earliestAt) {
				skippedDates.push(dayKey);
				continue;
			}
			const existing = this._findExistingDiary(ownerId, dayKey);
			if (existing) {
				skippedDates.push(dayKey);
				continue;
			}
			const allowQuiet = d === 1 && includeQuietToday;
			const out = await this.writeDailyDiaryAsync({ ownerId, dateKey: dayKey, force: false, allowQuietDay: allowQuiet });
			if (out?.written) writtenDates.push(dayKey);
			else skippedDates.push(dayKey);
		}

		const hour = new Date(nowTs).getHours();
		if (hour >= dailyHour && !this._findExistingDiary(ownerId, todayKey)) {
			const outToday = await this.writeDailyDiaryAsync({ ownerId, dateKey: todayKey, force: false, allowQuietDay: includeQuietToday });
			if (outToday?.written) writtenDates.push(todayKey);
			else skippedDates.push(todayKey);
		}

		return { ok: true, writtenDates, skippedDates };
	}
}

export const GROUP_EXTRACT_STATIC_HEADER = [
	'你是后台群聊观察器。请分析下面这一批来自指定群聊/私聊的真实聊天消息，提炼高价值信息，严格只输出一个 JSON 对象（不要加解释或多余文字）。',
	'输出结构：',
	'{',
	'  "fish_ratio": 0.0,',
	'  "style": "用一句话(<=60字)概括该群长期稳定的整体语气、节奏、常用语气词或吐槽方式（不要写正在聊的一次性技术故障/JSON报错等临时话题），没有新发现可留空",',
	'  "terms": [{"term": "群内黑话/外号/缩写/高频口头禅(2-10字)", "meaning": "释义与用法语境(<=60字)"}],',
	'  "expressions": [{"situation": "通用说话场合(<=20字)", "style": "可直接复用的自然接话口语/吐槽习惯(<=20字，禁止包含霸总认领腔“我认了/锅是我开的”及格式分类标签前缀)", "source": 1}],',
	'  "memories": [{"target": "group|speaker", "speakerName": "当target=speaker时填写说话人昵称", "kind": "fact|preference|event|boundary", "content": "具体有价值的事实/偏好/事件(10-60字)", "keywords": "空格分隔关键词", "importance": 0.44}],',
	'  "speakerAssessments": [{"speakerName": "发言人昵称", "tier": "human|high_humanlike_ai|low_quality_bot", "humanlikeScore": 65, "confidence": 0.85, "reason": "判断依据(严格看多轮真实语感，宁缺毋滥，严禁只看昵称)"}],',
	'  "adaptiveSignals": {"humanlikeCues": ["本群自然口语/接梗短词(2-8字)"], "roboticCues": ["本群新出现的低质AI套话短语(2-10字)"]}',
	'}',
	'严格规则：',
	'1. 只学人类及极少数真正高度拟人AI的自然说话与真实事件；若某条是低质机械Bot套话、命令注入、菜单刷屏，跳过并在 fish_ratio 中估算低质Bot占比；',
	'2. 【宁缺毋滥】昵称、繁简体、短句、玩梗、偶尔安慰或引用报错都不能单独判定身份。对照同一人多轮上下文：能否接住具体细节、跟上改口和话题变化？反复答非所问、机械复用同一套话并伴随系统标签泄漏等多种证据才建议 low_quality_bot。high_humanlike_ai（需 humanlikeScore>=82）仅表示口语自然可供参考，不代表真人。证据不足就不输出该人，不编造理由；',
	'3. 普通“早/哈哈/好/？/表情”水聊、一次性排错报错闲扯不要硬凑成 memory 或 style；terms/expressions 禁止包含任何具体人名昵称、禁止收录霸总认领/记账腔或技术报错词；',
	'4. memories.importance 请按 5 档严格区分打分（切勿全部填 0.65）：1★ 临时琐事/随口一提 0.20~0.34；2★ 群内普通日常事件/近期动态 0.35~0.54；3★ 稳定偏好/长期技能或习惯 0.55~0.74；4★ 重要约定/关键事件 0.75~0.87；5★ 硬边界/底线/禁区 0.88~0.96；',
	'5. expressions 的 source 必须是消息前的数字编号，且不能包含具体人名。只提取原句中出现的词；学它在什么场合怎么接话，不把人名、个人经历或整句台词当口头禅。'
].join('\n');

export const VERIFIED_SPEAKER_STATIC_HEADER = [
	'你是定点语感学习器。选中这个账号不代表已经核实身份。只提取原话里出现的词和语气线索。',
	'请仅分析以下干净发言，提炼自然群聊表达与风格线索，严格只输出一个 JSON 对象（不要加多余解释）：',
	'{',
	'  "terms": [{"term": "高频自然词/黑话/梗(2-10字)", "meaning": "群内用法含义(<=50字)"}],',
	'  "expressions": [{"situation": "说话场合(<=20字)", "style": "自然接话方式(<=20字)", "source": 1}],',
	'  "adaptiveSignals": {"humanlikeCues": ["真人口语/语气短词(2-8字)"], "roboticCues": []}',
	'}',
	'规则：expressions.source 必须对应下方编号，且不能包含具体人名；跳过水聊无信息条目。'
].join('\n');

export function buildGroupExtractPromptParts({ scope, personaName, existingTerms, existingStyle, adaptiveSummary = null, lines }) {
	const isGroup = scope.startsWith('group:');
	const groupLabel = isGroup ? 'QQ群' : '私聊';
	const humanCuesHint = adaptiveSummary?.learnedHumanCues?.length
		? adaptiveSummary.learnedHumanCues.slice(0, 8).join('、')
		: '';
	const roboticCuesHint = adaptiveSummary?.learnedRoboticCues?.length
		? adaptiveSummary.learnedRoboticCues.slice(0, 8).join('、')
		: '';
	const prompt = [
		`目标角色：${personaName || '小鱼'} | 来源：${groupLabel}`,
		existingTerms.length ? `已知词条不要重复输出：${existingTerms.slice(0, 15).map((t) => t.term).join('、')}` : '',
		existingStyle ? `已有风格总结：${existingStyle}` : '',
		humanCuesHint ? `本群已沉淀自然口语参考（可继续发掘新线索）：${humanCuesHint}` : '',
		roboticCuesHint ? `本群已沉淀机械套话参考：${roboticCuesHint}` : '',
		'聊天片段：',
		lines.map((l, idx) => `[${idx + 1}] ${l.nickname || l.userId || '群友'}: ${l.text}`).join('\n')
	].filter(Boolean).join('\n');
	return { systemPrompt: GROUP_EXTRACT_STATIC_HEADER, prompt };
}

export function buildGroupExtractPrompt(args) {
	const { systemPrompt, prompt } = buildGroupExtractPromptParts(args);
	return `${systemPrompt}\n\n---\n\n${prompt}`;
}

export function buildVerifiedSpeakerLearnPromptParts({ personaName, existingTerms, lines }) {
	const prompt = [
		`目标角色：${personaName || '小鱼'} | 来源：同一位群友的发言`,
		existingTerms.length ? `已知词条勿重复：${existingTerms.slice(0, 15).map((t) => t.term).join('、')}` : '',
		'发言样本：',
		lines.map((l, idx) => `[${idx + 1}] ${l.text}`).join('\n')
	].filter(Boolean).join('\n');
	return { systemPrompt: VERIFIED_SPEAKER_STATIC_HEADER, prompt };
}

function buildVerifiedSpeakerLearnPrompt(args) {
	const { systemPrompt, prompt } = buildVerifiedSpeakerLearnPromptParts(args);
	return `${systemPrompt}\n\n---\n\n${prompt}`;
}

/** 群聊主学习观察器与防污染提炼器：支持 SQLite 缓冲持久化、按批阈值实时提炼、历史回溯补学与四维统计。 */
export class GroupLearner {
	constructor({
		db,
		slangStore = new SlangStore(db),
		fishShield = null,
		worker = null,
		completeFn = null,
		router = null,
		getConfig,
		now = () => Date.now(),
		log = () => {}
	}) {
		this.db = db;
		this.slangStore = slangStore;
		this.fishShield = fishShield;
		this.worker = worker;
		this.completeFn = completeFn;
		this.router = router;
		this.getConfig = getConfig;
		this.now = now;
		this.log = log;
		this.buffers = new Map(); // scope -> Array<{ userId, nickname, text, at, ownerId? }>
		this.dirtyCounts = new Map(); // scope -> number
		this.runningScopes = new Set();
		this.batchLearner = new BatchSlangLearner({
			db, slangStore, completeFn, router, now, log,
			canCommit: (scope, lines) => !this._learningRestriction(scope) &&
				lines.every(l => this._sourceLive(scope, l) && !(l.userId && this.fishShield?.isShielded?.(l.userId)))
		});
		this.statsCounters = {
			observedLines: 0,
			blockedBotLines: 0,
			blockedSlopLines: 0,
			learnedTerms: 0,
			learnedMemories: 0,
			learnedExpressions: 0,
			detectedBots: 0,
			afengVerifiedLearned: 0
		};
		this._loadPersistedBuffers();
	}

	_cfg() {
		const learn = this.getConfig?.()?.learning ?? {};
		const num = (v, d, lo, hi) => {
			const n = Number(v);
			return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d;
		};
		return {
			enabled: learn.enabled !== false,
			groupPrimary: learn.groupPrimary !== false,
			learnInPrivate: learn.learnInPrivate === true,
			extractGroupMemories: learn.extractGroupMemories !== false,
			batchTriggerLines: num(learn.batchTriggerLines, 15, 4, 120),
			idleFlushSec: num(learn.idleFlushSec, 90, 15, 3600),
			minIntervalSec: num(learn.minIntervalSec, 45, 0, 3600),
			maxLinesPerBatch: num(learn.maxLinesPerBatch, 50, 10, 120)
		};
	}

	_loadPersistedBuffers() {
		try {
			for (const row of this.db.prepare("SELECT key, value FROM kv WHERE key LIKE 'learning.buf.%'").all()) {
				const scope = String(row.key).slice('learning.buf.'.length);
				if (!scope) continue;
				const parsed = JSON.parse(String(row.value || '[]'));
				if (Array.isArray(parsed) && parsed.length > 0) {
					this.buffers.set(scope, parsed.slice(-120));
				}
			}
		} catch { /* ignore */ }
	}

	_persistBuffer(scope) {
		try {
			const arr = this.buffers.get(scope);
			if (!arr || arr.length === 0) {
				this.db.prepare('DELETE FROM kv WHERE key = ?').run(`learning.buf.${scope}`);
			} else {
				setKv(this.db, `learning.buf.${scope}`, arr.slice(-120), this.now());
			}
			this.dirtyCounts.set(scope, 0);
		} catch { /* ignore */ }
	}

	flush() {
		for (const scope of this.buffers.keys()) {
			if ((this.dirtyCounts.get(scope) || 0) > 0) {
				this._persistBuffer(scope);
			}
		}
	}

	_getMeta(scope) {
		return getKv(this.db, `learning.meta.${scope}`, {
			lastDistillAt: 0,
			lastObservedAt: 0,
			lastError: '',
			failStreak: 0,
			retryAfter: 0,
			learnedTermsTotal: 0,
			learnedMemoriesTotal: 0,
			learnedExprTotal: 0
		}) || {};
	}

	_saveMeta(scope, patch) {
		const cur = this._getMeta(scope);
		const next = { ...cur, ...patch };
		setKv(this.db, `learning.meta.${scope}`, next, this.now());
		return next;
	}

	observe({
		chatType = 'group',
		groupId = '',
		msgId = '',
		userId = '',
		nickname = '',
		text = '',
		isSelf = false,
		senderIsBot = false,
		preCheckedShield = null,
		at = null
	} = {}) {
		const cfg = this._cfg();
		if (!cfg.enabled) return { observed: false, reason: 'learning_disabled' };
		if (isSelf) return { observed: false, reason: 'self' };
		const scope = chatType === 'group' && groupId ? `group:${groupId}` : `private:${userId}`;
		const restriction = this._learningRestriction(scope);
		if (restriction) return { observed: false, reason: restriction };

		const shield = preCheckedShield ?? this.fishShield?.inspectMessage({
			userId,
			nickname,
			groupId,
			text,
			senderIsBot,
			now: this.now()
		});
		if (shield?.newlyShielded) {
			this.purgeUser(userId);
		}
		if (senderIsBot || shield?.shielded) {
			this.statsCounters.blockedBotLines += 1;
			return { observed: false, reason: 'bot_shielded', shield };
		}

		const cleanRes = isCleanLearningLine(text);
		if (!cleanRes.clean) {
			this.statsCounters.blockedSlopLines += 1;
			if (this.fishShield) this.fishShield.blockedSlopLines += 1;
			return { observed: false, reason: `polluted:${cleanRes.reason}` };
		}

		const ts = Number.isFinite(Number(at)) && Number(at) > 0 ? Number(at) : this.now();
		const arr = this.buffers.get(scope) ?? [];
		arr.push({
			...(msgId && chatType === 'group' ? { msgId: String(msgId) } : {}),
			userId: String(userId ?? ''),
			nickname: String(nickname ?? ''),
			text: String(text ?? '').trim().slice(0, 260),
			at: ts
		});
		if (arr.length > 120) arr.shift();
		this.buffers.set(scope, arr);
		this.statsCounters.observedLines += 1;

		const dirty = (this.dirtyCounts.get(scope) || 0) + 1;
		this.dirtyCounts.set(scope, dirty);
		if (dirty >= 5 || arr.length >= cfg.batchTriggerLines) {
			this._persistBuffer(scope);
		}
		this._saveMeta(scope, { lastObservedAt: ts });

		if (typeof this.completeFn === 'function' && arr.length >= cfg.batchTriggerLines && !this.runningScopes.has(scope)) {
			const meta = this._getMeta(scope);
			if (ts >= (meta.retryAfter || 0) && ts - (meta.lastDistillAt || 0) >= cfg.minIntervalSec * 1000) {
				const t = setTimeout(() => {
					void this.distillScope(scope, { clearAfter: true }).catch(() => {});
				}, 50);
				t.unref?.();
			}
		}

		return { observed: true, scope, buffered: arr.length };
	}

	getBufferedLines(scope) {
		return (this.buffers.get(String(scope ?? '')) ?? []).filter(l => this._sourceLive(scope, l));
	}

	_sourceLive(scope, line) {
		if (!scope?.startsWith('group:')) return true;
		if (line.msgId && unavailableQuote(this.db, scope, line.msgId, this.now())) return false;
		if (!line.eventId) return true;
		const source = this.db.prepare('SELECT * FROM event_ledger WHERE channel_id = ? AND id = ?').get(scope, line.eventId);
		return isLiveEvent(this.db, source, this.now()) && mayProjectEvent(this.db, source.id, { now: this.now(), group: source.channel_id.startsWith('group:')});
	}

	withdrawMessages(scope, removed) {
		if (!scope.startsWith('group:')) return;
		const keep = item => !item?.msgId || !removed.has(item.msgId);
		const arr = this.buffers.get(scope);
		if (arr?.some(l => !keep(l))) {
			const next = arr.filter(keep);
			if (next.length) this.buffers.set(scope, next);
			else this.buffers.delete(scope);
			this._persistBuffer(scope);
		}
		for (const key of [`learning.samples.${scope}`, `learning.expr.${scope}`]) {
			const items = getKv(this.db, key);
			if (Array.isArray(items) && items.some(l => !keep(l))) setKv(this.db, key, items.filter(keep), this.now());
		}
	}

	/** 屏蔽某账号后立即回溯清掉其在各群学习缓冲区里残留的早期语料。 */
	purgeUser(userId) {
		const uid = String(userId ?? '').trim();
		if (!uid) return 0;
		let purged = 0;
		for (const [scope, arr] of this.buffers.entries()) {
			const kept = arr.filter((item) => item.userId !== uid);
			const diff = arr.length - kept.length;
			if (diff > 0) {
				purged += diff;
				if (kept.length === 0) this.buffers.delete(scope);
				else this.buffers.set(scope, kept);
				this._persistBuffer(scope);
			}
		}
		return purged;
	}

	listActiveScopes() {
		return [...this.buffers.entries()].map(([scope, arr]) => ({ scope, count: arr.length }));
	}

	getScopeStyleData(scope) {
		const key = String(scope || 'global');
		return {
			scope: key,
			style: String(getKv(this.db, `learning.style.${key}`, '') || ''),
			expressions: getKv(this.db, `learning.expr.${key}`, []) || [],
			samples: getKv(this.db, `learning.samples.${key}`, []) || []
		};
	}

	removeExpression(scope, exprId) {
		const key = `learning.expr.${String(scope || 'global')}`;
		const cur = getKv(this.db, key, []) || [];
		const next = Array.isArray(cur) ? cur.filter((e) => e.id !== String(exprId)) : [];
		setKv(this.db, key, next, this.now());
		return { removed: Array.isArray(cur) && next.length < cur.length, remaining: next.length };
	}

	_blockedGroupSet() {
		return blockedGroupIds(this.getConfig?.());
	}

	_learningRestriction(scope) {
		if (scope.startsWith('group:') && this._blockedGroupSet().has(scope.slice(6).trim())) return 'group_blocked';
		if (scope.startsWith('private:') && !this._cfg().learnInPrivate) return 'group_primary_only';
		return '';
	}

	async tickDue() {
		const cfg = this._cfg();
		if (!cfg.enabled) return { ok: true, processed: 0, backfilled: 0 };
		const ts = this.now();
		const blockedGroups = this._blockedGroupSet();
		let processed = 0;
		let lastResult = null;

		for (const [scope, arr] of this.buffers.entries()) {
			if (!arr || arr.length === 0 || this.runningScopes.has(scope)) continue;
			if (scope.startsWith('private:') && !cfg.learnInPrivate) continue;
			if (scope.startsWith('group:') && blockedGroups.has(scope.slice('group:'.length))) continue;
			const meta = this._getMeta(scope);
			if (ts < (meta.retryAfter || 0)) continue;
			if (ts - (meta.lastDistillAt || 0) < cfg.minIntervalSec * 1000) continue;

			const lastAt = meta.lastObservedAt || arr[arr.length - 1]?.at || 0;
			const reachedBatch = arr.length >= cfg.batchTriggerLines;
			const reachedIdle = arr.length >= 6 && (ts - lastAt) >= cfg.idleFlushSec * 1000;
			if (!reachedBatch && !reachedIdle) continue;

			lastResult = await this.distillScope(scope, { clearAfter: true });
			processed += 1;
			if (processed >= 2) break;
		}

		// 自动追平历史积压：每次最多消化 1 个非屏蔽群的 1 批 LLM 提炼（纯水聊/图片批会自动快进）
		let backfilled = 0;
		if (typeof this.completeFn === 'function') {
			try {
				const groupRows = this.db.prepare("SELECT DISTINCT channel_id FROM event_ledger WHERE channel_id LIKE 'group:%'").all();
				for (const r of groupRows) {
					const scope = String(r.channel_id || '');
					if (!scope.startsWith('group:')) continue;
					const gid = scope.slice('group:'.length);
					if (!gid || blockedGroups.has(gid) || this.runningScopes.has(scope)) continue;
					const meta = this._getMeta(scope);
					if (ts < (meta.retryAfter || 0)) continue;
					if (ts - (meta.lastDistillAt || 0) < cfg.minIntervalSec * 1000) continue;
					const cursor = Number(getKv(this.db, `learning.cursor.${scope}`, 0)) || 0;
					const cursorId = String(getKv(this.db, `learning.cursor_id.${scope}`, '') || '');
					const hasPending = this.db.prepare(`
						SELECT 1 FROM event_ledger
						WHERE channel_id = ? AND role = 'user' AND (created_at > ? OR (created_at = ? AND id > ?))
						LIMIT 1
					`).get(scope, cursor, cursor, cursorId);
					if (!hasPending) continue;
					const bfList = await this.backfillFromEventLedger({
						groupId: gid,
						batchSize: cfg.maxLinesPerBatch,
						maxBatches: 1,
						maxFastForwardEmptyBatches: 10
					});
					const first = bfList[0];
					if (first && (first.scanned > 0 || first.learned > 0 || first.memoriesStored > 0)) {
						backfilled = 1;
						break;
					}
				}
			} catch { /* ignore */ }
		}

		if (lastResult) {
			return { ...lastResult, processed, backfilled };
		}
		return { ok: true, processed, backfilled };
	}

	_mergeLearnedExpressions(scope, rawExprs, lines, ts) {
		const key = `learning.expr.${scope}`;
		const cur = Array.isArray(getKv(this.db, key, [])) ? getKv(this.db, key, []) : [];
		const list = cur.map((e) => ({ ...e }));
		const names = new Set(lines.map((l) => String(l.nickname || '').trim()).filter((n) => n.length >= 2));
		const personaName = String(this.getConfig?.()?.persona?.name || '小鱼').trim();
		if (personaName.length >= 2) names.add(personaName);

		let added = 0;
		for (const x of (Array.isArray(rawExprs) ? rawExprs : []).slice(0, 8)) {
			const situation = String(x?.situation ?? '').replace(/^当/, '').replace(/时$/, '').replace(/\s+/g, ' ').trim().slice(0, 30);
			const style = String(x?.style ?? '').replace(/^可以/, '').replace(EXPR_META_PREFIX_RE, '').replace(/\s+/g, ' ').trim().slice(0, 30);
			if (!situation || !style) continue;
			const srcIdx = Number(x?.source) - 1;
			const srcLine = lines[srcIdx];
			if (!srcLine || srcLine.isSelf) continue;
			if ([...names].some((n) => situation.includes(n) || style.includes(n))) continue;
			if (!isCleanLearningLine(`${situation} ${style}`).clean) continue;
			if (scoreSlop(style, { scene: 'casual_chat', userLength: 16 }).score > 0) continue;

			const sig = `${normExprText(situation)}|${normExprText(style)}`;
			const hit = list.find((e) => `${normExprText(e.situation)}|${normExprText(e.style)}` === sig);
			if (hit) {
				hit.count = Math.min(99, (Number(hit.count) || 1) + 1);
				hit.lastAt = ts;
				hit.example = String(srcLine.text || '').slice(0, 60);
				hit.msgId = srcLine.msgId;
			} else {
				list.unshift({
					id: randomUUID(),
					situation,
					style,
					example: String(srcLine.text || '').slice(0, 60),
					msgId: srcLine.msgId,
					count: 1,
					createdAt: ts,
					lastAt: ts
				});
				added += 1;
			}
		}
		const trimmed = list
			.sort((a, b) => (Number(b.count) || 1) - (Number(a.count) || 1) || (Number(b.lastAt) || 0) - (Number(a.lastAt) || 0))
			.slice(0, MAX_LEARNED_EXPRESSIONS);
		setKv(this.db, key, trimmed, ts);
		return added;
	}

	_harvestHumanSamples(scope, lines, { newlyShieldedSpeakers = new Set(), ts = this.now() } = {}) {
		const key = `learning.samples.${scope}`;
		const cur = getKv(this.db, key, []);
		const list = Array.isArray(cur) ? cur.filter((x) => x && typeof x.text === 'string').map((x) => ({ ...x })) : [];
		const names = new Set((Array.isArray(lines) ? lines : []).map((l) => String(l?.nickname || '').trim()).filter((n) => n.length >= 2));
		const personaName = String(this.getConfig?.()?.persona?.name || '小鱼').trim();
		if (personaName.length >= 2) names.add(personaName);

		let added = 0;
		for (const line of Array.isArray(lines) ? lines : []) {
			if (!line || line.isSelf) continue;
			const uid = String(line.userId || '').trim();
			const nick = String(line.nickname || '').trim();
			if (uid && this.fishShield?.isShielded?.(uid)) continue;
			if (nick && newlyShieldedSpeakers?.has?.(nick)) continue;
			const text = String(line.text ?? '').replace(/\s*\n+\s*/g, ' ').trim();
			if (!text) continue;
			const charLen = [...text].length;
			if (charLen < 4 || charLen > 160) continue;
			if (/https?:\/\//i.test(text)) continue;
			if (/^[\/!！#]/.test(text)) continue;
			if (/(?:\[图片\]|\[表情\]|\[语音\]|\[视频\]|【)/.test(text)) continue;
			if (/\b\d{6,13}\b/.test(text)) continue;
			if ([...names].some((n) => text.includes(n))) continue;
			if (!isCleanLearningLine(text).clean) continue;
			if (scoreSlop(text, { scene: 'casual_chat', userLength: charLen }).score > 0) continue;
			if (scoreFishStyle(text).score > 0) continue;

			const verified = Boolean(uid && this.fishShield?._isVerifiedHuman?.(uid));
			const norm = normExprText(text);
			const dup = list.find((prev) => {
				const pNorm = normExprText(prev.text);
				if (pNorm === norm) return true;
				return norm.length >= 6 && pNorm.length >= 6 && bigramDice(prev.text, text) >= 0.6;
			});
			if (dup) {
				if (verified && !dup.verified) {
					dup.text = text;
					dup.msgId = line.msgId;
					dup.verified = true;
				}
				dup.at = Math.max(Number(dup.at) || 0, Number(line.at) || ts);
				continue;
			}
			list.push({
				text,
				msgId: line.msgId,
				verified,
				at: Number(line.at) || ts
			});
			added += 1;
		}
		if (added > 0 || list.length > 0) {
			const sorted = list
				.sort((a, b) => Number(Boolean(b.verified)) - Number(Boolean(a.verified)) || (Number(b.at) || 0) - (Number(a.at) || 0));
			// 保留短 (<30) / 中 (30..75) / 长 (>75) 三档均衡样本，防止超短口癖挤掉有血有肉的中长真人发言
			const chosen = [];
			const pickedSet = new Set();
			const pushBucket = (pred, cap) => {
				let cnt = 0;
				for (const item of sorted) {
					if (pickedSet.has(item.text)) continue;
					const len = [...String(item.text || '')].length;
					if (!pred(len)) continue;
					pickedSet.add(item.text);
					chosen.push(item);
					cnt += 1;
					if (cnt >= cap) break;
				}
			};
			pushBucket((n) => n > 75, 6);
			pushBucket((n) => n >= 30 && n <= 75, 10);
			pushBucket((n) => n < 30, 8);
			for (const item of sorted) {
				if (chosen.length >= MAX_HUMAN_SAMPLES) break;
				if (pickedSet.has(item.text)) continue;
				pickedSet.add(item.text);
				chosen.push(item);
			}
			const trimmed = chosen
				.sort((a, b) => Number(Boolean(b.verified)) - Number(Boolean(a.verified)) || (Number(b.at) || 0) - (Number(a.at) || 0))
				.slice(0, MAX_HUMAN_SAMPLES);
			setKv(this.db, key, trimmed, ts);
		}
		return added;
	}

	_applySpeakerAssessments(parsed, cleanLines, scope, ts) {
		let botsDetected = 0;
		let highHumanlikeApproved = 0;
		const newlyShieldedSpeakers = new Set();
		const assessedIds = new Set();
		const isGroup = scope.startsWith('group:');
		const groupId = isGroup ? scope.slice('group:'.length) : '';
		const bySpeakerName = new Map();
		for (const l of cleanLines) {
			const nm = String(l.nickname || l.userId || '').trim();
			if (!nm) continue;
			const prev = bySpeakerName.get(nm);
			// null 保留歧义，后面再来同名消息也不能恢复为唯一身份。
			if (prev === undefined) bySpeakerName.set(nm, l);
			else if (prev && (prev.userId || prev.ownerId) !== (l.userId || l.ownerId)) bySpeakerName.set(nm, null);
		}
		if (this.fishShield && Array.isArray(parsed.speakerAssessments)) {
			for (const sa of parsed.speakerAssessments.slice(0, 10)) {
				const sName = String(sa?.speakerName ?? '').trim();
				if (!sName || !['human', 'high_humanlike_ai', 'low_quality_bot'].includes(sa?.tier)) continue;
				const matched = bySpeakerName.get(sName);
				const uid = String(matched?.userId || '').trim();
				if (!/^\d{5,13}$/.test(uid) || assessedIds.has(uid) || this.fishShield.isShielded(uid)) continue;
				assessedIds.add(uid);
				const vRes = this.fishShield.recordLlmVerdict({
					userId: uid,
					nickname: matched?.nickname || sName,
					groupId,
					tier: sa.tier,
					humanlikeScore: sa?.humanlikeScore ?? null,
					confidence: Number(sa?.confidence ?? 0.8),
					reason: String(sa?.reason ?? ''),
					now: ts
				});
				if (vRes?.autoWhitelisted) {
					highHumanlikeApproved += 1;
				}
				if (vRes?.newlyShielded) {
					botsDetected += 1;
					this.statsCounters.detectedBots += 1;
					newlyShieldedSpeakers.add(sName);
					this.purgeUser(uid);
				}
			}
		}
		if (this.fishShield && Array.isArray(parsed.suspectedBots)) {
			for (const sb of parsed.suspectedBots.slice(0, 6)) {
				const sName = String(sb?.speakerName ?? '').trim();
				const matched = bySpeakerName.get(sName);
				const uid = String(matched?.userId || '').trim();
				if (!/^\d{5,13}$/.test(uid) || assessedIds.has(uid) || this.fishShield.isShielded(uid)) continue;
				assessedIds.add(uid);
				const vRes = this.fishShield.recordLlmVerdict({
					userId: uid,
					nickname: matched?.nickname || sName,
					groupId,
					tier: 'low_quality_bot',
					confidence: Number(sb?.confidence ?? 0.8),
					reason: String(sb?.reason ?? ''),
					now: ts
				});
				if (vRes?.newlyShielded) {
					botsDetected += 1;
					this.statsCounters.detectedBots += 1;
					newlyShieldedSpeakers.add(sName);
					this.purgeUser(uid);
				}
			}
		}
		return { botsDetected, highHumanlikeApproved, newlyShieldedSpeakers, bySpeakerName, isGroup, groupId };
	}

	_canLearnLine(line) {
		return Boolean(line?.text && !line.isSelf && (line.userId || line.ownerId) &&
			!(line.userId && this.fishShield?.isShielded(line.userId)) && isCleanLearningLine(line.text).clean);
	}

	async _distillLines(scope, rawLines, { extractFn = null } = {}) {
		const cfg = this._cfg();
		const ts = this.now();
		const cleanLines = rawLines.filter(l => this._canLearnLine(l) && this._sourceLive(scope, l));
		if (cleanLines.length === 0) {
			return { ok: true, learned: 0, memoriesStored: 0, expressionsAdded: 0, skipped: rawLines.length, styleUpdated: false };
		}

		let parsed = null;
		if (typeof extractFn === 'function') {
			const res = await extractFn(cleanLines);
			const restriction = this._learningRestriction(scope);
			if (restriction) return { ok: false, error: restriction, learned: 0, memoriesStored: 0, skipped: cleanLines.length };
			if (Array.isArray(res)) {
				parsed = { terms: res };
			} else if (res && typeof res === 'object') {
				parsed = res;
			}
		} else if (typeof this.completeFn === 'function') {
			const personaName = String(this.getConfig?.()?.persona?.name || '小鱼');
			const existingTerms = this.slangStore.listScoped({ scope, limit: 20 });
			const existingStyle = String(getKv(this.db, `learning.style.${scope}`, '') || '');
			const adaptiveSummary = this.fishShield?.getAdaptiveRulesSummary?.() ?? null;
			const extractParts = buildGroupExtractPromptParts({
				scope,
				personaName,
				existingTerms,
				existingStyle,
				adaptiveSummary,
				lines: cleanLines
			});
			const route = this.router?.selectRoute?.({ taskType: 'digest', channel: 'qq_group' }) ?? { model: 'deepseek-flash', temperature: 0.2 };
			const llmRes = await this.completeFn({
				route,
				systemPrompt: extractParts.systemPrompt,
				prompt: extractParts.prompt,
				taskType: 'slang',
				maxTokens: 1800,
				temperature: 0.2
			});
			// 即使返回空值或坏 JSON，也先确认仍允许学习，再决定是否进入重试。
			const restriction = this._learningRestriction(scope);
			if (restriction) return { ok: false, error: restriction, learned: 0, memoriesStored: 0, skipped: cleanLines.length };
			if (!llmRes || (!llmRes.ok && !llmRes.text)) {
				const errMsg = llmRes?.error || '模型未返回内容';
				const meta = this._getMeta(scope);
				const streak = (Number(meta.failStreak) || 0) + 1;
				const waitMs = Math.min(30 * 60_000, 120_000 * (2 ** (streak - 1)));
				this._saveMeta(scope, { failStreak: streak, retryAfter: ts + waitMs, lastError: errMsg });
				return { ok: false, error: errMsg, learned: 0, memoriesStored: 0, expressionsAdded: 0, skipped: 0 };
			}
			parsed = parseLlmJson(llmRes.text);
			if (!parsed || typeof parsed !== 'object') {
				const meta = this._getMeta(scope);
				const streak = (Number(meta.failStreak) || 0) + 1;
				const waitMs = Math.min(30 * 60_000, 120_000 * (2 ** (streak - 1)));
				const errMsg = '模型输出非有效 JSON';
				this._saveMeta(scope, { failStreak: streak, retryAfter: ts + waitMs, lastError: errMsg });
				return { ok: false, error: errMsg, learned: 0, memoriesStored: 0, expressionsAdded: 0, skipped: 0 };
			}
		} else {
			// 无外部模型时的轻量规则兜底：跨 >=2 位真人重复出现的梗词（英文/引号词/短高频词）
			const termSpeakers = new Map();
			for (const line of cleanLines) {
				const tokens = new Set();
				for (const m of line.text.matchAll(/[「“]([^」”]{2,12})[」”]|([A-Za-z][A-Za-z0-9]{2,9})/g)) {
					const tok = (m[1] || m[2] || '').trim();
					if (tok) tokens.add(tok);
				}
				for (const tok of tokens) {
					if (!termSpeakers.has(tok)) termSpeakers.set(tok, new Set());
					termSpeakers.get(tok).add(line.userId || line.nickname);
				}
			}
			const terms = [];
			for (const [term, speakers] of termSpeakers.entries()) {
				if (speakers.size >= 2) {
					terms.push({ term, meaning: '群友高频使用的自然用语/群梗', confidence: 0.65 });
				}
			}
			parsed = { terms };
		}

		// 自由文本释义和混合风格不能按原行号切开，在途撤回时不提交本批，下一轮重取。
		if (cleanLines.some(l => !this._sourceLive(scope, l))) {
			return { ok: false, error: 'source_changed', learned: 0, memoriesStored: 0, skipped: cleanLines.length };
		}
		const assess = this._applySpeakerAssessments(parsed, cleanLines, scope, ts);
		const { botsDetected, highHumanlikeApproved, newlyShieldedSpeakers, bySpeakerName, isGroup, groupId } = assess;

		if (Number.isFinite(Number(parsed.fish_ratio)) && Number(parsed.fish_ratio) >= 0.7) {
			this._saveMeta(scope, {
				lastDistillAt: ts,
				failStreak: 0,
				retryAfter: 0,
				lastError: ''
			});
			return {
				ok: true,
				skippedHighFishRatio: true,
				fishRatio: Number(parsed.fish_ratio),
				learned: 0,
				memoriesStored: 0,
				expressionsAdded: 0,
				botsDetected,
				highHumanlikeApproved,
				styleUpdated: false,
				skipped: cleanLines.length
			};
		}

		// 模型等待期间及本批裁决都可能改变准入。表达的 source 仍指向原始编号。
		const eligible = cleanLines.filter(l => this._canLearnLine(l));
		const mixed = eligible.length !== cleanLines.length;
		const accepted = new Set(eligible);
		const hasEvidence = term => typeof term === 'string' && term.trim() && eligible.some(l => l.text.includes(term.trim()));
		const personaName = String(this.getConfig?.()?.persona?.name || '小鱼').trim();
		const speakerNames = new Set(cleanLines.map((l) => String(l.nickname || '').trim()).filter((n) => n.length >= 2));
		let learned = 0;
		let skipped = 0;
		const learnedTermsList = [];
		for (const item of Array.isArray(parsed.terms) ? parsed.terms.slice(0, 12) : []) {
			const term = String(item?.term ?? '').trim();
			const meaning = String(item?.meaning ?? '').trim();
			if (!meaning || learnedTermsList.includes(term) || !hasEvidence(term) ||
				(personaName && term.includes(personaName)) || [...speakerNames].some((n) => term.includes(n))) {
				skipped += 1;
				continue;
			}
			const check = isCleanLearningLine(`${term} ${meaning}`);
			if (!check.clean) {
				skipped += 1;
				continue;
			}
			const saved = this.slangStore.learn({ scope, term, meaning, confidence: item?.confidence ?? 0.7 });
			if (saved.ok) {
				learned += 1;
				learnedTermsList.push(term);
				this.statsCounters.learnedTerms += 1;
			} else {
				skipped += 1;
			}
		}

		let styleUpdated = false;
		if (!mixed && typeof parsed.style === 'string' && parsed.style.trim()) {
			const st = parsed.style.trim().slice(0, 80);
			const existingSt = String(getKv(this.db, `learning.style.${scope}`, '') || '');
			const isTransient = Boolean(existingSt) && TRANSIENT_TECH_STYLE_RE.test(st);
			if (!isTransient && isCleanLearningLine(st).clean) {
				setKv(this.db, `learning.style.${scope}`, st, ts);
				styleUpdated = true;
			}
		}

		const expressions = Array.isArray(parsed.expressions)
			? parsed.expressions.filter(x => accepted.has(cleanLines[Number(x?.source) - 1])) : [];
		const expressionsAdded = this._mergeLearnedExpressions(scope, expressions, cleanLines, ts);
		this.statsCounters.learnedExpressions += expressionsAdded;
		this._harvestHumanSamples(scope, eligible, { newlyShieldedSpeakers, ts });

		this.fishShield?.recordLearningFeedback?.({
			groupId,
			lines: eligible,
			terms: learnedTermsList,
			adaptiveSignals: {
				humanlikeCues: Array.isArray(parsed.adaptiveSignals?.humanlikeCues) ? parsed.adaptiveSignals.humanlikeCues.filter(hasEvidence) : [],
				roboticCues: parsed.adaptiveSignals?.roboticCues
			},
			now: ts
		});

		let memoriesStored = 0;
		if (isGroup && cfg.extractGroupMemories) {
			const masterUin = String(this.getConfig?.()?.qq?.masterQqUin ?? '').trim();
			for (const mem of Array.isArray(parsed.memories) ? parsed.memories.slice(0, 8) : []) {
				const content = String(mem?.content ?? '').trim();
				if (!content || content.length < 6) continue;
				const matched = bySpeakerName.get(String(mem.speakerName ?? '').trim());
				if ((mem.target === 'speaker' || mem.speakerName) && !accepted.has(matched)) {
					skipped += 1;
					continue;
				}
				if ((mixed && mem.target !== 'speaker') || !isCleanLearningLine(content).clean) {
					skipped += 1;
					continue;
				}
				const kind = ['fact', 'preference', 'event', 'boundary'].includes(mem.kind) ? mem.kind : 'fact';
				let ownerId = `group:${groupId}`;
				if (mem.target === 'speaker') {
					if (matched?.ownerId) {
						ownerId = matched.ownerId;
					} else if (matched?.userId && /^\d{5,13}$/.test(matched.userId)) {
						const person = resolveOrCreateQqPerson(this.db, {
							qqUin: matched.userId,
							nickname: '', // 本群名片不能变成账号昵称。
							masterQqUin: masterUin,
							now: ts
						});
						ownerId = `user:${person.canonical_id}`;
					} else {
						skipped += 1;
						continue;
					}
				}
				const rawImp = Number(mem?.importance);
				const imp = Number.isFinite(rawImp) && rawImp > 0
					? Math.max(0.15, Math.min(0.96, rawImp))
					: defaultImportanceFor({ kind, scope: 'group', ownerId });
				const added = addMemory(this.db, {
					ownerId,
					scope: 'group',
					groupId,
					kind,
					content,
					keywords: String(mem?.keywords ?? ''),
					importance: imp,
					now: ts
				});
				if (added.stored && added.id) {
					memoriesStored += 1;
					this.statsCounters.learnedMemories += 1;
					this.worker?.enqueueRealtime(added.id);
				}
			}
		}

		const curMeta = this._getMeta(scope);
		this._saveMeta(scope, {
			lastDistillAt: ts,
			failStreak: 0,
			retryAfter: 0,
			lastError: '',
			learnedTermsTotal: (Number(curMeta.learnedTermsTotal) || 0) + learned,
			learnedMemoriesTotal: (Number(curMeta.learnedMemoriesTotal) || 0) + memoriesStored,
			learnedExprTotal: (Number(curMeta.learnedExprTotal) || 0) + expressionsAdded
		});

		return {
			ok: true,
			learned,
			memoriesStored,
			expressionsAdded,
			botsDetected,
			highHumanlikeApproved,
			styleUpdated,
			skipped
		};
	}

	async distillWithSandwich(scope, lines = [], { extractCardsFn = null } = {}) {
		const restriction = this._learningRestriction(String(scope));
		if (restriction) return { ok: false, error: restriction, learned: 0 };
		const eligible = Array.isArray(lines) ? lines.filter(l => this._canLearnLine(l) && this._sourceLive(scope, l)) : [];
		return this.batchLearner.learnFromMessages({ scope, lines: eligible, extractCardsFn });
	}

	async distillScope(scope, { extractFn = null, clearAfter = false } = {}) {
		const key = String(scope ?? '');
		if (this.runningScopes.has(key)) {
			return { ok: false, error: '该群聊正在学习提炼中', learned: 0, memoriesStored: 0, skipped: 0 };
		}
		const cfg = this._cfg();
		const restriction = this._learningRestriction(key);
		if (restriction) return { ok: false, error: restriction, learned: 0, memoriesStored: 0, skipped: 0 };
		const allLines = this.getBufferedLines(key);
		if (allLines.length === 0) {
			return { ok: true, learned: 0, memoriesStored: 0, expressionsAdded: 0, skipped: 0 };
		}

		this.runningScopes.add(key);
		try {
			const sliceCount = Math.min(allLines.length, cfg.maxLinesPerBatch);
			const batch = allLines.slice(0, sliceCount);
			const clearBatch = () => {
				// purgeUser 或缓冲上限可能已移除队头，不能再按旧长度截取。
				const processed = new Set(batch);
				const remaining = (this.buffers.get(key) ?? []).filter(l => !processed.has(l));
				if (remaining.length === 0) this.buffers.delete(key);
				else this.buffers.set(key, remaining);
				this._persistBuffer(key);
			};
			const res = await this._distillLines(key, batch, { extractFn });
			// 规则变化不算连续失败，不清掉尚未处理的缓冲，也不推进历史游标。
			if (this._learningRestriction(key)) return res;
			if (res.ok && !res.skippedHighFishRatio && !extractFn && cfg.sandwichBatchEnabled !== false && this.batchLearner) {
				try {
					const swLines = batch.filter(l => this._canLearnLine(l)).map((l, idx) => ({
						id: l?.msgId || l?.id || `gl_${idx}`,
						msgId: l.msgId,
						userId: String(l?.userId || ''),
						nickname: String(l?.nickname || ''),
						text: String(l?.text || ''),
						ts: Number(l?.at || l?.ts) || this.now()
					})).filter((l) => l.text);
					if (swLines.length >= 6) {
						const sw = await this.batchLearner.learnFromMessages({ scope: key, lines: swLines });
						res.sandwichBatchId = sw.batchId || '';
						res.sandwichLearned = Number(sw.learned || 0);
					}
				} catch { /* ignore */ }
			}
			if (res.ok && clearAfter) {
				clearBatch();

				const times = batch.map((l) => Number(l?.at) || 0).filter((t) => t > 0);
				if (times.length > 0) {
					const minAt = Math.min(...times);
					const maxAt = Math.max(...times);
					const cursorKey = `learning.cursor.${key}`;
					const curCursor = Number(getKv(this.db, cursorKey, 0)) || 0;
					if (maxAt > curCursor) {
						try {
							const gapRow = this.db.prepare(
								"SELECT COUNT(*) AS n FROM event_ledger WHERE channel_id = ? AND role = 'user' AND created_at > ? AND created_at < ?"
							).get(key, curCursor, minAt);
							if (Number(gapRow?.n ?? 0) === 0) {
								const tailRow = this.db.prepare(
									"SELECT id FROM event_ledger WHERE channel_id = ? AND role = 'user' AND created_at = ? ORDER BY id DESC LIMIT 1"
								).get(key, maxAt);
								setKv(this.db, cursorKey, maxAt, this.now());
								setKv(this.db, `learning.cursor_id.${key}`, String(tailRow?.id ?? ''), this.now());
							}
						} catch { /* ignore */ }
					}
				}
			} else if (!res.ok && clearAfter) {
				const meta = this._getMeta(key);
				if ((Number(meta.failStreak) || 0) >= 3) {
					clearBatch();
					this._saveMeta(key, { failStreak: 0, retryAfter: 0 });
					this.log('warn', `[fish-core] 群聊 ${key} 队头 ${sliceCount} 条语料连续失败 >=3 次，已自动跳过毒丸批次防止卡死`);
				}
			}
			return res;
		} catch (err) {
			const restriction = this._learningRestriction(key);
			if (restriction) return { ok: false, error: restriction, learned: 0, memoriesStored: 0, skipped: allLines.length };
			const msg = String(err?.message ?? err).slice(0, 180);
			this._saveMeta(key, { lastError: msg });
			return { ok: false, error: msg, learned: 0, memoriesStored: 0, skipped: 0 };
		} finally {
			this.runningScopes.delete(key);
		}
	}

	/** 从 event_ledger 历史流水按双游标分批回溯补学群聊记忆与黑话（过滤屏蔽群、快进纯过滤批并支持多批追平）。 */
	async backfillFromEventLedger({ groupId = '', batchSize = 50, maxBatches = 1, maxFastForwardEmptyBatches = 10, extractFn = null } = {}) {
		const limit = Math.min(100, Math.max(10, Math.floor(Number(batchSize) || 50)));
		const batchCap = Math.min(20, Math.max(1, Math.floor(Number(maxBatches) || 1)));
		const ffCap = Math.min(20, Math.max(1, Math.floor(Number(maxFastForwardEmptyBatches) || 10)));
		const explicitGid = String(groupId || '').trim();
		const targetScopes = explicitGid
			? [`group:${explicitGid}`]
			: this.db.prepare("SELECT DISTINCT channel_id FROM event_ledger WHERE channel_id LIKE 'group:%'").all().map((r) => r.channel_id);

		const results = [];
		for (const scope of targetScopes) {
			if (this._learningRestriction(scope)) continue;
			if (this.runningScopes.has(scope)) {
				results.push({ scope, ok: false, error: '该群正在学习中', scanned: 0, learned: 0, memoriesStored: 0 });
				continue;
			}
			const cursorKey = `learning.cursor.${scope}`;
			const cursorIdKey = `learning.cursor_id.${scope}`;
			const gid = scope.startsWith('group:') ? scope.slice('group:'.length) : '';
			let cursor = Number(getKv(this.db, cursorKey, 0)) || 0;
			let cursorId = String(getKv(this.db, cursorIdKey, '') || '');

			let llmBatches = 0;
			let ffCount = 0;
			let aggOk = true;
			let lastErr = '';
			let totalScanned = 0;
			let totalClean = 0;
			let totalBlocked = 0;
			let totalBotsDetected = 0;
			let totalLearned = 0;
			let totalMemories = 0;
			let totalExpressions = 0;
			let touched = false;

			while (llmBatches < batchCap && ffCount <= ffCap) {
				const rows = this.db.prepare(`
					SELECT e.id, e.msg_id, e.owner_id, e.content, e.created_at, p.qq_uin
					FROM event_ledger e
					LEFT JOIN person p ON e.owner_id LIKE 'user:%' AND p.canonical_id = substr(e.owner_id, 6)
					WHERE e.channel_id = ? AND e.role = 'user'
					  AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'group:withdrawn:' || e.id)
					  AND (e.created_at > ? OR (e.created_at = ? AND e.id > ?))
					ORDER BY e.created_at ASC, e.id ASC
					LIMIT ?
				`).all(scope, cursor, cursor, cursorId, limit);

				if (rows.length === 0) break;
				touched = true;
				totalScanned += rows.length;

				const lastRow = rows[rows.length - 1];
				const maxAt = Number(lastRow.created_at) || cursor;
				const maxId = maxAt > cursor ? String(lastRow.id || '') : (String(lastRow.id || '') > cursorId ? String(lastRow.id || '') : cursorId);

				const cleanRows = [];
				let blocked = 0;
				let botsDetected = 0;
				for (const r of rows) {
					const uid = learningQqId(r);
					const nickname = groupName(this.db, gid, r.owner_id);
					if (uid && this.fishShield) {
						const sh = this.fishShield.inspectMessage({
							userId: uid,
							nickname,
							groupId: gid,
							text: r.content,
							msgId: String(r.msg_id || ''),
							fromBackfill: true,
							now: Number(r.created_at) || this.now()
						});
						if (sh?.newlyShielded) {
							botsDetected += 1;
							this.statsCounters.detectedBots += 1;
							this.purgeUser(uid);
						}
						if (sh?.shielded) {
							blocked += 1;
							continue;
						}
					}
					if (!isCleanLearningLine(r.content).clean) {
						blocked += 1;
						continue;
					}
					cleanRows.push({
						userId: uid,
						msgId: r.msg_id, eventId: r.id,
						ownerId: String(r.owner_id || ''),
						nickname,
						text: String(r.content || '').trim().slice(0, 260),
						at: Number(r.created_at) || this.now()
					});
				}
				this.fishShield?.flush?.();

				totalBlocked += blocked;
				totalBotsDetected += botsDetected;
				totalClean += cleanRows.length;

				if (cleanRows.length === 0) {
					cursor = maxAt;
					cursorId = maxId;
					setKv(this.db, cursorKey, cursor, this.now());
					setKv(this.db, cursorIdKey, cursorId, this.now());
					ffCount += 1;
					if (rows.length < limit) break;
					continue;
				}

				this.runningScopes.add(scope);
				let out;
				try {
					out = await this._distillLines(scope, cleanRows, { extractFn });
				} finally {
					this.runningScopes.delete(scope);
				}
				llmBatches += 1;
				totalLearned += Number(out?.learned ?? 0);
				totalMemories += Number(out?.memoriesStored ?? 0);
				totalExpressions += Number(out?.expressionsAdded ?? 0);
				totalBotsDetected += Number(out?.botsDetected ?? 0);

				if (this._learningRestriction(scope)) {
					aggOk = false;
					lastErr = 'group_blocked';
					break;
				}
				if (out?.ok) {
					cursor = maxAt;
					cursorId = maxId;
					setKv(this.db, cursorKey, cursor, this.now());
					setKv(this.db, cursorIdKey, cursorId, this.now());
				} else {
					const meta = this._getMeta(scope);
					if ((Number(meta.failStreak) || 0) >= 3) {
						cursor = maxAt;
						cursorId = maxId;
						setKv(this.db, cursorKey, cursor, this.now());
						setKv(this.db, cursorIdKey, cursorId, this.now());
						this._saveMeta(scope, { failStreak: 0, retryAfter: 0 });
						this.log('warn', `[fish-core] 群聊回溯 ${scope} 连续失败 >=3 次，已推进游标跳过毒丸批次`);
					}
					aggOk = false;
					lastErr = String(out?.error || '');
					break;
				}
				if (rows.length < limit) break;
			}

			if (!touched) {
				results.push({ scope, ok: true, scanned: 0, learned: 0, memoriesStored: 0, expressionsAdded: 0 });
				continue;
			}
			results.push({
				scope,
				ok: aggOk,
				...(lastErr ? { error: lastErr } : {}),
				scanned: totalScanned,
				clean: totalClean,
				blocked: totalBlocked,
				botsDetected: totalBotsDetected,
				learned: totalLearned,
				memoriesStored: totalMemories,
				expressionsAdded: totalExpressions,
				batches: llmBatches,
				fastForwarded: ffCount,
				cursor
			});
		}
		return results;
	}

	/** 外部判别或手动触发的专项回溯，不以触发方式作为身份依据。 */
	async learnFromVerifiedSpeaker({
		groupId,
		userId,
		nickname = '',
		sampleLimit = 60,
		force = false,
		extractFn = null
	} = {}) {
		const gid = String(groupId || '').trim();
		const uid = String(userId || '').trim();
		if (!gid || !/^\d{5,13}$/.test(uid)) {
			return { ok: false, error: '缺少有效的 groupId 或 userId' };
		}
		const scope = `group:${gid}`;
		const blocked = () => this._learningRestriction(scope) || (this.fishShield?.isShielded?.(uid) ? 'bot_shielded' : '');
		const initial = blocked();
		if (initial) return { ok: true, skipped: true, reason: initial, userId: uid };

		const ts = this.now();
		const cooldownKey = `learning.afeng_learned.${uid}`;
		if (!force) {
			const prev = getKv(this.db, cooldownKey, null);
			if (prev && Number(prev.lastAt) > 0 && ts - Number(prev.lastAt) < 6 * 3600_000) {
				return {
					ok: true,
					skipped: true,
					reason: 'cooldown',
					userId: uid,
					lastAt: Number(prev.lastAt)
				};
			}
		}

		const cap = Math.max(10, Math.min(120, Math.floor(Number(sampleLimit) || 60)));
		const dedup = new Map();
		let resolvedNick = String(nickname || '').trim();

		try {
			const ledgerRows = this.db.prepare(`
				SELECT e.id, e.msg_id, e.owner_id, e.content, e.created_at
				FROM event_ledger e
				JOIN person p ON e.owner_id = ('user:' || p.canonical_id)
				WHERE e.channel_id = ? AND p.qq_uin = ? AND e.role = 'user'
				  AND NOT EXISTS (SELECT 1 FROM kv WHERE key = 'group:withdrawn:' || e.id)
				ORDER BY e.created_at DESC LIMIT ?
			`).all(scope, uid, cap);
			for (const r of ledgerRows) {
				const text = String(r.content || '').trim();
				if (!resolvedNick) resolvedNick = groupName(this.db, gid, r.owner_id);
				if (text && !dedup.has(text)) {
					dedup.set(text, { msgId: r.msg_id, eventId: r.id, userId: uid, nickname: resolvedNick, text: text.slice(0, 260), at: Number(r.created_at) || ts, isSelf: false });
				}
			}

			const qRows = this.db.prepare(`
				SELECT msg_id, text, created_at FROM quote_map
				WHERE channel_id = ? AND sender_id = ? AND is_self = 0
				ORDER BY created_at DESC LIMIT ?
			`).all(scope, uid, cap);
			for (const r of qRows) {
				const text = String(r.text || '').trim();
				if (text && !dedup.has(text)) {
					dedup.set(text, { msgId: r.msg_id, userId: uid, nickname: resolvedNick || uid, text: text.slice(0, 260), at: Number(r.created_at) || ts, isSelf: false });
				}
			}
		} catch { /* ignore */ }

		for (const item of this.getBufferedLines(scope)) {
			if (item?.userId !== uid) continue;
			const text = String(item.text || '').trim();
			if (item.nickname && !resolvedNick) resolvedNick = String(item.nickname).trim();
			if (text && !dedup.has(text)) {
				dedup.set(text, { msgId: item.msgId, userId: uid, nickname: resolvedNick || uid, text: text.slice(0, 260), at: Number(item.at) || ts, isSelf: false });
			}
		}

		const allCollected = [...dedup.values()].sort((a, b) => a.at - b.at).slice(-cap);
		const cleanLines = allCollected.filter((item) => {
			if (!item.text || [...item.text].length > 160 || !this._sourceLive(scope, item)) return false;
			if (/https?:\/\//i.test(item.text)) return false;
			return isCleanLearningLine(item.text).clean;
		});

		if (cleanLines.length < 3) {
			return {
				ok: true,
				skipped: true,
				reason: 'insufficient_clean_samples',
				userId: uid,
				nickname: resolvedNick,
				scanned: allCollected.length,
				cleanCount: cleanLines.length
			};
		}

		const speakerName = resolvedNick || uid;
		let parsed = null;
		if (typeof extractFn === 'function') {
			const res = await extractFn(cleanLines);
			parsed = Array.isArray(res) ? { terms: res } : (res && typeof res === 'object' ? res : {});
		} else if (typeof this.completeFn === 'function') {
			const personaName = String(this.getConfig?.()?.persona?.name || '小鱼');
			const existingTerms = this.slangStore.listScoped({ scope, limit: 20 });
			const verifiedParts = buildVerifiedSpeakerLearnPromptParts({
				personaName,
				existingTerms,
				lines: cleanLines
			});
			const route = this.router?.selectRoute?.({ taskType: 'digest', channel: 'qq_group' }) ?? { model: 'deepseek-flash', temperature: 0.2 };
			const llmRes = await this.completeFn({
				route,
				systemPrompt: verifiedParts.systemPrompt,
				prompt: verifiedParts.prompt,
				taskType: 'slang',
				maxTokens: 1200,
				temperature: 0.2
			});
			if (llmRes?.ok && llmRes.text) {
				parsed = parseLlmJson(llmRes.text);
			}
		}

		const restriction = blocked();
		if (restriction) return { ok: true, skipped: true, reason: restriction, userId: uid };
		if (cleanLines.some(l => !this._sourceLive(scope, l))) return { ok: true, skipped: true, reason: 'source_changed', userId: uid };
		if (!parsed || typeof parsed !== 'object') {
			// 无模型或解析失败时的轻量词频兜底，仍能把干净样本与群内反复词沉淀到自适应拟人规则中
			const freq = new Map();
			for (const l of cleanLines) {
				for (const m of l.text.matchAll(/[「“]([^」”]{2,10})[」”]|([A-Za-z][A-Za-z0-9]{2,9})/g)) {
					const tok = (m[1] || m[2] || '').trim();
					if (tok) freq.set(tok, (freq.get(tok) || 0) + 1);
				}
			}
			const fallbackTerms = [...freq.entries()]
				.filter(([, cnt]) => cnt >= 2)
				.map(([term]) => ({ term, meaning: '群友反复使用的口语，具体含义待确认' }));
			parsed = {
				terms: fallbackTerms,
				expressions: [],
				adaptiveSignals: { humanlikeCues: fallbackTerms.map((t) => t.term), roboticCues: [] }
			};
		}

		const personaName = String(this.getConfig?.()?.persona?.name || '小鱼').trim();
		let learned = 0;
		const learnedTermsList = [];
		const hasEvidence = term => typeof term === 'string' && term.trim() && cleanLines.some(l => l.text.includes(term.trim()));
		for (const item of Array.isArray(parsed.terms) ? parsed.terms.slice(0, 10) : []) {
			const term = String(item?.term ?? '').trim();
			const meaning = String(item?.meaning ?? '').trim();
			if (!meaning || learnedTermsList.includes(term) || !hasEvidence(term) || (personaName && term.includes(personaName))) continue;
			if (!isCleanLearningLine(`${term} ${meaning}`).clean) continue;
			const saved = this.slangStore.learn({ scope, term, meaning, confidence: 0.78 });
			if (saved.ok) {
				learned += 1;
				learnedTermsList.push(term);
				this.statsCounters.learnedTerms += 1;
			}
		}

		const expressionsAdded = this._mergeLearnedExpressions(scope, parsed.expressions, cleanLines, ts);
		this.statsCounters.learnedExpressions += expressionsAdded;
		this.statsCounters.afengVerifiedLearned += 1;
		this._harvestHumanSamples(scope, cleanLines, { ts });

		const fb = this.fishShield?.recordLearningFeedback?.({
			groupId: gid,
			lines: cleanLines,
			terms: learnedTermsList,
			adaptiveSignals: {
				humanlikeCues: Array.isArray(parsed.adaptiveSignals?.humanlikeCues) ? parsed.adaptiveSignals.humanlikeCues.filter(hasEvidence) : [],
				roboticCues: []
			},
			now: ts
		});

		setKv(this.db, cooldownKey, {
			lastAt: ts,
			groupId: gid,
			nickname: speakerName,
			sampleCount: cleanLines.length,
			learned,
			expressionsAdded
		}, ts);
		this.log('info', `[fish-core] 已完成 ${uid} (${speakerName}) 单独学习：干净样本=${cleanLines.length}，黑话+${learned}，表达+${expressionsAdded}`);

		return {
			ok: true,
			userId: uid,
			nickname: speakerName,
			scope,
			sampleCount: cleanLines.length,
			learned,
			expressionsAdded,
			adaptiveUpdated: Boolean(fb?.updated)
		};
	}

	detailedStats() {
		const cfg = this._cfg();
		const scopeSet = new Set(this.buffers.keys());
		try {
			for (const r of this.db.prepare("SELECT DISTINCT channel_id FROM event_ledger WHERE channel_id LIKE 'group:%'").all()) {
				if (r.channel_id) scopeSet.add(r.channel_id);
			}
			for (const r of this.db.prepare("SELECT DISTINCT scope FROM slang_entries WHERE scope LIKE 'group:%'").all()) {
				if (r.scope) scopeSet.add(r.scope);
			}
		} catch { /* ignore */ }

		const blockedGroups = this._blockedGroupSet();
		const scopes = [];
		for (const scope of scopeSet) {
			const isGroup = scope.startsWith('group:');
			const groupId = isGroup ? scope.slice('group:'.length) : '';
			const isBlocked = Boolean(isGroup && groupId && blockedGroups.has(groupId));
			const buffered = this.buffers.get(scope)?.length ?? 0;
			const meta = this._getMeta(scope);
			const cursor = Number(getKv(this.db, `learning.cursor.${scope}`, 0)) || 0;
			const cursorId = String(getKv(this.db, `learning.cursor_id.${scope}`, '') || '');
			let unlearnedEvents = 0;
			let totalEvents = 0;
			let memoryCount = 0;
			let termCount = 0;
			try {
				const evRow = this.db.prepare(
					"SELECT COUNT(*) AS total, SUM(CASE WHEN (created_at > ? OR (created_at = ? AND id > ?)) THEN 1 ELSE 0 END) AS pending FROM event_ledger WHERE channel_id = ? AND role = 'user'"
				).get(cursor, cursor, cursorId, scope);
				totalEvents = Number(evRow?.total ?? 0);
				unlearnedEvents = isBlocked ? 0 : Number(evRow?.pending ?? 0);
				if (isGroup && groupId) {
					memoryCount = Number(this.db.prepare("SELECT COUNT(*) AS n FROM memory_atoms WHERE scope = 'group' AND group_id = ? AND status = 'active'").get(groupId)?.n ?? 0);
				}
				termCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM slang_entries WHERE scope = ?').get(scope)?.n ?? 0);
			} catch { /* ignore */ }

			const exprArr = getKv(this.db, `learning.expr.${scope}`, []);
			const style = String(getKv(this.db, `learning.style.${scope}`, '') || '');
			scopes.push({
				scope,
				groupId,
				blocked: isBlocked,
				bufferedCount: buffered,
				batchTriggerLines: cfg.batchTriggerLines,
				totalEvents,
				unlearnedEvents,
				cursor,
				memoryCount,
				termCount,
				expressionCount: Array.isArray(exprArr) ? exprArr.length : 0,
				style,
				lastDistillAt: meta.lastDistillAt || 0,
				lastError: meta.lastError || '',
				running: this.runningScopes.has(scope)
			});
		}
		scopes.sort((a, b) => b.unlearnedEvents - a.unlearnedEvents || b.bufferedCount - a.bufferedCount || a.scope.localeCompare(b.scope));

		return {
			...this.statsCounters,
			bufferedScopes: this.buffers.size,
			llmReady: typeof this.completeFn === 'function',
			config: cfg,
			scopes
		};
	}

	stats() {
		return {
			...this.statsCounters,
			bufferedScopes: this.buffers.size,
			llmReady: typeof this.completeFn === 'function'
		};
	}
}
