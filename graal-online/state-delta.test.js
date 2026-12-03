'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),wire=require('./state-wire');
const track=()=>wire.createTracker();
function patch(d,old){if(d[1]===-1)return structuredClone(d[2]);const r=old.get(d[0]).slice();for(let i=1;i<d.length;i+=2){if(d[i]===wire.STATE_FIELDS.length&&d[i+1]===null)r.length=d[i];else r[d[i]]=d[i+1];}return r;}
function receive(f,old){const rows=new Map(f.p.map(d=>[d[0],patch(d,old)]));return new Map(f.ids.map(id=>[id,rows.get(id)||old.get(id)]));}
const same=(a,b)=>a.room===b.room;
test('snapshot and movement reconstruct exactly, including removed fields, zero, false, null and bot extras',()=>{
 const t=track(),self={room:'a'},p={room:'a'},q={room:'b'},r={id:1,x:0,y:0,nm:'Teste',hp:60,gt:null,bot:true},other={id:2,x:33};
 let f=t.prepare([[p,r],[q,other]],[{id:1,nm:'Teste',busy:false}]);let s=t.snapshot(f,self,[],same),cache=receive(s.packet,new Map());
 assert.deepEqual(cache.get(1),wire.state(r));assert.equal(s.packet.base,0);assert.deepEqual(s.packet.ids,[1]);self.deltaEpoch=f.epoch;self.deltaIds=s.ids;
 const moving={id:1,x:3,y:0,nm:'Teste',hp:60,bot:false};
 const d=JSON.parse(t.movement(moving).delta);assert.deepEqual(patch(d,cache),wire.state(moving));assert.deepEqual(cache.get(1),wire.state(r));
 f=t.prepare([[p,moving],[q,other]],[{id:1,nm:'Teste',busy:false}]);s=t.snapshot(f,self,[],same);
 assert.equal(s.packet.base,f.prev);assert.equal(s.packet.online,undefined);cache=receive(s.packet,cache);assert.deepEqual(cache.get(1),wire.state(moving));
 self.deltaEpoch=f.epoch;self.deltaIds=s.ids;
 q.room='a';f=t.prepare([[p,moving],[q,other]],[{id:1,nm:'Novo',busy:false}]);s=t.snapshot(f,self,[{id:-8,bot:true,x:1}],same);
 assert.deepEqual(s.packet.ids,[1,2,-8]);assert.equal(s.packet.p.find(d=>d[0]===2)[1],-1);assert.equal(s.packet.online[0][1],'Novo');cache=receive(s.packet,cache);
 assert.deepEqual(cache.get(-8),wire.state({id:-8,bot:true,x:1}));
});
test('skipped snapshot forces keyframe, old states do not leak across rooms',()=>{
 const t=track(),self={room:'a'},p={room:'a'},r={id:1,x:10};
 let f=t.prepare([[p,r]],[]),s=t.snapshot(f,self,[],same);
 self.deltaEpoch=f.epoch;self.deltaIds=s.ids;t.prepare([[p,r]],[]);p.room='b';
 f=t.prepare([[p,r]],[]);s=t.snapshot(f,self,[],same);
 assert.equal(s.packet.base,0);assert.deepEqual(s.packet.ids,[]);assert.deepEqual(s.packet.online,[]);
 p.room='a';for(let i=0;i<7;i++)f=t.prepare([[p,r]],[]);
 self.deltaEpoch=f.prev;self.deltaIds=new Set([1]);s=t.snapshot(f,self,[],same);assert.equal(f.epoch,10);assert.equal(s.packet.base,0);
});
test('repeated movement delta smaller than full compact row',()=>{
 const t=track(),p={room:'a'},r={id:1,x:6704,y:17104,nm:'Teste',an:'Run_Down',lv:1,hp:60,hm:60,ct:100,ak:0,ad:300,sw:0,mt:0,bl:0,cy:0,ac:0,fl:0,hb:0,hs:'',hw:0};
 t.prepare([[p,r]],[]);const m=t.movement({...r,x:6706,ct:150});assert.ok(m.delta.length<JSON.stringify(wire.state(r)).length/3);
});