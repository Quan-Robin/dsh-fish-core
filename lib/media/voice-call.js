/**
 * voice-call.js —— 浏览器全双工/实时语音通话舱核心控制器（A10）：
 * - 上行：接收浏览器 VAD 切分音频或文本试测，经 SenseVoice 副语言解析识别情绪/叹气/嘴硬；
 * - 下行：调度对话回复并按情感指令合成语音，自动向 SoulEventBus 广播 lipsync 包络与说话状态；
 * - 打断 (Barge-In)：支持客户端检测到用户插话时立即中止当前播放并切换 listening 态。
 */
import { extractLipSyncEnvelope } from './audio-envelope.js';
import { formatVocalCuePrefix, parseSenseVoiceTags } from './paralinguistic.js';

const MAX_CALL_AUDIO_BYTES = 8 * 1024 * 1024;

function fallbackVoiceReply({ transcript = '', parsed = null, personaName = '小鱼' } = {}) {
	const clean = String(transcript || '').trim();
	if (!clean) {
		return { replyText: '嗯？我在听着呢，信号好像有点轻～', emotion: 'calm', moodPct: 62, scene: 'casual' };
	}
	if (parsed?.hasMismatch) {
		return {
			replyText: '嘴上说着没事，声音听起来却有点闷闷的呀，怎么了，跟我说说？',
			emotion: 'warm',
			moodPct: 60,
			scene: 'emotional_support'
		};
	}
	if (parsed?.emotion === 'SAD' || parsed?.events?.includes('Sigh')) {
		return {
			replyText: '听你刚才那声叹气有点心疼……累了的话先歇一会儿，我陪着你。',
			emotion: 'warm',
			moodPct: 60,
			scene: 'emotional_support'
		};
	}
	if (/[?？]$/.test(clean) || /吗|怎么|为什么/.test(clean)) {
		return {
			replyText: `${personaName}收到啦，关于「${clean.slice(0, 18)}」，咱们按最舒服的那边选就好！`,
			emotion: 'happy',
			moodPct: 72,
			scene: 'casual'
		};
	}
	return {
		replyText: `嗯嗯我听清啦，${clean.slice(0, 20)}嘛，接着往下说～`,
		emotion: 'happy',
		moodPct: 70,
		scene: 'casual'
	};
}

export class VoiceCallController {
	constructor({
		voiceManager = null,
		soulBus = null,
		getConfig = () => ({}),
		replyHandler = null,
		now = () => Date.now(),
		log = () => {}
	} = {}) {
		this.voiceManager = voiceManager;
		this.soulBus = soulBus;
		this.getConfig = getConfig;
		this.replyHandler = replyHandler;
		this.now = now;
		this.log = log;

		this.turnCount = 0;
		this.activeTurns = new Map();
		this.latestSequence = new Map();
		this.bargeInCount = 0;
		this.lastTurnAt = 0;
		this.lastLatencyMs = 0;
		this.lastTranscript = '';
		this.lastReply = '';
		this.lastEmotion = 'calm';
		this.lastError = '';
	}

	_cfg() {
		const c = this.getConfig?.() ?? {};
		const vc = c.voiceCall ?? {};
		return {
			enabled: vc.enabled !== false,
			vadThreshold: Math.max(0.005, Math.min(0.4, Number(vc.vadThreshold) || 0.035)),
			bargeInEnabled: vc.bargeInEnabled !== false,
			autoSpeakReply: vc.autoSpeakReply !== false,
			personaName: String(c.persona?.name || '小鱼')
		};
	}

	// 页面按同一序列编号发送、打断和挂断。迟到的旧打断不能取消紧接着的一句。
	_claim(channelId, callId, sequence, interrupt = false) {
		const channel = String(channelId || 'dsh:voice-call');
		const client = String(callId || '').slice(0, 96);
		const key = JSON.stringify([channel, client]);
		if (client && Number.isSafeInteger(sequence)) {
			if (sequence <= (this.latestSequence.get(key) || 0)) return null;
			this.latestSequence.delete(key);
			this.latestSequence.set(key, sequence);
			if (this.latestSequence.size > 128) this.latestSequence.delete(this.latestSequence.keys().next().value);
		}
		const active = this.activeTurns.get(channel);
		if (interrupt && client && active && active.callId !== client) return null;
		const token = { channel, callId: client, sequence };
		this.activeTurns.set(channel, token);
		return token;
	}

	async handleCallTurn(args = {}) {
		const token = this._claim(args.channelId, args.callId, args.sequence);
		const cancelled = { ok: false, cancelled: true, error: '本轮语音已打断' };
		if (!token) return cancelled;
		const current = () => this.activeTurns.get(token.channel) === token && this._cfg().enabled;
		try {
			return await this._runTurn(args, token, current, cancelled);
		} catch (err) {
			if (!current()) return cancelled;
			throw err;
		} finally {
			if (this.activeTurns.get(token.channel) === token) this.activeTurns.delete(token.channel);
		}
	}

	async _runTurn({
		audioBase64 = '',
		textOverride = '',
		ownerId = 'user:master',
		channelId = 'dsh:voice-call',
		synthesizeReply = true
	}, token, current, cancelled) {
		const startedAt = this.now();
		const cfg = this._cfg();
		if (!cfg.enabled) {
			return { ok: false, error: '语音通话舱功能已在配置中关闭' };
		}

		let parsed = null;
		let transcript = String(textOverride || '').trim();
		let sttUsed = false;

		if (audioBase64) {
			const cleanB64 = String(audioBase64).replace(/^data:[^;]+;base64,/i, '');
			const bytes = Buffer.from(cleanB64, 'base64');
			if (bytes.length === 0 || bytes.length > MAX_CALL_AUDIO_BYTES) {
				return { ok: false, error: `音频体积无效 (${bytes.length} bytes)` };
			}
			if (typeof this.voiceManager?.transcribeRich === 'function' && this.voiceManager?.readyFor?.('stt')) {
				parsed = await this.voiceManager.transcribeRich(bytes);
				if (!current()) return cancelled;
				sttUsed = true;
				transcript = String(parsed?.cleanText || '').trim();
			}
		}

		if (!parsed && transcript) {
			parsed = parseSenseVoiceTags(transcript);
			transcript = parsed.cleanText || transcript;
		}
		if (!transcript) {
			return { ok: false, error: this.voiceManager?.lastError || '未识别到有效语音内容' };
		}

		const vocalPrefix = parsed ? formatVocalCuePrefix(parsed) : '';
		const promptText = vocalPrefix ? `${vocalPrefix}${transcript}` : transcript;

		this.soulBus?.emit?.('phase', {
			phase: 'thinking',
			...token,
			ownerId
		});

		let replyObj = null;
		if (typeof this.replyHandler === 'function') {
			try {
				replyObj = await this.replyHandler({
					transcript,
					promptText,
					parsed,
					ownerId,
					channelId,
					current
				});
			} catch (err) {
				if (!current()) return cancelled;
				this.lastError = String(err?.message || err).slice(0, 120);
				this.log('warn', `[fish-core][voice-call] replyHandler 异常，回退本地兜底: ${this.lastError}`);
			}
		}
		if (!current()) {
			replyObj?.finish?.(true);
			return cancelled;
		}
		if (!replyObj || !String(replyObj.replyText || '').trim()) {
			replyObj?.finish?.(true);
			replyObj = fallbackVoiceReply({ transcript, parsed, personaName: cfg.personaName });
		}

		const replyText = String(replyObj.replyText || '').trim();
		const emotion = String(replyObj.emotion || 'warm');
		const moodPct = Number.isFinite(Number(replyObj.moodPct)) ? Number(replyObj.moodPct) : 68;
		const scene = String(replyObj.scene || 'casual');

		let audioOutB64 = '';
		let audioMime = 'audio/mpeg';
		let lipsync = null;
		let completed = false;
		try {
			if (synthesizeReply && cfg.autoSpeakReply && typeof this.voiceManager?.synthesize === 'function' && this.voiceManager?.readyFor?.('tts')) {
				// 由本层在最终时序检查后统一广播，不让合成器抢先驱动口型。
				const audioBytes = await this.voiceManager.synthesize(replyText, {
					truncate: true, emitLipSync: false, affectState: { emotion }, scene
				});
				if (!current()) return cancelled;
				if (audioBytes?.length) {
					audioOutB64 = audioBytes.toString('base64');
					audioMime = audioBytes.subarray(0, 4).toString('latin1') === 'RIFF' ? 'audio/wav' : 'audio/mpeg';
					lipsync = extractLipSyncEnvelope({ bytes: audioBytes, text: replyText });
				}
			}
			lipsync ??= extractLipSyncEnvelope({ text: replyText });
			completed = true;
		} finally {
			replyObj.finish?.(!completed);
		}
		this.soulBus?.emit?.('reply', { ...token, phase: 'speaking', text: replyText, emotion, moodPct });
		if (lipsync.frameCount > 0 && this.getConfig()?.embodiment?.lipsyncEnabled !== false) {
			this.soulBus?.emit?.('lipsync', { ...token, source: lipsync.source, hopMs: lipsync.hopMs,
				durationMs: lipsync.durationMs, frames: lipsync.frames });
		}

		const endedAt = this.now();
		this.turnCount += 1;
		this.lastTurnAt = endedAt;
		this.lastLatencyMs = Math.max(0, endedAt - startedAt);
		this.lastTranscript = transcript.slice(0, 140);
		this.lastReply = replyText.slice(0, 140);
		this.lastEmotion = emotion;
		this.lastError = '';

		return {
			ok: true,
			sttUsed,
			transcript,
			paralinguistic: parsed,
			replyText,
			emotion,
			moodPct,
			scene,
			audioBase64: audioOutB64,
			audioMime,
			lipsync,
			latencyMs: this.lastLatencyMs
		};
	}

	recordBargeIn({ reason = 'user_speech', channelId = 'dsh:voice-call', callId = '', sequence } = {}) {
		const token = this._claim(channelId, callId, sequence, true);
		if (!token) return { ok: true, stale: true, bargeInCount: this.bargeInCount };
		this.activeTurns.delete(token.channel);
		if (!['hangup', 'pagehide'].includes(reason)) this.bargeInCount += 1;
		const evt = this.soulBus?.emit?.('phase', {
			phase: 'listening',
			interrupted: true,
			reason: String(reason || 'user_speech').slice(0, 48),
			...token
		}) ?? null;
		return {
			ok: true,
			bargeInCount: this.bargeInCount,
			event: evt
		};
	}

	status() {
		const cfg = this._cfg();
		return {
			ok: true,
			enabled: cfg.enabled,
			vadThreshold: cfg.vadThreshold,
			bargeInEnabled: cfg.bargeInEnabled,
			autoSpeakReply: cfg.autoSpeakReply,
			ttsReady: Boolean(this.voiceManager?.readyFor?.('tts')),
			sttReady: Boolean(this.voiceManager?.readyFor?.('stt')),
			turnCount: this.turnCount,
			bargeInCount: this.bargeInCount,
			lastTurnAt: this.lastTurnAt,
			lastLatencyMs: this.lastLatencyMs,
			lastTranscript: this.lastTranscript,
			lastReply: this.lastReply,
			lastEmotion: this.lastEmotion,
			lastError: this.lastError
		};
	}
}
