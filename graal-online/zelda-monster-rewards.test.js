'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),crypto=require('node:crypto');
const {ZeldaMonsterRewards}=require('./zelda-monster-rewards');
const {legacyState}=require('./economy');
function fixture(){
 const state=legacyState();state.lvl=20;state.up=0;state.exp=95;state.kills=0;state.gl=0;
 const sources=new Map(),receipts=new Map();
 const db={async query(sql,args){
 const k=args[0];if(sql.startsWith('INSERT INTO graal_reward_sources')){if(!sources.has(k))sources.set(k,JSON.parse(args[1]));return {}}
 if(sql.startsWith('SELECT state FROM graal_reward_sources'))return {rows:[{state:structuredClone(sources.get(k))}]};
 if(sql.startsWith('UPDATE graal_reward_sources')){sources.set(k,JSON.parse(args[1]));return {}}
 throw Error(sql);
 }};
 const economy={async transact(acc,rid,fingerprint,fn,authorized){
 if(!authorized())throw Error('unauthorized');if(receipts.has(rid)){const v=receipts.get(rid);assert.equal(v.fingerprint,fingerprint);return {...v.result,state,duplicate:true}}
 const result=await fn(state,db);receipts.set(rid,{fingerprint,result});return {...result,state};
 }};
 const service=new ZeldaMonsterRewards(path.join(__dirname,'reward-data','zelda-monster-spawns.json'),economy);
 const s=[...service.sources.values()].find(s=>s.type===0);
 const p={acc:'test',ok:true,in:1,hp:100,ia:'Attack_Right',ix:s.homeX-8,iy:s.homeY};
 const request={op:'zelda_mob_hit',sid:s.id,x:s.homeX,y:s.homeY,rid:crypto.randomBytes(16).toString('hex')};
 return {state,sources,service,s,p,request};
}
test('55 spawns, same catalog and level scaling',()=>{
 const {service}=fixture();assert.equal(service.sources.size,55);
 const expected=[[1,80,14],[3,117,25],[6,280,68],[4,160,38],[3,117,25],[2,41,14],[2,46,19]];
 for(const s of service.sources.values())assert.deepEqual([s.lv,s.maxHP,s.xp],expected[s.type]);
});
test('server grants XP once, levels up, rejects repeat kill and respawns',async()=>{
 const {state,sources,service,s,p,request}=fixture();
 const first=await service.hit(p,request,()=>true);
 assert.equal(first.hp,0);assert.equal(first.xp,14);assert.equal(state.exp,9);assert.equal(state.lvl,21);assert.equal(state.kills,1);
 assert.equal((await service.hit(p,request,()=>true)).duplicate,true);assert.equal(state.kills,1);assert.equal(state.exp,9);
 state.nextHit=0;
 await assert.rejects(service.hit(p,{...request,rid:'newrequest0000000001'},()=>true),{code:'cooldown'});
 assert.equal(service.snapshot().find(a=>a[0]===s.id)[1],0);
 const key='zelda-mob:'+s.id;sources.get(key).next=Date.now()-1;
 service.health.get(s.id).next=Date.now()-1;
 assert.equal(service.snapshot().find(a=>a[0]===s.id)[1],s.maxHP);
});
test('reject unknown, outside map, wrong sector, idle and distant hits',()=>{
 const {service,p,request}=fixture();
 assert.throws(()=>service.validate(p,{...request,sid:'fake'}),{code:'invalid_source'});
 assert.throws(()=>service.validate({...p,in:0},request),{code:'invalid_source'});
 assert.throws(()=>service.validate(p,{...request,x:request.x+600}),{code:'source_out_of_range'});
 assert.throws(()=>service.validate({...p,ix:p.ix+100},request),{code:'source_out_of_range'});
 assert.throws(()=>service.validate({...p,ia:'Idle_Right'},request),{code:'invalid_source'});
});