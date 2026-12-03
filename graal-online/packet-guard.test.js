'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {create}=require('./packet-guard');
const speed=require('./map-speed');
test('movement rejects invalid positions even with audit collision or special movement',()=>{
 const g=create();
 for(const x of [null,[],{},'123',NaN,Infinity,1000001])assert.equal(g.valid({t:'u',x,y:1}),false);
 assert.equal(g.valid({t:'u',x:1,y:2,in:1,ix:3,iy:4}),true);
 assert.equal(g.valid({t:'u',x:1,y:2,in:1,ix:null,iy:4}),false);
 assert.equal(g.valid({t:'ip',x:1,y:2}),true);
 assert.equal(g.valid([]),false);
 assert.equal(g.valid({t:'ph',to:2,d:-1}),false);
 assert.equal(g.valid({t:'ph',to:2,d:0}),true); // legacy spar has fixed server damage
 assert.equal(g.valid({t:'ph',to:2,d:30}),true);
});
test('bursts, uploads and regular movement pass; sustained floods are bounded per connection',()=>{
 let now=0;const logs=[];const g=create({now:()=>now,log:m=>logs.push(m)}),p={id:1},q={id:2};
 assert.equal(g.admit(p,700*1024),true);
 for(let i=0;i<239;i++)assert.equal(g.admit(p,100),true);
 assert.equal(g.admit(p,100),false);
 assert.equal(g.admit(q,100),true);
 assert.equal(g.admit(p,100),false);assert.equal(logs.length,1);
 now=1000;for(let i=0;i<60;i++)assert.equal(g.admit(p,300),true);
 assert.equal(g.admit(p,700*1024),true);
 now=2000;for(let i=0;i<60;i++)assert.equal(g.admit(p,300),true);
});
test('byte flood independently limited, audit observes without blocking',()=>{
 const p={id:1},g=create({now:()=>0,log:()=>{}});
 for(let i=0;i<4;i++)assert.equal(g.admit(p,700*1024),true);
 assert.equal(g.admit(p,700*1024),false);
 const a=create({mode:'audit',now:()=>0,log:()=>{}});
 for(let i=0;i<20;i++)assert.equal(a.admit(p,700*1024),true);
});
test('movement enforcement tolerates normal movement and short lag burst, rejects sustained excess',()=>{
 let t=0;const sent=[],p={id:1,ok:true,x:100,y:100,role:0,ws:{}};
 const g=speed.create({mode:'enforce',now:()=>t,send:(ws,m)=>sent.push(m),log:()=>{}});
 const move=(dx,dt,options={})=>{t+=dt;const m={x:p.x+dx,y:p.y};const ok=g.update(p,m,options);if(ok)p.x=m.x;return ok;};
 for(let i=0;i<120;i++)assert.equal(move(3,20),true);
 assert.equal(move(70,500),true);
 let rejected=0;for(let i=0;i<100;i++)if(!move(12,20))rejected++;
 assert.ok(rejected>0);assert.ok(sent.every(m=>m.t==='mc'));
 assert.equal(move(1000,20,{warp:true}),true);
 for(let i=0;i<100;i++)assert.equal(move(5,20,{mounted:true}),true);
});
test('real WebSocket handler rejects malformed movement before updating presence',{timeout:8000},async t=>{
 const {createFixture,waitFor}=require('./dungeon_fixture');
 const f=await createFixture();
 t.after(()=>f.close());
 const peer=await f.connect();
 const p=f.players.get(peer.id);
 peer.ws.send(JSON.stringify({t:'u',x:null,y:17104,nm:'Invalid'}));
 peer.ws.send(JSON.stringify({t:'u',x:6704,y:17104,nm:'Valid',lv:1,hp:60,hm:60}));
 await waitFor(()=>p.nm==='Valid');
 assert.equal(p.x,6704);
 peer.ws.send(JSON.stringify({t:'u',x:6704,y:17104,in:1,ix:null,iy:12,nm:'Invalid interior'}));
 await new Promise(r=>setTimeout(r,80));
 assert.equal(p.nm,'Valid');assert.equal(p.x,6704);
});
