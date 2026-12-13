/**
 * audio-envelope.js —— 语音口型同步 (Lip-Sync) 能量包络提取器：
 * 1. 对 WAV/PCM16 字节流直接计算真实 RMS 振幅包络 [0..1]；
 * 2. 对压缩音频 (MP3/OGG/Opus) 使用确定性中文韵律估计口型节奏曲线，供 Live2D / VTubeStudio / 挂件驱动 MouthOpenY。
 */

const PAUSE_STRONG_RE = /[。！？!?…\n]/;
const PAUSE_LIGHT_RE = /[，,、；;：:\s]/;

export function extractWavRmsEnvelope(bytes, { hopMs = 50, maxFrames = 320 } = {}) {
	if (!bytes || bytes.length < 44) return null;
	const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
	if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
		return null;
	}

	let offset = 12;
	let audioFormat = 0;
	let numChannels = 1;
	let sampleRate = 0;
	let bitsPerSample = 0;
	let dataStart = -1;
	let dataSize = 0;

	while (offset + 8 <= buf.length) {
		const chunkId = buf.toString('ascii', offset, offset + 4);
		const chunkSize = buf.readUInt32LE(offset + 4);
		const bodyStart = offset + 8;
		if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 16 <= buf.length) {
			audioFormat = buf.readUInt16LE(bodyStart);
			numChannels = Math.max(1, buf.readUInt16LE(bodyStart + 2));
			sampleRate = buf.readUInt32LE(bodyStart + 4);
			bitsPerSample = buf.readUInt16LE(bodyStart + 14);
		} else if (chunkId === 'data') {
			dataStart = bodyStart;
			dataSize = Math.min(chunkSize, buf.length - bodyStart);
			break;
		}
		const next = bodyStart + chunkSize + (chunkSize % 2);
		if (next <= offset) break;
		offset = next;
	}

	if (audioFormat !== 1 || bitsPerSample !== 16 || sampleRate <= 0 || dataStart < 0 || dataSize < 2) {
		return null;
	}

	const bytesPerFrame = numChannels * 2;
	const totalSamples = Math.floor(dataSize / bytesPerFrame);
	const hopSamples = Math.max(1, Math.floor((sampleRate * hopMs) / 1000));
	const rawFrames = [];

	for (let s = 0; s < totalSamples && rawFrames.length < maxFrames; s += hopSamples) {
		const end = Math.min(totalSamples, s + hopSamples);
		let sumSq = 0;
		let count = 0;
		for (let i = s; i < end; i++) {
			const pos = dataStart + i * bytesPerFrame;
			if (pos + 2 > buf.length) break;
			const v = buf.readInt16LE(pos) / 32768;
			sumSq += v * v;
			count += 1;
		}
		const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
		rawFrames.push(rms);
	}

	const maxRms = rawFrames.reduce((m, x) => (x > m ? x : m), 0);
	const scale = maxRms > 0.02 ? 1 / maxRms : 1;
	const frames = rawFrames.map((r) => Number(Math.min(1, Math.max(0, r * scale)).toFixed(3)));
	const durationMs = Math.round((totalSamples / sampleRate) * 1000);
	return {
		source: 'wav_rms',
		hopMs,
		durationMs,
		frameCount: frames.length,
		peak: Number(maxRms.toFixed(3)),
		frames
	};
}

export function estimateTextProsodyEnvelope(text = '', { hopMs = 50, charsPerSec = 4.4, maxFrames = 320 } = {}) {
	const chars = [...String(text ?? '').trim()];
	if (chars.length === 0) {
		return { source: 'text_prosody', hopMs, durationMs: 0, frameCount: 0, peak: 0, frames: [] };
	}
	const stepSec = Math.max(0.02, hopMs / 1000);
	const framesPerChar = Math.max(2, Math.round(1 / (charsPerSec * stepSec)));
	const frames = [];

	for (let idx = 0; idx < chars.length && frames.length < maxFrames; idx++) {
		const ch = chars[idx];
		if (PAUSE_STRONG_RE.test(ch)) {
			for (let j = 0; j < Math.max(2, framesPerChar - 1) && frames.length < maxFrames; j++) frames.push(0.03);
			continue;
		}
		if (PAUSE_LIGHT_RE.test(ch)) {
			for (let j = 0; j < 2 && frames.length < maxFrames; j++) frames.push(0.08);
			continue;
		}
		const ampBase = 0.56 + ((idx * 37) % 30) / 100;
		for (let j = 0; j < framesPerChar && frames.length < maxFrames; j++) {
			const wave = Math.sin(((j + 0.5) / framesPerChar) * Math.PI);
			frames.push(Number(Math.min(1, Math.max(0.12, ampBase * wave)).toFixed(3)));
		}
	}
	if (frames.length > 0 && frames[frames.length - 1] > 0.08) {
		frames.push(0.05);
	}
	const peak = frames.reduce((m, x) => (x > m ? x : m), 0);
	return {
		source: 'text_prosody',
		hopMs,
		durationMs: frames.length * hopMs,
		frameCount: frames.length,
		peak: Number(peak.toFixed(3)),
		frames
	};
}

export function extractLipSyncEnvelope({ bytes = null, text = '', hopMs = 50 } = {}) {
	const wav = extractWavRmsEnvelope(bytes, { hopMs });
	if (wav && wav.frameCount > 0) return wav;
	return estimateTextProsodyEnvelope(text, { hopMs });
}
