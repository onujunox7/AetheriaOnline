'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),os=require('node:os');
const {once}=require('node:events'),{spawn}=require('node:child_process'),{WebSocket}=require('ws');
const {createFixture,waitFor}=require('./dungeon_fixture');
const manifest=require('./map-collision').load(),version=manifest.version,wrong='0'.repeat(64);
const guard=require('./map-version');
test('bundle and collision export agree, edits or base changes alter version',()=>{
 const doc=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../../../Aetheriav1/graal-godot/data/map_bundle.json'),'utf8'));
 const calc=(h,b)=>crypto.createHash('sha256').update(['aetheria-map-v1',h,...Object.keys(b).sort().map(k=>k+':'+b[k])].join('\n')).digest('hex');
 assert.equal(version,calc(doc.sha256,doc.base));assert.equal(manifest.hash,doc.sha256);
 assert.notEqual(version,calc(wrong,doc.base));assert.notEqual(version,calc(doc.sha256,{...doc.base,'world_solid.bin':wrong}));
 assert.equal(version,calc(doc.sha256,Object.fromEntries(Object.entries(doc.base).reverse())));
 assert.throws(()=>guard.create({mode:'enforce',version:''}),/manifest missing/);
});
test('version gate on real WebSockets and production message handler',{timeout:30000},async()=>{
 const f=await createFixture(undefined,'enforce','enforce');
 const clients=[];
 async function connect(q=''){
  const ws=new WebSocket('ws://127.0.0.1:'+f.port+'/'+q),messages=[];clients.push(ws);
  ws.on('message',raw=>messages.push(JSON.parse(raw)));await once(ws,'open');
  return {ws,messages,send:m=>ws.send(JSON.stringify(m))};
 }
 async function reject(c,early=true){
  const k=await waitFor(()=>c.messages.find(m=>m.code==='map_version'));
  assert.match(k.r,/Atualize o jogo/);assert.equal(k.required_map,version);
  if(early)assert.ok(!c.messages.some(m=>m.t==='id'));
  await waitFor(()=>c.ws.readyState===WebSocket.CLOSED);
 }
 const hello=v=>({t:'hi',uid:crypto.randomBytes(16).toString('hex'),economy:1,map_version:v});
 try{
  for(const q of ['', '?map_version='+wrong, '?map_version='+version+'&map_version='+version,'?map_version=not-a-hash']){
   const c=await connect(q);await reject(c);assert.equal(f.players.size,0);console.log('REJECTED',q||'missing');
  }
  const c=await connect('?map_version='+version);
  const id=(await waitFor(()=>c.messages.find(m=>m.t==='id'))).id;
  c.send(hello(version));
  c.send({t:'u',x:6704,y:17104,nm:'Version test',an:'Idle_Down',hp:60,hm:60,lv:1});
  await waitFor(()=>f.players.get(id)?.nm==='Version test');assert.ok(f.players.get(id).mapVersionReady);
  const pre=await connect('?map_version='+version);await waitFor(()=>pre.messages.find(m=>m.t==='id'));
  pre.send({t:'u',x:6704,y:17104,nm:'Blocked before hello'});await reject(pre,false);
  const bad=await connect('?map_version='+version);await waitFor(()=>bad.messages.find(m=>m.t==='id'));
  bad.send(hello(wrong));await reject(bad,false);
  c.send(hello(wrong));await reject(c,false);
  console.log('VERSION_GATE_OK matching, missing, old, malformed, duplicate, no hello, wrong hello, revalidation');
 }finally{for(const c of clients)c.terminate();await f.close();}
});
test('audit allows legacy clients while enforce blocks them',()=>{
 const packets=[],logs=[],ws={readyState:1,close(){}};
 const a=guard.create({mode:'audit',version,send:(_,m)=>packets.push(m),log:m=>logs.push(m)});
 assert.equal(a.acceptConnection(ws,{url:'/'}),true);
 assert.equal(a.acceptPacket({ws},{t:'u'}),true);assert.equal(packets.length,0);assert.equal(logs.length,1);
});
test('native Godot sends the version and receives update-required notice',{timeout:45000},async()=>{
 const f=await createFixture(undefined,'enforce','enforce');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'aetheria-map-version-native-'));
 const log=path.join(dir,'native.log');
 const godot='C:/Users/Junior/Downloads/Godot_v4.7.2-stable_win64.exe/Godot_v4.7.2-stable_win64.exe';
 try{
  const child=spawn(godot,['--headless','--path',path.resolve(__dirname,'../../../Aetheriav1/graal-godot'),'--log-file',log,'--quit-after','4000','res://tests/map_version_native_check.tscn'],{windowsHide:true,env:{...process.env,APPDATA:dir,LOCALAPPDATA:dir,VERSION_TEST_PORT:String(f.port),VERSION_TEST_HASH:version},stdio:'ignore'});
  const timer=setTimeout(()=>child.kill(),35000);
  const [code]=await once(child,'exit');clearTimeout(timer);
  const output=fs.readFileSync(log,'utf8');assert.equal(code,0,output);assert.match(output,/MAP_VERSION_NATIVE_OK/);assert.doesNotMatch(output,/SCRIPT ERROR|Parse Error/);
  console.log(output.slice(-1200));
 }finally{await f.close();fs.rmSync(dir,{recursive:true,force:true});}
});
