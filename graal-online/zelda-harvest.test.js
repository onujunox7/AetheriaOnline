'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto'),path=require('node:path');
const {ZeldaHarvest,validatePickup,X,Y}=require('./zelda-harvest');
const {Economy}=require('./economy');
const manifest=path.join(__dirname,'reward-data','zelda-harvest.json');
const make=()=>{
 const sources=new Map(),state={gl:0,drops:[]};
 const db={async query(sql,args){
  const k=args[0];
  if(sql.startsWith('INSERT INTO graal_reward_sources')){if(!sources.has(k))sources.set(k,JSON.parse(args[1]));return {};}
  if(sql.startsWith('SELECT state FROM graal_reward_sources'))return {rows:[{state:sources.get(k)}]};
  if(sql.startsWith('UPDATE graal_reward_sources')){sources.set(k,JSON.parse(args[1]));return {};}
  throw Error('Unexpected query');
 }};
 const economy=Object.create(Economy.prototype),receipts=new Map();
 economy.transact=async(_acc,rid,fingerprint,fn,auth)=>{
  assert.ok(auth());if(receipts.has(rid)){const old=receipts.get(rid);assert.equal(old.fingerprint,fingerprint);return {...old.result,state,duplicate:true};}
  const result=await fn(state,db);receipts.set(rid,{fingerprint,result});return {...result,state};
 };
 const harvest=new ZeldaHarvest(manifest,economy);
 const [x,y]=[...harvest.sources.keys()][0].split(',').map(Number);
 const p={acc:'test',ok:true,in:1,hp:100,groundDrops:true,ia:'Attack_Right',ix:X+(x+1)*8,iy:Y+(y+1)*8};
 return {harvest,sources,economy,p,state,x,y};
};
const rid=()=>crypto.randomBytes(16).toString('hex');
test('971 tall grass and 634 shrubs are real published 2x2 sources',()=>{
 const {harvest}=make();assert.equal(harvest.sources.size,1605);
 const count=[...harvest.sources.values()].filter(x=>x===420).length;assert.equal(count,971);
});
test('cut, ground reward, pickup, cooldown, respawn and snapshot',async t=>{
 t.mock.method(crypto,'randomInt',()=>0);
 const {harvest,economy,p,state,x,y,sources}=make(),request={rid:rid(),x,y};
 const cut=await harvest.cut(p,request,()=>true);
 assert.equal(state.gl,0);assert.equal(cut.reward,5);assert.equal(state.drops.length,1);
 assert.equal(cut.drop.place,'zelda_online');
 assert.ok(cut.cut.until-Date.now()>14000);
 harvest.remember(cut.cut);assert.equal(harvest.snapshot().length,1);
 assert.equal((await harvest.cut(p,request,()=>true)).duplicate,true);
 await assert.rejects(harvest.cut(p,{...request,rid:rid()},()=>true),{code:'cooldown'});
 const pickup={rid:rid(),id:cut.drop.id};
 await economy.pickup(p,pickup,()=>true);assert.equal(state.gl,5);assert.equal(state.drops.length,0);
 await economy.pickup(p,pickup,()=>true);assert.equal(state.gl,5);
 await assert.rejects(economy.pickup(p,{...pickup,rid:rid()},()=>true),{code:'drop_unavailable'});
 sources.get('zelda:'+x+','+y).next=Date.now()-1;
 harvest.cuts.get(x+','+y).until=Date.now()-1;assert.equal(harvest.snapshot().length,0);
 const next=await harvest.cut(p,{...request,rid:rid()},()=>true);assert.equal(next.reward,5);
});
test('reject wrong area, forged source, idle, distant cut and pickup',async()=>{
 const {harvest,p,x,y}=make(),m={x,y,rid:rid()};
 assert.throws(()=>harvest.validate({...p,in:0},m),{code:'invalid_source'});
 assert.throws(()=>harvest.validate(p,{...m,x:-1}),{code:'invalid_source'});
 assert.throws(()=>harvest.validate({...p,ia:'Idle_Down'},m),{code:'invalid_source'});
 assert.throws(()=>harvest.validate({...p,ix:p.ix+100},m),{code:'source_out_of_range'});
 const drop={place:'zelda_online',x:p.ix,y:p.iy};
 assert.doesNotThrow(()=>validatePickup(p,drop));
 assert.throws(()=>validatePickup({...p,in:0},drop),{code:'invalid_source'});
 assert.throws(()=>validatePickup({...p,ix:p.ix+40},drop),{code:'source_out_of_range'});
});