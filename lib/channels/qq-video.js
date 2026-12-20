/** QQ 的短视频不是 DSH 的图片附件。只为本轮已准入的消息生成有序、无声的 JPEG。 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeBase64Data, fetchUrlDirectOrProxy } from './media-fetch.js';

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PIXELS = 4096 * 2160;
let active = 0;

// 不复用图片的本地路径兜底。只接受协议发来的内联内容、QQ 媒体链接或资源标识。
async function loadBytes(item, { channel, networkCfg, signal }) {
	const options = { qqOnly: true, maxBytes: MAX_BYTES, timeoutMs: 8000, networkCfg, signal };
	const read = async data => {
		for (const value of [data?.base64, data?.url, data?.file]) {
			if (typeof value !== 'string' || !value) continue;
			const inline = decodeBase64Data(value === data.base64 && !/^(data:|base64:)/i.test(value) ? `base64://${value}` : value, MAX_BYTES);
			if (inline) return inline;
			if (/^https?:\/\//i.test(value)) return fetchUrlDirectOrProxy(value, options);
		}
		return null;
	};
	const direct = await read(item);
	if (direct?.ok || (direct && direct.reason !== 'download') || typeof channel?.call !== 'function' || signal.aborted) return direct;
	const id = String(item.resourceId || item.fileId || item.file || '');
	// 协议 ID 仅回传给桥接端。OneBot 的 file_id 可包含 Base64 的 /，
	// 但缺 ID 时的 file 可能是本地路径，只允许短文件名兜底。
	if (!id || id.length > 2048 || /[\x00-\x1f]/.test(id)) return null;
	if (!item.resourceId && !item.fileId && (!/^[\w+=-][\w.+=-]{0,511}$/.test(id) || id.includes('..'))) return null;
	const result = item.resourceId
		? await channel.call('get_resource_temp_url', { resource_id: id }, 2500)
		: await channel.call('get_file', { file_id: id }, 2500);
	if (signal.aborted || !result) return null;
	return read({ url: result.temp_url || result.url, file: result.file, base64: result.base64 });
}

function run(bin, fd, args, signal, maxOutput) {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const child = spawn(bin, ['-v', 'error', '-max_alloc', '67108864', '-protocol_whitelist', 'fd', ...args], {
			stdio: [fd, 'pipe', 'ignore'], windowsHide: true, signal, killSignal: 'SIGKILL'
		});
		const chunks = [];
		let size = 0;
		child.on('error', reject);
		child.stdout.on('error', () => child.kill('SIGKILL'));
		child.stdout.on('data', chunk => {
			size += chunk.length;
			if (size > maxOutput) child.kill('SIGKILL');
			else chunks.push(chunk);
		});
		child.on('close', code => {
			if (code !== 0 || !size || size > maxOutput || signal.aborted) reject(new Error('decode'));
			else resolve(Buffer.concat(chunks));
		});
	});
}

/** 两个独立的可寻址只读句柄兼容索引在末尾的 MP4。写入任何内容前先解除临时名，
 * 子进程仅继承 stdin，无权通过媒体中的 URL、路径或播放列表再打开其他输入。 */
export async function sampleVideoFrames(bytes, signal = AbortSignal.timeout(9000)) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 16 || bytes.length > MAX_BYTES) return [];
	const format = bytes.toString('ascii', 4, 8) === 'ftyp' ? 'mov' : bytes.readUInt32BE(0) === 0x1a45dfa3 ? 'matroska' : '';
	if (!format) return [];
	const file = join(tmpdir(), `fish-clip-${randomUUID()}`);
	const writer = await open(file, 'wx', 0o600);
	let probe, decoder;
	try {
		try {
			probe = await open(file, 'r');
			decoder = await open(file, 'r');
		} finally { await unlink(file); }
		await writer.writeFile(bytes, { signal });
		const input = ['-f', format, '-fd', '0', '-i', 'fd:'];
		const meta = JSON.parse(await run('ffprobe', probe.fd, [
			...input, '-select_streams', 'V:0', '-show_entries', 'stream=width,height,duration:format=duration', '-of', 'json'
		], signal, 8192));
		const stream = meta.streams?.[0];
		const duration = Number(stream?.duration) || Number(meta.format?.duration);
		if (!stream || !(duration >= 0.1 && duration <= 180) || !(stream.width * stream.height <= MAX_PIXELS)) return [];
		const data = await run('ffmpeg', decoder.fd, [
			'-nostdin', '-threads', '1', '-filter_threads', '1', '-max_pixels', String(MAX_PIXELS), ...input,
			'-map', '0:V:0', '-an', '-sn', '-dn', '-vf', `setpts=PTS-STARTPTS,fps=${3 / duration},scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease`,
			'-frames:v', '3', '-threads', '1', '-q:v', '4', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'
		], signal, 2 * 1024 * 1024);
		const frames = [];
		const end = Buffer.from([0xff, 0xd9]);
		for (let start = 0; start < data.length && frames.length < 3;) {
			const pos = data.indexOf(end, start);
			if (pos < 0 || data.readUInt16BE(start) !== 0xffd8) return [];
			frames.push(data.subarray(start, pos + 2));
			start = pos + 2;
		}
		return frames;
	} finally {
		await Promise.all([writer.close(), probe?.close(), decoder?.close()]);
	}
}

export async function readQqVideo(item, { channel, networkCfg, signal, decode = sampleVideoFrames } = {}) {
	if (active >= 2) return { frames: [], reason: 'busy' };
	active++;
	const deadline = AbortSignal.timeout(16000);
	const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
	try {
		stop.throwIfAborted();
		const media = await loadBytes(item, { channel, networkCfg, signal: stop });
		if (!media?.ok) return { frames: [], reason: media?.reason || 'no_source' };
		stop.throwIfAborted();
		const frames = await decode(media.bytes, AbortSignal.any([stop, AbortSignal.timeout(9000)]));
		return frames.length ? { frames } : { frames: [], reason: 'unsupported' };
	} catch (err) {
		return { frames: [], reason: err?.code === 'ENOENT' ? 'decoder_unavailable' : stop.aborted ? 'cancelled' : 'decode_failed' };
	} finally { active--; }
}
