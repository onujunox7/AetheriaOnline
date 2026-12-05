'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {WebSocketServer}=require('ws'),{create}=require('./world-manager-v2');
if(process.env.WM_LINK_TEST!=='isolated'||!process.env.WM_LINK_PACKAGE||!process.env.WM_GODOT||!process.env.WM_PROJECT)throw Error('isolated fixture required');
const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'aetheria-link-runtime-'));
const players=new Map();
let service,server,timer,n=0;
const boot=()=>create({root:process.env.WM_LINK_PACKAGE,sessionDir:scratch,players,authorized:p=>players.get(p.id)===p,send:(ws,m)=>{if(ws.readyState===1)ws.send(JSON.stringify(m));}});
async function directChecks(){
 const source=[...service.db.maps.values()].find(r=>r.n==='Travessia extensa');
 const target=[...service.db.maps.values()].find(r=>r.n==='Interior de teste');
 assert.ok(source&&target);
 const p={id:100,acc:'unit',ok:1,in:0,x:6004,y:16004,hp:100,hm:100,ws:{readyState:0}};
 players.set(p.id,p);
 const send=(op,m={})=>service.handle(p,{op,version:service.version,instance_id:p.wmState?.instance,...m});
 assert.equal(send('join',{map_id:source.id}),true);
 assert.notEqual(send('house_exit'),true);
 assert.equal(send('move',{x:-540,y:-4}),true);
 await new Promise(resolve=>setTimeout(resolve,100));
 assert.equal(send('move',{x:-556,y:-4}),true);
 assert.equal(send('house_exit'),true);
 assert.ok(!p.wmState);
 players.delete(p.id);
 console.log('LINK_SERVER|physical_exit_guard_and_reentry|true');
 const blocked={id:101,acc:'solid-test',ok:1,in:0,x:6004,y:16004,hp:100,hm:100,ws:{readyState:0}};
 players.set(blocked.id,blocked);
 const dispatch=(op,m={})=>service.handle(blocked,{op,version:service.version,instance_id:blocked.wmState?.instance,...m});
 assert.equal(dispatch('join',{map_id:source.id}),true);
 blocked.wmState.xy=[-324.75,28];
 blocked.wmState.linkGuard='';
 assert.equal(dispatch('portal',{portal_id:'solid_contact'}),true);
 assert.equal(blocked.wmState.map,target.id);
 const [x,y]=blocked.wmState.xy;
 assert.ok([0,4].every(dy=>[-4.5,0,4.5].every(dx=>!service.db.solid(target,x+dx,y+dy))));
 service.disconnect(blocked);players.delete(blocked.id);
 console.log('LINK_SERVER|solid_link_safe_landing|true');
}
async function client(phase){
 const child=spawn(process.env.WM_GODOT,['--path',process.env.WM_PROJECT,'--resolution','1280x720','--max-fps','60','res://tests/world_link_runtime_check.tscn'],{env:{...process.env,WM_LINK_PHASE:phase,WM_LINK_ENDPOINT:'ws://127.0.0.1:'+server.address().port},stdio:'inherit'});
 const timeout=setTimeout(()=>child.kill(),45000);
 try{const [code]=await once(child,'exit');assert.equal(code,0,'Godot '+phase);}
 finally{clearTimeout(timeout);}
}
(async()=>{
 try{
  service=boot();
  await directChecks();
  server=new WebSocketServer({host:'127.0.0.1',port:0});
  server.on('connection',ws=>{
   const p={id:++n,ws,acc:'link-integration',nm:'Teste',ok:1,x:6004,y:16004,in:0,hp:100,hm:100};
   players.set(p.id,p);ws.send(JSON.stringify({t:'id',id:p.id,world_v2:1}));
   ws.on('message',raw=>{const m=JSON.parse(raw);if(m.t==='wm')service.handle(p,m);});
   ws.on('close',()=>{service.disconnect(p);players.delete(p.id);});
  });
  await once(server,'listening');
  timer=setInterval(()=>service.tick(),100);
  await client('network');
  // Terminate only fixture sockets and persist through a new service object.
  for(const p of players.values()){service.disconnect(p);players.delete(p.id);}
  for(const ws of server.clients)ws.terminate();
  service=boot();
  await client('resume');
  console.log('LINK_SERVER|client_and_service_restart|true');
 }catch(e){console.error(e);process.exitCode=1;}
 finally{
  clearInterval(timer);
  if(server){for(const ws of server.clients)ws.terminate();await new Promise(resolve=>server.close(resolve));}
  fs.rmSync(scratch,{recursive:true,force:true});
 }
})();
