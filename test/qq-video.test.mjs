import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { normalizeMessageEvent } from '../lib/channels/onebot.js';
import { milkyMessageToOneBotEvent } from '../lib/channels/milky.js';
import { officialDispatchToOneBotEvent } from '../lib/channels/official-qq-bot.js';
import { readQqVideo, sampleVideoFrames } from '../lib/channels/qq-video.js';
import { prepareQqPromptContent, buildQqFollowupMessage } from '../lib/index.js';

const url = 'https://multimedia.nt.qq.com.cn/clip?opaque=fixture';
const base = { post_type: 'message', message_type: 'private', user_id: 200001 };
const inline = Buffer.from('fake inline content').toString('base64');

test('QQ video: OneBot arrays/CQ, Milky and official attachments keep sources out of plain text', () => {
	const events = [
		{ ...base, message: [{ type: 'video', data: { file: 'local.mp4', url } }] },
		{ ...base, message: [], raw_message: `[CQ:video,file=clip.mp4,url=${url}]` },
		milkyMessageToOneBotEvent({ event_type: 'message_receive', data: { peer_id: 200001, segments: [{ type: 'video', data: { temp_url: url } }] } }),
		officialDispatchToOneBotEvent('C2C_MESSAGE_CREATE', { author: { id: '200001' }, attachments: [{ content_type: 'video/mp4', url: url.slice(6) }] })
	];
	for (const event of events) {
		const msg = normalizeMessageEvent(event);
		assert.equal(msg.text, '【视频】');
		assert.equal(msg.videos[0].url, url);
		assert.equal(msg.images.length, 0);
	}
	assert.equal(normalizeMessageEvent({ ...base, message: url }).videos.length, 0);
});

test('QQ video: resolve opaque IDs via the right backend; reject local paths, unknown hosts and invalid bytes', async () => {
	const calls = [];
	const channel = { call: async (action, args) => { calls.push([action, args]); return { base64: inline }; } };
	const decode = async bytes => [bytes];
	for (const item of [{ resourceId: 'milky-123' }, { fileId: 'abcD+7/9xy==' }, { file: `base64://${inline}` }]) {
		const res = await readQqVideo(item, { channel, decode });
		assert.equal(res.frames[0].toString('base64'), inline);
	}
	assert.deepEqual(calls, [['get_resource_temp_url', { resource_id: 'milky-123' }], ['get_file', { file_id: 'abcD+7/9xy==' }]]);
	for (const item of [{ file: import.meta.url }, { fileId: 'a'.repeat(2049) }, { file: 'lib/index.js' }, { url: 'https://example.org/clip.mp4' }, { url: 'http://127.0.0.1/' }]) {
		assert.equal((await readQqVideo(item, { channel, decode })).frames.length, 0);
	}
	assert.equal(calls.length, 2);
	assert.equal((await readQqVideo({ base64: inline })).frames.length, 0);
	assert.deepEqual(await sampleVideoFrames(Buffer.alloc(20 * 1024 * 1024 + 1)), []);
	const rejected = await readQqVideo({ base64: inline }, { decode: async () => { throw Object.assign(new Error(url), { code: 'ENOENT' }); } });
	assert.deepEqual(rejected, { frames: [], reason: 'decoder_unavailable' });
});

test('QQ video: mixed stills share a three-image budget; rejected or missing frames cannot imply visibility', async () => {
	const video = { frames: ['start', 'mid', 'end'].map(s => Buffer.from(s)) };
	const picture = { base64: 'iVBORw0KGgo=' };
	const content = await prepareQqPromptContent({ text: '看看', images: [picture], video });
	assert.deepEqual(content.slice(1).map(v => v.mediaType), ['image/png', 'image/jpeg', 'image/jpeg']);
	assert.deepEqual(content.slice(2).map(v => Buffer.from(v.data, 'base64').toString()), ['start', 'end']);
	assert.match(content[0].text, /末尾 2 张.*没有声音/);
	assert.equal((await prepareQqPromptContent({ images: [picture, picture, picture], video })).length, 4);
	for (const admitPromptContent of [async () => { throw new Error(url); }, async raw => raw.slice(0, 1)]) {
		const logs = [];
		const result = await prepareQqPromptContent({ text: '看看', video, attachments: { admitPromptContent }, log: (...args) => logs.push(args) });
		assert.equal(result.length, 1);
		assert.match(result[0].text, /没有收到可见画面/);
		assert.doesNotMatch(JSON.stringify(logs), /opaque|fixture/);
	}
	const noFrames = await prepareQqPromptContent({ text: '看看', images: [picture], video: { frames: [] } });
	assert.equal(noFrames.length, 2);
	assert.match(noFrames[0].text, /不要猜/);
});

test('QQ video: actual synthetic RGB sequence reaches admitted DSH followup in time order; unsupported runtimes must degrade', async t => {
	const run = (args, input) => spawnSync('ffmpeg', ['-v', 'error', ...args], { input, windowsHide: true, timeout: 10000 });
	const hasFd = ['ffmpeg', 'ffprobe'].every(bin => /\bfd\b/.test(spawnSync(bin, ['-hide_banner', '-protocols'], { windowsHide: true }).stdout?.toString() || ''));
	if (!hasFd) {
		t.diagnostic('No fd-capable FFmpeg on this machine; checked text-only fallback, not live video.');
		const video = await readQqVideo({ base64: Buffer.from('1234ftypinvalid-video').toString('base64') });
		assert.match((await prepareQqPromptContent({ text: '看看', video }))[0].text, /没有收到可见画面/);
		return;
	}
	const colors = ['red', 'lime', 'blue'].map((c, i) => `color=${c}:s=160x90:r=12:d=1[${i}]`).join(';');
	const source = run(['-f', 'lavfi', '-i', `${colors};[0][1][2]concat=n=3:v=1:a=0`, '-c:v', 'mpeg4', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov', 'pipe:1']);
	assert.equal(source.status, 0, source.stderr?.toString());
	const video = await readQqVideo({ file: `base64://${source.stdout.toString('base64')}` });
	assert.equal(video.frames.length, 3, video.reason);
	const colorOrder = [];
	const contentParts = await prepareQqPromptContent({ text: '【视频】', video, attachments: {
		async admitPromptContent(parts) {
			return parts.map((part, i) => {
				if (part.type === 'text') return part;
				const rgb = run(['-i', 'pipe:0', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], Buffer.from(part.data, 'base64')).stdout;
				colorOrder.push(rgb.indexOf(Math.max(...rgb)));
				return { type: 'image', attachment: { attachmentId: `frame-${i}` } };
			});
		}
	} });
	const msg = buildQqFollowupMessage({ contentParts, channelId: 'private:200001' });
	assert.deepEqual(colorOrder, [0, 1, 2]);
	assert.deepEqual(msg.content.slice(1).map(p => p.attachment.attachmentId), ['frame-1', 'frame-2', 'frame-3']);
	assert.match(msg.content[0].text, /末尾 3 张/);
});
