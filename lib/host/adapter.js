/**
 * adapter.js —— DSH 0.4.0-rc.2 (兼 DSH 0.3.x / DSH Next 0.2.2-rc.5+) 宿主隔离、前缀缓存保护、CUA 隔离与上下文冻结适配器。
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
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { planRelationshipCompaction } from './compactor.js';
import { ensureMasterPerson, getKv, setKv, withTransaction } from '../memory/db.js';

export const COMPANION_PRESET_ID = 'fish-core-companion';
export const COMPANION_PRESET_NAME = '小鱼陪伴 · 日常对话';
export const MASTER_COMPANION_PRESET_ID = 'fish-core-master-companion';
export const MASTER_COMPANION_PRESET_NAME = '小鱼陪伴 · 主人专属';

export function isCompanionPresetId(presetId) {
	return presetId === COMPANION_PRESET_ID || presetId === MASTER_COMPANION_PRESET_ID;
}

export function isInternalHostSessionId(sessionId) {
	return /^(?:mnemon-|subagent-|workflow-|compaction-|internal-)/i.test(String(sessionId ?? '').trim());
}

export function isFishManagedQqSessionId(sessionId) {
	return /^fish-core-(?:group|private)_/i.test(String(sessionId ?? '').trim());
}
export const COMPANION_FALLBACK_PREFIX = '我是你的长期日常陪伴搭子。相比任何外部知识与工具，我更在乎这段对话里真实发生过的记忆、细节和感受。我顺着对方话里的具体事情自然聊天，不写舞台括号动作，不摆客服菜单，记不清就直说记不清。';
export const COMPANION_PRESET_PLUGINS = Object.freeze([
	{
		id: 'persona',
		name: '@deepseek-ai/dsh-persona',
		config: {
			prefix: COMPANION_FALLBACK_PREFIX,
			complete: true,
			includeRuntimeContext: false
		}
	},
	{
		id: 'optional-working-directory-context',
		name: '@deepseek-ai/dsh-working-directory-context',
		config: { required: false }
	},
	{
		id: 'tool-web',
		name: '@deepseek-ai/dsh-tool-web',
		config: { fetch: true, searchTimeoutMs: 60000 }
	},
	{
		id: 'tool-fs',
		name: '@deepseek-ai/dsh-tool-fs',
		config: { read: false, readImage: true, write: false, edit: false }
	},
	{
		id: 'compaction',
		name: 'cordis:group',
		group: true,
		isolate: { compaction: true },
		config: [
			{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
			{ id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' }
		]
	}
]);
export const MASTER_COMPANION_PRESET_PLUGINS = Object.freeze([
	{
		id: 'persona',
		name: '@deepseek-ai/dsh-persona',
		config: {
			prefix: COMPANION_FALLBACK_PREFIX,
			complete: true,
			includeRuntimeContext: false
		}
	},
	{
		id: 'optional-working-directory-context',
		name: '@deepseek-ai/dsh-working-directory-context',
		config: { required: false }
	},
	{
		id: 'tool-web',
		name: '@deepseek-ai/dsh-tool-web',
		config: { fetch: true, searchTimeoutMs: 60000 }
	},
	{
		id: 'tool-fs',
		name: '@deepseek-ai/dsh-tool-fs',
		config: { read: true, readImage: true, write: false, edit: false }
	},
	{
		id: 'tool-schedule',
		name: '@deepseek-ai/dsh-tool-schedule'
	},
	{
		id: 'tool-document',
		name: '@deepseek-ai/dsh-tool-document'
	},
	{
		id: 'present',
		name: '@deepseek-ai/dsh-tool-present'
	},
	{
		id: 'tool-todo',
		name: '@deepseek-ai/dsh-tool-todo',
		config: { allowParallelInProgress: true }
	},
	{
		id: 'tool-ask-user',
		name: '@deepseek-ai/dsh-tool-ask-user'
	},
	{
		id: 'compaction',
		name: 'cordis:group',
		group: true,
		isolate: { compaction: true, toolResultPruner: true },
		config: [
			{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
			{ id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
			{
				id: 'tool-result-pruner',
				name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
				config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 }
			}
		]
	}
]);
export const CODING_TOOL_NAME_RE = /^(?:bash|pwsh|ops_bash|shell|terminal|exec_host|exec_host_policy|write|edit|apply_patch|str_replace_editor|glob|grep|fs_search|lsp_|jobs|pty|subagent|subagent_fork|subagent_control|session_query|session_control|workspace_dependencies|workflow|ptc|cua|cua_run_code|computer_use|cordis_|plan_|goal_|skill_|plugin_manager|plugin_market)/i;
export const MASTER_BASIC_HOST_TOOL_NAMES = Object.freeze([
	'web_search',
	'web_fetch',
	'read',
	'read_image',
	'schedule_create',
	'schedule_list',
	'schedule_view',
	'schedule_edit',
	'document_read',
	'document_render',
	'document_convert',
	'document_recalculate',
	'present',
	'todo_write',
	'todo_read',
	'ask_user_question'
]);
export const THIRD_PARTY_STEP_SOURCE_RE = /^(?:mnemon|memory|dsh-memory|hindsight|mcp:|skill|plugin:|agent-instructions|working-directory|cua-|latest-reminder)/i;
const CORE_STEP_SOURCE_KINDS = new Set(['user', 'assistant', 'tool', 'tool-result', 'compaction', 'fish-core']);
const THIRD_PARTY_PLUGIN_ID_RE = /(?:mnemon|hindsight|dsh-memory)/i;
const CODING_ONLY_SECTION_PREFIXES = [
	'tool:bash', 'tool:pwsh', 'tool:ops_bash', 'tool:write', 'tool:edit', 'tool:apply_patch', 'tool:str_replace_editor',
	'tool:glob', 'tool:grep', 'tool:lsp', 'tool:jobs', 'tool:pty', 'tool:terminal', 'tool:exec_host',
	'tool:session_query', 'tool:session_control', 'tool:workspace_dependencies', 'tool:report',
	'tool:subagent', 'tool:subagent_control', 'tool:workflow', 'tool:agent_team', 'tool:cua', 'tool:cordis',
	'tool:goal', 'tool:skill', 'computer-use:', 'cua:', 'behavior:progress-updates', 'session-environment:',
	'web-surface:', 'plugin-clis:'
];
export const HOST_CODING_PROMPT_RE = /You are a coding agent powered by|You are an AI agent powered by DeepSeek Harness|You are a helpful software engineer assistant|该助手为DeepSeek，由深度求索公司创造/i;

const STATIC_SECTION_NAME = 'fish-core:persona';
const DYNAMIC_CONTEXT_NAME = 'fish-core:dynamic';
const DYNAMIC_CONTEXT_ORDER = 900;
export const PTC_PRESET_RE = /tool-(?:executor|registry)-ptc|\bptc\b/i;
export function isPtcPresetId(presetId) {
	return PTC_PRESET_RE.test(String(presetId ?? '').trim());
}
const CREATOR_PRESET_RE = /fish-core-persona-creator/i;
const CODING_SECTION_PREFIXES = [
	'harness:source', 'app:', 'mcp:', 'computer-use:', 'cua:', 'working-directory:', 'session-environment:',
	'web-surface:', 'plugin-clis:', 'behavior:progress-updates',
	'tool:bash', 'tool:pwsh', 'tool:read', 'tool:write', 'tool:edit', 'tool:apply_patch', 'tool:str_replace_editor',
	'tool:document_', 'tool:schedule_', 'tool:terminal', 'tool:exec_host', 'tool:session_query', 'tool:session_control',
	'tool:workspace_dependencies', 'tool:lsp', 'tool:report', 'tool:subagent', 'tool:subagent_control',
	'tool:agent_team', 'tool:cua', 'tool:web_search'
];
const STRIPPABLE_CONTEXT_PREFIXES = [
	'session-environment:',
	'working-directory:',
	'sandbox-policy:',
	'approval-policy:',
	'subagent-delegation:',
	'harness:source',
	'web-surface:',
	'plugin-clis:'
];
const STRIPPABLE_EXACT_SECTIONS = new Set([
	'harness:identity',
	'latest-reminder',
	'behavior:progress-updates',
	'session-environment:other-directories',
	'web-surface:entry',
	'plan:policy',
	'team:policy',
	'tools:ptc-only',
	'tools:sdk',
	'ui:deliverable-file-references',
	'context:file-reference',
	'mcp-resource-servers',
	'deployment:persona-prefix',
	'deployment:persona-suffix',
	'computer-use:dsh-cua',
	'working-directory:current'
]);
const STRIPPABLE_STEP_SOURCES = new Set([
	'agent-instructions',
	'time-context',
	'skill-catalog',
	'cua-held-inputs',
	'ptc-mode',
	'latest-reminder',
	'working-directory',
	'working-directory-context'
]);

export function sha256Hex(text) {
	return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function stableJson(val) {
	if (val === null || typeof val !== 'object') return JSON.stringify(val);
	if (Array.isArray(val)) return `[${val.map(stableJson).join(',')}]`;
	const keys = Object.keys(val).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(',')}}`;
}

/** 规范化目录路径用于跨平台安全比对（Windows 不区分大小写，消除尾斜杠与符号链接差异）。 */
export function normalizeFsPathForCompare(rawPath) {
	const input = String(rawPath ?? '').trim();
	if (!input) return '';
	let normalized = '';
	try {
		normalized = realpathSync(input);
	} catch {
		normalized = resolve(input);
	}
	normalized = normalized.replace(/[\\/]+$/g, '');
	return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function isSameDirectory(a, b) {
	const na = normalizeFsPathForCompare(a);
	const nb = normalizeFsPathForCompare(b);
	return Boolean(na && nb && na === nb);
}

/** 读取工作区主目录（优先 DSH 0.4 Workspace v3 environments.mainDirectory，回退旧版 ws.path）。 */
export function resolveWorkspaceMainDir(wsReg, ws) {
	if (!ws) return '';
	if (ws.defaultEnvironmentId && typeof wsReg?.environments?.mainDirectory === 'function') {
		try {
			const dir = wsReg.environments.mainDirectory(ws.defaultEnvironmentId);
			if (dir) return String(dir);
		} catch { /* ignore unknown environment */ }
	}
	return String(ws.path ?? '').trim();
}

/** 判断会话是否归属于专用伴侣工作区（优先 DSH 0.4 resolveBySession / workspaceId，回退目录比对）。 */
export function isSessionInDedicatedWorkspace({
	wsReg = null,
	sessionId = '',
	sessionCwd = '',
	dedicatedWorkspaceId = '',
	dedicatedDir = ''
} = {}) {
	const sid = String(sessionId ?? '').trim();
	const targetId = String(dedicatedWorkspaceId ?? '').trim();
	const targetDir = String(dedicatedDir ?? '').trim();
	if (sid && typeof wsReg?.resolveBySession === 'function') {
		try {
			const ownerWs = wsReg.resolveBySession(sid);
			if (ownerWs) {
				if (targetId && String(ownerWs.id ?? '') === targetId) return true;
				const ownerDir = resolveWorkspaceMainDir(wsReg, ownerWs);
				if (targetDir && ownerDir && isSameDirectory(ownerDir, targetDir)) return true;
				return false;
			}
		} catch { /* ignore */ }
	}
	return Boolean(targetDir && sessionCwd && isSameDirectory(sessionCwd, targetDir));
}

/** 生成纯聊天对象名标题（群聊取群名，私聊取对方名，桌面取伴侣名，严格截断至 ≤48 字符，无冗余前后缀）。 */
export function formatCompanionSessionTitle({
	isGroup = false,
	groupId = '',
	groupName = '',
	person = null,
	isMaster = false,
	masterName = '主人',
	personaName = '小鱼',
	channelId = ''
} = {}) {
	const clip = (s, max = 48) => {
		const chars = Array.from(String(s ?? '').replace(/\s+/g, ' ').trim());
		return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
	};
	const cid = String(channelId ?? '').trim();
	const gid = String(groupId || (cid.startsWith('group:') ? cid.slice('group:'.length) : '')).trim();
	if (isGroup || gid) {
		const cleanGname = String(groupName ?? '').replace(/\s+/g, ' ').trim();
		if (cleanGname && cleanGname !== gid) return clip(cleanGname);
		return clip(gid || '未知群');
	}
	if (cid.startsWith('private:')) {
		const uin = cid.slice('private:'.length).trim();
		const pName = String(person?.display_name ?? '').replace(/\s+/g, ' ').trim();
		if (isMaster) {
			return clip(pName || String(masterName || '主人').trim() || '主人');
		}
		if (pName && pName !== uin && pName !== `qq_${uin}`) return clip(pName);
		return clip(uin || '好友');
	}
	return clip(String(personaName || '小鱼').trim() || '小鱼');
}

/** 仅当标题为空、未解析数字 ID 占位符或旧版自动前缀时允许升级一次；真实对象名与用户改名一律不改。 */
export function isAutoManagedCompanionTitle(title, { groupId = '', uin = '' } = {}) {
	const t = String(title ?? '').trim();
	if (!t) return true;
	const gid = String(groupId ?? '').trim();
	const uid = String(uin ?? '').trim();
	if (gid && t === gid) return true;
	if (uid && (t === uid || t === `qq_${uid}`)) return true;
	return (
		t.startsWith('QQ群 · ') ||
		t.startsWith('QQ私聊 · ') ||
		t.startsWith('QQ·') ||
		t.startsWith('私聊 · ')
	);
}

/** 扫描并避开 PTC、人格共创及 complete:true 的 chat 预设（主人优先 fish-core-master-companion；群聊/非主人优先 fish-core-companion）。 */
export function selectSafePresetId(presets = [], { preferMaster = false, preferHostTools = false } = {}) {
	if (!Array.isArray(presets) || presets.length === 0) return undefined;
	const safeList = presets
		.map((p) => String(p?.id ?? p?.name ?? p ?? ''))
		.filter((id) => Boolean(id) && !PTC_PRESET_RE.test(id) && !CREATOR_PRESET_RE.test(id));
	if (safeList.length === 0) return undefined;
	const wantMaster = Boolean(preferMaster || preferHostTools);
	const preferred = wantMaster
		? [MASTER_COMPANION_PRESET_ID, COMPANION_PRESET_ID, 'standard']
		: [COMPANION_PRESET_ID, 'standard'];
	for (const target of preferred) {
		const hit = safeList.find((id) => id === target);
		if (hit) return hit;
	}
	const nonChat = safeList.find((id) => id !== 'chat' && (wantMaster || id !== MASTER_COMPANION_PRESET_ID));
	return nonChat ?? safeList.find((id) => id !== 'chat') ?? safeList[0];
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

	retireLegacyPresetSessions() {
		const res = this.db.prepare(`
			DELETE FROM her_sessions
			WHERE (channel_id LIKE 'private:%' OR channel_id LIKE 'group:%')
				AND preset_id NOT IN (?, ?)
		`).run(COMPANION_PRESET_ID, MASTER_COMPANION_PRESET_ID);
		return Number(res?.changes ?? 0);
	}

	purgeInvalidDesktopSessions() {
		const res = this.db.prepare(`
			DELETE FROM her_sessions
			WHERE channel_id LIKE 'dsh:%'
				AND (
					session_id LIKE 'mnemon-%'
					OR session_id LIKE 'subagent-%'
					OR session_id LIKE 'workflow-%'
					OR session_id LIKE 'compaction-%'
					OR session_id LIKE 'internal-%'
					OR session_id LIKE 'fish-core-group_%'
					OR session_id LIKE 'fish-core-private_%'
					OR LOWER(preset_id) LIKE '%ptc%'
				)
		`).run();
		return Number(res?.changes ?? 0);
	}

	retireAllSessions() {
		const res = this.db.prepare('DELETE FROM her_sessions').run();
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
	blockCodingTools = false,
	blockThirdPartyPlugins = false,
	masterAllowedHostToolNames = MASTER_BASIC_HOST_TOOL_NAMES,
	shadowDeploymentPersona = false,
	onCompactionNeeded = null,
	onAdmittedStep = null,
	requestHook = null,
	maxConsecutiveSameToolCall = 3,
	log = () => {}
}) {
	const frozenCache = new Map(); // turnKey -> string
	const toolStrikeCounter = new Map(); // turnKey -> Map<signature, count>
	let currentTurnKey = 'turn-0';
	const disposers = [];
	const pushDispose = (d) => { if (typeof d === 'function') disposers.push(d); };

	// 0) DSH 0.3 防双 complete:true 与底层编码助手身份泄露：遮蔽 harness:identity / deployment:persona-prefix / deployment:persona-suffix
	if (shadowDeploymentPersona && agentCtx?.systemPrompt && typeof agentCtx.systemPrompt.section === 'function') {
		const orderOf = (slotName, fallback) => {
			if (typeof agentCtx.systemPrompt.getSectionOrder !== 'function') return fallback;
			const v = agentCtx.systemPrompt.getSectionOrder(slotName);
			return Number.isFinite(v) ? v : fallback;
		};
		const shadowTargets = [
			['harness:identity', 'HARNESS_IDENTITY', -1000],
			['deployment:persona-prefix', 'DEPLOYMENT_PERSONA_PREFIX', 0],
			['deployment:persona-suffix', 'DEPLOYMENT_PERSONA_SUFFIX', 10200]
		];
		for (const [secName, slotName, fallbackOrder] of shadowTargets) {
			try {
				pushDispose(agentCtx.systemPrompt.section({
					name: secName,
					order: orderOf(slotName, fallbackOrder),
					complete: false,
					interpolate: false,
					text: ''
				}));
			} catch (err) {
				log('warn', `[fish-core] 遮蔽 ${secName} 跳过: ${err?.message ?? err}`);
			}
		}
	}

	// 1) 100% 字节静态单一权威人格段（complete: true 替代宿主 20+ 编程段）
	const provider = typeof staticPersonaText === 'function' ? staticPersonaText : null;
	let staticText = String((provider ? provider() : staticPersonaText) ?? '').trim();
	try {
		pushDispose(agentCtx.systemPrompt.section({
			name: STATIC_SECTION_NAME,
			order: 0,
			complete: true,
			interpolate: false,
			text: provider ? () => staticText : staticText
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
	const masterAllowSet = new Set([
		...allowSet,
		...(Array.isArray(masterAllowedHostToolNames) ? masterAllowedHostToolNames : [])
	]);
	const sortedMasterAllow = [...masterAllowSet].sort();
	const masterWriteSet = new Set(masterOnlyWriteTools);
	const isHostToolsOpen = () => (typeof allowHostTools === 'function' ? Boolean(allowHostTools()) : Boolean(allowHostTools)) && Boolean(isMasterTurn());
	const applyToolRestrict = (desiredNames) => {
		if (!agentCtx.tools || typeof agentCtx.tools.restrict !== 'function') return;
		let targetAllow = desiredNames;
		if (typeof agentCtx.tools.getAll === 'function') {
			try {
				const inherited = agentCtx.tools.getAll() ?? [];
				const knownNames = new Set(inherited.map((t) => String(t?.name ?? '')).filter(Boolean));
				if (knownNames.size > 0) {
					const filtered = desiredNames.filter((n) => knownNames.has(n));
					if (filtered.length > 0 || blockThirdPartyPlugins) targetAllow = filtered;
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
				if (narrowed.length > 0 || blockThirdPartyPlugins) {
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
	};
	if (!isHostToolsOpen() && sortedAllow.length > 0) {
		applyToolRestrict(sortedAllow);
	} else if (isHostToolsOpen() && blockThirdPartyPlugins && sortedMasterAllow.length > 0) {
		applyToolRestrict(sortedMasterAllow);
	}

	if (agentCtx.tools && typeof agentCtx.tools.guard === 'function') {
		try {
			pushDispose(agentCtx.tools.guard((exec) => {
				const toolName = String(exec?.name ?? exec?.toolName ?? '');
				if (blockCodingTools && toolName && !allowSet.has(toolName) && CODING_TOOL_NAME_RE.test(toolName)) {
					return `当前陪伴会话禁止编程/终端工具 (${toolName})`;
				}
				if (blockThirdPartyPlugins && isHostToolsOpen() && toolName && !masterAllowSet.has(toolName)) {
					return `当前陪伴模式已屏蔽第三方插件工具 (${toolName})`;
				}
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
				if (name === STATIC_SECTION_NAME || name === DYNAMIC_CONTEXT_NAME || name === `${DYNAMIC_CONTEXT_NAME}:fallback`) return true;
				if (STRIPPABLE_EXACT_SECTIONS.has(name)) return false;
				if (HOST_CODING_PROMPT_RE.test(String(sec?.text ?? ''))) return false;
				if (blockCodingTools && CODING_ONLY_SECTION_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix))) return false;
				if (blockThirdPartyPlugins) {
					if (name.startsWith('tool:')) {
						const toolName = name.slice(5);
						if (blockCodingTools && !allowSet.has(toolName) && CODING_TOOL_NAME_RE.test(toolName)) return false;
						return isHostToolsOpen() ? masterAllowSet.has(toolName) : allowSet.has(toolName);
					}
					return false;
				}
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
			const filteredContexts = Array.isArray(result.contexts)
				? result.contexts.filter((entry) => {
					const name = String(entry?.name ?? '');
					if (name.startsWith('fish-core:')) return true;
					if (STRIPPABLE_CONTEXT_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix))) return false;
					if (blockThirdPartyPlugins) return false;
					return true;
				})
				: undefined;
			return {
				...result,
				sections: filteredSections,
				...(filteredContexts !== undefined ? { contexts: filteredContexts } : {})
			};
		}, { prepend: true }));

		// agent/pre-step 剥离冗余指令与触发中文双轨预压缩
		pushDispose(agentCtx.on('agent/pre-step', async (stepCtx, next) => {
			const res = typeof next === 'function' ? await next() : stepCtx;
			if (!res || res.kind === 'reject' || !Array.isArray(res.messages)) return res;

			const filteredMessages = res.messages.filter((msg) => {
				const kind = String(msg?.source?.kind ?? '');
				if (STRIPPABLE_STEP_SOURCES.has(kind)) return false;
				if (blockThirdPartyPlugins) {
					if (kind && !CORE_STEP_SOURCE_KINDS.has(kind) && THIRD_PARTY_STEP_SOURCE_RE.test(kind)) {
						return false;
					}
					const pluginTag = String(msg?.source?.pluginId ?? msg?.source?.name ?? msg?.source?.id ?? '');
					if (pluginTag && THIRD_PARTY_PLUGIN_ID_RE.test(pluginTag)) {
						return false;
					}
				}
				return true;
			});

			if (typeof onCompactionNeeded === 'function') {
				try {
					await onCompactionNeeded({ stepCtx, messages: filteredMessages, planRelationshipCompaction });
				} catch (err) {
					log('warn', `[fish-core] 关系预压缩失败（跳过本轮）: ${err?.message ?? err}`);
				}
			}

			if (onAdmittedStep && res.kind === 'enter' && !stepCtx?.signal?.aborted) {
				await onAdmittedStep(stepCtx, filteredMessages);
			}
			if (filteredMessages.length === res.messages.length) return res;
			return { ...res, messages: filteredMessages };
		}, { prepend: true }));

		// tools/pre-execute 双重拦截 + 3-strike 同参熔断
		pushDispose(agentCtx.on('tools/pre-execute', async (call, next) => {
			const toolName = String(call?.name ?? call?.toolName ?? '');
			if (blockCodingTools && toolName && !allowSet.has(toolName) && CODING_TOOL_NAME_RE.test(toolName)) {
				return { kind: 'deny', reason: `当前陪伴会话禁止编程/终端工具 (${toolName})` };
			}
			if (blockThirdPartyPlugins && isHostToolsOpen() && toolName && !masterAllowSet.has(toolName)) {
				return { kind: 'deny', reason: `当前陪伴模式已屏蔽第三方插件工具 (${toolName})` };
			}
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
		get staticHash() { return sha256Hex(staticText); },
		get staticBytes() { return Buffer.byteLength(staticText, 'utf8'); },
		setTurnFreezeKey(turnKey) {
			const nextKey = String(turnKey || `turn-${Date.now()}`);
			// Refresh only at a turn boundary, including agents mounted before adoption.
			if (provider && currentTurnKey !== nextKey) staticText = String(provider() ?? '').trim();
			currentTurnKey = nextKey;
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
