'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),zlib=require('node:zlib');
const collision=require('./map-collision');
const data=collision.load();
test('real export contains the correct maps and dimensions',()=>{
 assert.deepEqual(data.zones.map(z=>z.id).sort(),['world','interior','graal_world','zelda_online','place_790c2fe23458c59a'].sort());
 for(const z of data.zones)assert.equal(z.solid.length,z.w*z.h);
});
const pos=(x,y,inside=false)=>({x,y,inside});
const z={id:'world',inside:false,x:0,y:0,w:40,h:16,solid:Buffer.alloc(640)};
for(let y=0;y<16;y++)z.solid[y*40+10]=1;
const fixture={hash:'a'.repeat(64),zones:[z]};
test('legal walks, idle and unobstructed diagonal pass',()=>{
 assert.equal(collision.check(fixture,pos(32,32),pos(48,40)).ok,true);
 assert.equal(collision.check(fixture,pos(32,32),pos(32,32)).ok,true);
});
test('destination inside wall, wall tunneling and long teleports rejected',()=>{
 assert.equal(collision.check(fixture,pos(60,40),pos(84,40)).ok,false);
 assert.equal(collision.check(fixture,pos(60,40),pos(100,40)).ok,false);
 assert.equal(collision.check(fixture,pos(60,40),pos(260,40)).ok,false);
 assert.equal(collision.check(fixture,pos(60,40),pos(-10,40)).ok,false);
});
test('actual world collision data rejects solid destinations and traversing a real wall',()=>{
 const world=data.zones.find(v=>v.id==='world');
 let found=false;
 outer:for(let y=1473;y<world.h-1;y++)for(let x=193;x<world.w-2;x++){
  const i=y*world.w+x;
  if(world.solid[i]||!world.solid[i+1]||world.solid[i+2])continue;
  const a=pos(x*8+4,y*8+4),b=pos((x+2)*8+4,y*8+4);
  if(collision.blocked(world,a)||collision.blocked(world,b))continue;
  assert.equal(collision.check(data,a,b).ok,false);
  assert.equal(collision.check(data,a,pos((x+1)*8+4,y*8+4)).ok,false);
  found=true;break outer;
 }
 assert.equal(found,true);
});
test('enforce mode preserves accepted position, corrects player, and rejects spoofed interior save',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aetheria-collision-'));
 try{
  const file=path.join(dir,'fixture.gz');
  fs.writeFileSync(file,zlib.gzipSync(JSON.stringify({version:1,map_hash:fixture.hash,zones:[{...z,solid:z.solid.toString('base64')}]})));
  const corrections=[];
  const guard=collision.create({mode:'enforce',file,send:(ws,m)=>corrections.push(m),log:()=>{}});
  const player={id:1,ok:1,in:0,x:60,y:40,role:0,ws:{}};
  assert.equal(guard.checkUpdate(player,{x:100,y:40}),false);
  assert.deepEqual(corrections[0],{t:'mc',in:0,x:60,y:40});
  assert.equal(player.x,60);
  assert.equal(guard.checkUpdate(player,{x:260,y:40},false,true),true);
  assert.equal(guard.checkUpdate(player,{x:84,y:40},false,true),false);
  assert.equal(guard.checkInteriorSave(player,{x:100,y:100}),false);
  assert.equal(guard.checkUpdate(player,{x:68,y:40}),true);
  const audit=collision.create({mode:'audit',file,send:()=>assert.fail('audit must not correct'),log:()=>{}});
  assert.equal(audit.checkUpdate(player,{x:100,y:40}),true);
  assert.throws(()=>collision.create({mode:'enforce',file:file+'missing'}));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('actual WebSocket production handler refuses wall traversal before updating presence',{timeout:12000},async t=>{
 const {createFixture,waitFor}=require('./dungeon_fixture');
 const f=await createFixture(undefined,'enforce');
 t.after(()=>f.close());
 const peer=await f.connect();
 const player=f.players.get(peer.id);
 const world=data.zones.find(z=>z.id==='world');
 let a,b;
 outer:for(let y=1473;y<world.h-1;y++)for(let x=193;x<world.w-2;x++){
  const i=y*world.w+x;
  if(world.solid[i]||!world.solid[i+1]||world.solid[i+2])continue;
  a=pos(x*8+4,y*8+4);b=pos((x+2)*8+4,y*8+4);
  if(!collision.blocked(world,a)&&!collision.blocked(world,b))break outer;
 }
 player.x=a.x;player.y=a.y;player.in=0;player.ok=1;
 peer.ws.send(JSON.stringify({t:'u',x:b.x,y:b.y,nm:'Guard test',an:'Idle_Down',hp:300,hm:300,lv:1}));
 await waitFor(()=>peer.messages.find(m=>m.t==='mc'));
 assert.equal(player.x,a.x);assert.equal(player.y,a.y);
 const msg=peer.messages.find(m=>m.t==='mc');assert.deepEqual(msg,{t:'mc',in:0,x:a.x,y:a.y});
 peer.ws.send(JSON.stringify({t:'u',x:a.x,y:a.y,nm:'Guard test',an:'Idle_Down',hp:300,hm:300,lv:1}));
 await waitFor(()=>player.nm==='Guard test');
});
