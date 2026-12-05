/**
 * import-fish-soul.js —— 从原 dsh-fish-soul 只读精选导入高价值核心记忆、人物、日记、世界书、黑话与防污染机器人名单。
 *
 * 设计原则：
 * 1. "只占一部分"精选去噪：跳过全量 B 站刷视频自动化日志 (channel='bili')、已过期/已取代条目与海量一次性群路人，
 *    精准导入主人核心记忆、自我边界与高权重事实、日记长笔记、主力群记忆/黑话、角色卡与世界书；
 * 2. 只读打开源 soul.db 与源 JSON，绝不改动或删除任何原 dsh-fish-soul 文件；
 * 3. 全程脱敏：绝不打印或返回 accessToken、API Key、Cookie；
 * 4. 幂等安全：重复执行不产生重复记忆/笔记/世界书/人物。
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { ensureMasterPerson, getKv, setKv } from './db.js';
import { addMemory } from './store.js';
import { addNote } from './notes.js';
import { WorkingMemoryStore } from './runtime.js';
import { WorldbookStore } from './worldbook.js';
import { SlangStore } from '../dialogue/life-loop.js';

const BOUNDARY_RE = /^(?:我不|我要求|我的名字|我不接受|别给我)/;
const BOT_PERSON_RE = /(?:bot|🤖|机器人|助手|ds版|饲主\d+|主人\d+|电子.{0,8}宠物|ai鱼|机械鱼)/i;

function safeReadJson(filePath) {
	if (!filePath || !existsSync(filePath)) return null;
	try {
		return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
	} catch {
		return null;
	}
}

function normalizeImportance(rawImp) {
	const n = Number(rawImp);
	if (!Number.isFinite(n) || n <= 0) return 0.44;
	if (n <= 1.0) return Number(Math.min(0.96, Math.max(0.15, n)).toFixed(2));
	const mapped = [0.25, 0.46, 0.65, 0.82, 0.94];
	const idx = Math.max(0, Math.min(4, Math.round(n) - 1));
	return mapped[idx];
}

function mapStage(stage) {
	if (['stranger', 'acquaintance', 'friend', 'close'].includes(stage)) return stage;
	return 'acquaintance';
}

export function resolveDefaultFishSoulPaths(env = process.env) {
	const dshHome = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
	return {
		soulDbPath: join(dshHome, 'fish-soul', 'soul.db'),
		personaPath: join(dshHome, 'fish-soul', 'persona.json'),
		configPath: join(dshHome, 'fish-soul-config.json'),
		memewikiConfigPath: join(dshHome, 'memewiki.json')
	};
}

export function selectCuratedMemories(srcDb, {
	selfFactLimit = 45,
	groupLimit = 12,
	friendLimit = 8
} = {}) {
	const allActiveCount = srcDb.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active'").get().n;
	const totalRows = srcDb.prepare('SELECT COUNT(*) AS n FROM memory').get().n;
	const biliCount = srcDb.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active' AND channel = 'bili'").get().n;
	const inactiveCount = totalRows - allActiveCount;

	const selected = [];
	const seenIds = new Set();
	const pushRows = (rows, mapper) => {
		for (const r of rows) {
			if (seenIds.has(r.id)) continue;
			seenIds.add(r.id);
			selected.push(mapper(r));
		}
	};

	// 1) 主人全部有效核心记忆（private 归 user:master/private，group 归入对应 group 或 private）
	const masterRows = srcDb.prepare(`
		SELECT * FROM memory
		WHERE status = 'active' AND owner_id = 'user:master' AND (channel IS NULL OR channel != 'bili') AND kind != 'diary'
		ORDER BY importance DESC, id DESC
	`).all();
	pushRows(masterRows, (r) => {
		const isGroup = r.channel === 'qq-group' && String(r.channel_id ?? '').startsWith('group:');
		return {
			src: r,
			ownerId: 'user:master',
			scope: isGroup ? 'group' : 'private',
			groupId: isGroup ? String(r.channel_id).slice('group:'.length) : '',
			kind: BOUNDARY_RE.test(r.content || '') ? 'boundary' : (['fact', 'preference', 'event', 'episode'].includes(r.kind) ? r.kind : 'fact'),
			bucket: 'master'
		};
	});

	// 2) 自我核心边界与高价值事实（importance >= 2，非 bili）
	const selfRows = srcDb.prepare(`
		SELECT * FROM memory
		WHERE status = 'active' AND owner_id = 'self' AND (channel IS NULL OR channel != 'bili')
			AND kind IN ('fact', 'event', 'feeling') AND importance >= 2
		ORDER BY importance DESC, id DESC
		LIMIT ?
	`).all(selfFactLimit);
	pushRows(selfRows, (r) => ({
		src: r,
		ownerId: 'user:master',
		scope: 'private',
		groupId: '',
		kind: BOUNDARY_RE.test(r.content || '') ? 'boundary' : (r.kind === 'event' ? 'event' : 'fact'),
		bucket: 'self_core'
	}));

	// 3) 精选群记忆（group:*，importance >= 2）
	const groupRows = srcDb.prepare(`
		SELECT * FROM memory
		WHERE status = 'active' AND owner_id LIKE 'group:%' AND importance >= 2
		ORDER BY owner_id ASC, importance DESC, id DESC
	`).all();
	const groupCounter = new Map();
	for (const r of groupRows) {
		const gid = String(r.owner_id).slice('group:'.length);
		const cnt = groupCounter.get(gid) ?? 0;
		if (cnt >= groupLimit) continue;
		groupCounter.set(gid, cnt + 1);
		pushRows([r], (row) => ({
			src: row,
			ownerId: String(row.owner_id),
			scope: 'group',
			groupId: gid,
			kind: row.kind === 'episode' ? 'episode' : 'fact',
			bucket: 'group_core'
		}));
	}

	// 4) 熟人（acquaintance/friend/close 且非机器人）高价值记忆（importance >= 2）
	const trustedPersons = srcDb.prepare(`
		SELECT canonical_id, qq_uin, display_name, relation_stage FROM person
		WHERE deleted_at IS NULL AND canonical_id != 'master' AND relation_stage IN ('close', 'friend', 'acquaintance')
	`).all().filter((p) => !BOT_PERSON_RE.test(p.display_name || ''));

	for (const p of trustedPersons) {
		const oid = `user:${p.canonical_id}`;
		const rows = srcDb.prepare(`
			SELECT * FROM memory
			WHERE status = 'active' AND owner_id = ? AND (channel IS NULL OR channel != 'bili') AND importance >= 2
			ORDER BY importance DESC, id DESC
			LIMIT ?
		`).all(oid, friendLimit);
		pushRows(rows, (r) => {
			const isGroup = r.channel === 'qq-group' && String(r.channel_id ?? '').startsWith('group:');
			return {
				src: r,
				ownerId: oid,
				scope: isGroup ? 'group' : 'private',
				groupId: isGroup ? String(r.channel_id).slice('group:'.length) : '',
				kind: ['fact', 'event', 'episode'].includes(r.kind) ? r.kind : 'fact',
				bucket: 'trusted_friend'
			};
		});
	}

	// 5) 个人日记 (kind='diary') → Tier 2 notes
	const diaryRows = srcDb.prepare(`
		SELECT * FROM memory
		WHERE status = 'active' AND kind = 'diary'
		ORDER BY created_at DESC
		LIMIT 10
	`).all();

	const skippedNoise = Math.max(0, totalRows - biliCount - inactiveCount - selected.length - diaryRows.length);
	return {
		sourceTotal: totalRows,
		biliSkipped: biliCount,
		inactiveSkipped: inactiveCount,
		noiseSkipped: skippedNoise,
		selected,
		diaryRows,
		trustedPersons
	};
}

export function importFishSoulData({
	targetDb,
	sourceSoulDbPath = '',
	sourcePersonaPath = '',
	sourceConfigPath = '',
	sourceMemewikiPath = '',
	saveConfig = null,
	fishShield = null,
	dryRun = false,
	limits = {}
}) {
	const defaults = resolveDefaultFishSoulPaths();
	const soulDbPath = sourceSoulDbPath || defaults.soulDbPath;
	const personaPath = sourcePersonaPath || defaults.personaPath;
	const cfgPath = sourceConfigPath || defaults.configPath;
	const memeCfgPath = sourceMemewikiPath || defaults.memewikiConfigPath;

	if (!existsSync(soulDbPath)) {
		throw new Error(`找不到源 dsh-fish-soul 数据库: ${soulDbPath}`);
	}

	const srcDb = new DatabaseSync(soulDbPath, { readOnly: true });
	const now = Date.now();
	try {
		const plan = selectCuratedMemories(srcDb, limits);
		const srcPersona = safeReadJson(personaPath);
		const srcCfg = safeReadJson(cfgPath);
		const srcMemeCfg = safeReadJson(memeCfgPath);

		const masterPersonRow = srcDb.prepare("SELECT * FROM person WHERE canonical_id = 'master'").get();
		const masterQqUin = String(srcCfg?.masterQqUin || masterPersonRow?.qq_uin || '').trim();
		const masterName = String(masterPersonRow?.display_name || '主人').trim();

		const botPersons = srcDb.prepare(`
			SELECT canonical_id, qq_uin, display_name FROM person
			WHERE deleted_at IS NULL AND qq_uin IS NOT NULL AND qq_uin != '' AND canonical_id != 'master'
		`).all().filter((p) => BOT_PERSON_RE.test(p.display_name || ''));

		const masterProfileKv = srcDb.prepare("SELECT value FROM kv WHERE key = 'profile.user:master'").get();
		const slangKvs = masterQqUin
			? srcDb.prepare("SELECT key, value FROM kv WHERE key LIKE 'slang.group:%' OR key = 'slang.private:' || ?").all(masterQqUin)
			: srcDb.prepare("SELECT key, value FROM kv WHERE key LIKE 'slang.group:%'").all();

		const cardData = srcPersona?.data && typeof srcPersona.data === 'object' ? srcPersona.data : srcPersona;
		const wbEntries = Array.isArray(cardData?.character_book?.entries)
			? cardData.character_book.entries
			: (Array.isArray(srcPersona?.worldbook) ? srcPersona.worldbook : []);

		if (dryRun) {
			let slangTermCount = 0;
			for (const kv of slangKvs) {
				try {
					const parsed = JSON.parse(kv.value);
					if (Array.isArray(parsed?.terms)) slangTermCount += Math.min(25, parsed.terms.length);
				} catch { /* ignore */ }
			}
			return {
				ok: true,
				dryRun: true,
				sourceTotalMemories: plan.sourceTotal,
				plannedMemories: plan.selected.length,
				skippedBili: plan.biliSkipped,
				skippedInactive: plan.inactiveSkipped,
				skippedNoise: plan.noiseSkipped,
				plannedDiaries: plan.diaryRows.length,
				plannedPersons: 1 + plan.trustedPersons.length,
				plannedAutoShieldBots: botPersons.length,
				plannedWorldbook: wbEntries.length,
				plannedSlangTerms: slangTermCount,
				hasMasterProfile: Boolean(masterProfileKv?.value),
				hasPersona: Boolean(srcPersona),
				hasSourceConfig: Boolean(srcCfg)
			};
		}

		// 1) 主人与信任熟人
		ensureMasterPerson(targetDb, now, { masterName, masterQqUin });
		if (masterName) {
			targetDb.prepare("UPDATE person SET display_name = ?, updated_at = ? WHERE canonical_id = 'master'")
				.run(masterName, now);
		}
		let importedPersons = 1;
		for (const p of plan.trustedPersons) {
			const stage = mapStage(p.relation_stage);
			const res = targetDb.prepare(`
				INSERT OR IGNORE INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, trust_score, intimacy_score, created_at, updated_at)
				VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
			`).run(
				p.canonical_id,
				String(p.display_name || p.canonical_id).slice(0, 32),
				p.qq_uin || null,
				stage,
				stage === 'friend' ? 0.65 : 0.4,
				stage === 'friend' ? 0.6 : 0.3,
				now,
				now
			);
			if (res.changes > 0) importedPersons += 1;
		}

		// 2) 自动将源库里已识别的群聊其他 AI 鱼预置进 FishShield
		let autoShieldedBots = 0;
		for (const bp of botPersons) {
			const uid = String(bp.qq_uin).trim();
			if (!/^\d{5,13}$/.test(uid)) continue;
			if (fishShield && typeof fishShield.shieldManual === 'function') {
				const out = targetDb.prepare(`
					INSERT OR IGNORE INTO shielded_bots (user_id, source, status, score, reason, evidence_json, hit_count, created_at, updated_at)
					VALUES (?, 'auto', 'shielded', 95, ?, '["fish_soul_person_import"]', 1, ?, ?)
				`).run(uid, `导入自 fish-soul 识别的其他鱼 (${String(bp.display_name).slice(0, 24)})`, now, now);
				if (out.changes > 0) autoShieldedBots += 1;
			} else {
				const out = targetDb.prepare(`
					INSERT OR IGNORE INTO shielded_bots (user_id, source, status, score, reason, evidence_json, hit_count, created_at, updated_at)
					VALUES (?, 'auto', 'shielded', 95, ?, '["fish_soul_person_import"]', 1, ?, ?)
				`).run(uid, `导入自 fish-soul (${String(bp.display_name).slice(0, 24)})`, now, now);
				if (out.changes > 0) autoShieldedBots += 1;
			}
		}

		// 3) 精选记忆导入（按 source_event_id = 'fish-soul:<id>' 严格幂等）
		let importedMemories = 0;
		let skippedDuplicates = 0;
		for (const item of plan.selected) {
			const srcIdTag = `fish-soul:${item.src.id}`;
			const exists = targetDb.prepare('SELECT id FROM memory_atoms WHERE source_event_id = ?').get(srcIdTag);
			if (exists) {
				skippedDuplicates += 1;
				continue;
			}
			const r = addMemory(targetDb, {
				ownerId: item.ownerId,
				scope: item.scope,
				groupId: item.groupId,
				kind: item.kind,
				content: item.src.content,
				keywords: item.src.keywords ?? '',
				importance: normalizeImportance(item.src.importance),
				confidence: 0.9,
				sourceEventId: srcIdTag,
				bypassGate: false,
				now: Number(item.src.created_at) || now
			});
			if (r.stored) importedMemories += 1;
			else skippedDuplicates += 1;
		}

		// 4) 日记导入 Tier 2 叙事笔记
		let importedNotes = 0;
		for (const d of plan.diaryRows) {
			const dateStr = new Date(Number(d.created_at) || now).toISOString().slice(0, 10);
			const title = `原小鱼日记 · ${dateStr} (#${d.id})`;
			const dup = targetDb.prepare('SELECT id FROM memory_notes WHERE owner_id = ? AND title = ? AND archived = 0')
				.get('user:master', title);
			if (dup) continue;
			addNote(targetDb, {
				ownerId: 'user:master',
				scope: 'private',
				title,
				summary: String(d.content ?? '').slice(0, 80),
				tags: `diary,fish-soul,${dateStr}`,
				body: String(d.content ?? ''),
				now: Number(d.created_at) || now
			});
			importedNotes += 1;
		}

		// 5) Tier 1 主人常驻工作记忆
		let importedWorkingMem = false;
		if (masterProfileKv?.value) {
			let profText = '';
			try {
				profText = JSON.parse(masterProfileKv.value)?.text || '';
			} catch { /* ignore */ }
			if (profText) {
				const wm = new WorkingMemoryStore(targetDb);
				const snap = wm.snapshot('user:master');
				const trimmed = String(profText).slice(0, 420);
				if (!snap.userEntries.some((e) => e.content === trimmed)) {
					try {
						wm.mutate('user:master', {
							action: 'add',
							target: 'user',
							content: trimmed,
							importance: 'critical',
							pinned: true
						});
						importedWorkingMem = true;
					} catch { /* 容忍超出容量或冲突 */ }
				}
			}
		}

		// 6) 世界书导入 (10 条，含 comfy_generate_image 规则)
		const wb = new WorldbookStore(targetDb);
		const existingWbNames = new Set(wb.listEntries().map((e) => e.name));
		let importedWorldbook = 0;
		for (const entry of wbEntries) {
			const title = String(entry.name || entry.comment || (entry.id !== undefined ? `伴侣设定#${entry.id}` : '未命名设定')).trim().slice(0, 80);
			if (!entry.content || existingWbNames.has(title)) continue;
			wb.addEntry({
				scope: 'global',
				name: title,
				keys: Array.isArray(entry.keys) ? entry.keys : [],
				secondaryKeys: Array.isArray(entry.secondaryKeys || entry.secondary_keys) ? (entry.secondaryKeys || entry.secondary_keys) : [],
				selectiveLogic: entry.selectiveLogic || 'ANY',
				constant: Boolean(entry.constant),
				priority: Number(entry.insertion_order ?? entry.order) || 100,
				enabled: entry.enabled !== false,
				content: String(entry.content)
			});
			existingWbNames.add(title);
			importedWorldbook += 1;
		}

		// 7) 群黑话导入
		const slangStore = new SlangStore(targetDb);
		let importedSlang = 0;
		for (const kv of slangKvs) {
			const scope = kv.key.startsWith('slang.group:')
				? kv.key.slice('slang.'.length)
				: 'private:user:master';
			let parsed = null;
			try { parsed = JSON.parse(kv.value); } catch { parsed = null; }
			const terms = Array.isArray(parsed?.terms) ? parsed.terms.slice(0, 25) : [];
			for (const t of terms) {
				if (!t?.term || !t?.meaning) continue;
				const r = slangStore.learn({ scope, term: t.term, meaning: t.meaning, confidence: 0.78 });
				if (r.ok) importedSlang += 1;
			}
		}

		// 8) 同步非敏感配置 + persona + DSH provider + 本地多模态端点到 config.json
		let configSynced = false;
		if (typeof saveConfig === 'function') {
			const patch = {};
			if (cardData) {
				const rawPersona = String(cardData.description || cardData.persona || '').trim();
				const anchorLine = String(cardData.extensions?.fish_soul?.anchor || cardData.anchor || '').trim();
				patch.persona = {
					name: String(cardData.name || '小鱼').trim(),
					masterName,
					corePrompt: rawPersona.slice(0, 680),
					voiceRules: (anchorLine || '短句口语，先自然接话再吐半句槽；不用列表/小标题/括号舞台动作/鱼八股。').slice(0, 220),
					styleMode: 'wenyan'
				};
			}
			patch.models = {
				strategy: 's5_hybrid',
				provider: 'deepseek-account',
				privateModel: 'deepseek-v4-pro',
				flashModel: 'deepseek-flash'
			};
			if (srcCfg?.qq) {
				patch.qq = {
					enabled: srcCfg.qq.enabled === true,
					wsUrl: String(srcCfg.qq.wsUrl || 'ws://127.0.0.1:3001'),
					masterQqUin: masterQqUin || '',
					groupAllowList: Array.isArray(srcCfg.qq.groupAllowList) ? srcCfg.qq.groupAllowList.map(String) : [],
					privateAllowList: Array.isArray(srcCfg.qq.privateAllowList) ? srcCfg.qq.privateAllowList.map(String) : [],
					groupsEnabled: true,
					allGroups: srcCfg.qq.allGroups === true,
					allFriends: srcCfg.qq.allFriends === true,
					groupMentionOnly: srcCfg.qq.mentionOnly === true,
					...(typeof srcCfg.qq.accessToken === 'string' && srcCfg.qq.accessToken ? { accessToken: srcCfg.qq.accessToken } : {})
				};
			}
			if (srcCfg?.voice) {
				patch.media = {
					voice: {
						enabled: srcCfg.voice.enabled !== false,
						ttsBaseURL: String(srcCfg.voice.ttsBaseURL || 'http://127.0.0.1:9881'),
						sttBaseURL: String(srcCfg.voice.sttBaseURL || 'http://127.0.0.1:9882'),
						ttsModel: String(srcCfg.voice.ttsModel || 'qwen3-tts-0.6b'),
						ttsVoice: String(srcCfg.voice.ttsVoice || 'dayu'),
						sttModel: String(srcCfg.voice.sttModel || 'SenseVoiceSmall'),
						speak: ['never', 'mirror', 'sometimes'].includes(srcCfg.voice.speak) ? srcCfg.voice.speak : 'sometimes',
						maxChars: Number(srcCfg.voice.maxChars) || 80,
						ttsPerDay: Number(srcCfg.voice.ttsPerDay) || 60,
						sttPerDay: Number(srcCfg.voice.sttPerDay) || 200,
						timeoutSec: Number(srcCfg.voice.timeoutSec) || 120,
						...(typeof srcCfg.voice.ttsApiKey === 'string' && srcCfg.voice.ttsApiKey ? { ttsApiKey: srcCfg.voice.ttsApiKey } : {}),
						...(typeof srcCfg.voice.sttApiKey === 'string' && srcCfg.voice.sttApiKey ? { sttApiKey: srcCfg.voice.sttApiKey } : {})
					}
				};
			}
			if (srcMemeCfg && typeof srcMemeCfg === 'object') {
				patch.memewiki = {
					enabled: true,
					autoInject: srcMemeCfg['自动思考梗'] !== false,
					trollSwitch: srcMemeCfg['串子开关'] !== false,
					trollLevel: Number.isFinite(Number(srcMemeCfg['串子程度'])) ? Number(srcMemeCfg['串子程度']) : 80
				};
			}
			saveConfig(patch);
			configSynced = true;
		}

		setKv(targetDb, 'fish_soul.imported_at', now, now);

		return {
			ok: true,
			dryRun: false,
			sourceTotalMemories: plan.sourceTotal,
			importedMemories,
			skippedBili: plan.biliSkipped,
			skippedInactive: plan.inactiveSkipped,
			skippedNoise: plan.noiseSkipped,
			skippedDuplicates,
			importedNotes,
			importedWorkingMem,
			importedWorldbook,
			importedSlang,
			importedPersons,
			autoShieldedBots,
			configSynced
		};
	} finally {
		try { srcDb.close(); } catch { /* ignore */ }
	}
}
