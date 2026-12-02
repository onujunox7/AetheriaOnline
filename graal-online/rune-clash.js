'use strict';
// Rune Clash: modo competitivo instanciado. O servidor e a autoridade sobre movimento, habilidades,
// recargas, vida, pontuacao, objetivos, respawn e resultado. Padrao identico ao capture-flag.js.
// Convencao de isolamento: enquanto o jogador esta na fila/partida, p.ctfQueued/p.ctf valem como a
// flag generica "minigame instanciado" que o server.js ja respeita (ocupado, visibilidade, posicao).
const DEFAULT_CONFIG = require('./rune-clash-config.json');
const FORWARD = [{x:0,y:-1},{x:-1,y:0},{x:0,y:1},{x:1,y:0}];
const FACES = ['Up','Left','Down','Right'];
const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
const dist = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
const faceOf = (x,y) => Math.abs(x)>=Math.abs(y) ? (x<0?1:3) : (y<0?0:2);

function rectHit(pt,o,r){
 const nx=clamp(pt.x,o.x,o.x+o.w),ny=clamp(pt.y,o.y,o.y+o.h);
 return (pt.x-nx)**2+(pt.y-ny)**2<r*r-1e-8;
}
function solidAt(arena,pt,r){
 if(!Number.isFinite(pt.x)||!Number.isFinite(pt.y))return true;
 if(pt.x<r||pt.y<r||pt.x>arena.w-r||pt.y>arena.h-r)return true;
 return arena.obstacles.some(o=>rectHit(pt,o,r));
}

module.exports = function createRuneClash({players,send,authorized,viewPlayer=p=>({id:p.id,nm:p.nm}),eligible=()=>true,
 identity=p=>p.acc||p.id,now=Date.now,rng=Math.random,onResult=null,config=DEFAULT_CONFIG}){
 const C=config,Q=C.queue,PL=C.player,STEP=C.tick_ms,DT=STEP/1000;
 const queue=new Map(),matches=new Map(),members=new Map(),rates=new Map(),pidToUid=new Map(),waits=[];
 let nextId=1;

 const live=p=>!!p&&players.get(p.id)===p&&p.ws.readyState===1&&authorized(p);
 const emit=(p,m)=>{if(p?.ws.readyState===1)send(p.ws,{t:'rc',...m});};
 const error=(p,code,message)=>emit(p,{op:'error',code,message});
 const enabledRunes=()=>Object.keys(C.runes).filter(k=>C.runes[k].enabled);
 const canJoin=(p,queued=false)=>live(p)&&eligible(p)&&p.ok&&!p.hid&&!p.in&&!p.spar&&!p.sparPending&&!p.football&&!p.fishing&&!p.mt&&!p.cy&&!p.ctf&&(queued||!p.ctfQueued)&&p.hp>0&&Number.isFinite(p.x)&&Number.isFinite(p.y);
 const capture=p=>({x:p.x,y:p.y,hp:p.hp,hm:p.hm,an:p.an,mt:p.mt,cy:p.cy});

 // ---------- fila ----------
 const eta=()=>waits.length>=3?Math.round(waits.reduce((a,b)=>a+b,0)/waits.length):null; // so com dados reais suficientes
 const bucketCount=q=>[...queue.values()].filter(o=>o.mode===q.mode&&o.size===q.size).length;
 const queuePacket=uid=>{const q=queue.get(uid);return {op:'queue',supported:1,joined:!!q,mode:q?.mode??null,size:q?.size??0,count:q?bucketCount(q):0,
  needed:q?q.size*2:0,min_start:q?2*Q.min_per_team:0,eta:eta(),modes:Object.entries(C.modes).filter(([,m])=>m.enabled).map(([id,m])=>({id,name:m.name,sizes:m.sizes})),
  runes:enabledRunes().map(id=>({id,name:C.runes[id].name,element:C.runes[id].element,desc:C.runes[id].desc})),ranked:!!C.ranked.enabled};};
 const broadcastQueue=()=>{for(const [uid,q] of queue)emit(players.get(q.pid),queuePacket(uid));};

 // ---------- geometria / movimento ----------
 const barrierAt=(match,pt,r)=>match.barriers.some(b=>Math.hypot(pt.x-b.x,pt.y-b.y)<b.r+r);
 function blockedFor(match,entry,pt){
  if(solidAt(match.arena,pt,PL.radius))return true;
  return !barrierAt(match,entry,PL.radius)&&barrierAt(match,pt,PL.radius); // dentro de barreira recem-criada pode sair
 }
 function move(match,entry,dx,dy){
  const steps=Math.max(1,Math.ceil(Math.max(Math.abs(dx),Math.abs(dy))/3));
  for(let i=0;i<steps;i++){
   const x=entry.x+dx/steps;if(!blockedFor(match,entry,{x,y:entry.y}))entry.x=x;
   const y=entry.y+dy/steps;if(!blockedFor(match,entry,{x:entry.x,y}))entry.y=y;
  }
 }
 const speedOf=(entry,t)=>PL.speed*(t<entry.slowUntil?entry.slowMul:1);
 const teamCrystals=match=>[0,1].map(team=>[...match.entries.values()].filter(e=>e.team===team&&e.hp>0).reduce((s,e)=>s+e.crystals,0));
 const fx=(match,m)=>{match.events.push(m);if(match.events.length>40)match.events.shift();};

 // ---------- partida ----------
 function spawn(match,entry){
  const list=match.arena.spawns[entry.team],slot=[...match.entries.values()].filter(e=>e.team===entry.team).findIndex(e=>e.uid===entry.uid);
  const s=list[(slot<0?0:slot)%list.length];
  Object.assign(entry,{x:s.x,y:s.y,hp:PL.hp,respawnAt:0,invUntil:now()+PL.spawn_invuln_ms,slowUntil:0,inputs:[],dir:{x:0,y:0},face:entry.team===0?3:1});
 }
 function state(match,forUid){
  const t=now(),goal=C.modes[match.mode].goal,counts=teamCrystals(match);
  return {op:'state',match:match.id,mode:match.mode,size:match.size,phase:match.phase,
   arena:{id:match.arena.id,name:match.arena.name,w:match.arena.w,h:match.arena.h,tileset:match.arena.tileset,obstacles:match.arena.obstacles},
   crystals_team:counts,goal,hold:match.hold?{team:match.hold.team,remaining:Math.max(0,match.hold.until-t)}:null,
   remaining:match.ends?Math.max(0,match.ends-t):0,wait:Math.max(0,match.until-t),winner:match.winner??-1,reason:match.reason||'',notice:match.notice||'',
   you:forUid?{uid:forUid,team:match.entries.get(forUid)?.team,rune:match.entries.get(forUid)?.rune,
    cd:{basic:Math.max(0,(match.entries.get(forUid)?.cd.basic||0)-t),special:Math.max(0,(match.entries.get(forUid)?.cd.special||0)-t)}}:undefined,
   players:[...match.entries.values()].map(e=>({...viewPlayer(players.get(e.pid)||{id:e.pid,nm:e.nm}),id:e.pid,team:e.team,rune:e.rune,x:Math.round(e.x*10)/10,y:Math.round(e.y*10)/10,
    hp:e.hp,hm:PL.hp,ack:e.ack,face:e.face,crystals:e.crystals,off:e.offline?1:0,inv:Math.max(0,e.invUntil-t),respawn:Math.max(0,e.respawnAt-t),
    an:(e.hp<=0?'Hurt_':t<e.castUntil?'Attack_':e.dir.x||e.dir.y?'Run_':'Idle_')+FACES[e.face]})),
   proj:match.proj.map(o=>({id:o.id,x:Math.round(o.x),y:Math.round(o.y),r:o.radius,team:o.team,el:o.el})),
   zones:match.zones.map(z=>({id:z.id,x:z.x,y:z.y,r:z.r,team:z.team,el:z.el,remaining:Math.max(0,z.until-t)})),
   barriers:match.barriers.map(b=>({id:b.id,x:b.x,y:b.y,r:b.r,team:b.team,el:b.el,remaining:Math.max(0,b.until-t)})),
   crystals:match.crystals.map(c=>({id:c.id,x:c.x,y:c.y,n:c.n})),events:match.events,results:match.results||undefined};
 }
 function snapshot(match){
  for(const e of match.entries.values()){const p=players.get(e.pid);if(p&&!e.offline){p.x=e.x;p.y=e.y;p.hp=e.hp;p.hm=PL.hp;}}
  for(const e of match.entries.values())if(!e.offline)emit(players.get(e.pid),state(match,e.uid));
  match.events=[];match.sent=now();
 }
 function restore(p,entry,reason,winner=-1){
  members.delete(entry.uid);pidToUid.delete(entry.pid);if(!p)return;
  Object.assign(p,entry.back,{ctf:null,ctfQueued:false});
  emit(p,{op:'end',reason,winner,team:entry.team,x:p.x,y:p.y});
 }
 function finish(match,reason,forced){
  if(match.phase==='finished')return;
  const counts=teamCrystals(match);
  match.phase='finished';match.reason=reason;match.until=now()+Q.results_ms;match.hold=null;
  if(reason==='hold')match.winner=match.holdTeam;
  else if(reason==='forfeit')match.winner=forced??-1;
  else match.winner=counts[0]===counts[1]?-1:counts[0]>counts[1]?0:1;
  for(const e of match.entries.values()){e.inputs=[];e.dir={x:0,y:0};}
  const S=C.scoring,R=C.rewards;
  const rows=[...match.entries.values()].map(e=>({uid:e.uid,id:e.pid,team:e.team,rune:e.rune,kills:e.kills,deaths:e.deaths,assists:e.assists,
   damage:Math.round(e.damage),crystals_collected:e.picked,
   score:e.kills*S.kill+e.assists*S.assist+e.picked*S.crystal+Math.floor(e.damage/S.damage_per_point)}));
  const pool=rows.filter(r=>match.winner<0||r.team===match.winner),mvp=pool.sort((a,b)=>b.score-a.score)[0];
  for(const r of rows){
   const outcome=match.winner<0?'draw':r.team===match.winner?'win':'loss';
   r.outcome=outcome;r.mvp=r===mvp;r.coins=R[outcome]+(r.mvp?R.mvp_bonus:0);r.coins_persisted=false;
  }
  match.results={match:match.id,mode:match.mode,arena:match.arena.id,reason,winner:match.winner,crystals_team:counts,duration_ms:now()-match.startedAt,players:rows};
  if(onResult)try{onResult(match.results);}catch(e){}
  snapshot(match);
 }
 function damage(match,target,amount,srcUid,t){
  if(target.hp<=0||t<target.invUntil)return;
  target.hp=Math.max(0,target.hp-amount);target.dmgBy.set(srcUid,t);
  const src=match.entries.get(srcUid);if(src)src.damage+=amount;
  fx(match,{k:'hit',x:target.x,y:target.y,id:target.pid});
  if(target.hp>0)return;
  target.deaths++;target.respawnAt=t+PL.respawn_ms;target.inputs=[];target.dir={x:0,y:0};
  if(target.crystals>0){match.crystals.push({id:match.nextEnt++,x:target.x,y:target.y,n:target.crystals});target.crystals=0;} // cristais caem no chao
  if(src&&src.team!==target.team)src.kills++;
  for(const [uid,at] of target.dmgBy){const a=match.entries.get(uid);if(a&&uid!==srcUid&&a.team!==target.team&&t-at<=C.scoring.assist_window_ms)a.assists++;}
  target.dmgBy.clear();fx(match,{k:'death',x:target.x,y:target.y,id:target.pid});
 }

 // ---------- habilidades (modulares: nova runa = novo JSON; novo tipo = nova entrada aqui) ----------
 const KINDS={
  projectile(match,e,ab,d,rune){match.proj.push({id:match.nextEnt++,team:e.team,owner:e.uid,x:e.x+d.x*12,y:e.y+d.y*12,vx:d.x*ab.speed,vy:d.y*ab.speed,
   left:ab.range,radius:ab.radius,damage:ab.damage,slow:ab.slow,push:ab.push,el:rune.element});},
  zone(match,e,ab,d,rune,t){const r=Math.min(ab.range,Math.hypot(d.x,d.y)*ab.range);
   const x=clamp(e.x+d.x*r,0,match.arena.w),y=clamp(e.y+d.y*r,0,match.arena.h);
   match.zones.push({id:match.nextEnt++,team:e.team,owner:e.uid,x,y,r:ab.radius,until:t+ab.duration_ms,next:t+ab.tick_ms,tick:ab.tick_ms,damage:ab.damage,el:rune.element});},
  wall(match,e,ab,d,rune,t){const cx=e.x+d.x*ab.range,cy=e.y+d.y*ab.range,px=-d.y,py=d.x;
   for(let i=0;i<ab.segments;i++){const o=(i-(ab.segments-1)/2)*ab.spacing,pt={x:cx+px*o,y:cy+py*o};
    if(solidAt(match.arena,pt,2))continue;
    match.barriers.push({id:match.nextEnt++,team:e.team,owner:e.uid,x:pt.x,y:pt.y,r:ab.radius,until:t+ab.duration_ms,el:rune.element});}},
  dash(match,e,ab,d){move(match,e,d.x*ab.distance,d.y*ab.distance);}
 };
 function cast(match,e,m,t){
  if(e.hp<=0||(m.slot!=='basic'&&m.slot!=='special'))return;
  const rune=C.runes[e.rune],ab=rune?.[m.slot];if(!ab||t<e.cd[m.slot])return;
  let ax=Number(m.ax),ay=Number(m.ay);if(!Number.isFinite(ax)||!Number.isFinite(ay)||Math.abs(ax)>1.5||Math.abs(ay)>1.5)return;
  const len=Math.hypot(ax,ay);if(len<.01){ax=FORWARD[e.face].x;ay=FORWARD[e.face].y;}else{ax/=len;ay/=len;}
  const kind=KINDS[ab.kind];if(!kind)return;
  e.cd[m.slot]=t+ab.cooldown_ms;e.castUntil=t+250;e.face=faceOf(ax,ay);e.lastInput=t;
  kind(match,e,ab,{x:ax,y:ay},rune,t);fx(match,{k:'cast',id:e.pid,rune:e.rune,slot:m.slot,x:e.x,y:e.y,ax,ay});
 }

 // ---------- simulacao ----------
 function step(match){
  const t=now(),mode=C.modes[match.mode];
  for(const e of match.entries.values()){
   const c=e.inputs.shift();e.dir={x:0,y:0};
   if(e.hp<=0){if(t>=e.respawnAt&&e.respawnAt)spawn(match,e);continue;}
   if(!c||e.offline)continue;
   e.ack=c.seq;e.dir={x:c.x,y:c.y};if(c.x||c.y)e.face=faceOf(c.x,c.y);
   const sp=speedOf(e,t);move(match,e,c.x*sp*DT,c.y*sp*DT);
  }
  match.proj=match.proj.filter(o=>{
   const dx=o.vx*DT,dy=o.vy*DT;o.x+=dx;o.y+=dy;o.left-=Math.hypot(dx,dy);
   if(o.left<=0||solidAt(match.arena,o,1))return false;
   if(barrierAt(match,o,0))return false;
   for(const e of match.entries.values()){
    if(e.team===o.team||e.hp<=0||t<e.invUntil||dist(e,o)>o.radius+PL.radius)continue;
    damage(match,e,o.damage,o.owner,t);
    if(o.slow){e.slowUntil=t+o.slow.ms;e.slowMul=o.slow.mul;}
    if(o.push){const l=Math.hypot(o.vx,o.vy)||1;move(match,e,o.vx/l*o.push,o.vy/l*o.push);}
    return false;
   }
   return true;
  });
  match.zones=match.zones.filter(z=>{
   if(t>=z.until)return false;
   if(t>=z.next){z.next+=z.tick;for(const e of match.entries.values())if(e.team!==z.team&&e.hp>0&&dist(e,z)<=z.r+PL.radius)damage(match,e,z.damage,z.owner,t);}
   return true;
  });
  match.barriers=match.barriers.filter(b=>t<b.until);
  // objetivo: Rune Collector
  if(t>=match.nextCrystal){
   match.nextCrystal=t+mode.crystal_spawn_ms;
   if(match.crystals.length<mode.crystal_max){
    const spots=match.arena.crystal_spots.filter(s=>!match.crystals.some(c=>dist(c,s)<8));
    if(spots.length){const s=spots[Math.floor(rng()*spots.length)];match.crystals.push({id:match.nextEnt++,x:s.x,y:s.y,n:1});}
   }
  }
  for(const e of match.entries.values()){
   if(e.hp<=0)continue;
   match.crystals=match.crystals.filter(c=>{if(dist(e,c)>mode.pickup_radius)return true;e.crystals+=c.n;e.picked+=c.n;fx(match,{k:'crystal',id:e.pid,x:c.x,y:c.y});return false;});
  }
  const counts=teamCrystals(match),lead=counts[0]===counts[1]?-1:counts[0]>counts[1]?0:1;
  if(lead>=0&&counts[lead]>=mode.goal){
   if(!match.hold||match.hold.team!==lead){match.hold={team:lead,until:t+mode.hold_ms};match.notice=(lead===0?'Azul':'Vermelho')+' segura '+mode.goal+' cristais!';}
   else if(t>=match.hold.until){match.holdTeam=lead;finish(match,'hold');}
  }else if(match.hold){match.hold=null;match.notice='Contagem interrompida!';}
 }
 function leave(uid,reason='left'){
  const q=queue.get(uid);
  if(q){queue.delete(uid);const p=players.get(q.pid);if(p)p.ctfQueued=false;broadcastQueue();emit(p,queuePacket(uid));}
  const match=matches.get(members.get(uid));if(!match)return;
  const entry=match.entries.get(uid);if(!entry)return;
  if(entry.crystals>0&&entry.hp>0)match.crystals.push({id:match.nextEnt++,x:entry.x,y:entry.y,n:entry.crystals});
  match.entries.delete(uid);restore(players.get(entry.pid),entry,reason);
  if(!match.entries.size){matches.delete(match.id);return;}
  if(match.phase!=='finished'&&![0,1].every(team=>[...match.entries.values()].some(e=>e.team===team)))finish(match,'forfeit',[...match.entries.values()][0].team);
  else if(match.phase!=='finished')snapshot(match);
 }
 function create(list){
  const id='rc-'+nextId++,mode=list[0].mode,size=list[0].size,pool=C.modes[mode].arenas.filter(a=>C.arenas[a]);
  const arenaId=pool[Math.floor(rng()*pool.length)],arena={id:arenaId,...C.arenas[arenaId]},t=now(),entries=new Map(),def=enabledRunes()[0];
  list.forEach((q,i)=>{
   const p=players.get(q.pid);waits.push(t-q.at);if(waits.length>10)waits.shift();
   entries.set(q.uid,{uid:q.uid,pid:q.pid,nm:p.nm,team:i%2,back:capture(p),rune:def,picked0:false,hp:PL.hp,x:0,y:0,face:i%2===0?3:1,seq:0,ack:0,inputs:[],dir:{x:0,y:0},
    lastInput:t,offline:false,offlineUntil:0,crystals:0,picked:0,kills:0,deaths:0,assists:0,damage:0,cd:{basic:0,special:0},castUntil:0,invUntil:0,
    respawnAt:0,slowUntil:0,slowMul:1,dmgBy:new Map()});
  });
  const match={id,mode,size,arena,entries,phase:'pick',until:t+Q.pick_ms,ends:0,stepped:t,sent:0,startedAt:t,events:[],proj:[],zones:[],barriers:[],crystals:[],nextEnt:1,
   nextCrystal:0,hold:null,holdTeam:-1,winner:-1,notice:''};
  matches.set(id,match);
  for(const e of entries.values()){
   const p=players.get(e.pid);queue.delete(e.uid);members.set(e.uid,id);pidToUid.set(e.pid,e.uid);
   p.ctf=id;p.ctfQueued=false;p.hm=PL.hp;p.hp=PL.hp;p.mt=0;p.cy=0;p.ac=0;spawn(match,e);p.x=e.x;p.y=e.y;
  }
  broadcastQueue();snapshot(match);
 }
 function tryStart(){
  const t=now(),groups=new Map();
  for(const q of queue.values()){const k=q.mode+':'+q.size;(groups.get(k)||groups.set(k,[]).get(k)).push(q);}
  for(const list of groups.values()){
   list.sort((a,b)=>a.at-b.at);const full=list[0].size*2;
   if(list.length>=full||(list.length>=2*Q.min_per_team&&t-list[0].at>=Q.fill_wait_ms))create(list.slice(0,full));
  }
 }
 function rebind(p,uid){
  const match=matches.get(members.get(uid)),entry=match?.entries.get(uid);if(!entry||!entry.offline||!live(p))return false;
  pidToUid.delete(entry.pid);entry.pid=p.id;entry.offline=false;entry.back=capture(p);entry.lastInput=now();pidToUid.set(p.id,uid);
  p.ctf=match.id;p.hm=PL.hp;p.hp=entry.hp;p.mt=0;p.cy=0;p.x=entry.x;p.y=entry.y;return true;
 }
 function handle(p,m){
  if(!live(p))return;
  const t=now(),uid=identity(p),rate=rates.get(uid)||{at:t,count:0};if(t-rate.at>=1000){rate.at=t;rate.count=0;}rates.set(uid,rate);if(++rate.count>40)return;
  if(m.op==='get'){
   rebind(p,uid);emit(p,queuePacket(uid));const match=matches.get(members.get(uid));if(match)emit(p,state(match,uid));return;
  }
  if(m.op==='leave'){leave(uid);return;}
  if(m.op==='join'){
   if(members.has(uid))return;
   const mode=C.modes[m.mode];if(!mode?.enabled)return error(p,'mode_disabled','Esse modo nao esta disponivel.');
   const size=m.size===undefined?mode.sizes[0]:m.size;if(!mode.sizes.includes(size))return error(p,'bad_size','Tamanho de equipe invalido.');
   if(m.ranked)return error(p,'ranked_unavailable','Partidas ranqueadas ainda nao estao disponiveis.');
   if(!queue.has(uid)&&!canJoin(p))return error(p,'busy','Saia de outros modos, montarias e interiores antes de entrar.');
   queue.set(uid,{uid,pid:p.id,mode:m.mode,size,at:queue.get(uid)?.at||t});p.ctfQueued=true;broadcastQueue();tryStart();return;
  }
  const match=matches.get(members.get(uid)),entry=match?.entries.get(uid);if(!entry)return;
  if(m.op==='pick'){
   if(match.phase!=='pick'||!enabledRunes().includes(m.rune))return;entry.rune=m.rune;entry.picked0=true;
   if([...match.entries.values()].every(e=>e.picked0)){match.until=Math.min(match.until,t+500);}snapshot(match);return;
  }
  if(match.phase!=='playing')return;
  if(m.op==='move'){
   if(!Number.isSafeInteger(m.seq)||m.seq<=entry.seq||m.seq>2147483647||!Number.isFinite(m.dx)||!Number.isFinite(m.dy)||Math.abs(m.dx)>1||Math.abs(m.dy)>1||entry.inputs.length>=8)return;
   const l=Math.max(1,Math.hypot(m.dx,m.dy));entry.seq=m.seq;entry.lastInput=t;entry.inputs.push({seq:m.seq,x:m.dx/l,y:m.dy/l});
  }else if(m.op==='cast')cast(match,entry,m,t);
 }
 function tick(){
  const t=now();
  for(const [uid,q] of [...queue]){if(!canJoin(players.get(q.pid),true))leave(uid,'unavailable');}
  tryStart();
  for(const match of [...matches.values()]){
   for(const [uid,e] of [...match.entries]){
    if(live(players.get(e.pid))){if(match.phase==='playing'&&e.hp>0&&t-e.lastInput>=Q.afk_ms)leave(uid,'afk');continue;}
    if(!e.offline){e.offline=true;e.offlineUntil=t+Q.reconnect_ms;e.inputs=[];e.dir={x:0,y:0};}
    else if(t>=e.offlineUntil){const off=match.entries.get(uid);if(off){match.entries.delete(uid);members.delete(uid);pidToUid.delete(e.pid);if(!match.entries.size){matches.delete(match.id);break;}
     if(match.phase!=='finished'&&![0,1].every(team=>[...match.entries.values()].some(x=>x.team===team)))finish(match,'forfeit',[...match.entries.values()][0].team);}}
   }
   if(!matches.has(match.id))continue;
   if(match.phase==='pick'&&t>=match.until){match.phase='countdown';match.until=t+Q.countdown_ms;snapshot(match);}
   else if(match.phase==='countdown'&&t>=match.until){match.phase='playing';match.ends=t+C.modes[match.mode].duration_ms;match.stepped=t;match.nextCrystal=t;
    for(const e of match.entries.values())e.lastInput=t;}
   if(match.phase==='playing'){
    let steps=Math.min(4,Math.floor((t-match.stepped)/STEP));while(steps-->0&&match.phase==='playing'){match.stepped+=STEP;step(match);}
    if(t-match.stepped>200)match.stepped=t;
    if(match.phase==='playing'&&t>=match.ends)finish(match,'time');
   }else match.stepped=t;
   if(match.phase==='finished'&&t>=match.until){for(const e of match.entries.values())restore(players.get(e.pid),e,match.reason,match.winner);matches.delete(match.id);continue;}
   if(t-match.sent>=C.snapshot_ms)snapshot(match);
  }
 }
 // desconexao: jogador na fila sai; em partida a entidade fica "offline" ate reconnect_ms e o estado real do jogador volta ja.
 function disconnect(pid){
  const uid=pidToUid.get(pid)??[...queue.values()].find(q=>q.pid===pid)?.uid;if(uid===undefined)return;
  if(queue.has(uid)){leave(uid,'disconnect');rates.delete(uid);return;}
  const match=matches.get(members.get(uid)),entry=match?.entries.get(uid);if(!entry)return;
  const p=players.get(pid);if(p)Object.assign(p,entry.back,{ctf:null,ctfQueued:false});
  entry.offline=true;entry.offlineUntil=now()+Q.reconnect_ms;entry.inputs=[];entry.dir={x:0,y:0};
 }
 return {handle,tick,disconnect,has:p=>!!p&&(queue.has(identity(p))||members.has(identity(p))),inspect:()=>({matches,queue,members})};
};
module.exports.CONFIG=DEFAULT_CONFIG;
module.exports.isBlocked=(arenaId,pt,config=DEFAULT_CONFIG)=>solidAt(config.arenas[arenaId],pt,config.player.radius);
