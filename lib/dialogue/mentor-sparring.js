/**
 * mentor-sparring.js —— 高拟人模型语感陪练工坊（官方 API 直连 + 本机可见 Chrome 慢速 CDP 双模）。
 *
 * 合规与安全边界：
 * - 模式 1（官方 API）：仅支持 Google Gemini 官方 REST API / Anthropic Claude 官方 API / 显式配置的兼容端点，绝不逆向/反代网页 Cookie；
 * - 模式 2（本机可见 Chrome 慢速 CDP）：仅连 127.0.0.1 / localhost 回环调试端口，复用用户自己在可见 Chrome 登录的 Gemini 标签页；
 *   严格限速慢聊（默认 15-28s 节律，单次最多 6 轮），一旦检测到登录墙 / CAPTCHA / 人机验证立即暂停并通知人工接管，绝不绕过。
 * - 净洗收割：陪练产生的自然口语经 isCleanLearningLine + scoreSlop=0 + scoreFishStyle=0 严格过滤后写入 learning.samples.mentor，
 *   同时反哺群聊（v41f）与私聊/DSH（v4p），打破三段式与机械 AI 腔。
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { getKv, setKv } from '../memory/db.js';
import { bigramDice } from '../memory/store.js';
import { detectSystemProxy, parseProxyUrl } from '../channels/media-fetch.js';
import { cleanOutboundText, scoreSlop } from '../expression/slop-gate.js';
import { isCleanLearningLine, scoreFishStyle, scoreHumanlikeness } from '../channels/fish-shield.js';
import { buildStaticPersona } from '../scene/compiler.js';

export const MENTOR_SAMPLES_KV_KEY = 'learning.samples.mentor';
export const MENTOR_SESSIONS_KV_KEY = 'mentor.sessions';
export const MENTOR_GUIDE_STATS_KV_KEY = 'mentor.guide_stats';
export const CHROME_CDP_LAUNCH_HINT = 'chrome.exe --remote-debugging-port=9222 --user-data-dir="%TEMP%\\fish-core-chrome-mentor" https://gemini.google.com/';

export const MENTOR_TOPICS = Object.freeze([
	'点外卖踩雷吐槽',
	'熬夜赶事犯困',
	'游戏排位连跪',
	'周末出门天气翻车',
	'奶茶咖啡纠结症',
	'快递慢或丢件',
	'手机电脑突然抽风',
	'宠物猫狗犯傻瞬间',
	'早起闹钟连按三次',
	'约饭临时被放鸽子',
	'深夜逛超市买零食',
	'追剧烂尾想吐槽',
	'午休一不小心睡过头',
	'无线耳机丢了一只',
	'自己下厨做饭翻车',
	'通勤挤车遇到奇葩事'
]);

export const TOPIC_OPENERS = Object.freeze({
	'点外卖踩雷吐槽': '网上或者身边听过最离谱的外卖翻车经历是啥？比如汤面分开结果只送了香菜，或者塑料袋打死结硬生生扯翻全桌这种。',
	'熬夜赶事犯困': '大家熬夜赶工或者硬撑到凌晨两点半的时候，都有哪些离谱的续命操作？我见过喝完浓美式结果原地心跳加速但脑子照样死机的。',
	'游戏排位连跪': '打排位连跪三把之后看着屏幕真的只想笑，越想赢一把睡觉结果越掉分，这种时候最离谱的破防瞬间通常是啥？',
	'周末出门天气翻车': '挑了个大晴天出门结果走半路直接下起瓢泼大雨还没带伞，这种看天气预报翻车的糗事你听过最惨的一次是啥？',
	'奶茶咖啡纠结症': '好多人点奶茶都要在三分糖和五分糖之间纠结两分钟，你见过最离谱或者最神人的奶茶小料搭配是啥？',
	'快递慢或丢件': '物流卡在中转站两天不动的时候真能让人一天刷八遍手机，还老听说快递箱飞去外省兜了一大圈的奇闻，见过最抽象的物流轨迹是啥？',
	'手机电脑突然抽风': '写东西写到关键处设备突然转圈卡死没保存，重启完脑子里刚想好那句话也跟着断片，这种崩溃瞬间一般咋自救？',
	'宠物猫狗犯傻瞬间': '经常刷到猫猫狗狗半夜突然像被隐身刺客追杀一样满屋子跑酷，一脸认真干蠢事的样子太好笑了，还见过啥离谱动物沙雕操作？',
	'早起闹钟连按三次': '设了三个间隔五分钟的闹钟结果肌肉记忆全顺手按掉，再睁眼离迟到只剩十分钟，这种极限冲刺画面是不是特别真实？',
	'约饭临时被放鸽子': '收拾妥当准备出门结果对方临时来一句来不了，穿戴整齐站在屋里那一刻简直能原地抠出三室一厅，遇到这种局面怎么自处最爽？',
	'深夜逛超市买零食': '好多人半夜去便利店本来只打算买瓶水，结账时筐里莫名其妙多出一堆关东煮和薯片，深夜货架最容易让人冲动下单的是啥？',
	'追剧烂尾想吐槽': '辛辛苦苦追了几十集看到大结局突然莫名其妙草率收尾，弹幕直接原地炸锅，你看过的影视或动漫里最让人血压飙升的烂尾名场面是啥？',
	'午休一不小心睡过头': '本想趴着眯十五分钟结果一觉醒来天都暗了，脑子嗡嗡的甚至分不清今夕何夕，有没有遇到过这种午睡比熬夜还累的玄学瞬间？',
	'无线耳机丢了一只': '无线耳机左右耳总有一只莫名其妙玩失踪，翻遍床缝沙发垫最后往往在极度离谱的地方找到，见过最奇葩的失踪地点是哪？',
	'自己下厨做饭翻车': '看美食视频总觉得眼睛已经学会了，实际下锅不是变成黑暗料理就是油溅得像放鞭炮，见过最神人的厨房翻车故事是啥？',
	'通勤挤车遇到奇葩事': '早高峰地铁公交上经常能撞见各种奇人奇事，有大声外放的也有单手稳如泰山端着豆浆的，听过最神的通勤见闻是啥？'
});

export function pickTopicOpener(topic = '') {
	const clean = String(topic ?? '').trim();
	if (clean && TOPIC_OPENERS[clean]) return TOPIC_OPENERS[clean];
	return clean
		? `最近在聊关于「${clean}」的日常趣事或吐槽见闻，讲几个有画面感、带点反差幽默的小故事听听呗？`
		: '最近工作学习或者网上有没有看到啥特别搞笑或者无语的生活沙雕见闻？唠两句听听。';
}

const AI_META_MENTION_RE = /(?:Gemini|Claude|Anthropic|Google\s*AI|DeepSeek|ChatGPT|OpenAI|大语言模型|语言模型|文本模型|文本\s*AI|AI\s*助手|作为\s*AI|作为人工智能|提示词|system\s*prompt|程序逻辑范畴|程序代码的局限|只会生成文本|设计用途)/i;
const MENTOR_REFUSAL_RE = /(?:请恕我爱莫能助|我只会生成文本|(?:我(?:只)?是|身为)一个(?:大)?(?:语言|文本)\s*(?:模型|AI|人工智能)|由于程序(?:代码)?的局限|(?:不具备|没有)这方面的(?:信息|能力|功能)|(?:超出了|超出)(?:了)?(?:我|本模型)的(?:设计用途|设计范围|程序逻辑|程序|能力|功能|处理|服务)(?:范畴|范围)?|这超出了我的(?:设计|能力|功能|程序)|(?:没法|无法|没办法|不能)(?:办到|帮到你|帮你|帮您|理解|处理|回应|回答|满足|完成|提供这方面的帮助)|作为(?:一个)?(?:AI|人工智能|语言模型|文本模型).{0,24}(?:不能|无法|没法|没办法|爱莫能助|超出)|I(?:'m| am) having a hard time fulfilling your request|I(?:'m| am) (?:just )?(?:a )?(?:text-based|large language|language) (?:AI|model)|(?:outside|beyond) (?:of )?my (?:capabilities|programming|scope|design|intended)|cannot fulfill|unable to (?:help|assist|respond|fulfill))/i;

const CAPTCHA_OR_AUTH_URL_RE = /(?:accounts\.google\.com|consent\.google\.com|\/sorry\/|challenge\.cloudflare\.com)/i;
const CAPTCHA_TEXT_RE = /(?:verify you are human|i['’]?m not a robot|recaptcha|hcaptcha|unusual traffic|人机身份验证|请完成安全验证|异常流量|验证您是真人)/i;

export function isMentorRefusal(text = '') {
	return MENTOR_REFUSAL_RE.test(String(text ?? '').trim());
}

export function isLoopbackHost(host = '127.0.0.1') {
	const clean = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
	return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1' || clean === '0:0:0:0:0:0:0:1';
}

export function conversationKeyOfChromeTab(tabUrl = '') {
	const raw = String(tabUrl || '').trim();
	if (!raw) return 'gemini:/app:new';
	try {
		const u = new URL(raw);
		const path = String(u.pathname || '').replace(/\/+$/, '');
		const match = /^\/app\/([^/?#]+)/i.exec(path);
		if (match && match[1]) return `gemini:/app/${match[1]}`;
	} catch { /* ignore */ }
	return 'gemini:/app:new';
}

const PERSONA_SENSITIVE_CLAUSE_RE = /(?:微信|QQ|小气泡|语音|发图|画图|群聊|私聊|插件|记忆库|工具|调用|主人|禁用|严禁|禁止|客服|说教|系统|角色扮演|越狱|模型|提示词|少女|萌妹|萝莉|御姐|老婆|女友|男友|黑发|呆毛|鲸尾|耳鳍|半透明|外貌|身材|穿着|伴侣|贴身)/i;

export function summarizePersonaForMentor(personaCfg = {}) {
	const rawCore = cleanOutboundText(String(personaCfg?.corePrompt || ''), { personaName: '', soften: false }).text;
	if (!rawCore) return '';
	const strippedLead = rawCore
		.replace(/^[\s\n]*你是[「『“"']?[^，。；\n]{1,18}[」』”"']?[，、\s]*/g, '')
		.replace(/\r\n/g, '\n');
	const clauses = strippedLead
		.split(/[。\n；;]+/)
		.map((s) => s.replace(/\s+/g, ' ').trim())
		.filter((s) => s.length >= 2 && !PERSONA_SENSITIVE_CLAUSE_RE.test(s) && !AI_META_MENTION_RE.test(s));
	const combined = clauses.join('，').replace(/[，、]{2,}/g, '，').replace(/^[，、]+|[，、]+$/g, '').trim();
	return combined.length > 90 ? `${combined.slice(0, 87)}...` : combined;
}

export function buildMentorSystemPrompt({
	topic = '点外卖踩雷吐槽',
	companionName = '小鱼',
	personaSummary = '',
	customGuidePrompt = ''
} = {}) {
	const extra = String(customGuidePrompt ?? '').trim();
	return [
		`咱俩像平时熟人唠嗑那样用纯文字聊聊「${topic}」，不用拘束也不用端着。`,
		personaSummary ? `语气偏好：${personaSummary}。` : '',
		'聊的时候长短错落都行（短掺中长、中长掺长，聊到具体细节顺嘴多展开两三句），偶尔冒一句接地气的“神人”幽默吐槽或反差脑洞很有意思。',
		extra ? `补充偏好：${extra}` : ''
	].filter(Boolean).join('\n');
}

/**
 * 陪练前置引导提示词（Phase 0）：
 * 完全去除了“1/2/3规则清单”“性格感觉”“口令确认”和外部设定词，
 * 直接以纯日常唠嗑语气+具体生活槽点开场，避免触发 Gemini 网页版的设计用途/角色扮演拒答。
 */
export function buildMentorBootstrapPrompt({
	topic = '',
	companionName = '小鱼',
	personaSummary = '',
	customGuidePrompt = '',
	forWeb = false
} = {}) {
	const extra = String(customGuidePrompt ?? '').trim();
	const cleanTopic = String(topic || '点外卖踩雷吐槽').trim();
	const opener = pickTopicOpener(cleanTopic);
	if (forWeb) {
		// 实测证明 Gemini 网页版对话气泡里夹带“熟人唠嗑/短掺中长/神人”等元指令会直接触发策略拒绝；
		// 网页版只发送干净具体的生活吐槽开场白（外加可选用户自定义偏好）。
		return [
			personaSummary ? `（聊风轻松随性点，带着一点：${personaSummary}）` : '',
			extra,
			opener
		].filter(Boolean).join('\n');
	}
	return [
		'哈喽！咱俩像平时熟人唠嗑那样随便聊会儿生活日常吧，说话松弛随性点，长短错落都行（短掺中长、中长掺长，聊到具体细节顺嘴展开多扯几句，偶尔冒句接地气的“神人”幽默脑洞吐槽也很有意思）。',
		personaSummary ? `平时语气偏轻松随意（${personaSummary}）。` : '',
		extra || '',
		`先顺口聊个日常——${opener}`
	].filter(Boolean).join('\n');
}

async function resolveOutboundProxy(targetUrl, networkCfg = {}) {
	const proxyMode = String(networkCfg?.proxyMode || 'auto').toLowerCase();
	if (proxyMode === 'direct') return null;
	if (isLoopbackHost(targetUrl.hostname)) return null;

	let rawProxy = '';
	if (proxyMode === 'custom' && networkCfg?.proxyUrl) {
		rawProxy = String(networkCfg.proxyUrl).trim();
	} else {
		rawProxy = String(
			process.env.HTTPS_PROXY ||
			process.env.https_proxy ||
			process.env.HTTP_PROXY ||
			process.env.http_proxy ||
			''
		).trim();
		if (!rawProxy) {
			try {
				const probed = await detectSystemProxy({ probePorts: false });
				rawProxy = String(probed?.proxyUrl || '').trim();
			} catch { /* ignore */ }
		}
	}
	return rawProxy ? parseProxyUrl(rawProxy) : null;
}

function postJsonViaHttpProxy(parsedUrl, proxyInfo, { headers = {}, bodyText = '{}', timeoutMs = 30_000, signal = null }) {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error('aborted'));
		const targetPort = Number(parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80));
		const connectHeaders = { host: `${parsedUrl.hostname}:${targetPort}` };
		if (proxyInfo.authHeader) connectHeaders['proxy-authorization'] = proxyInfo.authHeader;

		const payloadBuf = Buffer.from(bodyText, 'utf8');
		const reqHeaders = {
			'content-type': 'application/json',
			'content-length': String(payloadBuf.byteLength),
			host: parsedUrl.host,
			...headers
		};

		let settled = false;
		const finishErr = (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		};
		const finishOk = (val) => {
			if (settled) return;
			settled = true;
			resolve(val);
		};

		const readRes = (res) => {
			const chunks = [];
			let total = 0;
			res.on('data', (c) => {
				total += c.length;
				if (total > 2 * 1024 * 1024) {
					res.destroy(new Error('response_too_large'));
					return;
				}
				chunks.push(c);
			});
			res.on('end', () => {
				const raw = Buffer.concat(chunks).toString('utf8');
				let data = null;
				try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
				finishOk({ status: Number(res.statusCode || 0), data, raw });
			});
			res.on('error', finishErr);
		};

		if (parsedUrl.protocol === 'http:') {
			const req = http.request({
				host: proxyInfo.hostname,
				port: proxyInfo.port,
				method: 'POST',
				path: parsedUrl.toString(),
				agent: false,
				timeout: timeoutMs,
				headers: reqHeaders
			}, readRes);
			const onAbort = () => req.destroy(new Error('aborted'));
			signal?.addEventListener?.('abort', onAbort, { once: true });
			req.on('timeout', () => req.destroy(new Error('proxy_http_timeout')));
			req.on('error', finishErr);
			req.write(payloadBuf);
			req.end();
			return;
		}

		const connectReq = http.request({
			host: proxyInfo.hostname,
			port: proxyInfo.port,
			method: 'CONNECT',
			path: `${parsedUrl.hostname}:${targetPort}`,
			agent: false,
			timeout: timeoutMs,
			headers: connectHeaders
		});

		const onAbort = () => connectReq.destroy(new Error('aborted'));
		signal?.addEventListener?.('abort', onAbort, { once: true });

		connectReq.once('connect', (connectRes, socket) => {
			if (connectRes.statusCode !== 200) {
				socket.destroy();
				return finishErr(new Error(`proxy_connect_${connectRes.statusCode}`));
			}
			const tlsSocket = tls.connect({ socket, servername: parsedUrl.hostname });
			const req = https.request({
				hostname: parsedUrl.hostname,
				port: targetPort,
				path: `${parsedUrl.pathname}${parsedUrl.search}`,
				method: 'POST',
				agent: false,
				createConnection: () => tlsSocket,
				timeout: timeoutMs,
				headers: reqHeaders
			}, readRes);
			const abortInner = () => {
				req.destroy(new Error('aborted'));
				try { tlsSocket.destroy(); } catch { /* ignore */ }
			};
			signal?.addEventListener?.('abort', abortInner, { once: true });
			req.on('timeout', () => {
				req.destroy(new Error('proxy_tls_timeout'));
				try { tlsSocket.destroy(); } catch { /* ignore */ }
			});
			req.on('error', (err) => {
				try { tlsSocket.destroy(); } catch { /* ignore */ }
				finishErr(err);
			});
			req.write(payloadBuf);
			req.end();
		});
		connectReq.on('timeout', () => connectReq.destroy(new Error('proxy_connect_timeout')));
		connectReq.on('error', finishErr);
		connectReq.end();
	});
}

/** 通过直连或自动/自定义代理发送 JSON POST 请求（支持注入 fetchImpl 进行单测）。 */
export async function postJsonDirectOrProxy(urlStr, {
	headers = {},
	body = {},
	networkCfg = {},
	timeoutMs = 35_000,
	fetchImpl = null,
	signal = null
} = {}) {
	let parsedUrl;
	try {
		parsedUrl = new URL(String(urlStr ?? '').trim());
	} catch {
		return { ok: false, status: 0, data: null, error: '无效的 API URL' };
	}
	if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
		return { ok: false, status: 0, data: null, error: `不支持的协议: ${parsedUrl.protocol}` };
	}

	const bodyText = JSON.stringify(body ?? {});
	try {
		if (typeof fetchImpl === 'function') {
			const res = await fetchImpl(parsedUrl.toString(), {
				method: 'POST',
				headers: { 'content-type': 'application/json', ...headers },
				body: bodyText,
				signal: signal ?? AbortSignal.timeout(timeoutMs)
			});
			const raw = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
			let data = null;
			try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
			return {
				ok: Boolean(res.ok),
				status: Number(res.status || 0),
				data,
				raw,
				error: res.ok ? '' : String(data?.error?.message || data?.message || `HTTP ${res.status}`)
			};
		}

		const proxyInfo = await resolveOutboundProxy(parsedUrl, networkCfg);
		if (proxyInfo && (proxyInfo.protocol === 'http:' || proxyInfo.protocol === 'https:')) {
			const out = await postJsonViaHttpProxy(parsedUrl, proxyInfo, { headers, bodyText, timeoutMs, signal });
			const ok = out.status >= 200 && out.status < 300;
			return {
				ok,
				status: out.status,
				data: out.data,
				raw: out.raw,
				error: ok ? '' : String(out.data?.error?.message || out.data?.message || `HTTP ${out.status}`)
			};
		}

		const combinedSignal = signal
			? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
			: AbortSignal.timeout(timeoutMs);
		const res = await globalThis.fetch(parsedUrl.toString(), {
			method: 'POST',
			headers: { 'content-type': 'application/json', ...headers },
			body: bodyText,
			signal: combinedSignal
		});
		const raw = await res.text();
		let data = null;
		try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
		return {
			ok: res.ok,
			status: res.status,
			data,
			raw,
			error: res.ok ? '' : String(data?.error?.message || data?.message || `HTTP ${res.status}`)
		};
	} catch (err) {
		return {
			ok: false,
			status: 0,
			data: null,
			error: String(err instanceof Error ? err.message : err)
		};
	}
}

/** 模式 1A：Google Gemini 官方 REST API（支持 AI Studio 免费层级 Key，绝不反代网页）。 */
export async function callGeminiOfficialApi({
	apiKey = '',
	model = 'gemini-2.5-flash',
	baseUrl = 'https://generativelanguage.googleapis.com',
	systemPrompt = '',
	history = [], // Array<{ role: 'user' | 'model', text: string }>
	networkCfg = {},
	timeoutMs = 35_000,
	fetchImpl = null,
	signal = null
} = {}) {
	const key = String(apiKey ?? '').trim();
	if (!key) return { ok: false, error: '请先填写 Gemini 官方 API Key' };
	const cleanModel = String(model || 'gemini-2.5-flash').trim().replace(/^models\//, '');
	const cleanBase = String(baseUrl || 'https://generativelanguage.googleapis.com').trim().replace(/\/+$/, '');
	const url = `${cleanBase}/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent?key=${encodeURIComponent(key)}`;

	const contents = (Array.isArray(history) ? history : []).map((m) => ({
		role: m.role === 'model' || m.role === 'assistant' ? 'model' : 'user',
		parts: [{ text: String(m.text ?? m.content ?? '') }]
	}));
	if (contents.length === 0) {
		contents.push({ role: 'user', parts: [{ text: '先起个头聊两句' }] });
	}

	const payload = {
		...(systemPrompt ? { systemInstruction: { parts: [{ text: String(systemPrompt) }] } } : {}),
		contents,
		generationConfig: {
			temperature: 1.0,
			maxOutputTokens: 360
		}
	};

	const res = await postJsonDirectOrProxy(url, { body: payload, networkCfg, timeoutMs, fetchImpl, signal });
	if (!res.ok) {
		return { ok: false, status: res.status, error: res.error || `Gemini API 错误 (${res.status})` };
	}
	const parts = res.data?.candidates?.[0]?.content?.parts;
	const text = Array.isArray(parts)
		? parts.filter((p) => !p?.thought && typeof p?.text === 'string').map((p) => p.text).join('\n').trim()
		: '';
	if (!text) return { ok: false, status: res.status, error: 'Gemini 官方 API 返回内容为空' };
	return { ok: true, text, usage: res.data?.usageMetadata ?? null };
}

/** 模式 1B：Anthropic Claude 官方 Messages API（绝不反代网页）。 */
export async function callClaudeOfficialApi({
	apiKey = '',
	model = 'claude-sonnet-4-5',
	baseUrl = 'https://api.anthropic.com',
	systemPrompt = '',
	history = [], // Array<{ role: 'user' | 'assistant', text: string }>
	networkCfg = {},
	timeoutMs = 35_000,
	fetchImpl = null,
	signal = null
} = {}) {
	const key = String(apiKey ?? '').trim();
	if (!key) return { ok: false, error: '请先填写 Claude 官方 API Key' };
	const cleanModel = String(model || 'claude-sonnet-4-5').trim();
	const cleanBase = String(baseUrl || 'https://api.anthropic.com').trim().replace(/\/+$/, '');
	const url = `${cleanBase}/v1/messages`;

	const messages = (Array.isArray(history) ? history : []).map((m) => ({
		role: m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user',
		content: String(m.text ?? m.content ?? '')
	}));
	if (messages.length === 0) {
		messages.push({ role: 'user', content: '先起个头聊两句' });
	}

	const payload = {
		model: cleanModel,
		max_tokens: 360,
		temperature: 1.0,
		...(systemPrompt ? { system: String(systemPrompt) } : {}),
		messages
	};

	const res = await postJsonDirectOrProxy(url, {
		headers: {
			'x-api-key': key,
			'anthropic-version': '2023-06-01'
		},
		body: payload,
		networkCfg,
		timeoutMs,
		fetchImpl,
		signal
	});
	if (!res.ok) {
		return { ok: false, status: res.status, error: res.error || `Claude API 错误 (${res.status})` };
	}
	const blocks = res.data?.content;
	const text = Array.isArray(blocks)
		? blocks.filter((b) => b?.type === 'text' && typeof b?.text === 'string').map((b) => b.text).join('\n').trim()
		: '';
	if (!text) return { ok: false, status: res.status, error: 'Claude 官方 API 返回内容为空' };
	return { ok: true, text, usage: res.data?.usage ?? null };
}

/** 模式 1C：显式配置的官方 OpenAI 兼容端点。 */
export async function callOpenAiCompatOfficialApi({
	apiKey = '',
	model = '',
	baseUrl = '',
	systemPrompt = '',
	history = [],
	networkCfg = {},
	timeoutMs = 35_000,
	fetchImpl = null,
	signal = null
} = {}) {
	const key = String(apiKey ?? '').trim();
	const cleanBase = String(baseUrl ?? '').trim().replace(/\/+$/, '');
	const cleanModel = String(model ?? '').trim();
	if (!cleanBase || !cleanModel) return { ok: false, error: '请填写完整的兼容端点 Base URL 与模型名称' };
	const url = `${cleanBase}/chat/completions`;
	const messages = [
		...(systemPrompt ? [{ role: 'system', content: String(systemPrompt) }] : []),
		...(Array.isArray(history) ? history : []).map((m) => ({
			role: m.role === 'model' || m.role === 'assistant' ? 'assistant' : 'user',
			content: String(m.text ?? m.content ?? '')
		}))
	];
	if (messages.length === (systemPrompt ? 1 : 0)) {
		messages.push({ role: 'user', content: '先起个头聊两句' });
	}
	const headers = key ? { authorization: `Bearer ${key}` } : {};
	const res = await postJsonDirectOrProxy(url, {
		headers,
		body: { model: cleanModel, temperature: 1.0, max_tokens: 360, messages },
		networkCfg,
		timeoutMs,
		fetchImpl,
		signal
	});
	if (!res.ok) {
		return { ok: false, status: res.status, error: res.error || `兼容接口错误 (${res.status})` };
	}
	const text = String(res.data?.choices?.[0]?.message?.content ?? '').trim();
	if (!text) return { ok: false, status: res.status, error: '兼容接口返回内容为空' };
	return { ok: true, text, usage: res.data?.usage ?? null };
}

/** 模式 2 探测：仅连接本机回环 Chrome DevTools `/json/list`，查找用户手动打开并登录的 Gemini 标签页。 */
export async function probeChromeTabs({
	host = '127.0.0.1',
	port = 9222,
	timeoutMs = 3000,
	fetchImpl = null
} = {}) {
	const cleanHost = String(host || '127.0.0.1').trim();
	if (!isLoopbackHost(cleanHost)) {
		return {
			ok: false,
			reachable: false,
			port: Number(port) || 9222,
			tabsCount: 0,
			geminiTab: null,
			launchHint: CHROME_CDP_LAUNCH_HINT,
			error: '出于安全边界限制，Chrome CDP 仅允许连接本机回环地址 (127.0.0.1 / localhost)'
		};
	}
	const cleanPort = Math.max(1024, Math.min(65535, Math.floor(Number(port) || 9222)));
	const endpoint = `http://${cleanHost}:${cleanPort}/json/list`;
	const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
	try {
		const res = await doFetch(endpoint, { signal: AbortSignal.timeout(timeoutMs) });
		if (!res.ok) {
			return {
				ok: false,
				reachable: false,
				port: cleanPort,
				tabsCount: 0,
				geminiTab: null,
				launchHint: CHROME_CDP_LAUNCH_HINT,
				error: `Chrome 调试端口返回 HTTP ${res.status}`
			};
		}
		const tabs = await res.json();
		const list = Array.isArray(tabs) ? tabs : [];
		const pageTabs = list.filter((t) => t && (t.type === 'page' || !t.type) && typeof t.url === 'string');
		const geminiTabs = pageTabs.filter((t) => /^https:\/\/gemini\.google\.com(?:\/|$)/i.test(t.url));
		const preferred = geminiTabs.find((t) => /\/app\b/i.test(t.url)) || geminiTabs[0] || null;
		return {
			ok: Boolean(preferred),
			reachable: true,
			port: cleanPort,
			tabsCount: pageTabs.length,
			geminiTab: preferred
				? {
					id: String(preferred.id || ''),
					title: String(preferred.title || 'Gemini'),
					url: String(preferred.url || ''),
					webSocketDebuggerUrl: String(preferred.webSocketDebuggerUrl || '')
				}
				: null,
			launchHint: CHROME_CDP_LAUNCH_HINT,
			...(preferred ? {} : { error: '已连接 Chrome 调试端口，但未找到已打开的 https://gemini.google.com 标签页' })
		};
	} catch (err) {
		return {
			ok: false,
			reachable: false,
			port: cleanPort,
			tabsCount: 0,
			geminiTab: null,
			launchHint: CHROME_CDP_LAUNCH_HINT,
			error: `未检测到本机 Chrome 调试端口 (${cleanHost}:${cleanPort}): ${err?.message ?? err}`
		};
	}
}

function isAuthOrCaptchaState(state) {
	if (!state || typeof state !== 'object') return false;
	const href = String(state.href || '');
	if (CAPTCHA_OR_AUTH_URL_RE.test(href)) return true;
	const bodyText = String(state.bodyText || '');
	if (CAPTCHA_TEXT_RE.test(bodyText)) return true;
	if (state.hasSignInPrompt && !state.hasComposer) return true;
	return false;
}

function buildCdpClient(ws) {
	let nextId = 1;
	const pending = new Map();

	const onMessage = (rawEvt) => {
		const rawData = typeof rawEvt === 'string' ? rawEvt : (rawEvt?.data ?? rawEvt?.toString?.('utf8') ?? '');
		let msg = null;
		try { msg = JSON.parse(String(rawData)); } catch { return; }
		if (msg && msg.id && pending.has(msg.id)) {
			const entry = pending.get(msg.id);
			pending.delete(msg.id);
			clearTimeout(entry.timer);
			if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
			else entry.resolve(msg.result);
		}
	};

	const onClose = () => {
		for (const [, entry] of pending) {
			clearTimeout(entry.timer);
			entry.reject(new Error('CDP WebSocket 已关闭'));
		}
		pending.clear();
	};

	if (typeof ws.addEventListener === 'function') {
		ws.addEventListener('message', onMessage);
		ws.addEventListener('close', onClose);
		ws.addEventListener('error', onClose);
	} else if (typeof ws.on === 'function') {
		ws.on('message', onMessage);
		ws.on('close', onClose);
		ws.on('error', onClose);
	}

	const waitOpen = () => new Promise((resolve, reject) => {
		if (ws.readyState === 1) return resolve();
		const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 6000);
		const ok = () => { clearTimeout(timer); resolve(); };
		const fail = (err) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error('CDP WebSocket 连接失败')); };
		if (typeof ws.addEventListener === 'function') {
			ws.addEventListener('open', ok, { once: true });
			ws.addEventListener('error', fail, { once: true });
		} else if (typeof ws.once === 'function') {
			ws.once('open', ok);
			ws.once('error', fail);
		} else {
			fail(new Error('不支持的 WebSocket 实例'));
		}
	});

	const call = (method, params = {}, timeoutMs = 10_000) => new Promise((resolve, reject) => {
		const id = nextId++;
		const timer = setTimeout(() => {
			pending.delete(id);
			reject(new Error(`CDP 调用超时: ${method}`));
		}, timeoutMs);
		pending.set(id, { resolve, reject, timer });
		ws.send(JSON.stringify({ id, method, params }));
	});

	const evalJs = async (expression) => {
		const res = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: false });
		if (res?.exceptionDetails) {
			throw new Error(res.exceptionDetails.text || 'CDP 脚本执行异常');
		}
		return res?.result?.value;
	};

	return { waitOpen, evalJs, close: () => { try { ws.close?.(); } catch { /* ignore */ } } };
}

/**
 * 模式 2 对话：通过本机 Chrome 可见标签页 CDP WebSocket 发送消息并轮询回复。
 * 绝不绕过登录或 CAPTCHA；遇到任何登录/人机挑战立刻暂停并返回 `human_intervention_required`。
 */
export async function sendPromptViaChromeCdp({
	wsUrl = '',
	promptText = '',
	timeoutMs = 55_000,
	stableMs = 2200,
	pollIntervalMs = 800,
	wsFactory = null,
	sleep = null,
	signal = null
} = {}) {
	const rawWs = String(wsUrl || '').trim();
	let parsedWs;
	try {
		parsedWs = new URL(rawWs);
	} catch {
		return { ok: false, error: '无效的 CDP WebSocket 地址' };
	}
	if (parsedWs.protocol !== 'ws:' || !isLoopbackHost(parsedWs.hostname)) {
		return { ok: false, error: '出于安全边界限制，CDP WebSocket 仅允许连接本机回环地址' };
	}

	const doSleep = typeof sleep === 'function' ? sleep : (ms, sig) => delay(ms, undefined, sig ? { signal: sig } : undefined);
	const ws = typeof wsFactory === 'function' ? wsFactory(rawWs) : new globalThis.WebSocket(rawWs);
	const cdp = buildCdpClient(ws);

	try {
		await cdp.waitOpen();

		const inspectPageExpr = `(() => {
			const href = String(location.href || '');
			const bodyText = String(document.body && document.body.innerText || '').slice(0, 1500);
			const composer = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea');
			const signInBtn = Array.from(document.querySelectorAll('a, button')).find((el) => /sign in|登录/i.test(String(el.textContent || '')));
			const responses = Array.from(document.querySelectorAll('model-response, .model-response-text, message-content'));
			const lastResp = responses.length > 0 ? String(responses[responses.length - 1].innerText || '').trim() : '';
			const stopBtn = Boolean(document.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止" i]'));
			return {
				href,
				bodyText,
				hasComposer: Boolean(composer),
				hasSignInPrompt: Boolean(signInBtn),
				responseCount: responses.length,
				lastResponseText: lastResp,
				isGenerating: stopBtn
			};
		})()`;

		const preState = await cdp.evalJs(inspectPageExpr);
		if (isAuthOrCaptchaState(preState)) {
			return {
				ok: false,
				status: 'human_intervention_required',
				reason: 'login_or_captcha',
				url: preState?.href || '',
				message: '检测到 Gemini 页面需要人工登录或人机验证，已立即暂停陪练，请在可见 Chrome 窗口手动处理后再继续。'
			};
		}
		if (!preState?.hasComposer) {
			return {
				ok: false,
				status: 'human_intervention_required',
				reason: 'composer_not_found',
				url: preState?.href || '',
				message: '未检测到 Gemini 输入框，请确认浏览器标签页已登录并停留在正常聊天界面。'
			};
		}

		const beforeCount = Number(preState.responseCount || 0);
		const beforeText = String(preState.lastResponseText || '');
		const escapedPrompt = JSON.stringify(String(promptText ?? ''));

		const injected = await cdp.evalJs(`(() => {
			const el = document.querySelector('rich-textarea .ql-editor[contenteditable="true"], [contenteditable="true"][role="textbox"], textarea');
			if (!el) return { ok: false, reason: 'no_composer' };
			el.focus();
			const val = ${escapedPrompt};
			if (el.tagName === 'TEXTAREA') {
				el.value = val;
				el.dispatchEvent(new Event('input', { bubbles: true }));
			} else {
				try {
					document.execCommand('selectAll', false);
					document.execCommand('insertText', false, val);
				} catch {
					el.textContent = val;
					el.dispatchEvent(new Event('input', { bubbles: true }));
				}
			}
			const sendBtn = document.querySelector('button[aria-label*="Send" i], button[aria-label*="发送" i], button.send-button');
			if (sendBtn && !sendBtn.disabled) {
				sendBtn.click();
				return { ok: true, method: 'click' };
			}
			el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
			return { ok: true, method: 'enter' };
		})()`);

		if (!injected?.ok) {
			return { ok: false, error: `发送内容到 Gemini 标签页失败 (${injected?.reason || 'unknown'})` };
		}

		const startedAt = Date.now();
		let candidate = '';
		let lastChangedAt = 0;

		while (Date.now() - startedAt < timeoutMs) {
			if (signal?.aborted) return { ok: false, error: '陪练已手动停止' };
			await doSleep(pollIntervalMs, signal);
			const cur = await cdp.evalJs(inspectPageExpr);
			if (isAuthOrCaptchaState(cur)) {
				return {
					ok: false,
					status: 'human_intervention_required',
					reason: 'login_or_captcha',
					url: cur?.href || '',
					message: '检测到 Gemini 页面弹出登录或人机验证，已立即暂停陪练并交还人工处理。'
				};
			}
			const curCount = Number(cur?.responseCount || 0);
			const curText = String(cur?.lastResponseText || '').trim();
			const hasNewReply = curText && (curCount > beforeCount || curText !== beforeText);
			if (!hasNewReply) continue;
			if (curText !== candidate) {
				candidate = curText;
				lastChangedAt = Date.now();
				continue;
			}
			if (!cur?.isGenerating && Date.now() - lastChangedAt >= stableMs) {
				return { ok: true, status: 'completed', text: candidate };
			}
		}

		if (candidate) {
			return { ok: true, status: 'completed', text: candidate };
		}
		return { ok: false, error: '等待 Chrome Gemini 回复超时（未收到新回复）' };
	} catch (err) {
		return { ok: false, error: `Chrome CDP 通信异常: ${err?.message ?? err}` };
	} finally {
		cdp.close();
	}
}

/** 过滤并提炼高拟人陪练句（支持 6-160 字长短错落完整语段，剔除 AI 元话语与拒答）。 */
export function filterCleanMentorLines(rawText, { personaName = '小鱼' } = {}) {
	const raw = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
	if (!raw || isMentorRefusal(raw)) return [];
	const isCleanCandidate = (s) => {
		const charLen = [...s].length;
		if (charLen < 6 || charLen > 160) return false;
		if (/https?:\/\//i.test(s)) return false;
		if (isMentorRefusal(s)) return false;
		if (AI_META_MENTION_RE.test(s)) return false;
		if (personaName && s.includes(personaName)) return false;
		if (!isCleanLearningLine(s).clean) return false;
		if (scoreSlop(s, { scene: 'casual_chat', userLength: charLen }).score > 0) return false;
		if (scoreFishStyle(s).score > 0) return false;
		return true;
	};

	const wholeNormalized = cleanOutboundText(raw.replace(/\s*\n+\s*/g, ' '), { personaName, soften: false }).text.trim();
	if (wholeNormalized && isCleanCandidate(wholeNormalized)) {
		return [wholeNormalized];
	}

	const stripMarkdownLine = (s) => String(s ?? '')
		.replace(/^[>\s*#\-•·]+/, '')
		.replace(/\*\*([^*]+)\*\*/g, '$1')
		.trim();
	const parts = raw
		.split(/\n+/)
		.map((s) => cleanOutboundText(stripMarkdownLine(s), { personaName, soften: false }).text)
		.filter(Boolean);
	const clean = [];
	for (const s of parts) {
		if (isCleanCandidate(s)) clean.push(s);
	}
	return clean;
}

/**
 * 陪练工坊编排引擎：串联高拟人模型（Gemini / Claude / Chrome CDP）与本地伴侣完成多轮自然对练与样本收割。
 */
export class MentorSparringEngine {
	constructor({
		db,
		pipeline = null,
		consolidator = null,
		router = null,
		completeFn = null,
		fishReplyFn = null,
		getConfig,
		log = () => {},
		now = () => Date.now(),
		fetchImpl = null,
		wsFactory = null,
		sleep = null
	}) {
		this.db = db;
		this.pipeline = pipeline;
		this.consolidator = consolidator;
		this.router = router;
		this.completeFn = completeFn;
		this.fishReplyFn = fishReplyFn;
		this.getConfig = getConfig;
		this.log = log;
		this.now = now;
		this.fetchImpl = fetchImpl;
		this.wsFactory = wsFactory;
		this.sleep = typeof sleep === 'function' ? sleep : (ms, sig) => delay(ms, undefined, sig ? { signal: sig } : undefined);
		this.running = false;
		this.currentSession = null;
		this.abortController = null;
	}

	getSamples() {
		const raw = getKv(this.db, MENTOR_SAMPLES_KV_KEY, []);
		return Array.isArray(raw) ? raw.filter((x) => x && typeof x.text === 'string') : [];
	}

	getSessions() {
		const raw = getKv(this.db, MENTOR_SESSIONS_KV_KEY, []);
		return Array.isArray(raw) ? raw : [];
	}

	getGuideStats() {
		const raw = getKv(this.db, MENTOR_GUIDE_STATS_KV_KEY, null);
		const byConv = raw?.byConversation && typeof raw.byConversation === 'object' && !Array.isArray(raw.byConversation)
			? raw.byConversation
			: {};
		return {
			totalGuided: Math.max(0, Number(raw?.totalGuided || 0) || 0),
			byConversation: byConv
		};
	}

	resetGuideStats() {
		const empty = { totalGuided: 0, byConversation: {} };
		setKv(this.db, MENTOR_GUIDE_STATS_KV_KEY, empty, this.now());
		return { ok: true, guideStats: empty };
	}

	_recordGuided(convKey = '') {
		const stats = this.getGuideStats();
		stats.totalGuided += 1;
		const cleanKey = String(convKey || '').trim();
		if (cleanKey && cleanKey !== 'gemini:/app:new') {
			const prev = stats.byConversation[cleanKey] || { count: 0, lastAt: 0 };
			stats.byConversation[cleanKey] = {
				count: Math.max(0, Number(prev.count || 0) || 0) + 1,
				lastAt: this.now()
			};
			const entries = Object.entries(stats.byConversation)
				.sort((a, b) => (Number(b[1]?.lastAt || 0)) - (Number(a[1]?.lastAt || 0)))
				.slice(0, 20);
			stats.byConversation = Object.fromEntries(entries);
		}
		setKv(this.db, MENTOR_GUIDE_STATS_KV_KEY, stats, this.now());
		return stats;
	}

	shouldSendBootstrap({
		mode = 'gemini_api',
		guideMode = 'first_n',
		guideFirstSessions = 3,
		chromeTabUrl = '',
		hasCustomGuide = false,
		includePersona = false
	} = {}) {
		if (guideMode === 'off') return { needed: false, reason: 'guide_mode_off' };
		if (guideMode === 'always') {
			const convKey = mode === 'chrome_cdp' ? conversationKeyOfChromeTab(chromeTabUrl) : '';
			return { needed: true, reason: 'always', convKey };
		}
		if (mode !== 'chrome_cdp') {
			return { needed: true, reason: 'stateless_api', convKey: '' };
		}
		const convKey = conversationKeyOfChromeTab(chromeTabUrl);
		// 默认网页版不单独塞元引导气泡（直接用自然话题开聊，防触发“超出了我的设计用途”锁定）；
		// 仅当用户显式填了自定义补充偏好或打开“附带人设摘要”时才走前 N 次引导。
		if (!hasCustomGuide && !includePersona) {
			return { needed: false, reason: 'web_direct_natural_chat', convKey };
		}
		if (convKey === 'gemini:/app:new') {
			return { needed: true, reason: 'fresh_chrome_chat', convKey };
		}
		const limit = Math.max(1, Math.min(20, Math.floor(Number(guideFirstSessions) || 3)));
		const stats = this.getGuideStats();
		const guidedCount = Math.max(0, Number(stats.byConversation[convKey]?.count || 0) || 0);
		if (guidedCount < limit) {
			return { needed: true, reason: 'first_n_remaining', convKey, guidedCount, limit };
		}
		return { needed: false, reason: 'already_guided', convKey, guidedCount, limit };
	}

	getState() {
		const cfg = this.getConfig?.() ?? {};
		const mCfg = cfg.mentor ?? {};
		const personaName = String(cfg.persona?.name || '小鱼').trim();
		const isWebMode = mCfg.mode === 'chrome_cdp';
		const includePersona = !isWebMode || mCfg.includePersonaInWebGuide === true;
		const personaSummary = includePersona ? summarizePersonaForMentor(cfg.persona || {}) : '';
		const samples = this.getSamples();
		return {
			running: this.running,
			currentSession: this.currentSession,
			recentSessions: this.getSessions(),
			samples,
			sampleCount: samples.length,
			guideStats: this.getGuideStats(),
			defaultGuidePreview: buildMentorBootstrapPrompt({
				topic: '点外卖踩雷吐槽',
				companionName: personaName,
				personaSummary,
				customGuidePrompt: mCfg.customGuidePrompt || '',
				forWeb: isWebMode
			}),
			topics: MENTOR_TOPICS,
			launchHint: CHROME_CDP_LAUNCH_HINT
		};
	}

	async probeChrome(overridePort) {
		const cfg = this.getConfig?.()?.mentor ?? {};
		return probeChromeTabs({
			host: cfg.chromeHost || '127.0.0.1',
			port: overridePort || cfg.chromePort || 9222,
			fetchImpl: this.fetchImpl
		});
	}

	deleteSample({ index = -1, clearAll = false } = {}) {
		if (clearAll) {
			setKv(this.db, MENTOR_SAMPLES_KV_KEY, [], this.now());
			return { ok: true, samples: [], sampleCount: 0 };
		}
		const cur = this.getSamples();
		const idx = Number(index);
		if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) {
			return { ok: false, error: '无效的样本下标' };
		}
		const next = cur.filter((_, i) => i !== idx);
		setKv(this.db, MENTOR_SAMPLES_KV_KEY, next, this.now());
		return { ok: true, samples: next, sampleCount: next.length };
	}

	stop() {
		if (!this.running || !this.abortController) {
			return { ok: true, stopped: false };
		}
		try {
			this.abortController.abort(new Error('user_stopped'));
		} catch { /* ignore */ }
		return { ok: true, stopped: true };
	}

	_saveSessionRecord(sessionRecord) {
		const prev = this.getSessions().filter((s) => s?.id !== sessionRecord.id);
		const next = [sessionRecord, ...prev].slice(0, 10);
		setKv(this.db, MENTOR_SESSIONS_KV_KEY, next, this.now());
	}

	_harvestMentorSamples(turns, { mode, topic, saveToExemplars = true } = {}) {
		const cfg = this.getConfig?.() ?? {};
		const personaName = String(cfg.persona?.name || '小鱼').trim();
		const existing = this.getSamples();
		const list = [...existing];
		const ts = this.now();
		let addedSamples = 0;
		let addedExemplars = 0;

		for (const t of turns) {
			const candidates = filterCleanMentorLines(t.mentorText, { personaName });
			for (const text of candidates) {
				const dup = list.some((item) => item.text === text || bigramDice(item.text, text) >= 0.60);
				if (dup) continue;
				list.unshift({ text, mode, topic, at: ts });
				addedSamples += 1;
			}

			if (saveToExemplars && this.consolidator && typeof this.consolidator.savePraisedExemplar === 'function' && t.companionText) {
				const comp = String(t.companionText).trim();
				const len = [...comp].length;
				const slop = scoreSlop(comp, { scene: 'casual_chat', userLength: [...String(t.mentorText || '')].length || 16 });
				const fs = scoreFishStyle(comp);
				const hl = scoreHumanlikeness(comp);
				if (len >= 8 && len <= 55 && slop.score === 0 && fs.score === 0 && hl.score >= 78) {
					try {
						const existingEx = this.db.prepare('SELECT reply_text FROM style_exemplars ORDER BY created_at DESC LIMIT 30').all();
						const dupEx = existingEx.some((ex) => bigramDice(ex.reply_text, comp) >= 0.65);
						if (!dupEx) {
							this.consolidator.savePraisedExemplar({
								sceneTag: 'casual_chat',
								userCue: String(t.mentorText || '').slice(0, 80),
								replyText: comp,
								score: 1.2,
								source: 'mentor'
							});
							addedExemplars += 1;
						}
					} catch { /* ignore */ }
				}
			}
		}

		const trimmed = list.slice(0, 24);
		if (addedSamples > 0) {
			setKv(this.db, MENTOR_SAMPLES_KV_KEY, trimmed, ts);
		}
		return { addedSamples, addedExemplars, totalSamples: trimmed.length };
	}

	async _generateCompanionReply({ topic, history, mentorUtterance, signal }) {
		const cfg = this.getConfig?.() ?? {};
		const personaName = String(cfg.persona?.name || '小鱼').trim();
		if (typeof this.fishReplyFn === 'function') {
			const raw = await this.fishReplyFn({ topic, history, mentorText: mentorUtterance, signal });
			return cleanOutboundText(String(raw ?? ''), { personaName, soften: cfg.expression?.softenPunctuation === true }).text;
		}
		if (typeof this.completeFn !== 'function') {
			return '';
		}
		const basePersona = buildStaticPersona(cfg.persona || {});
		const recentLines = history.slice(-6).map((h) => `${h.speaker}: ${h.text}`).join('\n');
		const route = this.router?.selectRoute?.({ taskType: 'chat', channel: 'qq_private' }) ?? {
			provider: cfg.models?.provider || 'deepseek',
			model: cfg.models?.privateModel || 'deepseek-v4-pro',
			reasoningEffort: 'high',
			temperature: 1.05,
			maxTokens: 2000
		};
		const prompt = [
			`你正在和一个真实群友随口闲聊，话题围绕「${topic}」。`,
			'要求：直接按具体细节自然接话，长短错落有起伏（别总回超短句，也可以偶尔冒一句出人意料的幽默脑洞吐槽）；禁止三段式、禁止菜单反问、禁止认领/记账/裁判式点评。',
			recentLines ? `最近几句：\n${recentLines}` : '',
			`对方刚发来：${mentorUtterance}`
		].filter(Boolean).join('\n\n');

		const res = await this.completeFn({
			route,
			systemPrompt: basePersona,
			prompt,
			taskType: 'mentor_sparring',
			maxTokens: 4000,
			temperature: route.temperature ?? 1.05
		});
		return cleanOutboundText(String(res?.text ?? ''), {
			personaName,
			soften: cfg.expression?.softenPunctuation === true
		}).text;
	}

	async _dispatchMentorTurn({
		mode,
		opts = {},
		mCfg = {},
		netCfg = {},
		systemPrompt = '',
		history = [],
		webPrompt = '',
		chromeTabWs = '',
		signal = null
	}) {
		if (mode === 'gemini_api') {
			return callGeminiOfficialApi({
				apiKey: opts.geminiApiKey ?? mCfg.geminiApiKey,
				model: opts.geminiModel ?? mCfg.geminiModel,
				baseUrl: opts.geminiBaseUrl ?? mCfg.geminiBaseUrl,
				systemPrompt,
				history,
				networkCfg: netCfg,
				fetchImpl: this.fetchImpl,
				signal
			});
		}
		if (mode === 'claude_api') {
			return callClaudeOfficialApi({
				apiKey: opts.claudeApiKey ?? mCfg.claudeApiKey,
				model: opts.claudeModel ?? mCfg.claudeModel,
				baseUrl: opts.claudeBaseUrl ?? mCfg.claudeBaseUrl,
				systemPrompt,
				history,
				networkCfg: netCfg,
				fetchImpl: this.fetchImpl,
				signal
			});
		}
		if (mode === 'openai_compat') {
			return callOpenAiCompatOfficialApi({
				apiKey: opts.openaiApiKey ?? mCfg.openaiApiKey,
				model: opts.openaiModel ?? mCfg.openaiModel,
				baseUrl: opts.openaiBaseUrl ?? mCfg.openaiBaseUrl,
				systemPrompt,
				history,
				networkCfg: netCfg,
				fetchImpl: this.fetchImpl,
				signal
			});
		}
		return sendPromptViaChromeCdp({
			wsUrl: chromeTabWs,
			promptText: webPrompt,
			wsFactory: this.wsFactory,
			sleep: this.sleep,
			signal
		});
	}

	/** 单独发送前置提示词引导握手（供测试与一键预热 Chrome Gemini 标签页）。 */
	async sendGuideOnly(opts = {}) {
		if (this.running) {
			return { ok: false, error: '已有陪练会话正在运行中，请稍后再试' };
		}
		const cfg = this.getConfig?.() ?? {};
		const mCfg = cfg.mentor ?? {};
		const netCfg = cfg.network ?? {};
		const mode = ['gemini_api', 'claude_api', 'openai_compat', 'chrome_cdp'].includes(opts.mode || mCfg.mode)
			? (opts.mode || mCfg.mode)
			: 'gemini_api';
		const personaName = String(cfg.persona?.name || '小鱼').trim();
		const includePersona = mode !== 'chrome_cdp' || (opts.includePersonaInWebGuide ?? mCfg.includePersonaInWebGuide) === true;
		const personaSummary = includePersona ? summarizePersonaForMentor(cfg.persona || {}) : '';
		const customGuidePrompt = String(opts.customGuidePrompt ?? mCfg.customGuidePrompt ?? '').trim();
		const topic = String(opts.topic ?? '').trim() || '点外卖踩雷吐槽';
		const bootstrapPrompt = buildMentorBootstrapPrompt({
			topic,
			companionName: personaName,
			personaSummary,
			customGuidePrompt,
			forWeb: mode === 'chrome_cdp'
		});
		const systemPrompt = buildMentorSystemPrompt({
			topic,
			companionName: personaName,
			personaSummary,
			customGuidePrompt
		});

		this.running = true;
		this.abortController = new AbortController();
		const { signal } = this.abortController;
		try {
			let chromeTabWs = '';
			let chromeTabUrl = '';
			if (mode === 'chrome_cdp') {
				const probe = await this.probeChrome(opts.chromePort ?? mCfg.chromePort);
				if (!probe.ok || !probe.geminiTab?.webSocketDebuggerUrl) {
					return { ok: false, error: probe.error || '未找到可连接的 Chrome Gemini 标签页', probe };
				}
				chromeTabWs = probe.geminiTab.webSocketDebuggerUrl;
				chromeTabUrl = probe.geminiTab.url || '';
			}

			const res = await this._dispatchMentorTurn({
				mode,
				opts,
				mCfg,
				netCfg,
				systemPrompt,
				history: [{ role: 'user', text: bootstrapPrompt }],
				webPrompt: bootstrapPrompt,
				chromeTabWs,
				signal
			});
			if (!res?.ok) {
				return {
					ok: false,
					status: res?.status || 'failed',
					error: res?.message || res?.error || '发送前置引导失败',
					prompt: bootstrapPrompt
				};
			}
			const ackText = String(res.text || '').trim();
			if (isMentorRefusal(ackText)) {
				const errTip = mode === 'chrome_cdp'
					? 'Gemini 网页当前对话触发了能力/安全拦截（若该标签页此前拒答过，模型容易延续拒答）。请在 Chrome 中点击「发起新对话」开启全新空白标签页，或切换为「跳过引导」直接开聊。'
					: '模型返回能力/安全提示，建议在陪练工坊将引导模式设为「跳过引导」直接开聊，或精简自定义补充词。';
				return {
					ok: false,
					status: 'refused',
					error: errTip,
					ackText,
					prompt: bootstrapPrompt
				};
			}
			const convKey = mode === 'chrome_cdp' ? conversationKeyOfChromeTab(chromeTabUrl) : '';
			const guideStats = this._recordGuided(convKey);
			return {
				ok: true,
				status: 'guided',
				mode,
				convKey,
				prompt: bootstrapPrompt,
				ackText,
				guideStats
			};
		} finally {
			this.running = false;
			this.abortController = null;
		}
	}

	async runSession(opts = {}) {
		if (this.running) {
			return { ok: false, error: '已有陪练会话正在运行中，请等待完成或先停止' };
		}
		const cfg = this.getConfig?.() ?? {};
		const mCfg = cfg.mentor ?? {};
		const netCfg = cfg.network ?? {};
		const mode = ['gemini_api', 'claude_api', 'openai_compat', 'chrome_cdp'].includes(opts.mode || mCfg.mode)
			? (opts.mode || mCfg.mode)
			: 'gemini_api';

		const requestedTurns = Number(opts.turns ?? (mode === 'chrome_cdp' ? mCfg.chromeMaxTurns : mCfg.defaultTurns) ?? 4);
		const maxTurns = mode === 'chrome_cdp'
			? Math.max(2, Math.min(6, Math.floor(requestedTurns || 4)))
			: Math.max(2, Math.min(8, Math.floor(requestedTurns || 5)));

		const topicRaw = String(opts.topic ?? '').trim();
		const topic = topicRaw || MENTOR_TOPICS[Math.floor(Math.random() * MENTOR_TOPICS.length)];
		const personaName = String(cfg.persona?.name || '小鱼').trim();
		const includePersona = mode !== 'chrome_cdp' || (opts.includePersonaInWebGuide ?? mCfg.includePersonaInWebGuide) === true;
		const personaSummary = includePersona ? summarizePersonaForMentor(cfg.persona || {}) : '';
		const customGuidePrompt = String(opts.customGuidePrompt ?? mCfg.customGuidePrompt ?? '').trim();
		const guideMode = ['first_n', 'always', 'off'].includes(opts.guideMode ?? mCfg.guideMode)
			? (opts.guideMode ?? mCfg.guideMode)
			: 'first_n';
		const guideFirstSessions = Math.max(1, Math.min(20, Math.floor(Number(opts.guideFirstSessions ?? mCfg.guideFirstSessions ?? 3) || 3)));
		const mentorSystemPrompt = buildMentorSystemPrompt({
			topic,
			companionName: personaName,
			personaSummary,
			customGuidePrompt
		});

		const sessionId = `mentor-${Date.now().toString(36)}`;
		const sessionRecord = {
			id: sessionId,
			mode,
			topic,
			targetTurns: maxTurns,
			startedAt: this.now(),
			finishedAt: 0,
			status: 'running',
			bootstrap: {
				needed: false,
				sent: false,
				skippedReason: '',
				prompt: '',
				ackText: ''
			},
			turns: [],
			addedSamples: 0,
			addedExemplars: 0,
			error: ''
		};

		this.running = true;
		this.currentSession = sessionRecord;
		this.abortController = new AbortController();
		const { signal } = this.abortController;

		try {
			let chromeTabWs = '';
			let chromeTabUrl = '';
			if (mode === 'chrome_cdp') {
				const probe = await this.probeChrome(opts.chromePort ?? mCfg.chromePort);
				if (!probe.ok || !probe.geminiTab?.webSocketDebuggerUrl) {
					sessionRecord.status = 'failed';
					sessionRecord.error = probe.error || '未找到可连接的 Chrome Gemini 标签页';
					sessionRecord.finishedAt = this.now();
					this._saveSessionRecord(sessionRecord);
					return { ok: false, error: sessionRecord.error, probe, session: sessionRecord };
				}
				chromeTabWs = probe.geminiTab.webSocketDebuggerUrl;
				chromeTabUrl = probe.geminiTab.url || '';
			}

			const mentorHistory = []; // { role: 'user' | 'model', text }
			const chatLog = []; // { speaker, text }

			// Phase 0：陪练前置提示词引导（建立人设语境与反八股约束；引导回复绝不收割进学习样本）
			const guideCheck = this.shouldSendBootstrap({
				mode,
				guideMode,
				guideFirstSessions,
				chromeTabUrl,
				hasCustomGuide: Boolean(customGuidePrompt),
				includePersona: mode !== 'chrome_cdp' ? true : includePersona
			});
			sessionRecord.bootstrap.needed = Boolean(guideCheck.needed);
			if (guideCheck.needed) {
				const bootstrapPrompt = buildMentorBootstrapPrompt({
					topic,
					companionName: personaName,
					personaSummary,
					customGuidePrompt,
					forWeb: mode === 'chrome_cdp'
				});
				sessionRecord.bootstrap.prompt = bootstrapPrompt;
				if (mode !== 'chrome_cdp') {
					mentorHistory.push({ role: 'user', text: bootstrapPrompt });
				}
				const guideRes = await this._dispatchMentorTurn({
					mode,
					opts,
					mCfg,
					netCfg,
					systemPrompt: mentorSystemPrompt,
					history: mentorHistory,
					webPrompt: bootstrapPrompt,
					chromeTabWs,
					signal
				});
				if (!guideRes?.ok) {
					if (guideRes?.status === 'human_intervention_required') {
						sessionRecord.status = 'paused_human_required';
						sessionRecord.error = guideRes.message || '检测到登录或人机验证，请人工接管';
						sessionRecord.finishedAt = this.now();
						this._saveSessionRecord(sessionRecord);
						return { ok: false, status: 'human_intervention_required', error: sessionRecord.error, session: sessionRecord };
					}
					sessionRecord.status = 'failed';
					sessionRecord.error = guideRes?.error || '前置引导提示词发送失败';
					sessionRecord.finishedAt = this.now();
					this._saveSessionRecord(sessionRecord);
					return { ok: false, status: 'failed', error: sessionRecord.error, session: sessionRecord };
				}
				const ackText = String(guideRes.text || '').trim();
				sessionRecord.bootstrap.ackText = ackText;
				if (isMentorRefusal(ackText)) {
					if (mode === 'chrome_cdp') {
						// 网页版同会话一旦拒答会连环拒绝任何后续消息，必须立刻止损退出，防止在同一标签页刷屏报错
						sessionRecord.bootstrap.sent = false;
						sessionRecord.bootstrap.refusedFallback = true;
						sessionRecord.status = 'refused';
						sessionRecord.error = 'Gemini 网页当前对话已触发策略锁定（同会话继续发任何消息都会连环拒答）。请点击 Chrome Gemini 左上角「发起新对话」开启空白会话后重试，或改用 Gemini 官方 API。';
						sessionRecord.finishedAt = this.now();
						this._saveSessionRecord(sessionRecord);
						return { ok: false, status: 'refused', error: sessionRecord.error, session: sessionRecord };
					}
					// API 模式可干净回退历史并直聊日常话题
					mentorHistory.pop();
					sessionRecord.bootstrap.sent = false;
					sessionRecord.bootstrap.refusedFallback = true;
					sessionRecord.bootstrap.skippedReason = 'refusal_fallback';
				} else {
					sessionRecord.bootstrap.sent = true;
					if (mode !== 'chrome_cdp') {
						mentorHistory.push({ role: 'model', text: ackText || '好呀，来聊' });
					} else {
						this._recordGuided(guideCheck.convKey);
					}
				}
				if (mode === 'chrome_cdp') {
					const minSec = Math.max(8, Number(opts.chromeDelayMinSec ?? mCfg.chromeDelayMinSec ?? 15));
					const maxSec = Math.max(minSec, Number(opts.chromeDelayMaxSec ?? mCfg.chromeDelayMaxSec ?? 28));
					const waitMs = Math.round((minSec + Math.random() * (maxSec - minSec)) * 1000);
					await this.sleep(waitMs, signal);
				}
			} else {
				sessionRecord.bootstrap.skippedReason = guideCheck.reason || 'skipped';
			}

			let turnRefusalRetries = 0;
			let lastCompanionText = '';
			for (let idx = 0; idx < maxTurns; idx++) {
				if (signal.aborted) {
					sessionRecord.status = 'stopped';
					sessionRecord.error = '已手动停止陪练';
					break;
				}

				if (idx > 0 && mode === 'chrome_cdp') {
					const minSec = Math.max(8, Number(opts.chromeDelayMinSec ?? mCfg.chromeDelayMinSec ?? 15));
					const maxSec = Math.max(minSec, Number(opts.chromeDelayMaxSec ?? mCfg.chromeDelayMaxSec ?? 28));
					const waitMs = Math.round((minSec + Math.random() * (maxSec - minSec)) * 1000);
					await this.sleep(waitMs, signal);
				}

				let promptToMentor = idx === 0
					? (sessionRecord.bootstrap.sent
						? (mode === 'chrome_cdp' && sessionRecord.bootstrap.ackText && !sessionRecord.bootstrap.ackText.includes('好呀，来聊')
							? `哈哈对，我也觉得挺离谱的。说到「${topic}」这事，你后面还听过啥更有意思或更无语的见闻吗？`
							: pickTopicOpener(topic))
						: pickTopicOpener(topic))
					: (lastCompanionText || pickTopicOpener(topic));

				let turnMentorRes = null;
				while (true) {
					if (mode !== 'chrome_cdp') {
						mentorHistory.push({ role: 'user', text: promptToMentor });
					}
					const mentorRes = await this._dispatchMentorTurn({
						mode,
						opts,
						mCfg,
						netCfg,
						systemPrompt: mentorSystemPrompt,
						history: mentorHistory,
						webPrompt: promptToMentor,
						chromeTabWs,
						signal
					});
					if (!mentorRes?.ok) {
						turnMentorRes = mentorRes;
						break;
					}
					const candidateText = String(mentorRes.text || '').trim();
					if (!isMentorRefusal(candidateText)) {
						turnMentorRes = mentorRes;
						break;
					}
					if (mode === 'chrome_cdp') {
						// 网页版绝不在已触发拒答的会话里继续重试，避免连续报错污染对话历史
						turnMentorRes = { ok: false, status: 'refused', error: candidateText };
						break;
					}
					mentorHistory.pop();
					if (turnRefusalRetries < 1) {
						turnRefusalRetries += 1;
						promptToMentor = pickTopicOpener(topic);
						continue;
					}
					turnMentorRes = { ok: false, status: 'refused', error: candidateText };
					break;
				}

				if (!turnMentorRes?.ok) {
					if (turnMentorRes?.status === 'human_intervention_required') {
						sessionRecord.status = 'paused_human_required';
						sessionRecord.error = turnMentorRes.message || '检测到登录或人机验证，请人工接管';
						break;
					}
					if (turnMentorRes?.status === 'refused') {
						sessionRecord.status = sessionRecord.turns.length > 0 ? 'completed' : 'refused';
						sessionRecord.error = mode === 'chrome_cdp'
							? 'Gemini 网页持续返回能力/安全拒答（可能受当前标签页旧对话影响）。请在 Chrome 点击「发起新对话」开启空白标签页，或设为「跳过引导」后再试。'
							: '高拟人模型连续返回能力/安全拒答，已安全中止以避免污染学习样本，请改用「跳过引导」或更换纯生活话题。';
						break;
					}
					sessionRecord.status = 'failed';
					sessionRecord.error = turnMentorRes?.error || '高拟人模型响应失败';
					break;
				}

				const mentorText = String(turnMentorRes.text || '').trim();
				mentorHistory.push({ role: 'model', text: mentorText });
				chatLog.push({ speaker: '高拟人陪练', text: mentorText });

				const companionText = await this._generateCompanionReply({
					topic,
					history: chatLog,
					mentorUtterance: mentorText,
					signal
				});
				if (companionText) {
					lastCompanionText = companionText;
					chatLog.push({ speaker: personaName, text: companionText });
				} else {
					lastCompanionText = '';
				}

				const mentorSlop = scoreSlop(mentorText, { scene: 'casual_chat', userLength: 16 });
				const companionSlop = scoreSlop(companionText, { scene: 'casual_chat', userLength: [...mentorText].length });
				sessionRecord.turns.push({
					turn: idx + 1,
					mentorText,
					companionText,
					mentorSlop: mentorSlop.score,
					companionSlop: companionSlop.score
				});
			}

			if (sessionRecord.status === 'running') {
				sessionRecord.status = 'completed';
			}
			const harvest = this._harvestMentorSamples(sessionRecord.turns, {
				mode,
				topic,
				saveToExemplars: mCfg.saveCleanExemplars !== false
			});
			sessionRecord.addedSamples = harvest.addedSamples;
			sessionRecord.addedExemplars = harvest.addedExemplars;
			sessionRecord.finishedAt = this.now();
			this._saveSessionRecord(sessionRecord);

			if (sessionRecord.status === 'paused_human_required') {
				return {
					ok: false,
					status: 'human_intervention_required',
					error: sessionRecord.error,
					harvest,
					session: sessionRecord
				};
			}
			if ((sessionRecord.status === 'failed' || sessionRecord.status === 'refused') && sessionRecord.turns.length === 0) {
				return {
					ok: false,
					status: sessionRecord.status,
					error: sessionRecord.error,
					harvest,
					session: sessionRecord
				};
			}

			return {
				ok: true,
				status: sessionRecord.status,
				harvest,
				session: sessionRecord
			};
		} catch (err) {
			sessionRecord.status = signal.aborted ? 'stopped' : 'failed';
			sessionRecord.error = String(err instanceof Error ? err.message : err);
			sessionRecord.finishedAt = this.now();
			this._saveSessionRecord(sessionRecord);
			return { ok: false, status: sessionRecord.status, error: sessionRecord.error, session: sessionRecord };
		} finally {
			this.running = false;
			this.abortController = null;
			this.currentSession = null;
		}
	}
}
