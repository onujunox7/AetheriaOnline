'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{create,limits}=require('./world-combat');
test('legal stat ceiling covers native max allocations and strongest special sword',()=>{
 assert.deepEqual(limits({lvl:1,up:0}),{hp:60,damage:34});
 assert.deepEqual(limits({lvl:10,up:5}),{hp:420,damage:162});
 assert.equal(limits({lvl:1000}),null);
});
test('enforce clamps impossible damage and HP, audit does not change balance',()=>{
 const p={id:1},s={lvl:1,up:0};
 const e=create({mode:'enforce',log:()=>{}}),a=create({mode:'audit',log:()=>{}});
 assert.equal(e.damage(p,s,2000),34);assert.equal(e.damage(p,s,20),20);
 assert.deepEqual(e.report(p,s,99999,99999),{hp:60,hm:60});
 assert.equal(a.damage(p,s,2000),2000);assert.deepEqual(a.report(p,s,99999,99999),{hp:99999,hm:99999});
});
test('enforced PvP damage is applied once and inflated healing is rejected within combat window',()=>{
 let t=0;const s={lvl:1,up:0},p={id:1,hp:60,hm:60},g=create({mode:'enforce',now:()=>t,log:()=>{}});
 assert.equal(g.hit(p,20),true);assert.equal(p.hp,40);
 assert.deepEqual(g.report(p,s,60,60),{hp:40,hm:60});
 p.hp=50; // validated potion or admin heal from server
 assert.deepEqual(g.report(p,s,50,60),{hp:50,hm:60});
 t=2000;g.hit(p,50);assert.equal(p.hp,0);
 assert.equal(g.report(p,s,60,60).hp,0);
 t=6000;assert.equal(g.report(p,s,60,60).hp,60);
 g.reset(p);assert.equal(g.report(p,s,60,60).hp,60);
});