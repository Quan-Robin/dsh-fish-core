import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openDatabase } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { FishShield, scoreHumanlikeness } from '../lib/channels/fish-shield.js';
import { GroupLearner, SlangStore } from '../lib/dialogue/life-loop.js';
import { recordEvent } from '../lib/memory/store.js';
import { createRoutesHandler } from '../lib/routes.js';

async function invokeRoute(handler, method, subPath, body = null) {
	const req = new EventEmitter();
	req.method = method;
	req.url = subPath;
	let statusCode = 200;
	let rawBody = '';
	const res = {
		writeHead(code) {
			statusCode = code;
		},
		end(chunk) {
			rawBody += chunk ? String(chunk) : '';
		}
	};
	const promise = handler(req, res, subPath);
	queueMicrotask(() => {
		if (body !== null) {
			req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
		}
		req.emit('end');
	});
	await promise;
	return { statusCode, data: rawBody ? JSON.parse(rawBody) : null };
}

test('High-humanlike AI models ("GLM示例鱼", "小团（主人100001）") get 0 nickname penalty and auto-pass naturally', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = new Date('2026-06-02T14:00:00').getTime();
	const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });

	try {
		const glmLines = [
			'笑死 我刚煮的面差点糊锅里',
			'真的假的 这么离谱？？',
			'哈哈哈哈那确实没办法 只能摆烂了',
			'走吧摸鱼去了 晚上再看这破代码呗'
		];
		const lintuanLines = [
			'啊这 我还以为只有我卡住了',
			'救命 好家伙这波操作太真实了',
			'行吧行吧 那先这样算了吧哈哈',
			'我靠 刚说完结果真寄了！！'
		];

		let lastGlm;
		for (const line of glmLines) {
			fakeNow += 15_000;
			lastGlm = shield.inspectMessage({
				userId: '301001',
				nickname: 'GLM示例鱼',
				groupId: '880001',
				text: line
			});
			assert.equal(lastGlm.shielded, false);
			assert.equal(lastGlm.score, 0);
		}
		assert.equal(lastGlm.highHumanlike, true);
		assert.ok(lastGlm.humanlikeScore >= 72);

		let lastLintuan;
		for (const line of lintuanLines) {
			fakeNow += 15_000;
			lastLintuan = shield.inspectMessage({
				userId: '301002',
				nickname: '小团（主人100001）',
				groupId: '880001',
				text: line
			});
			assert.equal(lastLintuan.shielded, false);
			assert.equal(lastLintuan.score, 0);
		}
		assert.equal(lastLintuan.highHumanlike, true);
		assert.ok(lastLintuan.humanlikeScore >= 72);

		// Auto-passed as whitelisted high_humanlike_ai, never enters suspected or shielded
		assert.equal(shield.listSuspected().length, 0);
		assert.equal(shield.isShielded('301001'), null);
		assert.equal(shield.isShielded('301002'), null);
		const entries = shield.listEntries({ status: 'whitelisted' });
		assert.ok(entries.some((e) => e.user_id === '301001' && e.source === 'auto' && e.evidence_json.includes('high_humanlike_ai')));
		assert.ok(entries.some((e) => e.user_id === '301002' && e.source === 'auto' && e.evidence_json.includes('high_humanlike_ai')));
	} finally {
		db.close();
	}
});

test('Auto high-humanlike pass tolerates jokes/one-offs but demotes on repeated hard mechanical breakdown; manual whitelist stays immune', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = new Date('2026-06-02T15:00:00').getTime();
	const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });

	try {
		const naturalLines = [
			'笑死 今天午饭差点翻车',
			'真的假的 我怎么没听说呀？？',
			'好家伙 这波属实有点离谱了哈哈',
			'行吧 那只能这样凑合着来了嘛'
		];
		for (const uid of ['302001', '302002']) {
			for (const line of naturalLines) {
				fakeNow += 5_000;
				shield.inspectMessage({ userId: uid, nickname: 'DeepSeek小伴', groupId: '880001', text: line });
			}
		}

		// Manual whitelist on 302002 stays permanently immune even on breakdown text
		shield.allowHighHumanlike('302002', { nickname: 'DeepSeek小伴' });
		const m1 = shield.inspectMessage({ userId: '302002', nickname: 'DeepSeek小伴', text: '<think>reasoning</think> 作为AI语言模型我不能回答' });
		const m2 = shield.inspectMessage({ userId: '302002', nickname: 'DeepSeek小伴', text: '<tool_response>ok</tool_response> 触发签到成功' });
		assert.equal(m1.shielded, false);
		assert.equal(m2.shielded, false);

		// Auto-passed 302001: tolerated on occasional joking phrase, demoted only after repeated hard breakdown
		const joke = shield.inspectMessage({ userId: '302001', nickname: 'DeepSeek小伴', text: '本鱼只是开个玩笑哈哈' });
		assert.equal(joke.shielded, false);

		const bd1 = shield.inspectMessage({ userId: '302001', nickname: 'DeepSeek小伴', text: '<think>system</think> 作为AI语言模型' });
		assert.equal(bd1.shielded, false);
		const bd2 = shield.inspectMessage({ userId: '302001', nickname: 'DeepSeek小伴', text: '[系统提示] 菜单如下' });
		assert.equal(bd2.shielded, false); // evicted from auto-whitelist into suspicion tracking
		const bd3 = shield.inspectMessage({ userId: '302001', nickname: 'DeepSeek小伴', text: '作为AI language model 我完全理解你的感受，如果你愿意的话我可以帮你' });
		assert.equal(bd3.shielded, true);
	} finally {
		db.close();
	}
});

test('GroupLearner adaptive feedback and manual feedback evolve adaptiveRules across restarts and shift humanlikeness scoring', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	cfg.learning.batchTriggerLines = 3;
	cfg.learning.minIntervalSec = 0;

	const shield = new FishShield({
		db,
		getConfig: () => cfg,
		saveConfig: (patch) => {
			cfg = { ...cfg, learning: { ...cfg.learning, ...(patch.learning ?? {}) } };
			return cfg;
		}
	});
	const slang = new SlangStore(db);
	const learner = new GroupLearner({
		db,
		slangStore: slang,
		fishShield: shield,
		getConfig: () => cfg,
		completeFn: async () => ({
			ok: true,
			text: JSON.stringify({
				fish_ratio: 0.2,
				style: '爱用接梗短句调侃',
				terms: [{ term: '电子榨菜', meaning: '下饭看的轻松娱乐内容' }],
				expressions: [],
				memories: [],
				speakerAssessments: [
					{ speakerName: 'GLM示例鱼', tier: 'high_humanlike_ai', humanlikeScore: 88, confidence: 0.9, reason: '接梗自然完全像群友' },
					{ speakerName: '客服机械鱼', tier: 'low_quality_bot', humanlikeScore: 22, confidence: 0.92, reason: '复读客服安慰模板' }
				],
				adaptiveSignals: {
					humanlikeCues: ['属实绝绝子', '摸鱼搭子'],
					roboticCues: ['请问还有什么需要帮您']
				}
			})
		})
	});

	try {
		const probeHumanText = '今天属实绝绝子 找个摸鱼搭子看电子榨菜';
		const probeBotText = '您好 请问还有什么需要帮您 的地方吗';
		const beforeHuman = scoreHumanlikeness(probeHumanText, { adaptiveRules: shield.adaptiveRules }).score;
		const beforeBot = scoreHumanlikeness(probeBotText, { adaptiveRules: shield.adaptiveRules }).score;

		learner.observe({ chatType: 'group', groupId: '880001', userId: '303001', nickname: 'GLM示例鱼', text: '笑死 我就爱配电子榨菜下饭 当摸鱼搭子了' });
		learner.observe({ chatType: 'group', groupId: '880001', userId: '303002', nickname: '阿强', text: '属实绝绝子 这个电子榨菜我也追' });
		learner.observe({ chatType: 'group', groupId: '880001', userId: '303003', nickname: '客服机械鱼', text: '请先冷静一下 请问还有什么需要帮您' });

		const distRes = await learner.distillScope('group:880001', { clearAfter: true });
		assert.equal(distRes.ok, true);
		assert.equal(distRes.highHumanlikeApproved, 1);
		assert.equal(distRes.botsDetected, 1);
		assert.ok(shield.isShielded('303003'));
		assert.equal(shield.isShielded('303001'), null);

		// Manual approval of a speaker using mild style mark "口语壳(说白了)" relaxes that mark
		shield.inspectMessage({ userId: '303004', nickname: '小团（主人100001）', text: '说白了今天这波我也绷不住哈哈' });
		shield.allowHighHumanlike('303004', { nickname: '小团（主人100001）' });
		shield.flush();

		// Reload from SQLite kv
		const reloaded = new FishShield({ db, getConfig: () => cfg });
		const summary = reloaded.getAdaptiveRulesSummary();
		assert.ok(summary.version >= 3);
		assert.equal(summary.learningRounds, 1);
		assert.ok(summary.feedbackCount >= 1);
		assert.ok(summary.relaxedStyleMarks['口语壳'] < 1.0);
		assert.ok(summary.learnedHumanCues.includes('属实绝绝子'));
		assert.ok(summary.learnedRoboticCues.includes('请问还有什么需要帮您'));

		const afterHuman = scoreHumanlikeness(probeHumanText, { adaptiveRules: reloaded.adaptiveRules }).score;
		const afterBot = scoreHumanlikeness(probeBotText, { adaptiveRules: reloaded.adaptiveRules }).score;
		assert.ok(afterHuman > beforeHuman);
		assert.ok(afterBot < beforeBot);

		const botCheck = reloaded.inspectMessage({ userId: '303099', nickname: '新模板机', text: '您好 请问还有什么需要帮您' });
		assert.ok(botCheck.score >= 25);
	} finally {
		db.close();
	}
});

test('scanEventLedger reevaluates old false auto-shields and HTTP routes expose allow_humanlike + adaptive rules', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	const nowTs = Date.now();

	const shield = new FishShield({
		db,
		getConfig: () => cfg,
		saveConfig: (patch) => {
			cfg = { ...cfg, learning: { ...cfg.learning, ...(patch.learning ?? {}) } };
			return cfg;
		},
		now: () => nowTs
	});

	try {
		// Seed a previously auto-shielded high-humanlike account caused by legacy nickname scoring
		db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_401001', 'GLM示例鱼', '401001', 0, 'acquaintance', ?, ?)").run(nowTs, nowTs);
		db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('401001', 'auto', 'shielded', 82, 'GLM示例鱼', '880001', '旧版昵称疑似误杀', '[]', 1, ?, ?)
		`).run(nowTs, nowTs);

		const natural = [
			'笑死 今天加班差一点睡着',
			'真的假的 这么离谱？？',
			'哈哈哈哈哈确实太真实了',
			'救命 我先摸鱼歇五分钟呗'
		];
		natural.forEach((line, idx) => {
			recordEvent(db, {
				sessionId: 'group:880001',
				channelId: 'group:880001',
				ownerId: 'user:qq_401001',
				role: 'user',
				content: line,
				now: nowTs + idx * 10_000
			});
		});

		const scanRes = shield.scanEventLedger({ groupId: '880001', limit: 200, reevaluateAuto: true });
		assert.equal(scanRes.rehabilitated, 1);
		assert.deepEqual(scanRes.rehabilitatedIds, ['401001']);
		assert.equal(shield.isShielded('401001'), null);
		assert.equal(shield.isMasterOrWhitelisted('401001'), true);

		// Route contract check
		const handler = createRoutesHandler({
			db,
			gate: { snapshot: () => ({ ready: true }) },
			getConfig: () => cfg,
			saveConfig: () => cfg,
			fishShield: shield
		});
		const postRes = await invokeRoute(handler, 'POST', '/learning/shield', {
			action: 'allow_humanlike',
			userId: '401002',
			nickname: '小团（主人100001）',
			groupId: '880001'
		});
		assert.equal(postRes.statusCode, 200);
		assert.equal(postRes.data.ok, true);
		assert.equal(postRes.data.results[0].highHumanlike, true);

		const getRes = await invokeRoute(handler, 'GET', '/learning/shield');
		assert.equal(getRes.statusCode, 200);
		assert.ok(Array.isArray(getRes.data.humanlikeProfiles));
		assert.ok(getRes.data.adaptiveRules && getRes.data.adaptiveRules.version >= 1);
		assert.ok(getRes.data.entries.some((e) => e.user_id === '401002' && e.isHighHumanlike === true));
	} finally {
		db.close();
	}
});
