import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDatabase } from '../lib/memory/db.js';
import {
	UsageTracker,
	estimateCostCny,
	isPeakBeijing,
	normalizeUsageTokens,
	resolveModelPricing
} from '../lib/models/router.js';
import { parseSessionEventArgs } from '../lib/index.js';
import { detectPlatform } from '../lib/host/platform.js';
import { inspectEmbeddedSnowluma } from '../lib/channels/embedded-snowluma.js';
import { SidecarSupervisor } from '../lib/runtime/supervisor.js';
import { createRoutesHandler } from '../lib/routes.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';

function startTestServer(deps) {
	const handler = createRoutesHandler(deps);
	const server = http.createServer(async (req, res) => {
		const ok = await handler(req, res, new URL(req.url, 'http://127.0.0.1').pathname);
		if (ok === false || (!res.writableEnded && !ok)) {
			res.writeHead(404);
			res.end('not found');
		}
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
		});
	});
}

test('DeepSeek 2026 Beijing peak/off-peak schedule and split DSH vs OpenAI usage normalization', () => {
	// 工作日高峰（周一 10:00 +08:00）vs 夜间谷价（周一 22:00 +08:00）vs 周末谷价（周六 10:00 +08:00）vs 国庆假期
	assert.equal(isPeakBeijing(Date.parse('2026-12-07T10:00:00+08:00')), true);
	assert.equal(isPeakBeijing(Date.parse('2026-12-07T15:30:00+08:00')), true);
	assert.equal(isPeakBeijing(Date.parse('2026-12-07T13:00:00+08:00')), false);
	assert.equal(isPeakBeijing(Date.parse('2026-12-07T22:00:00+08:00')), false);
	assert.equal(isPeakBeijing(Date.parse('2026-12-05T10:00:00+08:00')), false);
	assert.equal(isPeakBeijing(Date.parse('2026-10-01T10:00:00+08:00')), false);

	const pOff = resolveModelPricing('deepseek-flash', { ts: Date.parse('2026-12-05T10:00:00+08:00') });
	assert.deepEqual({ input: pOff.input, cacheRead: pOff.cacheRead, output: pOff.output, period: pOff.period }, {
		input: 1.0,
		cacheRead: 0.02,
		output: 4.0,
		period: 'off_peak'
	});
	const pPeak = resolveModelPricing('deepseek-v4-pro', { ts: Date.parse('2026-12-07T10:00:00+08:00') });
	assert.deepEqual({ input: pPeak.input, cacheRead: pPeak.cacheRead, output: pPeak.output, period: pPeak.period }, {
		input: 9.0,
		cacheRead: 0.30,
		output: 27.0,
		period: 'peak'
	});

	// DSH 真实分离口径：inputTokens=300（未命中），cacheReadTokens=12000（独立命中），outputTokens=100
	const dshNorm = normalizeUsageTokens({ inputTokens: 300, cacheReadTokens: 12_000, outputTokens: 100 }, { inputExcludesCache: true });
	assert.equal(dshNorm.uncachedInputTokens, 300);
	assert.equal(dshNorm.totalInputTokens, 12_300);
	assert.equal(dshNorm.cacheReadTokens, 12_000);

	// 即使以 'auto' 传入且 cacheRead > inputTokens，也自动正确识别为分离口径
	const autoNorm = normalizeUsageTokens({ inputTokens: 300, cacheReadTokens: 12_000, outputTokens: 100 }, { inputExcludesCache: 'auto' });
	assert.equal(autoNorm.uncachedInputTokens, 300);
	assert.equal(autoNorm.totalInputTokens, 12_300);

	// OpenAI 原生 prompt_tokens=10000 含 cached_tokens=8000：未命中=2000，总输入=10000
	const oaiNorm = normalizeUsageTokens({
		prompt_tokens: 10_000,
		completion_tokens: 200,
		prompt_tokens_details: { cached_tokens: 8_000 }
	});
	assert.equal(oaiNorm.totalInputTokens, 10_000);
	assert.equal(oaiNorm.uncachedInputTokens, 2_000);
	assert.equal(oaiNorm.cacheReadTokens, 8_000);

	const db = openDatabase({ filePath: ':memory:' });
	const fakeNow = Date.parse('2026-12-05T12:00:00+08:00');
	const tracker = new UsageTracker(db, { now: () => fakeNow });
	const cost = tracker.record({
		model: 'deepseek-flash',
		taskType: 'chat',
		usage: { inputTokens: 300, cacheReadTokens: 12_000, outputTokens: 100 },
		inputExcludesCache: true
	});
	// (300 * 1.0 + 12000 * 0.02 + 100 * 4.0) / 1e6 = (300 + 240 + 400) / 1e6 = 0.00094
	assert.equal(cost, 0.00094);
	const sum = tracker.summary();
	assert.equal(sum.totalInputTokens, 12_300);
	assert.equal(sum.uncachedInputTokens, 300);
	assert.equal(sum.totalCacheReadTokens, 12_000);
	assert.equal(sum.cacheHitRate, Number((12_000 / 12_300).toFixed(4)));
	assert.equal(sum.totalCostCny, 0.00094);
	assert.equal(sum.isPeakNow, false);

	// 自定义免费模型价格覆盖
	const freeCost = estimateCostCny({
		model: 'local-qwen-7b',
		inputTokens: 5000,
		outputTokens: 500,
		customPricing: { 'local-qwen': { input: 0, cacheRead: 0, output: 0 } }
	});
	assert.equal(freeCost, 0);

	tracker.resetDay();
	assert.equal(tracker.summary().totalCostCny, 0);
	db.close();
});

test('parseSessionEventArgs supports dual-arg (sessionId, event) DSH hook and single-arg test fixture', () => {
	const dual = parseSessionEventArgs('sess-1', {
		type: 'assistant/message',
		data: { usage: { inputTokens: 200, cacheReadTokens: 8000, outputTokens: 50 } }
	});
	assert.equal(dual.sessionId, 'sess-1');
	assert.equal(dual.event.type, 'assistant/message');
	assert.equal(dual.data.usage.cacheReadTokens, 8000);

	const single = parseSessionEventArgs({
		sessionId: 'sess-2',
		event: { type: 'turn/end', payload: { usage: { inputTokens: 100, outputTokens: 20 } } }
	});
	assert.equal(single.sessionId, 'sess-2');
	assert.equal(single.event.type, 'turn/end');
	assert.equal(single.data.usage.inputTokens, 100);

	const rc5Obj = parseSessionEventArgs({ id: 'sess-rc5' }, {
		type: 'assistant/message',
		data: {
			message: { content: [{ type: 'text', text: '我在呢' }], source: { model: 'deepseek-v4-pro' } },
			usage: { inputTokens: 120, cacheReadTokens: 3200, outputTokens: 18 }
		}
	});
	assert.equal(rc5Obj.sessionId, 'sess-rc5');
	assert.equal(rc5Obj.event.type, 'assistant/message');
	assert.equal(rc5Obj.data.usage.cacheReadTokens, 3200);
});

test('detectPlatform identifies Win / Linux / macOS / Android DSH-GO and SidecarSupervisor is self-contained', async () => {
	const win = detectPlatform({ platform: 'win32', arch: 'x64', env: {} });
	assert.equal(win.id, 'win32');
	assert.equal(win.llamaServerBinName, 'llama-server.exe');
	assert.equal(win.capabilities.localLlamaServer, true);

	const mac = detectPlatform({ platform: 'darwin', arch: 'arm64', env: {} });
	assert.equal(mac.id, 'darwin');
	assert.equal(mac.nativeLibExt, '.dylib');
	assert.equal(mac.capabilities.localLlamaServer, true);

	const linux = detectPlatform({ platform: 'linux', arch: 'x64', env: {} });
	assert.equal(linux.id, 'linux');
	assert.equal(linux.nativeLibExt, '.so');

	const android = detectPlatform({ platform: 'linux', arch: 'arm64', env: { ANDROID_ROOT: '/system', DSH_GO: '1' } });
	assert.equal(android.id, 'android');
	assert.equal(android.isMobile, true);
	assert.equal(android.recommendedVectorMode, 'disabled');
	assert.equal(android.capabilities.pureBm25Fallback, true);
	assert.equal(android.capabilities.localLlamaServer, false);

	const emb = inspectEmbeddedSnowluma();
	assert.equal(emb.patchCount, 8);
	assert.equal(emb.allPatched, true);

	const sup = new SidecarSupervisor({ getConfig: () => DEFAULT_CONFIG });
	const st = sup.status();
	assert.ok(st.platform && st.platform.id);
	assert.equal(st.embedServer.optional, true);

	const db = openDatabase({ filePath: ':memory:' });
	const usage = new UsageTracker(db);
	usage.record({ model: 'deepseek-flash', taskType: 'chat', usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 50 }, inputExcludesCache: true });
	const { server, baseUrl } = await startTestServer({ db, usage, supervisor: sup, getConfig: () => DEFAULT_CONFIG });
	try {
		const resReset = await fetch(`${baseUrl}/usage/reset`, { method: 'POST', body: '{}' }).then((r) => r.json());
		assert.equal(resReset.ok, true);
		assert.equal(usage.summary().totalCostCny, 0);
	} finally {
		server.close();
		db.close();
	}
});
