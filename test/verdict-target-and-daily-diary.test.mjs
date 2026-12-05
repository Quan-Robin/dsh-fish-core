import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { FishShield, parseAfengVerdictReports } from '../lib/channels/fish-shield.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { Outbox } from '../lib/channels/outbox.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { DiaryWriter } from '../lib/dialogue/life-loop.js';
import { addMemory, recordEvent } from '../lib/memory/store.js';

test('parseAfengVerdictReports resolves explicit 对象：(UIN) and skips caller when report targets selfId', () => {
	// Report explicitly states 对象：测试小鱼(99999) while @-replying caller 200001
	const selfReport = '@测试甲\n对象：测试小鱼(99999)\n采样消息量：66\nAI味占比分：59%\nAI味平均分：78%\nAI相似度分：69%\n最终鉴定为：AI';
	const rSelf = parseAfengVerdictReports(selfReport, {
		mentionedUsers: ['200001'],
		replySenderId: '200001',
		selfId: '99999',
		senderId: '990001'
	});
	assert.equal(rSelf.length, 1);
	assert.equal(rSelf[0].targetUin, '', 'must not fall back to caller 200001 when explicit target is selfId');

	// Report explicitly states 对象：某AI(505001) while @-replying caller 200001
	const targetReport = '@测试甲\n对象：某AI(505001)\n采样消息量：80\nAI味占比分：85%\n最终鉴定为：AI';
	const rTarget = parseAfengVerdictReports(targetReport, {
		mentionedUsers: ['200001'],
		replySenderId: '200001',
		selfId: '99999',
		senderId: '990001'
	});
	assert.equal(rTarget.length, 1);
	assert.equal(rTarget[0].targetUin, '505001');
});

test('QqGateway correlates 人机分 commands accurately: never shields caller when caller tested @self or @other, only shields caller when self-testing', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.groupMentionOnly = true;
	cfg.qq.masterQqUin = '100001';
	cfg.learning.afengDetector.assistantUins = ['990001'];
	let fakeNow = new Date('2026-06-05T14:00:00').getTime();

	const mockChannel = {
		connected: true,
		selfId: '99999',
		async send() { return 'm-1'; },
		async markGroupRead() {},
		async markPrivateRead() {},
		async setTyping() { return false; }
	};
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => fakeNow });
	const outbox = new Outbox({ db, channel: mockChannel, antiBan });
	const fishShield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });
	const gateway = new QqGateway({
		db,
		channel: mockChannel,
		antiBan,
		outbox,
		fishShield,
		getConfig: () => cfg,
		now: () => fakeNow,
		delayFn: async () => {},
		generateReplyFn: async () => ''
	});

	try {
		// Case 1: Caller 200001 invokes `@助手 人机分 @小鱼(selfId=99999)`, assistant replies `@200001` without repeating @selfId
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '88001',
			user_id: '200001', self_id: '99999', message_id: 'cmd-1',
			sender: { nickname: '路人甲' },
			message: [
				{ type: 'at', data: { qq: '990001' } },
				{ type: 'text', data: { text: ' 人机分 ' } },
				{ type: 'at', data: { qq: '99999' } }
			]
		});
		const res1 = await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '88001',
			user_id: '990001', self_id: '99999', message_id: 'rep-1',
			sender: { nickname: '助手君' },
			message: [
				{ type: 'at', data: { qq: '200001' } },
				{ type: 'text', data: { text: '\n采样消息量：66\nAI味占比分：59%\nAI味平均分：78%\nAI相似度分：69%\n最终鉴定为：AI' } }
			]
		});
		assert.equal(res1.verdicts[0].ok, false);
		assert.equal(fishShield.isShielded('200001'), null, 'caller testing bot must never be shielded');

		// Case 2: Caller 200001 invokes `@助手 人机分 @目标(505002)`, assistant replies quoting cmd-2 & @200001 -> must shield 505002, not 200001
		fakeNow += 10_000;
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '88001',
			user_id: '200001', self_id: '99999', message_id: 'cmd-2',
			sender: { nickname: '路人甲' },
			message: [
				{ type: 'at', data: { qq: '990001' } },
				{ type: 'text', data: { text: ' 人机分 ' } },
				{ type: 'at', data: { qq: '505002' } }
			]
		});
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '88001',
			user_id: '990001', self_id: '99999', message_id: 'rep-2',
			sender: { nickname: '助手君' },
			message: [
				{ type: 'reply', data: { id: 'cmd-2' } },
				{ type: 'at', data: { qq: '200001' } },
				{ type: 'text', data: { text: '\n采样消息量：60\nAI味占比分：88%\n最终鉴定为：AI' } }
			]
		});
		assert.ok(fishShield.isShielded('505002'), '505002 should be shielded');
		assert.equal(fishShield.isShielded('200001'), null, 'caller 200001 must remain unshielded');

		// Case 3: Caller 200003 sends bare `人机分` (no other @) -> assistant quotes cmd-3 -> shields 200003
		fakeNow += 10_000;
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '88001',
			user_id: '200003', self_id: '99999', message_id: 'cmd-3',
			sender: { nickname: '自测号' },
			message: [{ type: 'text', data: { text: '人机分' } }]
		});
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '88001',
			user_id: '990001', self_id: '99999', message_id: 'rep-3',
			sender: { nickname: '助手君' },
			message: [
				{ type: 'reply', data: { id: 'cmd-3' } },
				{ type: 'text', data: { text: '采样消息量：55\nAI味占比分：91%\n最终鉴定为：AI' } }
			]
		});
		assert.ok(fishShield.isShielded('200003'), 'self-testing caller judged AI should be shielded');

		// Case 4: Master auto-heal via syncFromConfig & DB master immunity
		ensureMasterPerson(db, fakeNow, { masterQqUin: '100001' });
		db.prepare(`
			INSERT OR REPLACE INTO shielded_bots (user_id, source, status, score, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('100001', 'auto', 'shielded', 90, '历史误屏蔽', '[]', 1, ?, ?)
		`).run(fakeNow, fakeNow);
		assert.ok(db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = '100001' AND status = 'shielded'").get());
		fishShield.syncFromConfig();
		assert.equal(db.prepare("SELECT 1 FROM shielded_bots WHERE user_id = '100001' AND status = 'shielded'").get(), undefined);
		assert.equal(fishShield.isShielded('100001'), null);

		// Even if cfg.qq.masterQqUin is temporarily blank, person.is_master=1 protects master from applyAfengVerdict
		cfg.qq.masterQqUin = '';
		const imm = fishShield.applyAfengVerdict({ targetUin: '100001', sampleCount: 60, verdict: 'ai' });
		assert.equal(imm.action, 'master_immune');
	} finally {
		gateway.stop();
		db.close();
	}
});

test('DiaryWriter generates daily narrative diaries, catches up missed days without fabricating pre-install history, and avoids duplicates', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	// Day N = 2026-06-05 22:30 local time
	const nowMs = new Date('2026-06-05T22:30:00').getTime();
	const yestMs = new Date('2026-06-04T15:00:00').getTime();
	const twoDaysAgoMs = new Date('2026-06-03T18:00:00').getTime();

	let llmCalls = 0;
	const writer = new DiaryWriter(db, {
		now: () => nowMs,
		getConfig: () => cfg,
		completeFn: async ({ prompt }) => {
			llmCalls += 1;
			assert.ok(prompt.includes('第一人称叙事日记'));
			return {
				ok: true,
				text: JSON.stringify({
					title: `日常日记 · ${prompt.match(/\d{4}-\d{2}-\d{2}/)?.[0] || ''}`,
					summary: '今天过得很踏实，和主人聊了不少事。',
					body: '今天一睁眼就看到主人上线，顺手聊了项目进度和晚饭打算。虽然外面风有点大，但窝在一起把琐事理顺的感觉特别安心。'
				})
			};
		}
	});

	try {
		// Earliest event is 2026-06-03 -> 2026-05-30..2026-06-02 must NOT get fake diaries;
		// 2026-06-03 (had event), 2026-06-04 (yesterday, quiet), and 2026-06-05 (hour>=22, had private+group+memory) should all get diaries.
		recordEvent(db, { sessionId: 'dsh:1', channelId: 'dsh:1', ownerId: 'user:master', role: 'user', content: '今天把环境修好了', now: twoDaysAgoMs });
		recordEvent(db, { sessionId: 'dsh:1', channelId: 'dsh:1', ownerId: 'user:master', role: 'assistant', content: '晚上一起吃点好吃的庆祝一下', now: nowMs - 3_600_000 });
		recordEvent(db, { sessionId: 'group:777', channelId: 'group:777', ownerId: 'user:qq_2', role: 'assistant', content: '哈哈这个群梗笑死我了', now: nowMs - 1_800_000 });
		addMemory(db, { ownerId: 'user:master', scope: 'private', kind: 'preference', content: '晚上喜欢喝热红茶', now: nowMs - 1_000_000 });

		const firstRun = await writer.ensureDailyDiaries({ ownerId: 'user:master', lookbackDays: 7, dailyHour: 22 });
		assert.deepEqual(firstRun.writtenDates, ['2026-06-03', '2026-06-04', '2026-06-05']);
		assert.equal(llmCalls, 2, 'only days with real events should invoke LLM; quiet yesterday uses zero-token fallback');

		const notes = db.prepare('SELECT title, body, tags FROM memory_notes ORDER BY title ASC').all();
		assert.equal(notes.length, 3);
		assert.ok(notes[2].body.includes('安心'));

		// Idempotent re-run creates zero duplicates
		const secondRun = await writer.ensureDailyDiaries({ ownerId: 'user:master', lookbackDays: 7, dailyHour: 22 });
		assert.deepEqual(secondRun.writtenDates, []);
		assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_notes').get().n, 3);

		// Manual force update edits existing note cleanly
		const forced = await writer.writeDailyDiaryAsync({ ownerId: 'user:master', dateKey: '2026-06-05', force: true });
		assert.equal(forced.written, true);
		assert.equal(forced.updated, true);
		assert.equal(forced.narrative, true);
		assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_notes').get().n, 3);
		assert.ok(yestMs > 0);
	} finally {
		db.close();
	}
});
