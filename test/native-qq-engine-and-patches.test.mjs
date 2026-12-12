import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { SNOWLUMA_PATCHES, applyPatchesToDir } from '../lib/channels/snowluma-patches.js';
import { OneBotForwardWsChannel } from '../lib/channels/onebot-forward-ws.js';
import { SidecarSupervisor } from '../lib/runtime/supervisor.js';
import { detectRepetitionLoop, runSlopGate, scoreSlop } from '../lib/expression/slop-gate.js';
import { buildStaticPersona } from '../lib/scene/compiler.js';
import { DialoguePipeline, SleepTimeConsolidator } from '../lib/dialogue/pipeline.js';
import { addMemory } from '../lib/memory/store.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { sha256Hex } from '../lib/host/adapter.js';
import { QQ_ACTION_CATALOG, QqCapabilityClient, QzoneGuard } from '../lib/channels/qq-capabilities.js';
import { buildForwardNode, buildJsonSegment, normalizeMessageEvent, segmentsToText } from '../lib/channels/onebot.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { Outbox } from '../lib/channels/outbox.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('Embedded SnowLuma files are completely removed while native OneBotForwardWsChannel and standalone 8 patches remain', () => {
	for (const removed of [
		'lib/channels/embedded-snowluma.js',
		'scripts/build-embedded-snowluma.mjs',
		'lib/channels/snowluma.js',
		'lib/channels/snowluma-token.js'
	]) {
		assert.equal(existsSync(join(REPO_ROOT, removed)), false, `${removed} should be removed`);
	}

	assert.equal(SNOWLUMA_PATCHES.length, 8);
	assert.equal(typeof applyPatchesToDir, 'function');
	assert.equal(typeof OneBotForwardWsChannel, 'function');

	const sup = new SidecarSupervisor({ getConfig: () => DEFAULT_CONFIG });
	const st = sup.status();
	assert.equal(st.snowluma, undefined);
	assert.equal(st.patches.standalone, true);
	assert.equal(st.patches.count, 8);
	const chk = sup.checkPatches();
	assert.equal(chk.ok, true);
	assert.equal(chk.patchCount, 8);
});

test('Bilibili community upgrades: Fish-Slop S11-S13, repetition loop, wenyan/cat static stability, gentle decay & backup hash guard', async () => {
	const s11 = scoreSlop('这个我认，比之前的都重，你自己掂量', { scene: 'casual_chat', userLength: 10 });
	assert.equal(s11.pass, false);
	assert.ok(s11.hits.some((h) => h.code === 'S11'));
	assert.ok(s11.hits.some((h) => h.code === 'S12'));
	assert.ok(s11.hits.some((h) => h.code === 'S13'));

	const loopRes = detectRepetitionLoop('那就这样吧好好好好');
	assert.equal(loopRes.looped, true);
	assert.equal(loopRes.token, '好');
	const gateLoop = await runSlopGate({ text: '那就这样吧好好好好', scene: 'casual_chat', soften: false });
	assert.equal(gateLoop.looped, true);

	const wenyan1 = buildStaticPersona({ ...DEFAULT_CONFIG.persona, styleMode: 'wenyan' });
	const wenyan2 = buildStaticPersona({ ...DEFAULT_CONFIG.persona, styleMode: 'wenyan' });
	assert.equal(sha256Hex(wenyan1), sha256Hex(wenyan2));
	assert.ok(wenyan1.includes('文言破八股范式'));

	const db = openDatabase({ filePath: ':memory:' });
	const fakeNow = new Date('2026-06-01T14:00:00').getTime();
	const cfg = structuredClone(DEFAULT_CONFIG);

	try {
		ensureMasterPerson(db, fakeNow);
		const pipeline = new DialoguePipeline({
			db,
			affect: new AffectEngine(db, () => fakeNow),
			router: new ModelRouter(() => cfg, { now: () => fakeNow }),
			usage: new UsageTracker(db, () => fakeNow),
			embedder: { isEnabled: () => false },
			worker: { enqueueRealtime() {} },
			getConfig: () => cfg,
			now: () => fakeNow
		});

		const emptyGroupTurn = await pipeline.prepareTurn({
			ownerId: 'group:123',
			scope: 'group',
			groupId: '123',
			channel: 'qq_group',
			text: '今天群里聊点什么新鲜梗'
		});
		assert.ok(emptyGroupTurn.dynamicContext.includes('翻不到就说翻不到'));

		pipeline.noteRewriteOrLoop('qq_private', '好');
		const nudgedTurn = await pipeline.prepareTurn({
			ownerId: 'user:master',
			scope: 'private',
			channel: 'qq_private',
			text: '再说一遍吧'
		});
		assert.ok(nudgedTurn.dynamicContext.includes('[一次性防复读微调]'));
		const nextTurn = await pipeline.prepareTurn({
			ownerId: 'user:master',
			scope: 'private',
			channel: 'qq_private',
			text: '第二句了'
		});
		assert.ok(!nextTurn.dynamicContext.includes('[一次性防复读微调]'));

		const oldTs = fakeNow - 40 * 86_400_000;
		const oldMem = addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'fact', content: '四十天前吃过一顿火锅', importance: 0.5, confidence: 0.8, now: oldTs });
		const cons = new SleepTimeConsolidator(db, { now: () => fakeNow });
		const consRes = cons.consolidate({ ownerId: 'user:master' });
		assert.ok(consRes.decayedCount >= 1);
		const updatedConfidence = db.prepare('SELECT confidence FROM memory_atoms WHERE id = ?').get(oldMem.id).confidence;
		assert.ok(updatedConfidence < 0.8 && updatedConfidence >= 0.15);

		const snap = exportBackupSnapshot(db, { ownerId: 'user:master', now: fakeNow });
		assert.ok(snap.integrityHash);
		const tampered = { ...snap, memories: [] };
		assert.equal(importBackupSnapshot(db, tampered).error, 'backup_integrity_mismatch');
		assert.equal(importBackupSnapshot(db, snap, { expectedPreviousHash: 'deadbeef' }).error, 'archive_hash_conflict');
		assert.equal(importBackupSnapshot(db, snap, { expectedPreviousHash: snap.integrityHash }).ok, true);
	} finally {
		db.close();
	}
});

test('Full QQ 9.9.19 capabilities (16 domains), safety gate, QzoneGuard caps/dedup, and all OneBot notices/requests', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.groupBlockList = ['777888'];
	cfg.qq.masterQqUin = '10001';
	cfg.qzone.dailyPostCap = 1;
	cfg.qzone.dailyInteractCap = 5;
	const fakeNow = new Date('2026-06-01T15:00:00').getTime();

	const called = [];
	const mockChannel = {
		connected: true,
		selfId: '99999',
		async call(action, params) {
			called.push({ action, params });
			return { ok: true, action };
		},
		async send() { return '1'; }
	};

	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => fakeNow });
	const qzoneGuard = new QzoneGuard({ db, getConfig: () => cfg, now: () => fakeNow });
	const caps = new QqCapabilityClient({ channel: mockChannel, antiBan, qzoneGuard, getConfig: () => cfg });

	try {
		const catalogInfo = caps.listCapabilities();
		assert.equal(catalogInfo.targetQqVersion, '9.9.19.34740');
		assert.equal(catalogInfo.domainCount, 16);
		assert.ok(catalogInfo.totalActions >= 160);
		assert.ok(QQ_ACTION_CATALOG.create_flash_task.qq9919Feature);

		await assert.rejects(() => caps.invoke('set_group_kick', { group_id: 123, user_id: 456 }, { isMaster: false }), /权限不足/);
		await assert.rejects(() => caps.invoke('set_group_sign', { group_id: '777888' }, { isMaster: true }), /\[group_blocked\]/);

		await caps.flashTransfer.createTask({ name: '归档包', paths: ['a.zip'] }, { isMaster: true });
		await caps.groupExtras.sendAiRecord({ group_id: '123456', character: 'lucy', text: '<think>secret</think>你好呀' }, { isMaster: true });
		assert.equal(called.find((c) => c.action === 'send_group_ai_record').params.text, '你好呀');
		await caps.groupExtras.setTodo({ group_id: '123456', message_seq: '10' }, { isMaster: true });
		await caps.profile.createCollection({ title: '备忘' }, { isMaster: true });

		await caps.qzone.postShuoShuo('第一条说说 <think>internal</think>sk-1234567890abcdef123456', {}, { isMaster: true });
		assert.ok(!called.find((c) => c.action === 'send_qzone_msg').params.content.includes('sk-1234567890abcdef'));
		await assert.rejects(() => caps.qzone.postShuoShuo('第二条超限说说', {}, { isMaster: true }), /qzone_daily_post_cap_reached/);
		await caps.qzone.likeFeed({ tid: 'feed-99', uin: '20002' }, { isMaster: true });
		await assert.rejects(() => caps.qzone.likeFeed({ tid: 'feed-99', uin: '20002' }, { isMaster: true }), /qzone_duplicate_interaction/);

		const segRes = segmentsToText([
			{ type: 'json', data: { prompt: '[QQ音乐] 晴天' } },
			{ type: 'location', data: { title: '海边' } },
			{ type: 'dice', data: {} }
		]);
		assert.ok(segRes.text.includes('晴天') && segRes.text.includes('海边') && segRes.text.includes('掷骰子'));
		assert.equal(buildForwardNode({ userId: '1', nickname: 'a', content: 'hi' }).type, 'node');
		assert.equal(buildJsonSegment({ app: 'test' }).type, 'json');

		assert.equal(normalizeMessageEvent({ post_type: 'notice', notice_type: 'group_increase', group_id: 123, user_id: 456, sub_type: 'approve' }).kind, 'group_increase');
		assert.equal(normalizeMessageEvent({ post_type: 'notice', notice_type: 'essence', group_id: 123, message_id: 9, sub_type: 'add' }).kind, 'essence');

		const gw = new QqGateway({
			db,
			channel: mockChannel,
			antiBan,
			outbox: new Outbox({ db, channel: mockChannel, antiBan }),
			pipeline: { prepareTurn: async () => ({}) },
			capabilities: caps,
			getConfig: () => cfg,
			delayFn: async () => {},
			now: () => fakeNow,
			generateReplyFn: async () => 'ok'
		});

		const blockedReq = await gw.handleRawEvent({ post_type: 'request', request_type: 'group', sub_type: 'invite', group_id: 777888, user_id: 555, flag: 'flg-blk' });
		assert.equal(blockedReq.reason, 'group_blocked_auto_rejected');
		assert.ok(called.some((c) => c.action === 'set_group_add_request' && c.params.flag === 'flg-blk' && c.params.approve === false));

		const okReq = await gw.handleRawEvent({ post_type: 'request', request_type: 'friend', user_id: 333444, comment: '加一下', flag: 'flg-frd' });
		assert.equal(okReq.accepted, true);
		assert.equal(gw.pendingRequests.size, 1);

		const offlineRes = await gw.handleRawEvent({ post_type: 'notice', notice_type: 'bot_offline', message: '账号在别处登录' });
		assert.equal(offlineRes.reason, 'bot_offline');
		assert.equal(gw.paused, true);
		gw.stop();
	} finally {
		db.close();
	}
});
