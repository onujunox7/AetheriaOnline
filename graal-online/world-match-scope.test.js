'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{once}=require('node:events');
const {WebSocket,WebSocketServer}=require('ws'),WM=require('./world-match-scope');
const createWM=require('./world-manager-v2').create;
const source=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
const handler=source.slice(source.indexOf("  ws.on('message', d => {"),source.indexOf("  ws.on('close',",source.indexOf("  ws.on('message', d => {")));
const visibility=source.match(/^const sameVisibleSpace = .*$/m)[0];
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,timeout=5000){const end=Date.now()+timeout;while(Date.now()<end){const v=fn();if(v)return v;await delay(5);}throw Error('timeout');}
async function fixture(){
 if(process.env.WM_ISOLATED!=='1'||!process.env.WM_PACKAGE)throw Error('isolated test package required');
 const P=new Map(),clients=[];let seq=0,stamp=100000;
 const sendTo=(ws,m)=>{if(ws?.readyState===1)ws.send(JSON.stringify(m));};
 const common={players:P,send:sendTo,authorized:p=>p.allowed,viewPlayer:p=>({id:p.id,nm:p.nm,b:19,h:36,s:.6}),now:()=>stamp,resumeGrace:30000};
 const football=require('./football')(common),basketball=require('./basketball')({...common,interior:true,court:{x:180272,y:82016,w:640,h:384},canEnter:p=>p.in===1});
 const ctf=require('./capture-flag')(common);
 const config=structuredClone(require('./rune-clash').CONFIG);Object.assign(config.queue,{pick_ms:1500,countdown_ms:500,afk_ms:60000});
 const runeClash=require('./rune-clash')({...common,config,rng:()=>0});
 const wmMatchScopes=WM.createResolver({football,basketball,ctf,rc:runeClash});
 const wmService=createWM({root:process.env.WM_PACKAGE,players:P,send:sendTo,authorized:p=>p.allowed,matchFor:wmMatchScopes.matchFor,matchContext:wmMatchScopes.localContext,matchCatalog:wmMatchScopes.catalog,canEnter:p=>!wmMatchScopes.busy(p),now:()=>stamp});
 const sees=vm.runInNewContext(visibility+'\nsameVisibleSpace',{wmMatchScopes,basketball,sparSpace:p=>p.spar||''});
 const wss=new WebSocketServer({host:'127.0.0.1',port:0});await once(wss,'listening');
 wss.on('connection',(ws,req)=>{
  const mode=new URL(req.url,'http://localhost').searchParams.get('mode'),id=++seq;
  const p={id,ws,allowed:true,ok:1,in:mode==='basketball'?1:0,ix:180300,iy:82030,x:6704+id,y:17104,hp:100,hm:100,nm:'P'+id,acc:new URL(req.url,'http://localhost').searchParams.get('account')||'fixture-'+id,an:'Idle_Down'};P.set(id,p);
  vm.runInNewContext(handler,{ws,p,id,P,football,basketball,ctf,runeClash,wmMatchScopes,wmService,sendTo,SPAR_QUEUE:[],Date,console});
  ws.on('close',()=>{football.disconnect(id);basketball.disconnect(id);ctf.disconnect(id);runeClash.disconnect(id);P.delete(id);});
  sendTo(ws,{t:'id',id});
 });
 async function connect(mode,account){
  const ws=new WebSocket('ws://127.0.0.1:'+wss.address().port+'/?mode='+mode+(account?'&account='+encodeURIComponent(account):'')),messages=[];clients.push(ws);
  ws.on('message',d=>messages.push(JSON.parse(d)));await once(ws,'open');const id=(await until(()=>messages.find(m=>m.t==='id'))).id;
  return {id,ws,messages,send:(op,fields={})=>ws.send(JSON.stringify({t:mode,op,...fields})),last:op=>messages.findLast(m=>m.t===mode&&m.op===op),wait:(op,pred=()=>true)=>until(()=>messages.findLast(m=>m.t===mode&&m.op===op&&pred(m)))};
 }
 function advance(ms){stamp+=ms;for(const c of [football,basketball,ctf,runeClash])c.tick();wmService.tick();}
 return {P,wmMatchScopes,wmService,sees,connect,advance,async close(){for(const ws of clients)ws.terminate();await new Promise(r=>wss.close(r));}};
}
for(const mode of ['football','basketball','ctf','rc'])test(mode+' two real simultaneous rooms, scopes, spectator, forged input, return',{timeout:30000},async()=>{
 const f=await fixture();try{
  const size=mode==='rc'?3:1,configs={version:2,size,duration:180,team:0,password:'test',...(mode==='rc'?{mode:'collector'}:{})};
  const groups=[],watchers=[];
  for(let i=0;i<2;i++){
   const team=[];for(let j=0;j<size*2;j++)team.push(await f.connect(mode));groups.push(team);
   const host=team[0];host.send('create',{...configs,name:'Room '+i});
   const room=(await host.wait('lobby',m=>m.room?.name?.startsWith('Room '+i))).room.id;
   for(let j=1;j<team.length;j++){team[j].send('join',{version:2,room,team:j%2,password:'test'});await team[j].wait('lobby',m=>m.room?.id===room);}
   const w=await f.connect(mode);watchers.push(w);
   w.send('watch',{version:2,room,password:'wrong'});await w.wait('error');
   w.send('watch',{version:2,room,password:'test'});await w.wait('lobby',m=>m.watching===room);
   host.send('start',{version:2});await host.wait('state');
  }
  for(let i=0;i<10;i++){f.advance(500);await delay(10);}
  let a=groups[0][0];const b=groups[1][0],sa=await a.wait('state',m=>m.phase==='playing'),sb=await b.wait('state',m=>m.phase==='playing');
  assert.notEqual(sa.wm_scope.instance_id,sb.wm_scope.instance_id);
  assert.equal(sa.wm_scope.map_id,sb.wm_scope.map_id);
  assert.equal(sa.wm_scope.instance_id,WM.instanceId('aetheria',sa.wm_scope.map_id,sa.match));
  assert.deepEqual(sa.wm_scope.bounds.slice(0,2),[0,0]);
  assert.ok(sa.wm_scope.bounds[2]>0&&sa.wm_scope.bounds[3]>0);
  a.ws.send(JSON.stringify({t:'wm',op:'match_catalog'}));
  const catalog=await until(()=>a.messages.find(m=>m.t==='wm'&&m.op==='match_catalog'));
  assert.ok(['football','basketball','ctf','rc'].every(mode=>catalog.maps.some(m=>m.mode===mode)));
  assert.ok(catalog.maps.some(m=>m.map_id===sa.wm_scope.map_id&&m.runtime==='native_match'));
  assert.equal(catalog.scope.instance_id,sa.wm_scope.instance_id);
  const pos=f.P.get(a.id);assert.deepEqual(catalog.scope.position,[ (pos.in?pos.ix:pos.x)-sa.wm_scope.origin[0],(pos.in?pos.iy:pos.y)-sa.wm_scope.origin[1] ]);

  for(const [i,g]of groups.entries()){
   const s=i?sb:sa;
   for(const c of g){const v=await c.wait('state',m=>m.phase==='playing');assert.equal(v.wm_scope.instance_id,s.wm_scope.instance_id);assert.ok(v.players.every(row=>g.some(x=>x.id===row.id)));assert.ok(f.sees(f.P.get(c.id),f.P.get(g[0].id)));}
   const w=await watchers[i].wait('watch',m=>m.wm_scope?.instance_id===s.wm_scope.instance_id);
   assert.equal(w.wm_scope.role,'spectator');assert.ok(f.sees(f.P.get(watchers[i].id),f.P.get(g[0].id)));
  }
  assert.equal(f.sees(f.P.get(a.id),f.P.get(b.id)),false);
  assert.equal(f.sees(f.P.get(watchers[0].id),f.P.get(watchers[1].id)),false);
  assert.equal(f.wmService.matchFor(f.P.get(a.id),sa.wm_scope.map_id),sa.match);
  a.ws.send(JSON.stringify({t:'wm',op:'match_context'}));await until(()=>a.messages.find(m=>m.t==='wm'&&m.op==='match_context'&&m.scope?.instance_id===sa.wm_scope.instance_id));
  const input={seq:1,dx:1,dy:0,match:sa.match,round:sa.round,wm_match_instance:sb.wm_scope.instance_id};
  a.send('move',input);await a.wait('error',m=>m.code==='instance');
  f.advance(100);await delay(30);assert.notEqual(a.last('state').players.find(r=>r.id===a.id).ack,1);
  watchers[0].send('move',{...input,wm_match_instance:sa.wm_scope.instance_id});await watchers[0].wait('error',m=>m.code==='instance');
  a.send('move',{...input,wm_match_instance:sa.wm_scope.instance_id});await delay(25);
  for(let i=0;i<4;i++){f.advance(50);await delay(10);}
  await a.wait('state',m=>m.players.some(r=>r.id===a.id&&r.ack===1));
  const originalId=a.id,account=f.P.get(a.id).acc;
  {
   const closed=once(a.ws,'close');a.ws.terminate();await closed;await until(()=>!f.P.has(originalId));
   f.advance(100);
   const stranger=await f.connect(mode);stranger.send('resume',{instance_id:sa.wm_scope.instance_id});await stranger.wait('error',m=>m.code==='resume_missing');
   a=await f.connect(mode,account);a.send('resume',{instance_id:sb.wm_scope.instance_id});await a.wait('error',m=>m.code==='resume_missing');
   a.send('resume',{instance_id:sa.wm_scope.instance_id});
   const resumed=await a.wait('state',m=>m.wm_scope?.instance_id===sa.wm_scope.instance_id&&m.players.some(r=>r.id===a.id));
   assert.ok(!resumed.players.some(r=>r.id===originalId));
   assert.equal(f.sees(f.P.get(a.id),f.P.get(b.id)),false);
   console.log('WM_RESUME_OK',mode);
  }
  const old=f.P.get(a.id);a.send('leave' ,{version:2});await a.wait('end');
  assert.equal(f.wmMatchScopes.context(old),null);assert.equal(old.x,6704+originalId);
  assert.equal(f.wmMatchScopes.context(f.P.get(b.id)).instance_id,sb.wm_scope.instance_id);
  console.log('WM_MATCH_OK',mode,sa.wm_scope.instance_id,sb.wm_scope.instance_id);
 }finally{await f.close();}
});
test('room pagination covers all rooms and searches across pages',()=>{
 const rooms=new Map(Array.from({length:130},(_,i)=>[i+1,{id:i+1,name:'Room '+(i+1)}])),pages=new Map(),ids=[];
 for(let page=0;page<6;page++){WM.pageRequest(pages,1,{page});const r=WM.roomPage(rooms,pages,1,x=>x);assert.equal(r.total,130);assert.ok(r.rooms.length<=24);ids.push(...r.rooms.map(x=>x.id));}
 assert.equal(new Set(ids).size,130);WM.pageRequest(pages,1,{page:0,query:'Room 129'});assert.deepEqual(WM.roomPage(rooms,pages,1,x=>x).rooms,[rooms.get(129)]);
});
