import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { ensureMasterPerson, getKv, openDatabase, setKv } from '../lib/memory/db.js';
import { addMemory, recordEvent, forgetMemory, addOpenLoop } from '../lib/memory/store.js';
import * as policy from '../lib/memory/policy-gate.js';
import * as sleep from '../lib/memory/sleep-compute.js';
import * as dream from '../lib/memory/dream-proposals.js';
import * as backup from '../lib/memory/backup.js';
import * as full from '../lib/memory/full-backup.js';
import * as slang from '../lib/dialogue/batch-learner.js';
import * as cards from '../lib/life/card-edition.js';
import * as work from '../lib/life/pursuits.js';
import { runLifeTick } from '../lib/life/tick.js';
import { createRoutesHandler } from '../lib/routes.js';
import { mountApiGate, resolveRouteAuthPolicy, ROUTE_PREFIX } from '../lib/host/gate.js';

const DAY = 86400000, T = Date.parse('2026-01-01T00:00:00+08:00');
const master = 'user:master';
function tank(t) {
	const db = openDatabase({ filePath: ':memory:' });
	ensureMasterPerson(db, T);
	t.after(() => db.close());
	return db;
}
const changes = db => db.prepare('SELECT total_changes() n').get().n;
const sheetKey = arc => 'companion:' + JSON.stringify(arc.owner_id) + ':cards:' + arc.id;

test('M3 | 冻结契约：无命中逐字不动，强证据保留；弱证据去掉假原话、承诺和伪和解', () => {
	const gate = policy.evaluateOutboundEpistemicGate;
	const raw = '  你当时原话就是：“纸船靠岸了”。\n';
	assert.deepEqual(gate(raw), { ok: true, action: 'allow', reason: '', sanitizedText: raw,
		silentLeak: { leaked: false, matchedIds: [], matchedTokens: [] },
		overclaim: { detected: false, matchedPhrases: [], highestTier: 'E1_verbatim_user' } });
	for (const highestTier of ['E3_summary_only','E3_rollup_summary','E4_assistant_inference','E5_group_hearsay']) {
		for (const phrase of ['你上次亲口说过','你明明答应过','你当时原话就是','你亲口承诺过','我们明明说好了']) {
			const result = gate('嗯。' + phrase + '：“周六去河边”。', { highestTier, isDirectQuery: true });
			assert.equal(result.action, 'downgrade', phrase);
			assert.equal(result.ok, false);
			assert.ok(result.overclaim.matchedPhrases.includes(phrase));
			assert.match(result.sanitizedText, /^嗯。.*周六去河边。$/);
			assert.doesNotMatch(result.sanitizedText, /亲口|答应|明明|原话|承诺|置信|证据|“|”/);
		}
		for (const text of ['不是你亲口说过的。','我没说你答应过。','你上次说不定有空。','比如“你明明答应过”这种话，很伤人。']) {
			assert.equal(gate(text, { highestTier }).action, 'allow', text);
		}
	}
	for (const highestTier of ['E1_verbatim_user', 'E2_confirmed_evolution','E6_manual_profile']) {
		assert.equal(gate(raw, { highestTier }).sanitizedText, raw);
	}
});

test('M3 | 双命中优先拦截；直接问只解开静默；安全句也不能碰第二个静默词', () => {
	const silentConstraints = Object.freeze([{ id: 'a', content: '盐灯' }, { id: 'b', content: '换个话题' }]);
	const text = '你明明答应过要买盐灯。';
	const result = policy.evaluateOutboundEpistemicGate(text, { silentConstraints, highestTier: 'E4_assistant_inference' });
	assert.equal(result.action, 'block');
	assert.equal(result.ok, false);
	assert.deepEqual(result.silentLeak, policy.checkSilentPolicyLeak(text, silentConstraints));
	assert.ok(result.overclaim.detected && result.sanitizedText);
	assert.ok(!policy.checkSilentPolicyLeak(result.sanitizedText, silentConstraints).leaked);
	assert.equal(policy.evaluateOutboundEpistemicGate(text, { silentConstraints, isDirectQuery: true }).action, 'allow');
	assert.equal(policy.evaluateOutboundEpistemicGate(text, { silentConstraints, highestTier:'E5_group_hearsay', isDirectQuery:true }).action, 'downgrade');
	assert.equal(policy.evaluateOutboundEpistemicGate('说回盐灯', { silentConstraints, scope: 'group' }).action, 'block');
	assert.equal(policy.evaluateOutboundEpistemicGate('雨巷手稿', { silentConstraints:[{ id:'x', keywords:'雨巷手稿,初稿' }] }).action, 'block');
});

test('M4 | 两种半写备份必须在恢复前拒绝，缺失校验不能以“自愈”放行', t => {
	const db = tank(t);
	const raw = full.exportFullBackup(db);
	delete raw.sha256;
	assert.equal(full.inspectFullBackup(raw).ok, false);
	const light = backup.exportBackupSnapshot(db);
	delete light.memories;
	assert.equal(backup.importBackupSnapshot(db, light).ok, false);
});

test('M4 | 同 ID 相互矛盾的两行不能制造出两位独立发言人', async t => {
	const db = tank(t);
	const learner = new slang.BatchSlangLearner({ db, now: () => T });
	const lines = ['alpha','beta'].map(userId => ({ msgId:'ambiguous', userId, text:'今天这个「借风人」太有意思啦', ts:T }));
	const result = await learner.learnFromMessages({ lines });
	assert.equal(result.learned, 0);
	assert.equal(slang.listSlangAudit(db)[0].ambiguous, 2);
});

function makeWork(db, category, suggest, { seed = 42, start = T, marginUntil = start + 20 * DAY, until = 0 } = {}) {
	const arc = work.ensurePursuitForInterest(db, { category, topic:'海盐小册', now:start });
	const sheet = getKv(db, sheetKey(arc));
	const userText = typeof suggest === 'function' ? suggest(sheet.cards) : suggest;
	const fork = userText && work.applyUserInfluenceFork(db, { arcId:arc.id, userText, marginUntil, until, now:start + 1 });
	if (fork) assert.equal(fork.queued, true);
	const now = start + 12 * DAY;
	for (let ts = start + 1800000; ts < now; ts += 3600000) {
		runLifeTick({ db, now:ts, dtMinutes:60, seed });
		if (db.prepare('SELECT stage FROM pursuit_arcs WHERE id=?').get(arc.id).stage === 'completed') break;
	}
	assert.equal(work.getPursuitWithSteps(db, arc.id, { now }).stage, 'completed');
	return { arc, fork, now, sheet:getKv(db, sheetKey(arc)) };
}

test('页边 | 六张散卡全配对 × 三个种子：从建议而非预期答案找到 36 处，9 处原已同页', t => {
	let matched = 0, same = 0, mechanical = 0, withdrawn = 0;
	for (const seed of [7,42,113]) for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) {
		const db = openDatabase({ filePath: ':memory:' });
		try {
			ensureMasterPerson(db, T);
			const { arc, fork, now, sheet } = makeWork(db, 'reading', c => c[j].caption + '和' + c[i].caption + '放同一页', { seed });
			const before = changes(db);
			const diff = cards.readCardMarginDiff(db, arc, { now });
			const original = cards.readCardEdition(db, arc, now).original;
			if ((i >> 1) === (j >> 1)) {
				assert.equal(diff, null);
				same++;
			} else {
				assert.equal(diff.type, 'paired');
				assert.deepEqual(new Set([diff.pivot, diff.new]), new Set([sheet.cards[i].caption, sheet.cards[j].caption]));
				assert.ok(original.includes(diff.old));
				const first = sheet.original.flat().find(k => !sheet.layout.some(pair => pair.includes(k) && pair.includes(k ^ 1)));
				if (first === i || first === j) mechanical++;
				matched++;
			}
			assert.equal(changes(db), before);
			assert.ok(work.withdrawPursuitSuggestion(db, { stepId:fork.stepId, now:now+1 }).ok);
			assert.equal(cards.readCardMarginDiff(db, arc, { now:now+2 }), null);
			const after = cards.readCardEdition(db, arc, now+2);
			assert.equal(after.status, 'original');
			assert.equal(after.original, original);
			withdrawn++;
		} finally { db.close(); }
	}
	assert.deepEqual([matched, same, mechanical, withdrawn], [36,9,18,45]);
	t.diagnostic(JSON.stringify({ matched, same, mechanical, withdrawn }));
});

function utter(db, content, now, fields = {}) {
	const sourceEventId = recordEvent(db, { channelId:'dsh:main', content, now });
	const atom = addMemory(db, { content, kind:'event', keywords:'打样', sourceEventId, now, bypassGate:true, ...fields });
	assert.ok(atom.stored);
	return { id:atom.id, event:sourceEventId };
}

test('M4 | 四种处置来自独立证据，夜间增量只计算一次；复制爱好、touch 和脚本不产生候选', async t => {
	const db = tank(t);
	const at = T + 121 * DAY;
	const stale = utter(db,'上次随手记的一张车票',T,{ kind:'fact', importance:0.2 });
	utter(db,'旧票留在画册里',T,{ kind:'fact', favorite:true, importance:0.2 });
	utter(db,'打样时第一张纸起了皱',at - 2*DAY);
	utter(db,'我喜欢在雨里散步',at - 99,{ kind:'preference' });
	addMemory(db, { kind:'episode', content:'打样已经全部收尾了', speakerRole:'assistant', keywords:'打样', now:at-3 });
	const a = await sleep.sleepCompute(db,{ force:true, now:at });
	assert.equal(a.consolidation.quiet,true);
	assert.deepEqual(a.consolidation.decisions.filter(d => d.action === 'archive_low_utility').map(d => d.sourceIds[0]),[stale.id]);
	const second = utter(db,'打样换了棉纸，边角终于平了',at+1);
	const feedback = utter(db,'更正，封面题名用山间邮',at+2,{ kind:'correction', keywords:'封面' });
	const outcome = db.prepare(`INSERT INTO sticker_events VALUES (?, 'leaf', 'user:master', ?, ?, 0, ?)`);
	outcome.run('a','private:fixture','replied',at-1);
	outcome.run('b','group:fixture','complained',at+2);
	assert.equal(sleep.evaluateConsolidationMeta(db,{ since:at, now:at+2 }).proposals.length,2);
	outcome.run('c','private:fixture','complained',at+3);
	const before = changes(db);
	const meta = sleep.evaluateConsolidationMeta(db,{ since:at, now:at+5 });
	assert.deepEqual(new Set(meta.decisions.map(d => d.action)),new Set(['keep_verbatim','abstract_revisable','reopen','archive_low_utility']));
	assert.deepEqual(meta.proposals.map(d => d.basis),['different_outcomes','explicit_feedback','new_experience']);
	assert.equal(changes(db),before);
	assert.doesNotMatch(JSON.stringify(meta),/雨里|山间邮|打样|车票/);
	const b = await sleep.sleepCompute(db,{ force:true, now:at+5 });
	assert.deepEqual(b.consolidation,meta);
	db.prepare('UPDATE memory_atoms SET updated_at = ?').run(at+8);
	utter(db,'打样换了棉纸，边角终于平了',at+8);
	assert.ok((await sleep.sleepCompute(db,{ force:true, now:at+10 })).consolidation.quiet);
	// 消去所有活跃来源，重放同一窗口也不能把旧结论带回来。
	db.prepare("DELETE FROM sticker_events WHERE id = 'c'").run();
	forgetMemory(db,feedback.id,at+11);
	db.prepare("UPDATE event_ledger SET content = '[本轮不记忆]' WHERE content LIKE '打样换了%'").run();
	assert.ok(sleep.evaluateConsolidationMeta(db,{ since:at, now:at+12 }).quiet);
	assert.ok(!JSON.stringify(sleep.evaluateConsolidationMeta(db,{ now:at+12 })).includes(second.id));
	assert.equal(db.prepare('SELECT count(*) n FROM dream_proposals').get().n,0);
	assert.equal(db.prepare('PRAGMA user_version').get().user_version,2);
});

test('M4 | 待确认需要问题原话及完整证据，撤掉一端连已生成的旧提案也不可用', t => {
	const db = tank(t);
	const first = utter(db,'雨天我坐末班车',T);
	const second = utter(db,'今天又坐了末班车',T+1);
	const cueId = recordEvent(db,{ content:'其实我最近改骑车了', channelId:'dsh:main', now:T+3 });
	db.prepare(`INSERT INTO insight_nodes (id, state, statement, evidence_ids_json, reopen_reason, reopen_cue_id, reopened_at, created_at, updated_at)
		VALUES ('ins', 'reopened', '通勤印象', ?, 'polar:其实我最近改骑车了', ?, ?, ?, ?)`)
		.run(JSON.stringify([first.id,second.id]),cueId,T+3,T+2,T+3);
	const read = () => dream.evaluateConsolidationMeta(db,{ since:T+2, now:T+7 });
	assert.equal(read().proposals[0].basis,'challenged_impression');
	const [pending] = dream.generateDreamProposals(db,{ now:T+4 });
	assert.ok(pending);
	policy.setMemoryPolicy(db,{ memoryId:first.id, patch:{ allowInLearning:false }, now:T+5 });
	assert.equal(read().proposals.length,0);
	assert.equal(dream.applyDreamProposal(db,pending.id,{ now:T+6 }).ok,false);
	assert.equal(dream.listDreamProposals(db,{ now:T+7 }).length,0);
	assert.equal(dream.generateDreamProposals(db,{ now:T+8 }).length,0);
});

test('M4 | 按需目录只含本人可投影的短题名和未完事项，撤回、禁学、跨群、过期与未来都不出现', t => {
	const db = tank(t);
	const one = utter(db,'这次打样用再生纸',T);
	utter(db,'折页保密',T+1,{ keywords:'折页', policy:{ canProactivelyMention:false } });
	utter(db,'纸张另买',T+1,{ keywords:'纸张', policy:{ allowInLearning:false } });
	utter(db,'错金封面',T+1,{ keywords:'错金', validFrom:T+9 });
	addMemory(db,{ ownerId:'user:guest', content:'远山的留白', keywords:'远山', now:T });
	addOpenLoop(db,{ topic:'山间邮', detail:'私密细节', now:T });
	addOpenLoop(db,{ scope:'group', groupId:'pine', topic:'车站', now:T });
	addOpenLoop(db,{ topic:'远期书稿', now:T+10 });
	addOpenLoop(db,{ topic:'过期书稿', dueAt:T-181*DAY, now:T-182*DAY });
	const before = changes(db);
	const read = opts => sleep.readMemoryTOC(db,{ now:T+3,...opts });
	assert.deepEqual(read(),{ topics:['打样'], openItems:['山间邮'] });
	assert.deepEqual(read({ scope:'group' }),{ topics:[], openItems:[] });
	assert.equal(changes(db),before);
	forgetMemory(db,one.id,T+3);
	assert.deepEqual(read().topics,[]);
});

test('M4 | 隔离残缺 JSON、损坏密文与篡改后的轻量快照，原件和主库未动；只自愈展示字段', t => {
	const db = tank(t);
	const dir = mkdtempSync(join(tmpdir(),'fish-v41-'));
	t.after(() => rmSync(dir,{ recursive:true, force:true }));
	const quarantineDir = join(dir,'quarantine');
	const original = join(dir,'partial.json'), bad = Buffer.from('{"memories":[{"id":');
	writeFileSync(original,bad);
	const result = backup.inspectSnapshotFile(original);
	assert.equal(result.ok,false);
	assert.ok(result.quarantine.saved);
	assert.deepEqual(readFileSync(join(quarantineDir,result.quarantine.file)),bad);
	assert.deepEqual(readFileSync(original),bad);
	const source = utter(db,'这是一条夹具记忆',T);
	const portable = backup.exportBackupSnapshot(db);
	portable.counts.memories = 99;
	const healed = backup.inspectBackupSnapshot(portable);
	assert.equal(healed.counts.memories,1);
	assert.deepEqual(healed.repairedFields,['counts.memories']);
	assert.equal(portable.counts.memories,99);
	const before = changes(db);
	portable.memories[0].content = '错的内容';
	const failed = backup.importBackupSnapshot(db,portable,{ quarantineDir, overwrite:true });
	assert.equal(failed.error,'backup_integrity_mismatch');
	assert.equal(failed.quarantine.saved,true);
	assert.doesNotMatch(readFileSync(join(quarantineDir,failed.quarantine.file+'.meta'),'utf8'),/夹具记忆|错的内容/);
	assert.equal(changes(db),before);
	assert.equal(db.prepare('SELECT content FROM memory_atoms WHERE id=?').get(source.id).content,'这是一条夹具记忆');
	const clear = full.exportFullBackup(db,{ now:T });
	const inspected = full.inspectFullBackup({ ...clear, tableCount:0, createdAt:0 });
	assert.equal(inspected.createdAt,T);
	assert.equal(inspected.tableCount,clear.tableCount);
	assert.deepEqual(inspected.repairedFields,['tableCount','createdAt']);
	const sealed = full.exportFullBackup(db,{ passphrase:'fixture', now:T });
	const missing = full.inspectFullBackup(sealed,{ quarantineDir });
	assert.ok(missing.needsPassphrase && !missing.quarantine);
	const dest = join(dir,'live.db');
	writeFileSync(dest,'live');
	for (const raw of [JSON.stringify(clear).slice(0,-10), { ...clear, version:4 },
		{ ...clear, sha256:'bad' },{ ...sealed, createdAt:T+1 },{ ...sealed, ciphertext:sealed.ciphertext.slice(12) },
		{ ...sealed, tag:sealed.tag.slice(0,8) }]) {
		const r = full.importFullBackup(raw,{ passphrase:'fixture', targetDbPath:dest, dryRun:false });
		assert.ok(!r.ok && r.quarantine.saved);
		assert.equal(readFileSync(dest,'utf8'),'live');
	}
	assert.ok(full.importFullBackup(sealed,{ passphrase:'fixture' }).verified);
});

test('M4 | 坏时间戳、重复 ID、歧义上下文、模型坏包、撤权及异常均有脱敏、有界记录', async t => {
	const db = tank(t);
	const lines = ['alpha','beta'].map((userId,i) => ({ userId, id:'row'+i, ts:T+i, text:'一起翻翻「星尘册」好不好呀' }));
	const batch = { batchId:'sensitive-id', lines:[...lines,lines[1],
		{ id:'one', text:'私密内容一', at:'bad' },{ id:'two', text:'私密内容二', at:-1 },
		{ id:'three', userId:'alpha', text:'私密内容三' },{ id:'three', userId:'alpha', text:'歧义内容四' }] };
	const learner = opts => new slang.BatchSlangLearner({ db, now:() => T, ...opts });
	const res = await learner().learnFromMessages({ ...batch, extractCardsFn:async xs => {
		assert.doesNotMatch(JSON.stringify(xs),/私密|歧义/);
		return [{ term:'星尘册',meaning:'指大家一起翻看的手制小册' }, { term:'无中生有',meaning:'不应写入' }];
	} });
	assert.equal(res.learned,1);
	const first = slang.listSlangAudit(db)[0];
	assert.deepEqual([first.invalidTime,first.duplicates,first.ambiguous,first.rejectedTerms],[2,1,2,1]);
	await learner({ completeFn:async () => ({ text:'{bad' }) }).learnFromMessages(batch);
	await learner({ canCommit:() => false }).learnFromMessages(batch);
	await assert.rejects(learner().learnFromMessages({ ...batch,extractCardsFn:async () => { throw new Error('私密异常'); } }));
	const list = slang.listSlangAudit(db);
	assert.deepEqual(list.map(x => x.status),['failed','source_revoked','malformed','partial']);
	assert.doesNotMatch(JSON.stringify(list),/星尘册|私密|alpha|beta|sensitive|row1|歧义/);
	for (let i=0;i<42;i++) await learner().learnFromMessages({ lines:[{ ts:0,text:'隐去内容' }] });
	assert.equal(slang.listSlangAudit(db).length,40);
	assert.equal(slang.listSlangBatches(db).length,1);
});

test('页边 | 三套材料核对原稿与试稿；错房间、时间、版本、意见变造与生活见证撤回均不能展示', t => {
	for (const [category, suggestion, expected] of [
		['reading','散卡按主题排',{ type:'paired', pivot:'晨·桥下拾叶', old:'午·纸船靠岸', new:'夜·桥上听雨' }],
		['birdwatching','鸟卡，按声音分',{ type:'paired', pivot:'尖尾·短', old:'尖尾·长', new:'圆尾·短' }],
		['photo','灰阶色带选锐利的',{ type:'contrast', old:'1236', new:'3899', oldJump:3, newJump:5 }]
	]) {
		const db = tank(t);
		const { arc, sheet, fork, now } = makeWork(db,category,suggestion);
		const read = opts => cards.readCardMarginDiff(db,arc,{ now,...opts });
		const before = changes(db);
		assert.deepEqual(read(),expected);
		for (const opt of [{ ownerId:'user:other' },{ scope:'group' },{ scope:'shared' },{ groupId:'group' },
			{ session:'chat' },{ workId:'other' },{ enabled:false },{ now:sheet.triedAt },{ now:sheet.margin.until }]) {
			assert.equal(read(opt),null,JSON.stringify(opt));
		}
		assert.equal(cards.readCardMarginDiff(db,{ ...arc, owner_id:'user:guest' },{ now }),null);
		assert.equal(changes(db),before);
		const alter = db.prepare('UPDATE pursuit_steps SET user_input = ? WHERE id = ?');
		alter.run('改过的内容，'+suggestion,fork.stepId);
		assert.equal(read(),null);
		alter.run(suggestion,fork.stepId);
		assert.deepEqual(read(),expected);
		setKv(db,sheetKey(arc),{ ...sheet, layout:sheet.original },now);
		assert.equal(read(),null);
		setKv(db,sheetKey(arc),sheet,now);
		db.prepare("UPDATE life_events SET witnessed = 0 WHERE source = ? AND created_at = ?").run('life:pursuit:'+arc.id,sheet.triedAt);
		assert.equal(read(),null);
	}
});

test('页边 | 缺意见、等价、只准试做和超长授权均不显示；同名新稿不可借旧稿来源', t => {
	for (const [suggest, marginUntil] of [['',T+21*DAY],['散卡按时间排',T+20*DAY],['按主题排',0],['按主题排',T+31*DAY]]) {
		const db = tank(t);
		const { arc, now } = makeWork(db,'reading',suggest,{ marginUntil });
		const before = changes(db);
		assert.equal(cards.readCardMarginDiff(db,arc,{ now }),null);
		assert.equal(changes(db),before);
	}
	const db = tank(t);
	const one = makeWork(db,'reading','按主题排',{ marginUntil:T+30*DAY });
	const two = makeWork(db,'reading','按主题排',{ start:one.now });
	assert.notEqual(one.arc.id,two.arc.id);
	assert.ok(cards.readCardMarginDiff(db,two.arc,{ now:two.now }));
	setKv(db,sheetKey(two.arc),one.sheet,two.now);
	assert.equal(cards.readCardMarginDiff(db,two.arc,{ now:two.now }),null);
	assert.ok(cards.readCardMarginDiff(db,one.arc,{ now:two.now }));
	db.prepare('DELETE FROM pursuit_steps WHERE id = ?').run(one.fork.stepId);
	assert.equal(cards.readCardMarginDiff(db,one.arc,{ now:two.now }),null);
	assert.equal(cards.readCardEdition(db,one.arc,two.now).status,'original');
});

function roomApi(db, cfg) {
	const gate = mountApiGate({});
	gate.ready(createRoutesHandler({ db, gate, getConfig:() => cfg }));
	return async (path,{ address='127.0.0.1', peer, auth, headers, body } = {}) => {
		const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []),{
			method:body ? 'POST' : 'GET', url:ROUTE_PREFIX+path, socket:{ remoteAddress:address }, peer, auth,
			headers:{ host:'localhost:8080', 'sec-fetch-site':'same-origin', 'x-fish-room-panel':'1', ...headers }
		});
		assert.equal(resolveRouteAuthPolicy(req),'required');
		const result = { headers:{} };
		await gate.handler(req,{
			setHeader(k,v) { result.headers[k] = v; },
			writeHead(code) { result.status = code; },
			end(json) { result.body = JSON.parse(json); }
		});
		return result;
	};
}

test('房间 | 同源主人按需读，目录不漏原文；群聊、代理和伪身份拒绝，撤回、停用后即时重验', async t => {
	const db = tank(t);
	const cfg = { runtime:{ profile:'living' }, life:{ enabled:true }, sleepCompute:{ enabled:true } };
	const request = roomApi(db,cfg);
	const { arc, fork } = makeWork(db,'reading','散卡按主题排',{ start:Date.now()-12*DAY });
	const path = '/room/margin?arcId='+arc.id;
	const feedback = utter(db,'更正：打样封面上写私密题名',Date.now()-50,{ kind:'correction' });
	const before = changes(db);
	const room = await request('/room/snapshot');
	assert.equal(room.body.privatePanel,true);
	assert.ok(room.body.snapshot.deskObjects.find(o => o.origin_ref === arc.id)?.hasMargin);
	const page = await request(path,{ peer:{ isMaster:true, ownerId:master, scope:'private' } });
	assert.equal(page.status,200);
	assert.equal(page.body.margin.pivot,'晨·桥下拾叶');
	assert.match(page.headers['Cache-Control'],/no-store/);
	const review = await request('/room/consolidation');
	assert.equal(review.body.review.feedback,1);
	assert.deepEqual(review.body.review.directory.topics,['打样']);
	const data = JSON.stringify([page.body,review.body]);
	for (const sensitive of [feedback.id,feedback.event,'私密题名',fork.stepId,'按主题排']) assert.ok(!data.includes(sensitive));
	for (const options of [
		{ address:'192.0.2.1' },{ headers:{ host:'example.org' } },{ headers:{ origin:'https://other.invalid' } },
		{ headers:{ 'x-fish-room-panel':'' } },{ headers:{ 'x-forwarded-for':'127.0.0.1' } },
		{ headers:{ 'sec-fetch-site':'cross-site' } },{ peer:{ isMaster:false } },
		{ auth:{ isMaster:true, ownerId:'user:guest' } },{ peer:{ isMaster:true, scope:'group' } }
	]) {
		for (const url of [path,'/room/consolidation']) {
			const denied = await request(url,options);
			assert.equal(denied.status,403);
			assert.ok(!denied.body.margin && !denied.body.review);
		}
	}
	for (const param of ['ownerId=user:master','isMaster=1','scope=private','groupId=x']) {
		assert.equal((await request(path+'&'+param)).status,403);
	}
	assert.equal((await request(path+'&arcId='+arc.id)).status,400);
	assert.equal((await request(path,{ body:{} })).status,405);
	assert.equal((await request('/pursuits/fork',{ body:{ showMargin:true, scope:'group', userText:'散卡按主题排' } })).status,403);
	cfg.life.enabled = false;
	cfg.sleepCompute.enabled = false;
	assert.equal((await request(path)).body.margin,null);
	assert.deepEqual((await request('/room/consolidation')).body.review,{ enabled:false });
	assert.equal(changes(db),before);
	cfg.life.enabled = true;
	assert.ok(work.withdrawPursuitSuggestion(db,{ stepId:fork.stepId }).ok);
	assert.equal((await request(path)).body.margin,null);
	assert.ok(!(await request('/room/snapshot')).body.snapshot.deskObjects.some(o => o.hasMargin));
	const grant = await request('/pursuits/fork',{ body:{ topicHint:'新纸页', userText:'散卡按主题排', showMargin:true } });
	assert.equal(grant.status,200);
	const queued = db.prepare('SELECT a.* FROM pursuit_arcs a JOIN pursuit_steps s ON a.id = s.arc_id WHERE s.id = ?').get(grant.body.stepId);
	const draft = getKv(db,sheetKey(queued));
	assert.equal(draft.margin.until-draft.proposedAt,30*DAY);
});

test('M3 | 只消除越级断言所附的引号，旁边独立的书名与转述不改', () => {
	const input = '我印象里好像是“北岸”，你当时原话就是：“河滩”。';
	const out = policy.evaluateOutboundEpistemicGate(input,{ highestTier:'E3_summary_only' });
	assert.equal(out.action,'downgrade');
	assert.ok(out.sanitizedText.startsWith('我印象里好像是“北岸”，'));
	assert.ok(out.sanitizedText.endsWith('河滩。'));
	const guarded = policy.evaluateOutboundEpistemicGate('盐灯',{ silentConstraints:[{ content:'盐灯',keywords:['嗯。'] }] });
	assert.ok(!guarded.sanitizedText.includes('嗯。'));
	const both = policy.evaluateOutboundEpistemicGate('你答应过周六散步',{ highestTier:'E3_summary_only',silentConstraints:[{ id:'x',content:'印象' }] });
	assert.equal(both.action,'block');
	assert.ok(!both.sanitizedText.includes('印象'));
});

test('M4 | 旧简报被撤回清空后不重发另一条反馈；时间在未来的来源不可入目录', async t => {
	const db = tank(t);
	const removed = utter(db,'河边打样的日子',T);
	utter(db,'更正：打样稿件留两张',T+1,{ kind:'correction' });
	assert.equal((await sleep.sleepCompute(db,{ now:T+2, force:true })).consolidation.proposals.length,1);
	forgetMemory(db,removed.id,T+3);
	assert.equal(sleep.readSleepBrief(db,master,T+4),'');
	assert.ok((await sleep.sleepCompute(db,{ now:T+5, force:true })).consolidation.quiet);
	const future = utter(db,'清晨见到流星',T+5,{ keywords:'流星' });
	db.prepare('UPDATE event_ledger SET created_at = ? WHERE id = ?').run(T+99,future.event);
	assert.deepEqual(sleep.readMemoryTOC(db,{ now:T+6 }).topics,['打样']);
});

test('M4 | 显式空时间、损坏行和非文本不能参与提取', async t => {
	const db = tank(t);
	const learner = new slang.BatchSlangLearner({ db, now:() => T });
	const result = await learner.learnFromMessages({ lines:[{ text:'一起看看「山间邮」去', at:null },
		{ text:'一起看看「山间邮」去', ts:null },null,{ text:{ broken:true } }] });
	const [row] = slang.listSlangAudit(db);
	assert.equal(result.learned,0);
	assert.deepEqual([row.invalidTime,row.invalid,row.status],[2,2,'rejected']);
});

test('M4 | 没传 cueId 时也要绑定同刻发言，撤回后不能读、应用或补发这条提案', t => {
	const db = tank(t);
	const a = utter(db,'我在堤边吃早餐',T);
	const b = utter(db,'今天又去堤边吃早餐',T+1);
	const cue = recordEvent(db,{ content:'其实现在都在家吃', channelId:'dsh:main', now:T+3 });
	db.prepare(`INSERT INTO insight_nodes (id, state, statement, evidence_ids_json, reopen_reason, reopened_at, created_at, updated_at)
		VALUES ('breakfast','reopened','早餐地点',?,'polar:其实现在都在家吃',?,?,?)`)
		.run(JSON.stringify([a.id,b.id]),T+3,T+2,T+3);
	const [proposal] = dream.generateDreamProposals(db,{ now:T+4 });
	assert.ok(proposal);
	db.prepare('DELETE FROM event_ledger WHERE id = ?').run(cue);
	assert.equal(dream.listDreamProposals(db,{ now:T+5 }).length,0);
	assert.equal(dream.applyDreamProposal(db,proposal.id,{ now:T+6 }).ok,false);
	assert.equal(dream.generateDreamProposals(db,{ now:T+7 }).length,0);
	assert.equal(dream.evaluateConsolidationMeta(db,{ now:T+7 }).proposals.length,0);
});

test('M4 | 明确遗忘优先于手动撤销归档，不能让旧提案恢复已删除原子', t => {
	const db = tank(t);
	const x = utter(db,'一条待收起的旧事',T,{ importance:0.2, kind:'fact' });
	const now = T+122*DAY;
	const [p] = dream.generateDreamProposals(db,{ now });
	assert.equal(dream.applyDreamProposal(db,p.id,{ now:now+1 }).ok,true);
	forgetMemory(db,x.id,now+2);
	assert.equal(dream.undoDreamProposal(db,p.id,{ now:now+3 }).ok,false);
	assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id = ?').get(x.id).status,'deleted');
});

test('M4 | 旧手动计算入口不额外返回原子和事件 ID，按需目录走单独的主人路由', async t => {
	const db = tank(t);
	const gate = mountApiGate({});
	const pipeline = { computeBrief:opts => sleep.sleepCompute(db,{ ...opts, now:T+5 }) };
	gate.ready(createRoutesHandler({ db,gate,pipeline,getConfig:()=>({}) }));
	const f = utter(db,'更正，打样一份即可',T,{ kind:'correction' });
	const req = Object.assign(Readable.from([Buffer.from('{"force":true}')]),{ method:'POST',url:ROUTE_PREFIX+'/cognitive/sleep' });
	let text;
	await gate.handler(req,{ writeHead(){},end(raw){ text=raw; } });
	assert.equal(JSON.parse(text).written,true);
	assert.ok(!text.includes(f.id) && !text.includes(f.event) && !text.includes('consolidation'));
});

test('M4 | 机器人脚本和内部辅助会话的 user 行不能成为用户的明确反馈', t => {
	const db = tank(t);
	for (const [i,channelId] of ['script:daily','dsh:subagent-prompt','dsh:mentor-test','dsh:internal-helper','private:fixture'].entries()) {
		const content = '更正，打样用第'+i+'种纸';
		const sourceEventId = recordEvent(db,{ channelId, content, now:T+i });
		assert.ok(addMemory(db,{ content, sourceEventId, kind:'correction', bypassGate:true, now:T+i }).stored);
	}
	const meta = dream.evaluateConsolidationMeta(db,{ now:T+6 });
	assert.deepEqual(meta.proposals.map(p => p.at),[T+4]);
});

test('M4 | 已归档的原话被撤回后，历史审阅也不再展示旧内容，不能以撤销为由恢复', t => {
	const db = tank(t);
	const x = utter(db,'过往的随笔不应再出现',T,{ kind:'fact', importance:0.2 });
	const now = T+120*DAY;
	const [p] = dream.generateDreamProposals(db,{ now });
	assert.ok(dream.applyDreamProposal(db,p.id,{ now:now+1 }).ok);
	const history = () => dream.listDreamProposals(db,{ now:now+3, status:'all' });
	assert.equal(history().length,1);
	db.prepare("UPDATE event_ledger SET content='[本轮不记忆]' WHERE id=?").run(x.event);
	assert.deepEqual(history(),[]);
	assert.equal(dream.undoDreamProposal(db,p.id,{ now:now+3 }).ok,false);
});

test('M4 | 摘要一致也不能用缺列的残行覆盖主库；自愈仅改变返回副本中的计数', async t => {
	const db = tank(t);
	const { createHash } = await import('node:crypto');
	// 模拟在上游分段构造时丢失必填列，随后才计算摘要的旧版包。
	const old = { version:1,ownerId:master,workingMemory:[],notes:[],memories:[{id:'incomplete'}],openLoops:[],styleExemplars:[] };
	old.integrityHash = createHash('sha256').update(JSON.stringify(old)).digest('hex');
	const before = changes(db);
	assert.equal(backup.inspectBackupSnapshot(old).error,'backup_invalid_row');
	assert.equal(backup.importBackupSnapshot(db,old,{ overwrite:true }).ok,false);
	const portable = backup.exportBackupSnapshot(db);
	portable.counts.notes = -1;
	assert.equal(backup.inspectBackupSnapshot(portable).snapshot.counts.notes,0);
	assert.equal(portable.counts.notes,-1);
	assert.equal(changes(db),before);
});
