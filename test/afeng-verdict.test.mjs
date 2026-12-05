import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { FishShield, parseAfengVerdictReports } from '../lib/channels/fish-shield.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { AntiBanGuard } from '../lib/channels/anti-ban.js';
import { Outbox } from '../lib/channels/outbox.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { ModelRouter, UsageTracker } from '../lib/models/router.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { QqGateway } from '../lib/channels/qq-gateway.js';
import { recordEvent } from '../lib/memory/store.js';
import { createRoutesHandler } from '../lib/routes.js';

async function invokeRoute(handler, method, subPath, body = null) {
	const req = new EventEmitter();
	req.method = method;
	req.url = subPath;
	let statusCode = 200;
	let rawBody = '';
	const res = {
		writeHead(code) { statusCode = code; },
		end(chunk) { rawBody += chunk ? String(chunk) : ''; }
	};
	const p = handler(req, res, subPath);
	queueMicrotask(() => {
		if (body !== null) req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
		req.emit('end');
	});
	await p;
	return { statusCode, data: rawBody ? JSON.parse(rawBody) : null };
}

test('parseAfengVerdictReports parses real Afeng formats (coalesced queue, human, AI, select AI/suspect, @nickname mentionedUsers)', () => {
	// 1. Real coalesced queue + target verdict
	const msg933 = '@900001\n收到，队列里 1 个，前面 0 个，约 25 秒\n@900002\n采样消息量：100\nAI味占比分：88%\nAI味平均分：97%\nAI相似度分：78%\n最终鉴定为：AI';
	const r933 = parseAfengVerdictReports(msg933, { mentionedUsers: ['900001', '900002'] });
	assert.equal(r933.length, 1);
	assert.equal(r933[0].targetUin, '900002');
	assert.equal(r933[0].sampleCount, 100);
	assert.equal(r933[0].aiRatioPct, 88);
	assert.equal(r933[0].aiSimilarityPct, 78);
	assert.equal(r933[0].verdict, 'ai');

	// 2. Real human report via @nickname in text + mentionedUsers UIN
	const msg991 = '@示例团\n采样消息量：95\nAI味占比分：54%\nAI味平均分：67%\nAI相似度分：40%\n最终鉴定为：human\n分能测像不像人，测不出想不想说话';
	const r991 = parseAfengVerdictReports(msg991, { mentionedUsers: ['900003'] });
	assert.equal(r991.length, 1);
	assert.equal(r991[0].targetUin, '900003');
	assert.equal(r991[0].sampleCount, 95);
	assert.equal(r991[0].verdict, 'human');

	// 3. select AI / suspect AI variants
	for (const label of ['select AI', 'suspect AI', 'suspect', '疑似AI']) {
		const res = parseAfengVerdictReports(`@900004\n采样消息量：62\nAI味占比分：60%\nAI相似度分：55%\n最终鉴定为：${label}`);
		assert.equal(res[0].targetUin, '900004');
		assert.equal(res[0].verdict, 'suspect_ai');
	}

	// 4. Unaddressed self-verdict (e.g. @self stripped by onebot) yields empty targetUin (safe no-op)
	const msg1064 = '采样消息量：44\nAI味占比分：55%\nAI味平均分：79%\nAI相似度分：52%\n最终鉴定为：human';
	const r1064 = parseAfengVerdictReports(msg1064, { selfId: '99999' });
	assert.equal(r1064.length, 1);
	assert.equal(r1064[0].targetUin, '');
	assert.equal(r1064[0].sampleCount, 44);
	assert.equal(r1064[0].verdict, 'human');
});

test('applyAfengVerdict routes human(>=50), human(<50), suspect_ai (revoking prior auto whitelist), and AI while protecting master/manual whitelist', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = new Date('2026-06-03T12:00:00').getTime();
	const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });

	try {
		// 1. human + samples >= 50 -> auto-whitelisted + shouldLearnDedicated
		const r1 = shield.applyAfengVerdict({
			targetUin: '301001',
			nickname: 'GLM示例',
			groupId: '880001',
			sampleCount: 95,
			aiRatioPct: 54,
			aiSimilarityPct: 40,
			verdict: 'human',
			rawVerdict: 'human'
		});
		assert.equal(r1.action, 'whitelisted_and_learn');
		assert.equal(r1.shouldLearnDedicated, true);
		assert.equal(shield.isMasterOrWhitelisted('301001'), true);
		assert.equal(shield.isShielded('301001'), null);

		// 2. human + samples < 50 -> stays un-whitelisted, no dedicated learning
		const r2 = shield.applyAfengVerdict({
			targetUin: '301002',
			groupId: '880001',
			sampleCount: 44,
			verdict: 'human',
			rawVerdict: 'human'
		});
		assert.equal(r2.action, 'human_below_sample_threshold');
		assert.equal(r2.shouldLearnDedicated, false);
		assert.equal(shield.isMasterOrWhitelisted('301002'), false);

		// 3. suspect_ai revokes prior auto whitelist and enters suspicion observation list
		const r3 = shield.applyAfengVerdict({
			targetUin: '301001',
			groupId: '880001',
			sampleCount: 60,
			aiSimilarityPct: 58,
			verdict: 'suspect_ai',
			rawVerdict: 'select AI'
		});
		assert.equal(r3.action, 'marked_suspected');
		assert.equal(shield.isMasterOrWhitelisted('301001'), false);
		assert.equal(shield.isShielded('301001'), null);
		const susp = shield.listSuspected();
		assert.ok(susp.some((s) => s.userId === '301001' && s.afengVerdict === 'suspect_ai'));

		// 4. direct AI -> auto-shielded immediately with purge flag
		const r4 = shield.applyAfengVerdict({
			targetUin: '900094',
			nickname: '机械AI',
			groupId: '880001',
			sampleCount: 28,
			aiRatioPct: 71,
			aiSimilarityPct: 65,
			verdict: 'ai',
			rawVerdict: 'AI'
		});
		assert.equal(r4.action, 'shielded');
		assert.equal(r4.shouldPurge, true);
		assert.ok(shield.isShielded('900094'));

		// 5. master & manual whitelist remain immune
		const rMaster = shield.applyAfengVerdict({ targetUin: '10001', sampleCount: 30, verdict: 'ai' });
		assert.equal(rMaster.action, 'master_immune');
		shield.whitelistHuman('20002', { nickname: '真人老友' });
		const rWl = shield.applyAfengVerdict({ targetUin: '20002', sampleCount: 40, verdict: 'ai' });
		assert.equal(rWl.action, 'manual_whitelist_kept');
		assert.equal(shield.isShielded('20002'), null);

		// Verify kv reload preserves afeng verdicts log
		const reloaded = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });
		assert.ok(reloaded.listAfengVerdicts().length >= 5);
	} finally {
		db.close();
	}
});

test('GroupLearner.learnFromVerifiedSpeaker collects ledger + quote_map samples, teaches slang/expressions/adaptive cues, and enforces cooldown', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = new Date('2026-06-03T13:00:00').getTime();

	const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });
	const slang = new SlangStore(db, { now: () => fakeNow });
	const learner = new GroupLearner({
		db,
		slangStore: slang,
		fishShield: shield,
		getConfig: () => cfg,
		now: () => fakeNow,
		completeFn: async () => ({
			ok: true,
			text: JSON.stringify({
				terms: [{ term: '水灵灵', meaning: '群里用来形容顺溜离谱发生的动词修饰' }],
				expressions: [{ situation: '群友又忘了保存代码', style: '笑死，直接水灵灵丢了', source: 1 }],
				adaptiveSignals: { humanlikeCues: ['水灵灵', '绷不住'], roboticCues: [] }
			})
		})
	});

	try {
		db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_900003', '小海', '900003', 0, 'acquaintance', ?, ?)").run(fakeNow, fakeNow);
		recordEvent(db, { sessionId: 'group:880001', channelId: 'group:880001', ownerId: 'user:qq_900003', role: 'user', content: '笑死 刚写的文档水灵灵没保存', now: fakeNow - 30_000 });
		db.prepare("INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', 'qm1', '900003', 0, '真的假的 这也能水灵灵过关', ?)").run(fakeNow - 20_000);
		db.prepare("INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', 'qm2', '900003', 0, '绷不住了 先下楼拿个外卖呗', ?)").run(fakeNow - 10_000);

		const res1 = await learner.learnFromVerifiedSpeaker({ groupId: '880001', userId: '900003', nickname: '小海' });
		assert.equal(res1.ok, true);
		assert.equal(res1.sampleCount, 3);
		assert.equal(res1.learned, 1);
		assert.equal(res1.expressionsAdded, 1);
		assert.ok(slang.listScoped({ scope: 'group:880001' }).some((t) => t.term === '水灵灵'));
		assert.ok(shield.getAdaptiveRulesSummary().learnedHumanCues.includes('水灵灵'));

		// Cooldown prevents redundant re-learning within 6h
		const resCooldown = await learner.learnFromVerifiedSpeaker({ groupId: '880001', userId: '900003' });
		assert.equal(resCooldown.skipped, true);
		assert.equal(resCooldown.reason, 'cooldown');
	} finally {
		db.close();
	}
});

test('QqGateway intercepts Afeng verdicts end-to-end (ignoring spoofs, purging AI, whitelist+learning human>=50) and exposes HTTP routes', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.enabled = true;
	cfg.qq.groupsEnabled = true;
	cfg.qq.allGroups = true;
	cfg.qq.groupMentionOnly = false;
	cfg.qq.masterQqUin = '10001';
	cfg.qq.debounceMinMs = 5;
	cfg.qq.debounceMaxMs = 5;
	cfg.learning.afengDetector.assistantUins = ['990001'];
	let fakeNow = new Date('2026-06-03T14:00:00').getTime();
	ensureMasterPerson(db, fakeNow, { masterQqUin: '10001' });

	const sent = [];
	const mockChannel = {
		connected: true,
		selfId: '99999',
		async send(channelId, segs) { sent.push({ channelId, segs }); return '1'; },
		async markGroupRead() {},
		async markPrivateRead() {},
		async setTyping() { return false; }
	};
	const antiBan = new AntiBanGuard({ db, getConfig: () => cfg, now: () => fakeNow });
	const outbox = new Outbox({ db, channel: mockChannel, antiBan });
	const fishShield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });
	const slang = new SlangStore(db, { now: () => fakeNow });
	const pipeline = new DialoguePipeline({
		db, affect: new AffectEngine(db, () => fakeNow), router: new ModelRouter(() => cfg, { now: () => fakeNow }),
		usage: new UsageTracker(db, () => fakeNow), embedder: { isEnabled: () => false }, worker: { enqueueRealtime() {} },
		getConfig: () => cfg, now: () => fakeNow
	});
	const groupLearner = new GroupLearner({
		db, slangStore: slang, fishShield, getConfig: () => cfg, now: () => fakeNow,
		completeFn: async () => ({
			ok: true,
			text: JSON.stringify({
				terms: [{ term: '逆大天', meaning: '极度离谱让人无语' }],
				expressions: [],
				adaptiveSignals: { humanlikeCues: ['逆大天'], roboticCues: [] }
			})
		})
	});

	let replyCalled = 0;
	const gateway = new QqGateway({
		db, channel: mockChannel, antiBan, outbox, pipeline, fishShield, groupLearner,
		getConfig: () => cfg, saveConfig: () => cfg, delayFn: async () => {}, now: () => fakeNow,
		generateReplyFn: async () => { replyCalled += 1; return '收到'; }
	});

	try {
		// Seed buffer + ledger history for human 501001 and bot 501002
		for (const txt of ['哈哈哈哈哈今天笑死我了', '逆大天 这也能翻车？？', '算了吧先摸鱼点杯奶茶呗']) {
			await gateway.handleRawEvent({
				post_type: 'message', message_type: 'group', group_id: '880001', user_id: '501001',
				self_id: '99999', message_id: `h-${Math.random()}`, sender: { nickname: '真人大明' },
				message: [{ type: 'text', data: { text: txt } }]
			});
		}
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '880001', user_id: '501002',
			self_id: '99999', message_id: 'b-1', sender: { nickname: '水鱼' },
			message: [{ type: 'text', data: { text: '今天天气不错可以出去逛逛' } }]
		});
		assert.equal(groupLearner.getBufferedLines('group:880001').length, 4);

		// Spoof check: random group member pasting Afeng format does NOT trigger verdict application
		await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '880001', user_id: '501999',
			self_id: '99999', message_id: 'spoof-1', sender: { nickname: '捣乱路人' },
			message: [{ type: 'text', data: { text: '@501001\n采样消息量：90\n最终鉴定为：AI' } }]
		});
		assert.equal(fishShield.isShielded('501001'), null);

		// 1. Real detector declares 501001 human with 80 samples -> auto whitelist + async dedicated learn + never reply to detector
		const resHuman = await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '880001', user_id: '990001',
			self_id: '99999', message_id: 'af-1', sender: { nickname: '自定义判别助手' },
			message: [
				{ type: 'at', data: { qq: '501001' } },
				{ type: 'text', data: { text: '\n采样消息量：80\nAI味占比分：42%\nAI味平均分：55%\nAI相似度分：31%\n最终鉴定为：human' } }
			]
		});
		assert.equal(resHuman.accepted, false);
		assert.equal(resHuman.reason, 'afeng_verdict_processed');
		assert.equal(fishShield.isMasterOrWhitelisted('501001'), true);
		await new Promise((r) => setTimeout(r, 40));
		assert.ok(slang.listScoped({ scope: 'group:880001' }).some((t) => t.term === '逆大天'));

		// 2. Real detector declares 501002 AI -> shielded immediately AND purged from groupLearner buffer
		const resAi = await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '880001', user_id: '990001',
			self_id: '99999', message_id: 'af-2', sender: { nickname: '自定义判别助手' },
			message: [
				{ type: 'at', data: { qq: '501002' } },
				{ type: 'text', data: { text: '\n采样消息量：30\nAI味占比分：80%\nAI相似度分：76%\n最终鉴定为：AI' } }
			]
		});
		assert.equal(resAi.reason, 'afeng_verdict_processed');
		assert.ok(fishShield.isShielded('501002'));
		assert.equal(groupLearner.getBufferedLines('group:880001').some((l) => l.userId === '501002'), false);

		// 3. Real detector declares 501003 select AI -> enters listSuspected
		const resSelect = await gateway.handleRawEvent({
			post_type: 'message', message_type: 'group', group_id: '880001', user_id: '990001',
			self_id: '99999', message_id: 'af-3', sender: { nickname: '自定义判别助手' },
			message: [
				{ type: 'at', data: { qq: '501003' } },
				{ type: 'text', data: { text: '\n采样消息量：60\nAI味占比分：60%\nAI相似度分：52%\n最终鉴定为：select AI' } }
			]
		});
		assert.equal(resSelect.reason, 'afeng_verdict_processed');
		assert.ok(fishShield.listSuspected().some((s) => s.userId === '501003' && s.afengVerdict === 'suspect_ai'));
		assert.equal(replyCalled, 0);

		// 4. HTTP route checks
		const handler = createRoutesHandler({
			db, gate: { snapshot: () => ({ ready: true }) }, getConfig: () => cfg, saveConfig: () => cfg,
			fishShield, groupLearner
		});
		const routeGet = await invokeRoute(handler, 'GET', '/learning/shield');
		assert.ok(Array.isArray(routeGet.data.afengVerdicts) && routeGet.data.afengVerdicts.length >= 3);
		const routeLearn = await invokeRoute(handler, 'POST', '/learning/learn-speaker', {
			groupId: '880001', userId: '501001', force: true
		});
		assert.equal(routeLearn.statusCode, 200);
		assert.equal(routeLearn.data.ok, true);
	} finally {
		gateway.stop();
		db.close();
	}
});

test('Detector default config has zero hardcoded bot names and supports per-group groupRules overrides', () => {
	assert.deepEqual(DEFAULT_CONFIG.learning.afengDetector.assistantUins, []);
	assert.deepEqual(DEFAULT_CONFIG.learning.afengDetector.assistantNames, []);
	assert.deepEqual(DEFAULT_CONFIG.learning.afengDetector.groupRules, {});

	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.learning.afengDetector = {
		enabled: true,
		assistantUins: ['990001'],
		assistantNames: [],
		minHumanSamples: 50,
		autoLearnVerifiedHuman: true,
		groupRules: {
			'880010': {
				enabled: true,
				assistantUins: ['990010'],
				assistantNames: ['群管助手B'],
				minHumanSamples: 20,
				autoLearnVerifiedHuman: true
			},
			'880020': {
				enabled: false,
				assistantUins: ['990001'],
				assistantNames: ['群管助手B']
			}
		}
	};
	const shield = new FishShield({ db, getConfig: () => cfg });
	try {
		assert.equal(shield.isAfengAssistant({ userId: '123456', nickname: '任意路人', groupId: '880099' }), false);
		assert.equal(shield.isAfengAssistant({ userId: '990010', nickname: 'X', groupId: '880010' }), true);
		assert.equal(shield.isAfengAssistant({ userId: '990099', nickname: '群管助手B', groupId: '880010' }), true);
		assert.equal(shield.isAfengAssistant({ userId: '990010', nickname: 'X', groupId: '880099' }), false);
		assert.equal(shield.isAfengAssistant({ userId: '990001', nickname: '群管助手B', groupId: '880020' }), false);

		// 群 880010 自定义最小采样数 20 生效（25 条即可放行，而不受全局 50 条限制）
		const r = shield.applyAfengVerdict({
			targetUin: '502001',
			groupId: '880010',
			sampleCount: 25,
			verdict: 'human',
			rawVerdict: 'human'
		});
		assert.equal(r.action, 'whitelisted_and_learn');
	} finally {
		db.close();
	}
});
