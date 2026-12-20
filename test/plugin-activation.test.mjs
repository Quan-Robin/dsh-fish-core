import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { apply, inject, name } from '../lib/index.js';
import { buildPanelHtmlSnapshot } from '../lib/client-model.js';
import { openDatabase, setKv } from '../lib/memory/db.js';

test('Plugin activates cleanly in DSH Next desktop profile without peer deps and mounts /status + /gate', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-core-act-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	process.env.FISH_CORE_DATA_DIR = dir;

	let registeredPrefix = '';
	let routeHandler = null;
	const tools = [];
	const toolDefs = new Map();
	const cleanups = [];

	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		webServer: {
			register: ({ path, prefix, handler }) => {
				registeredPrefix = path ?? prefix;
				routeHandler = handler;
				return () => {};
			}
		},
		tools: {
			register: (def) => {
				tools.push(def.name);
				toolDefs.set(def.name, def);
				return () => {};
			}
		},
		effect: (fn) => {
			const disposer = typeof fn === 'function' ? fn() : null;
			if (typeof disposer === 'function') cleanups.push(disposer);
			return () => {};
		},
		agents: {
			onSessionStart: () => () => {}
		}
	};

	try {
		assert.equal(name, 'dsh-fish-core');
		assert.ok(inject.includes('webServer'));
		const applyRet = await apply(fakeCtx, {});
		assert.equal(applyRet, undefined);
		assert.equal(registeredPrefix, '/api/plugins/fish-core');
		assert.deepEqual(tools.sort(), [
			'comfy_generate_image',
			'fish_forget',
			'fish_life_state',
			'fish_note_search',
			'fish_open_loop',
			'fish_persona_studio',
			'fish_qq_action',
			'fish_qzone',
			'fish_read_forward',
			'fish_recall',
			'fish_related',
			'fish_remember',
			'fish_schedule_alarm',
			'fish_send_sticker',
			'fish_shared_space',
			'fish_shield_bot',
			'fish_social_surf',
			'fish_speak_voice',
			'fish_vault_search',
			'fish_working_memory',
			'fish_worldbook_add',
			'search_meme_wiki'
		]);

		const callRaw = async (method, path, payload = null) => {
			let body = '';
			let status = 200;
			let headers = {};
			const text = payload ? JSON.stringify(payload) : null;
			const req = new Readable({
				read() {
					if (text) this.push(text);
					this.push(null);
				}
			});
			req.url = `/api/plugins/fish-core${path}`;
			req.method = method;
			req.headers = {};
			await routeHandler(req, {
				writeHead(code, hdrs = {}) { status = code; headers = hdrs; },
				end(txt) { body = Buffer.isBuffer(txt) ? txt : String(txt ?? ''); }
			});
			return { status, headers, body };
		};

		const callApi = async (method, path, payload = null) => {
			const res = await callRaw(method, path, payload);
			return JSON.parse(String(res.body));
		};

		const gateRes = await callApi('GET', '/gate');
		assert.equal(gateRes.phase, 'ready');

		const blkPost = await callApi('POST', '/qq/group-blocklist', { groupId: '998877', userId: '112233' });
		assert.equal(blkPost.ok, true);
		assert.ok(blkPost.groupBlockList.includes('998877'));

		const wbPost = await callApi('POST', '/worldbook', { scope: 'global', name: '测试世界书', keys: ['测试'], content: '全局世界书条目' });
		assert.equal(wbPost.ok, true);

		const shieldPost = await callApi('POST', '/learning/shield', { action: 'shield', userId: '2854196301', reason: '测试屏蔽其他鱼' });
		assert.equal(shieldPost.ok, true);
		const shieldGet = await callApi('GET', '/learning/shield');
		assert.equal(shieldGet.ok, true);
		assert.ok(shieldGet.entries.some((e) => e.user_id === '2854196301' && e.status === 'shielded'));

		const patchChk = await callApi('GET', '/sidecars/patches/check');
		assert.equal(patchChk.ok, true);
		assert.equal(patchChk.patchCount, 8);

		const qqCaps = await callApi('GET', '/qq/capabilities');
		assert.equal(qqCaps.ok, true);
		assert.equal(qqCaps.domainCount, 16);
		assert.ok(qqCaps.totalActions >= 160);

		const statusRes = await callApi('GET', '/status');
		assert.equal(statusRes.ok, true);
		assert.equal(statusRes.models.strategy, 's5_hybrid');
		assert.equal(statusRes.models.privateModel, 'deepseek-flash');
		assert.equal(statusRes.qq.groupBlockCount, 1);
		assert.equal(statusRes.qq.userBlockCount, 1);
		assert.equal(statusRes.learning.manualShielded, 1);
		assert.equal(statusRes.sidecars.patches.count, 8);
		assert.ok(statusRes.qqCapabilities.totalActions >= 150);

		const mwSearch = await callApi('GET', '/memewiki/search?q=kskbl');
		assert.equal(mwSearch.ok, true);
		assert.ok(mwSearch.exactMatch || (mwSearch.items && mwSearch.items.length > 0));

		const remOut = await toolDefs.get('fish_remember').execute({ content: '测试工具返回字符串' });
		const recOut = await toolDefs.get('fish_recall').execute({ query: '测试' });
		const memeOut = await toolDefs.get('search_meme_wiki').execute({ query: 'kskbl' });
		const shieldOut = await toolDefs.get('fish_shield_bot').execute({ action: 'list' });
		const stickerOut = await toolDefs.get('fish_send_sticker').execute({ action: 'list' });
		const lifeStatusOut = await toolDefs.get('fish_life_state').execute({ action: 'status' });
		const lifeMealOut = await toolDefs.get('fish_life_state').execute({ action: 'meal', note: '测试干饭' });
		const lifeInsightsOut = await toolDefs.get('fish_life_state').execute({ action: 'insights' });
		const sharedTimelineOut = await toolDefs.get('fish_shared_space').execute({ action: 'timeline' });
		for (const outVal of [remOut, recOut, memeOut, shieldOut, stickerOut, lifeStatusOut, lifeMealOut, lifeInsightsOut, sharedTimelineOut]) {
			assert.equal(typeof outVal, 'string');
		}
		for (const jsonOut of [stickerOut, lifeStatusOut, lifeMealOut, lifeInsightsOut, sharedTimelineOut]) {
			assert.equal(JSON.parse(jsonOut).ok, true);
		}

		const panel = buildPanelHtmlSnapshot(statusRes, null);
		assert.equal(panel.cards.length, 10);
		assert.ok(panel.cards.some((c) => c.id === 'qq_groups' && c.summary.includes('屏蔽群=1')));
		assert.ok(panel.cards.some((c) => c.id === 'learning_shield' && c.summary.includes('手动屏蔽鱼=1')));
		assert.ok(panel.cards.some((c) => c.id === 'sidecars'));
		assert.ok(panel.cards.some((c) => c.id === 'memewiki' && c.summary.includes('词条') || c.label.includes('梗维基')));

		const cssRes = await callRaw('GET', '/ui/panel.css');
		assert.equal(cssRes.status, 200);
		assert.ok(String(cssRes.headers['content-type'] || '').includes('text/css'));
		assert.ok(String(cssRes.body).includes(':is(.fc, .fc-page-shell)'));
		assert.ok(String(cssRes.body).includes('--dsw-alias-bg-base'));

		await callApi('POST', '/qq/config', { accessToken: 'secret-tok-12345' });
		const cfgGet = await callApi('GET', '/config');
		assert.equal(cfgGet.ok, true);
		assert.equal(cfgGet.config.qq.hasAccessToken, true);
		assert.equal(cfgGet.config.qq.accessToken, undefined);
		assert.equal(cfgGet.config.embedding.apiKey, undefined);
		assert.equal(cfgGet.config.media.voice.ttsApiKey, undefined);
		assert.equal(cfgGet.config.media.voice.sttApiKey, undefined);
		assert.ok(!JSON.stringify(cfgGet).includes('secret-tok-12345'));

		const cfgPost = await callApi('POST', '/config', {
			persona: { name: '小鱼测试' },
			models: { strategy: 'flash_only' },
			learning: { groupPrimary: false }
		});
		assert.equal(cfgPost.ok, true);
		assert.equal(cfgPost.config.persona.name, '小鱼测试');
		assert.equal(cfgPost.config.models.strategy, 'flash_only');
		assert.equal(cfgPost.config.learning.groupPrimary, false);

		const badImg = await callRaw('GET', '/media/image/file?name=../secret.png');
		assert.equal(badImg.status, 404);

		// ---- 记忆检视 / 人物档案 / 召回诊断 / 未完结事项 / 梗百科同步状态 ----
		const insAdd = await callApi('POST', '/inspector/memory-add', {
			ownerId: 'user:master',
			scope: 'private',
			kind: 'fact',
			content: '主人最喜欢喝冰美式和乌龙茶',
			importance: 0.85
		});
		assert.equal(insAdd.ok, true);
		const insAddGrp = await callApi('POST', '/inspector/memory-add', {
			ownerId: 'user:master',
			scope: 'group',
			groupId: '880002',
			kind: 'event',
			content: '昨天群里讨论了周末去爬山',
			importance: 0.7
		});
		assert.equal(insAddGrp.ok, true);

		const personsGet = await callApi('GET', '/inspector/persons');
		assert.equal(personsGet.ok, true);
		assert.ok(personsGet.persons.some((p) => p.ownerId === 'user:master'));

		const personPost = await callApi('POST', '/inspector/person', {
			ownerId: 'user:master',
			displayName: '测试主人',
			relationStage: 'close',
			affinity: 0.92
		});
		assert.equal(personPost.ok, true);
		const personGet = await callApi('GET', '/inspector/person?ownerId=user:master');
		assert.equal(personGet.ok, true);
		assert.equal(personGet.person.displayName, '测试主人');

		const insEdit = await callApi('POST', '/inspector/memory-edit', {
			id: insAdd.id,
			content: '主人现在改喝热拿铁了',
			kind: 'preference',
			importance: 0.95
		});
		assert.equal(insEdit.ok, true);
		assert.equal(insEdit.replaced, insAdd.id);

		const insOutdated = await callApi('GET', '/inspector/memories?ownerId=user:master&status=outdated');
		assert.equal(insOutdated.ok, true);
		assert.ok(insOutdated.items.some((m) => m.id === insAdd.id && m.status === 'superseded'));

		const insRestore = await callApi('POST', '/inspector/memory-restore', { id: insAdd.id });
		assert.equal(insRestore.ok, true);

		const bulkDry = await callApi('POST', '/inspector/bulk', {
			ids: [insAdd.id],
			action: 'forget',
			dryRun: true
		});
		assert.equal(bulkDry.ok, true);
		assert.equal(bulkDry.matched, 1);

		const dbgGroup = await callApi('POST', '/memory/debug', {
			ownerId: 'user:master',
			inGroup: true,
			groupId: '880002',
			query: '喝什么咖啡 爬山'
		});
		assert.equal(dbgGroup.ok, true);
		assert.ok(dbgGroup.excludedPrivateCount >= 1);
		assert.ok(dbgGroup.recalled.every((m) => m.scope !== 'private'));

		const loopAdd = await callApi('POST', '/open-loops', { ownerId: 'user:master', topic: '提醒买猫粮' });
		assert.equal(loopAdd.ok, true);
		const loopList = await callApi('GET', '/open-loops?ownerId=user:master');
		assert.ok(loopList.items.some((x) => x.id === loopAdd.id));
		const loopRes = await callApi('POST', `/open-loops/${encodeURIComponent(loopAdd.id)}/resolve`);
		assert.equal(loopRes.resolved, true);

		const targetMemeTitle = mwSearch.exactMatch?.title || mwSearch.items?.[0]?.title || 'kskbl';
		const mwGet = await callApi('GET', `/memewiki/get?title=${encodeURIComponent(targetMemeTitle)}`);
		assert.equal(mwGet.ok, true);
		assert.equal(mwGet.item.title, targetMemeTitle);
		const mwSyncSt = await callApi('GET', '/memewiki/sync');
		assert.equal(mwSyncSt.ok, true);
		assert.equal(mwSyncSt.status, 'idle');

		const mG1 = await callApi('POST', '/inspector/memory-add', {
			ownerId: 'user:master',
			scope: 'private',
			kind: 'event',
			content: '傍晚在科技园赶项目发版到九点',
			importance: 0.8
		});
		const mG2 = await callApi('POST', '/inspector/memory-add', {
			ownerId: 'user:master',
			scope: 'private',
			kind: 'event',
			content: '后来半夜点了一碗牛肉面加蛋当夜宵',
			importance: 0.7
		});
		const gStats = await callApi('GET', '/graph/stats');
		assert.equal(gStats.ok, true);
		assert.ok(gStats.total >= 1);
		const gRebuild = await callApi('POST', '/graph/rebuild', {});
		assert.equal(gRebuild.ok, true);
		assert.ok(gRebuild.scanned >= 2);
		const gNb = await callApi('GET', `/graph/neighbors?memoryId=${encodeURIComponent(mG1.id)}&ownerId=user:master&scope=private`);
		assert.equal(gNb.ok, true);
		assert.ok(gNb.neighbors.some((n) => n.id === mG2.id));
		const relToolOut = await toolDefs.get('fish_related').execute({ memoryId: mG1.id });
		assert.equal(typeof relToolOut, 'string');

		// 群聊与私聊人物分类验证
		const tmpDb = new DatabaseSync(join(dir, 'fish-core.db'));
		try {
			const nowTs = Date.now();
			tmpDb.prepare(
				"INSERT INTO person (canonical_id, display_name, qq_uin, is_master, relation_stage, created_at, updated_at) VALUES (?, ?, ?, 0, 'stranger', ?, ?)"
			).run('grp_only_01', '群友小张', '555666777', nowTs, nowTs);
		} finally {
			tmpDb.close();
		}
		await callApi('POST', '/inspector/memory-add', {
			ownerId: 'user:grp_only_01',
			scope: 'group',
			groupId: '998877',
			kind: 'fact',
			content: '小张在群里说周末去爬山'
		});
		await callApi('POST', '/inspector/memory-add', {
			ownerId: 'group:998877',
			scope: 'group',
			groupId: '998877',
			kind: 'fact',
			content: '998877 群周五晚上开黑打游戏'
		});
		await callApi('POST', '/inspector/memory-add', {
			ownerId: 'user:master',
			scope: 'group',
			groupId: '998877',
			kind: 'preference',
			content: '主人在 998877 群里提过爱喝冰美式'
		});
		const clsPersons = await callApi('GET', '/inspector/persons');
		assert.equal(clsPersons.ok, true);
		assert.ok(clsPersons.privatePersons.some((x) => x.ownerId === 'user:master'));
		assert.ok(!clsPersons.privatePersons.some((x) => x.ownerId === 'user:grp_only_01'));
		const grpMember = clsPersons.groupMembers.find((x) => x.ownerId === 'user:grp_only_01');
		assert.ok(grpMember);
		assert.equal(grpMember.category, 'group_only');
		assert.equal(grpMember.privateCount, 0);
		assert.equal(grpMember.groupCount, 1);
		const grpEntry = clsPersons.groups.find((g) => g.groupId === '998877');
		assert.ok(grpEntry);
		assert.equal(grpEntry.activeCount, 3);
		assert.equal(grpEntry.sharedCount, 1);
		assert.ok(grpEntry.speakers.some((s) => s.ownerId === 'user:grp_only_01'));
		assert.ok(grpEntry.speakers.some((s) => s.ownerId === 'user:master'));
		const grpMemRes = await callApi('GET', '/inspector/memories?scope=group&groupId=998877');
		assert.equal(grpMemRes.ok, true);
		assert.equal(grpMemRes.total, 3);
		const grpOwnerItem = grpMemRes.items.find((it) => it.owner_id === 'group:998877');
		assert.equal(grpOwnerItem?.ownerName, '群 998877');

		// 面板补全接口与统计校验
		const shieldRes = await callApi('GET', '/learning/shield');
		assert.equal(shieldRes.ok, true);
		assert.ok('shieldedCount' in shieldRes.stats);
		assert.ok('whitelistCount' in shieldRes.stats);

		const grpNoteAdd = await callApi('POST', '/notes', {
			ownerId: 'group:998877',
			scope: 'group',
			groupId: '998877',
			title: '群公告笔记',
			body: '周五八点一起打团本'
		});
		assert.equal(grpNoteAdd.ok, true);
		const grpNoteRead = await callApi('GET', `/notes/${encodeURIComponent(grpNoteAdd.id)}?ownerId=group%3A998877&scope=group&groupId=998877`);
		assert.equal(grpNoteRead.ok, true);
		assert.equal(grpNoteRead.note.title, '群公告笔记');

		const cfgSaveRes = await callApi('POST', '/config', {
			memory: { recallPolicy: 'strict' },
			expression: { frictionEnabled: false, softenPunctuation: true },
			proactive: { enabled: true, dailyCap: 5 },
			learning: { batchTriggerLines: 10, idleFlushSec: 45 }
		});
		assert.equal(cfgSaveRes.ok, true);
		assert.equal(cfgSaveRes.config.memory.recallPolicy, 'strict');
		assert.equal(cfgSaveRes.config.expression.frictionEnabled, false);
		assert.equal(cfgSaveRes.config.proactive.enabled, true);
		assert.equal(cfgSaveRes.config.learning.batchTriggerLines, 10);

		const pauseRes = await callApi('POST', '/qq/pause', { paused: true });
		assert.equal(pauseRes.ok, true);
		assert.equal(pauseRes.paused, true);
		const unpauseRes = await callApi('POST', '/qq/pause', { paused: false });
		assert.equal(unpauseRes.paused, false);

		await callApi('POST', '/slang', { scope: 'group:998877', term: '退游了', meaning: '开玩笑说不玩了' });
		const slangList = await callApi('GET', '/slang?scope=group%3A998877&limit=20');
		const targetSlang = slangList.entries.find((e) => e.term === '退游了');
		assert.ok(targetSlang?.id);
		const delSlang = await callApi('DELETE', `/slang/${encodeURIComponent(targetSlang.id)}`);
		assert.equal(delSlang.deleted, true);

		const embBackfill = await callApi('POST', '/embedding/backfill', { limit: 16 });
		assert.equal(embBackfill.ok, true);
		assert.ok(embBackfill.coverage);

		const learnBackfill = await callApi('POST', '/learning/backfill', { groupId: '998877', batchSize: 20 });
		assert.equal(learnBackfill.ok, true);

		const learnStatsRes = await callApi('GET', '/learning/stats');
		assert.equal(learnStatsRes.ok, true);
		assert.ok(Array.isArray(learnStatsRes.learner?.scopes));

		const shDetail = await callApi('GET', '/learning/shield');
		assert.equal(shDetail.ok, true);
		assert.ok(Array.isArray(shDetail.suspected));
		const scanRes = await callApi('POST', '/learning/shield/scan', { limit: 100 });
		assert.equal(scanRes.ok, true);
		assert.ok('scanned' in scanRes);
		assert.ok(Array.isArray(scanRes.suspected));

		const hwApi = await callApi('GET', '/media/hardware');
		assert.equal(hwApi.ok, true);
		assert.ok(hwApi.hardware?.platform?.label);
		assert.ok(hwApi.prompts?.image?.prompt.includes('pypi.tuna.tsinghua.edu.cn'));
		assert.ok(hwApi.prompts?.image?.prompt.includes('hf-mirror.com'));
		assert.ok(hwApi.prompts?.voice?.prompt.includes('ModelScope'));
		assert.ok(hwApi.prompts?.voice?.prompt.includes('pypi.tuna.tsinghua.edu.cn'));
	} finally {
		for (const c of [...cleanups].reverse()) {
			try { const undo = c(); if (typeof undo === 'function') undo(); } catch { /* 忽略 */ }
		}
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test('Live DSH Next rc.5 contract: sync undefined agent.followup + source.kind + (session, event) + poisoned session rotation', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-core-rc5-qq-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	const prevNoAutospawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';

	let routeHandler = null;
	const sessionSubscribers = new Set();
	const createdAgents = new Map();
	const cleanups = [];
	const seededPoisonSid = 'fish-core-private_100001-poisoned';
	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		get: (svcName) => {
			if (svcName === 'agentPresets') return { list: async () => [{ id: 'tool-executor-ptc' }, { id: 'standard' }], mount: async () => {} };
			if (svcName === 'llm') return { listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-v4-pro', 'deepseek-flash'] }] };
			return null;
		},
		webServer: {
			register: ({ handler }) => {
				routeHandler = handler;
				return () => {};
			}
		},
		tools: { register: () => () => {} },
		on: (ev, fn) => {
			if (ev === 'session/event') {
				sessionSubscribers.add(fn);
				return () => sessionSubscribers.delete(fn);
			}
			return () => {};
		},
		effect: (fn) => {
			const disposer = typeof fn === 'function' ? fn() : null;
			if (typeof disposer === 'function') cleanups.push(disposer);
			return () => {};
		},
		agents: {
			onSessionStart: () => () => {},
			get: (sid) => createdAgents.get(sid) ?? null,
			resume: async () => null,
			create: async () => null
		}
	};

	try {
		const seedDb = openDatabase({ filePath: join(dir, 'fish-core.db') });
		seedDb.prepare(`
			INSERT INTO her_sessions (session_id, channel_id, owner_id, preset_id, created_at, last_active_at)
			VALUES (?, 'private:100001', 'user:master', 'standard', 1, 1)
		`).run(seededPoisonSid);
		seedDb.close();

		await apply(fakeCtx, {
			qq: { enabled: false, masterQqUin: '100001', debounceMinMs: 0, debounceMaxMs: 0 }
		});
		assert.ok(routeHandler);

		// 验证一次性迁移：启动时自动轮换旧版 QQ 会话映射
		const runtimeDb = openDatabase({ filePath: join(dir, 'fish-core.db') });
		assert.equal(runtimeDb.prepare('SELECT count(*) as c FROM her_sessions').get().c, 0);
		runtimeDb.close();

		const dir2 = mkdtempSync(join(tmpdir(), 'fish-core-rc5-live-'));
		process.env.FISH_CORE_DATA_DIR = dir2;
		const followupCalls2 = [];
		const createdAgents2 = new Map();
		const subs2 = new Set();
		const cleanups2 = [];
		let poison2 = true;
		const poisonSid2 = 'fish-core-private_100001-bad';

		const seedDb2 = openDatabase({ filePath: join(dir2, 'fish-core.db') });
		setKv(seedDb2, 'sessions.followup_source_migrated_v2', true, 1);
		setKv(seedDb2, 'sessions.companion_preset_migrated_v4', true, 1);
		seedDb2.prepare("INSERT INTO her_sessions (session_id, channel_id, owner_id, preset_id, created_at, last_active_at) VALUES (?, 'private:100001', 'user:master', 'standard', 1, 1)").run(poisonSid2);
		seedDb2.close();

		const makeAgent2 = (sid) => {
			let cur = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'off' };
			return {
				id: sid,
				model: { current: () => cur, select: async (s) => { cur = { ...s }; } },
				followup(msg) {
					followupCalls2.push({ sid, msg });
					// 严格校验 DSH Next rc.5 / dsh-mnemon 要求：必须存在 id 与 source.kind
					assert.ok(typeof msg.id === 'string' && msg.id.length > 0, 'followup msg.id required');
					assert.equal(msg.role, 'user');
					assert.ok(Array.isArray(msg.content) && msg.content.length > 0);
					assert.equal(typeof msg.source.kind, 'string', 'msg.source.kind MUST exist');
					queueMicrotask(() => {
						if (sid === poisonSid2 && poison2) {
							poison2 = false;
							for (const s of subs2) s({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: "Cannot read properties of undefined (reading 'kind')" } } } });
							return;
						}
						for (const s of subs2) {
							s({ id: sid }, {
								type: 'assistant/message',
								data: {
									message: { content: [{ type: 'text', text: '收到啦 今天也在' }], source: { model: 'deepseek-v4-pro' } },
									usage: { inputTokens: 80, cacheReadTokens: 2000, outputTokens: 12 }
								}
							});
							s({ id: sid }, {
								type: 'turn/end',
								data: { reason: { kind: 'completed' }, usage: { inputTokens: 80, cacheReadTokens: 2000, outputTokens: 12 } }
							});
						}
					});
					// 真实 DSH Next rc.5 agent.followup 同步返回 undefined
					return undefined;
				}
			};
		};

		const ctx2 = {
			logger: { info() {}, warn() {}, error() {}, debug() {} },
			get: (k) => {
				if (k === 'llm') return { listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-v4-pro', 'deepseek-flash'] }] };
				if (k === 'agentPresets') return { list: async () => [{ id: 'tool-executor-ptc' }, { id: 'standard' }], mount: async () => {} };
				return null;
			},
			webServer: { register: () => () => {} },
			tools: { register: () => () => {} },
			on: (ev, fn) => {
				if (ev === 'session/event') { subs2.add(fn); return () => subs2.delete(fn); }
				return () => {};
			},
			effect: (fn) => {
				const d = typeof fn === 'function' ? fn() : null;
				if (typeof d === 'function') cleanups2.push(d);
				return () => {};
			},
			agents: {
				onSessionStart: () => () => {},
				get: (sid) => createdAgents2.get(sid) ?? null,
				resume: async ({ resumeSessionId }) => {
					const ag = makeAgent2(resumeSessionId);
					createdAgents2.set(resumeSessionId, ag);
					return { agent: ag };
				},
				create: async ({ sessionId }) => {
					const ag = makeAgent2(sessionId);
					createdAgents2.set(sessionId, ag);
					return { agent: ag };
				}
			}
		};

		const origWs = globalThis.WebSocket;
		const sentFrames = [];
		let fakeWsInstance = null;
		globalThis.WebSocket = class FakeSnowlumaWs {
			constructor() {
				fakeWsInstance = this;
				queueMicrotask(() => { this.onopen?.(); });
			}
			send(raw) {
				const frame = JSON.parse(raw);
				sentFrames.push(frame);
				if (frame.action === 'get_login_info') {
					queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { user_id: '2854196301', nickname: '小鱼' } }) }));
				} else if (frame.action === 'get_friend_list') {
					queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: [{ user_id: '100001', nickname: '主人' }] }) }));
				} else if (frame.action === 'send_private_msg') {
					queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { message_id: '9001' } }) }));
				} else {
					queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: null }) }));
				}
			}
			close() {}
		};

		let routeHandler2 = null;
		ctx2.webServer = {
			register: ({ handler }) => {
				routeHandler2 = handler;
				return () => {};
			}
		};

		try {
			await apply(ctx2, {
				qq: {
					enabled: true,
					wsUrl: 'ws://127.0.0.1:3001',
					masterQqUin: '100001',
					debounceMinMs: 0,
					debounceMaxMs: 0,
					offlineSyncOnConnect: false,
					markReadOnReply: false,
					typingIndicator: false
				}
			});
			assert.ok(subs2.size >= 1, 'global session/event usage subscriber registered');
			assert.ok(fakeWsInstance, 'SnowLuma WebSocket connected');

			// 等 get_login_info / get_friend_list 异步握手落定
			await new Promise((r) => setTimeout(r, 20));

			// 推送真实私聊 OneBot 事件 -> 触发 flushBatch -> poisonedSid2 失败并自动轮换 -> 新会话回发 send_private_msg
			fakeWsInstance.onmessage({
				data: JSON.stringify({
					post_type: 'message',
					message_type: 'private',
					sub_type: 'friend',
					message_id: '778899',
					user_id: '100001',
					time: Math.floor(Date.now() / 1000),
					sender: { user_id: '100001', nickname: '测试主人' },
					message: [{ type: 'text', data: { text: '测试发一条' } }],
					raw_message: '测试发一条'
				})
			});

			const deadline = Date.now() + 10000;
			while (Date.now() < deadline && !sentFrames.some((f) => f.action === 'send_private_msg')) {
				await new Promise((r) => setTimeout(r, 25));
			}

			assert.equal(followupCalls2.length, 2, 'must retry once on fresh session after poisoned session error');
			assert.equal(followupCalls2[0].sid, poisonSid2);
			assert.notEqual(followupCalls2[1].sid, poisonSid2);

			const outFrame = sentFrames.find((f) => f.action === 'send_private_msg');
			assert.ok(outFrame, 'outbound QQ private reply must be sent via SnowLuma');
			assert.equal(outFrame.params.user_id, 100001);
			assert.ok(outFrame.params.message.some((seg) => seg.type === 'text' && seg.data.text.includes('收到啦 今天也在')));

			// 校验数据库里的 her_sessions 已经更新为新会话，且真实 usage 已入账
			let statusBody = '';
			const reqSt = new Readable({ read() { this.push(null); } });
			reqSt.url = '/api/plugins/fish-core/status';
			reqSt.method = 'GET';
			reqSt.headers = {};
			await routeHandler2(reqSt, { writeHead() {}, end(t) { statusBody = String(t ?? ''); } });
			const st2 = JSON.parse(statusBody);
			assert.ok(st2.usage?.totalCalls >= 1, 'real session/event usage must be recorded');
			assert.ok(st2.usage?.totalCacheReadTokens >= 2000, 'real session/event cacheReadTokens must be recorded');
			assert.ok(st2.qq?.diagnostics && st2.qq.diagnostics.lastInboundAt > 0, 'qq diagnostics must track inbound/outbound activity');

			const checkDb2 = openDatabase({ filePath: join(dir2, 'fish-core.db') });
			const activeRow = checkDb2.prepare('SELECT session_id FROM her_sessions WHERE channel_id = ?').get('private:100001');
			assert.equal(activeRow?.session_id, followupCalls2[1].sid);
			checkDb2.close();
		} finally {
			globalThis.WebSocket = origWs;
			for (const c of [...cleanups2].reverse()) {
				try { const u = c(); if (typeof u === 'function') u(); } catch { /* ignore */ }
			}
			rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	} finally {
		for (const c of [...cleanups].reverse()) {
			try { const undo = c(); if (typeof undo === 'function') undo(); } catch { /* 忽略 */ }
		}
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		if (prevNoAutospawn === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prevNoAutospawn;
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test('QQ host integration falls back when agents.create rejects reasoningEffort, syncs differing agent.id mount, and retries empty output', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fish-core-qq-harden-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	const prevNoAutospawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';

	const origWs = globalThis.WebSocket;
	const cleanups = [];
	const subs = new Set();
	const createCalls = [];
	const selectCalls = [];
	const sentFrames = [];
	let fakeWs = null;
	let followupCount = 0;

	globalThis.WebSocket = class FakeWs {
		constructor() {
			fakeWs = this;
			queueMicrotask(() => { this.onopen?.(); });
		}
		send(raw) {
			const frame = JSON.parse(raw);
			sentFrames.push(frame);
			if (frame.action === 'get_login_info') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { user_id: '2854196302', nickname: '小鱼' } }) }));
			} else if (frame.action === 'get_friend_list') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: [{ user_id: '100001', nickname: '主人' }] }) }));
			} else if (frame.action === 'send_private_msg') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { message_id: '9002' } }) }));
			} else {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: null }) }));
			}
		}
		close() {}
	};

	const createdAgents = new Map();
	const makeFakeCtxAgent = (realId) => {
		let cur = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' };
		return {
			id: realId,
			model: {
				current: () => cur,
				select: async (sel) => { selectCalls.push(sel); cur = { ...sel }; }
			},
			followup() {
				followupCount += 1;
				const callIdx = followupCount;
				queueMicrotask(() => {
					for (const fn of subs) {
						if (callIdx === 1) {
							// 第一次：思考块输出但正文为空 -> 应自动降 low/8000 重试
							fn({ id: realId }, { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '内部思考' }] } } });
							fn({ id: realId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
						} else {
							fn({ id: realId }, { type: 'text-delta', data: { delta: '重试成功我回来啦' } });
							fn({ id: realId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
						}
					}
				});
			}
		};
	};

	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		get: (k) => {
			if (k === 'llm') return { listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-v4-pro', 'deepseek-flash'] }] };
			if (k === 'agentPresets') return { list: async () => [{ id: 'standard' }], mount: async () => {} };
			return null;
		},
		webServer: { register: () => () => {} },
		tools: { register: () => () => {} },
		on: (ev, fn) => {
			if (ev === 'session/event') { subs.add(fn); return () => subs.delete(fn); }
			return () => {};
		},
		effect: (fn) => {
			const d = typeof fn === 'function' ? fn() : null;
			if (typeof d === 'function') cleanups.push(d);
			return () => {};
		},
		agents: {
			onSessionStart: () => () => {},
			get: (sid) => createdAgents.get(sid) ?? null,
			create: async ({ sessionId, agentOptions, setup }) => {
				createCalls.push({ sessionId, agentOptions });
				if (agentOptions?.reasoningEffort !== undefined) {
					throw new Error('unsupported agentOptions.reasoningEffort');
				}
				const realId = 'host-assigned-real-sid';
				const fakePromptCtx = {
					systemPrompt: { section: () => () => {}, context: () => () => {}, suppressRuntimeContext: () => {} },
					tools: { restrict: () => {} },
					on: () => () => {}
				};
				await setup?.(fakePromptCtx);
				const ag = makeFakeCtxAgent(realId);
				createdAgents.set(realId, ag);
				return { agent: ag };
			}
		}
	};

	try {
		await apply(fakeCtx, {
			qq: {
				enabled: true,
				wsUrl: 'ws://127.0.0.1:3001',
				masterQqUin: '100001',
				debounceMinMs: 0,
				debounceMaxMs: 0,
				offlineSyncOnConnect: false,
				markReadOnReply: false,
				typingIndicator: false
			}
		});
		await new Promise((r) => setTimeout(r, 25));
		fakeWs.onmessage({
			data: JSON.stringify({
				post_type: 'message',
				message_type: 'private',
				sub_type: 'friend',
				message_id: 'm-harden-1',
				user_id: '100001',
				time: Math.floor(Date.now() / 1000),
				sender: { user_id: '100001', nickname: '测试主人' },
				message: [{ type: 'text', data: { text: '在不在呀' } }],
				raw_message: '在不在呀'
			})
		});

		const deadline = Date.now() + 8000;
		while (Date.now() < deadline && !sentFrames.some((f) => f.action === 'send_private_msg')) {
			await new Promise((r) => setTimeout(r, 25));
		}

		assert.ok(createCalls.some((c) => c.agentOptions?.reasoningEffort === 'high'));
		assert.ok(createCalls.some((c) => c.agentOptions?.reasoningEffort === undefined));
		assert.equal(followupCount, 2, 'must retry once when high-reasoning turn yields empty text');
		assert.ok(selectCalls.some((s) => s.reasoningEffort === 'low'));
		const outFrame = sentFrames.find((f) => f.action === 'send_private_msg');
		assert.ok(outFrame, 'retried QQ reply must be delivered');
		assert.ok(outFrame.params.message.some((seg) => seg.type === 'text' && seg.data.text.includes('重试成功我回来啦')));
	} finally {
		globalThis.WebSocket = origWs;
		for (const c of [...cleanups].reverse()) {
			try { const u = c(); if (typeof u === 'function') u(); } catch { /* ignore */ }
		}
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		if (prevNoAutospawn === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prevNoAutospawn;
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});

test('fish_speak_voice is allowed in group turns, uses active QQ channel automatically, and group session rotates after 24 turns', async t => {
	// 在本地白天测试普通群友的 25 轮对话；仍让打字延迟和超时按真实经过时间推进。
	const readClock = Date.now;
	const offset = new Date().setHours(14, 0, 0, 0) - readClock();
	t.mock.method(Date, 'now', () => readClock() + offset);

	const dir = mkdtempSync(join(tmpdir(), 'fish-core-grp-voice-'));
	const prevDataDir = process.env.FISH_CORE_DATA_DIR;
	const prevNoAutospawn = process.env.FISH_CORE_NO_AUTOSPAWN;
	process.env.FISH_CORE_DATA_DIR = dir;
	process.env.FISH_CORE_NO_AUTOSPAWN = '1';

	const origWs = globalThis.WebSocket;
	const origFetch = globalThis.fetch;
	const cleanups = [];
	const subs = new Set();
	const createdSessionIds = [];
	const sentFrames = [];
	const toolDefs = new Map();
	let fakeWs = null;
	let toolExecResult = null;
	let restrictionsSeen = [];

	globalThis.fetch = async (url) => {
		if (String(url).includes('/audio/speech')) {
			return new Response(Buffer.from('ID3toolvoice'), { status: 200 });
		}
		return new Response('{}', { status: 200 });
	};
	globalThis.WebSocket = class FakeWs {
		constructor() {
			fakeWs = this;
			queueMicrotask(() => { this.onopen?.(); });
		}
		send(raw) {
			const frame = JSON.parse(raw);
			sentFrames.push(frame);
			if (frame.action === 'get_login_info') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { user_id: '2854196303', nickname: '小鱼' } }) }));
			} else if (frame.action === 'get_friend_list') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: [] }) }));
			} else if (frame.action === 'send_group_msg') {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: { message_id: '9101' } }) }));
			} else {
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: frame.echo, status: 'ok', retcode: 0, data: null }) }));
			}
		}
		close() {}
	};

	const createdAgents = new Map();
	let turnReplySeq = 0;
	const makeGroupAgent = (sid) => ({
		id: sid,
		model: { current: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }), select: async () => {} },
		followup() {
			turnReplySeq += 1;
			const replyTxt = `群聊第${turnReplySeq}轮回复好耶`;
			queueMicrotask(async () => {
				if (!toolExecResult && toolDefs.has('fish_speak_voice')) {
					toolExecResult = await toolDefs.get('fish_speak_voice').execute({ text: '群里大家晚好呀' });
				}
				for (const fn of subs) {
					fn({ id: sid }, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: replyTxt }] } } });
					fn({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
				}
			});
		}
	});

	const fakeCtx = {
		logger: { info() {}, warn() {}, error() {}, debug() {} },
		get: (k) => {
			if (k === 'llm') return { listProviders: () => [{ id: 'deepseek-account', models: ['deepseek-flash'] }] };
			if (k === 'agentPresets') return { list: async () => [{ id: 'standard' }], mount: async () => {} };
			return null;
		},
		webServer: { register: () => () => {} },
		tools: {
			register: (def) => { toolDefs.set(def.name, def); return () => {}; }
		},
		on: (ev, fn) => {
			if (ev === 'session/event') { subs.add(fn); return () => subs.delete(fn); }
			return () => {};
		},
		effect: (fn) => {
			const d = typeof fn === 'function' ? fn() : null;
			if (typeof d === 'function') cleanups.push(d);
			return () => {};
		},
		agents: {
			onSessionStart: () => () => {},
			get: (sid) => createdAgents.get(sid) ?? null,
			create: async ({ sessionId, setup }) => {
				createdSessionIds.push(sessionId);
				await setup?.({
					systemPrompt: { section: () => () => {}, context: () => () => {}, suppressRuntimeContext: () => {} },
					tools: { restrict: (spec) => restrictionsSeen.push(spec.allow) },
					on: () => () => {}
				});
				const ag = makeGroupAgent(sessionId);
				createdAgents.set(sessionId, ag);
				return { agent: ag };
			}
		}
	};

	try {
		await apply(fakeCtx, {
			qq: {
				enabled: true,
				wsUrl: 'ws://127.0.0.1:3001',
				groupsEnabled: true,
				allGroups: true,
				groupMentionOnly: true,
				rateLimitPerGroupPerMin: 60,
				masterQqUin: '100001',
				debounceMinMs: 0,
				debounceMaxMs: 0,
				offlineSyncOnConnect: false,
				markReadOnReply: false,
				typingIndicator: false
			},
			media: { voice: { enabled: true, speak: 'sometimes' } }
		});
		await new Promise((r) => setTimeout(r, 25));

		// 连续跑完 25 轮（跨过 GROUP_SESSION_MAX_TURNS=24）
		for (let i = 1; i <= 25; i++) {
			const targetTextCalls = sentFrames.filter((f) => f.action === 'send_group_msg' && f.params?.message?.some((s) => s.type === 'text')).length + 1;
			fakeWs.onmessage({
				data: JSON.stringify({
					post_type: 'message',
					message_type: 'group',
					group_id: '777555',
					message_id: `gm-${i}`,
					user_id: '200002',
					time: Math.floor(Date.now() / 1000),
					sender: { user_id: '200002', nickname: '群友小王' },
					message: [{ type: 'at', data: { qq: '2854196303' } }, { type: 'text', data: { text: ` 测试群话第${i}轮` } }]
				})
			});
			const waitEnd = Date.now() + 3000;
			while (Date.now() < waitEnd && sentFrames.filter((f) => f.action === 'send_group_msg' && f.params?.message?.some((s) => s.type === 'text')).length < targetTextCalls) {
				await new Promise((r) => setTimeout(r, 5));
			}
		}

		const parsedToolOut = JSON.parse(toolExecResult || '{}');
		assert.equal(parsedToolOut.ok, true, 'fish_speak_voice without explicit channelId must send to active group channel');
		assert.equal(parsedToolOut.channelId, 'group:777555');
		assert.ok(restrictionsSeen[0].includes('fish_speak_voice'));
		assert.ok(sentFrames.some((f) => f.action === 'send_group_msg' && Array.isArray(f.params?.message) && f.params.message.some((s) => s.type === 'record')));
		assert.equal(createdSessionIds.length, 2, 'group session must automatically rotate into a fresh session after 24 turns');
	} finally {
		globalThis.WebSocket = origWs;
		globalThis.fetch = origFetch;
		for (const c of [...cleanups].reverse()) {
			try { const u = c(); if (typeof u === 'function') u(); } catch { /* ignore */ }
		}
		if (prevDataDir === undefined) delete process.env.FISH_CORE_DATA_DIR;
		else process.env.FISH_CORE_DATA_DIR = prevDataDir;
		if (prevNoAutospawn === undefined) delete process.env.FISH_CORE_NO_AUTOSPAWN;
		else process.env.FISH_CORE_NO_AUTOSPAWN = prevNoAutospawn;
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
});
