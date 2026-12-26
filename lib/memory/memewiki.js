/**
 * memewiki.js —— 集成 dsh-memewiki (MIT, github:thawline/dsh-memewiki) 可选本地梗百科词库。
 *
 * 特性：
 * - node:sqlite 毫秒级本地查询（4 级优先级：精确标题 → 别名精确 → 前缀最短 → 查询含标题最长 → 标题含查询最短）；
 * - 对问梗/教梗自动提取候选词，命中后只注入到每轮动态块末尾（绝不污染静态前缀 KV 缓存）；
 * - 支持玩梗尺度（串子程度 0-100）文案与管理界面检索/增删改。
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { resolveDataDir } from '../host/config.js';
import { getKv, setKv } from './db.js';
import { reportedTermQuestion, withoutReportedSpeech } from '../retrieval/segment.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEV_MEME_DB = join(THIS_DIR, '..', '..', 'data', 'memes.db');

export function resolveMemeDbPath(customPath = '', env = process.env) {
	const custom = String(customPath ?? '').trim();
	if (custom && existsSync(custom)) return custom;
	const installed = join(resolveDataDir(env), 'data', 'memes.db');
	if (existsSync(installed)) return installed;
	if (existsSync(DEV_MEME_DB)) return DEV_MEME_DB;
	const dshHome = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
	const fallback = join(dshHome, 'profiles', 'desktop', 'node_modules', 'dsh-memewiki', 'data', 'memes.db');
	return existsSync(fallback) ? fallback : installed;
}

const ASK_MEME_RE = /(?:是)?(?:什么梗|啥梗|什么来头|什么来历|什么出处|什么意思|啥意思|怎么用|怎么接|怎么玩|如何用)(?:啊|呀|呢|的|啊这是)?[？?。！!~～]*$/;
const BARE_WORD_RE = /^[\u4e00-\u9fa5A-Za-z0-9·]{2,10}$/;
const TEACH_MEME_RE = /(?:这|那)(?:个)?(?:梗)?(?:其实|本来|就)?是\s*[「“"'『]?([^，,。！!？?：:；;\s「」“”"'『』]{1,16})[」”"'』]?\s*的(?:梗|段子|说法|出处|来源)/;
const QUESTION_HEAD_RE = /^(?:谁|啥|什么|哪|哪个|哪位|咋|怎么|为什么|多少|几)/;
const SENTENCE_PART_RE = /怎么样|怎么|多少|为什么|能不能|是不是|什么|了吗|了没|一下|你说|要不要|有没有/;

const MEANINGLESS_WORDS = new Set([
	'这', '那', '它', '他', '她', '这个', '那个', '你', '这句话', '那句话', '上面', '刚才', '下文', '前面'
]);

const STOP_WORDS = new Set([
	'在吗', '在不在', '哈哈', '哈哈哈', '笑死', '好的', '好吧', '晚安', '早安',
	'睡觉', '吃饭', '干嘛', '没事', '收到', '谢谢', '好耶', '草', '典', '乐'
]);

const CASUAL_PHRASES = new Set([
	'我是谁', '错了', '情绪', '接下一句', '你也学一个', '今天看什么', '到底多少了',
	'搜出来了吗', '来点贴吧评价', '都是同龄人', '你同事', '道德这么高',
	'这是谁的手臂', '比我能串', '宝宝你醒了', '中国人能不能飞', '你现在什么人格'
]);

const WAKE_WORDS = ['小鲸鱼', '大鲸鱼', '大肥鲸', '小肥鲸', '大肥鱼', '奶鱼', '鲸鱼', '小鱼', 'deepseek', 'ds'];

function cleanMemeInput(text) {
	let t = String(text ?? '').trim();
	t = t.replace(/^(?:@\S+\s*)+/, '');
	for (const w of WAKE_WORDS) {
		if (t.toLowerCase().startsWith(w)) {
			t = t.slice(w.length).trim().replace(/^[，,。.！!？?:：]+|[，,。.！!？?:：]+$/g, '');
			break;
		}
	}
	return t.trim();
}

function clipOneLine(s, maxLen) {
	const t = String(s ?? '').replace(/\s+/g, ' ').trim();
	return t.length > maxLen ? `${t.slice(0, maxLen)}…` : t;
}

export function extractMemeQuery(text) {
	const reported = reportedTermQuestion(text);
	if (reported) return reported;
	const t = cleanMemeInput(withoutReportedSpeech(text));
	if (!t) return null;
	const m = ASK_MEME_RE.exec(t);
	if (m) {
		let head = t.slice(0, m.index).replace(/^[ ，,。.！!？?]+|[ ，,。.！!？?]+$/g, '');
		head = head.replace(/^是+|是+$/g, '').trim();
		head = head.replace(/(这个梗|那个梗|这梗|那梗|这个|那个)$/, '').trim();
		head = head.replace(/(到底|究竟)$/, '').trim();
		if (!head || MEANINGLESS_WORDS.has(head)) return null;
		if (head.length <= 2 && '这那它他她'.includes(head[0])) return null;
		if (head.length > 1 && head.length <= 12) return head;
		return null;
	}
	if (BARE_WORD_RE.test(t) && !STOP_WORDS.has(t) && !CASUAL_PHRASES.has(t)) {
		if (SENTENCE_PART_RE.test(t)) return null;
		return t;
	}
	return null;
}

export function extractTeachMeme(text) {
	return extractTeachMemeDetails(text)?.raw || '';
}

export const USER_TAUGHT_MEMES_KV = 'memewiki.user_taught';

export function extractTeachMemeDetails(text) {
	const t = cleanMemeInput(withoutReportedSpeech(text)).replace(/^[，,。；;\s]+/u, '');
	if (!t) return null;
	const m = TEACH_MEME_RE.exec(t);
	if (!m || QUESTION_HEAD_RE.test(m[1])) return null;
	const before = t.slice(0, m.index).split(/[，,。；;\n]/u).at(-1);
	const after = t.slice(m.index + m[0].length).replace(/^[，,\s]+/u, '');
	if (/(?:不觉得|不认为|并非|难道|是不是|听说|不确定|好像|可能|如果|要是)/u.test(before) ||
		/^(?:[吗么吧呢？?]|对[吗么吧]|是[吗么吧]|对不对)/u.test(after)) return null;
	const title = String(m[1] || '').trim().slice(0, 24);
	if (!title) return null;
	return { title, summary: t.slice(0, 180), raw: t };
}

/** 将用户教过的新梗写入主库 KV 覆盖层（不依赖或修改可选的公共词库）。 */
export function recordUserTaughtMeme(mainDb, { title = '', summary = '', usage = '', ownerId = 'user:master', now = Date.now() } = {}) {
	if (!mainDb) return null;
	const cleanTitle = String(title ?? '').trim().slice(0, 32);
	if (!cleanTitle) return null;
	const list = getKv(mainDb, USER_TAUGHT_MEMES_KV, []);
	const arr = Array.isArray(list) ? list : [];
	const entry = {
		title: cleanTitle,
		summary: String(summary || usage || cleanTitle).trim().slice(0, 200),
		usage: String(usage || summary || '').trim().slice(0, 200),
		ownerId: String(ownerId || 'user:master'),
		updatedAt: now
	};
	const next = [entry, ...arr.filter(x => x?.ownerId !== entry.ownerId || String(x?.title || '').toLowerCase() !== cleanTitle.toLowerCase())].slice(0, 200);
	setKv(mainDb, USER_TAUGHT_MEMES_KV, next, now);
	return entry;
}

export function lookupUserTaughtOverlay(mainDb, query) {
	return findTaughtMeme(mainDb, query);
}

function findTaughtMeme(mainDb, query, ownerId) {
	if (!mainDb) return null;
	const q = String(query ?? '').trim().toLowerCase();
	if (!q) return null;
	const arr = getKv(mainDb, USER_TAUGHT_MEMES_KV, []);
	if (!Array.isArray(arr) || arr.length === 0) return null;
	return arr.find((x) => {
		const t = String(x?.title || '').toLowerCase();
		// 自动对话只能取本人明确教过的整词；保留独立词库工具的原有检索方式。
		if (ownerId !== undefined) return !!ownerId && x?.ownerId === ownerId && t === q;
		return t === q || (t.length >= 2 && (q.includes(t) || t.includes(q)));
	}) || null;
}

function taughtMemeRow(entry) {
	if (!entry) return null;
	return {
		title: entry.title,
		usage: entry.usage || entry.summary,
		summary: entry.summary,
		origin: '用户教过的新梗',
		tags: 'user_taught',
		fromOverlay: true
	};
}

export function formatTrollGuidance({ trollSwitch = true, trollLevel = 80 } = {}) {
	if (!trollSwitch) return '';
	const val = Math.max(0, Math.min(100, Math.round(Number(trollLevel) || 0)));
	let tier = '';
	let desc = '';
	if (val <= 20) {
		tier = '很低';
		desc = '把对面当真人尊重。可以接正面梗、自嘲、夸人；黑称一律不接、不复读，遇到侮辱性外号直接点一句它为什么不好，不跟着起哄。';
	} else if (val <= 45) {
		tier = '偏低';
		desc = '可以损操作、损发挥，不损长相、不损病。别人先用黑称且明显是玩的时候跟着接半句；不带头用，不上纲上线。';
	} else if (val <= 70) {
		tier = '中等';
		desc = '按社区语境来：别人玩得开的梗就跟着玩，损操作、损战绩、损名言都行；冲家人的词不带头用。';
	} else {
		tier = '很高';
		desc = '放开串：别人先甩出来的黑称也可以自然接住玩梗，损操作、损战绩、损槽点怎么损怎么来，别端着；只对真事调侃，不自己编造恶俗人身攻击。';
	}
	return `[玩梗尺度·串子程度 ${val}/100（${tier}）] ${desc}`;
}

export const MEME_USAGE_RULE =
	'[梗百科·内置用法] 查到词条就先自然接梗、别科普念词条；只有对方明确问「这是什么梗」才用一两句讲清出处，说话用短句，没收录的就说不知道，绝不硬编。';

export function formatMemeEntryText(row) {
	if (!row) return '';
	const title = String(row.title ?? '');
	const usage = clipOneLine(row.usage, 420);
	const desc = clipOneLine(row.summary || row.origin || '', 320);
	const tags = clipOneLine(row.tags, 100);
	const lines = [`[梗百科]「${title}」`];
	if (tags) lines.push(`标签：${tags}`);
	if (usage) lines.push(`怎么接：${usage}`);
	if (desc) lines.push(`含义与出处：${desc}`);
	return lines.join('\n');
}

export function formatTeachHint(rawSentence) {
	const quote = clipOneLine(rawSentence, 60);
	return `[梗百科·对方在教你新梗] 对方刚说「${quote}」是在补充这个梗的来历或用法，先顺着他的说法接一句，别硬辩解或当科普客服。`;
}

export class MemeWikiStore {
	constructor({ dbPath = '', log = () => {}, spawnImpl = spawn } = {}) {
		this.customDbPath = dbPath;
		this.log = log;
		this.spawnImpl = spawnImpl;
		this._roDb = null;
		this._rwDb = null;
		this._openError = null;
		this._syncProc = null;
		this._syncWatchdog = null;
		this._syncState = {
			status: 'idle',
			mode: 'new_only',
			startedAt: '',
			finishedAt: '',
			output: [],
			added: 0,
			updated: 0,
			total: 0,
			error: ''
		};
	}

	reopen() {
		try { this._roDb?.close(); } catch { /* ignore */ }
		try { this._rwDb?.close(); } catch { /* ignore */ }
		this._roDb = null;
		this._rwDb = null;
		this._openError = null;
	}

	findNodeExecutable() {
		if (!process.versions?.electron) return process.execPath;
		try {
			const dshHome = String(process.env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
			const runtimeRoot = join(dshHome, 'dsh-runtimes');
			if (existsSync(runtimeRoot)) {
				for (const d of readdirSync(runtimeRoot)) {
					const exe = join(runtimeRoot, d, 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node');
					if (existsSync(exe)) return exe;
				}
			}
		} catch { /* fallback */ }
		return null;
	}

	syncState() {
		return {
			...this._syncState,
			output: [...this._syncState.output],
			running: this._syncState.status === 'running'
		};
	}

	_pushSyncLine(line) {
		const t = String(line ?? '').trimEnd();
		if (!t) return;
		this._syncState.output.push(t);
		if (this._syncState.output.length > 80) {
			this._syncState.output.splice(0, this._syncState.output.length - 80);
		}
		const m = /完成：(\d+)\s*→\s*(\d+)\s*条（新增\s*(\d+)，更新\s*(\d+)/.exec(t);
		if (m) {
			this._syncState.total = Number(m[2]);
			this._syncState.added = Number(m[3]);
			this._syncState.updated = Number(m[4]);
		}
	}

	_finishSync(code, errMsg = '') {
		if (this._syncState.status !== 'running') return;
		if (this._syncWatchdog) {
			clearTimeout(this._syncWatchdog);
			this._syncWatchdog = null;
		}
		this._syncProc = null;
		this._syncState.finishedAt = new Date().toLocaleString('zh-CN', { hour12: false });
		if (code === 0) {
			this.reopen();
			this._syncState.status = 'done';
			this.log('info', `[fish-core][memewiki] 同步完成：新增 ${this._syncState.added}，更新 ${this._syncState.updated}`);
		} else {
			this._syncState.status = 'error';
			this._syncState.error = errMsg || `同步进程退出码 ${code}`;
			this.log('warn', `[fish-core][memewiki] 同步失败：${this._syncState.error}`);
		}
	}

	startSync({ mode = 'new_only', dryRun = false } = {}) {
		if (this._syncProc || this._syncState.status === 'running') {
			return { ok: false, error: '词库正在同步中，请稍候完成' };
		}
		if (!this.openReadOnly()) return { ok: false, error: '未安装可用词库，请先运行 npm run setup:memewiki' };
		const scriptPath = join(THIS_DIR, '..', '..', 'scripts', 'sync-cnmeme.mjs');
		if (!existsSync(scriptPath)) {
			return { ok: false, error: `找不到同步脚本: ${scriptPath}` };
		}
		const targetDb = this.dbPath();
		const args = [scriptPath, '--db', targetDb];
		if (mode !== 'incremental') args.push('--no-existing');
		if (dryRun) args.push('--dry-run');

		const nodeExe = this.findNodeExecutable();
		const env = { ...process.env };
		if (!nodeExe) env.ELECTRON_RUN_AS_NODE = '1';

		this._syncState = {
			status: 'running',
			mode: mode === 'incremental' ? 'incremental' : 'new_only',
			startedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
			finishedAt: '',
			output: [],
			added: 0,
			updated: 0,
			total: 0,
			error: ''
		};

		let proc;
		try {
			proc = this.spawnImpl(nodeExe || process.execPath, args, {
				cwd: join(THIS_DIR, '..', '..'),
				env,
				windowsHide: true,
				stdio: ['ignore', 'pipe', 'pipe']
			});
		} catch (err) {
			this._syncState.status = 'error';
			this._syncState.error = String(err?.message ?? err);
			return { ok: false, error: this._syncState.error };
		}

		this._syncProc = proc;
		const onChunk = (buf) => {
			for (const l of String(buf).split(/\r?\n/)) this._pushSyncLine(l);
		};
		proc.stdout?.on?.('data', onChunk);
		proc.stderr?.on?.('data', onChunk);
		proc.on?.('error', (err) => this._finishSync(-1, String(err?.message ?? err)));
		proc.on?.('close', (code) => this._finishSync(code ?? 0, code === 0 ? '' : `同步进程退出码 ${code}`));
		this._syncWatchdog = setTimeout(() => {
			if (this._syncProc) {
				try { this._syncProc.kill(); } catch { /* ignore */ }
				this._finishSync(-2, '同步超时（15 分钟）');
			}
		}, 15 * 60_000);
		this._syncWatchdog.unref?.();

		return { ok: true, state: this.syncState() };
	}

	stopSync() {
		if (this._syncWatchdog) {
			clearTimeout(this._syncWatchdog);
			this._syncWatchdog = null;
		}
		if (this._syncProc) {
			try { this._syncProc.kill(); } catch { /* ignore */ }
			this._syncProc = null;
			this._syncState.status = 'cancelled';
			this._syncState.finishedAt = new Date().toLocaleString('zh-CN', { hour12: false });
			return { ok: true, stopped: true, state: this.syncState() };
		}
		return { ok: true, stopped: false, state: this.syncState() };
	}

	dbPath() {
		return resolveMemeDbPath(this.customDbPath);
	}

	_open(readOnly) {
		const path = this.dbPath();
		if (!existsSync(path)) {
			if (this._roDb || this._rwDb) this.reopen();
			return null;
		}
		if (this._openPath !== path) {
			this.reopen();
			this._openPath = path;
		}
		const key = readOnly ? '_roDb' : '_rwDb';
		if (this[key]) return this[key];
		let db;
		try {
			db = new DatabaseSync(path, { readOnly });
			db.prepare('SELECT title, slug, tags, usage, origin, other, summary, aliases FROM memes LIMIT 0').get();
			this[key] = db;
			this._openError = null;
			return db;
		} catch (err) {
			try { db?.close(); } catch { /* no handle to retain */ }
			if (this._openError !== err.message) this.log('warn', `[fish-core][memewiki] 无法使用词库: ${err.message}`);
			this._openError = err.message;
			return null;
		}
	}

	openReadOnly() {
		return this._open(true);
	}

	openWritable() {
		return this._open(false);
	}

	lookup(query) {
		const q = String(query ?? '').trim();
		if (!q) return null;
		const conn = this.openReadOnly();
		if (!conn) return null;
		try {
			const exact = conn.prepare('SELECT * FROM memes WHERE title = ?').get(q);
			if (exact) return exact;

			const byAlias = conn.prepare(
				"SELECT * FROM memes WHERE aliases IS NOT NULL AND instr(',' || lower(aliases) || ',', ',' || lower(?) || ',') > 0 LIMIT 1"
			).get(q);
			if (byAlias) return byAlias;

			const byPrefix = conn.prepare(
				"SELECT * FROM memes WHERE lower(title) LIKE lower(?) || '%' ORDER BY length(title) ASC LIMIT 1"
			).get(q);
			if (byPrefix) return byPrefix;

			const reversed = conn.prepare(
				'SELECT * FROM memes WHERE length(title) >= 2 AND instr(?, title) > 0 ORDER BY length(title) DESC LIMIT 1'
			).get(q);
			if (reversed) return reversed;

			const shortAlnum = q.length >= 2 && /^[0-9a-z]+$/i.test(q);
			if (q.length >= 3 || shortAlnum) {
				const contained = conn.prepare(
					'SELECT * FROM memes WHERE instr(title, ?) > 0 ORDER BY length(title) ASC LIMIT 1'
				).get(q);
				if (contained) return contained;
			}
			return null;
		} catch (err) {
			this.log('warn', `[fish-core][memewiki] 查梗失败: ${err?.message ?? err}`);
			return null;
		}
	}

	lookupWithOverlay(query, mainDb = null) {
		const q = String(query ?? '').trim();
		if (!q) return null;
		return taughtMemeRow(lookupUserTaughtOverlay(mainDb, q)) || this.lookup(q);
	}

	/** 按当前语气与场景从词库轻挑一条梗（危机/高困扰/严肃求助/陌生人 严格返回 null；7 天内最近用过的跳过）。 */
	pickForTone({
		tone = '认真',
		scene = 'casual_chat',
		crisis = false,
		distress = 0,
		relationStage = 'close',
		recentTitles = []
	} = {}) {
		if (crisis || Number(distress) >= 0.45) return null;
		if (['emotional_support', 'practical_help', 'conflict_repair'].includes(String(scene))) return null;
		if (relationStage === 'stranger') return null;
		if (!['撒娇', '损', '兴奋', '敷衍'].includes(String(tone))) return null;

		const conn = this.openReadOnly();
		if (!conn) return null;
		const recentSet = new Set((Array.isArray(recentTitles) ? recentTitles : []).map((t) => String(t || '').trim()));
		const hintsByTone = {
			'损': ['吐槽', '笑死', '逆天', '离谱', '乐'],
			'兴奋': ['好耶', '狂喜', '牛', '绝'],
			'撒娇': ['贴贴', '萌', '可爱', '抱'],
			'敷衍': ['典', '确实', '啊这', '摆烂']
		};
		const kws = hintsByTone[tone] || ['笑死'];
		try {
			for (const kw of kws) {
				const rows = conn.prepare(
					'SELECT title, usage, summary, origin, tags FROM memes WHERE (tags LIKE ? OR usage LIKE ? OR summary LIKE ?) AND length(title) BETWEEN 2 AND 10 LIMIT 12'
				).all(`%${kw}%`, `%${kw}%`, `%${kw}%`);
				const pick = rows.find((r) => r?.title && !recentSet.has(String(r.title)));
				if (pick) return pick;
			}
			const fallbackRows = conn.prepare(
				"SELECT title, usage, summary, origin, tags FROM memes WHERE length(title) BETWEEN 2 AND 8 AND usage != '' LIMIT 16"
			).all();
			return fallbackRows.find((r) => r?.title && !recentSet.has(String(r.title))) || null;
		} catch {
			return null;
		}
	}

	matchForMessage(text, cfg = {}, { mainDb = null, ownerId } = {}) {
		if (cfg.enabled === false || cfg.autoInject === false) {
			return { hit: false, text: '' };
		}
		const details = extractTeachMemeDetails(text);
		if (details) {
			return {
				hit: true,
				kind: 'teach',
				query: details.raw,
				title: details.title,
				details,
				text: formatTeachHint(details.raw)
			};
		}
		const q = extractMemeQuery(text);
		if (!q) return { hit: false, text: '' };
		const row = ownerId !== undefined
			? taughtMemeRow(findTaughtMeme(mainDb, q, ownerId)) || this.lookup(q)
			: this.lookupWithOverlay(q, mainDb);
		if (!row) return { hit: false, text: '' };
		const trollLine = formatTrollGuidance({
			trollSwitch: cfg.trollSwitch !== false,
			trollLevel: cfg.trollLevel ?? 80
		});
		const blocks = [MEME_USAGE_RULE, trollLine, formatMemeEntryText(row)].filter(Boolean);
		return {
			hit: true,
			kind: 'lookup',
			query: q,
			title: String(row.title ?? ''),
			row,
			text: blocks.join('\n')
		};
	}

	list({ q = '', limit = 40, offset = 0 } = {}) {
		const conn = this.openReadOnly();
		if (!conn) return { ok: false, total: 0, items: [] };
		const cleanQ = String(q ?? '').trim();
		const lim = Math.min(120, Math.max(1, Number(limit) || 40));
		const off = Math.max(0, Number(offset) || 0);
		const where = cleanQ ? 'WHERE title LIKE ? OR tags LIKE ? OR summary LIKE ? OR aliases LIKE ?' : '';
		const params = cleanQ ? [`%${cleanQ}%`, `%${cleanQ}%`, `%${cleanQ}%`, `%${cleanQ}%`] : [];
		const total = conn.prepare(`SELECT COUNT(*) AS n FROM memes ${where}`).get(...params).n;
		const items = conn.prepare(
			`SELECT title, slug, tags, usage, origin, summary, aliases FROM memes ${where} ORDER BY title LIMIT ? OFFSET ?`
		).all(...params, lim, off);
		return { ok: true, total, items };
	}

	get(title) {
		const t = String(title ?? '').trim();
		const conn = this.openReadOnly();
		if (!conn || !t) return null;
		return conn.prepare('SELECT * FROM memes WHERE title = ?').get(t)
			?? conn.prepare('SELECT * FROM memes WHERE lower(title) = lower(?) LIMIT 1').get(t)
			?? null;
	}

	save(entry = {}) {
		const conn = this.openWritable();
		if (!conn) return { ok: false, error: '梗百科词库不可写' };
		const title = String(entry.title ?? '').trim();
		if (!title) return { ok: false, error: '词条标题不能为空' };
		if (title.length > 60) return { ok: false, error: '词条标题长度不能超过 60 字' };
		const oldTitle = String(entry.oldTitle ?? '').trim();
		const renaming = oldTitle !== '' && oldTitle !== title;
		const existing = conn.prepare('SELECT * FROM memes WHERE title = ?').get(renaming ? oldTitle : title);
		if (renaming && !existing) return { ok: false, error: '原词条不存在，无法重命名' };
		if (renaming && conn.prepare('SELECT title FROM memes WHERE title = ?').get(title)) {
			return { ok: false, error: `词条「${title}」已存在` };
		}
		const aliases = entry.aliases !== undefined ? String(entry.aliases ?? '') : String(existing?.aliases ?? '');
		const slug = entry.slug !== undefined ? String(entry.slug ?? '') : (String(existing?.slug ?? '') || title);
		const other = entry.other !== undefined ? String(entry.other ?? '') : String(existing?.other ?? '');
		const rawUsage = entry.usage !== undefined
			? entry.usage
			: (entry.summary === undefined && typeof entry.content === 'string' ? entry.content : (existing?.usage ?? ''));
		const rawOrigin = entry.origin !== undefined ? entry.origin : (existing?.origin ?? '');
		const rawSummary = entry.summary !== undefined ? entry.summary : (existing?.summary ?? '');
		const rawTags = entry.tags !== undefined ? entry.tags : (existing?.tags ?? '');
		if (renaming) {
			conn.prepare(
				'UPDATE memes SET title = ?, slug = ?, tags = ?, usage = ?, origin = ?, other = ?, summary = ?, aliases = ? WHERE title = ?'
			).run(
				title, slug, String(rawTags ?? ''), String(rawUsage ?? ''),
				String(rawOrigin ?? ''), other, String(rawSummary ?? ''), aliases, oldTitle
			);
		} else {
			conn.prepare(
				'INSERT OR REPLACE INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
			).run(
				title, slug, String(rawTags ?? ''), String(rawUsage ?? ''),
				String(rawOrigin ?? ''), other, String(rawSummary ?? ''), aliases
			);
		}
		return { ok: true, title };
	}

	remove(title) {
		const t = String(title ?? '').trim();
		if (!t) return { ok: false, error: '缺少 title' };
		const conn = this.openWritable();
		if (!conn) return { ok: false, error: '梗百科词库不可写' };
		const res = conn.prepare('DELETE FROM memes WHERE title = ?').run(t);
		return { ok: true, deleted: res.changes > 0 };
	}

	stats() {
		const p = this.dbPath();
		const conn = this.openReadOnly();
		let total = 0;
		let builtAt = '';
		if (conn) {
			try {
				total = conn.prepare('SELECT COUNT(*) AS n FROM memes').get()?.n ?? 0;
				builtAt = String(conn.prepare("SELECT value FROM meta WHERE key = 'built_at'").get()?.value ?? '');
			} catch { /* meta 可选 */ }
		}
		return { available: Boolean(conn), dbPath: p, total, builtAt };
	}

	close() {
		this.stopSync();
		this.reopen();
	}
}
