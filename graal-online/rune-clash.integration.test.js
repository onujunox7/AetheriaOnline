'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {once}=require('node:events'),{spawn}=require('node:child_process'),{WebSocket,WebSocketServer}=require('ws');
const create=require('./rune-clash');
async function until(fn,timeout=8000){const end=Date.now()+timeout;while(Date.now()<end){if(fn())return;await new Promise(r=>setTimeout(r,10));}throw Error('timeout');}
async function fixture(native=false){
 const text=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
 const start=text.indexOf("  ws.on('message', d => {"),end=text.indexOf("  ws.on('close',",start);
 assert.ok(start>=0&&end>start);
 const players=new Map(),clients=[];let idSeq=1;
 const wss=new WebSocketServer({host:'127.0.0.1',port:0});await once(wss,'listening');
 const sendTo=(ws,m)=>{if(ws.readyState===1)ws.send(JSON.stringify(m));};
 const config=structuredClone(create.CONFIG);
 Object.assign(config.queue,{pick_ms:native?12000:2000,countdown_ms:500,afk_ms:60000});
 const runeClash=create({players,send:sendTo,authorized:p=>p.allowed,config});
 const timer=setInterval(()=>runeClash.tick(),50);
 wss.on('connection',ws=>{
  const id=idSeq++;const p={id,ws,ok:1,allowed:true,acc:'fixture-'+id,hp:67,hm:80,x:6500+id,y:17060,nm:'P'+id,an:'Idle_Down'};players.set(id,p);
  vm.runInNewContext(text.slice(start,end),{ws,p,id,P:players,runeClash,sendTo,Date,console,dungeon:{handle(){}}});
  ws.on('close',()=>{runeClash.disconnect(id);players.delete(id)});
  sendTo(ws,{t:'id',id,v:3,rune_clash:1});
 });
 return {players,runeClash,port:wss.address().port,async connect(){
  const ws=new WebSocket('ws://127.0.0.1:'+wss.address().port),messages=[];clients.push(ws);
  ws.on('message',raw=>messages.push(JSON.parse(raw)));await once(ws,'open');await until(()=>messages.some(m=>m.t==='id'));
  return {ws,id:messages.find(m=>m.t==='id').id,last:op=>messages.findLast(m=>m.t==='rc'&&m.op===op),send:(op,fields={})=>ws.send(JSON.stringify({t:'rc',op,...fields}))};
 },async close(){clearInterval(timer);for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));}};
}
test('six real sockets: isolated server-owned match, forged world updates rejected, restore on leave',{timeout:20000},async()=>{
 const f=await fixture();try{
  const clients=[];for(let i=0;i<6;i++)clients.push(await f.connect());
  for(const c of clients)c.send('join',{mode:'collector',size:3});
  await until(()=>clients.every(c=>c.last('state')?.phase==='playing'));
  const c=clients[0],p=f.players.get(c.id),x=p.x;
  c.ws.send(JSON.stringify({t:'u',x:999999,y:999999,hp:99999,hm:99999}));await new Promise(r=>setTimeout(r,100));
  assert.equal(p.x,x);assert.equal(p.hm,100);
  c.send('move',{seq:1,dx:1,dy:0});await until(()=>c.last('state')?.players.find(e=>e.id===c.id)?.ack===1);
  assert.ok(p.x>x);
  c.send('leave');await until(()=>c.last('end'));
  assert.equal(p.x,6500+c.id);assert.equal(p.hp,67);assert.equal(p.hm,80);
 }finally{await f.close();}
});
test('native Godot client joins actual routing with five WebSocket peers, picks rune, moves, casts, returns',{timeout:120000},async()=>{
 const f=await fixture(true);let child,picks;
 try{
  const peers=[];for(let i=0;i<5;i++){const c=await f.connect();peers.push(c);c.send('join',{mode:'collector',size:3});await until(()=>c.last('queue')?.joined);}
   picks=setInterval(()=>{for(const peer of peers)if(peer.last('state')?.phase==='pick'&&!peer.picked){peer.picked=true;peer.send('pick',{rune:'ignis'});}},25);picks.unref();
  const report=process.env.RUNE_REPORT||fs.mkdtempSync(path.join(require('node:os').tmpdir(),'aetheria-rune-integration-'));fs.mkdirSync(report,{recursive:true});const out=fs.openSync(path.join(report,'native.log'),'w');
  child=spawn(process.env.WM_GODOT||'C:/Users/Junior/Downloads/Godot_v4.7.2-stable_win64.exe/Godot_v4.7.2-stable_win64.exe',
   ['--headless','--path',process.env.WM_PROJECT||path.resolve(__dirname,'../../../Aetheriav1/graal-godot'),'res://tests/rune_clash_network_check.tscn','--max-fps','60','--', '--fixture=ws://127.0.0.1:'+f.port],
   {windowsHide:true,stdio:['ignore',out,out],env:{...process.env,APPDATA:path.join(report,'native-appdata'),LOCALAPPDATA:path.join(report,'native-localappdata')}});
  const timer=setTimeout(()=>child.kill(),105000);
  const code=await new Promise((resolve,reject)=>{child.on('exit',resolve);child.on('error',reject)});clearTimeout(timer);fs.closeSync(out);
  const log=fs.readFileSync(path.join(report,'native.log'),'utf8');
  assert.equal(code,0,log.slice(-4000));assert.match(log,/RUNE_CLASH_NATIVE checks=\d+ failures=0/);assert.doesNotMatch(log,/SCRIPT ERROR|Parse Error/);
  console.log(log.match(/RUNE_CLASH_NATIVE[^\r\n]+/)[0]);
 }finally{clearInterval(picks);if(child&&!child.killed&&child.exitCode===null)child.kill();await f.close();}
});