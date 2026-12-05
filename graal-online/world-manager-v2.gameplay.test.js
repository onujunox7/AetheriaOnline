'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {WebSocketServer,WebSocket}=require('ws'),{once}=require('node:events');
const {create,WATER_BYTES}=require('./world-manager-v2');
const {Economy,legacyState}=require('./economy');
if(process.env.WM_ISOLATED!=='1'||!process.env.WM_PACKAGE)throw Error('isolated only');
// SQL test double: the production Economy methods, receipts and reward-source queries run unchanged.
// No external DB, real account or production data is touched.
const accounts=new Map(),sources=new Map(),receipts=new Map();
const clone=v=>JSON.parse(JSON.stringify(v));
const row=v=>({rowCount:v===undefined?0:1,rows:v===undefined?[]:[clone(v)]});
const sql={async query(q,args=[]){
 const [a,b,c,d]=args;
 if(q==='BEGIN'||q==='COMMIT'||q==='ROLLBACK'||q.startsWith('SET LOCAL'))return row(undefined);
 if(q.startsWith('INSERT INTO graal_economy(')){if(!accounts.has(a))accounts.set(a,JSON.parse(b));return row(undefined);}
 if(q.startsWith('UPDATE graal_economy SET state=jsonb_set'))return row(undefined);
 if(q.startsWith('SELECT state FROM graal_economy WHERE'))return row(accounts.has(a)?{state:accounts.get(a)}:undefined);
 if(q.startsWith('SELECT fingerprint,result FROM graal_economy_receipts'))return row(receipts.get(a+':'+b));
 if(q.startsWith('UPDATE graal_economy SET state=$2')){accounts.set(a,JSON.parse(b));return row(undefined);}
 if(q.startsWith('INSERT INTO graal_economy_receipts')){receipts.set(a+':'+b,{fingerprint:c,result:JSON.parse(d)});return row(undefined);}
 if(q.startsWith('INSERT INTO graal_reward_sources')){if(!sources.has(a))sources.set(a,JSON.parse(b));return row(undefined);}
 if(q.startsWith('SELECT state FROM graal_reward_sources'))return row(sources.has(a)?{state:sources.get(a)}:undefined);
 if(q.startsWith('UPDATE graal_reward_sources')){sources.set(a,JSON.parse(b));return row(undefined);}
 throw Error('Unimplemented fixture query: '+q);
},release(){}};
const pool={query:sql.query,connect:async()=>sql};
const economy=new Economy(pool),players=new Map();
let stamp=Date.now(),seq=0,checks=0;
const service=create({root:process.env.WM_PACKAGE,players,send:(ws,m)=>ws.send(JSON.stringify(m)),authorized:p=>players.get(p.id)===p&&p.ws.readyState===1,groupFor:p=>p.group,economy,now:()=>stamp});
const db=service.db,large=[...db.maps.values()].find(m=>m.n==='Mapa vasto'),wet=[...db.maps.values()].find(m=>m.n==='Water migration fixture');
const party=Object.entries(db.doc.instances).find(([,i])=>i.map_id===large.id&&i.policy==='party')[0];
const server=new WebSocketServer({host:'127.0.0.1',port:0});
server.on('connection',(ws,req)=>{
 const group=new URL(req.url,'http://localhost').searchParams.get('group');
 const p={id:++seq,acc:'account-'+seq,ws,ok:1,in:0,x:6000,y:16000,hp:100,hm:100,group};
 players.set(p.id,p);accounts.set(p.acc,{...legacyState(),gl:100});
 ws.send(JSON.stringify({t:'ready',id:p.id,acc:p.acc}));
 ws.on('message',async raw=>{try{const m=JSON.parse(raw);if(m.t==='wm')service.handle(p,m);else if(m.t==='eco')await service.economic(p,m);}catch(e){ws.send(JSON.stringify({t:'fixture_error',message:e.message}));}});
 ws.on('close',()=>{service.disconnect(p);players.delete(p.id);});
});
const timer=setInterval(()=>{stamp+=100;service.tick();},30);
const clients=[];
const check=(ok,name)=>{assert.ok(ok,name);checks++;console.log('WM_GAMEPLAY_CHECK|'+name+'|true');};
async function connect(group){
 const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/?group='+group),messages=[];
 ws.on('message',raw=>messages.push(JSON.parse(raw)));
 await once(ws,'open');
 const wait=async(f,from=0)=>{for(let i=0;i<200;i++){const m=messages.slice(from).find(f);if(m)return m;await new Promise(r=>setTimeout(r,15));}throw Error('timeout '+JSON.stringify(messages.slice(-3)));};
 const ready=await wait(m=>m.t==='ready');
 const c={ws,messages,wait,id:ready.id,acc:ready.acc,instance:'',map:'',async wm(op,fields={},expect=op){
  const start=messages.length;ws.send(JSON.stringify({t:'wm',op,version:service.version,instance_id:c.instance,...fields}));return wait(m=>m.op===expect,start);
 },async join(map,template=''){const m=await c.wm('join',{map_id:map.id,template},'enter');c.map=map.id;c.instance=m.instance_id;return m;},
 async eco(op,fields={},rid=crypto.randomBytes(16).toString('hex')){const start=messages.length;ws.send(JSON.stringify({t:'eco',op,rid,wm_map_id:c.map,wm_instance_id:c.instance,...fields}));return wait(m=>m.t==='eco'&&m.rid===rid,start);},
 async state(){return wait(m=>m.op==='state'&&m.instance_id===c.instance,messages.length);}};
 clients.push(c);return c;
}
(async()=>{
 await once(server,'listening');
 check(!!wet&&wet.water_plane&&db.raw(wet,0,0).length===WATER_BYTES,'water_blob_read');
 check(db.solid(wet,63*8+4,63*8+4)&&db.water(wet,63*8+4,63*8+4)&&db.bodyClear(wet,63*8+4,63*8+4),'water_authority');
 check(!db.solid(wet,64*8+4,64*8+4)&&db.water(wet,64*8+4,64*8+4),'independent_water_authority');
 const [a,b,c]=await Promise.all([connect('g1'),connect('g1'),connect('g2')]);
 await Promise.all([a.join(large,party),b.join(large,party),c.join(large,party)]);
 check(a.instance===b.instance&&a.instance!==c.instance,'scope_ids');
 const first=await a.wait(m=>m.op==='state'&&m.entities?.some(e=>e.id==='monster_fixture'));
 check(first.entities.some(e=>e.id==='merchant_fixture'),'regional_entities');
 const catalog=await a.eco('catalog',{entity_id:'merchant_fixture',x:0,y:0});
 check(catalog.ok&&catalog.items[0].c===5,'server_catalog');
 const rid=crypto.randomBytes(16).toString('hex'),purchase={entity_id:'merchant_fixture',index:0,quote:catalog.items[0].quote};
 const bought=await a.eco('buy',purchase,rid);
 check(bought.ok&&bought.state.gl===95&&bought.state.pot===2,'economy_purchase');
 const retry=await a.eco('buy',purchase,rid);
 check(retry.ok&&retry.duplicate&&retry.state.gl===95,'receipt_idempotence');
 const savedXY=players.get(a.id).wmState.xy;
 players.get(a.id).wmState.xy=[savedXY[0]+512,savedXY[1]];
 const awayRetry=await a.eco('buy',purchase,rid);
 check(awayRetry.ok&&awayRetry.duplicate&&awayRetry.state.gl===95,'receipt_retry_outside_shop');
 check((await a.eco('buy',purchase)).code==='shop_out_of_range','new_purchase_outside_shop');
 players.get(a.id).wmState.xy=savedXY;
 check((await c.eco('buy',{...purchase,wm_instance_id:a.instance})).code==='session_changed','foreign_scope_purchase');
 check(accounts.get(c.acc).gl===100,'other_wallet_unchanged');
 const hitRid=crypto.randomBytes(16).toString('hex');
 let hit=await a.eco('wm_hit',{entity_id:'monster_fixture'},hitRid);
 check(hit.ok&&hit.hp<80,'authoritative_hit');
 players.get(a.id).wmState.xy=[savedXY[0]+512,savedXY[1]];
 const hitRetry=await a.eco('wm_hit',{entity_id:'monster_fixture'},hitRid);
 check(hitRetry.ok&&hitRetry.duplicate&&hitRetry.hp===hit.hp,'hit_receipt_after_move');
 check((await a.eco('wm_hit',{entity_id:'monster_fixture'})).code==='invalid_source','new_hit_outside_range');
 players.get(a.id).wmState.xy=savedXY;
 const bstate=await b.wait(m=>m.op==='state'&&m.entities?.some(e=>e.id==='monster_fixture'&&e.hp===hit.hp));
 check(bstate.entities.some(e=>e.id==='monster_fixture'&&e.hp===hit.hp),'same_instance_health');
 const cstate=await c.state();check(cstate.entities.some(e=>e.id==='monster_fixture'&&e.hp===80),'other_instance_health');
 check((await c.eco('wm_hit',{entity_id:'monster_fixture',wm_instance_id:a.instance})).code==='session_changed','forged_combat_scope');
 check((await a.eco('wm_hit',{entity_id:'nonexistent'})).code==='invalid_source','unknown_entity_rejected');
 check([...sources.keys()].every(k=>k.startsWith('wm:'+a.instance+':')),'reward_source_namespace');
 check(![...sources.keys()].some(k=>k.includes(c.instance)),'no_other_instance_reward_source');
 await a.wm('leave');await b.wm('leave');await c.wm('leave');
 await a.join(large,party);
 const persisted=await a.wait(m=>m.op==='state'&&m.instance_id===a.instance&&m.entities?.some(e=>e.id==='monster_fixture'&&e.hp===hit.hp),a.messages.length);
 check(!!persisted,'entity_state_restored');
 // Trusted fixture raises the combat level and advances time to test a kill.
 const beforeKill=accounts.get(a.acc);beforeKill.lvl=20;
 const beforeGl=beforeKill.gl,beforeKills=beforeKill.kills,beforeAmmo=beforeKill.a+beforeKill.b;
 stamp+=1000;service.tick();
 const target=service.spaces.get(a.instance).entities.get('monster_fixture');
 players.get(a.id).wmState.xy=[...target.xy];
 const killRid=crypto.randomBytes(16).toString('hex');
 const kill=await a.eco('wm_hit',{entity_id:'monster_fixture'},killRid);
 check(kill.ok&&kill.dead&&kill.hp===0&&[0,1,5,30].includes(kill.reward),'original_monster_reward_policy');
 check(kill.state.gl===beforeGl+kill.reward&&kill.state.kills===beforeKills+1&&kill.state.a+kill.state.b>=beforeAmmo&&kill.state.a+kill.state.b<=beforeAmmo+1,'atomic_kill_credit');
 const killRetry=await a.eco('wm_hit',{entity_id:'monster_fixture'},killRid);
 check(killRetry.ok&&killRetry.duplicate&&killRetry.state.gl===kill.state.gl&&killRetry.state.kills===kill.state.kills,'kill_receipt_once');
 // Respawn, then exercise physical loot with deterministic reward rolls in the isolated fixture.
 stamp+=31000;service.tick();const fresh=service.spaces.get(a.instance).entities.get('monster_fixture');
 const player=players.get(a.id);player.wmState.xy=[...fresh.xy];player.groundDrops=true;player.itemDrops=true;
 const rand=crypto.randomInt;let physical;
 try{crypto.randomInt=()=>0;physical=await a.eco('wm_hit',{entity_id:'monster_fixture'});}finally{crypto.randomInt=rand;}
 check(physical.ok&&physical.dead&&physical.reward===1&&physical.state.wm_drops.length===2,'regional_physical_loot');
 const drop=physical.state.wm_drops.find(d=>d.k==='');
 check(drop.instance===a.instance&&drop.map===a.map&&drop.x===Math.round(fresh.xy[0]),'drop_server_scope');
 check((await a.state()).drops.some(d=>d.id===drop.id),'owner_drop_snapshot');
 await b.join(large,party);await c.join(large,party);
 check(!(await b.state()).drops.some(d=>d.id===drop.id)&&!(await c.state()).drops.some(d=>d.id===drop.id),'drop_snapshot_isolation');
 check((await b.eco('wm_pickup',{id:drop.id})).code==='drop_unavailable','drop_other_account_denied');
 check((await c.eco('wm_pickup',{id:drop.id,wm_instance_id:a.instance})).code==='session_changed','drop_forged_instance_denied');
 const pickupRid=crypto.randomBytes(16).toString('hex');
 const picked=await a.eco('wm_pickup',{id:drop.id},pickupRid);
 check(picked.ok&&picked.collected===1&&picked.state.gl===physical.state.gl+1,'drop_pickup_credit');
 const again=await a.eco('wm_pickup',{id:drop.id},pickupRid);
 check(again.ok&&again.duplicate&&again.state.gl===picked.state.gl,'drop_pickup_idempotent');
 check((await a.eco('wm_pickup',{id:drop.id})).code==='drop_unavailable','drop_pickup_once');
 await b.wm('leave');await c.wm('leave');

 await a.wm('leave');
 check(service.spaces.size===0,'empty_instances_unloaded');
 const ruin=[...db.maps.values()].find(m=>m.dungeon_source==='dungeon_ruins');
 check(!!ruin,'dungeon_canonical_metadata');
 await Promise.all([a.join(ruin),b.join(ruin),c.join(ruin)]);
 check(a.instance===b.instance&&a.instance!==c.instance,'dungeon_party_instances');
 const ds=async client=>client.wait(m=>m.t==='dungeon'&&m.op==='state'&&m.wm_instance_id===client.instance,client.messages.length);
 const [da,dbb,dc]=await Promise.all([ds(a),ds(b),ds(c)]);
 check(da.generation===dbb.generation&&da.generation!==dc.generation,'dungeon_generation_isolation');
 check(da.inside&&da.enemies.length===ruin.dungeonDefinition.enemies.length,'dungeon_authored_enemies');
 // Move ONLY the trusted fixture's server-owned position next to the authored torch.
 // The WebSocket request is genuine; no client-supplied teleport is accepted.
 const east=ruin.dungeonDefinition.objects.find(o=>o.id==='east');
 players.get(a.id).wmState.xy=[east.cell[0]*8+4,east.cell[1]*8+4];
 const start=a.messages.length;
 a.ws.send(JSON.stringify({t:'wm',op:'dungeon',action:'interact',id:'east',instance_id:a.instance,version:service.version}));
 await a.wait(m=>m.t==='dungeon'&&m.op==='state'&&m.flames?.includes('east'),start);
 check((await ds(b)).flames.includes('east'),'dungeon_puzzle_shared');
 check(!(await ds(c)).flames.includes('east'),'dungeon_puzzle_isolated');
 const forged=await c.wm('dungeon',{action:'interact',id:'north',instance_id:a.instance},'error');
 check(forged.code==='instance','dungeon_forged_scope_rejected');
 await a.wm('leave');await b.wm('leave');await c.wm('leave');
 await a.join(ruin);
 check((await ds(a)).flames.includes('east'),'dungeon_grace_reentry');
 await a.wm('leave');
 stamp+=31000;service.tick();
 check(service.spaces.size===0,'dungeon_empty_expiry');
 console.log('WM_GAMEPLAY_SUMMARY|'+checks+'|0');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{clearInterval(timer);for(const c of clients)c.ws.terminate();await new Promise(r=>server.close(r));});
