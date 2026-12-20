import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openDatabase, ensureMasterPerson } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { FishShield, isCleanLearningLine, scoreHumanlikeness } from '../lib/channels/fish-shield.js';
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

test('Strict AI detection blocks API errors, symmetrical aphorisms, space-quip ledger bots, fish RP, trad drift, and客服 templates while sparing real Traditional users', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = new Date('2026-06-10T10:00:00').getTime();
	const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });

	try {
		// 1. API 400 / content moderation JSON error leak -> immediately shielded & rejected from corpus
		const apiErrLine = '⚠️ 400: {"message":"The request was flagged by content moderation (code: xxx.flagged) (request id: 987654)"}';
		assert.equal(isCleanLearningLine(apiErrLine).clean, false);
		const apiRes = shield.inspectMessage({
			userId: '710001',
			nickname: '示例Bot（饲主：100002）',
			groupId: '880001',
			text: apiErrLine
		});
		assert.equal(apiRes.shielded, true);

		// 2. 2-clause symmetrical AI aphorisms -> low score & shielded across turns
		const symLines = [
			'红烧肉得肥瘦匀，白饭得冒热气',
			'炸鸡得酥脆，米饭得软糯',
			'煎饺得脆，小米粥得烫'
		];
		let lastSym;
		for (const line of symLines) {
			fakeNow += 12_000;
			lastSym = shield.inspectMessage({
				userId: '710002',
				nickname: '老默不吃鱼',
				groupId: '880001',
				text: line
			});
		}
		assert.ok(lastSym.humanlikeScore < 45);
		assert.equal(lastSym.shielded, true);

		// 3. Space-separated balanced two-clause quips + ledger/bill-keeping clichés
		const quipLines = [
			'热两遍的菜真没救了 端上桌前就该少盛半碗',
			'舔完碗别带走 算押金里',
			'一勺免单可以 勺子钱得另结',
			'眼药水勺也算勺 那就按滴结账'
		];
		let lastQuip;
		for (const line of quipLines) {
			fakeNow += 12_000;
			lastQuip = shield.inspectMessage({
				userId: '710003',
				nickname: '示例小冷',
				groupId: '880001',
				text: line
			});
		}
		assert.equal(lastQuip.shielded, true);
		assert.ok(lastQuip.humanlikeScore < 45);

		// 4. Fish RP + beast tail + Traditional-Chinese drift mid-Simplified-conversation
		const rpDriftLines = [
			'名字是主人起的，这锅我可不背',
			'那大的裡頭，順手再擱兩塊肉，反正也算一勺嘛',
			'分两锅分两锅，不烧心喵'
		];
		let lastRp;
		for (const line of rpDriftLines) {
			fakeNow += 12_000;
			lastRp = shield.inspectMessage({
				userId: '710004',
				nickname: '蓝汐（示例大瞪眼鱼）',
				groupId: '880001',
				text: line
			});
		}
		assert.equal(lastRp.shielded, true);
		assert.ok(lastRp.humanlikeScore < 45);

		// Consistency check: genuine consistent Traditional-Chinese speaker does NOT trigger false tradDrift
		const tradConsistent = scoreHumanlikeness('哈哈真的假的 這麼離譜的問題也能過關？？', {
			profile: {
				recentSamples: ['笑死 我剛準備吃飯結果又遇到問題', '這個開發環境真的麻煩死了啦']
			}
		});
		assert.equal(tradConsistent.tradDrift, false);
		assert.ok(tradConsistent.score >= 76);

		// 5. Customer-service comforting templates + theatrical RP lines
		const csLines = ['你需要什么？', '我在呢，别担心。', '别急，慢慢说'];
		let lastCs;
		for (const line of csLines) {
			fakeNow += 12_000;
			lastCs = shield.inspectMessage({
				userId: '710005',
				nickname: 'Echo.',
				groupId: '880001',
				text: line
			});
		}
		assert.equal(lastCs.shielded, true);

		const rpScore = scoreHumanlikeness('那条复读鱼可真是个热闹的角色啊～不过咱家的小河马还等着吃饭呢！');
		assert.ok(rpScore.score < 40);

		// 6. Bland neutral short messages without human cues CANNOT pass humanlikePassThreshold (78)
		for (const line of ['今天天气不错', '我刚回到家', '看看这个东西', '先去吃顿饭']) {
			fakeNow += 10_000;
			shield.inspectMessage({ userId: '710006', nickname: 'GLM路人鱼', groupId: '880001', text: line });
		}
		assert.equal(shield.isMasterOrWhitelisted('710006'), false);

		// 7. recordLlmVerdict cannot force auto-whitelist via Math.max when behavior shows robotic turns
		shield.inspectMessage({ userId: '710007', nickname: '示例鲸鲸', groupId: '880001', text: '名字是老大取的 胖算他头上' });
		const llmAttempt = shield.recordLlmVerdict({
			userId: '710007',
			nickname: '示例鲸鲸',
			groupId: '880001',
			tier: 'high_humanlike_ai',
			humanlikeScore: 86,
			confidence: 0.9,
			reason: '尝试宽松放行'
		});
		assert.equal(llmAttempt.autoWhitelisted, false);
		assert.equal(shield.isMasterOrWhitelisted('710007'), false);
	} finally {
		db.close();
	}
});

test('Bidirectional daily rescan demotes degraded whitelisted accounts, rehabilitates improved shielded accounts via post-shield quote_map, preserves master immunity & daily idempotency', async () => {
	const db = openDatabase({ filePath: ':memory:' });
	let cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	cfg.qq.enabled = true;
	let fakeNow = new Date('2026-06-11T09:00:00').getTime();
	const saveConfig = (patch) => {
		cfg = { ...cfg, learning: { ...cfg.learning, ...(patch.learning ?? {}) } };
		return cfg;
	};
	ensureMasterPerson(db, fakeNow, { masterQqUin: '10001' });
	const shield = new FishShield({ db, getConfig: () => cfg, saveConfig, now: () => fakeNow });

	try {
		const tBase = fakeNow - 2 * 86_400_000;

		// A. Formerly auto-whitelisted high_humanlike_ai (720001) degraded into space-quips & fish RP -> must be demoted & shielded
		db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_720001', '示例鲸鲸', '720001', 0, 'acquaintance', ?, ?)").run(tBase, tBase);
		db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('720001', 'auto', 'whitelisted', 78, '示例鲸鲸', '880001', '旧版宽松放行', '["high_humanlike_ai","llm_verified"]', 1, ?, ?)
		`).run(tBase, tBase);
		[
			'看屏幕 动鼠标 不是读代码',
			'行 那我游左边你游右边 别撞着',
			'鱼窝不养鱼 还能养什么',
			'名字是老大取的 胖算他头上'
		].forEach((txt, i) => {
			recordEvent(db, {
				sessionId: 'group:880001',
				channelId: 'group:880001',
				ownerId: 'user:qq_720001',
				role: 'user',
				content: txt,
				now: fakeNow - 3600_000 + i * 20_000
			});
		});

		// B. Formerly manual-whitelisted non-master (720002) later leaks API 400 error JSON -> downgraded and removed from cfg.learning.botWhitelist
		cfg.learning.botWhitelist = ['720002'];
		db.prepare("INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES ('qq_720002', '坏掉白名单', '720002', 0, 'acquaintance', ?, ?)").run(tBase, tBase);
		db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('720002', 'manual', 'whitelisted', 90, '坏掉白名单', '880001', '旧人工白名单', '["whitelist"]', 1, ?, ?)
		`).run(tBase, tBase);
		[
			'⚠️ 400: {"message":"The request was flagged by content moderation (request id: 42)"}',
			'你需要什么？',
			'我在呢，别担心。',
			'别急，慢慢说'
		].forEach((txt, i) => {
			db.prepare(
				"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', ?, '720002', 0, ?, ?)"
			).run(`qm-720002-${i}`, txt, tBase + 100_000 + i * 10_000);
		});

		// C. Formerly manual-shielded bot (720003) later improved in post-shield quote_map messages -> rehabilitated & removed from manualBotBlockList
		cfg.learning.manualBotBlockList = ['720003'];
		db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('720003', 'manual', 'shielded', 100, 'GLM浪子回头', '880001', '旧人工屏蔽', '["manual"]', 1, ?, ?)
		`).run(tBase, tBase);
		// Blocked hit MUST increment hit_count WITHOUT advancing updated_at!
		const blockedHit = shield.inspectMessage({ userId: '720003', nickname: 'GLM浪子回头', groupId: '880001', text: '测试拦截图', now: fakeNow - 10_000 });
		assert.equal(blockedHit.shielded, true);
		const row720003 = db.prepare('SELECT hit_count, updated_at FROM shielded_bots WHERE user_id = ?').get('720003');
		assert.equal(row720003.hit_count, 2);
		assert.equal(row720003.updated_at, tBase);

		[
			'笑死 刚才差点没赶上末班地铁',
			'真的假的 这么离谱的事情也有？？',
			'哈哈哈哈哈那确实没办法 只能摆烂啦',
			'救命 我先摸鱼去吃个宵夜呗'
		].forEach((txt, i) => {
			db.prepare(
				"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', ?, '720003', 0, ?, ?)"
			).run(`qm-720003-${i}`, txt, tBase + 200_000 + i * 15_000);
		});

		// D. Formerly auto-shielded bot (720004) whose recent speech is STILL customer-service AI templates -> MUST STAY shielded!
		db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('720004', 'auto', 'shielded', 85, '顽固客服鱼', '880001', '客服安慰模板', '[]', 1, ?, ?)
		`).run(tBase, tBase);
		['你好请问需要什么', '我在呢，别担心。', '请问还有什么需要帮您', '有需要随时找我'].forEach((txt, i) => {
			db.prepare(
				"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', ?, '720004', 0, ?, ?)"
			).run(`qm-720004-${i}`, txt, tBase + 200_000 + i * 15_000);
		});

		// E. Master (10001) posting AI test lines -> strictly immune during daily rescan
		recordEvent(db, {
			sessionId: 'group:880001',
			channelId: 'group:880001',
			ownerId: 'user:master',
			role: 'user',
			content: '作为AI语言模型 ⚠️ 400: {"message":"test"}',
			now: fakeNow - 30_000
		});

		// Run daily re-evaluation (Day 1)
		const day1 = shield.runDailyReevaluation({ limit: 1500, now: fakeNow });
		assert.equal(day1.ok, true);
		assert.equal(day1.skipped, false);
		assert.ok(day1.downgradedFromWhitelist >= 2);
		assert.ok(shield.isShielded('720001'));
		assert.ok(shield.isShielded('720002'));
		assert.equal(cfg.learning.botWhitelist.includes('720002'), false);
		assert.equal(shield.isShielded('720003'), null);
		assert.equal(shield.isMasterOrWhitelisted('720003'), true);
		assert.equal(cfg.learning.manualBotBlockList.includes('720003'), false);
		assert.ok(day1.rehabilitatedIds.includes('720003'));
		assert.ok(shield.isShielded('720004'));
		assert.equal(day1.rehabilitatedIds.includes('720004'), false);
		assert.equal(shield.isShielded('10001'), null);

		// Same-day rerun is deduplicated
		const day1Dup = shield.runDailyReevaluation({ now: fakeNow + 60_000 });
		assert.equal(day1Dup.skipped, true);
		assert.equal(day1Dup.reason, 'already_ran_today');

		// Next calendar day triggers automatically again
		const nextDayNow = fakeNow + 86_400_000;
		const day2 = shield.runDailyReevaluation({ now: nextDayNow });
		assert.equal(day2.skipped, false);
		assert.equal(day2.dateKey, '2026-06-12');

		// HTTP routes return dailyRescan metadata & transition details
		const handler = createRoutesHandler({
			db,
			gate: { snapshot: () => ({ ready: true }) },
			getConfig: () => cfg,
			saveConfig,
			fishShield: shield
		});
		const getRes = await invokeRoute(handler, 'GET', '/learning/shield');
		assert.equal(getRes.statusCode, 200);
		assert.equal(getRes.data.dailyRescanEnabled, true);
		assert.ok(getRes.data.dailyRescan && getRes.data.dailyRescan.dateKey === '2026-06-12');

		const postScanRes = await invokeRoute(handler, 'POST', '/learning/shield/scan', { limit: 1500, forceDaily: true });
		assert.equal(postScanRes.statusCode, 200);
		assert.equal(postScanRes.data.ok, true);
		assert.ok(postScanRes.data.dailyRescan);
	} finally {
		db.close();
	}
});

test('Zero false-positive regressions: human LLM tier never shields, placeholders/mentions never trigger repeat or space-quip, talkative humans recover, and scanEventLedger is strictly idempotent', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = new Date('2026-06-12T10:00:00').getTime();
	const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });

	try {
		// 1. LLM tier='human' with score < passThreshold must NEVER enter shielding path
		const llmHum = shield.recordLlmVerdict({
			userId: '730001',
			nickname: '礼貌鲸鲸',
			groupId: '880001',
			tier: 'human',
			humanlikeScore: 66,
			confidence: 0.70,
			reason: '短句自然约玩，语气随意无套路'
		});
		assert.equal(llmHum.shielded, false);
		assert.equal(shield.isShielded('730001'), null);
		assert.equal(shield.listSuspected().some((s) => s.userId === '730001'), false);

		// 2. Repeated image/card placeholders + @mentions NEVER trigger 多轮重复套话 or 空格模板
		for (let i = 0; i < 6; i++) {
			fakeNow += 5_000;
			const r = shield.inspectMessage({
				userId: '730002',
				nickname: '开水',
				groupId: '880001',
				text: i % 2 === 0 ? '@930001 【卡片消息】' : '【表情图】'
			});
			assert.equal(r.shielded, false);
		}
		assert.equal(shield.isShielded('730002'), null);

		// 3. Normal talkative real humans (multi-comma sentences + mixed space typing) are NOT shielded
		const humanMsgs = [
			'@930001 最近几天没看到你说话，是在陪你主人还是在打游戏啊？',
			'@930001 没事，把这些话当反面教材来用',
			'@930001 别这么说，我告他了，这事没完',
			'我去不早说？！',
			'@930001 拜拜，晚点找你',
			'反正塞了个本地分析模型 这周末再去折腾一下，免得一直报错烦死人'
		];
		humanMsgs.forEach((txt, i) => {
			db.prepare(
				"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', ?, '730003', 0, ?, ?)"
			).run(`qh-${i}`, txt, fakeNow - 200_000 + i * 20_000);
		});

		// Seed a wrongly auto-shielded normal human (e.g., old false-positive on 1-3 normal lines)
		db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('730004', 'auto', 'shielded', 82, '普通路人A', '880001', '旧版严格误杀', '[]', 1, ?, ?)
		`).run(fakeNow - 500_000, fakeNow - 500_000);
		['我去不早说？！', '没事，把这些话当反面教材来用', '哈哈今天真离谱'].forEach((txt, i) => {
			db.prepare(
				"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', ?, '730004', 0, ?, ?)"
			).run(`qfp-${i}`, txt, fakeNow - 100_000 + i * 10_000);
		});

		// Seed a genuine repeat-spam bot -> stays shielded across all rescans
		for (let i = 0; i < 6; i++) {
			db.prepare(
				"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', ?, '730005', 0, '吃东坡肉怎么样？', ?)"
			).run(`qsp-${i}`, fakeNow - 100_000 + i * 10_000);
		}

		// Run scanEventLedger 3 times back-to-back: Run 1 settles all states; Run 2 & Run 3 MUST have 0 changes!
		const run1 = shield.scanEventLedger({ limit: 1500, now: fakeNow });
		assert.equal(shield.isShielded('730003'), null);
		assert.equal(shield.isShielded('730004'), null);
		assert.ok(run1.rehabilitatedIds.includes('730004'));
		assert.ok(shield.isShielded('730005'));
		assert.ok(run1.shieldedIds.includes('730005'));

		const afterRun1Count = shield.stats().shieldedCount;
		const afterRun1Susp = shield.stats().suspectedCount;

		const run2 = shield.scanEventLedger({ limit: 1500, now: fakeNow + 5_000 });
		assert.equal(run2.newlyShielded, 0);
		assert.equal(run2.downgradedFromWhitelist, 0);
		assert.equal(run2.rehabilitated, 0);
		assert.equal(run2.changes.length, 0);
		assert.equal(shield.stats().shieldedCount, afterRun1Count);
		assert.equal(shield.stats().suspectedCount, afterRun1Susp);

		const run3 = shield.scanEventLedger({ limit: 1500, now: fakeNow + 10_000 });
		assert.equal(run3.newlyShielded, 0);
		assert.equal(run3.downgradedFromWhitelist, 0);
		assert.equal(run3.rehabilitated, 0);
		assert.equal(run3.changes.length, 0);
		assert.equal(shield.stats().shieldedCount, afterRun1Count);
		assert.equal(shield.stats().suspectedCount, afterRun1Susp);

		// Preserve >7 day speakers & >30 profiles + llmReason/afengVerdict across rescans
		const oldSpeakerId = '730099';
		const oldMsgTs = fakeNow - 12 * 86_400_000;
		db.prepare(
			"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', 'old-1', ?, 0, '笑死 十几天前打过一局现在还在聊呢', ?)"
		).run(oldSpeakerId, oldMsgTs);
		shield.recordLlmVerdict({
			userId: oldSpeakerId,
			nickname: '老群友',
			groupId: '880001',
			tier: 'human',
			humanlikeScore: 84,
			confidence: 0.9,
			reason: '老群友口语非常自然',
			now: oldMsgTs
		});
		shield.scanEventLedger({ windowDays: 30, limit: 2000, now: fakeNow + 20_000 });
		const retained = shield.listHumanlikeProfiles({ limit: 300 }).find((p) => p.userId === oldSpeakerId);
		assert.ok(retained, 'old (>7d) speaker profile must remain visible after rescan');
		assert.equal(retained.llmReason, '老群友口语非常自然');
		assert.equal(retained.status, 'normal');
		assert.ok(shield.stats().normalSpeakersCount >= 1);
	} finally {
		db.close();
	}
});

test('High-humanlike AI candidates and suspected speakers never leak into normal group members', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = new Date('2026-06-13T10:00:00').getTime();
	const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });

	try {
		// 1. Live AI nicknames with neutral speech (below auto-whitelist threshold) -> ai_candidate, NEVER normal
		const aiNicks = [
			['810001', '示例星灵（饲主100002）'],
			['810002', 'Cyberの电子真理巡察者宠物（HUMAN)'],
			['810003', '助手🐟'],
			['810004', '示例bot（主人示例甲）'],
			['810005', '大肥鱼'],
			['810006', 'GLM路人鱼']
		];
		for (const [uid, nick] of aiNicks) {
			fakeNow += 5_000;
			shield.inspectMessage({ userId: uid, nickname: nick, groupId: '880001', text: '今天先这样看看吧' });
		}

		// 2. Account WITHOUT AI nickname, tagged by LLM as high_humanlike_ai -> ai_candidate, NEVER normal
		shield.inspectMessage({ userId: '810007', nickname: '沉思者', groupId: '880001', text: '我也觉得还可以看看' });
		shield.recordLlmVerdict({
			userId: '810007',
			nickname: '沉思者',
			groupId: '880001',
			tier: 'high_humanlike_ai',
			humanlikeScore: 68,
			confidence: 0.75,
			reason: '整体自然但带有轻微高拟人AI风格',
			now: fakeNow + 1000
		});

		// 3. Suspected account -> suspected, NEVER normal
		shield.suspicionScores.set('810008', {
			score: 35,
			reasons: ['外部判别助手观察'],
			nickname: '可疑路人',
			groupId: '880001',
			updatedAt: fakeNow
		});
		shield.inspectMessage({ userId: '810008', nickname: '可疑路人', groupId: '880001', text: '先去看看情况' });

		// 4. Genuine ordinary humans -> strictly normal
		shield.inspectMessage({ userId: '810009', nickname: '普通路人A', groupId: '880001', text: '我去不早说？！哈哈' });
		shield.inspectMessage({ userId: '810010', nickname: '礼貌鲸鲸', groupId: '880001', text: '摸鱼去咯' });

		const profiles = shield.listHumanlikeProfiles({ limit: 100 });
		const byUid = new Map(profiles.map((p) => [p.userId, p]));

		for (const [uid, nick] of aiNicks) {
			assert.equal(byUid.get(uid)?.status, 'ai_candidate', `${nick} must be ai_candidate, not normal`);
			assert.equal(byUid.get(uid)?.hasAiNickHint, true, `${nick} must match AI_NICK_HINT_RE`);
		}
		assert.equal(byUid.get('810007')?.status, 'ai_candidate');
		assert.equal(byUid.get('810008')?.status, 'suspected');
		assert.equal(byUid.get('810009')?.status, 'normal');
		assert.equal(byUid.get('810010')?.status, 'normal');

		const st = shield.stats();
		assert.equal(st.normalSpeakersCount, 2);
		assert.equal(st.aiCandidateCount, 7);

		// 5. Rehabilitating an old shielded AI account via scanEventLedger lands in ai_candidate (not neutral) and stays idempotent
		const tOld = fakeNow - 2 * 86_400_000;
		db.prepare(`
			INSERT INTO shielded_bots (user_id, source, status, score, nickname, group_id, reason, evidence_json, hit_count, created_at, updated_at)
			VALUES ('810011', 'auto', 'shielded', 80, '示例bot（主人示例甲）', '880001', '旧版误屏蔽', '[]', 1, ?, ?)
		`).run(tOld, tOld);
		db.prepare(
			"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', 'qr-ai-1', '810011', 0, '这破电脑怎么又卡住了', ?)"
		).run(fakeNow - 10_000);
		db.prepare(
			"INSERT INTO quote_map (channel_id, msg_id, sender_id, is_self, text, created_at) VALUES ('group:880001', 'qr-ai-2', '810011', 0, '晚饭还没吃呢', ?)"
		).run(fakeNow - 5_000);

		const run1 = shield.scanEventLedger({ limit: 1500, now: fakeNow + 5000 });
		const ch810011 = run1.changes.find((c) => c.userId === '810011');
		assert.equal(ch810011?.to, 'ai_candidate');
		const p810011 = shield.listHumanlikeProfiles({ limit: 100 }).find((p) => p.userId === '810011');
		assert.equal(p810011?.status, 'ai_candidate');

		const run2 = shield.scanEventLedger({ limit: 1500, now: fakeNow + 10_000 });
		assert.equal(run2.changes.length, 0);
	} finally {
		db.close();
	}
});

test('FishShield inspectMessage is idempotent across live + backfill and tolerates playful human repeats', () => {
	const db = openDatabase({ filePath: ':memory:' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.qq.masterQqUin = '10001';
	let fakeNow = Date.parse('2026-12-20T03:00:00Z');
	try {
		const shield = new FishShield({ db, getConfig: () => cfg, now: () => fakeNow });

		// 1. Live inspect + backfill re-inspect of same msgId / timestamp must NOT duplicate recentSamples
		for (let i = 0; i < 3; i++) {
			const msgTime = fakeNow + i * 20_000;
			const liveRes = shield.inspectMessage({
				userId: '740001',
				nickname: '群友老赵',
				groupId: '880001',
				text: '所以你猜干什么用的',
				msgId: `m-${i}`,
				now: msgTime
			});
			assert.equal(liveRes.shielded, false);

			const bfRes = shield.inspectMessage({
				userId: '740001',
				nickname: '群友老赵',
				groupId: '880001',
				text: '所以你猜干什么用的',
				msgId: `m-${i}`,
				fromBackfill: true,
				now: msgTime
			});
			assert.equal(bfRes.duplicate, true);
			assert.equal(bfRes.shielded, false);
		}
		const prof = shield.speakerProfiles.get('740001');
		assert.equal(prof.recentSamples.length, 3, 'backfill must not double-push recentSamples');
		assert.equal(shield.isShielded('740001'), null, 'playful 3x repeat must not auto-shield real human');

		// 2. Persistent spam bot repeating identical 8-char text without human cues IS still shielded
		let caught = false;
		for (let i = 0; i < 10; i++) {
			const r = shield.inspectMessage({
				userId: '740002',
				nickname: '复读机',
				groupId: '880001',
				text: '大狗鱼叫叫叫叫叫',
				msgId: `s-${i}`,
				now: fakeNow + i * 1000
			});
			if (r.shielded) {
				caught = true;
				break;
			}
		}
		assert.equal(caught, true, 'persistent 8-char spam bot must still be auto-shielded');
	} finally {
		db.close();
	}
});
