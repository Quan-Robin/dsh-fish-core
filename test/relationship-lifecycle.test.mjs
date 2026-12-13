import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { openDatabase, ensureMasterPerson, getKv, resolveOrCreateQqPerson } from '../lib/memory/db.js';
import { addMemory, applyCorrection, recordEvent } from '../lib/memory/store.js';
import { WorkingMemoryStore } from '../lib/memory/runtime.js';
import { EpisodeRollupStore } from '../lib/memory/rollups.js';
import { recordUserTaughtMeme, USER_TAUGHT_MEMES_KV } from '../lib/memory/memewiki.js';
import { ModelRouter } from '../lib/models/router.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { DialoguePipeline, ChatDigester } from '../lib/dialogue/pipeline.js';
import { createRoutesHandler } from '../lib/routes.js';
import { insertExemplar, pickExemplars } from '../lib/dialogue/style-exemplars.js';
import { compileDynamicContextParts } from '../lib/scene/compiler.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { beijingDateParts } from '../lib/life/circadian.js';
import { loadWeightedEventPool, recentInterest } from '../lib/life/pool.js';
import { withoutReportedSpeech } from '../lib/retrieval/segment.js';
import { detectSignal } from '../lib/affect/engine.js';
import { declinesMemory } from '../lib/memory/write-gate.js';
import { KurolaceReranker } from '../lib/retrieval/kurolace-reranker.js';
import { readRhythm, rememberRhythm, rhythmKey } from '../lib/expression/reply-rhythm.js';

const DAY = 86_400_000;
const start = Date.parse('2026-08-01T12:00:00+08:00');
test('六周记忆的粗排只参与一次融合，保留同量纲的未精排尾部和纠错保护',async()=>{
	const queries = [[.017147,.4425,.803,.030414,.7849,.3174],[.025341,.5381,.9054,.050474,1,.1827],
		[.02442,.5291,.9244,.047514,1,.1585],[.034564,.7183,.9492,.053998,1,.5878]];
	const rr=new KurolaceReranker({getConfig:()=>({topN:2,marginTop1:1.1}),
		scorePairsFn:async(_,docs)=>docs.map(p=>Math.log(+p/(1-Number(p))))});
	for (const [raw,norm,p,peak,high,q] of queries) {
		const candidate=(id,finalScore,normalizedScore,prob,kind='fact')=>({mem:{id,kind,content:String(prob)},normalizedScore,finalScore});
		const tail=candidate('tail',raw/2,norm/2,.2);
		const batch=[candidate('new',peak,high,q),candidate('old',raw,norm,p),tail];
		const fused=await rr.rerank('跨周回忆',batch);
		assert.equal(fused.items[0].mem.id,'old');
		assert.equal(fused.items[0].finalScore,peak);
		assert.equal(fused.items[2],tail);
		assert.equal((await rr.rerank('粗排优先',batch,{biWeight:1,rrWeight:0})).items[0].mem.id,'new');
		assert.equal((await rr.rerank('只看模型',batch,{biWeight:0,rrWeight:1})).items[0].mem.id,'old');
		assert.deepEqual(batch.map(c=>c.mem.id),['new','old','tail']);
	}
	const unscaled = [{content:'.2'}, {content:'.9'}];
	const zeros = unscaled.map(c => ({...c, finalScore:0}));
	assert.deepEqual((await rr.rerank('没有权重',zeros)).items.map(c=>c.finalScore),[0,0]);
	const independent = (await rr.rerank('独立排序',unscaled)).items;
	assert.equal(independent[0].content,'.9');
	assert.ok(independent[0].finalScore > independent[1].finalScore);
	for(const kind of ['fact','boundary','correction']) {
		const batch=['fact','fact',kind].map((k,i)=>({mem:{kind:k,id:i,content:'.01'},finalScore:.01,normalizedScore:.3}));
		const r=await rr.rerank('无匹配的问句',batch);
		assert.equal(r.fpGated,kind==='fact');
		assert.equal(r.items.some(c=>c.mem.kind===kind),kind!=='fact');
	}
});

test('跨两百多个群的表达节奏有界，损坏、未来与过期条目不注入后续提示',t=>{
	const {db,now}=fixture(t);
	const cache=new Map();
	const identity=(n)=>({channel:'qq_group',ownerId:'user:master',shape:'brief_ack',ruleIds:[],strategy:'接梗顺话',
		followupScope:{scope:'group',groupId:String(n)},rhythmKey:rhythmKey(db,'qq_group','user:master',String(n),'group')});
	for(let i=1;i<=250;i++) rememberRhythm(db,cache,identity(i),[],now()+i);
	const count=()=>db.prepare("SELECT COUNT(*) n FROM kv WHERE key GLOB 'expression.rhythm.*'").get().n;
	assert.equal(count(),200);
	const read=(i,ts)=>readRhythm(db,cache,`group:${i}`,identity(i).rhythmKey,ts);
	assert.equal(read(50,now()+250),undefined);
	assert.equal(read(51,now()+250).strategy,'接梗顺话');
	assert.equal(read(250,now()+249),undefined);
	for(const value of ['{', JSON.stringify({...read(51,now()+250),strategy:'这段任意正文不应当带入对话'})]) {
		db.prepare('UPDATE kv SET value=? WHERE key=?').run(value,identity(248).rhythmKey);
		assert.equal(read(248,now()+250),undefined);
	}
	const expiry=now()+250+14*DAY;
	assert.ok(read(250,expiry-1));
	assert.equal(read(250,expiry),undefined);
	rememberRhythm(db,cache,identity(251),[],expiry);
	assert.equal(count(),1);
});
const getConfig = () => DEFAULT_CONFIG;
function fixture(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	let time = start;
	const now = () => time;
	ensureMasterPerson(db, time);
	const person = qqUin => 'user:' + resolveOrCreateQqPerson(db, { qqUin, nickname: '小秋', now: time }).canonical_id;
	const router = new ModelRouter(getConfig, { now });
	const open = () => new DialoguePipeline({ db, now, router, getConfig, affect: new AffectEngine(db, { now }), embedder: { enabled: false } });
	const pipeline = open();
	const route = createRoutesHandler({ db, pipeline, getConfig });
	async function forget(ownerId) {
		const req = Readable.from([Buffer.from(JSON.stringify({ ownerId }))]);
		req.method = 'POST';
		let result;
		await route(req, { writeHead() {}, end(body) { result = JSON.parse(body); } }, '/inspector/person/delete');
		return result;
	}
	return { db, now, router, open, pipeline, person, forget, advance: () => { time += DAY; } };
}

test('连续六周高频主题：手工操作要求消歧，后台保留新陈述、来源与索引，不覆盖旁支或重复入库', async t => {
	const { db, now, advance, person, router, open } = fixture(t);
	const a = person('81101'), b = person('81102');
	const topics = ['咖啡', '耳机', '加班', '橘猫', '晚饭', '公园'];
	const indexed = [], warnings = [];
	let extracted;
	const digest = new ChatDigester({ db, now, router, completeFn: async () => ({ text: JSON.stringify(extracted) }),
		worker: { enqueueRealtime: id => indexed.push(id) }, log: (...args) => warnings.push(args.join(' ')) });
	const wm = new WorkingMemoryStore(db, { now });
	for (let day = 0; day < 42; day++, advance()) {
		const topic = topics[Math.floor(day / 7)];
		if (day % 7 === 0) {
			for (const ownerId of [a, b]) {
				for (const content of [`关于${topic}我一直选蓝色的杯子`, `妹妹把${topic}写进自己的暑假作文`]) {
					assert.ok(addMemory(db, { ownerId, content, now: now() }).stored);
				}
			}
		}
		if (day % 7 !== 6) continue;
		const content = `更正一下，关于${topic}我现在选绿色的杯子`;
		const sourceEventId = recordEvent(db, { ownerId: a, sessionId: 'a', channelId: 'private:81101', content, now: now() });
		assert.equal(applyCorrection(db, { ownerId: a, supersedeTopic: topic, newContent: content, now: now() }).ok, false);
		extracted = { corrections: [{ topic, content, keywords: topic }] };
		const turn = { ownerId: a, sourceEventId, userText: content };
		assert.equal((await digest.digestTurn({ ...turn, userText: `这次别记，${content}` })).skipped, 'memory_opt_out');
		assert.equal((await digest.digestTurn(turn)).stored, 1);
		assert.equal((await digest.digestTurn(turn)).stored, 0);
		const row = db.prepare('SELECT * FROM memory_atoms WHERE source_event_id=?').get(sourceEventId);
		assert.deepEqual([row.owner_id,row.id,row.kind,row.content], [a,indexed.at(-1),'correction',content]);
		assert.ok(wm.snapshot(a).projectionText.includes(content));
		assert.ok((await open().prepareTurn({ ownerId:a, channel:'qq_private', text:`${topic}的杯子选什么颜色` })).dynamicContext.includes(content));
	}
	assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_atoms WHERE status <> 'active'").get().n, 0);
	assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_atoms WHERE owner_id=?').get(b).n, 12);
	assert.equal(indexed.length, topics.length);
	assert.ok(warnings.some(s => s.includes('多条')));
	assert.doesNotMatch(warnings.join(' '), /杯子|8110|咖啡|橘猫/u);
	const old = db.prepare("SELECT id FROM memory_atoms WHERE owner_id=? AND kind='fact' LIMIT 1").get(a).id;
	const sentences = () => db.prepare('SELECT COUNT(*) n FROM memory_sentences WHERE memory_id=?').get(old).n;
	assert.ok(sentences() > 0);
	assert.deepEqual(applyCorrection(db,{ ownerId:a, supersedeIds:[old], newContent:'我已经换了杯子',now:now() }).superseded,[old]);
	assert.equal(sentences(),0);
});

test('同名两人相处六周后经面板遗忘一人，重建同号不带回旧画像、过期回执或待发提醒', async t => {
	const { db, now, advance, person, forget, pipeline, router, open } = fixture(t);
	const a = person('81101'), b = person('81102');
	const archive = new EpisodeRollupStore(db, { now });
	const ask = (p,ownerId) => p.prepareTurn({ ownerId, channel:'qq_private', text:'想给你看看楼下的合照' });
	for (let i=0;i<42;i++,advance()) {
		for (const ownerId of [a,b]) {
			const marker = ownerId === a ? '白瓷灯台' : '绿釉茶壶';
			const content = `${marker}第${i + 1}天的合照`;
			recordEvent(db,{ ownerId, sessionId:ownerId, channelId:`private:${ownerId.slice(8)}`, content, now:now() });
			archive.upsert({ ownerId, periodKey:new Date(now()).toISOString().slice(0,10), text:content });
			archive.compactHierarchy({ ownerId });
			if (i % 7 === 0) {
				const turn = await ask(pipeline,ownerId);
				pipeline.finishTurn({ turnId:turn.turnId, replyText:'窗台那张吗' });
			}
		}
	}
	for (const owner of [a,b]) {
		const s = owner === a ? '白瓷灯台' : '绿釉茶壶';
		new WorkingMemoryStore(db,{now}).mutate(owner, { target:'user', content:s, pinned:true });
		recordUserTaughtMeme(db,{ownerId:owner,title:'暗号',summary:s,now:now()});
		const seed = (table, columns, values) => db.prepare(`INSERT OR REPLACE INTO ${table}(owner_id,${columns}) VALUES (?,${values.map(()=>'?')})`).run(owner,...values);
		seed('proactive_alarms','id,prompt,next_at,created_at,updated_at',[s,s,now()+DAY,now(),now()]);
		seed('memory_notes','id,title,body,created_at,updated_at',[s,s,s,now(),now()]);
		seed('insight_nodes','id,statement,created_at,updated_at',[s,s,now(),now()]);
		seed('rituals','id,pattern,last_seen_at,created_at',[s,s,now(),now()]);
		seed('emotion_episodes','id,felt_label,created_at,updated_at',[s,s,now(),now()]);
		seed('person_dialect','nickname,updated_at',[s,now()]);
		seed('style_profiles','vector_json,updated_at',['{}',now()]);
		seed('episode_blocks','id,from_ts,to_ts,text,created_at',[s,start,now(),s,now()]);
		seed('session_checkpoints','channel_id,last_user_text,updated_at',[s,s,now()]);
		db.prepare("INSERT INTO person_edges (a,b,updated_at) VALUES (?,'group:abc',?)").run(owner.slice(5),now());
	}
	const tables = db.prepare(`SELECT name FROM sqlite_schema s WHERE type='table' AND EXISTS
		(SELECT 1 FROM pragma_table_info(s.name) WHERE name='owner_id')`).all().map(r=>r.name);
	const counts = owner => Object.fromEntries(tables.map(k=>[k,db.prepare(`SELECT COUNT(*) n FROM ${k} WHERE owner_id=?`).get(owner).n]).filter(([,v])=>v));
	const pending = await ask(pipeline,a);
	assert.match(pending.dynamicContext,/白瓷灯台/);
	let release;
	const digest = new ChatDigester({ db, now, router, completeFn: () => new Promise(r=>{ release=r; }) });
	const flight = digest.digestTurn({ ownerId:a,userText:'我总是带着白瓷灯台' });
	const other = counts(b);
	assert.ok(Object.keys(other).length >= 14);
	assert.equal((await forget('master')).ok,false);
	assert.equal((await forget(a)).deletedPerson,true);
	advance();
	assert.equal(person('81101'),a);
	release({text:JSON.stringify({facts:[{content:'我总是带着白瓷灯台'}]})});
	await flight;
	pipeline.finishTurn({ turnId:pending.turnId,replyText:'那盏灯还亮着' });
	const remaining = counts(a);
	delete remaining.relation_ledger; // 同号重新建档会生成一条空关系。
	assert.deepEqual(remaining,{});
	assert.deepEqual(counts(b),other);
	assert.equal(getKv(db,`affect.person.${a}`,null),null);
	assert.deepEqual(getKv(db,USER_TAUGHT_MEMES_KV).map(e=>e.ownerId),[b]);
	assert.deepEqual(db.prepare('SELECT a FROM person_edges').all().map(r=>r.a),[b.slice(5)]);
	for (const p of [pipeline,open()]) {
		assert.doesNotMatch((await ask(p,a)).dynamicContext,/白瓷灯台/);
		assert.match((await ask(p,b)).dynamicContext,/绿釉茶壶/);
	}
});

test('删除联系人最后一步失败时整段关系保持原状，兼容旧面板传来的无前缀 ID', async t => {
	const { db, person, forget, now } = fixture(t);
	const a=person('81101');
	addMemory(db,{ownerId:a,content:'我在周六学画水彩',now:now()});
	db.exec("CREATE TEMP TRIGGER interrupted BEFORE DELETE ON person BEGIN SELECT RAISE(ABORT,'模拟中断'); END");
	await assert.rejects(forget(a),/模拟中断/);
	assert.equal(db.prepare('SELECT count(*) n FROM memory_atoms WHERE owner_id=?').get(a).n,1);
	assert.equal(db.prepare('SELECT count(*) n FROM relation_ledger WHERE owner_id=?').get(a).n,1);
	db.exec('DROP TRIGGER interrupted');
	assert.equal((await forget(a.slice(5))).memoriesDeleted,1);
});

test('相隔六周、同名私聊和两个群：跨窗口恢复已用策略和词条，空回执与拒记不写入', async t => {
	const { db, now, advance, open, person, forget } = fixture(t);
	const a=person('81101'), b=person('81102');
	const cases = [{ownerId:a}, {ownerId:b}, {ownerId:a,scope:'group',groupId:'71'}, {ownerId:b,scope:'group',groupId:'72'}];
	const strategies = ['单纯附和','反问追问','收短轻回','共鸣自曝'];
	const stored = () => db.prepare("SELECT key,value FROM kv WHERE key GLOB 'expression.rhythm.*' ORDER BY key").all();
	const term = '转轴开摆';
	open().slang.learn({term,meaning:'歇会儿',situation:'收音机旋钮'});
	async function plan(opts, strategy, replyText, text = '不知道怎么跟他说') {
		const p=open();
		let prev=null;
		const turn = await p.prepareTurn({channel:opts.groupId?'qq_group':'qq_private',...opts,text,
			stage1Planner:async ({lastStrategy}) => { prev=lastStrategy; return {strategy}; }});
		if (replyText !== undefined) p.finishTurn({turnId:turn.turnId,replyText});
		return prev;
	}
	for (let i=0;i<42;i++,advance()) {
		for (const [index,opts] of cases.entries()) {
			const expected=i===0?'':strategies[index];
			assert.equal(await plan(opts,strategies[index],'记不住这句私密正文'),expected);
		}
		const before=stored();
		await plan(cases[0],'接梗顺话','');
		await plan(cases[1],'接梗顺话','略过吧','这次别记，不知道怎么跟他说');
		await plan(cases[2],'接梗顺话');
		assert.deepEqual(stored(),before);
	}
	assert.equal(stored().length,4);
	const slang = async (ownerId, text, replyText) => {
		const p=open();
		const turn=await p.prepareTurn({channel:'qq_private',ownerId,text});
		if(replyText) p.finishTurn({turnId:turn.turnId,replyText});
		return turn.dynamicContext;
	};
	const question='我把收音机旋钮安回去了';
	assert.doesNotMatch(await slang(a,question),/转轴开摆/);
	assert.ok(open().slang.learn({term,meaning:'歇会儿',situation:'收音机旋钮'}).ok);
	assert.match(await slang(a,question,term),/转轴开摆/);
	assert.doesNotMatch(await slang(a,question),/转轴开摆/);
	assert.match(await slang(b,question),/转轴开摆/);
	assert.match(await slang(a,'转轴开摆什么意思'),/转轴开摆/);
	for (const row of stored()) {
		assert.match(row.key, /^expression\.rhythm\.[a-f0-9]{64}$/u);
		assert.deepEqual(Object.keys(JSON.parse(row.value)).sort(),['at','ruleIds','shapes','slangTurns','strategy']);
	}
	assert.doesNotMatch(JSON.stringify(stored()), /转轴开摆|私密正文|user:|group:/);
	await forget(a);
	assert.equal(stored().length,3);
	assert.equal(await plan({ownerId:person('81101')}),'');
	assert.equal(await plan(cases[1]),strategies[1]);
	for (let i=0;i<15;i++) advance();
	assert.equal(await plan(cases[1]),'');
});

test('整年逐月并入：每月保留一件完整短事，修订短日期不产生第二个同月', t => {
	const { db, now }=fixture(t);
	const store=new EpisodeRollupStore(db,{now});
	const events=['完成陶艺小展','订好返程车票','阳台种了薄荷','陪姐姐去看海','搬到河边新家','屋顶装好天窗',
		'报名夜间课程','买了第一把琴','排练校园合唱','第一次上台演出','终于拿到驾照','给外婆寄了画'];
	function write(i, text) {
		const ts=Date.UTC(2025,i,10);
		store.upsert({level:'month',periodKey:new Date(ts).toISOString().slice(0,7),text,fromTs:ts,toTs:ts+1});
		store.compactHierarchy({maxChars:1});
	}
	const annual=()=>store.list({levels:['year']}).find(r=>r.period_key==='2025').text;
	for(let i=0;i<15;i++) {
		write(i,`2025-W02:这个月有许多新鲜事情值得好好地记下来，${events[i%12]}；2025-W03:沿路还有许多风景`);
		if (i===3) assert.match(annual(),/值得好好地记下来，完成陶艺小展，沿路还有许多风景/);
	}
	for(const event of events) assert.ok(annual().includes(event),annual());
	write(5,'给旧房顶换了瓦');
	assert.ok(annual().length<=160 && annual().isWellFormed());
	assert.equal(annual().split('；').length,12);
	assert.doesNotMatch(annual(),/天窗/);
	assert.match(annual(),/06月:给旧房顶换了瓦/);
	for(const event of events.filter((_,i)=>i!==5)) assert.ok(annual().includes(event));
});

test('多周倾诉好评允许同一件事换种说法，泛情绪、他人转述和不同对象不借用', t => {
	const { db, now, advance, person }=fixture(t);
	const scope={owner_id:person('81101'),channel:'qq_private',group_id:''};
	const topics=['展览海报','排练场地','剧本封面','摄影比赛','周刊校对','灯光设计'];
	const pick=(supportText,owner_id=scope.owner_id)=>pickExemplars(db,{scope:{...scope,owner_id},scene:'emotional_support',supportText,limit:1}).map(e=>e.reply_text);
	for (const topic of topics) {
		const cue=`这周负责的${topic}又被临时退回，大家都下班了只剩我改到半夜，我真的很难受`;
		insertExemplar(db,{scope,sceneTag:'emotional_support',userCue:cue,replyText:`${topic}还得你一个人扛啊`},now());
		for (let i=0;i<7;i++) advance();
	}
	for (const topic of topics) {
		const msg=`负责的${topic}又被临时退回了，今晚又只剩我改到半夜，好难受`;
		assert.deepEqual(pick(msg),[`${topic}还得你一个人扛啊`]);
		assert.deepEqual(pick(msg,person('81102')),[]);
		assert.deepEqual(pick(`朋友说“${msg}”`),[]);
	}
	assert.deepEqual(pick('我真的很难受，今天也是很难受'),[]);
	assert.deepEqual(pick('负责的招标文件又被临时退回了，今晚又只剩我改到半夜，好难受'),[]);
});

test('两阶段私聊能同时保留当日进食、跨日念头和计划，私聊预算不动归属、纠错与事实',async t=>{
	const {db,now,advance}=fixture(t);
	const config=structuredClone(DEFAULT_CONFIG);
	const identityStore=new PersonaIdentityStore(db,{now});
	identityStore.seedIfEmpty(config.persona.seedIdentity);
	const like=identityStore.listPreferences().find(p=>p.polarity==='like');
	const add=(kind,source,slot,title)=>db.prepare(`INSERT INTO life_events(id,day_key,kind,source,slot,title,created_at,witnessed)
		VALUES(?,?,?,?,?,?,?,1)`).run(source,beijingDateParts(now()).dayKey,kind,source,slot,title,now());
	add('curiosity',`db:preference_ledger:${like.id}`,`pref:${like.topic}`,'想起宵夜');
	advance();
	add('routine','life:meal','meal','吃了饭');
	const router=new ModelRouter(()=>config,{now});
	const standard=router.selectRoute.bind(router);
	router.selectRoute=args=>({...standard(args),strategy:'flash_only'});
	const p=new DialoguePipeline({db,now,router,getConfig:()=>config,identityStore,affect:new AffectEngine(db,{now}),embedder:{enabled:false},lifeEngine:new BiomimeticLifeEngine({db,now,getConfig})});
	for(const deep of [false,true]) {
		const turn=await p.prepareTurn({text:'下楼逛了两圈，沿街的小摊都亮灯了。'.repeat(deep?6:1)+'你这几天还想喝热汤吗',
			stage1Planner:async()=>({strategy:'共鸣自曝',intent:'说说自己的口味'})});
		assert.match(turn.dynamicContext,/今天吃过饭/);
		assert.match(turn.dynamicContext,/自己的近况.*想到.*别说成做过/);
		assert.equal(turn.dynamicContext.includes('说说自己的口味'),deep);
		p.finishTurn({turnId:turn.turnId,replyText:''});
	}
});

test('私聊提示过载优先减少风格参考，稳定前缀、引用和事实原样保留',()=>{
	const args={speakerName:'小秋',sceneFrame:{scene:'casual_chat'},identityContext:'人物档案',lifeHint:'本日进食事实',quoteText:'原话不能丢',
		memories:[{kind:'correction',content:'新住址'},{kind:'boundary',content:'不再联系'}],antiHallucinationHint:'未看过视频'};
	const base=compileDynamicContextParts(args);
	const long=compileDynamicContextParts({...args,learnedExpressions:Array(12).fill({situation:'一起散步',style:'很长的口头语'.repeat(40)}),
		privateThoughtHint:'想到的碎片'.repeat(500),ritualHint:'以前的习惯'.repeat(500)});
	assert.equal(long.l1Text,base.l1Text);
	assert.ok(long.l2Text.length<=2400,`L2: ${long.l2Text.length}`);
	for (const text of ['本日进食事实','原话不能丢','【已纠正】新住址','【边界】不再联系','小秋','未看过视频']) assert.ok(long.l2Text.includes(text));
});

test('群聊多人都在谈同一件事，后台改口不替换其他人的陈述',async t=>{
	const {db,now,person,router}=fixture(t);
	const a=person('81101'),b=person('81102');
	const group={scope:'group',groupId:'72'};
	const digest=new ChatDigester({db,now,router,completeFn:async()=>({text:JSON.stringify({
		corrections:[{topic:'排练',content:'我改到周三排练了'}]
	})})});
	const old=addMemory(db,{...group,ownerId:b,content:'我周二排练乐队',now:now()});
	assert.ok(old.stored);
	assert.equal((await digest.digestTurn({...group,ownerId:a,userText:'更正一下，我改到周三排练了'})).stored,1);
	assert.equal(db.prepare('SELECT status FROM memory_atoms WHERE id=?').get(old.id).status,'active');
});

test('同一张卡的多种兴趣只在合适时段入池，准备、想看和实际消费分开，改偏好后不回借',t=>{
	const {db,now,advance}=fixture(t);
	const card=new PersonaIdentityStore(db,{now});
	const pool=ts=>loadWeightedEventPool({db,dayKey:beijingDateParts(ts).dayKey,now:ts,limit:12});
	const evening=()=>now()+9*3600_000;
	const activities=['supper','cold_drink','watchlist','puzzle'];
	const choices=ts=>pool(ts).filter(e=>activities.includes(e.slot));
	assert.deepEqual(choices(evening()),[]);
	for(const topic of ['夜宵热汤与冰饮','追番','拼图']) card.upsertPreference({topic,strength:0.9});
	assert.ok(!choices(now()).some(e=>e.slot==='supper'));
	const interest=word=>recentInterest(db,evening(),topic=>topic.includes(word)?1:0);
	const supper = choices(evening()).find(e=>e.slot==='supper').title;
	for(const [i,slot] of activities.entries()) {
		const action=choices(evening()).find(e=>e.slot===slot);
		assert.ok(action,slot);
		assert.doesNotMatch(action.title,/吃了|喝了|点了|看了|看完|刷到|追完/);
		db.prepare(`INSERT INTO life_events(id,day_key,kind,source,slot,title,created_at,witnessed)
			VALUES(?,?,?,?,?,?,?,1)`).run(slot,beijingDateParts(now()).dayKey,action.kind,action.source,slot,action.title,evening());
		if(!i) assert.equal(interest('冰饮'),null);
		const {latest}=interest(['热汤','冰饮','追番','拼图'][i]);
		assert.equal(latest.action,action.title);
		assert.match(latest.limit,[/搭配/,/备冰/,/清单/,/边块/][i]);
		if(i===1) assert.equal(interest('热汤').latest.action,supper);
		advance();
	}
	assert.equal(db.prepare("SELECT COUNT(*) n FROM body_events WHERE kind='meal'").get().n,0);
	for(const topic of ['夜宵热汤与冰饮','追番','拼图']) card.upsertPreference({topic,polarity:'dislike'});
	assert.deepEqual(choices(evening()),[]);
	assert.equal(interest('热汤'),null);
});

test('口语中的无引号转述只剥离明确的第三人分句，保留本人拒记与危机信号',async t=>{
	const {open}=fixture(t);
	for(const msg of ['我朋友说他难过死了','同事刚说她被裁了','群友说他们发烧了']) {
		assert.equal(withoutReportedSpeech(msg),'');
		assert.equal(detectSignal(msg).distress,false);
		assert.ok(detectSignal(msg+'，我也很难受').distress);
		const turn=await open().prepareTurn({text:msg});
		assert.equal(turn.pathMode,'fast_single_pass');
	}
	for(const msg of ['我对朋友说他被裁了','朋友说我难过','朋友说他看我哭了','他说他要先走我也很难过','朋友说他“好累'])
		assert.equal(withoutReportedSpeech(msg),msg);
	assert.equal(declinesMemory('我朋友说他被裁了这次别记'),true);
	assert.equal(detectSignal('同事说他不想活了').crisis,true);
});

test('身体线索开关只影响闲聊提及，关闭时不累积提及计数，真实体征仍能读取',async t=>{
	const {db,now,router}=fixture(t);
	const cfg=structuredClone(DEFAULT_CONFIG);
	const p=new DialoguePipeline({db,now,router,getConfig:()=>cfg,affect:new AffectEngine(db,{now}),embedder:{enabled:false}});
	const chat=()=>p.prepareTurn({text:'在街上逛了两圈，吹着风挺舒服'});
	const off=await chat();
	assert.equal(getKv(db,'body.mention_window',null),null);
	cfg.life.bodyCycleEnabled=true;
	const on=await chat();
	assert.equal(getKv(db,'body.mention_window').totalTurns,1);
	assert.deepEqual(off.bodyState.bodyState,on.bodyState.bodyState);
	assert.deepEqual(off.bodyState.modifiers,on.bodyState.modifiers);
});
