/**
 * adapter.js —— DSH 0.3.0-rc.3 (兼 DSH Next 0.2.2-rc.5+) 宿主隔离、前缀缓存保护、CUA 隔离与上下文冻结适配器。
 *
 * 关键不变量：
 * 1. systemPrompt.section({ complete: true, interpolate: false }) 内容 100% 字节静态，
 *    同时兼容 deepseek-v4-pro 与 deepseek-flash 的前缀 KV 缓存。
 * 2. 所有动态数据进入唯一 required: true 的 systemPrompt.context()，且同一轮内通过
 *    _turnFreezeKey 冻结返回文本，彻底消除 0.2.2-rc.5 多步工具调用时的 <system-reminder> 膨胀。
 * 3. tools.restrict() + tools/pre-execute 双保险，并带同参 3 次熔断器（loop breaker）。
 * 4. 通过 herSessions 注册的桌面端“我们的会话”，自动将无 QQ 来源消息归属到 master。
 */
import { createHash } from 'node:crypto';
import { planRelationshipCompaction } from './compactor.js';
import { ensureMasterPerson, getKv, setKv, withTransaction } from '../memory/db.js';

const STATIC_SECTION_NAME = 'fish-core:persona';
const DYNAMIC_CONTEXT_NAME = 'fish-core:dynamic';
const DYNAMIC_CONTEXT_ORDER = 900;
const PTC_PRESET_RE = /tool-(?:executor|registry)-ptc|\bptc\b/i;
const CREATOR_PRESET_RE = /fish-core-persona-creator/i;
const CODING_SECTION_PREFIXES = [
	'harness:source', 'app:', 'mcp:', 'computer-use:', 'cua:', 'working-directory:',
	'tool:bash', 'tool:pwsh', 'tool:read', 'tool:write', 'tool:edit', 'tool:apply_patch',
	'tool:document_', 'tool:schedule_', 'tool:terminal', 'tool:exec_host', 'tool:subagent',
	'tool:agent_team', 'tool:cua', 'tool:web_search'
];
const STRIPPABLE_EXACT_SECTIONS = new Set([
	'plan:policy',
	'team:policy',
	'tools:sdk',
	'ui:deliverable-file-references',
	'context:file-reference',
	'mcp-resource-servers',
	'deployment:persona-prefix',
	'deployment:persona-suffix',
	'computer-use:dsh-cua',
	'working-directory:current'
]);
const STRIPPABLE_STEP_SOURCES = new Set(['agent-instructions', 'time-context', 'skill-catalog', 'cua-held-inputs']);

export function sha256Hex(text) {
	return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function stableJson(val) {
	if (val === null || typeof val !== 'object') return JSON.stringify(val);
	if (Array.isArray(val)) return `[${val.map(stableJson).join(',')}]`;
	const keys = Object.keys(val).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(',')}}`;
}

/** 扫描并避开 PTC、人格共创及 complete:true 的 chat 预设（优先 standard）。 */
export function selectSafePresetId(presets = []) {
	if (!Array.isArray(presets) || presets.length === 0) return undefined;
	const safeList = presets
		.map((p) => String(p?.id ?? p?.name ?? p ?? ''))
		.filter((id) => Boolean(id) && !PTC_PRESET_RE.test(id) && !CREATOR_PRESET_RE.test(id));
	if (safeList.length === 0) return undefined;
	const std = safeList.find((id) => id === 'standard');
	if (std) return std;
	const nonChat = safeList.find((id) => id !== 'chat');
	return nonChat ?? safeList[0];
}

/**
 * 持久化 companion session registry（基于 Session ID，不基于 cwd）。
 */
export class SessionRegistry {
	constructor(db) {
		this.db = db;
	}

	register({ sessionId, channelId, ownerId, presetId = '', now = Date.now() }) {
		if (!sessionId) return;
		this.db.prepare(`
			INSERT INTO her_sessions (session_id, channel_id, owner_id, preset_id, created_at, last_active_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET
				channel_id = excluded.channel_id,
				owner_id = excluded.owner_id,
				preset_id = COALESCE(NULLIF(excluded.preset_id, ''), her_sessions.preset_id),
				last_active_at = excluded.last_active_at
		`).run(String(sessionId), String(channelId ?? ''), String(ownerId ?? 'user:master'), String(presetId ?? ''), now, now);
	}

	get(sessionId) {
		if (!sessionId) return null;
		return this.db.prepare('SELECT * FROM her_sessions WHERE session_id = ?').get(String(sessionId)) ?? null;
	}

	has(sessionId) {
		return this.get(sessionId) !== null;
	}

	findByChannel(channelId) {
		return this.db.prepare('SELECT * FROM her_sessions WHERE channel_id = ? ORDER BY last_active_at DESC LIMIT 1').get(String(channelId)) ?? null;
	}

	touch(sessionId, now = Date.now()) {
		this.db.prepare('UPDATE her_sessions SET last_active_at = ? WHERE session_id = ?').run(now, String(sessionId));
	}

	remove(sessionId) {
		if (!sessionId) return 0;
		const res = this.db.prepare('DELETE FROM her_sessions WHERE session_id = ?').run(String(sessionId));
		return Number(res?.changes ?? 0);
	}

	retireQqSessions() {
		const res = this.db.prepare("DELETE FROM her_sessions WHERE channel_id LIKE 'private:%' OR channel_id LIKE 'group:%'").run();
		return Number(res?.changes ?? 0);
	}

	retireGroupSessions() {
		const res = this.db.prepare("DELETE FROM her_sessions WHERE channel_id LIKE 'group:%'").run();
		return Number(res?.changes ?? 0);
	}
}

/**
 * 解析会话发言人：
 * - 有明确 QQ/渠道来源则归属对应用户；
 * - 无外部渠道来源但属于已注册的桌面 companion session，必须兜底到 master（绝不回落为 unknown）。
 */
export function resolveSessionSpeaker(db, {
	sessionId,
	channel = 'dsh',
	sourceUserId = '',
	isRegisteredSession = false,
	registeredChannelId = '',
	registeredOwnerId = '',
	now = Date.now()
}) {
	const regCid = String(registeredChannelId ?? '').trim();
	const regOwner = String(registeredOwnerId ?? '').trim();
	if (regCid.startsWith('group:') || channel === 'qq_group') {
		return {
			ownerId: regOwner || regCid || 'group:unknown',
			person: null,
			isMaster: false,
			scope: 'group',
			groupId: regCid.startsWith('group:') ? regCid.slice('group:'.length) : ''
		};
	}
	if (regOwner && regOwner !== 'user:master') {
		return {
			ownerId: regOwner,
			person: null,
			isMaster: false,
			scope: 'private',
			groupId: ''
		};
	}
	const uid = String(sourceUserId ?? '').trim();
	if (channel === 'dsh' || uid === '' || isRegisteredSession) {
		const master = ensureMasterPerson(db, now);
		return {
			ownerId: `user:${master.canonical_id}`,
			person: master,
			isMaster: true,
			scope: 'private',
			groupId: ''
		};
	}
	return {
		ownerId: `user:qq_${uid}`,
		person: null,
		isMaster: false,
		scope: 'private',
		groupId: ''
	};
}

/**
 * 挂载单会话级 companion 运行时。
 * 所有 hook 与 section 均只挂载在传入的 agentCtx 作用域内，绝不污染用户常规代码会话。
 */
export function mountCompanionAgent(agentCtx, {
	staticPersonaText,
	getDynamicBlock,
	allowedToolNames = [],
	masterOnlyWriteTools = ['fish_remember', 'fish_forget', 'fish_open_loop', 'fish_working_memory', 'fish_worldbook_add', 'fish_schedule_alarm', 'fish_shield_bot', 'fish_qq_action', 'fish_qzone'],
	isMasterTurn = () => true,
	allowHostTools = false,
	shadowDeploymentPersona = false,
	onCompactionNeeded = null,
	requestHook = null,
	maxConsecutiveSameToolCall = 3,
	log = () => {}
}) {
	const frozenCache = new Map(); // turnKey -> string
	const toolStrikeCounter = new Map(); // turnKey -> Map<signature, count>
	let currentTurnKey = 'turn-0';
	const disposers = [];
	const pushDispose = (d) => { if (typeof d === 'function') disposers.push(d); };

	// 0) DSH 0.3 防双 complete:true 冲突：若预设声明了 deployment:persona-prefix(complete:true)，先在 agent.ctx 以 complete:false 遮蔽它
	if (shadowDeploymentPersona && agentCtx?.systemPrompt && typeof agentCtx.systemPrompt.section === 'function') {
		try {
			const prefixOrder = typeof agentCtx.systemPrompt.getSectionOrder === 'function'
				? agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
				: -10;
			pushDispose(agentCtx.systemPrompt.section({
				name: 'deployment:persona-prefix',
				order: Number.isFinite(prefixOrder) ? prefixOrder : -10,
				complete: false,
				interpolate: false,
				text: ''
			}));
		} catch (err) {
			log('warn', `[fish-core] 遮蔽 deployment:persona-prefix 跳过: ${err?.message ?? err}`);
		}
	}

	// 1) 100% 字节静态单一权威人格段（complete: true 替代宿主 20+ 编程段）
	const staticText = String(staticPersonaText ?? '').trim();
	const staticHash = sha256Hex(staticText);
	try {
		pushDispose(agentCtx.systemPrompt.section({
			name: STATIC_SECTION_NAME,
			order: 0,
			complete: true,
			interpolate: false,
			text: staticText
		}));
	} catch (err) {
		log('warn', `[fish-core] static section 注册失败（跳过继续运行）: ${err?.message ?? err}`);
	}

	// 2) 抑制宿主无关运行时上下文（working-directory / sandbox-policy / approval-policy 等）
	if (typeof agentCtx.systemPrompt.suppressRuntimeContext === 'function') {
		try {
			agentCtx.systemPrompt.suppressRuntimeContext();
		} catch (err) {
			log('warn', `[fish-core] suppressRuntimeContext 跳过: ${err?.message ?? err}`);
		}
	}

	// 3) 唯一动态 context（required: true），必须传有限数字 order，同一 turnKey 内严保字节冻结，消除 RC5 多步膨胀
	const buildDynamicText = () => {
		if (frozenCache.has(currentTurnKey)) {
			return frozenCache.get(currentTurnKey);
		}
		const built = String(getDynamicBlock(currentTurnKey) ?? '');
		if (frozenCache.size > 8) {
			const oldestKey = frozenCache.keys().next().value;
			frozenCache.delete(oldestKey);
		}
		frozenCache.set(currentTurnKey, built);
		return built;
	};
	let disposeContext = null;
	let dynamicFallback = null;
	let useAssembleDynamicFallback = false;
	try {
		disposeContext = agentCtx.systemPrompt.context({
			name: DYNAMIC_CONTEXT_NAME,
			order: DYNAMIC_CONTEXT_ORDER,
			interpolate: false,
			required: true,
			text: buildDynamicText
		});
	} catch (err) {
		// RC 版本差异或同名冲突导致 context() 拒绝注册时：
		// 若宿主支持 system-prompt/assemble，优先延迟到每轮装配时再取冻结后的当轮动态文本，
		// 避免在挂载瞬间提前凝固开场占位文本；仅在缺少 agentCtx.on 时退回一次性 section。
		log('warn', `[fish-core] dynamic context 注册失败，启用降级通道: ${err?.message ?? err}`);
		if (typeof agentCtx.on === 'function') {
			useAssembleDynamicFallback = true;
		} else {
			try {
				dynamicFallback = agentCtx.systemPrompt.section({
					name: `${DYNAMIC_CONTEXT_NAME}:fallback`,
					order: DYNAMIC_CONTEXT_ORDER + 1,
					interpolate: false,
					text: buildDynamicText()
				});
			} catch (err2) {
				log('warn', `[fish-core] 降级 section 也失败: ${err2?.message ?? err2}`);
			}
		}
	}

	// 4) 工具白名单隔离（字典序稳定以保 KV 缓存 + DSH 0.3 unknown inherited tools 安全收敛）
	// + tools.guard 单调安全门 + tools/pre-execute 3-strike 防死循环熔断
	const allowSet = new Set(allowedToolNames);
	const sortedAllow = [...allowSet].sort();
	const masterWriteSet = new Set(masterOnlyWriteTools);
	const isHostToolsOpen = () => (typeof allowHostTools === 'function' ? Boolean(allowHostTools()) : Boolean(allowHostTools)) && Boolean(isMasterTurn());
	if (!isHostToolsOpen() && agentCtx.tools && typeof agentCtx.tools.restrict === 'function' && sortedAllow.length > 0) {
		let targetAllow = sortedAllow;
		if (typeof agentCtx.tools.getAll === 'function') {
			try {
				const inherited = agentCtx.tools.getAll() ?? [];
				const knownNames = new Set(inherited.map((t) => String(t?.name ?? '')).filter(Boolean));
				if (knownNames.size > 0) {
					const filtered = sortedAllow.filter((n) => knownNames.has(n));
					if (filtered.length > 0) targetAllow = filtered;
				}
			} catch { /* ignore */ }
		}
		try {
			pushDispose(agentCtx.tools.restrict({ allow: targetAllow }));
		} catch (err) {
			const msg = String(err?.message ?? err);
			if (/unknown inherited tool/i.test(msg)) {
				const badNames = new Set([...msg.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
				const narrowed = targetAllow.filter((n) => !badNames.has(n));
				if (narrowed.length > 0) {
					try {
						pushDispose(agentCtx.tools.restrict({ allow: narrowed }));
					} catch (err2) {
						log('warn', `[fish-core] tools.restrict 二次收窄失败，改由 guard/pre-execute 兜底: ${err2?.message ?? err2}`);
					}
				}
			} else {
				log('warn', `[fish-core] tools.restrict 收窄失败，改由 guard/pre-execute 兜底: ${msg}`);
			}
		}
	}

	if (agentCtx.tools && typeof agentCtx.tools.guard === 'function') {
		try {
			pushDispose(agentCtx.tools.guard((exec) => {
				const toolName = String(exec?.name ?? exec?.toolName ?? '');
				if (!isHostToolsOpen() && allowSet.size > 0 && !allowSet.has(toolName)) {
					return `当前陪伴会话未开放工具 ${toolName}`;
				}
				if (masterWriteSet.has(toolName) && !isMasterTurn()) {
					return `非主人对话禁止修改长期记忆 (${toolName})`;
				}
				return undefined;
			}));
		} catch (err) {
			log('warn', `[fish-core] tools.guard 注册失败，改由 pre-execute 兜底: ${err?.message ?? err}`);
		}
	}

	pushDispose(disposeContext);
	pushDispose(dynamicFallback);

	if (typeof agentCtx.on === 'function') {
		// system-prompt/assemble 兜底清理残留的编程/MCP/Surface 段；并在 context() 失败时按轮注入动态段落
		pushDispose(agentCtx.on('system-prompt/assemble', async (arg1, arg2, next) => {
			const pass = typeof next === 'function' ? next : typeof arg2 === 'function' ? arg2 : null;
			const result = pass ? await pass() : arg1;
			if (!result || !Array.isArray(result.sections)) return result;
			const filteredSections = result.sections.filter((sec) => {
				const name = String(sec?.name ?? '');
				if (name === STATIC_SECTION_NAME || name === DYNAMIC_CONTEXT_NAME || name === `${DYNAMIC_CONTEXT_NAME}:fallback` || name === 'harness:identity') return true;
				if (STRIPPABLE_EXACT_SECTIONS.has(name)) return false;
				if (isHostToolsOpen() && (name.startsWith('tool:') || name.startsWith('mcp:'))) return true;
				if (name.startsWith('tool:')) {
					return allowSet.size > 0 ? allowSet.has(name.slice(5)) : !CODING_SECTION_PREFIXES.some((prefix) => name.startsWith(prefix));
				}
				return !CODING_SECTION_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix));
			});
			if (useAssembleDynamicFallback) {
				const dynText = buildDynamicText();
				const fallbackName = `${DYNAMIC_CONTEXT_NAME}:fallback`;
				const hasDynamicSection = filteredSections.some((sec) => {
					const name = String(sec?.name ?? '');
					return name === DYNAMIC_CONTEXT_NAME || name === fallbackName;
				});
				if (dynText && !hasDynamicSection) {
					filteredSections.push({
						name: fallbackName,
						order: DYNAMIC_CONTEXT_ORDER,
						interpolate: false,
						text: dynText
					});
				}
			}
			return {
				...result,
				sections: filteredSections
			};
		}, { prepend: true }));

		// agent/pre-step 剥离冗余指令与触发中文双轨预压缩
		pushDispose(agentCtx.on('agent/pre-step', async (stepCtx, next) => {
			const res = typeof next === 'function' ? await next() : stepCtx;
			if (!res || res.kind === 'reject' || !Array.isArray(res.messages)) return res;

			const filteredMessages = res.messages.filter((msg) => {
				const kind = String(msg?.source?.kind ?? '');
				return !STRIPPABLE_STEP_SOURCES.has(kind);
			});

			if (typeof onCompactionNeeded === 'function') {
				try {
					await onCompactionNeeded({ stepCtx, messages: filteredMessages, planRelationshipCompaction });
				} catch (err) {
					log('warn', `[fish-core] 关系预压缩失败（跳过本轮）: ${err?.message ?? err}`);
				}
			}

			if (filteredMessages.length === res.messages.length) return res;
			return { ...res, messages: filteredMessages };
		}, { prepend: true }));

		// tools/pre-execute 双重拦截 + 3-strike 同参熔断
		pushDispose(agentCtx.on('tools/pre-execute', async (call, next) => {
			const toolName = String(call?.name ?? call?.toolName ?? '');
			if (!isHostToolsOpen() && allowSet.size > 0 && !allowSet.has(toolName)) {
				return { kind: 'deny', reason: `当前陪伴会话未开放工具 ${toolName}` };
			}
			if (masterWriteSet.has(toolName) && !isMasterTurn()) {
				return { kind: 'deny', reason: `非主人对话禁止修改长期记忆 (${toolName})` };
			}
			let strikes = toolStrikeCounter.get(currentTurnKey);
			if (!strikes) {
				strikes = new Map();
				if (toolStrikeCounter.size > 8) {
					toolStrikeCounter.delete(toolStrikeCounter.keys().next().value);
				}
				toolStrikeCounter.set(currentTurnKey, strikes);
			}
			const sig = `${toolName}:${stableJson(call?.input ?? call?.arguments ?? {})}`;
			const nextCount = (strikes.get(sig) ?? 0) + 1;
			strikes.set(sig, nextCount);
			if (nextCount >= maxConsecutiveSameToolCall) {
				return { kind: 'deny', reason: '同一工具和参数在当前回合已连续调用达到上限，请直接用已有结果回答' };
			}
			return typeof next === 'function' ? await next() : { kind: 'allow' };
		}));

		if (typeof requestHook === 'function') {
			pushDispose(agentCtx.on('agent/request', requestHook));
		}
	}

	return {
		staticHash,
		staticBytes: Buffer.byteLength(staticText, 'utf8'),
		setTurnFreezeKey(turnKey) {
			currentTurnKey = String(turnKey || `turn-${Date.now()}`);
		},
		clearTurnFreeze(turnKey) {
			if (turnKey) {
				frozenCache.delete(turnKey);
				toolStrikeCounter.delete(turnKey);
			} else {
				frozenCache.clear();
				toolStrikeCounter.clear();
			}
		},
		dispose() {
			for (const fn of disposers.splice(0)) {
				try { fn(); } catch { /* 忽略卸载报错 */ }
			}
		}
	};
}

/** 记录或读取单调会话轮次序号（SQLite 原子事务保证并发唯一，断重启可追溯）。 */
export function nextSessionTurnKey(db, sessionId) {
	const key = `turn_seq:${sessionId}`;
	return withTransaction(db, () => {
		const next = Number(getKv(db, key, 0)) + 1;
		setKv(db, key, next);
		return `${sessionId}#${next}`;
	});
}
