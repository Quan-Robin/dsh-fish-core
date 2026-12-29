import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { openDatabase, ensureMasterPerson, getKv, setKv } from '../lib/memory/db.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { AffectEngine, evolvePersonRelation, getRelationshipProfile } from '../lib/affect/engine.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { DialoguePipeline, ChatDigester } from '../lib/dialogue/pipeline.js';
import { dateKeyOf, ModelRouter, UsageTracker } from '../lib/models/router.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';

import { arrangeCards } from '../lib/life/card-edition.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { enqueueShareDraft } from '../lib/life/draftbox.js';
import { createRoutesHandler } from '../lib/routes.js';
import { SharedSpaceStore } from '../lib/social/shared-space.js';
import { distillInsights, listActiveInsights } from '../lib/memory/insights.js';
import { DiaryWriter } from '../lib/dialogue/life-loop.js';
import { findAnniversaryCapsule } from '../lib/persona/inner-life.js';
import { addMemory, addOpenLoop, recordEvent, applyCorrection, editMemory, forgetMemory, forgetPerson } from '../lib/memory/store.js';
import { setMemoryPolicy, getMemoryPolicy, explainTurnReply } from '../lib/memory/policy-gate.js';
import { exportBackupSnapshot, importBackupSnapshot } from '../lib/memory/backup.js';
import { WorkingMemoryStore } from '../lib/memory/runtime.js';
import { resolveWorkHandoff } from '../lib/memory/chunker.js';
import { ensurePursuitForInterest, advancePursuitStep, applyUserInfluenceFork, buildRoomSnapshot, getPursuitWithSteps, withdrawPursuitSuggestion,
	acknowledgeTraitNoticed, surfaceLatentHint, upsertLatentTrait } from '../lib/life/pursuits.js';
import { stepDmn } from '../lib/life/dmn.js';
import { addNote, readNote, searchNoteCovers } from '../lib/memory/notes.js';
import { verifiedMethodHint } from '../lib/memory/work-methods.js';

const T = Date.parse('2026-01-01T12:00:00+08:00'), D = 86400000, master = 'user:master';
function create(t = T) {
	const db = openDatabase({filePath:':memory:'});
	ensureMasterPerson(db,t,{relationStartMode:'stranger'});
	return db;
}

function fish({db = create(), init = T, profile = 'living', defaults = false} = {}) {
	const x = {db,t:init};
	const now = () => x.t, cfg = structuredClone(DEFAULT_CONFIG);
	cfg.runtime.profile = profile;
	const getConfig = () => cfg;
	const affect = new AffectEngine(db,{now});
	const identityStore = new PersonaIdentityStore(db,{now});
	if (defaults) identityStore.seedIfEmpty(cfg.persona.seedIdentity);
	const lifeEngine = new BiomimeticLifeEngine({db,now,getConfig,affectEngine:affect});
	const rollupStore = new EpisodeRollupStore(db,{now});
	const pipe = () => new DialoguePipeline({db,now,getConfig,affect,identityStore,lifeEngine,rollupStore,
		router:new ModelRouter(getConfig,{now}),usage:new UsageTracker(db,{now}),embedder:{enabled:false},dataDir:''});
	return Object.assign(x,{now,cfg,lifeEngine,identityStore,rollupStore,pipe});
}

const titles = ['柳堤','雁字书','夜跑圈','青枣铺','纸月亮','借风人','山间邮','寒星渡','晨光笺','旧票夹','茶样匣','灯塔港','蒲草篮','猫爪印','小岛灯','琥珀巷','弦边雪','雨棚下','蓬松岛','眠鲸记','云桥','海桐','芒草坡','林中信'];

function note(x, title, policy, side = false) {
	const content = side ? title + '画册的封底编号是紫藤塔' : '我用蓝鹭纸装订' + title + '画册';
	const sourceEventId = recordEvent(x.db, { channelId: 'dsh:main', content, now: x.t });
	const m = addMemory(x.db, { content, sourceEventId, kind: 'fact', importance: .86, immortal: true,
		keywords: title + ' 画册 ' + (side ? '封底 编号' : '纸张 装订'), policy, now: x.t });
	assert.ok(m.stored);
	return m.id;
}

test('限制跟随内容改字、纠错、便携换库；长期保护不变', () => {
	const x = fish(), other = create(), policy = { canUnderstand:false, allowInLearning:false, validScope:'valid_until', validUntil:T+D };
	try {
		const id = note(x, '柳堤', policy);
		const before = getMemoryPolicy(x.db, id);
		const next = editMemory(x.db, { id, content:'我用蓝鹭纸装订柳堤画册。', now:T+1 });
		assert.deepEqual(getMemoryPolicy(x.db, next.id), before);
		const corrected = applyCorrection(x.db, { supersedeIds:[next.id], newContent:'柳堤改用竹纸', now:T+2 });
		assert.ok(corrected.ok);
		assert.ok(importBackupSnapshot(other, exportBackupSnapshot(x.db, {now:T+3}), {now:T+4}).ok);
		const result = other.prepare("SELECT * FROM memory_atoms WHERE status='active'").get();
		assert.equal(result.immortal, 1);
		assert.deepEqual(getMemoryPolicy(other, result.id), before);
	} finally { x.db.close(); other.close(); }
});

test('生成前或事后收紧：日结和常驻不绕过权限，独立另一方仍在', async () => {
	for (const policy of [{canUnderstand:false},{validScope:'valid_until',validUntil:T+3*D}]) for (const late of [false,true]) {
		const x = fish();
		try {
			const id = note(x,'柳堤',late ? {} : policy);
			recordEvent(x.db, {role:'assistant',content:'我留了一张青石桥的画。',channelId:'dsh:main',now:T+1});
			x.t += D;
			const working = new WorkingMemoryStore(x.db,{now:x.now});
			working.promote(master,[id]);
			await x.rollupStore.rollupDayFromLedger({dateKey:dateKeyOf(T)});
			if (late) assert.ok(setMemoryPolicy(x.db,{memoryId:id,patch:policy,now:x.t}).ok);
			x.t += 7*D;
			const turn = await x.pipe().prepareTurn({text:'柳堤画册的封面真好看。', sessionId:'restart'});
			assert.doesNotMatch(turn.dynamicContext + working.snapshot().projectionText,/蓝鹭纸/);
			assert.match(x.rollupStore.renderSkeleton(),/青石桥/);
		} finally { x.db.close(); }
	}
});

test('同册两个静默事实：不是整轮解禁；设置不能依更新时间猜', async () => {
	const x = fish(), p = x.pipe();
	try {
		const a = note(x,'柳堤',{canProactivelyMention:false});
		x.t++;
		const b = note(x,'柳堤',{canProactivelyMention:false},true);
		for (const [text,want] of [['你记得柳堤画册用什么纸吗？',[a]],['柳堤画册用什么纸？',[a]],
			['你记得柳堤画册的价格吗？',[]],['我喜欢柳堤的画册。',[]],['你记得柳堤画册的封底编号吗？',[b]]]) {
			const t = await p.prepareTurn({text, sessionId:text});
			assert.deepEqual(t.receipt.injected.map(r=>r.id).filter(id=>[a,b].includes(id)),want,text);
		}
		for (const id of [a,b]) setMemoryPolicy(x.db,{memoryId:id,patch:{canProactivelyMention:true},now:++x.t});
		await p.prepareTurn({text:'柳堤画册的装订用纸那条记住但别主动提'});
		assert.equal(getMemoryPolicy(x.db,a).canProactivelyMention,false);
		assert.equal(getMemoryPolicy(x.db,b).canProactivelyMention,true);
	} finally { x.db.close(); }
});

test('桌面先 finish 再记事件：48/48 准确接手，无关、同名与未送达不续期', async () => {
	for (const w of titles) for (const side of ['我','你']) {
		const x = fish(), p = x.pipe(), text = '我先走了，'+w+'留给'+side+'做';
		try {
			const t = await p.prepareTurn({text,channel:'dsh',sessionId:'first'});
			p.finishTurn({turnId:t.turnId,replyText:'慢走。'});
			recordEvent(x.db,{channelId:'dsh:main',content:text,now:T});
			x.t += D;
			assert.ok(!(await x.pipe().prepareTurn({text:'今天买了杯豆浆',sessionId:'next'})).dynamicContext.includes(w));
			x.t += 6*D;
			const query = '《'+w+'》那一步该谁做？', back = x.pipe();
			const turn = await back.prepareTurn({text:query,channel:'dsh',sessionId:'restart'});
			assert.ok(turn.dynamicContext.includes('《'+w+'》由'+(side==='我'?'对方':'小鱼')+'负责'),w+side);
			back.finishTurn({turnId:turn.turnId,cancelled:true});
			assert.equal(resolveWorkHandoff(x.db,{query:'今天遇到一本重名的《'+w+'》',now:x.t}),null);
			assert.equal(resolveWorkHandoff(x.db,{query,now:T+31*D}),null);
		} finally { x.db.close(); }
	}
});

test('先提建议不加速；要有一次自主试做才能出现不同的稿', () => {
	const x = fish();
	try {
		const arc = ensurePursuitForInterest(x.db,{topic:'阅读',now:T});
		for(let i=1;i<=3;i++) advancePursuitStep(x.db,{arcId:arc.id,now:T+i*D});
		const before = buildRoomSnapshot(x.db,{now:T+4*D}).activePursuits[0];
		assert.equal(before.stage,'friction');
		applyUserInfluenceFork(x.db,{topicHint:'阅读',userText:'先按主题排，不按时间',now:T+4*D});
		const after = buildRoomSnapshot(x.db,{now:T+4*D}).activePursuits[0];
		assert.equal(after.progress,before.progress);
		assert.equal(after.stage,before.stage);
		assert.equal(getPursuitWithSteps(x.db,arc.id,{now:T+5*D}).edition,null);
		const step = advancePursuitStep(x.db,{arcId:arc.id,now:T+6*D});
		assert.equal(step.step.stage,'attempt');
		const edition = getPursuitWithSteps(x.db,arc.id,{now:T+6*D}).edition;
		assert.equal(edition.status,'changed');
		assert.match(edition.detail,/晨·桥下拾叶、夜·桥上听雨/);
	} finally { x.db.close(); }
});

test('说自己、否认、没有线索，不算双方发现；两次独立确认才算', () => {
	const x = fish();
	try {
		upsertLatentTrait(x.db,{topic:'怕辣',traitText:'平时怕辣',clueText:'点了清汤',now:T});
		const notice = userText => acknowledgeTraitNoticed(x.db,{userText,now:++x.t});
		assert.deepEqual(notice('我发现你怕辣'),[]);
		assert.ok(surfaceLatentHint(x.db,{now:++x.t}));
		for (const q of ['其实我怕辣','同事怕辣','你不是怕辣的那种人','没说你怕辣','这句话别记，你怕辣']) assert.deepEqual(notice(q),[]);
		assert.equal(notice('我发现你好像怕辣？')[0].visibility,'noticed_by_user');
		assert.equal(notice('你怕辣就点清汤吧')[0].visibility,'shared_canon');
	} finally { x.db.close(); }
});

test('未送达不消耗重逢、计双边关系；旁人活跃不是主人已回来', async () => {
	for (const days of [14,30,90,180]) for (const scope of ['private','group']) {
		const x = fish(), p = x.pipe();
		try {
			setKv(x.db,'life.state',{lastChatAt:T},T);
			x.t += days*D-3600000;
			const visitor = await p.prepareTurn({text:'晚上好',ownerId:'user:visitor',isMaster:false,scope,groupId:scope==='group'?'cedar':'',channel:scope==='group'?'qq_group':'qq_private'});
			p.finishTurn({turnId:visitor.turnId,replyText:'好。'});
			x.t += 3600000;
			for (const cancelled of [true,false]) {
				const t = await p.prepareTurn({text:'早安'});
				assert.match(t.dynamicContext,/久别重逢校准/);
				p.finishTurn({turnId:t.turnId,cancelled,replyText:cancelled?'':'早。'});
			}
			assert.doesNotMatch((await p.prepareTurn({text:'你好'})).dynamicContext,/久别重逢校准/);
			assert.equal(getRelationshipProfile(x.db).totalTurns,1);
		} finally { x.db.close(); }
	}
});

function post(x, path, body = {}) {
	const handle = createRoutesHandler({ db:x.db, getConfig:()=>x.cfg, pipeline:x.pipe(), lifeEngine:x.lifeEngine });
	const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method:'POST', url:path });
	let response;
	return handle(req, { writeHead() {}, end(data) { response = JSON.parse(data); } }, path).then(() => response);
}

test('《柳堤》参与框 → 纸样 → 点名 → 封底交接 → 收回意见，不影响独立原稿', async t => {
	const x = fish(), {db} = x;
	t.after(() => db.close());
	t.mock.method(Date, 'now', x.now);
	const fork = userText => post(x, '/pursuits/fork', {topicHint:'柳堤',userText});
	const joined = await fork('桥和桥放一块儿试试，这版就好');
	assert.ok(joined.ok && joined.queued);
	assert.equal(joined.arc.category, 'reading');
	assert.equal(buildRoomSnapshot(db,{now:x.t}).deskObjects.length,0);
	const step = () => advancePursuitStep(db, {arcId:joined.arc.id,now:x.t+=D});
	for (let i=0;i<4;i++) step();
	const room = () => buildRoomSnapshot(db,{now:x.t});
	const page = () => room().deskObjects.find(o=>o.origin_ref===joined.arc.id);
	assert.match(page().detail,/晨·桥下拾叶、夜·桥上听雨/);
	const guest = {ownerId:'user:visitor',isMaster:false};
	assert.equal(buildRoomSnapshot(db,{...guest,now:x.t}).deskObjects.length,0);
	const query = text => x.pipe().prepareTurn({text,sessionId:'restart'});
	const named = '《柳堤》怎么排的？';
	assert.match((await query(named)).dynamicContext,/晨·桥下拾叶、夜·桥上听雨/);
	for (const args of [{text:'《柳堤外传》怎么排的？'},{text:'今天想喝豆浆'},{text:named,...guest},
		{text:named,scope:'group',groupId:'cedar',channel:'qq_group'}]) {
		assert.doesNotMatch((await x.pipe().prepareTurn(args)).dynamicContext,/桥下拾叶/);
	}
	x.cfg.life.enabled = false;
	assert.doesNotMatch((await query(named)).dynamicContext,/桥下拾叶/);
	x.cfg.life.enabled = true;
	step();
	assert.equal(room().deskObjects.length,1);
	const prior = getRelationshipProfile(db);
	assert.match((await post(x, '/room/keep-company')).message,/桥下拾叶、夜·桥上听雨/);
	assert.equal(room().together,true);
	x.t += 600000;
	assert.equal(room().together,false);
	setKv(db,'life.state',{isAsleep:true},x.t);
	assert.match((await post(x, '/room/keep-company')).message,/睡着/);
	assert.deepEqual(getRelationshipProfile(db),prior);
	recordEvent(db, {channelId:'dsh:main',content:'我去忙了，柳堤封底留给我',now:x.t});
	x.t += D;
	assert.match((await query('《柳堤》封底谁来？')).dynamicContext,/《柳堤》封底由对方负责/);
	assert.equal(withdrawPursuitSuggestion(db,{...guest, stepId:joined.stepId, now:x.t}).ok,false);
	x.t += 30*D;
	assert.ok((await fork('收回这版建议')).ok);
	assert.match(page().detail,/晨·桥下拾叶、午·纸船靠岸/);
	assert.doesNotMatch((await query(named)).dynamicContext,/试过对方的建议|桥下拾叶、夜·桥上听雨/);
	assert.equal(db.prepare("SELECT count(*) n FROM pursuit_steps WHERE user_input LIKE '%桥和桥%'").get().n,0);
});

test('只读桌角实物判方向：三对相反建议，接反、同稿、缺材料、依赖冲突不算成功', () => {
	const cases = [
		['阅读','按主题排','按时间排',/桥下拾叶、夜·桥上听雨/,/桥下拾叶、午·纸船靠岸/],
		['摄影','只选锐利清楚的画面','只选微微模糊的画面',/1889、1288、3899/,/3455、2355、1236/],
		['观鸟','先按声音分组暂不看轮廓','先按轮廓分组暂不听声音',/尖尾·短、圆尾·短/,/尖尾·短、尖尾·长/]
	];
	for (const [topic,a,b,checkA,checkB] of cases) {
		const pages = [a,b,''].map(userText => {
			const {db} = fish();
			try {
				const arc = ensurePursuitForInterest(db,{topic,now:T});
				const step = day => advancePursuitStep(db,{arcId:arc.id,now:T+day*D});
				for(let d=1;d<=3;d++) step(d);
				if (userText) assert.ok(applyUserInfluenceFork(db,{topicHint:topic,userText,now:T+3*D+1}).queued);
				assert.equal(step(5).step.stage,'attempt');
				assert.equal(step(6).step.stage,'completed');
				const snapshot = buildRoomSnapshot(db,{now:T+7*D});
				assert.equal(snapshot.deskObjects.length,1);
				return snapshot.deskObjects[0].detail;
			} finally { db.close(); }
		});
		const correct = (p,q) => checkA.test(p) && checkB.test(q);
		assert.ok(correct(pages[0],pages[1]));
		assert.ok(!correct(pages[1],pages[0]));
		assert.ok(!correct(pages[2],pages[2]));
		assert.equal(pages[1],pages[2]);
	}
	const cards = Array.from({length:6},(_,i)=>({caption:'卡'+i, time:i, theme:i%3, shape:i%3, sound:i%3}));
	assert.deepEqual(arrangeCards(cards,'sound'),arrangeCards(cards,'shape'));
	delete cards[3].sound;
	assert.equal(arrangeCards(cards,'sound'),null);
	cards[3].after = [1];
	assert.equal(arrangeCards(cards,'theme'),null);
	assert.ok(arrangeCards(cards,'time'));
	assert.equal(arrangeCards(cards.slice(0,5),'time'),null);
});

test('错人、错题、拒记、到期、主动撤回、无机会与另开一版都不借用旧建议', () => {
	const x = fish(), {db} = x;
	try {
		const open = () => ensurePursuitForInterest(db,{topic:'柳堤',category:'reading',now:++x.t});
		const arc = open();
		const ask = args => applyUserInfluenceFork(db,{arcId:arc.id,topicHint:'柳堤',userText:'按主题排',now:++x.t,...args});
		for (const args of [{ownerId:'user:other'},{scope:'group'},{userText:'这句别记，按主题排'},{userText:'只准理解，按主题排'},
			{userText:'《芦苇》按主题排'},{until:T-1},{userText:'你要按主题排吗？'},{userText:'不要按主题排'}]) assert.ok(!ask(args)?.queued);
		const first = ask({});
		assert.ok(first.queued);
		assert.ok(withdrawPursuitSuggestion(db,{stepId:first.stepId,now:++x.t}).ok);
		assert.ok(ask({userText:'仅限今晚，按主题排'}).queued);
		const finish = id => {
			for (let i=0;i<5;i++) advancePursuitStep(db,{arcId:id,now:x.t+=D});
			return getPursuitWithSteps(db,id,{now:x.t}).edition;
		};
		assert.equal(finish(arc.id).status,'original');
		const second = open();
		assert.ok(ask({arcId:second.id}).queued);
		assert.equal(finish(second.id).status,'changed');
		assert.equal(finish(open().id).status,'original');
		assert.equal(withdrawPursuitSuggestion(db,{topic:'柳堤',now:++x.t}).ok,false);
		const last = open();
		assert.ok(ask({arcId:last.id}).queued);
		advancePursuitStep(db,{arcId:last.id,forceOutcome:'completed',now:++x.t});
		assert.equal(getPursuitWithSteps(db,last.id,{now:x.t}).edition,null);
	} finally { db.close(); }
});

test('标题里的“纸”不能替代纸张属性；规划等待期间收紧后，计划、候选和日记封面一起退出', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const one = note(x,'纸月亮',{canProactivelyMention:false});
	const two = note(x,'纸月亮',{canProactivelyMention:false},true);
	for (const text of ['你记得纸月亮画册用什么纸吗？','纸月亮画册用什么纸？']) {
		const turn = await x.pipe().prepareTurn({text});
		assert.deepEqual(turn.receipt.injected.map(m=>m.id),[one]);
	}
	for (const id of [one,two]) setMemoryPolicy(db,{memoryId:id,patch:{canProactivelyMention:true},now:++x.t});
	const diary = new DiaryWriter(db,{now:x.now});
	const saved = diary.writeDailyDiary({ dateKey:dateKeyOf(T) });
	assert.match(readNote(db,{id:saved.noteId}).body,/蓝鹭纸/);
	assert.ok(distillInsights(db,{now:x.t}).length);
	let seen = false;
	const turn = await x.pipe().prepareTurn({text:'纸月亮画册的装订用纸让我不知所措',stage1Planner: async ({memories})=>{
		seen = memories.some(m=>m.id===one);
		setMemoryPolicy(db,{memoryId:one,patch:{canUnderstand:false},now:++x.t});
		return {strategy:'蓝鹭纸'};
	}});
	assert.equal(seen,true);
	assert.doesNotMatch(turn.dynamicContext + JSON.stringify(turn.receipt),/蓝鹭纸/);
	assert.equal(readNote(db,{id:saved.noteId}),null);
	assert.equal(listActiveInsights(db,{now:x.t}).length,0);
	setMemoryPolicy(db,{memoryId:two,patch:{canUnderstand:false},now:++x.t});
	assert.equal(findAnniversaryCapsule(db,{now:T+30*D,commit:false}),'');
});

test('模型等待中收紧、先有旧日结再加受限原子：不写混合稿，不伤及另一方', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const content = '我把蓝鹭纸送给柳堤了';
	const sourceEventId = recordEvent(db,{content,channelId:'dsh:main',now:T});
	recordEvent(db,{role:'assistant',content:'另一边留下琉璃灯',channelId:'dsh:main',now:T+1});
	x.t += D;
	const dateKey = dateKeyOf(T);
	await x.rollupStore.rollupDayFromLedger({dateKey});
	assert.match(x.rollupStore.renderSkeleton(),/蓝鹭纸/);
	const writer = new DiaryWriter(db,{now:x.now,completeFn:async()=>{
		assert.ok(addMemory(db,{sourceEventId,content,policy:{canUnderstand:false},now:x.t}).stored);
		return {ok:true,text:JSON.stringify({body:'蓝鹭纸和琉璃灯，模型返回时已经撤回的混合旧稿不应写入。'})};
	}});
	const out = await writer.writeDailyDiaryAsync({dateKey});
	assert.equal(out.narrative,false);
	for (const text of [readNote(db,{id:out.noteId}).body,x.rollupStore.renderSkeleton()]) {
		assert.doesNotMatch(text,/蓝鹭纸/);
		assert.match(text,/琉璃灯/);
	}
});

test('旧库：日结与笔记中的已禁来源读时退场，另一侧仍在；不重写原档、不误伤手写笔记', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const id = note(x,'旧票夹',{});
	const content = '另一人补了一幅青龙桥插图';
	recordEvent(db,{channelId:'dsh:main',role:'assistant',content,now:++x.t});
	const mixed = addNote(db,{title:'旧票夹',body:'蓝鹭纸',sources:{memoryIds:[id]},now:x.t});
	const own = addNote(db,{title:'旧票夹',body:'我独自留下的插图',now:x.t});
	x.t += D;
	await x.rollupStore.rollupDayFromLedger({dateKey:dateKeyOf(T)});
	const saved = x.rollupStore.renderSkeleton();
	assert.match(saved,/蓝鹭纸/);
	// 模拟升级前直接改策略的旧数据库，不走新版事务失效入口。
	db.prepare('UPDATE memory_atoms SET policy_json = ? WHERE id = ?').run(JSON.stringify({canUnderstand:false}),id);
	const changes = () => db.prepare('SELECT total_changes() n').get().n;
	const before = changes();
	assert.doesNotMatch(x.rollupStore.renderSkeleton(),/蓝鹭纸/);
	assert.match(x.rollupStore.renderSkeleton(),/青龙桥/);
	assert.equal(readNote(db,mixed),null);
	assert.deepEqual(searchNoteCovers(db,{forChat:true}).map(n=>n.id),[own.id]);
	assert.equal(changes(),before);
	assert.match(x.rollupStore.list()[0].text,/蓝鹭纸/);
	assert.doesNotMatch(stepDmn({db,now:x.t,prevCharge:1,idleMs:300000}).thought,/蓝鹭纸/);
});

test('直接拒答和有效终点不能经常驻、自动日结与联想绕行；明确纠错不洗掉截止时间', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const a = note(x,'夜跑圈',{canAnswerDirectQuery:false});
	const content = '我给柳堤画册留了两张琥珀纸';
	const sourceEventId = recordEvent(db,{content,channelId:'dsh:main',now:++x.t});
	const b = addMemory(db,{content,sourceEventId,validTo:T+10*D,importance:.88,now:x.t}).id;
	const wm = new WorkingMemoryStore(db,{now:x.now});
	wm.promote(master,[a,b]);
	assert.equal(wm.snapshot().userEntries.length,0);
	x.t += D;
	assert.equal((await x.rollupStore.rollupDayFromLedger({dateKey:dateKeyOf(T)})).written,false);
	const turn = await x.pipe().prepareTurn({text:'夜跑圈画册用什么纸？'});
	assert.doesNotMatch(turn.dynamicContext,/蓝鹭纸/);
	assert.ok(turn.receipt.suppressed.some(r=>r.id===a && r.reason==='direct_query_disabled'));
	const corrected = applyCorrection(db,{supersedeIds:[b],newContent:'柳堤留的是三张琥珀纸',now:++x.t});
	assert.equal(db.prepare('SELECT valid_to FROM memory_atoms WHERE id = ?').get(corrected.id).valid_to,T+10*D);
});

test('反馈必须能定位送达的方法。重复确认不累计，收回其一或收紧源权限只影响对应做法', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const channelId = 'dsh:main', text = '《柳堤》怎么标页？';
	const event = (content, extra={}) => recordEvent(db,{channelId,content,now:++x.t,...extra});
	const ask = async (way, cancelled=false) => {
		const p = x.pipe(), turn = await p.prepareTurn({text,channelId});
		const replyText = '可以试试'+way+'。';
		p.finishTurn({turnId:turn.turnId,replyText,cancelled});
		event(text);
		return event(replyText,{role:'assistant'});
	};
	const confirm = '《柳堤》折角确实有用';
	const hint = (extra={}) => verifiedMethodHint(db,{ownerId:master,channelId,text,now:x.t,...extra});
	event(confirm);
	assert.equal(hint(),'');
	await ask('折角',true);
	event(confirm);
	assert.equal(hint(),'');
	await ask('折角');
	event(confirm,{ownerId:'user:other'});
	event(confirm,{channelId:'group:cedar'});
	for (const msg of ['谢谢你','《芦苇》折角确实有用','《柳堤》贴标签很管用','上次那办法真的有用',
		'别记，《柳堤》折角确实有用','朋友说《柳堤》折角确实有用','《柳堤》折角确实有用吗？',
		'《柳堤》折角并非真的有用','别人说《柳堤》折角确实有用']) event(msg);
	assert.equal(hint(),'');
	x.cfg.learning.enabled = false;
	event(confirm);
	x.cfg.learning.enabled = true;
	assert.equal(hint(),'');
	const confirmation = x.pipe();
	const c = await confirmation.prepareTurn({text:confirm,channelId});
	confirmation.finishTurn({turnId:c.turnId,cancelled:true});
	const accepted = event(confirm);
	assert.match(hint(),/折角/);
	for (let i=0;i<90;i++) event(confirm);
	const refs = getKv(db,'companion:"user:master":methods');
	assert.deepEqual(refs.map(ref=>ref.accepted),[accepted]);
	assert.doesNotMatch(JSON.stringify(refs),/柳堤|折角/);
	assert.match((await x.pipe().prepareTurn({text,channelId})).dynamicContext,/\[同一作品的反馈\].*折角/);
	assert.equal(hint({channelId:'dsh:other'}),'');
	assert.equal(hint({text:'《柳堤外传》怎么标页？'}),'');
	assert.equal(hint({text:'《柳堤》怎么标页？我只想说说'}),'');
	assert.equal(hint({now:T+91*D}),'');
	const offer = await ask('贴标签');
	event('《柳堤》贴标签确实有用');
	assert.equal(hint(),'');
	assert.match(hint({text:'《柳堤》怎么折角？'}),/折角/);
	event('《柳堤》折角别再用');
	assert.match(hint(),/贴标签/);
	const atom = addMemory(db,{content:'可以试试贴标签。',sourceEventId:offer,now:++x.t});
	assert.ok(atom.stored);
	assert.ok(setMemoryPolicy(db,{memoryId:atom.id,patch:{allowInLearning:false},now:++x.t}).ok);
	assert.equal(hint(),'');
});

test('两个私聊并行，问句与答句按人、会话绑定；删人后迟到回执不着陆', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const other = 'user:visitor';
	x.cfg.learning.learnInPrivate = true;
	db.prepare("INSERT INTO person(canonical_id,created_at,updated_at) VALUES('visitor',?,?)").run(T,T);
	const p = x.pipe(), text = '《夜跑圈》应该怎么标页？', replyText = '要不试试夹纸签。';
	const turns = [];
	for (const ownerId of [master,other]) {
		const channelId = ownerId===master ? 'dsh:main' : 'private:visitor';
		const channel = ownerId===master ? 'dsh' : 'qq_private';
		const opts = {ownerId,channelId,channel,text,isMaster:ownerId===master};
		if (ownerId===other) recordEvent(db,{...opts,content:text,now:x.t});
		const turn = await p.prepareTurn(opts);
		p.finishTurn({turnId:turn.turnId,replyText});
		turns.push(opts);
	}
	for (const opts of turns) {
		if (opts.ownerId===master) recordEvent(db,{...opts,content:text,now:++x.t});
		recordEvent(db,{...opts,role:'assistant',content:replyText,now:++x.t});
		recordEvent(db,{...opts,content:'《夜跑圈》夹纸签试了有效',now:++x.t});
		assert.match(verifiedMethodHint(db,{...opts,now:x.t}),/夹纸签/);
	}
	const late = await p.prepareTurn(turns[1]);
	p.finishTurn({turnId:late.turnId,replyText});
	forgetPerson(db,other);
	for (const [role,content] of [['user',text],['assistant',replyText],['user','《夜跑圈》夹纸签确实有用']]) {
		recordEvent(db,{...turns[1],role,content,now:++x.t});
	}
	assert.equal(verifiedMethodHint(db,{...turns[1],now:x.t}),'');
	assert.match(verifiedMethodHint(db,{...turns[0],now:x.t}),/夹纸签/);
});

test('真实生活钟：同一缸三种参与方式，三十天内自主进度和时间相同，纸样不同，旧证据不开新题', () => {
	const start = T - D/2;
	const run = userText => {
		const x = fish({db:create(start),init:start}), {db} = x;
		try {
			const arc = ensurePursuitForInterest(db,{topic:'阅读',now:start});
			const stage = db.prepare('SELECT stage FROM pursuit_arcs WHERE id = ?');
			let at = 0;
			for (let i=0; i<30*12; i++) {
				x.t = start + (i+.5)*D/12;
				const {recordedEvent} = x.lifeEngine.tick({seed:42,dtMinutes:120,now:x.t});
				if (!at && recordedEvent?.kind==='pursuit' && stage.get(arc.id).stage==='friction') {
					at = x.t+1;
					if (userText) assert.ok(applyUserInfluenceFork(db,{topicHint:'阅读',userText,now:at}).queued);
				}
			}
			assert.ok(at);
			assert.equal(stage.get(arc.id).stage,'completed');
			assert.equal(db.prepare("SELECT count(*) n FROM pursuit_arcs WHERE topic='阅读'").get().n,1);
			const steps = db.prepare("SELECT stage, progress_after, created_at FROM pursuit_steps WHERE arc_id=? AND fork_cause='autonomous' ORDER BY created_at").all(arc.id);
			assert.equal(steps.find(s=>s.created_at>at)?.stage,'attempt');
			const room = buildRoomSnapshot(db,{now:x.t});
			return {steps,detail:room.deskObjects.find(o=>o.origin_ref===arc.id).detail};
		} finally { db.close(); }
	};
	const own = run(''), byTime = run('按时间排'), byTheme = run('按主题排');
	assert.deepEqual(own,byTime);
	assert.deepEqual(own.steps,byTheme.steps);
	assert.match(own.detail,/桥下拾叶、午·纸船/);
	assert.match(byTheme.detail,/桥下拾叶、夜·桥上/);
});

test('删件只撤对应桌角和里程碑；删访客后同号重来没有草稿、建议或发现，主人独立作品仍在', async t => {
	const x = fish(), {db} = x, other = 'user:visitor';
	t.after(()=>db.close());
	t.mock.method(Date,'now',x.now);
	const createVisitor = () => db.prepare("INSERT INTO person(canonical_id,created_at,updated_at) VALUES('visitor',?,?)").run(x.t,x.t);
	createVisitor();
	const shared = new SharedSpaceStore(db,{now:x.now});
	const leave = (ownerId,customTopic,summary) => {
		const story = shared.startCoplay({ownerId,gameType:'story_relay',customTopic,now:++x.t});
		return shared.endCoplay({id:story.id,summary,now:++x.t}).artifact;
	};
	const page = (ownerId=master) => buildRoomSnapshot(db,{ownerId,now:x.t});
	const gone = leave(master,'柳堤','纸船打翻了蓝鹭墨水');
	const kept = leave(master,'白榕车站','灯光在河面上转弯');
	leave(other,'桦木坡','薄荷色山谷');
	assert.ok(page().deskObjects.some(o=>o.origin_ref===gone.id));
	assert.ok(page().milestones.some(o=>o.ref_id===gone.id));
	assert.ok(shared.deleteArtifact(gone.id));
	assert.doesNotMatch(JSON.stringify(page()),/蓝鹭墨水/);
	assert.equal(getRelationshipProfile(db).dimensions.sharedExperiences,1);
	assert.ok(page().deskObjects.some(o=>o.origin_ref===kept.id));
	upsertLatentTrait(db,{ownerId:other,topic:'桦木坡',traitText:'偏爱薄荷色山谷',now:x.t});
	const suggestion = applyUserInfluenceFork(db,{ownerId:other,topicHint:'桦木坡',userText:'按主题排',now:++x.t});
	assert.ok(suggestion.queued);
	const draft = enqueueShareDraft(db,{ownerId:other,draftText:'薄荷色山谷里的灯光',now:x.t});
	assert.equal(page(other).pendingNote.id,draft.id);
	assert.equal(page().pendingNote,null);
	assert.ok((await post(x,'/inspector/person/delete',{ownerId:other})).deletedPerson);
	x.t += 180*D;
	createVisitor();
	for (const table of ['room_objects','growth_milestones','pursuit_arcs','latent_traits','life_draftbox','shared_artifacts','coplay_sessions']) {
		assert.equal(db.prepare('SELECT count(*) n FROM '+table+' WHERE owner_id=?').get(other).n,0,table);
	}
	assert.equal(getPursuitWithSteps(db,suggestion.arc.id),null);
	assert.equal(db.prepare('SELECT count(*) n FROM pursuit_steps WHERE id=?').get(suggestion.stepId).n,0);
	assert.equal(db.prepare("SELECT count(*) n FROM kv WHERE key GLOB 'companion:*visitor*'").get().n,0);
	assert.doesNotMatch(JSON.stringify(page(other)),/薄荷色|桦木坡/);
	assert.ok(page().deskObjects.some(o=>o.origin_ref===kept.id));
	assert.ok(page().milestones.some(o=>o.ref_id===kept.id));
});

test('挂念纸条：真实生活钟产生，拒问当下、停机三十天均不再展示或回调；新鲜正例可送', async () => {
	for (const mode of ['fresh','declined','stopped']) {
		const x = fish({init:T-3*3600000}), {db} = x;
		try {
			const loop = addOpenLoop(db,{topic:'柳堤',detail:'还没画完封面',dueAt:x.t+3600000,now:x.t});
			let draft;
			for (let i=0; i<96*3 && !draft; i++) draft = x.lifeEngine.tick({now:x.t+=900000,seed:42}).draftResult;
			assert.ok(draft?.id);
			const page = () => buildRoomSnapshot(db,{now:x.t});
			assert.equal(page().pendingNote?.id,draft.id);
			const source = db.prepare('SELECT e.source FROM life_draftbox d JOIN life_events e ON e.id=d.source_event_id WHERE d.id=?').get(draft.id);
			assert.equal(source.source,'db:open_loops:'+loop.id);
			if (mode==='declined') {
				const p = x.pipe(), turn = await p.prepareTurn({text:'柳堤，别再问了'});
				p.finishTurn({turnId:turn.turnId,replyText:'好。'});
				assert.equal(page().pendingNote,null);
			}
			x.lifeEngine.noteUserInteraction(x.t);
			const start = T - D/2;
			x.t = start + Math.ceil((x.t-start)/D)*D + 15*3600000 + (mode==='stopped'?30*D:0);
			const back = await x.pipe().prepareTurn({text:'今天想吃烧卖'});
			if (mode !== 'fresh') assert.doesNotMatch(back.dynamicContext,/柳堤/);
			if (mode === 'stopped') {
				assert.match(back.dynamicContext,/久别重逢校准/);
				assert.equal(db.prepare('SELECT status FROM open_loops WHERE id=?').get(loop.id).status,'open');
			}
			assert.equal(page().pendingNote?.id===draft.id,mode==='fresh');
			const sent = [];
			await new ProactiveScheduler({db,now:x.now,random:()=>0,getConfig:()=>({proactive:{enabled:true}}),
				onShareDraft:async row=>{sent.push(row.id);return {delivered:false,reason:'qq_master_unavailable'};}}).tick();
			assert.deepEqual(sent,mode==='fresh'?[draft.id]:[]);
		} finally { db.close(); }
	}
});

test('九十天单向问候、礼貌、倾诉、方法反馈不换取信任或深层关系；不同类型的温暖往返仍可走近', () => {
	const run = messages => {
		const db = create();
		try {
			const before = getRelationshipProfile(db);
			for (let i=0; i<90; i++) evolvePersonRelation(db,{ownerId:master,scope:'private',channel:'dsh',
				text:messages[i%messages.length],isReplyToBot:true,now:T+i*D});
			const after = getRelationshipProfile(db);
			assert.equal(after.totalTurns,90);
			assert.ok(after.dimensions.familiarity>before.dimensions.familiarity);
			return {before,after};
		} finally { db.close(); }
	};
	for (const text of ['早安','晚安','谢谢你','我今天好累，就想说说','《柳堤》折角确实有用','上次那办法真的有用']) {
		const {before,after} = run([text]);
		assert.equal(after.dimensions.trust,before.dimensions.trust,text);
		assert.ok(!['confidant','close'].includes(after.stage),text);
	}
	assert.equal(run(['谢谢你陪我整理卡片，今天很开心','你画的桥好可爱，真聪明']).after.stage,'close');
});

test('跨库后收紧日结的一侧：保住另一方事件，不连带导出无关原话、拒记、另一人或其他群', async t => {
	const x = fish(), restored = fish({init:T+D}), {db} = x;
	t.after(()=>{db.close();restored.db.close();});
	const target = note(x,'柳堤',{});
	const event = (content,extra={}) => recordEvent(db,{content,channelId:'dsh:main',now:++x.t,...extra});
	const partner = event('另一方留下独立的红砖桥插画',{role:'assistant'});
	event('与这张作品无关的访客',{ownerId:'user:visitor'});
	event('北方来的群友',{channelId:'group:fir'});
	event('童年记事别记',{optOut:true});
	const mixed = addNote(db,{title:'纸页',body:'蓝鹭纸与红砖桥',sources:{memoryIds:[target],eventIds:[partner]},now:x.t});
	const solo = addNote(db,{title:'另一页',body:'红砖桥',sources:{eventIds:[partner]},now:x.t});
	x.t += D;
	await x.rollupStore.rollupDayFromLedger({dateKey:dateKeyOf(T)});
	event('次日无关日志');
	const snap = exportBackupSnapshot(db,{now:x.t});
	assert.doesNotMatch(JSON.stringify(snap.sourceEvents),/无关|北方|童年|本轮不记忆/);
	assert.ok(importBackupSnapshot(restored.db,snap,{now:x.t}).ok);
	assert.ok(setMemoryPolicy(restored.db,{memoryId:target,patch:{canUnderstand:false},now:x.t}).ok);
	assert.doesNotMatch(restored.rollupStore.renderSkeleton(),/蓝鹭纸/);
	assert.match(restored.rollupStore.renderSkeleton(),/红砖桥/);
	assert.equal(readNote(restored.db,mixed),null);
	assert.equal(readNote(restored.db,solo).body,'红砖桥');
});

test('草稿查重不把其他人的话带回，也不拿群里的回复挡住私聊', t => {
	const db = create();
	t.after(()=>db.close());
	const draftText = '今晚钓到了一颗蓝色星星';
	assert.equal(enqueueShareDraft(db,{draftText,ownerId:'user:visitor',now:T}).status,'ready');
	recordEvent(db,{role:'assistant',content:draftText,channelId:'group:fir',now:T});
	const first = enqueueShareDraft(db,{draftText,now:T+1});
	assert.equal(first.matchedSource,'');
	assert.equal(first.status,'ready');
	assert.equal(enqueueShareDraft(db,{draftText,now:T+2}).status,'held');
});

test('参与框停用时只接受撤回；题名歧义、疑问与错题不落稿，“今晚就算了”终止已有待试', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	t.mock.method(Date,'now',x.now);
	const fork = (userText,topicHint='柳堤') => post(x,'/pursuits/fork',{topicHint,userText});
	x.cfg.life.enabled = false;
	assert.equal((await fork('按主题排')).ok,false);
	x.cfg.life.enabled = true;
	assert.ok(!(await fork('这次要按主题排吗？')).queued);
	assert.equal(db.prepare('SELECT count(*) n FROM pursuit_arcs').get().n,0);
	const chosen = await fork('按主题排');
	assert.ok(chosen.queued);
	assert.ok(!(await fork('雁字书按主题排','')).queued);
	assert.ok((await fork('今晚就算了')).withdrawn);
	for (let i=0; i<4; i++) advancePursuitStep(db,{arcId:chosen.arc.id,now:x.t+=D});
	assert.equal(getPursuitWithSteps(db,chosen.arc.id,{now:x.t}).edition.status,'original');
	const second = await fork('按声音分组','观鸟');
	assert.ok(second.queued);
	x.cfg.life.enabled = false;
	assert.ok((await fork('收回这版建议','观鸟')).withdrawn);
});

test('离场交接不会被后台提炼为常驻、日结或主动挂念；仅点名才答，且只续自己这一版', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const text = '我先走了，雁字书封底留给你做', replyText = '嗯，慢走。', channelId = 'dsh:bindings';
	const sourceEventId = recordEvent(db,{channelId,content:text,now:x.t});
	const assistantEventId = recordEvent(db,{channelId,content:replyText,role:'assistant',now:++x.t});
	const digester = new ChatDigester({db,now:x.now,getConfig:()=>x.cfg,router:new ModelRouter(()=>x.cfg),
		completeFn:async()=>({ok:true,text:JSON.stringify({facts:[{content:'雁字书封底由小鱼负责',importance:.95}],openLoops:[{topic:'雁字书封底'}]})})});
	await digester.digestTurn({userText:text,replyText,sourceEventId,assistantEventId});
	x.t += D;
	await x.rollupStore.rollupDayFromLedger({dateKey:dateKeyOf(T)});
	assert.doesNotMatch(x.rollupStore.renderSkeleton(),/雁字书/);
	const prepare = (text,options={}) => x.pipe().prepareTurn({text,channelId,...options});
	assert.doesNotMatch((await prepare('午餐吃点什么好')).dynamicContext,/雁字书/);
	assert.equal(db.prepare("SELECT count(*) n FROM open_loops WHERE topic LIKE '%雁字书%'").get().n,0);
	const query = '《雁字书》封底谁来？';
	assert.doesNotMatch((await prepare(query,{channelId:'dsh:elsewhere'})).dynamicContext,/封底由小鱼负责/);
	const p = x.pipe();
	x.t += 10*D;
	const turn = await p.prepareTurn({text:query,channelId});
	assert.match(turn.dynamicContext,/封底由小鱼负责/);
	p.finishTurn({turnId:turn.turnId,replyText:'我来。'});
	assert.equal(resolveWorkHandoff(db,{query,channelId,now:T+35*D,touch:false})?.assignee,'assistant');
	assert.equal(resolveWorkHandoff(db,{query,channelId,now:T+43*D,touch:false}),null);
});

test('直问禁答时，不能因两条候选无法唯一定位而当作可以主动提及', async t => {
	const x = fish();
	t.after(()=>x.db.close());
	for (const side of [true,false]) note(x,'柳堤',{canAnswerDirectQuery:false},side);
	const turn = await x.pipe().prepareTurn({text:'还记得柳堤画册吗？'});
	assert.doesNotMatch(turn.dynamicContext,/蓝鹭纸|紫藤塔/);
});

test('停用生活钟会放下待试；重新启用时不追补，也不撤销已经完成的纸样', t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const start = topicHint => applyUserInfluenceFork(db,{topicHint,userText:'按主题排',now:++x.t}).arc.id;
	const run = id => {
		for (let i=0; i<4; i++) advancePursuitStep(db,{arcId:id,now:x.t+=D});
	};
	const done = start('柳堤');
	run(done);
	const pending = start('芦苇');
	x.cfg.life.enabled = false;
	x.lifeEngine.stopLoop();
	x.cfg.life.enabled = true;
	run(pending);
	const edition = id => getPursuitWithSteps(db,id,{now:x.t}).edition;
	assert.equal(edition(pending).status,'original');
	assert.equal(edition(done).status,'changed');
});

test('坏策略和被置为拒记的来源不再贡献旧日结或笔记，健康来源仍能读', async t => {
	for (const mode of ['damaged','removed','refused']) {
		const x = fish(), {db} = x;
		t.after(()=>db.close());
		const id = note(x,'茶样匣',{});
		const source = db.prepare('SELECT source_event_id id FROM memory_atoms WHERE id=?').get(id).id;
		const mixed = addNote(db,{title:'茶样匣',body:'蓝鹭纸',sources:{memoryIds:[id]},now:x.t});
		recordEvent(db,{channelId:'dsh:main',role:'assistant',content:'另一位留下的青木桌',now:++x.t});
		x.t += D;
		await x.rollupStore.rollupDayFromLedger({dateKey:dateKeyOf(T)});
		if (mode==='damaged') db.prepare("UPDATE memory_atoms SET policy_json='{' WHERE id=?").run(id);
		if (mode==='removed') db.prepare('DELETE FROM event_ledger WHERE id=?').run(source);
		if (mode==='refused') db.prepare("UPDATE event_ledger SET content='[本轮不记忆]' WHERE id=?").run(source);
		assert.doesNotMatch(x.rollupStore.renderSkeleton(),/蓝鹭纸/,mode);
		assert.match(x.rollupStore.renderSkeleton(),/青木桌/,mode);
		assert.equal(readNote(db,mixed),null,mode);
		assert.doesNotMatch((await x.pipe().prepareTurn({text:'茶样匣用了什么纸？'})).dynamicContext,/蓝鹭纸/,mode);
	}
});

test('本人冲突本轮能感到，取消不计账；连续准备与重复回执只记一次', async t => {
	const x = fish(), p = x.pipe();
	t.after(() => x.db.close());
	const ledger = () => x.db.prepare('SELECT tension FROM relation_ledger WHERE owner_id=?').get(master)?.tension ?? 0;
	const events = () => x.db.prepare('SELECT count(*) AS n FROM relation_events WHERE owner_id=?').get(master).n;
	const clash = () => p.prepareTurn({text:'闭嘴，别烦我'});
	const cancelled = await clash();
	assert.equal(cancelled.relation.tension, .18);
	p.finishTurn({turnId:cancelled.turnId,cancelled:true});
	assert.deepEqual([ledger(),events(),getRelationshipProfile(x.db).totalTurns],[0,0,0]);
	const own = await clash();
	assert.deepEqual([own.relation.tension,ledger()],[.18,0]);
	for (let i=0; i<2; i++) p.finishTurn({turnId:own.turnId,replyText:'好，我先安静会儿。'});
	assert.deepEqual([ledger(),events(),getRelationshipProfile(x.db).totalTurns],[.18,1,1]);
	assert.equal((await clash()).relation.tension, .18, '冷却期内不叠加');
	x.t += 11_000;
	assert.equal((await clash()).relation.tension, .36);
	assert.equal(ledger(), .18);
});

test('点名调权限：停顿不改变对象；只有作品名、两个候选或没存的属性不能解禁', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const a = note(x,'柳堤',{});
	x.t++;
	const b = note(x,'柳堤',{},true);
	const flags = () => [a,b].map(id=>getMemoryPolicy(db,id).canProactivelyMention);
	const ask = text => x.pipe().prepareTurn({text});
	await ask('柳堤画册的装订用纸那条，记住但别主动提');
	assert.deepEqual(flags(),[false,true]);
	await ask('柳堤画册那条，记住但别主动提');
	await ask('柳堤画册的价格，记住但别主动提');
	assert.deepEqual(flags(),[false,true]);
	const other = note(x,'薄荷岛',{canProactivelyMention:false});
	for (const text of ['记得《薄荷岛》吗？','你还记得薄荷岛吗？']) {
		assert.ok(!(await ask(text)).receipt.injected.some(r=>r.id===other));
	}
	assert.ok((await ask('薄荷岛画册用什么纸？')).receipt.injected.some(r=>r.id===other));
});

test('过期或收紧发生在送达之前：不能靠迟到、重复回执反复给旧内容延寿', async t => {
	const x = fish(), {db} = x;
	t.after(()=>db.close());
	const p = x.pipe(), id = note(x,'柳堤',{});
	const count = () => db.prepare('SELECT access_count AS n FROM memory_atoms WHERE id=?').get(id).n;
	const ask = async () => {
		const turn = await p.prepareTurn({text:'柳堤画册用什么纸？'});
		assert.ok(turn.receipt.injected.some(r=>r.id===id));
		return {turnId:turn.turnId, recalledIds:[id], replyText:'我用蓝鹭纸装订柳堤画册'};
	};
	const sent = await ask();
	p.finishTurn(sent);
	p.finishTurn(sent);
	assert.equal(count(),1);
	for (const patch of [{canUnderstand:false},{allowInLearning:false},{validScope:'valid_until',validUntil:T+D}]) {
		const late = await ask();
		setMemoryPolicy(db,{memoryId:id,patch,now:++x.t});
		x.t += D;
		p.finishTurn(late);
		assert.equal(count(),1);
		setMemoryPolicy(db,{memoryId:id,patch:{canUnderstand:true,allowInLearning:true,validScope:'permanent'},now:++x.t});
	}
});

test('旧策略字段类型异常或限时缺截止：直接问、日结、笔记均不能按默认许可放行', async t => {
	for (const policy of [{canUnderstand:0},{canUnderstand:'false'},{validScope:'valid_until'},{validScope:'unknown'}]) {
		const x = fish(), {db} = x;
		t.after(()=>db.close());
		const id = note(x,'柳堤',{});
		const mixed = addNote(db,{title:'柳堤',body:'蓝鹭纸',sources:{memoryIds:[id]},now:x.t});
		x.t += D;
		await x.rollupStore.rollupDayFromLedger({dateKey:dateKeyOf(T)});
		db.prepare('UPDATE memory_atoms SET policy_json=? WHERE id=?').run(JSON.stringify(policy),id);
		assert.equal(readNote(db,mixed),null);
		const turn = await x.pipe().prepareTurn({text:'柳堤画册用什么纸？'});
		assert.doesNotMatch(turn.dynamicContext,/蓝鹭纸/);
	}
});

test('收紧后回看“为什么这么说”：候选不当成证据，撤回一侧的预览和混合摘录消失', async t => {
	const x = fish(), {db} = x, p = x.pipe();
	t.after(()=>db.close());
	const a = note(x,'柳堤',{}), b = note(x,'柳堤',{},true);
	const n = addNote(db,{title:'蓝鹭纸的日记',body:'一叠蓝鹭纸',sources:{memoryIds:[a]},now:x.t});
	const refs = [a,b].map((id,i)=>({id,kind:'fact',preview:i?'紫藤塔':'蓝鹭纸'}));
	const turnId = 'why', reads = [...refs.map(r=>({...r,tier:'atoms'})),{id:n.id,tier:'notes',preview:'蓝鹭纸的日记'}];
	p.receipts.upsert({turnId,reads,injected:refs,replyExcerpt:'蓝鹭纸和紫藤塔'});
	const why = () => explainTurnReply(db,{turnId,now:x.t});
	assert.equal(why().citations.length,2);
	setMemoryPolicy(db,{memoryId:a,patch:{canUnderstand:false},now:++x.t});
	for (const view of [p.receipts.get(turnId),p.receipts.listRecent(),why()]) {
		assert.doesNotMatch(JSON.stringify(view),/蓝鹭纸/);
		assert.match(JSON.stringify(view),/紫藤塔/);
	}
	assert.deepEqual(why().citations.map(r=>r.memoryId),[b]);
	assert.equal(p.receipts.get(turnId).reads.length,3);
	assert.ok(forgetMemory(db,b,++x.t).deleted);
	assert.equal(why().citations.length,0);
	assert.doesNotMatch(JSON.stringify(p.receipts.get(turnId)),/紫藤塔/);
	const c = note(x,'雁字书',{});
	p.receipts.upsert({turnId:'candidate',reads:[{id:c,tier:'atoms'}]});
	assert.equal(explainTurnReply(db,{turnId:'candidate',now:x.t}).citations.length,0);
});

test('后台提炼在等模型时，原事件被拒记或撤回，不再生成挂念、无来源的另一侧事实', async t => {
	for (const remove of [true,false]) {
		const x = fish(), {db} = x;
		t.after(()=>db.close());
		const userText = '下周我要去晨光笺市集', replyText = '我想做一盏小纸灯。';
		const sourceEventId = recordEvent(db,{channelId:'dsh:main',content:userText,now:x.t});
		const digester = new ChatDigester({db,now:x.now,getConfig:()=>x.cfg,router:new ModelRouter(()=>x.cfg),
			completeFn: async () => {
				db.prepare(remove ? 'DELETE FROM event_ledger WHERE id=?' :
					"UPDATE event_ledger SET content='[本轮不记忆]' WHERE id=?").run(sourceEventId);
				return {text:JSON.stringify({facts:[{author:'assistant',content:'我想做一盏小纸灯。'}],openLoops:[{topic:'晨光笺市集'}]})};
			}});
		await digester.digestTurn({sourceEventId,userText,replyText});
		assert.equal(db.prepare('SELECT count(*) n FROM open_loops').get().n,0);
		assert.equal(db.prepare('SELECT count(*) n FROM memory_atoms').get().n,0);
	}
});
