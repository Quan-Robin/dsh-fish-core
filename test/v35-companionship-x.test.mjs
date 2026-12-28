import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, getKv } from '../lib/memory/db.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { recordEvent, addMemory } from '../lib/memory/store.js';
import { setMemoryPolicy } from '../lib/memory/policy-gate.js';
import { declinesMemory } from '../lib/memory/write-gate.js';
import { resolveWorkHandoff } from '../lib/memory/chunker.js';
import { verifiedMethodHint } from '../lib/memory/work-methods.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine, episodeToneHint } from '../lib/affect/engine.js';
import { ProactiveScheduler } from '../lib/proactive/scheduler.js';
import { applyUserInfluenceFork, advancePursuitStep, buildRoomSnapshot } from '../lib/life/pursuits.js';
import * as cards from '../lib/life/card-edition.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';
import { PersonaIdentityStore } from '../lib/persona/identity.js';
import { beijingDateParts } from '../lib/life/circadian.js';

const D = 86_400_000, H = D/24, T = Date.parse('2026-01-01T12:00:00+08:00');
const ownerId = 'user:master', channelId = 'dsh:main';
function harness(t) {
	const db = openDatabase({filePath:':memory:'});
	t.after(()=>db.close());
	ensureMasterPerson(db,T,{relationStartMode:'familiar'});
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.runtime.profile = 'living';
	const x = { db, t:T, cfg };
	const now = () => x.t, getConfig = ()=>cfg;
	const affect = new AffectEngine(db,{now});
	const lifeEngine = new BiomimeticLifeEngine({db,now,getConfig,affectEngine:affect});
	const identityStore = new PersonaIdentityStore(db,{now});
	const p = new DialoguePipeline({db,now,getConfig,affect,identityStore,lifeEngine,router:new ModelRouter(getConfig,{now}),embedder:{enabled:false}});
	const ask = (text,extra={})=>p.prepareTurn({text, channelId, ...extra});
	const event = (content,role='user')=>recordEvent(db,{channelId,content,role,now:++x.t});
	const fork = (userText, topicHint='柳堤', options={})=>applyUserInfluenceFork(db,{userText,topicHint,now:++x.t,...options});
	const finish = r=>{
		assert.ok(r.queued);
		for(let i=0;i<5;i++) advancePursuitStep(db,{arcId:r.arc.id,now:x.t+=D});
		return cards.readCardEdition(db,r.arc,x.t);
	};
	const method = (text,more={})=>verifiedMethodHint(db,{channelId,ownerId,text,now:x.t,...more});
	const proof = async()=>{
		const text='《柳堤》怎么标页？',replyText='可以试试折角。', a=await ask(text);
		p.finishTurn({turnId:a.turnId,replyText});
		event(text);
		const id=event(replyText,'assistant');
		event('《柳堤》折角确实有用');
		return id;
	};
	return Object.assign(x,{p,affect,identityStore,ask,event,fork,finish,proof,method,now});
}
test('同名的两版：试做前后、比较、撤回和分工都按版本查，不借最近一稿',async t=>{
	const x=harness(t), {fork,finish,ask,event}=x;
	const page=async question=>(await ask('《柳堤》'+question)).dynamicContext;
	const first=/晨·桥下拾叶、夜·桥上听雨/,second=/晨·桥下拾叶、午·纸船靠岸/;
	finish(fork('散卡按主题排'));
	event('我先走了，《柳堤》封底留给我');
	const next=fork('新一版，散卡按时间排');
	assert.match(await page('第一版怎么排的？'),first);
	assert.doesNotMatch(await page('新一版怎么排的？'),/房间纸样/);
	assert.doesNotMatch(await page('第二版封底谁来？'),/点名的交接/);
	finish(next);
	event('我先去忙了，《柳堤》封底留给你');
	for(const q of ['第一版','上一版','第1版']){
		assert.match(await page(q+'怎么排的？'),first);
		assert.match(await page(q+'封底谁来？'),/封底由对方负责/);
	}
	assert.match(await page('第二版怎么排的？'),second);
	assert.match(await page('封底谁来？'),/封底由小鱼负责/);
	const both=await page('第一版和第二版分别怎么排的？');
	assert.match(both,first);assert.match(both,second);
	for(const q of ['第三版怎么排的？','第42版封底谁来？','第一版和第三版怎么排的？','怎么排的事先别聊']){
		assert.doesNotMatch(await page(q),/仅对方点名的|点名的交接/);
	}
	event('《柳堤》封底我做好了，不再分工了。');
	assert.doesNotMatch(await page('封底谁来？'),/点名的交接/);
	assert.match(await page('第一版封底谁来？'),/封底由对方负责/);
});
test('不同次的建议有独立证据。重复夸奖不叠加，单独收回旧证据不吞另一份',async t=>{
	for(const same of [true,false]){
		const x=harness(t), {fork,finish,event,method,proof,db}=x;
		finish(fork('散卡按主题排'));
		const id=await proof();
		for(let i=0;i<12;i++)event('《柳堤》折角确实有用');
		const n=()=>getKv(db,'companion:"user:master":methods').filter(r=>r.accepted).length;
		assert.equal(n(),1);
		if(!same){
			finish(fork('新一版，按时间排'));
			event('《柳堤》折角确实有用');
			assert.equal(method('《柳堤》怎么标页？'),'');
		}
		await proof(); assert.equal(n(),2);
		for(const q of ['怎么定价？','封底谁来报价，价格怎么定？','怎么排的？','第三版怎么标页？','别给我出主意，我只是跟你说怎么标页这件事']){
			assert.equal(method('《柳堤》'+q),'');
		}
		const old=addMemory(db,{content:'可以试试折角。',sourceEventId:id,now:++x.t});
		assert.ok(setMemoryPolicy(db,{memoryId:old.id,patch:{allowInLearning:false},now:++x.t}).ok);
		assert.match(method('《柳堤》怎么标页？'),/折角/);
		assert.equal(Boolean(method('《柳堤》第一版怎么标页？')),same);
		assert.equal(method('《柳堤》怎么标页？',{channelId:'dsh:other'}),'');
		event('《柳堤》折角别再用');
		assert.equal(method('《柳堤》怎么标页？'),'');
	}
});
test('拒记不算验证，停用能撤证据，生成途中开新稿也不转移旧建议',async t=>{
	for(const cue of ['这句不记','这条不保留','这段话不保存']) assert.equal(declinesMemory(cue+'，折角确实有用'),true,cue);
	for(const cue of ['这句不记得了','我不记得','这句不记名']) assert.equal(declinesMemory(cue),false,cue);
	const x=harness(t), {fork,finish,event,ask,method,proof}=x;
	finish(fork('按主题排'));
	await proof();
	const text='《柳堤》怎么标页？',replyText='试试折角，可以的。';
	assert.match(method(text),/折角/);
	event('《柳堤》别推荐折角了，之前确实有用。');
	assert.equal(method(text),'');
	const a=await ask(text);
	finish(fork('新一版，按时间排'));
	x.p.finishTurn({turnId:a.turnId,replyText});
	event(text);event(replyText,'assistant');event('《柳堤》折角确实有用');
	assert.equal(method(text),'');
	assert.equal(fork('散卡，桥和桥放一块儿，别按主题排','茶样匣').queued,false);
});
test('交接只有真的答对才续期；读、答反、报价、不确定、答了另一版都不续',async t=>{
	for(const who of ['我','你']){
		const x=harness(t);
		const question='《柳堤》封底谁来？';
		const right=who==='我'?'你来。':'我来。',wrong=who==='我'?'我来。':'你来。';
		for(const [query,reply,ok] of [[question,wrong],[question,'嗯。'],[question,right[0]],[question,'我不记得了。'],[question,'我来吗？'],
			[question,'封面'+right],[question,'《别处》封底'+right],['《柳堤》封底谁来报价？',right],
			['《柳堤》第二版封底谁来？',right],[question,right,true],[question,'封底'+right,true]]){
			x.event('我去忙了，《柳堤》封底留给'+who);
			x.t+=29*D;
			const turn=await x.ask(query);
			x.p.finishTurn({turnId:turn.turnId,replyText:reply});
			x.t+=2*D;
			assert.equal(Boolean(resolveWorkHandoff(x.db,{query:question,now:x.t,touch:false})),!!ok,query+reply);
		}
	}
});
test('按点名材料在桌角同页试排：只交换两张，收回可还原，鸟卡的材料名不是排法',t=>{
	const x=harness(t), {fork,finish}=x;
	const work=fork('散卡，把晨·桥下拾叶和暮·灯刚亮放在同一页','茶样匣');
	assert.equal(work.arc.category,'reading');
	const page=finish(work);
	assert.match(page.detail,/晨·桥下拾叶、暮·灯刚亮 \/ 午·纸船靠岸、夜·桥上听雨 \/ 夜深·船回湾、破晓·灯熄了/);
	assert.ok(buildRoomSnapshot(x.db,{now:x.t}).deskObjects.some(r=>r.detail===page.detail));
	assert.ok(fork('收回这版建议','茶样匣',{stepId:work.stepId}).ok);
	const restored=cards.readCardEdition(x.db,work.arc,x.t);
	assert.ok(restored.detail.endsWith(page.original));
	assert.equal(restored.status,'original');
	const bird=finish(fork('剪影，按声音分','电影散场'));
	assert.match(bird.detail,/尖尾·短、圆尾·短/);
	assert.equal(fork('散卡，不要把晨·桥下拾叶和暮·灯刚亮放在同一页','拼图巷').queued,false);
});
test('试排的每一个两张组合：尊重锁与前序，非法或丢件不硬凑',()=>{
	const stock=Array.from({length:6},(_,time)=>({time,caption:'片'+time}));
	for(let i=0;i<6;i++)for(let j=i+1;j<6;j++){
		const pick=[stock[i].caption,stock[j].caption];
		const r=cards.pairCards(stock,pick);
		assert.ok(r.some(row=>row.includes(i)&&row.includes(j)));
		assert.deepEqual(r.flat().toSorted(),[0,1,2,3,4,5]);
		const apart=Math.floor(i/2)!==Math.floor(j/2);
		assert.equal(r.flat().filter((a,k)=>a!==k).length,apart?2:0);
		if(apart){
			assert.equal(cards.pairCards(stock.map(c=>({...c,locked:true})),pick),null);
			assert.equal(cards.pairCards(stock.map((c,k)=>({...c,after:k?[k-1]:[]})),pick),null);
		}
	}
	assert.equal(cards.pairCards(stock,['片0','未给的卡']),null);
});
test('被提起不是刚发生，拒记只接住当前；重新表达的难过仍可生效',async t=>{
	const x=harness(t), {affect,ask,p,db}=x;
	const sch=new ProactiveScheduler({db,getConfig:()=>({...x.cfg,timeline:{enabled:true,desktopEnabled:true}}),now:x.now});
	const a=sch.scheduleAlarm({channelId,intent:'收衣服',angles:['轻一点'],windowStart:T,windowEnd:T+5*D,jitterMs:0});
	const row=db.prepare('SELECT * FROM proactive_alarms WHERE id=?').get(a.id);
	const reason=()=>sch.timeline.decide(row,x.t).reason;
	const temp=await ask('这句话别记，我今天有点难过');
	assert.ok(temp.affect.state.distress);assert.equal(affect.listOpenEpisodes().length,0);
	await ask('我今天有点难过');
	assert.equal(reason(),'distress');
	x.t+=71*H;
	const next=await ask('窗边有只小瓢虫');
	p.finishTurn({turnId:next.turnId,replyText:'小红点儿。'});
	const [ep]=affect.listOpenEpisodes();
	assert.equal(ep.broached_count,1);
	assert.notEqual(reason(),'distress');
	x.t+=2*H;assert.equal(episodeToneHint(ep,x.t),'');
	assert.equal(affect.expireOldEpisodes(),1);
	await ask('刚又有件事，我很难受。');
	assert.equal(reason(),'distress');
});
test('热汤不占冰饮的话头，新证据可以再聊；别支招和只想被听到时不说自己',async t=>{
	const x=harness(t);
	x.identityStore.seedIfEmpty(x.cfg.persona.seedIdentity);
	x.t+=9*D;
	const ice=(key,at)=>x.db.prepare("INSERT INTO life_events (id,day_key,kind,title,source,slot,witnessed,created_at) VALUES (?,?,'routine','备冰','life_pool:routine:routine_cold_drink','cold_drink',1,?)").run(key,beijingDateParts(at).dayKey,at);
	ice('a',x.t-D);
	x.event('你喜欢热汤吗？');x.event('喜欢呀。','assistant');
	const which=async (text='你还惦记冰饮吗？')=>(await x.ask(text)).dynamicContext.split('\n').find(s=>s.includes('[自己的近况]'))||'';
	assert.match(await which(),/冰格.*不代表喝过/);
	x.event('你喜欢冰饮吗？');x.event('有点呀。','assistant');
	assert.equal(await which(),'');
	ice('b',++x.t);
	assert.match(await which(),/冰格/);
	assert.equal(await which('不是问你还惦记冰饮吗，我是说我自己。'),'');
	assert.equal(await which('你还惦记冰饮吗？我现在只想你听我说'),'');
});

test('交接回执认明确分工与独立进度，不让改口、猜测、引语或已完工续期', t=>{
	const x=harness(t);
	for(const [who,reply,ok] of [
		['我','《柳堤》的封底是你负责的。进度我这里看不到。',true],
		['你','封底是我接的。做完了没有，我这边真没个准信。',true],
		['你','封底归我，这个分工没变。不过做到哪一步，我真记不清了。',true],
		['我','封底你来。做没做完我不知道。',true],
		['我','归你。进度我不确定。',true],
		['你','我接的，我来。',true],['你','《柳堤》的封底是我接的，我来画。',true],
		['你','我来。我这边没动手，进度我不知道。'],['你','我来吧。'],
		['你','我接的，你来。'],['你','我接的，封面我来。'],['你','我接的，封底我画完了。'],
		['你','我做的。'],['你','我来。我来？'],['你','我接的，还是你来吧。'],
		['我','封底我来。你负责进度。'],['你','封底是我接的？我也不确定。'],
		['你','封底归我，但我不确定是不是这样。'],['你','封底我来。刚说反了，是你做。'],
		['你','我来，应该吧。'],['你','封底我来。进度不清楚，还是换你吧。'],
		['你','封底我来。进度我不清楚，不对，是你负责。'],
		['你','封底我来，已经画完啦。'],['你','封底我来。进度？早就交了。'],
		['你','封底我来。那是昨天的分工。'],['你','《别处》封底我来。进度我不知道。'],
		['你','封底我来。封面你负责。'],['你','他说「封底我来」。'],
		['你','封底是我接的。没动过笔。'],['你','我来封底吗？'],['你','我封底来。']
	]){
		x.event('我先走了，《柳堤》封底留给'+who);
		const query='《柳堤》封底谁来？做完了没有？';
		x.t+=29*D;
		assert.ok(resolveWorkHandoff(x.db,{query,reply,now:x.t}));
		x.t+=2*D;
		assert.equal(Boolean(resolveWorkHandoff(x.db,{query,touch:false,now:x.t})),!!ok,reply);
	}
});

test('点名交接给出双方互斥的角色，分工不是完成或开工证明；不向闲聊发这条提示',async t=>{
	for(const who of ['你','我']){
		const x=harness(t);
		x.event('我去忙了，《柳堤》封底留给'+who);
		const {dynamicContext:hint}=await x.ask('《柳堤》封底谁来？做完了没有？');
		assert.match(hint,who==='你'?/封底由小鱼负责（小鱼接的，不是用户）/:/封底由对方负责（用户自己负责，不是小鱼）/);
		assert.match(hint,/除非另有明确进展/);
		assert.match(hint,/未知不能说没动手/);
		assert.doesNotMatch((await x.ask('今天路上风好大')).dynamicContext,/点名的交接|未知不能说没动手/);
	}
});

test('旧式回执没存预览：失效的注入也要遮住混合回答，不能只看 preview 或 tier',t=>{
	const x=harness(t);
	const a=addMemory(x.db,{ownerId,content:'一枚黄铜顶针',kind:'fact',now:x.t});
	assert.ok(a.id);
	const receipt=x.p.receipts;
	const turnId='legacy-minimal';
	receipt.upsert({turnId,ownerId,injected:[{tier:'atoms',id:a.id}],replyExcerpt:'那枚黄铜顶针还在。'});
	assert.match(receipt.get(turnId).replyExcerpt,/顶针/);
	setMemoryPolicy(x.db,{memoryId:a.id,patch:{canUnderstand:false},now:++x.t});
	for(const v of [receipt.get(turnId),receipt.listRecent({ownerId})[0]]){
		assert.equal(v.injected[0].redacted,true);
		assert.equal(v.replyExcerpt,'');
	}
});
