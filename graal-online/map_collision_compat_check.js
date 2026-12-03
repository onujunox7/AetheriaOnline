'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const collision=require('./map-collision'),{DEFAULT_TERRITORIES}=require('./territories');
const {createFixture,waitFor}=require('./dungeon_fixture');
const data=collision.load();
const bundle=JSON.parse(fs.readFileSync(path.join(__dirname,'../../../Aetheriav1/graal-godot/data/map_bundle.json'),'utf8'));
const cfg=JSON.parse(bundle.payload);
const P=(x,y,inside=false)=>({x,y,inside});
const home=P(6704,17104);
let pass=0,fail=0;
function verify(name,condition,detail=''){
 console.log((condition?'PASS':'FAIL')+' '+name+(detail?' | '+detail:''));
 condition?pass++:fail++;
}
const z=id=>data.zones.find(v=>v.id===id);
const spawn=id=>{const m=z(id),s=cfg.levels.places[id].spawn;return P(m.x+s[0]*8+4,m.y+s[1]*8+4,true)};
const at=(m,x,y)=>P(m.x+x*8+4,m.y+y*8+4,m.inside);
function wall(m){
 for(let y=1;y<m.h-1;y++)for(let x=1;x<m.w-2;x++){
  const i=y*m.w+x;if(m.solid[i]||!m.solid[i+1])continue;
  for(let gap=1;gap<=8&&x+gap+1<m.w;gap++){
   if(m.solid[i+gap+1])continue;
   const a=at(m,x,y),b=at(m,x+gap+1,y);
   if(!collision.blocked(m,a)&&!collision.blocked(m,b))return [a,b];
   break;
  }
 }
}
function freePair(m){
 for(let y=1;y<m.h-1;y++)for(let x=1;x<m.w-1;x++){
  const a=at(m,x,y),b=P(a.x+5,a.y+5,m.inside);
  if(!collision.blocked(m,a)&&!collision.blocked(m,b)&&collision.clear(m,a,b))return [a,b];
 }
}
function nearFree(m,p){
 for(let r=0;r<=96;r+=4)for(let dy=-r;dy<=r;dy+=4)for(let dx=-r;dx<=r;dx+=4){
  if(Math.max(Math.abs(dx),Math.abs(dy))!==r)continue;
  const q=P(p.x+dx,p.y+dy,p.inside);
  if(!collision.blocked(m,q))return q;
 }
}
async function run(){
 verify('map and collision version match',bundle.sha256===data.hash);
 for(const m of data.zones){
  const [a,b]=freePair(m);
  verify(m.id+': normal walking',collision.check(data,a,b).ok);
  const w=wall(m);
  verify(m.id+': crossing a real static wall rejected',w&&!collision.check(data,w[0],w[1]).ok);
 }
 for(const id of ['graal_world','zelda_online','place_790c2fe23458c59a']){
  const p=spawn(id),r=collision.check(data,home,p);
  verify(id+': official entry',r.ok,r.reason);
  if(r.ok){const entry=cfg.levels.places[id].entry;const back=entry.length===2?P(entry[0],entry[1]):home;verify(id+': return to main world',collision.check(data,p,back).ok);}
 }
 for(const d of cfg.doors){
  const center=(r,inside)=>P(Math.round(r[0]+r[2]/2),Math.round(r[1]+r[3]/2),inside);
  const a=center(d.A,false),b=center(d.B,true);
  verify(d.n+': enter',collision.check(data,a,b).ok);
  verify(d.n+': exit',collision.check(data,b,a).ok);
 }
 const sent=[],guard=collision.create({mode:'enforce',send:(_,m)=>sent.push(m),log:()=>{}});
 for(const d of DEFAULT_TERRITORIES){
  const player={id:1,ok:1,x:home.x,y:home.y,in:0,role:0,ws:{}};
  const land=collision.territoryLanding(data,d);verify(d.name+': authorized teleport',!!land&&guard.checkUpdate(player,{x:land[0],y:land[1]},false,true),String(land));
 }
 const player={id:1,ok:1,x:home.x,y:home.y,in:0,role:0,ws:{}};
 verify('respawn to original start',guard.checkUpdate(player,{x:home.x,y:home.y},false,true));
 const g=spawn('graal_world'),zelda=spawn('zelda_online');
 verify('world to world normal travel',guard.checkUpdate({...player,in:1,ix:g.x,iy:g.y},{in:1,ix:zelda.x,iy:zelda.y,x:home.x,y:home.y}));
 verify('unapproved return to arbitrary open location rejected',!guard.checkUpdate({...player,in:1,ix:g.x,iy:g.y},{x:5136+40,y:16928}));
 verify('invalid interior coordinate rejected',!guard.checkUpdate(player,{in:1,ix:900000,iy:900000,x:home.x,y:home.y}));
 const packet=(p,back=home)=>({in:p.inside?1:0,x:p.inside?back.x:p.x,y:p.inside?back.y:p.y,ix:p.x,iy:p.y});
 const event=spawn('place_790c2fe23458c59a'),eventEntry=cfg.levels.places.place_790c2fe23458c59a.entry;
 const em=packet(event);
 verify('Event entry accepted and return anchored to designated entrance',guard.checkUpdate(player,em)&&em.x===eventEntry[0]&&em.y===eventEntry[1]);
 verify('Event valid return accepted',guard.checkUpdate({...player,in:1,ix:event.x,iy:event.y,x:em.x,y:em.y},{x:em.x,y:em.y}));
 const spoof=packet(g,P(5136,16928));
 verify('forged return anchor ignored',guard.checkUpdate(player,spoof)&&spoof.x===home.x&&spoof.y===home.y);
 const far=P(g.x+100,g.y,true);
 verify('arbitrary destination in known world rejected',!guard.checkUpdate(player,packet(far)));
 for(const d of cfg.doors){
  const a=P(Math.round(d.A[0]+d.A[2]/2),Math.round(d.A[1]+d.A[3]/2)),b=P(Math.round(d.B[0]+d.B[2]/2),Math.round(d.B[1]+d.B[3]/2),true);
  const m=packet(b,a);
  verify(d.n+': authorized portal traversal',guard.checkUpdate({...player,x:a.x,y:a.y},m)&&m.x===a.x&&m.y===a.y);
  verify(d.n+': authorized exit',guard.checkUpdate({...player,in:1,ix:b.x,iy:b.y,x:a.x,y:a.y},packet(a)));
 }
 for(const meta of data.travel.filter(m=>m.menu&&m.special)){
  const m=packet(P(meta.spawn[0],meta.spawn[1],true));
  verify(meta.id+': known special map entry accepted',guard.checkUpdate(player,m));
 }
 // Exercise actual handler over real loopback WebSocket, not the public server.
 const f=await createFixture(undefined,'enforce');
 try{
  const peer=await f.connect(),state=f.players.get(peer.id);
  const send=(p,name)=>peer.ws.send(JSON.stringify({t:'u',x:p.inside?home.x:p.x,y:p.inside?home.y:p.y,...(p.inside?{in:1,ix:p.x,iy:p.y,ia:'Idle_Down'}:{}),nm:name,an:'Idle_Down',hp:300,hm:300,lv:1}));
  state.x=home.x;state.y=home.y;
  for(const [p,name] of [[g,'Enter Graal'],[zelda,'Enter Zelda'],[home,'Return home']]){
   send(p,name);await waitFor(()=>state.nm===name);
   verify('WebSocket '+name,!!state.in===p.inside&&(p.inside?state.ix===p.x&&state.iy===p.y:state.x===p.x&&state.y===p.y));
  }
  const [a,b]=freePair(z('world'));state.x=a.x;state.y=a.y;state.in=0;
  send(b,'Walking');await waitFor(()=>state.nm==='Walking');verify('WebSocket legitimate walk accepted',state.x===b.x&&state.y===b.y);
  const w=wall(z('world'));state.x=w[0].x;state.y=w[0].y;state.in=0;
  send(w[1],'Cross wall');await waitFor(()=>peer.messages.find(m=>m.t==='mc'));verify('WebSocket wall attempt preserves previous position',state.x===w[0].x&&state.y===w[0].y);
 }finally{await f.close()}
 console.log('COMPATIBILITY_RESULT pass='+pass+' fail='+fail);
 process.exitCode=fail?1:0;
}
run().catch(e=>{console.error(e);process.exitCode=2});
