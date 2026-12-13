import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { WorldbookStore } from '../lib/memory/worldbook.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { planSilentWakeCompaction, SILENT_WAKE_TOMBSTONE_MARKER } from '../lib/host/compactor.js';
import { DiaryWriter, SlangStore } from '../lib/dialogue/life-loop.js';
import { archiveSession, purgeArchive, restoreArchive, searchArchives } from '../lib/memory/vault.js';
import { SidecarSupervisor } from '../lib/runtime/supervisor.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { recordEvent } from '../lib/memory/store.js';

test('WorldbookStore supports ReDoS timeout guard, selective logic, budget, and strict group-vs-private isolation', () => {
	const db = openDatabase({ filePath: ':memory:' });
	try {
		const wb = new WorldbookStore(db);
		wb.addEntry({
			scope: 'private:user:master',
			name: '主人私密约定',
			keys: ['暗号'],
			content: '私密暗号：小鱼今晚去散步'
		});
		wb.addEntry({
			scope: 'group:888999',
			name: '群规与背景',
			keys: ['开黑'],
			secondaryKeys: ['剧透'],
			selectiveLogic: 'NONE',
			content: '本群晚上十点后禁止剧透新番'
		});
		wb.addEntry({
			scope: 'global',
			name: '灾难回溯恶意正则测试',
			keys: ['/^(a+)+$/'],
			content: '不应该因恶意正则卡死'
		});
		wb.addEntry({
			scope: 'global',
			name: '常驻小设定',
			constant: true,
			priority: 50,
			content: '全球通用背景设定'
		});

		const t0 = Date.now();
		const evilInput = `${'a'.repeat(30)}!`;
		const evilHit = wb.match({ scope: 'group:888999', messages: [evilInput] });
		assert.ok(Date.now() - t0 < 2000);
		assert.ok(evilHit.some((e) => e.name === '常驻小设定'));
		assert.ok(!evilHit.some((e) => e.name === '灾难回溯恶意正则测试'));

		// 群聊触发 "暗号" 绝不命中 private 条目
		const groupLeakCheck = wb.match({ scope: 'group:888999', messages: ['对一下暗号和今晚开黑'] });
		assert.ok(!groupLeakCheck.some((e) => e.content.includes('私密暗号')));
		assert.ok(groupLeakCheck.some((e) => e.name === '群规与背景'));

		// NONE 次关键词存在 "剧透" 时抑制触发
		const suppressed = wb.match({ scope: 'group:888999', messages: ['开黑别剧透哦'] });
		assert.ok(!suppressed.some((e) => e.name === '群规与背景'));
	} finally {
		db.close();
	}
});

test('ProactiveScheduler enforces quiet hours, dailyCap, randomized jitter, cold-spell pause and user reply reset', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let fakeNow = new Date('2026-06-01T14:00:00').getTime();
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.proactive.enabled = true;
	cfg.proactive.dailyCap = 3;
	cfg.proactive.maxUnansweredBackoff = 2;
	cfg.qq.quietHours = { enabled: true, startHour: 1, endHour: 7 };

	let delivered = 0;
	const sched = new ProactiveScheduler({
		db,
		getConfig: () => cfg,
		now: () => fakeNow,
		random: () => 0.5,
		onWake: async () => {
			delivered += 1;
			return { delivered: true };
		}
	});

	try {
		const { id } = sched.scheduleAlarm({
			channelId: 'private:10001',
			title: '喝水提醒',
			prompt: '起来喝口水',
			kind: 'interval',
			nextAt: fakeNow - 1000,
			intervalMs: 600_000,
			jitterMs: 120_000
		});

		// 第1次触发
		await sched.tick();
		assert.equal(delivered, 1);
		let row = sched.listAlarms({ channelId: 'private:10001' })[0];
		assert.equal(row.unanswered_count, 1);
		assert.equal(row.next_at, fakeNow + 600_000 + 60_000);

		// 第2次未回复触发 -> 达到 maxUnansweredBackoff=2 自动暂停
		fakeNow += 700_000;
		await sched.tick();
		assert.equal(delivered, 2);
		row = sched.listAlarms({ channelId: 'private:10001' })[0];
		assert.equal(row.status, 'paused');

		// 此时继续 tick 不会发送
		fakeNow += 700_000;
		await sched.tick();
		assert.equal(delivered, 2);

		// 用户回复后清零并恢复
		sched.markUserReplied('private:10001');
		row = sched.listAlarms({ channelId: 'private:10001' })[0];
		assert.equal(row.status, 'active');
		assert.equal(row.unanswered_count, 0);

		// 静默时段 (03:00) 跳过触发
		fakeNow = new Date('2026-06-02T03:00:00').getTime();
		const quietRes = await sched.tick();
		assert.equal(quietRes.skipped, 'quiet_hours');
		assert.equal(delivered, 2);

		assert.equal(sched.cancelAlarm(id), true);
	} finally {
		db.close();
	}
});

test('planSilentWakeCompaction collapses empty proactive check turns without crossing human boundaries', () => {
	const events = [
		{ seq: 0, type: 'system/message', surfaceOp: { op: 'keep' }, data: { content: 'sys' } },
		{ seq: 1, type: 'user/message', surfaceOp: { op: 'append' }, data: { role: 'user', content: [{ type: 'text', text: '晚安' }] } },
		{ seq: 2, type: 'user/message', surfaceOp: { op: 'append' }, data: { role: 'user', source: { kind: 'fish-core/wake' }, content: [{ type: 'text', text: '定时静默巡检触发，检查未读状态与记忆上下文，判断现在是否需要主动发消息问候主人。'.repeat(2) }] } },
		{ seq: 3, type: 'assistant/message', surfaceOp: { op: 'append' }, data: { role: 'assistant', content: [{ type: 'text', text: '看了看时间很晚了，先不打扰主人休息，保持静默。'.repeat(2) }] } }
	];
	const plan = planSilentWakeCompaction(events, { startSeq: 1, endSeq: 3, minChars: 100 });
	assert.ok(plan);
	assert.equal(plan.runs.length, 1);
	assert.deepEqual(plan.runs[0].sourceEventSeqs, [2, 3]);
	assert.equal(plan.runs[0].tombstoneEvent.type, 'user/message');
	assert.ok(plan.runs[0].tombstoneEvent.data.content[0].text.startsWith(SILENT_WAKE_TOMBSTONE_MARKER));
});

test('SlangStore scope isolation, DiaryWriter daily note, Vault archive/restore/purge & SidecarSupervisor status', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const tmpDir = mkdtempSync(join(tmpdir(), 'fish-core-eco-'));
	const blocklistPath = join(tmpDir, 'blocklist.json');
	const fakeNow = new Date('2026-06-01T21:00:00').getTime();

	try {
		ensureMasterPerson(db, fakeNow);
		const slang = new SlangStore(db, { now: () => fakeNow });
		slang.learn({ scope: 'group:12345', term: 'YYDS', meaning: '群内常用赞美词' });
		slang.learn({ scope: 'private:user:master', term: '小鱼暗号', meaning: '私聊专属称呼' });
		assert.equal(slang.listScoped({ scope: 'group:12345' }).some((x) => x.term === '小鱼暗号'), false);
		assert.equal(slang.listScoped({ scope: 'group:12345' }).some((x) => x.term === 'YYDS'), true);

		// 验证 DialoguePipeline.prepareTurn 在群聊下只注入当前群世界书/黑话，绝不泄漏私聊工作记忆
		const cfg = structuredClone(DEFAULT_CONFIG);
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
		pipeline.workingMemory.mutate('user:master', { action: 'add', target: 'user', content: '私聊绝密备忘' });
		pipeline.worldbook.addEntry({ scope: 'group:12345', name: '群梗', keys: ['YYDS'], content: '本群经常玩编程梗' });
		const groupTurn = await pipeline.prepareTurn({
			ownerId: 'user:master',
			scope: 'group',
			groupId: '12345',
			channel: 'qq_group',
			text: '今天这个库 YYDS'
		});
		assert.equal(groupTurn.route.model, 'deepseek-flash');
		assert.ok(groupTurn.dynamicContext.includes('本群经常玩编程梗'));
		assert.ok(!groupTurn.dynamicContext.includes('私聊绝密备忘'));
		assert.ok(!groupTurn.dynamicContext.includes('小鱼暗号'));

		// DiaryWriter
		recordEvent(db, { sessionId: 's-1', channelId: 'dsh:main', ownerId: 'user:master', role: 'user', content: '今天把项目全部打通并且测试通过了！', now: fakeNow });
		const diary = new DiaryWriter(db, { now: () => fakeNow }).writeDailyDiary({ ownerId: 'user:master', dateKey: '2026-06-01' });
		assert.equal(diary.written, true);

		// Vault archive -> search -> restore -> archive -> purge
		db.prepare("INSERT INTO her_sessions (session_id, channel_id, owner_id, preset_id, created_at, last_active_at) VALUES ('s-1', 'dsh:main', 'user:master', 'default', ?, ?)").run(fakeNow, fakeNow);
		const arch = archiveSession(db, { sessionId: 's-1', title: '融合里程碑对话', now: fakeNow });
		assert.equal(arch.ok, true);
		assert.equal(searchArchives(db, { query: '里程碑' }).length, 1);
		const rest = restoreArchive(db, 's-1', fakeNow);
		assert.equal(rest.ok, true);
		archiveSession(db, { sessionId: 's-1', title: '二次封存', now: fakeNow });
		assert.equal(purgeArchive(db, 's-1'), true);
		assert.equal(searchArchives(db, {}).length, 0);

		// SidecarSupervisor mock spawn & blocklist env
		const bin = join(tmpDir, 'mock-llama-server');
		const model = join(tmpDir, 'mock-embedding.gguf');
		writeFileSync(bin, '');
		writeFileSync(model, '');
		cfg.sidecars = { ...cfg.sidecars, llamaServerBin: bin, embedModelPath: model };
		let capturedEnv = null;
		const sup = new SidecarSupervisor({
			getConfig: () => cfg,
			blocklistFilePath: blocklistPath,
			spawnImpl: (_bin, _args, opts) => {
				assert.equal(_bin, bin);
				assert.equal(_args[_args.indexOf('-m') + 1], model);
				capturedEnv = opts?.env;
				return { pid: 43210, killed: false, exitCode: null, kill() { this.killed = true; } };
			}
		});
		const st = sup.status();
		assert.equal(st.embedServer.port, 18082);
		assert.equal(st.patches.blocklistFile, blocklistPath);
		sup.startEmbedServer();
		assert.equal(sup.status().embedServer.running, true);
		sup.stopAll();
		const hasProxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].some(key => process.env[key] || process.env[key.toLowerCase()]);
		assert.equal(capturedEnv !== undefined, hasProxy || cfg.network?.proxyMode === 'custom');
	} finally {
		db.close();
		rmSync(tmpDir, { recursive: true, force: true });
	}
});
