/**
 * media-fetch.js —— VPN / 代理端口适配、Clash Fake-IP 放行与 QQ 入站图片/表情包/语音多路径下载。
 *
 * 解决开启 Clash/Mihomo/v2rayN/系统代理后常见三类问题：
 * 1. Clash Fake-IP 将 qpic.cn / qq.com.cn 解析为 198.18.0.0/15，被常规私网保护误拒；
 * 2. 代理环境变量（HTTP_PROXY/HTTPS_PROXY）误劫持 127.0.0.1 本地侧车，或导致直连 QQ CDN 握手异常；
 * 3. 弱网/代理下需要自动回退直连 / HTTP 旧链 / HTTP Proxy CONNECT 隧道。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { lookup as dnsLookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024;
export const COMMON_PROXY_PORTS = Object.freeze([7890, 7897, 7891, 10809, 10808, 1081, 20171, 2080]);
export const FAKE_IP_QQ_HOSTS = Object.freeze([
	/(^|\.)qpic\.cn$/i,
	/(^|\.)qq\.com\.cn$/i,
	/(^|\.)qq\.com$/i,
	/(^|\.)gtimg\.cn$/i,
	/(^|\.)myqcloud\.com$/i
]);

const DEFAULT_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1', '.qpic.cn', '.qq.com', '.qq.com.cn', '.gtimg.cn'];
let proxyDetectCache = { ts: 0, value: null };

export function isFakeIpV4(ip) {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip ?? '').trim());
	if (!m) return false;
	const a = Number(m[1]);
	const b = Number(m[2]);
	return a === 198 && (b === 18 || b === 19);
}

export function isAllowedFakeIpHost(hostname) {
	const h = String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
	if (!h) return false;
	return FAKE_IP_QQ_HOSTS.some((re) => re.test(h));
}

export function isPrivateOrBlockedIp(ip, { allowFakeIp = false } = {}) {
	const raw = String(ip ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
	if (!raw) return true;

	const mappedV4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(mappedV4);
	if (m) {
		const a = Number(m[1]);
		const b = Number(m[2]);
		const c = Number(m[3]);
		const d = Number(m[4]);
		if (a > 255 || b > 255 || c > 255 || d > 255) return true;
		if (a === 198 && (b === 18 || b === 19)) {
			return !allowFakeIp;
		}
		if (a === 0 || a === 10 || a === 127) return true;
		if (a === 169 && b === 254) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 192 && b === 168) return true;
		if (a === 100 && b >= 64 && b <= 127) return true;
		if (a >= 224) return true;
		return false;
	}

	if (raw === '::1' || raw === '::') return true;
	if (raw.startsWith('fe80:') || raw.startsWith('fc') || raw.startsWith('fd') || raw.startsWith('ff')) return true;
	return false;
}

export function mediaTypeOf(buf) {
	if (!buf || buf.length < 4) return 'image/jpeg';
	if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
	if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
	if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45) {
		return 'image/webp';
	}
	if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
	if (buf.subarray(0, 3).toString('latin1') === 'ID3') return 'audio/mpeg';
	if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio/mpeg';
	if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF') return 'audio/wav';
	if (buf.subarray(0, 4).toString('latin1') === 'OggS') return 'audio/ogg';
	if (buf.length >= 10 && buf.subarray(0, 10).toString('latin1').includes('SILK')) return 'audio/silk';
	if (buf.length >= 6 && buf.subarray(0, 6).toString('latin1') === '#!AMR\n') return 'audio/amr';
	return 'image/jpeg';
}

export function parseProxyUrl(raw) {
	const s = String(raw ?? '').trim();
	if (!s) return null;
	const normalized = /^[a-z]+:\/\//i.test(s) ? s : `http://${s}`;
	try {
		const u = new URL(normalized);
		if (!u.hostname || !u.port) return null;
		const port = Number(u.port);
		if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
		return {
			url: u.toString().replace(/\/+$/, ''),
			protocol: u.protocol.toLowerCase(),
			hostname: u.hostname,
			port,
			authHeader: (u.username || u.password)
				? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
				: ''
		};
	} catch {
		return null;
	}
}

function execFileText(cmd, args, timeout = 2000) {
	return new Promise((resolve) => {
		try {
			execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => {
				if (err) return resolve('');
				resolve(String(stdout || ''));
			});
		} catch {
			resolve('');
		}
	});
}

function probeLocalTcpPort(port, host = '127.0.0.1', timeoutMs = 240) {
	return new Promise((resolve) => {
		const sock = net.connect({ host, port });
		let done = false;
		const finish = (ok) => {
			if (done) return;
			done = true;
			try { sock.destroy(); } catch { /* ignore */ }
			resolve(ok);
		};
		sock.setTimeout(timeoutMs, () => finish(false));
		sock.once('connect', () => finish(true));
		sock.once('error', () => finish(false));
	});
}

async function readOsSystemProxy(platform = process.platform) {
	if (platform === 'win32') {
		const out = await execFileText('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
		if (!out) return '';
		const enableM = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
		if (!enableM || parseInt(enableM[1], 16) !== 1) return '';
		const srvM = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
		if (!srvM) return '';
		const raw = srvM[1].trim();
		const httpPart = raw.includes('=')
			? (raw.split(';').find((seg) => /^https?=/i.test(seg.trim()))?.split('=')[1] ?? raw.split(';')[0])
			: raw;
		return parseProxyUrl(httpPart)?.url || '';
	}
	if (platform === 'darwin') {
		const out = await execFileText('scutil', ['--proxy']);
		if (!out) return '';
		if (!/HTTPEnable\s*:\s*1/.test(out)) return '';
		const hostM = /HTTPProxy\s*:\s*(\S+)/.exec(out);
		const portM = /HTTPPort\s*:\s*(\d+)/.exec(out);
		if (hostM && portM) {
			return parseProxyUrl(`http://${hostM[1]}:${portM[1]}`)?.url || '';
		}
	}
	return '';
}

/**
 * 探测当前机器可能生效的 VPN/代理配置（环境变量 / 系统代理 / 常见本地代理端口）。
 */
export async function detectSystemProxy({
	env = process.env,
	platform = process.platform,
	probePorts = true,
	force = false
} = {}) {
	const nowTs = Date.now();
	if (!force && proxyDetectCache.value && nowTs - proxyDetectCache.ts < 60_000) {
		return proxyDetectCache.value;
	}

	const envRaw = String(
		env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || ''
	).trim();
	const envProxy = parseProxyUrl(envRaw)?.url || '';
	const systemProxy = await readOsSystemProxy(platform);

	let activePorts = [];
	if (probePorts) {
		const checks = await Promise.all(
			COMMON_PROXY_PORTS.map(async (p) => ((await probeLocalTcpPort(p)) ? p : 0))
		);
		activePorts = checks.filter((p) => p > 0);
	}

	const portProxy = activePorts.length > 0 ? `http://127.0.0.1:${activePorts[0]}` : '';
	const detectedProxyUrl = envProxy || systemProxy || portProxy;
	const source = envProxy ? 'env' : (systemProxy ? 'system' : (portProxy ? 'port_probe' : 'none'));

	const result = {
		detectedProxyUrl,
		source,
		envProxy,
		systemProxy,
		activePorts,
		scannedAt: nowTs
	};
	proxyDetectCache = { ts: nowTs, value: result };
	return result;
}

/**
 * 为本地边车进程（llama-server / SnowLuma / ComfyUI）构建安全的代理环境变量：
 * 确保 127.0.0.1/localhost 与 QQ CDN 绝不被系统代理误劫持。
 */
export function buildSidecarProxyEnv(baseEnv = process.env, networkCfg = {}) {
	const env = { ...baseEnv };
	const extraNoProxy = Array.isArray(networkCfg?.noProxyHosts) ? networkCfg.noProxyHosts : [];
	const existingNoProxy = String(env.NO_PROXY || env.no_proxy || '')
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	const mergedNoProxy = [...new Set([...existingNoProxy, ...DEFAULT_NO_PROXY_ENTRIES, ...extraNoProxy.map((s) => String(s ?? '').trim()).filter(Boolean)])];
	const noProxyStr = mergedNoProxy.join(',');
	env.NO_PROXY = noProxyStr;
	env.no_proxy = noProxyStr;

	if (networkCfg?.bypassQqMediaProxy !== false) {
		for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
			delete env[k];
		}
	} else if (networkCfg?.proxyMode === 'custom' && networkCfg?.proxyUrl) {
		const parsed = parseProxyUrl(networkCfg.proxyUrl);
		if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
			env.HTTP_PROXY = parsed.url;
			env.http_proxy = parsed.url;
			env.HTTPS_PROXY = parsed.url;
			env.https_proxy = parsed.url;
		}
	}
	return env;
}

async function resolveSafeAddress(hostname, { allowFakeIp = false } = {}) {
	const clean = String(hostname ?? '').replace(/^\[|\]$/g, '');
	if (net.isIP(clean)) {
		if (isPrivateOrBlockedIp(clean, { allowFakeIp })) {
			throw new Error(`blocked_ip:${clean}`);
		}
		return clean;
	}
	const records = await dnsLookup(clean, { all: true });
	if (!Array.isArray(records) || records.length === 0) {
		throw new Error(`dns_empty:${clean}`);
	}
	const firstAllowed = records.find((r) => !isPrivateOrBlockedIp(r.address, { allowFakeIp }));
	if (!firstAllowed) {
		throw new Error(`blocked_dns_ip:${records.map((r) => r.address).join(',')}`);
	}
	return firstAllowed.address;
}

function requestDirectOnce(urlStr, { allowFakeIp = false, maxBytes = DEFAULT_MAX_MEDIA_BYTES, timeoutMs = 15_000, redirects = 3, qqOnly = false, signal } = {}) {
	return new Promise((resolve, reject) => {
		let parsed;
		try {
			parsed = new URL(urlStr);
		} catch (err) {
			return reject(err);
		}
		if (signal?.aborted) return reject(new Error('cancelled'));
		if (qqOnly && (!isAllowedFakeIpHost(parsed.hostname) || parsed.username || parsed.password || parsed.port)) {
			return reject(new Error('invalid_media_host'));
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return reject(new Error(`unsupported_protocol:${parsed.protocol}`));
		}

		const fakeAllowedForHost = allowFakeIp && isAllowedFakeIpHost(parsed.hostname);
		resolveSafeAddress(parsed.hostname, { allowFakeIp: fakeAllowedForHost }).then(() => {
			const mod = parsed.protocol === 'https:' ? https : http;
			const req = mod.request(parsed, {
				method: 'GET',
				agent: false,
				signal, timeout: timeoutMs,
				headers: {
					'user-agent': 'Mozilla/5.0 (compatible; dsh-fish-core/0.1)',
					accept: '*/*'
				}
			}, (res) => {
				const code = Number(res.statusCode || 0);
				if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
					res.resume();
					let nextUrl;
					try { nextUrl = new URL(res.headers.location, parsed).toString(); }
					catch { return reject(new Error('invalid_redirect')); }
					if (qqOnly && parsed.protocol === 'https:' && !nextUrl.startsWith('https:')) return reject(new Error('insecure_redirect'));
					requestDirectOnce(nextUrl, { allowFakeIp, maxBytes, timeoutMs, qqOnly, signal, redirects: redirects - 1 }).then(resolve, reject);
					return;
				}
				if (code < 200 || code >= 300) {
					res.resume();
					return reject(new Error(`http_${code}`));
				}
				const chunks = [];
				let total = 0;
				res.on('data', (c) => {
					total += c.length;
					if (total > maxBytes) {
						res.destroy(new Error('too_large'));
						return;
					}
					chunks.push(c);
				});
				res.on('end', () => {
					const bytes = Buffer.concat(chunks);
					if (bytes.length === 0) return reject(new Error('empty_body'));
					resolve(bytes);
				});
				res.on('error', reject);
			});
			req.on('timeout', () => req.destroy(new Error('timeout')));
			req.on('error', reject);
			req.end();
		}).catch(reject);
	});
}

function requestViaHttpProxyOnce(urlStr, proxyInfo, { maxBytes = DEFAULT_MAX_MEDIA_BYTES, timeoutMs = 15_000, redirects = 3, qqOnly = false, signal } = {}) {
	return new Promise((resolve, reject) => {
		let parsed;
		try {
			parsed = new URL(urlStr);
		} catch (err) {
			return reject(err);
		}
		if (signal?.aborted) return reject(new Error('cancelled'));
		if (qqOnly && (!isAllowedFakeIpHost(parsed.hostname) || parsed.username || parsed.password || parsed.port)) {
			return reject(new Error('invalid_media_host'));
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			return reject(new Error(`unsupported_protocol:${parsed.protocol}`));
		}

		const targetPort = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
		const proxyHeaders = {
			'user-agent': 'Mozilla/5.0 (compatible; dsh-fish-core/0.1)',
			accept: '*/*'
		};
		if (proxyInfo.authHeader) {
			proxyHeaders['proxy-authorization'] = proxyInfo.authHeader;
		}

		const handleHttpRes = (res) => {
			const code = Number(res.statusCode || 0);
			if (code >= 300 && code < 400 && res.headers.location && redirects > 0) {
				res.resume();
				let nextUrl;
				try { nextUrl = new URL(res.headers.location, parsed).toString(); }
				catch { return reject(new Error('invalid_redirect')); }
				if (qqOnly && parsed.protocol === 'https:' && !nextUrl.startsWith('https:')) return reject(new Error('insecure_redirect'));
				requestViaHttpProxyOnce(nextUrl, proxyInfo, { maxBytes, timeoutMs, qqOnly, signal, redirects: redirects - 1 }).then(resolve, reject);
				return;
			}
			if (code < 200 || code >= 300) {
				res.resume();
				return reject(new Error(`proxy_http_${code}`));
			}
			const chunks = [];
			let total = 0;
			res.on('data', (c) => {
				total += c.length;
				if (total > maxBytes) {
					res.destroy(new Error('too_large'));
					return;
				}
				chunks.push(c);
			});
			res.on('end', () => {
				const bytes = Buffer.concat(chunks);
				if (bytes.length === 0) return reject(new Error('empty_body'));
				resolve(bytes);
			});
			res.on('error', reject);
		};

		if (parsed.protocol === 'http:') {
			const req = http.request({
				host: proxyInfo.hostname,
				port: proxyInfo.port,
				method: 'GET',
				path: parsed.toString(),
				agent: false,
				signal, timeout: timeoutMs,
				headers: {
					...proxyHeaders,
					host: parsed.host
				}
			}, handleHttpRes);
			req.on('timeout', () => req.destroy(new Error('proxy_timeout')));
			req.on('error', reject);
			req.end();
			return;
		}

		// HTTPS target via HTTP CONNECT tunnel
		const connectHeaders = { host: `${parsed.hostname}:${targetPort}` };
		if (proxyInfo.authHeader) {
			connectHeaders['proxy-authorization'] = proxyInfo.authHeader;
		}
		const connectReq = http.request({
			host: proxyInfo.hostname,
			port: proxyInfo.port,
			method: 'CONNECT',
			path: `${parsed.hostname}:${targetPort}`,
			agent: false,
			signal, timeout: timeoutMs,
			headers: connectHeaders
		});
		connectReq.once('connect', (connectRes, socket) => {
			if (connectRes.statusCode !== 200) {
				socket.destroy();
				return reject(new Error(`proxy_connect_${connectRes.statusCode}`));
			}
			const tlsSocket = tls.connect({
				socket,
				servername: parsed.hostname
			});
			const req = https.request({
				hostname: parsed.hostname,
				port: targetPort,
				path: `${parsed.pathname}${parsed.search}`,
				method: 'GET',
				agent: false,
				createConnection: () => tlsSocket,
				signal, timeout: timeoutMs,
				headers: {
					'user-agent': 'Mozilla/5.0 (compatible; dsh-fish-core/0.1)',
					accept: '*/*',
					host: parsed.host
				}
			}, handleHttpRes);
			req.on('timeout', () => {
				req.destroy(new Error('proxy_tls_timeout'));
				try { tlsSocket.destroy(); } catch { /* ignore */ }
			});
			req.on('error', (err) => {
				try { tlsSocket.destroy(); } catch { /* ignore */ }
				reject(err);
			});
			req.end();
		});
		connectReq.on('timeout', () => connectReq.destroy(new Error('proxy_connect_timeout')));
		connectReq.on('error', reject);
		connectReq.end();
	});
}

/**
 * 自动在 直连 / QQ CDN HTTPS->HTTP 降级 / HTTP(S)代理隧道 之间完成下载。
 */
export async function fetchUrlDirectOrProxy(urlStr, {
	networkCfg = {},
	qqOnly = false,
	signal,
	maxBytes = DEFAULT_MAX_MEDIA_BYTES,
	timeoutMs = 15_000,
	detectedProxyUrl = ''
} = {}) {
	const rawUrl = String(urlStr ?? '').trim();
	if (!/^https?:\/\//i.test(rawUrl)) {
		return { ok: false, reason: 'invalid_url', error: '非 HTTP(S) URL' };
	}

	const parsedUrl = new URL(rawUrl);
	const isQqHost = isAllowedFakeIpHost(parsedUrl.hostname);
	if (qqOnly && !isQqHost) return { ok: false, reason: 'invalid_media_host' };
	const allowFakeIp = networkCfg?.allowFakeIpForQqMedia !== false;
	const proxyMode = String(networkCfg?.proxyMode || 'auto');
	const bypassQq = networkCfg?.bypassQqMediaProxy !== false;

	let candidateProxyStr = '';
	if (proxyMode === 'custom' && networkCfg?.proxyUrl) {
		candidateProxyStr = String(networkCfg.proxyUrl).trim();
	} else if (proxyMode !== 'direct') {
		candidateProxyStr = String(detectedProxyUrl || '').trim();
		if (!candidateProxyStr) {
			const probed = await detectSystemProxy({ probePorts: false });
			candidateProxyStr = probed.detectedProxyUrl || '';
		}
	}
	const proxyInfo = parseProxyUrl(candidateProxyStr);
	const canUseHttpProxy = Boolean(proxyInfo && (proxyInfo.protocol === 'http:' || proxyInfo.protocol === 'https:'));

	const attempts = [];
	const legacyHttpUrl = (!qqOnly && parsedUrl.protocol === 'https:' && isQqHost) ? `http://${rawUrl.slice('https://'.length)}` : '';

	if (proxyMode === 'custom' && canUseHttpProxy && !(isQqHost && bypassQq)) {
		attempts.push({ via: 'proxy', fn: () => requestViaHttpProxyOnce(rawUrl, proxyInfo, { maxBytes, timeoutMs, qqOnly, signal }) });
		attempts.push({ via: 'direct', fn: () => requestDirectOnce(rawUrl, { allowFakeIp, maxBytes, timeoutMs, qqOnly, signal }) });
		if (legacyHttpUrl) {
			attempts.push({ via: 'direct_http_fallback', fn: () => requestDirectOnce(legacyHttpUrl, { allowFakeIp, maxBytes, timeoutMs, qqOnly, signal }) });
		}
	} else {
		attempts.push({ via: 'direct', fn: () => requestDirectOnce(rawUrl, { allowFakeIp, maxBytes, timeoutMs, qqOnly, signal }) });
		if (legacyHttpUrl) {
			attempts.push({ via: 'direct_http_fallback', fn: () => requestDirectOnce(legacyHttpUrl, { allowFakeIp, maxBytes, timeoutMs, qqOnly, signal }) });
		}
		if (canUseHttpProxy && proxyMode !== 'direct') {
			attempts.push({ via: 'proxy_fallback', fn: () => requestViaHttpProxyOnce(rawUrl, proxyInfo, { maxBytes, timeoutMs, qqOnly, signal }) });
		}
	}

	const errors = [];
	for (const step of attempts) {
		if (signal?.aborted) return { ok: false, reason: 'cancelled' };
		try {
			const bytes = await step.fn();
			return {
				ok: true,
				bytes,
				mediaType: mediaTypeOf(bytes),
				via: step.via
			};
		} catch (err) {
			const msg = String(err?.message ?? err);
			errors.push(`${step.via}:${msg}`);
			if (msg === 'too_large') {
				return { ok: false, reason: 'too-large', error: errors.join(' | ') };
			}
		}
	}
	return { ok: false, reason: 'download', error: errors.join(' | ') };
}

export function decodeBase64Data(val, maxBytes) {
	const raw = String(val ?? '').trim();
	if (!raw) return null;
	const m = /^(?:data:([^;,]*);base64,|base64:\/\/)(.+)$/is.exec(raw);
	const payload = m ? m[2] : '';
	if (!payload) return null;
	if (payload.length > Math.ceil(maxBytes / 3) * 4 + 32) {
		return { ok: false, reason: 'too-large' };
	}
	const bytes = Buffer.from(payload, 'base64');
	if (bytes.length === 0) return null;
	if (bytes.length > maxBytes) return { ok: false, reason: 'too-large' };
	return { ok: true, bytes, mediaType: mediaTypeOf(bytes), via: 'inline_base64' };
}

function readLocalFileData(val, maxBytes) {
	const raw = String(val ?? '').trim();
	if (!raw || /^https?:\/\//i.test(raw) || /^(?:base64:\/\/|data:)/i.test(raw)) return null;
	let p = raw;
	if (raw.startsWith('file://')) {
		try {
			p = fileURLToPath(raw);
		} catch {
			return null;
		}
	}
	try {
		if (!existsSync(p)) return null;
		const st = statSync(p);
		if (!st.isFile() || st.size <= 0) return null;
		if (st.size > maxBytes) return { ok: false, reason: 'too-large' };
		const bytes = readFileSync(p);
		return { ok: true, bytes, mediaType: mediaTypeOf(bytes), via: 'local_file' };
	} catch {
		return null;
	}
}

/**
 * 统一 QQ 入站图片/表情包/语音下载入口：
 * base64 内联 -> 本地路径 -> OneBot get_image/get_record -> 直连(含Fake-IP放行) -> HTTP旧链/代理降级。
 */
export async function downloadInboundMedia(item, {
	channel = null,
	kind = 'image',
	networkCfg = {},
	maxBytes = DEFAULT_MAX_MEDIA_BYTES,
	timeoutMs = 15_000,
	detectedProxyUrl = ''
} = {}) {
	const obj = typeof item === 'string' ? { url: /^https?:/i.test(item) ? item : '', file: item } : (item ?? {});
	const candidates = [obj.base64, obj.url, obj.file].filter((v) => typeof v === 'string' && v.trim() !== '');

	for (const val of candidates) {
		if (val === obj.base64 && !/^(?:data:|base64:\/\/)/i.test(val)) {
			const b = decodeBase64Data(`base64://${val}`, maxBytes);
			if (b) return b;
		}
		const b = decodeBase64Data(val, maxBytes);
		if (b) return b;
	}

	for (const val of candidates) {
		const f = readLocalFileData(val, maxBytes);
		if (f) return f;
	}

	const httpUrls = [...new Set(candidates.filter((v) => /^https?:\/\//i.test(v)))];
	const rawFile = typeof obj.file === 'string' ? obj.file.trim() : '';

	if (rawFile && typeof channel?.call === 'function' && (httpUrls.length === 0 || !/^https?:\/\//i.test(rawFile))) {
		try {
			const action = kind === 'record' ? 'get_record' : 'get_image';
			const payload = kind === 'record' ? { file: rawFile, out_format: 'mp3' } : { file: rawFile };
			const info = await Promise.race([
				channel.call(action, payload),
				new Promise((_, rej) => setTimeout(() => rej(new Error('onebot_timeout')), 2500))
			]);
			if (info && typeof info === 'object') {
				const ob64 = info.base64 ? decodeBase64Data(`base64://${info.base64}`, maxBytes) : decodeBase64Data(info.file, maxBytes);
				if (ob64) return ob64;
				const oFile = readLocalFileData(info.file, maxBytes);
				if (oFile) return oFile;
				if (typeof info.url === 'string' && /^https?:\/\//i.test(info.url) && !httpUrls.includes(info.url)) {
					httpUrls.unshift(info.url);
				}
			}
		} catch { /* fall back to URLs */ }
	}

	let lastErr = '';
	let lastReason = 'download';
	for (const u of httpUrls) {
		const r = await fetchUrlDirectOrProxy(u, { networkCfg, maxBytes, timeoutMs, detectedProxyUrl });
		if (r.ok) return r;
		lastReason = r.reason || 'download';
		lastErr = r.error || '';
	}

	return { ok: false, reason: lastReason, error: lastErr || 'no_usable_media_source' };
}
