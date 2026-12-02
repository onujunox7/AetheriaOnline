'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),os=require('node:os');
const {once}=require('node:events'),{spawn}=require('node:child_process'),{WebSocket,WebSocketServer}=require('ws');
test('Godot native room creation, host start and leave through production football and CTF routing',{timeout:45000},async()=>{
 const source=fs.readFileSync(path.join(__dirname,'server.js'),'utf8');
 const start=source.indexOf("  ws.on('message', d => {"),end=source.indexOf("  ws.on('close',",start);
 assert.ok(start>=0&&end>start);
 const players=new Map(), server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
 const send=(ws,m)=>{if(ws.readyState===1)ws.send(typeof m==='string'?m:JSON.stringify(m));};
 let now=100000,id=0;
 const opts={players,send,authorized:p=>p.allowed,viewPlayer:p=>({id:p.id,nm:p.nm,b:19,h:36,s:.6,an:p.an,hp:p.hp,hm:p.hm}),now:()=>now};
 const football=require('./football')(opts),ctf=require('./capture-flag')({...opts,eligible:p=>!football.has(p)});
 const basketball={has:()=>false,sees:()=>false};
 server.on('connection',ws=>{
  const pid=++id,p={id:pid,ws,ok:1,allowed:true,hp:60,hm:60,x:6704+pid,y:17104,nm:'Player '+pid,an:'Idle_Down'};
  players.set(pid,p);vm.runInNewContext(source.slice(start,end),{ws,p,id:pid,P:players,football,ctf,basketball,SPAR_QUEUE:[],sendTo:send,Date,console});
  ws.on('close',()=>{football.disconnect(pid);ctf.disconnect(pid);players.delete(pid);});
  send(ws,{t:'id',id:pid,v:3});
 });
 const bots=[];
 async function bot(game){
  const ws=new WebSocket('ws://127.0.0.1:'+server.address().port);bots.push(ws);
  let joined=false;
  ws.on('message',raw=>{const m=JSON.parse(raw);if(m.t===game&&m.op==='lobby'&&!joined){const room=m.rooms.find(r=>r.name==='Native secret'&&r.status==='waiting');if(room){joined=true;ws.send(JSON.stringify({t:game,op:'join',version:2,room:room.id,team:1,password:'abc'}));}}});
  await once(ws,'open');ws.send(JSON.stringify({t:game,op:'get',version:2}));return ws;
 }
 const timer=setInterval(()=>{now+=250;football.tick();ctf.tick();for(const [i,ws] of bots.entries())if(ws.readyState===1&&now%1000===0)ws.send(JSON.stringify({t:i?'ctf':'football',op:'get',version:2}));},50);
 const report=fs.mkdtempSync(path.join(os.tmpdir(),'aetheria-rooms-'));let child;
 try{
  await bot('football');await bot('ctf');
  child=spawn('C:/Users/Junior/Downloads/Godot_v4.7.2-stable_win64.exe/Godot_v4.7.2-stable_win64.exe',
   ['--headless','--path',path.resolve(__dirname,'../../../Aetheriav1/graal-godot'),'res://tests/other_rooms_network_check.tscn','--quit-after','2400','--','--fixture=ws://127.0.0.1:'+server.address().port],
   {windowsHide:true,env:{...process.env,APPDATA:path.join(report,'appdata'),LOCALAPPDATA:path.join(report,'localappdata')}});
  let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
  const timeout=setTimeout(()=>child.kill(),38000);
  const [code]=await once(child,'exit');clearTimeout(timeout);
  assert.equal(code,0,output);assert.match(output,/OTHER_ROOMS_NETWORK checks=14 failures=0/);assert.doesNotMatch(output,/SCRIPT ERROR|Parse Error/);
  console.log(output.match(/OTHER_ROOMS_NETWORK[^\r\n]+/)[0]);
 }finally{
  clearInterval(timer);if(child&&child.exitCode===null)child.kill();
  for(const ws of bots)ws.terminate();for(const ws of server.clients)ws.terminate();await new Promise(r=>server.close(r));
 }
});
