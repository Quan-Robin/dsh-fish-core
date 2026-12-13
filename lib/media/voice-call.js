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

	async handleCallTurn({
		audioBase64 = '',
		textOverride = '',
		ownerId = 'user:master',
		channelId = 'dsh:voice-call',
		synthesizeReply = true
	} = {}) {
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
			channel: channelId,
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
					channelId
				});
			} catch (err) {
				this.lastError = String(err?.message || err).slice(0, 120);
				this.log('warn', `[fish-core][voice-call] replyHandler 异常，回退本地兜底: ${this.lastError}`);
			}
		}
		if (!replyObj || !String(replyObj.replyText || '').trim()) {
			replyObj = fallbackVoiceReply({ transcript, parsed, personaName: cfg.personaName });
		}

		const replyText = String(replyObj.replyText || '').trim();
		const emotion = String(replyObj.emotion || 'warm');
		const moodPct = Number.isFinite(Number(replyObj.moodPct)) ? Number(replyObj.moodPct) : 68;
		const scene = String(replyObj.scene || 'casual');

		this.soulBus?.emit?.('reply', {
			phase: 'speaking',
			text: replyText,
			emotion,
			moodPct
		});

		let audioOutB64 = '';
		let audioMime = 'audio/mpeg';
		let lipsync = null;
		if (synthesizeReply && cfg.autoSpeakReply && typeof this.voiceManager?.synthesize === 'function' && this.voiceManager?.readyFor?.('tts')) {
			const audioBytes = await this.voiceManager.synthesize(replyText, {
				truncate: true,
				affectState: { emotion },
				scene
			});
			if (audioBytes && audioBytes.length > 0) {
				audioOutB64 = audioBytes.toString('base64');
				audioMime = audioBytes.subarray(0, 4).toString('latin1') === 'RIFF' ? 'audio/wav' : 'audio/mpeg';
				lipsync = extractLipSyncEnvelope({ bytes: audioBytes, text: replyText });
			}
		}
		if (!lipsync) {
			lipsync = extractLipSyncEnvelope({ text: replyText });
			if (lipsync.frameCount > 0) {
				this.soulBus?.emit?.('lipsync', {
					source: lipsync.source,
					hopMs: lipsync.hopMs,
					durationMs: lipsync.durationMs,
					frames: lipsync.frames
				});
			}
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

	recordBargeIn({ reason = 'user_speech', channelId = 'dsh:voice-call' } = {}) {
		this.bargeInCount += 1;
		const evt = this.soulBus?.emit?.('phase', {
			phase: 'listening',
			interrupted: true,
			reason: String(reason || 'user_speech').slice(0, 48),
			channel: channelId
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
