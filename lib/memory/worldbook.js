/**
 * worldbook.js —— SillyTavern 兼容世界书引擎（借鉴 dsh-fish-soul/lib/worldinfo.js）。
 *
 * 特点：
 * - 正则关键词 `/pattern/flags` 在独立 vm.Script 中限时 30ms 执行，防止灾难性回溯 (ReDoS) 卡死进程；
 * - 支持 primary keys、secondary keys（selectiveLogic: ANY / NOT_ALL / NONE / ALL）、constant 常驻；
 * - 强制作用域过滤（global + 当前 private:<id> 或 group:<id>），群聊绝不读私人世界书；
 * - 按 priority 排序并在 budgetChars + maxEntries 内注入。
 */
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';

const REGEX_TIMEOUT_MS = 30;
const REGEX_MAX_INPUT = 20_000;
const reCtx = vm.createContext({ re: null, text: '', out: false });
const reScript = new vm.Script('out = re.test(text)');
const disabledBadRegex = new Set();

export function parseRegexKey(rawKey) {
	const m = /^\/(.+)\/([a-z]*)$/s.exec(String(rawKey ?? '').trim());
	if (!m) return null;
	try {
		return new RegExp(m[1], m[2].replace(/[gy]/g, ''));
	} catch {
		return null;
	}
}

export function safeRegexTest(re, text) {
	const sig = `/${re.source}/${re.flags}`;
	if (disabledBadRegex.has(sig)) return false;
	reCtx.re = re;
	reCtx.text = String(text ?? '').slice(-REGEX_MAX_INPUT);
	reCtx.out = false;
	try {
		reScript.runInContext(reCtx, { timeout: REGEX_TIMEOUT_MS });
		return reCtx.out === true;
	} catch {
		disabledBadRegex.add(sig);
		return false;
	} finally {
		reCtx.re = null;
		reCtx.text = '';
	}
}

function matchKey(key, corpus) {
	const k = String(key ?? '').trim();
	if (!k) return false;
	const re = parseRegexKey(k);
	if (re) return safeRegexTest(re, corpus);
	return corpus.toLowerCase().includes(k.toLowerCase());
}

export class WorldbookStore {
	constructor(db, { now = () => Date.now() } = {}) {
		this.db = db;
		this.now = now;
	}

	addEntry({
		scope = 'global',
		name,
		keys = [],
		secondaryKeys = [],
		selectiveLogic = 'ANY', // 'ANY' | 'ALL' | 'NONE' | 'NOT_ALL'
		constant = false,
		priority = 100,
		enabled = true,
		content
	}) {
		const id = randomUUID();
		const ts = this.now();
		const kArr = (Array.isArray(keys) ? keys : String(keys ?? '').split(/[,，]/)).map((x) => String(x).trim()).filter(Boolean);
		const sArr = (Array.isArray(secondaryKeys) ? secondaryKeys : String(secondaryKeys ?? '').split(/[,，]/)).map((x) => String(x).trim()).filter(Boolean);
		this.db.prepare(`
			INSERT INTO worldbook_entries (
				id, scope, name, keys_json, secondary_keys_json, selective_logic, constant, priority, enabled, content, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			id,
			String(scope || 'global'),
			String(name || '未命名条目').slice(0, 80),
			JSON.stringify(kArr),
			JSON.stringify(sArr),
			['ANY', 'ALL', 'NONE', 'NOT_ALL'].includes(selectiveLogic) ? selectiveLogic : 'ANY',
			constant ? 1 : 0,
			Number(priority) || 100,
			enabled ? 1 : 0,
			String(content ?? '').slice(0, 4000),
			ts,
			ts
		);
		return { id };
	}

	listEntries({ scope = '' } = {}) {
		const rows = scope
			? this.db.prepare('SELECT * FROM worldbook_entries WHERE scope IN (?, \'global\') ORDER BY priority DESC, updated_at DESC').all(String(scope))
			: this.db.prepare('SELECT * FROM worldbook_entries ORDER BY priority DESC, updated_at DESC').all();
		return rows.map((r) => ({
			...r,
			keys: JSON.parse(r.keys_json || '[]'),
			secondaryKeys: JSON.parse(r.secondary_keys_json || '[]')
		}));
	}

	removeEntry(id) {
		return this.db.prepare('DELETE FROM worldbook_entries WHERE id = ?').run(String(id)).changes > 0;
	}

	/** 作用域安全触发匹配（群聊仅读 global + group:<id>，绝不碰 private 作用域）。 */
	match({ scope = 'global', messages = [], budgetChars = 900, maxEntries = 5 } = {}) {
		const corpus = (Array.isArray(messages) ? messages : [messages]).map((m) => String(m ?? '')).join('\n');
		const allowedScopes = scope && scope !== 'global' ? ['global', String(scope)] : ['global'];
		const ph = allowedScopes.map(() => '?').join(',');
		const rows = this.db.prepare(`
			SELECT * FROM worldbook_entries
			WHERE enabled = 1 AND scope IN (${ph})
			ORDER BY constant DESC, priority DESC, updated_at DESC
		`).all(...allowedScopes);

		const matched = [];
		let usedChars = 0;

		for (const row of rows) {
			if (matched.length >= maxEntries) break;
			const keys = JSON.parse(row.keys_json || '[]');
			const sec = JSON.parse(row.secondary_keys_json || '[]');

			let hit = row.constant === 1;
			if (!hit && keys.length > 0) {
				hit = keys.some((k) => matchKey(k, corpus));
			}
			if (hit && sec.length > 0) {
				const hits = sec.map((s) => matchKey(s, corpus));
				if (row.selective_logic === 'ALL') hit = hits.every(Boolean);
				else if (row.selective_logic === 'NONE') hit = hits.every((x) => !x);
				else if (row.selective_logic === 'NOT_ALL') hit = !hits.every(Boolean);
				else hit = hits.some(Boolean);
			}
			if (!hit) continue;

			const text = String(row.content ?? '').trim();
			if (!text) continue;
			if (usedChars + text.length > budgetChars && matched.length > 0) continue;
			usedChars += text.length;
			matched.push({ id: row.id, name: row.name, scope: row.scope, constant: row.constant === 1, content: text });
		}
		return matched;
	}
}
