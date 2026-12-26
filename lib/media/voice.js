/**
 * voice.js —— 本地语音 (9881 Qwen3-TTS 0显存网关 + 9882 SenseVoiceSmall STT) 与多服务商兼容 + ComfyUI 显存互让。
 */
import { getKv, setKv } from '../memory/db.js';
import { dateKeyOf } from '../models/router.js';
import { downloadInboundMedia } from '../channels/media-fetch.js';
import { buildExpressiveTtsDirective, formatVocalCuePrefix, parseSenseVoiceTags } from './paralinguistic.js';
import { extractLipSyncEnvelope } from './audio-envelope.js';

const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const UNHEARD = '【语音（暂时听不了）】';

const EMOJI_CODE_RE = /\[([\u4e00-\u9fa5A-Za-z0-9]{1,8})\]/g;
const PLACEHOLDER_RE = /[\[【](?:图片|图|表情|表情包|动画表情|附件|文件|视频|语音消息|图片消息)[\]】]/g;
const SINGLE_CHAR_EMOJI = new Set(['嗨']);

function looksLikeCitation(inner) {
	return /^\d+$/.test(inner) ||
		/^[A-Za-z]{1,2}\d*$/.test(inner) ||
		(inner.length === 1 && !SINGLE_CHAR_EMOJI.has(inner));
}

/** 语音合成前清洗：剥除 [语音]、[图片] 占位与方括号表情码，保留 [1]、[注] 引用标记。 */
export function stripForSpeech(text) {
	const removed = [];
	let t = String(text ?? '');
	if (!t) return { text: '', removed };
	t = t.replace(PLACEHOLDER_RE, (m) => {
		removed.push(m);
		return '';
	});
	t = t.replace(EMOJI_CODE_RE, (m, inner) => {
		if (inner === '语音') {
			removed.push(m);
			return '';
		}
		if (looksLikeCitation(inner)) return m;
		removed.push(m);
		return '';
	});
	t = t.replace(/[*_`~#>]/g, '');
	t = t.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '').replace(/^[ \t]+/gm, '');
	t = t.replace(/\n{3,}/g, '\n\n').trim();
	return { text: t, removed };
}

export function scrubSecrets(text, ...known) {
	let out = String(text ?? '');
	for (const k of known) {
		const s = String(k ?? '');
		if (s.length < 8) continue;
		out = out.split(s).join(`${s.slice(0, 4)}***${s.slice(-4)}`);
	}
	out = out.replace(/\b(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]{6,}/g, '$1***');
	out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1***');
	return out;
}

export function mediaTypeOfAudio(bytes) {
	if (!bytes || bytes.length < 4) return 'application/octet-stream';
	if (bytes.subarray(0, 3).toString('latin1') === 'ID3') return 'audio/mpeg';
	if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF') return 'audio/wav';
	if (bytes.subarray(0, 4).toString('latin1') === 'OggS') return 'audio/ogg';
	if (bytes.length >= 10 && bytes.subarray(0, 10).toString('latin1').includes('SILK')) return 'audio/silk';
	if (bytes.length >= 6 && bytes.subarray(0, 6).toString('latin1') === '#!AMR\n') return 'audio/amr';
	return 'application/octet-stream';
}

/**
 * 标准 PCM WAV 公共出口归一化：
 * 1. 修正流式 WAV 常见的 RIFF / data 占位长度（如 0xFFFFFFFF）；
 * 2. 若距下一个整秒差额 > 30ms，补静音帧到整秒，避免 QQ 客户端播放尾音被截断。
 * 非 PCM WAV 或其他格式原样零拷贝返回。
 */
export function normalizeWavForQq(bytes) {
	if (!bytes || bytes.length < 44) return bytes;
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	if (buf.subarray(0, 4).toString('latin1') !== 'RIFF' || buf.subarray(8, 12).toString('latin1') !== 'WAVE') {
		return bytes;
	}
	let audioFormat = 0;
	let byteRate = 0;
	let blockAlign = 0;
	let bitsPerSample = 16;
	let dataOffset = -1;
	let declaredDataSize = 0;
	let offset = 12;
	while (offset + 8 <= buf.length) {
		const chunkId = buf.subarray(offset, offset + 4).toString('latin1');
		const chunkSize = buf.readUInt32LE(offset + 4);
		if (chunkId === 'fmt ' && offset + 24 <= buf.length) {
			audioFormat = buf.readUInt16LE(offset + 8);
			byteRate = buf.readUInt32LE(offset + 16);
			blockAlign = buf.readUInt16LE(offset + 20);
			bitsPerSample = buf.readUInt16LE(offset + 22);
		} else if (chunkId === 'data') {
			dataOffset = offset + 8;
			declaredDataSize = chunkSize;
			break;
		}
		// 防御流式 0xFFFFFFFF 越界导致死循环
		if (chunkSize >= 0x7fffffff || offset + 8 + chunkSize > buf.length) break;
		offset += 8 + chunkSize + (chunkSize & 1);
	}
	if (audioFormat !== 1 || byteRate <= 0 || blockAlign <= 0 || dataOffset < 0) return bytes;
	const rawActual = Math.max(0, buf.length - dataOffset);
	const actualDataSize = rawActual - (rawActual % blockAlign);
	const durationMs = (actualDataSize / byteRate) * 1000;
	const remMs = durationMs % 1000;
	const padMs = remMs > 0 ? (1000 - remMs) : 0;
	let padBytes = 0;
	if (padMs > 30) {
		const wanted = Math.ceil(((padMs / 1000) * byteRate) / blockAlign) * blockAlign;
		if (dataOffset + actualDataSize + wanted <= MAX_AUDIO_BYTES) {
			padBytes = wanted;
		}
	}
	const declaredRiff = buf.readUInt32LE(4);
	if (padBytes === 0 && declaredDataSize === actualDataSize && declaredRiff === buf.length - 8) {
		return bytes;
	}
	const out = Buffer.alloc(dataOffset + actualDataSize + padBytes, bitsPerSample === 8 ? 0x80 : 0);
	buf.copy(out, 0, 0, dataOffset + actualDataSize);
	out.writeUInt32LE(out.length - 8, 4);
	out.writeUInt32LE(actualDataSize + padBytes, dataOffset - 4);
	return out;
}

const EXT_BY_MIME = {
	'audio/mpeg': 'mp3',
	'audio/wav': 'wav',
	'audio/ogg': 'ogg',
	'audio/silk': 'silk',
	'audio/amr': 'amr'
};

export class VoiceManager {
	constructor({ db, getConfig, fetchImpl = globalThis.fetch, eventBus = null, log = () => {} }) {
		this.db = db;
		this.getConfig = getConfig;
		this.fetchImpl = fetchImpl;
		this.eventBus = eventBus;
		this.log = log;
		this.lastError = '';
		this.currentAffectContext = null;
	}

	setCurrentAffectContext(ctx = null) {
		this.currentAffectContext = ctx && typeof ctx === 'object' ? { ...ctx, at: Date.now() } : null;
	}

	cfg() {
		const v = this.getConfig?.()?.media?.voice ?? {};
		const num = (x, d, lo, hi) => {
			const n = Number(x);
			return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d;
		};
		return {
			enabled: v.enabled !== false,
			ttsBaseURL: String(v.ttsBaseURL || 'http://127.0.0.1:9881').replace(/\/+$/, ''),
			sttBaseURL: String(v.sttBaseURL || 'http://127.0.0.1:9882').replace(/\/+$/, ''),
			ttsApiKey: String(v.ttsApiKey ?? 'local'),
			sttApiKey: String(v.sttApiKey ?? 'local'),
			ttsEngine: ['auto', 'openai', 'cosyvoice3', 'indextts2'].includes(v.ttsEngine) ? v.ttsEngine : 'auto',
			ttsModel: String(v.ttsModel || 'qwen3-tts-0.6b'),
			ttsVoice: String(v.ttsVoice || 'dayu'),
			sttModel: String(v.sttModel || 'SenseVoiceSmall'),
			paralinguisticEnabled: v.paralinguisticEnabled !== false,
			speak: ['never', 'mirror', 'sometimes'].includes(v.speak) ? v.speak : 'sometimes',
			maxChars: num(v.maxChars, 80, 10, 240),
			ttsPerDay: num(v.ttsPerDay, 60, 0, 500),
			sttPerDay: num(v.sttPerDay, 200, 0, 2000),
			timeoutSec: num(v.timeoutSec, 120, 5, 300),
			comfyFreeUrl: `${String(this.getConfig?.()?.media?.comfy?.baseURL || 'http://127.0.0.1:8188').replace(/\/+$/, '')}/free`
		};
	}

	readyFor(kind = 'tts') {
		const c = this.cfg();
		if (!c.enabled) return false;
		return kind === 'tts' ? Boolean(c.ttsBaseURL) : Boolean(c.sttBaseURL);
	}

	quotaLeft(kind) {
		const c = this.cfg();
		const day = dateKeyOf();
		const used = getKv(this.db, `voice.count.${day}`, {}) ?? {};
		return (kind === 'tts' ? c.ttsPerDay : c.sttPerDay) - (Number(used[kind]) || 0);
	}

	incrementCount(kind) {
		const day = dateKeyOf();
		const used = getKv(this.db, `voice.count.${day}`, {}) ?? {};
		used[kind] = (Number(used[kind]) || 0) + 1;
		setKv(this.db, `voice.count.${day}`, used);
	}

	async probeHealth() {
		const c = this.cfg();
		const out = { tts: { ok: false, baseURL: c.ttsBaseURL }, stt: { ok: false, baseURL: c.sttBaseURL } };
		const probeOne = async (baseURL, timeoutMs) => {
			const urls = [`${baseURL}/health`];
			if (/\/v1$/i.test(baseURL)) {
				urls.push(`${baseURL.replace(/\/v1$/i, '')}/health`);
			}
			let lastErr = '';
			for (const u of urls) {
				try {
					const r = await this.fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs) });
					const data = await r.json().catch(() => null);
					if (r.ok) return { ok: true, status: r.status, baseURL, info: data };
					lastErr = `HTTP ${r.status}`;
				} catch (err) {
					lastErr = String(err?.cause?.code || err?.message || err);
				}
			}
			return { ok: false, baseURL, error: lastErr || 'unreachable' };
		};
		out.tts = await probeOne(c.ttsBaseURL, 2000);
		out.stt = await probeOne(c.sttBaseURL, 1500);
		return out;
	}

	async bestEffortFreeComfy(c) {
		if (!c.comfyFreeUrl) return;
		try {
			await this.fetchImpl(c.comfyFreeUrl, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ unload_models: true, free_memory: true }),
				signal: AbortSignal.timeout(1500)
			});
		} catch { /* ComfyUI 未运行直接忽略 */ }
	}

	async synthesize(text, { truncate = false, emitLipSync = true, affectState = null, scene = '', period = '', instructText = '' } = {}) {
		let cleaned = stripForSpeech(text).text;
		if (!cleaned || !this.readyFor('tts')) return null;
		const c = this.cfg();
		if ([...cleaned].length > c.maxChars) {
			if (!truncate) {
				this.lastError = `语音文本过长 (${[...cleaned].length} > ${c.maxChars})`;
				return null;
			}
			const sliced = [...cleaned].slice(0, c.maxChars).join('');
			const cutIdx = Math.max(sliced.lastIndexOf('。'), sliced.lastIndexOf('！'), sliced.lastIndexOf('？'), sliced.lastIndexOf('，'), sliced.lastIndexOf(' '));
			cleaned = (cutIdx >= Math.floor(c.maxChars * 0.4) ? sliced.slice(0, cutIdx) : sliced).trim();
			if (!cleaned) return null;
		}
		if (this.quotaLeft('tts') <= 0) {
			this.lastError = '今日语音合成次数已达上限';
			return null;
		}
		const affCtx = (!affectState && !scene && this.currentAffectContext && Date.now() - (this.currentAffectContext.at || 0) <= 60_000)
			? this.currentAffectContext
			: { affectState, scene, period };
		const expressive = c.paralinguisticEnabled
			? buildExpressiveTtsDirective({
				affectState: affCtx.affectState,
				scene: affCtx.scene,
				period: affCtx.period,
				ttsEngine: c.ttsEngine,
				instructText
			})
			: {};
		// 生图 -> 语音切换前尽力释放 8188 显存
		await this.bestEffortFreeComfy(c);
		try {
			const urls = [`${c.ttsBaseURL}/audio/speech`];
			if (!/\/v1$/i.test(c.ttsBaseURL)) {
				urls.push(`${c.ttsBaseURL}/v1/audio/speech`);
			}
			let res = null;
			for (let idx = 0; idx < urls.length; idx++) {
				res = await this.fetchImpl(urls[idx], {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						...(c.ttsApiKey ? { authorization: `Bearer ${c.ttsApiKey}` } : {})
					},
					body: JSON.stringify({
						model: c.ttsModel,
						input: cleaned,
						voice: c.ttsVoice,
						response_format: 'mp3',
						...expressive
					}),
					signal: AbortSignal.timeout(c.timeoutSec * 1000)
				});
				if (res.status === 404 && idx + 1 < urls.length) continue;
				break;
			}
			if (!res || !res.ok) {
				const errText = res ? await res.text().catch(() => '') : '';
				throw new Error(`HTTP ${res?.status ?? 0}: ${scrubSecrets(errText.slice(0, 140), c.ttsApiKey)}`);
			}
			const rawBytes = Buffer.from(await res.arrayBuffer());
			if (rawBytes.length === 0 || rawBytes.length > MAX_AUDIO_BYTES) {
				throw new Error(`音频字节异常 (${rawBytes.length})`);
			}
			const bytes = normalizeWavForQq(rawBytes);
			this.incrementCount('tts');
			this.lastError = '';
			if (emitLipSync && this.eventBus && this.getConfig?.()?.embodiment?.lipsyncEnabled !== false) {
				try {
					const env = extractLipSyncEnvelope({ bytes, text: cleaned });
					if (env.frameCount > 0) {
						this.eventBus.emit('lipsync', {
							source: env.source,
							hopMs: env.hopMs,
							durationMs: env.durationMs,
							frames: env.frames
						});
					}
				} catch { /* ignore */ }
			}
			return bytes;
		} catch (err) {
			this.lastError = `合成语音失败: ${scrubSecrets(String(err?.message ?? err), c.ttsApiKey)}`;
			this.log('warn', `[fish-core][voice] ${this.lastError}`);
			return null;
		}
	}

	async transcribeRich(bytes) {
		if (!this.readyFor('stt') || !bytes || bytes.length === 0 || bytes.length > MAX_AUDIO_BYTES) return null;
		const c = this.cfg();
		if (this.quotaLeft('stt') <= 0) {
			this.lastError = '今日语音识别次数已达上限';
			return null;
		}
		const mime = mediaTypeOfAudio(bytes);
		const ext = EXT_BY_MIME[mime] ?? 'mp3';
		try {
			const urls = [`${c.sttBaseURL}/audio/transcriptions`];
			if (!/\/v1$/i.test(c.sttBaseURL)) {
				urls.push(`${c.sttBaseURL}/v1/audio/transcriptions`);
			}
			let res = null;
			for (let idx = 0; idx < urls.length; idx++) {
				const form = new FormData();
				form.append('model', c.sttModel);
				form.append('file', new Blob([bytes], { type: mime }), `voice.${ext}`);
				res = await this.fetchImpl(urls[idx], {
					method: 'POST',
					headers: c.sttApiKey ? { authorization: `Bearer ${c.sttApiKey}` } : {},
					body: form,
					signal: AbortSignal.timeout(c.timeoutSec * 1000)
				});
				if (res.status === 404 && idx + 1 < urls.length) continue;
				break;
			}
			if (!res || !res.ok) {
				const errText = res ? await res.text().catch(() => '') : '';
				throw new Error(`HTTP ${res?.status ?? 0}: ${scrubSecrets(errText.slice(0, 140), c.sttApiKey)}`);
			}
			const json = await res.json();
			const parsed = parseSenseVoiceTags(String(json?.text ?? ''));
			this.incrementCount('stt');
			this.lastError = '';
			if (!parsed.cleanText) return null;
			return { ...parsed, text: parsed.cleanText.slice(0, 500) };
		} catch (err) {
			this.lastError = `听语音失败: ${scrubSecrets(String(err?.message ?? err), c.sttApiKey)}`;
			this.log('warn', `[fish-core][voice] ${this.lastError}`);
			return null;
		}
	}

	async transcribe(bytes, { includeCue = true } = {}) {
		const rich = await this.transcribeRich(bytes);
		if (!rich) return null;
		const c = this.cfg();
		if (includeCue && c.paralinguisticEnabled) {
			const prefix = formatVocalCuePrefix(rich);
			if (prefix) return `${prefix}${rich.text}`.slice(0, 560);
		}
		return rich.text;
	}

	async fetchQqRecord(channel, rec = {}) {
		const res = await downloadInboundMedia(rec, {
			channel,
			kind: 'record',
			networkCfg: this.getConfig?.()?.network ?? {},
			maxBytes: MAX_AUDIO_BYTES,
			timeoutMs: 12_000
		});
		if (res.ok && res.bytes) return res.bytes;
		return null;
	}

	state() {
		const c = this.cfg();
		return {
			enabled: c.enabled,
			ttsBaseURL: c.ttsBaseURL,
			sttBaseURL: c.sttBaseURL,
			ttsEngine: c.ttsEngine,
			ttsModel: c.ttsModel,
			ttsVoice: c.ttsVoice,
			sttModel: c.sttModel,
			paralinguisticEnabled: c.paralinguisticEnabled,
			speak: c.speak,
			maxChars: c.maxChars,
			ttsLeft: Math.max(0, this.quotaLeft('tts')),
			sttLeft: Math.max(0, this.quotaLeft('stt')),
			lastError: this.lastError
		};
	}
}
