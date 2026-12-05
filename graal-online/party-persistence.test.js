'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const createParties=require('./party'),{create}=require('./world-manager-v2');
test('authenticated party scope and authored dungeon puzzle persist through new service and socket IDs',()=>{
 if(process.env.WM_ISOLATED!=='1'||!process.env.WM_PACKAGE)throw Error('isolated package required');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wm-party-'));
 try{
  let time=100000;
  const players=new Map(),send=(ws,m)=>{ws.messages.push(m);},authorized=p=>players.get(p.id)===p&&p.auth&&p.ws.readyState===1;
  const newPlayer=(id,acc)=>{const p={id,acc,nm:'Fixture '+id,auth:true,ok:1,hp:100,hm:100,x:100,y:100,in:0,ws:{readyState:1,messages:[]}};players.set(id,p);return p;};
  const file=path.join(dir,'parties.json'),sessions=path.join(dir,'sessions');
  const startParties=()=>createParties({players,send,authorized,now:()=>time,persistentFile:file});
  let parties=startParties();
  const act=(p,op,extra={})=>{time+=200;parties.handle(p,{op,...extra});};
  let a=newPlayer(1,'fixture-a'),b=newPlayer(2,'fixture-b'),c=newPlayer(3,'fixture-c');
  act(a,'create');act(a,'invite',{id:b.id});act(b,'accept',{from:a.id});act(c,'create');
  const scope=parties.groupFor(a);
  assert.equal(parties.groupFor(b),scope);assert.notEqual(parties.groupFor(c),scope);
  const startWM=()=>create({root:process.env.WM_PACKAGE,sessionDir:sessions,players,send,authorized,groupFor:p=>parties.groupFor(p),now:()=>time});
  let wm=startWM();
  const map=[...wm.db.maps.values()].find(m=>m.dungeon_source==='dungeon_ruins');
  assert.ok(map);const enter=p=>wm.handle(p,{op:'join',version:wm.version,map_id:map.id});
  assert.equal(enter(a),true);assert.equal(enter(b),true);assert.equal(enter(c),true);
  const instance=a.wmState.instance,other=c.wmState.instance;
  assert.equal(b.wmState.instance,instance);assert.notEqual(other,instance);
  const torch=map.dungeonDefinition.objects.find(o=>o.id==='east');
  const center=torch.cell.map(v=>v*8+4),dungeon=wm.spaces.get(instance).dungeon;
  const reachable=[[-16,0],[16,0],[0,-16],[0,16],[-16,-16],[16,16]].map(([dx,dy])=>[center[0]+dx,center[1]+dy]).find(xy=>wm.db.bodyClear(map,...xy)&&!dungeon.blocked(...xy));
  assert.ok(reachable);a.wmState.xy=reachable;
  const get=p=>wm.spaces.get(p.wmState.instance).dungeon.state(p);
  wm.handle(a,{op:'dungeon',version:wm.version,instance_id:instance,action:'interact',id:'east'});
  assert.deepEqual(get(b).flames,['east']);assert.deepEqual(get(c).flames,[]);
  const generation=get(a).generation;
  for(const p of [a,b,c]){wm.disconnect(p);parties.disconnect(p.id);players.delete(p.id);}
  parties=startParties();wm=startWM();
  a=newPlayer(11,'fixture-a');b=newPlayer(12,'fixture-b');c=newPlayer(13,'fixture-c');
  assert.equal(parties.groupFor(a),scope);assert.equal(parties.groupFor(b),scope);assert.notEqual(parties.groupFor(c),scope);
  wm.handle(a,{op:'resume',version:wm.version});assert.equal(a.wmState?.instance,instance,JSON.stringify(a.ws.messages.at(-1)));assert.equal(enter(b),true);assert.equal(enter(c),true);
  assert.equal(a.wmState.instance,instance);assert.equal(b.wmState.instance,instance);assert.equal(c.wmState.instance,other);
  assert.equal(get(a).generation,generation);assert.deepEqual(get(b).flames,['east']);assert.deepEqual(get(c).flames,[]);
  act(b,'leave');assert.equal(parties.groupFor(b),null);wm.tick();assert.equal(b.wmState,null);
  assert.equal(enter(b),undefined);
  assert.equal(b.ws.messages.at(-1).code,'permission');
  assert.notEqual(parties.groupFor({...a,id:999}),scope);
  assert.ok(!fs.readFileSync(file,'utf8').includes('fixture-a'));
  console.log('WM_PARTY_PERSISTENCE_OK');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
