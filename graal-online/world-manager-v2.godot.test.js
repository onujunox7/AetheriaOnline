'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn}=require('node:child_process');
const {WebSocketServer}=require('ws');
const {create}=require('./world-manager-v2');
const {Economy,legacyState}=require('./economy');
if(process.env.WM_TEST!=='isolated'||!process.env.WM_PACKAGE||!process.env.WM_GODOT||!process.env.WM_PROJECT||!process.env.WM_CLIENT_CATALOG)throw Error('isolated fixture required');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'wm-godot-ws-'));
const players=new Map();let n=0;
const lootTest=process.env.WM_LOOT_TEST==='1';
// Isolated SQL double: exercise real Economy and receipt handling.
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
const economy=lootTest?new Economy(pool):null;
let seeded=false;
const service=create({root:process.env.WM_PACKAGE,sessionDir:temp,players,economy,groupFor:()=> 'isolated-party',send:(ws,m)=>ws.send(JSON.stringify(m)),authorized:p=>players.get(p.id)===p&&p.ws.readyState===1});
const server=new WebSocketServer({host:'127.0.0.1',port:0});
server.on('connection',ws=>{
 const p={id:++n,ws,acc:'isolated-godot',nm:'Test',ok:1,x:6000,y:16000,in:0,hp:100,hm:100};
 players.set(p.id,p);ws.send(JSON.stringify({t:'id',id:p.id,world_v2:1,economy:1}));
 ws.on('message',async raw=>{
  const m=JSON.parse(raw);
  if(m.t==='wm'){
   service.handle(p,m);
   const s=p.wmState;
   if(lootTest&&!seeded&&s&&service.db.maps.get(s.map)?.n==='Mapa vasto'){
    seeded=true;
    const state={...legacyState(),gl:100,wm_drops:[{id:'w-'+'a'.repeat(32),instance:s.instance,map:s.map,x:s.xy[0],y:s.xy[1],v:5,k:'',expires:Date.now()+30000},{id:'w-'+'b'.repeat(32),instance:'other',map:s.map,x:s.xy[0],y:s.xy[1],v:5,k:'',expires:Date.now()+30000}]};
    accounts.set(p.acc,clone(state));economy.remember(p.acc,state);
   }
  }else if(m.t==='eco'&&lootTest)await service.economic(p,m);
 });
 ws.on('close',()=>{service.disconnect(p);players.delete(p.id);});
});
const timer=setInterval(()=>service.tick(),100);
server.on('listening',()=>{
 const child=spawn(process.env.WM_GODOT,['--headless','--verbose','--path',process.env.WM_PROJECT,'--max-fps','60',process.env.WM_DUNGEON_TEST==='1'?'res://tests/world_manager_v2_dungeon_network_check.tscn':'res://tests/world_manager_v2_network_check.tscn'],{env:{...process.env,WM_ENDPOINT:'ws://127.0.0.1:'+server.address().port},stdio:'inherit',windowsHide:true});
 const timeout=setTimeout(()=>child.kill(),60000);
 child.on('exit',code=>{clearTimeout(timeout);clearInterval(timer);for(const ws of server.clients)ws.terminate();server.close(()=>{fs.rmSync(temp,{recursive:true,force:true});process.exitCode=code===0?0:1;});});
});
