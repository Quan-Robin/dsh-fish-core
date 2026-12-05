import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	buildSidecarProxyEnv,
	downloadInboundMedia,
	isAllowedFakeIpHost,
	isFakeIpV4,
	isPrivateOrBlockedIp,
	mediaTypeOf,
	parseProxyUrl
} from '../lib/channels/media-fetch.js';

const PNG_1X1_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

test('Fake-IP SSRF guard allows 198.18.0.0/15 only when explicitly permitted for QQ media domains while blocking LAN/loopback', () => {
	assert.equal(isFakeIpV4('198.18.0.10'), true);
	assert.equal(isFakeIpV4('198.19.255.1'), true);
	assert.equal(isFakeIpV4('198.20.0.1'), false);

	assert.equal(isPrivateOrBlockedIp('198.18.0.10', { allowFakeIp: false }), true);
	assert.equal(isPrivateOrBlockedIp('198.18.0.10', { allowFakeIp: true }), false);

	assert.equal(isPrivateOrBlockedIp('127.0.0.1', { allowFakeIp: true }), true);
	assert.equal(isPrivateOrBlockedIp('10.0.0.1', { allowFakeIp: true }), true);
	assert.equal(isPrivateOrBlockedIp('192.168.1.10', { allowFakeIp: true }), true);
	assert.equal(isPrivateOrBlockedIp('172.16.5.2', { allowFakeIp: true }), true);
	assert.equal(isPrivateOrBlockedIp('::1', { allowFakeIp: true }), true);

	assert.equal(isAllowedFakeIpHost('gchat.qpic.cn'), true);
	assert.equal(isAllowedFakeIpHost('multimedia.nt.qq.com.cn'), true);
	assert.equal(isAllowedFakeIpHost('example.com'), false);
});

test('buildSidecarProxyEnv preserves NO_PROXY for loopback & QQ CDN and strips leaked proxy vars by default', () => {
	const polluted = {
		HTTP_PROXY: 'http://127.0.0.1:7890',
		HTTPS_PROXY: 'http://127.0.0.1:7890',
		http_proxy: 'http://127.0.0.1:7890',
		NO_PROXY: 'corp.internal'
	};
	const clean = buildSidecarProxyEnv(polluted, { bypassQqMediaProxy: true });
	assert.equal(clean.HTTP_PROXY, undefined);
	assert.equal(clean.HTTPS_PROXY, undefined);
	assert.equal(clean.http_proxy, undefined);
	assert.ok(clean.NO_PROXY.includes('127.0.0.1'));
	assert.ok(clean.NO_PROXY.includes('.qpic.cn'));
	assert.ok(clean.NO_PROXY.includes('corp.internal'));

	const custom = buildSidecarProxyEnv(polluted, {
		bypassQqMediaProxy: false,
		proxyMode: 'custom',
		proxyUrl: 'http://127.0.0.1:7897'
	});
	assert.equal(custom.HTTP_PROXY, 'http://127.0.0.1:7897');
	assert.equal(custom.HTTPS_PROXY, 'http://127.0.0.1:7897');
	assert.ok(custom.no_proxy.includes('.qq.com.cn'));

	assert.equal(parseProxyUrl('127.0.0.1:7890')?.port, 7890);
});

test('downloadInboundMedia supports base64://, local files, OneBot get_image, and HTTP proxy port tunneling', async () => {
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-media-test-'));
	let proxyServer = null;

	try {
		// 1. base64:// inline
		const b64Res = await downloadInboundMedia({ file: `base64://${PNG_1X1_B64}` });
		assert.equal(b64Res.ok, true);
		assert.equal(b64Res.via, 'inline_base64');
		assert.equal(b64Res.mediaType, 'image/png');
		assert.equal(mediaTypeOf(b64Res.bytes), 'image/png');

		// 2. Local file path
		const localPng = join(tmpDir, 'sticker.png');
		const pngBuf = Buffer.from(PNG_1X1_B64, 'base64');
		writeFileSync(localPng, pngBuf);
		const fileRes = await downloadInboundMedia({ file: localPng });
		assert.equal(fileRes.ok, true);
		assert.equal(fileRes.via, 'local_file');
		assert.equal(fileRes.bytes.length, pngBuf.length);

		// 3. OneBot get_image fallback
		let calledAction = '';
		const obRes = await downloadInboundMedia({ file: 'ABC123.png' }, {
			channel: {
				async call(action) {
					calledAction = action;
					return { base64: PNG_1X1_B64 };
				}
			}
		});
		assert.equal(calledAction, 'get_image');
		assert.equal(obRes.ok, true);
		assert.equal(obRes.mediaType, 'image/png');

		// 4. Local mock HTTP proxy forwarding for custom VPN port mode
		let proxiedUrl = '';
		proxyServer = http.createServer((req, res) => {
			proxiedUrl = req.url;
			res.writeHead(200, { 'content-type': 'image/png' });
			res.end(pngBuf);
		});
		await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
		const proxyPort = proxyServer.address().port;

		const viaProxyRes = await downloadInboundMedia(
			{ url: 'http://93.184.216.34/test-sticker.png' },
			{
				networkCfg: {
					proxyMode: 'custom',
					proxyUrl: `http://127.0.0.1:${proxyPort}`,
					bypassQqMediaProxy: false
				}
			}
		);
		assert.equal(viaProxyRes.ok, true);
		assert.equal(viaProxyRes.via, 'proxy');
		assert.equal(proxiedUrl, 'http://93.184.216.34/test-sticker.png');
		assert.equal(viaProxyRes.bytes.length, pngBuf.length);
	} finally {
		if (proxyServer) await new Promise((resolve) => proxyServer.close(resolve));
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
