import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopAdmission, retireDesktopSnapshots } from '../lib/host/desktop-admission.js';
import { apply } from '../lib/index.js';
import assert from 'node:assert/strict';
import { openDatabase, ensureMasterPerson, getKv } from '../lib/memory/db.js';
import { recordEvent } from '../lib/memory/store.js';
import { DEFAULT_CONFIG } from '../lib/host/config.js';
import { DialoguePipeline } from '../lib/dialogue/pipeline.js';
import { ModelRouter } from '../lib/models/router.js';
import { AffectEngine } from '../lib/affect/engine.js';
import { BiomimeticLifeEngine } from '../lib/life/engine.js';

const at = Date.parse('2026-02-10T11:00:00+08:00');
const channelId = 'dsh:desk', sessionId = 'desk';
function setup(t) {
	const db = openDatabase({ filePath: ':memory:' });
	t.after(() => db.close());
	ensureMasterPerson(db, at, { relationStartMode: 'familiar' });
	const cfg = structuredClone(DEFAULT_CONFIG);
	cfg.models.privateModel = 'paper-main';
	cfg.models.flashModel = 'paper-short';
	cfg.models.strategy = 's5_hybrid';
	const getConfig = () => cfg, now = () => at + 1000;
	const affect = new AffectEngine(db, { now });
	const lifeEngine = new BiomimeticLifeEngine({ db, now, getConfig, affectEngine: affect });
	const pipe = new DialoguePipeline({ db, getConfig, now, lifeEngine, affect, router:new ModelRouter(getConfig,{now}), embedder:{enabled:false} });
	const stage = async (text, turnId = 'trial') => {
		const effects = [];
		const turn = await pipe.prepareTurn({ text, channelId, sessionId, turnId, admission:{ onAccept: fn => effects.push(fn) } });
		return { turn, accept: () => effects.splice(0).forEach(fn => fn()) };
	};
	return { db, stage, pipe, affect, lifeEngine };
}

test('准入阶段能及时编译分工和称呼，但取消不改档、不续时钟、不留情绪或回执', async t => {
	const {db,stage,pipe,affect,lifeEngine} = setup(t);
	recordEvent(db,{channelId,sessionId,content:'我先走了，《渡口》封底留给你',now:at});
	const before = lifeEngine.loadState().lastChatAt;
	assert.match((await stage('《渡口》封底谁来？')).turn.dynamicContext,/封底由小鱼负责/);
	assert.match((await stage('以后叫我小满')).turn.dynamicContext,/小满/);
	assert.ok((await stage('今天有点难过')).turn.affect.state.distress);
	await stage('嗯');
	assert.equal(getKv(db,'tuning.preferred_address'),null);
	assert.equal(affect.listOpenEpisodes().length,0);
	assert.equal(lifeEngine.loadState().lastChatAt,before);
	assert.equal(pipe.windDownStates.size,0);
	assert.equal(pipe.sessionStartTimes.size,0);
	assert.equal(pipe.pendingTraceMeta.size,0);
	assert.equal(pipe.receipts.get('trial'),null);
	assert.equal(pipe.xrays.size,0);
	const one = await stage('以后叫我小满','one');
	one.accept(); one.accept();
	assert.equal(getKv(db,'tuning.preferred_address'),'小满');
	assert.equal(lifeEngine.loadState().lastChatAt,at+1000);
	assert.ok(pipe.receipts.get('one'));
	assert.ok(pipe.xrays.has('one'));
	const two = await stage('今天有点难过','two');
	two.accept();
	assert.equal(affect.listOpenEpisodes().length,1);
	pipe.finishTurn({turnId:'two',cancelled:true});
	assert.equal(affect.listOpenEpisodes()[0].broached_count,0);
});

const message = (id, text) => ({ id, role:'user', source:{kind:'user'}, content:[{type:'text',text}] });

test('相同内容不同 ID 不互认，重复提交、换序、换字和取消不重放副作用', () => {
	let effects = 0;
	const batch = () => {
		const a = desktopAdmission([message('a','同文'),message('b','同文')], p=>p[0].text);
		a.onAccept(()=>{effects++;});
		return a;
	};
	const a = batch(), b = batch(), c = batch(), d = batch();
	assert.equal(a.match('a','同文'),false);
	assert.equal(b.match('b','同文'),false);
	assert.equal(c.match('a','改写'),false);
	d.discard();
	for (const other of [b,c,d]) {
		assert.equal(other.match('a','同文'),false);
		assert.equal(other.match('b','同文'),false);
	}
	assert.equal(effects,0);
	assert.equal(a.match('b','同文'),true);
	assert.equal(a.match('b','同文'),false);
	assert.equal(effects,1);
});

test('只退下仍在投影、结构与正文逐字对应的旧快照；不碰用户、其他组件或不可识别的包装', () => {
	const prefix = '<system-reminder>\nThe following information describes your current session:\n\n';
	const snap = (seq,text,extra = []) => {
		const sections = [{name:'fish-core:dynamic',text},...extra];
		const data = message('snapshot'+seq,prefix+sections.map(x=>x.text).join('\n\n').replaceAll('</system-reminder>','<\\/system-reminder>')+'\n</system-reminder>');
		data.source = {kind:'runtime-context',form:'snapshot',sections};
		return {seq,type:'user/message',data};
	};
	const events = [snap(0,'不可见'),snap(1,'过时'),snap(2,'旧分工',[{name:'desk',text:'另有一页</system-reminder>'}]),
		snap(3,'未知'),{seq:4,type:'user/message',data:message('x','旧分工')},snap(5,'现行')];
	events[3].data.content[0].text += '额外材料';
	const unchanged = JSON.stringify(events), written = [];
	const session = {surface:{nodes:[1,2,3,4,5]},eventAt:seq=>events[seq],append:(type,data,intent)=>written.push({type,data,intent})};
	assert.equal(retireDesktopSnapshots(session,{signal:{aborted:true}},'现行'),0);
	assert.equal(retireDesktopSnapshots(session,{turn:1,step:1},'现行'),2);
	assert.equal(JSON.stringify(events),unchanged);
	assert.deepEqual(written.map(e=>e.intent.sourceEventSeqs),[[2],[1]]);
	assert.equal(written[0].data.content[0].text,prefix+'另有一页<\\/system-reminder>\n</system-reminder>');
	assert.equal(written[1].type,'system/message');
	assert.deepEqual(written[1].data.message.content,[]);
});

test('认领只读预选，连续短答才收尾，拒绝掉的短答不能凑数', async t => {
	const {pipe,stage} = setup(t);
	await stage('嗯','gone');
	assert.equal(pipe.previewDesktopRoute('嗯').model,'paper-main');
	(await stage('嗯','one')).accept();
	assert.equal(pipe.previewDesktopRoute('嗯').model,'paper-short');
	assert.equal(pipe.previewDesktopRoute('我的作业怎么修？').model,'paper-main');
	assert.equal(pipe.previewDesktopRoute('嗯').model,'paper-short');
	(await stage('眼前有只猫','two')).accept();
	assert.equal(pipe.previewDesktopRoute('嗯').model,'paper-main');
});

test('桌面整条接线：过滤后同轮生效；请求前撤回、流中取消、工具续步及追加拒记', async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(),'fish-admit-'));
	const old = {...process.env};
	process.env.FISH_CORE_DATA_DIR=dir;
	process.env.FISH_CORE_NO_AUTOSPAWN='1';
	const cleanup=[], globalHooks=new Map(), localHooks=new Map();
	const on = map => (name,fn) => {
		if (!map.has(name)) map.set(name,[]);
		map.get(name).push(fn);
		return ()=>{};
	};
	const effect = fn => { const off=fn(); if(typeof off==='function') cleanup.push(off); };
	const nothing=()=>()=>{};
	let dynamic;
	const session={id:sessionId,header:{meta:{agentPreset:'standard'}}};
	const agent={id:sessionId,session,ctx:{on:on(localHooks),effect,
		tools:{getAll:()=>[],guard:nothing,restrict:nothing},
		systemPrompt:{section:nothing,context:c=>{if(c.name==='fish-core:dynamic')dynamic=c.text;return ()=>{};}}
	}};
	const ctx={get:()=>null,logger:{debug(){},info(){},warn(){},error(){}},agents:{list:()=>[agent],get:()=>agent},on:on(globalHooks),
		effect,webServer:{register:nothing},tools:{register:nothing}};
	const db=openDatabase({filePath:path.join(dir,'fish-core.db')});
	t.after(async()=>{
		for(const fn of cleanup.reverse()) await fn();
		db.close();
		for(const key of ['FISH_CORE_DATA_DIR','FISH_CORE_NO_AUTOSPAWN']) {
			if(old[key]===undefined) delete process.env[key];
			else process.env[key]=old[key];
		}
		fs.rmSync(dir,{force:true,recursive:true});
	});
	db.prepare("INSERT INTO her_sessions (session_id,channel_id,owner_id,preset_id,created_at,last_active_at) VALUES (?,?,'user:master','standard',1,1)").run(sessionId,channelId);
	await apply(ctx,{qq:{enabled:false},qqData:{writeEnabled:false},embedding:{enabled:false},life:{enabled:false},learning:{enabled:false},proactive:{enabled:false}});
	recordEvent(db,{sessionId,channelId,content:'我去忙了，《渡口》封底留给我'});
	const emit=(type,data={})=>globalHooks.get('session/event').forEach(fn=>fn(session,{type,data}));
	const end=kind=>emit('turn/end',{reason:{kind}});
	const pre=async(messages,kind='enter')=>{
		let res={kind,messages};
		for(const fn of localHooks.get('agent/pre-step')) res=await fn({step:1,messages},async()=>res);
		return res;
	};
	const rows=()=>db.prepare('SELECT role,content FROM event_ledger WHERE channel_id=? ORDER BY rowid').all(channelId);
	const rejected=message('no','以后叫我葡萄');
	for (const kind of ['reject','drop','abort']) {
		emit('turn/start');
		await pre(kind==='drop'?[]:[rejected],kind==='reject'?'reject':'enter');
		if(kind==='abort')assert.match(dynamic(),/葡萄/);
		end('aborted');
		assert.equal(getKv(db,'tuning.preferred_address'),null);
		assert.equal(rows().length,1);
	}
	const ask=message('yes','《渡口》封底谁来？');
	emit('turn/start');
	assert.doesNotMatch(dynamic(),/点名的交接/);
	await pre([ask]);
	const compiled=dynamic();
	assert.match(compiled,/封底由对方负责/);
	emit('user/message',ask);
	await pre([]);
	assert.equal(dynamic(),compiled);
	emit('assistant/message',{message:{role:'assistant',content:[{type:'text',text:'没说完'}]},interrupted:true});
	end('aborted');
	assert.equal(rows().length,2);
	assert.equal(rows().at(-1).content,ask.content[0].text);
	emit('turn/start');
	const extra=message('extra','这句话别记，窗边的秘密');
	for(const [input,reply] of [[message('b','今天晴了'),'晒晒。'],[extra,'保密暗号']]){
		await pre([input]);
		emit('user/message',input);
		emit('assistant/message',{message:{role:'assistant',content:[{type:'text',text:reply}]}});
	}
	end('completed');
	assert.equal(rows().length,6);
	assert.equal(rows()[3].content,'晒晒。');
	assert.doesNotMatch(JSON.stringify(rows()),/保密暗号|窗边的秘密|没说完|葡萄/);
});
