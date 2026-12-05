'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {once}=require('node:events');
const {WebSocket,WebSocketServer}=require('ws');
const {create,BYTES}=require('./world-manager-v2');
const root=process.env.WM_PACKAGE;
if(!root||!process.env.WM_ISOLATED)throw Error('Isolated package required');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'aetheria-wm-test-'));
const players=new Map();
const identities={a:{acc:'a',group:'g1',match:'room1'},b:{acc:'b',group:'g1',match:'room2'},c:{acc:'c',group:'g2',match:'room1'},d:{acc:'d',group:null,match:null}};
let n=0,checks=0;
function check(ok,label){assert.ok(ok,label);console.log('WM_WS_CHECK|'+label+'|true');checks++;}
const send=(ws,m)=>{if(ws.readyState===1)ws.send(JSON.stringify(m));};
const service=create({root,sessionDir:path.join(scratch,'sessions'),players,send,authorized:p=>!!p.acc&&players.get(p.id)===p&&p.ws.readyState===1,groupFor:p=>p.group,matchFor:p=>p.match});
const db=service.db;
const main=[...db.maps.values()].find(m=>m.n==='Mapa vasto');
const house=[...db.maps.values()].find(m=>m.n==='Casa compartilhada');
const templates=Object.entries(db.doc.instances).filter(([,v])=>v.map_id===main.id);
const party=templates.find(([,v])=>v.policy==='party')?.[0];
const owner=templates.find(([,v])=>v.policy==='owner')?.[0];
const match=templates.find(([,v])=>v.policy==='match')?.[0];
const portal=Object.entries(db.doc.portals).find(([,p])=>p.source===house.id&&p.target===main.id);
const server=new WebSocketServer({host:'127.0.0.1',port:0,maxPayload:700*1024});
server.on('connection',(ws,req)=>{
 const ticket=new URL(req.url,'http://127.0.0.1').searchParams.get('ticket');
 const info=identities[ticket];
 if(!info){ws.close(1008);return;}
 const p={id:++n,ws,...info,nm:ticket,ok:1,x:6000,y:16000,in:0,hp:100,hm:100};
 players.set(p.id,p);send(ws,{t:'ready',id:p.id});
 ws.on('message',raw=>{try{const m=JSON.parse(raw);if(m.t==='wm')service.handle(p,m);else if(!p.wmState)send(ws,{t:'legacy_ok'});}catch(e){send(ws,{t:'fixture_error',message:e.message});}});
 ws.on('close',()=>{service.disconnect(p);players.delete(p.id);});
});
const timer=setInterval(()=>service.tick(),50);
const clients=[];
async function open(ticket){
 const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/?ticket='+ticket);
 const messages=[];
 let notify=()=>{};
 ws.on('message',buf=>{messages.push(JSON.parse(buf));notify();});
 const wait=async(predicate,from=0,ms=4000)=>{
  const end=Date.now()+ms;
  while(Date.now()<end){
   const m=messages.slice(from).find(predicate);
   if(m)return m;
   await new Promise(resolve=>{const t=setTimeout(resolve,30);notify=()=>{clearTimeout(t);resolve();};});
  }
  throw Error('Timed out: '+messages.slice(-4).map(m=>m.op||m.t).join(','));
 };
 await once(ws,'open');const ready=await wait(m=>m.t==='ready');
 const c={ws,id:ready.id,messages,wait,instance:'',send(op,data={}){
   const start=messages.length;
   ws.send(JSON.stringify({t:'wm',op,version:service.version,instance_id:c.instance,...data}));
   return start;
 },async call(op,data={},expected=op){const at=c.send(op,data);return wait(m=>m.t==='wm'&&m.op===expected,at);},
 async join(map,template=''){const m=await c.call('join',{map_id:map.id,template},'enter');c.instance=m.instance_id;return m;},
 async leave(){await c.call('leave',{},'leave');c.instance='';},
 async state(){return wait(m=>m.op==='state'&&m.instance_id===c.instance,messages.length);},
 async close(){if(ws.readyState===1){ws.close();await once(ws,'close');}}
 };
 clients.push(c);return c;
}
(async()=>{
 await once(server,'listening');
 check(main&&house&&party&&owner&&match&&portal,'real_godot_package');
 check(db.maps.size>=73,'catalog_over_64');
 check(db.solid(main,-65*8+4,-1*8+4),'negative_base_collision');
 check(db.cacheBytes()<=32*BYTES,'cache_budget');
 const [a,b,c,d]=await Promise.all(['a','b','c','d'].map(open));
 check((await a.call('hello',{},'hello')).version===service.version,'version_negotiation');
 const denied=await d.call('join',{map_id:main.id,template:party},'error');check(denied.code==='permission','party_permission');
 const [a1,b1,c1]=await Promise.all([a.join(main,party),b.join(main,party),c.join(main,party)]);
 check(a1.instance_id===b1.instance_id&&a1.instance_id!==c1.instance_id,'party_isolation');
 const aState=await a.state();check(aState.players.some(p=>p.id===b.id)&&!aState.players.some(p=>p.id===c.id),'snapshot_isolation');
 const err=await c.call('move',{instance_id:a.instance,x:c1.x+1,y:c1.y},'error');check(err.code==='instance','forged_instance_denied');
 const mark=a.send('move',{x:a1.x+2,y:a1.y,an:'Run_Right'});
 const moved=await b.wait(m=>m.op==='state'&&m.players.some(p=>p.id===a.id&&p.x===a1.x+2),b.messages.length-1);
 check(!!moved,'movement_same_instance');
 check((await c.state()).players.every(p=>p.id!==a.id),'movement_not_other_instance');
 const correct=await a.call('move',{x:a1.x+10000,y:a1.y},'correct');check(correct.x===a1.x+2,'movement_authority');
 const at=a.messages.length;a.ws.send(JSON.stringify({t:'ph',to:c.id,d:999}));await new Promise(r=>setTimeout(r,100));
 check(!a.messages.slice(at).some(m=>m.t==='legacy_ok'),'legacy_gameplay_blocked');
 await Promise.all([a.leave(),b.leave(),c.leave()]);
 const [ownA,ownB]=await Promise.all([a.join(main,owner),b.join(main,owner)]);
 check(ownA.instance_id!==ownB.instance_id,'private_owner_isolation');
 await a.close();
 const a2=await open('a');const resumed=await a2.call('resume',{},'enter');a2.instance=resumed.instance_id;
 check(resumed.instance_id===ownA.instance_id&&resumed.x===ownA.x&&resumed.y===ownA.y,'persistent_reconnect');
 check((await a2.state()).players.every(p=>p.id!==b.id),'owner_snapshot_isolation');
 await Promise.all([a2.leave(),b.leave()]);
 const [m1,m2,m3]=await Promise.all([a2.join(main,match),b.join(main,match),c.join(main,match)]);
 check(m1.instance_id===m3.instance_id&&m1.instance_id!==m2.instance_id,'trusted_room_key_isolation');
 check((await b.state()).players.every(p=>p.id!==a2.id&&p.id!==c.id),'simultaneous_room_snapshots');
 await Promise.all([a2.leave(),b.leave(),c.leave()]);
 const h=await a2.join(house);
 const next=await a2.call('portal',{portal_id:portal[0]},'enter');a2.instance=next.instance_id;
 check(next.map_id===main.id&&next.x===(-64+.5)*8,'portal_authoritative_local_target');
 const chunkKey=Object.keys(main.chunks).find(k=>k==='-2,-1');
 check(!!chunkKey,'negative_chunk_manifest');
 const chunk=await a2.call('chunk',{cx:-2,cy:-1,hash:main.chunks[chunkKey]},'chunk');
 check(Buffer.from(chunk.raw,'base64').length===BYTES&&chunk.hash===main.chunks[chunkKey],'chunk_transfer');
 check((await a2.call('chunk',{cx:-2,cy:-1,hash:'0'.repeat(64)},'error')).code==='chunk_hash','chunk_hash_denied');
 const wall=await a2.call('move',{x:-65*8+4,y:-1*8+4},'correct');check(wall.x===next.x,'wall_collision_reject');
 const back=await a2.call('back',{},'enter');a2.instance=back.instance_id;
 check(back.map_id===house.id&&back.instance_id===h.instance_id,'portal_back');
 await a2.leave();
 check(service.spaces.size===0,'empty_instance_unload');
 const vale=[...db.maps.values()].find(m=>m.baked_source==='vale_dos_rios');
 if(vale){
  const links=Object.entries(db.doc.portals).filter(([,p])=>p.source===vale.id&&['gruta_pedreira','caverna_boreal','gruta_dunas'].includes(db.maps.get(p.target)?.baked_source));
  check(links.length===3,'vale_three_cave_entries');
  await a2.join(vale);const valeInstance=a2.instance;
  for(const [id,link] of links){
   const reverse=Object.entries(db.doc.portals).find(([,p])=>p.source===link.target&&p.target===vale.id);
   check(!!reverse,'vale_reverse_'+db.maps.get(link.target).baked_source);
   for(let cycle=0;cycle<3;cycle++){
    // Trusted fixture places the player on the authored portal; transition is real WebSocket traffic.
    const from=link.from.map(x=>x*8+4);check(db.bodyClear(vale,...from),'vale_entry_clear_'+db.maps.get(link.target).baked_source+'_'+cycle);
    players.get(a2.id).wmState.xy=from;
    const entered=await a2.call('portal',{portal_id:id},'enter');a2.instance=entered.instance_id;
    check(entered.map_id===link.target&&entered.x===link.to[0]*8+4&&entered.y===link.to[1]*8+4,'vale_cave_enter_'+db.maps.get(link.target).baked_source+'_'+cycle);
    const returned=await a2.call('portal',{portal_id:reverse[0]},'enter');a2.instance=returned.instance_id;
    check(returned.instance_id===valeInstance&&returned.x===reverse[1].to[0]*8+4&&returned.y===reverse[1].to[1]*8+4&&players.get(a2.id).wmState.back.length===0,'vale_return_no_history_growth_'+db.maps.get(link.target).baked_source+'_'+cycle);
   }
  }
  await a2.leave();check(service.spaces.size===0,'vale_instances_unloaded');
 }

 console.log('WM_WS_SUMMARY|'+checks+'|0');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{
 clearInterval(timer);
 await Promise.allSettled(clients.map(c=>c.close()));
 await new Promise(resolve=>server.close(resolve));
 fs.rmSync(scratch,{recursive:true,force:true});
});
