'use strict';
const WMMatch=require('./world-match-scope');
// Rune Clash: modo competitivo instanciado. O servidor e a autoridade sobre movimento, habilidades,
// recargas, vida, pontuacao, objetivos, respawn e resultado. Padrao identico ao capture-flag.js.
// Convencao de isolamento: enquanto o jogador esta na fila/partida, p.ctfQueued/p.ctf valem como a
// flag generica "minigame instanciado" que o server.js ja respeita (ocupado, visibilidade, posicao).
const DEFAULT_CONFIG = require('./rune-clash-config.json');
const Objectives=require('./rune-clash-objectives');
const {randomUUID}=require('node:crypto');
const FORWARD = [{x:0,y:-1},{x:-1,y:0},{x:0,y:1},{x:1,y:0}];
const FACES = ['Up','Left','Down','Right'];
const WALK_FRONT=[4.5,3.5,-0.5],WALK_BACK=[4.5,2.5,0.5]; // GPlayer.HB_PS / HB_P
const clamp = (v,a,b) => Math.max(a,Math.min(b,v));
const dist = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
const faceOf = (x,y) => Math.abs(x)>=Math.abs(y) ? (x<0?1:3) : (y<0?0:2);

function rectHit(pt,o,r){
 const nx=clamp(pt.x,o.x,o.x+o.w),ny=clamp(pt.y,o.y,o.y+o.h);
 return (pt.x-nx)**2+(pt.y-ny)**2<r*r-1e-8;
}
function inWater(arena,p){return (arena.water||[]).some(o=>p.x>=o.x&&p.x<o.x+o.w&&p.y>=o.y&&p.y<o.y+o.h);}
function walkBlocked(arena,p,hb){
 if(!Number.isFinite(p.x)||!Number.isFinite(p.y))return true;
 const left=p.x-hb[0],right=p.x+hb[0],top=p.y-hb[2]-hb[1],bottom=p.y-hb[2]+hb[1];
 if(left<0||top<0||right>=arena.w||bottom>=arena.h)return true;
 return arena.obstacles.some(o=>right>=o.x&&left<o.x+o.w&&bottom>=o.y&&top<o.y+o.h);
}
function solidAt(arena,pt,r){
 if(!Number.isFinite(pt.x)||!Number.isFinite(pt.y))return true;
 if(pt.x<r||pt.y<r||pt.x>arena.w-r||pt.y>arena.h-r)return true;
 return arena.obstacles.some(o=>rectHit(pt,o,r));
}

module.exports = function createRuneClash({players,send,authorized,viewPlayer=p=>({id:p.id,nm:p.nm}),eligible=()=>true,
 identity=p=>p.acc||p.id,sendLooks=()=>{},canEnterInterior=()=>false,now=Date.now,rng=Math.random,onResult=null,progression=null,config=DEFAULT_CONFIG}){
 const C=config,Q=C.queue,PL=C.player,STEP=C.tick_ms,DT=STEP/1000,E=C.energy||{max:100,damage:1,crystal:8};
 const queue=new Map(),matches=new Map(),members=new Map(),rates=new Map(),pidToUid=new Map(),waits=[];
 let lastRateSweep=0,tickCount=0,lastTickMs=0,maxTickMs=0;

 const live=p=>!!p&&players.get(p.id)===p&&p.ws.readyState===1&&authorized(p);
 const emit=(p,m)=>{if(p?.ws.readyState===1)send(p.ws,{t:'rc',...m});};
 const error=(p,code,message)=>emit(p,{op:'error',code,message});
 const enabledRunes=()=>Object.keys(C.runes).filter(k=>C.runes[k].enabled);
 const canJoin=(p,queued=false)=>live(p)&&eligible(p)&&p.ok&&!p.hid&&!p.bl&&(!p.in||canEnterInterior(p))&&!p.spar&&!p.sparPending&&!p.football&&!p.fishing&&!p.mt&&!p.cy&&!p.ctf&&(queued||!p.ctfQueued)&&p.hp>0&&Number.isFinite(p.x)&&Number.isFinite(p.y);
 const capture=p=>({x:p.x,y:p.y,hp:p.hp,hm:p.hm,an:p.an,mt:p.mt,cy:p.cy,ac:p.ac,in:p.in,ix:p.ix,iy:p.iy,ia:p.ia,il:p.il});

 // ---------- fila ----------
 const eta=()=>waits.length>=3?Math.round(waits.reduce((a,b)=>a+b,0)/waits.length):null; // so com dados reais suficientes
 const bucketCount=q=>[...queue.values()].filter(o=>o.mode===q.mode&&o.size===q.size&&o.ranked===q.ranked).length;
 const queuePacket=uid=>{const q=queue.get(uid);return {op:'queue',supported:1,joined:!!q,mode:q?.mode??null,size:q?.size??0,count:q?bucketCount(q):0,
  needed:q?q.size*2:0,min_start:q?2*Q.min_per_team:0,eta:eta(),modes:Object.entries(C.modes).filter(([,m])=>m.enabled).map(([id,m])=>({id,name:m.name,sizes:m.sizes})),
  runes:enabledRunes().map(id=>({id,name:C.runes[id].name,element:C.runes[id].element,desc:C.runes[id].desc})),ranked:!!C.ranked.enabled&&!!progression?.ready,progression:!!progression?.ready,bot_duel:true};};
 const broadcastQueue=()=>{for(const [uid,q] of queue)emit(players.get(q.pid),queuePacket(uid));};

 // ---------- geometria / movimento ----------
 const barrierAt=(match,pt,r)=>match.barriers.some(b=>Math.hypot(pt.x-b.x,pt.y-b.y)<b.r+r);
 function blockedFor(match,entry,pt,hb=entry.face!==0&&!walkBlocked(match.arena,entry,WALK_FRONT)?WALK_FRONT:WALK_BACK){
  if(walkBlocked(match.arena,pt,hb))return true;
  return !barrierAt(match,entry,PL.radius)&&barrierAt(match,pt,PL.radius); // dentro de barreira recem-criada pode sair
 }
 function move(match,entry,dx,dy,onStep=null){
  const hb=entry.face!==0&&!walkBlocked(match.arena,entry,WALK_FRONT)?WALK_FRONT:WALK_BACK;
  const steps=Math.max(1,Math.ceil(Math.hypot(dx,dy)/2.5));
  for(let i=0;i<steps;i++){
   const sx=dx/steps,sy=dy/steps;
   const x=entry.x+sx,okx=!blockedFor(match,entry,{x,y:entry.y},hb);if(okx)entry.x=x;
   const y=entry.y+sy,oky=!blockedFor(match,entry,{x:entry.x,y},hb);if(oky)entry.y=y;
   if((sx!==0&&sy===0&&!okx)||(sy!==0&&sx===0&&!oky)){
    const length=Math.hypot(sx,sy),side={x:-sy/length,y:sx/length},target={x:entry.x+sx,y:entry.y+sy};let sign=0;
    for(let distance=1;distance<=12;distance++){
     const plus=!blockedFor(match,entry,{x:target.x+side.x*distance,y:target.y+side.y*distance},hb);
     const minus=!blockedFor(match,entry,{x:target.x-side.x*distance,y:target.y-side.y*distance},hb);
     if(plus&&minus)break;
     if(plus||minus){sign=plus?1:-1;break;}
    }
    if(sign){
     const advance=length*0.70710678,next={x:entry.x+side.x*sign*advance,y:entry.y+side.y*sign*advance};
     if(!blockedFor(match,entry,next,hb)){
      Object.assign(entry,next);
      const forward={x:next.x+sx/length*advance,y:next.y+sy/length*advance};
      if(!blockedFor(match,entry,forward,hb))Object.assign(entry,forward);
     }
    }
   }
   if(onStep)onStep(entry);
  }
 }
 const speedOf=(entry,t)=>t<(entry.lockUntil||0)?0:PL.speed*(t<entry.slowUntil?entry.slowMul:1);
 const teamCrystals=match=>[0,1].map(team=>[...match.entries.values()].filter(e=>e.team===team&&e.hp>0).reduce((s,e)=>s+e.crystals,0));
 const fx=(match,m)=>{match.events.push(m);if(match.events.length>40)match.events.shift();};

 // ---------- partida ----------
 function spawn(match,entry){
  const list=match.arena.spawns[entry.team],slot=[...match.entries.values()].filter(e=>e.team===entry.team).findIndex(e=>e.uid===entry.uid);
  const s=list[(slot<0?0:slot)%list.length];
  Object.assign(entry,{x:s.x,y:s.y,hp:PL.hp,respawnAt:0,invUntil:now()+PL.spawn_invuln_ms,slowUntil:0,lockUntil:0,lockKind:"",guardUntil:0,buffUntil:0,inputs:[],moveAt:-Infinity,moveCommand:null,dir:{x:0,y:0},face:entry.team===0?3:1});
 }
 function state(match,forUid){
  const t=now(),goal=C.modes[match.mode].goal,counts=teamCrystals(match);
  return {op:'state',match:match.id,mode:match.mode,size:match.size,ranked:match.ranked,practice:match.practice,bot_duel:match.botDuel,dummies:match.dummies,phase:match.phase,
   movement:{profile:'zelda',speed:PL.speed,diagonal:PL.diagonal_multiplier||1.2,radius:PL.radius,step_ms:STEP},arena:{id:match.arena.id,name:match.arena.name,w:match.arena.w,h:match.arena.h,tileset:match.arena.tileset,layout:match.arena.layout||"",obstacles:match.arena.obstacles,water:match.arena.water||[]},
   crystals_team:counts,score:match.mode==="collector"?counts:match.score.map(Math.floor),objective: Objectives.packet(match),mode_name:C.modes[match.mode].name,goal,hold:match.hold?{team:match.hold.team,remaining:Math.max(0,match.hold.until-t)}:null,
   remaining:match.ends?Math.max(0,match.ends-t):0,wait:Math.max(0,match.until-t),winner:match.winner??-1,reason:match.reason||'',notice:match.notice||'',
   you:forUid?{team:match.entries.get(forUid)?.team,rune:match.entries.get(forUid)?.rune,
    energy:Math.round(match.entries.get(forUid)?.energy||0),energy_max:E.max,cd:{basic:Math.max(0,(match.entries.get(forUid)?.cd.basic||0)-t),special:Math.max(0,(match.entries.get(forUid)?.cd.special||0)-t),ultimate:Math.max(0,(match.entries.get(forUid)?.cd.ultimate||0)-t)}}:undefined,
   players:[...match.entries.values()].map(e=>({...viewPlayer(players.get(e.pid)||{id:e.pid,nm:e.nm}),id:e.pid,bot:!!e.bot,team:e.team,rune:e.rune,cosmetic:e.cosmetic||"",x:Math.round(e.x*10)/10,y:Math.round(e.y*10)/10,
    hp:e.hp,hm:PL.hp,locked:Math.max(0,(e.lockUntil||0)-t),lockKind:e.lockKind,guard:Math.max(0,(e.guardUntil||0)-t),buff:Math.max(0,(e.buffUntil||0)-t),ack:e.ack,face:e.face,move_speed:speedOf(e,t),swimming:inWater(match.arena,e),crystals:e.crystals,off:e.offline?1:0,inv:Math.max(0,e.invUntil-t),respawn:Math.max(0,e.respawnAt-t),
    an:(e.hp<=0?'Hurt_':t<e.castUntil?'Attack_':e.dir.x||e.dir.y?'Run_':'Idle_')+FACES[e.face]})),
   clones:match.clones.map(({id,team,x,y,hp,ownerPid,face,attackUntil})=>({id,team,x,y,hp,owner:ownerPid,face,attack:Math.max(0,(attackUntil||0)-t)})),proj:match.proj.map(o=>({id:o.id,x:Math.round(o.x),y:Math.round(o.y),r:o.radius,team:o.team,el:o.el})),
   zones:match.zones.map(z=>({id:z.id,x:z.x,y:z.y,r:z.r,team:z.team,el:z.el,kind:z.kind,remaining:Math.max(0,z.until-t)})),
   barriers:match.barriers.map(b=>({id:b.id,x:b.x,y:b.y,r:b.r,team:b.team,el:b.el,kind:b.kind,remaining:Math.max(0,b.until-t)})),
   crystals:match.crystals.map(c=>({id:c.id,x:c.x,y:c.y,n:c.n})),events:match.events,results:match.results?{...match.results,players:match.results.players.map(({uid,...row})=>row)}:undefined};
 }
 function snapshot(match){
  for(const e of match.entries.values()){const p=players.get(e.pid);if(p&&!e.offline){p.x=e.x;p.y=e.y;p.hp=e.hp;p.hm=PL.hp;}}
  for(const e of match.entries.values())if(!e.offline&&!e.bot)emit(players.get(e.pid),WMMatch.packet('rc',match,state(match,e.uid)));
  if(match.private&&!match.botDuel&&!match.practice)lobby.snapshot(match,WMMatch.packet('rc',match,{...state(match,null),field:{x:0,y:0,w:match.arena.w,h:match.arena.h}},'spectator'));match.events=[];match.sent=now();
 }
 function restore(p,entry,reason,winner=-1){
  members.delete(entry.uid);pidToUid.delete(entry.pid);rates.delete(entry.uid);if(!p)return;
  Object.assign(p,entry.back,{ctf:null,ctfQueued:false});
  emit(p,{op:'end',reason,winner,team:entry.team,x:p.x,y:p.y});
 }
 function finish(match,reason,forced){
  if(match.phase==='finished')return;
  const counts=match.mode==='collector'?teamCrystals(match):match.score;
  match.phase='finished';match.reason=reason;match.until=now()+Q.results_ms;match.hold=null;
  if(reason==='hold')match.winner=match.holdTeam;
  else if(reason==='forfeit'||reason==='objective'||reason==='admin_cancel')match.winner=forced??-1;
  else match.winner=counts[0]===counts[1]?-1:counts[0]>counts[1]?0:1;
  for(const e of match.entries.values()){e.inputs=[];e.moveAt=-Infinity;e.moveCommand=null;e.dir={x:0,y:0};}
  const S=C.scoring,R=C.rewards;
  const rows=[...match.entries.values(),...match.departed].map(e=>({uid:e.uid,id:e.pid,team:e.team,rune:e.rune,kills:e.kills,deaths:e.deaths,assists:e.assists,
   damage:Math.round(e.damage),crystals_collected:e.picked,objective_points:Math.round(e.objectivePoints),abandoned:!!e.abandoned,
   score:e.kills*S.kill+e.assists*S.assist+e.picked*S.crystal+Math.floor(e.damage/S.damage_per_point)+Math.floor(e.objectivePoints*10)}));
  const pool=rows.filter(r=>!r.abandoned&&(match.winner<0||r.team===match.winner)),mvp=pool.sort((a,b)=>b.score-a.score)[0];
  for(const r of rows){
   const outcome=r.abandoned?'loss':match.winner<0?'draw':r.team===match.winner?'win':'loss';
   r.outcome=outcome;r.mvp=r===mvp;r.coins=r.abandoned||match.private||reason==="admin_cancel"?0:R[outcome]+(r.mvp?R.mvp_bonus:0);r.coins_persisted=false;
  }
  match.results={match:match.id,result_id:match.result_id,ranked:match.ranked,mode:match.mode,arena:match.arena.id,reason,winner:match.winner,crystals_team:counts,duration_ms:now()-match.startedAt,players:rows};
  if(onResult&&!match.botDuel)try{onResult(match.results);}catch(e){}
  if(progression?.ready&&!match.private&&reason!=="admin_cancel"){
   const result=match.results;
   Promise.resolve().then(()=>progression.record(result)).then(receipts=>{
    const by=new Map(receipts.map(r=>[String(r.account_id),r]));
    for(const row of result.players){const r=by.get(String(row.uid));if(r){row.coins_persisted=true;row.coins=r.coins;row.rating_delta=r.rating_delta;}}
    if(matches.has(match.id))snapshot(match);
   }).catch(()=>{result.persistence_error=true;});
  }
  snapshot(match);
 }
 function damage(match,target,amount,srcUid,t){
  if(target.hp<=0||t<target.invUntil)return;
  if(t<(target.guardUntil||0))amount=Math.max(1,Math.round(amount*(1-(target.guardReduction||0))));
  const dealt=Math.min(target.hp,amount);target.hp=Math.max(0,target.hp-amount);target.dmgBy.set(srcUid,t);
  const src=match.entries.get(srcUid);if(src){src.damage+=dealt;src.energy=Math.min(E.max,src.energy+dealt*E.damage);}
  fx(match,{k:'hit',x:target.x,y:target.y,id:target.pid});
  if(target.hp>0)return;
  target.buffUntil=0;target.guardUntil=0;target.lockUntil=0;target.lockKind="";target.deaths++;target.respawnAt=t+PL.respawn_ms;target.inputs=[];target.moveAt=-Infinity;target.moveCommand=null;target.dir={x:0,y:0};
  if(target.crystals>0){match.crystals.push({id:match.nextEnt++,x:target.x,y:target.y,n:target.crystals});target.crystals=0;} // cristais caem no chao
  if(src&&src.team!==target.team)src.kills++;
  for(const [uid,at] of target.dmgBy){const a=match.entries.get(uid);if(a&&uid!==srcUid&&a.team!==target.team&&t-at<=C.scoring.assist_window_ms)a.assists++;}
  Objectives.kill(match,C.modes[match.mode],src,target,t);target.dmgBy.clear();fx(match,{k:'death',x:target.x,y:target.y,id:target.pid});
 }

 // ---------- habilidades (modulares: nova runa = novo JSON; novo tipo = nova entrada aqui) ----------
 const KINDS={
  projectile(match,e,ab,d,rune){match.proj.push({id:match.nextEnt++,team:e.team,owner:e.uid,x:e.x+d.x*12,y:e.y+d.y*12,vx:d.x*ab.speed,vy:d.y*ab.speed,
   left:ab.range,radius:ab.radius,damage:ab.damage,slow:ab.slow,push:ab.push,el:rune.element});},
  zone(match,e,ab,d,rune,t){const r=Math.min(ab.range,Math.hypot(d.x,d.y)*ab.range);
   const x=clamp(e.x+d.x*r,0,match.arena.w),y=clamp(e.y+d.y*r,0,match.arena.h);
   match.zones.push({id:match.nextEnt++,team:e.team,owner:e.uid,x,y,r:ab.radius,until:t+ab.duration_ms,next:t+(ab.first_ms??ab.tick_ms),tick:ab.tick_ms,damage:ab.damage,slow:ab.slow,pull:ab.pull,pullSpeed:ab.pull_speed,freeze:ab.freeze_ms,stun:ab.stun_ms,stunEvery:ab.stun_every,pulses:0,affected:new Set(),el:rune.element,kind:ab.tag});},
  wall(match,e,ab,d,rune,t){const cx=e.x+d.x*ab.range,cy=e.y+d.y*ab.range,px=-d.y,py=d.x;
   for(let i=0;i<ab.segments;i++){const o=(i-(ab.segments-1)/2)*ab.spacing,pt={x:cx+px*o,y:cy+py*o};
    if(solidAt(match.arena,pt,2))continue;
    match.barriers.push({id:match.nextEnt++,team:e.team,owner:e.uid,x:pt.x,y:pt.y,r:ab.radius,until:t+ab.duration_ms,el:rune.element});}},
  dash(match,e,ab,d,rune,t){
   const hit=new Set();
   const strike=pt=>{
    for(const target of match.entries.values()){
     if(hit.has(target.uid)||target.team===e.team||target.hp<=0||target.offline||t<target.invUntil||dist(target,pt)>PL.radius*2+2)continue;
     const mid={x:(target.x+pt.x)/2,y:(target.y+pt.y)/2};
     if(solidAt(match.arena,mid,2)||barrierAt(match,mid,1))continue;
     hit.add(target.uid);damage(match,target,ab.damage||0,e.uid,t);
    }
   };
   move(match,e,d.x*ab.distance,d.y*ab.distance,strike);
  },
  frost_guard(match,e,ab,d,rune,t){e.guardUntil=t+ab.duration_ms;e.guardReduction=ab.reduction;},
  quake(match,e,ab,d,rune,t){
   const x=clamp(e.x+d.x*ab.range,0,match.arena.w),y=clamp(e.y+d.y*ab.range,0,match.arena.h);
   match.zones.push({id:match.nextEnt++,team:e.team,owner:e.uid,x,y,r:ab.radius,until:t+ab.duration_ms,next:t+250,tick:ab.tick_ms,damage:ab.damage,slow:ab.slow,el:rune.element,kind:'quake'});
  },
  blessing(match,e,ab,d,rune,t){
   for(const ally of match.entries.values())if(ally.team===e.team&&ally.hp>0&&!ally.offline&&dist(ally,e)<=ab.radius){
    ally.buffUntil=Math.max(ally.buffUntil||0,t+ab.duration_ms);ally.buffMultiplier=ab.multiplier;
   }
  },
  clone(match,e,ab,d,rune,t){
   const living=match.clones.filter(c=>c.owner===e.uid&&c.hp>0);
   for(const side of [-1,1].filter(side=>!living.some(c=>c.side===side)).slice(0,Math.max(0,Math.min(2,ab.count||2)-living.length))){
    const pt={x:e.x+d.x*ab.distance-d.y*side*18,y:e.y+d.y*ab.distance+d.x*side*18};
    if(solidAt(match.arena,pt,PL.radius)||barrierAt(match,pt,PL.radius)){pt.x=e.x;pt.y=e.y;}
    match.clones.push({id:match.nextEnt++,team:e.team,owner:e.uid,ownerPid:e.pid,side,x:pt.x,y:pt.y,hp:ab.hp,speed:ab.speed,damage:ab.damage,attackMs:ab.attack_ms,attackRange:ab.attack_range,aggro:ab.aggro,nextAttack:t+350,face:e.face,attackUntil:0});
   }
  },
  heal(match,e,ab,d,rune,t){
   for(const ally of match.entries.values())if(ally.team===e.team&&ally.hp>0&&!ally.offline&&dist(ally,e)<=ab.radius){
    const amount=Math.min(PL.hp-ally.hp,ab.heal);ally.hp+=amount;e.objectivePoints+=amount/10;fx(match,{k:'heal',id:ally.pid,x:ally.x,y:ally.y});
   }
  },
  sanctuary(match,e,ab,d,rune,t){
   match.zones.push({id:match.nextEnt++,team:e.team,owner:e.uid,x:e.x,y:e.y,r:ab.radius,until:t+ab.duration_ms,next:t,tick:ab.tick_ms,heal:ab.heal,el:rune.element,kind:"sanctuary"});
  },
  fortress(match,e,ab,d,rune,t){
   for(let i=0;i<ab.segments;i++){const a=i*Math.PI*2/ab.segments;
    const pt={x:e.x+Math.cos(a)*ab.ring,y:e.y+Math.sin(a)*ab.ring};
    match.barriers.push({id:match.nextEnt++,team:e.team,owner:e.uid,x:pt.x,y:pt.y,r:ab.radius,until:t+ab.duration_ms,el:rune.element,kind:'fortress'});}
   match.zones.push({id:match.nextEnt++,team:e.team,owner:e.uid,x:e.x,y:e.y,r:ab.damage_radius,inner:ab.inner_radius,until:t+ab.duration_ms,next:t+ab.first_ms,tick:ab.tick_ms,damage:ab.damage,el:rune.element,kind:'fortress'});

  }
 };
 function cast(match,e,m,t){
  if(e.hp<=0||t<(e.lockUntil||0)||!['basic','special','ultimate'].includes(m.slot))return;
  const rune=C.runes[e.rune],ab=rune?.[m.slot];if(!ab||t<e.cd[m.slot]||(m.slot==='ultimate'&&e.energy<E.max))return;
  let ax=Number(m.ax),ay=Number(m.ay);if(!Number.isFinite(ax)||!Number.isFinite(ay)||Math.abs(ax)>1.5||Math.abs(ay)>1.5)return;
  const len=Math.hypot(ax,ay);if(len<.01){ax=FORWARD[e.face].x;ay=FORWARD[e.face].y;}else{ax/=len;ay/=len;}
  const kind=KINDS[ab.kind];if(!kind)return;
  if(ab.kind==='clone'&&match.clones.filter(c=>c.owner===e.uid&&c.hp>0).length>=Math.min(2,ab.count||2))return;
  if(m.slot==='ultimate')e.energy=0;e.cd[m.slot]=t+ab.cooldown_ms;e.castUntil=t+250;e.face=faceOf(ax,ay);e.lastInput=t;
  const power=t<(e.buffUntil||0)&&ab.damage?{...ab,damage:Math.round(ab.damage*e.buffMultiplier)}:ab;
  const origin={x:e.x,y:e.y};kind(match,e,power,{x:ax,y:ay},rune,t);fx(match,{k:'cast',id:e.pid,rune:e.rune,slot:m.slot,x:e.x,y:e.y,fromX:origin.x,fromY:origin.y,ax,ay});
 }

 // Bot is a local arena entity, never an account or world socket.
 function botInput(m,e,t){
  if(e.hp<=0)return null;
  const enemy=[...m.entries.values()].find(x=>!x.bot&&!x.offline&&x.hp>0);
  const nearest=list=>list.reduce((a,b)=>!a||dist(e,b)<dist(e,a)?b:a,null);
  let target=enemy||{x:m.arena.w/2,y:m.arena.h/2};
  const o=m.objective;
  if(m.mode==='collector')target=nearest(m.crystals)||target;
  else if(m.mode==='payload')target=o;
  else if(m.mode==='portal_control')target=nearest(o.portals.filter(p=>p.owner!==e.team))||nearest(o.portals)||target;
  else if(m.mode==='guardian_clash')target=nearest(o.orbs)||o.guardians[1-e.team];
  else if(m.mode==='crown_clash')target=o.carrier===e.uid?{x:m.arena.w-125,y:m.arena.h/2}:o;
  let dx=target.x-e.x,dy=target.y-e.y,dl=Math.hypot(dx,dy);
  if(target===enemy&&dl<110){dx=-dx;dy=-dy;}
  if(target!==enemy&&dl<16){dx=0;dy=0;}
  // Sidestep nearby incoming magic and avoid hostile zones.
  const incoming=m.proj.find(p=>p.team!==e.team&&dist(e,p)<65&&(e.x-p.x)*p.vx+(e.y-p.y)*p.vy>0);
  if(incoming){dx=-incoming.vy;dy=incoming.vx;}
  const zone=m.zones.find(z=>z.team!==e.team&&!z.heal&&dist(e,z)<z.r+15);
  if(zone){dx=e.x-zone.x;dy=e.y-zone.y;}
  if(enemy&&t>=(e.botThink||0)){
   e.botThink=t+250;
   const range=dist(e,enemy),ax=enemy.x-e.x,ay=enemy.y-e.y,len=Math.hypot(ax,ay)||1;
   if(range<230&&t>=e.cd.basic)cast(m,e,{slot:'basic',ax:ax/len,ay:ay/len},t);
   if(range<185&&t>=e.cd.special)cast(m,e,{slot:'special',ax:ax/len,ay:ay/len},t);
   if(range<220&&e.energy>=E.max&&t>=e.cd.ultimate)cast(m,e,{slot:'ultimate',ax:ax/len,ay:ay/len},t);
  }
  const l=Math.hypot(dx,dy);if(l<.01)return {seq:++e.seq,x:0,y:0};
  const angle=Math.atan2(dy,dx);
  // Simple obstacle steering with stable side preference.
  for(const turn of [0,.55,-.55,1.1,-1.1,1.57,-1.57,2.35,-2.35,Math.PI]){
   const a=angle+turn,x=Math.cos(a),y=Math.sin(a);
   if(!blockedFor(m,e,{x:e.x+x*18,y:e.y+y*18}))return {seq:++e.seq,x:x*.82,y:y*.82};
  }
  return {seq:++e.seq,x:0,y:0};
 }
 // ---------- simulacao ----------
 function step(match){
  const t=now(),mode=C.modes[match.mode];
  for(const e of match.entries.values()){
   const c=e.bot?botInput(match,e,t):(e.inputs.length?e.inputs.pop():(t-(e.moveAt??-Infinity)<=150?e.moveCommand:null));e.inputs.length=0;e.dir={x:0,y:0};
   if(e.hp<=0){if(t>=e.respawnAt&&e.respawnAt)spawn(match,e);continue;}
   if(!c||e.offline)continue;
   if(t<(e.lockUntil||0)){e.ack=c.seq;continue;}
    e.ack=c.seq;e.dir={x:c.x,y:c.y};
    if(c.x||c.y){
     const fx=c.analog&&Math.abs(c.x)<Math.abs(c.y)*0.4142?0:c.x,fy=c.analog&&Math.abs(c.y)<Math.abs(c.x)*0.4142?0:c.y;
     e.face=!e.bot&&fx&&fy?(fx<0?(fy>0?2:1):3):faceOf(fx,fy);
    }
    const diagonal=!e.bot&&!c.analog&&c.x!==0&&c.y!==0?PL.diagonal_multiplier||1.2:1;const sp=speedOf(e,t)*diagonal*(inWater(match.arena,e)?0.72:1);move(match,e,c.x*sp*DT,c.y*sp*DT);
  }
  match.proj=match.proj.filter(o=>{
   const dx=o.vx*DT,dy=o.vy*DT;o.x+=dx;o.y+=dy;o.left-=Math.hypot(dx,dy);
   if(o.left<=0||solidAt(match.arena,o,1))return false;
   if(barrierAt(match,o,0))return false;for(const d of match.dummies){if(dist(d,o)>o.radius+12)continue;const dealt=Math.min(d.hp,o.damage);d.hp-=dealt;const owner=match.entries.get(o.owner);if(owner)owner.energy=Math.min(E.max,owner.energy+dealt*E.damage);fx(match,{k:"hit",x:d.x,y:d.y});if(d.hp<=0)d.hp=100;return false;}const hit=match.clones.findIndex(c=>c.team!==o.team&&dist(c,o)<=o.radius+PL.radius);if(hit>=0){const c=match.clones[hit];c.hp-=o.damage;if(c.hp<=0)match.clones.splice(hit,1);return false;}
   for(const e of match.entries.values()){
    if(e.team===o.team||e.hp<=0||t<e.invUntil||dist(e,o)>o.radius+PL.radius)continue;
    damage(match,e,o.damage,o.owner,t);
    if(o.slow){e.slowUntil=t+o.slow.ms;e.slowMul=o.slow.mul;}
    if(o.push){const l=Math.hypot(o.vx,o.vy)||1;move(match,e,o.vx/l*o.push,o.vy/l*o.push);}
    return false;
   }
   return true;
  });
  match.clones=match.clones.filter(c=>{
   const owner=match.entries.get(c.owner);
   if(c.hp<=0||!owner)return false;
   c.ownerPid=owner.pid;
   // Survive the summoner's defeat and temporary disconnection; pause until the owner returns.
   if(owner.hp<=0||owner.offline)return true;
   let target=null,best=c.aggro;
   for(const e of match.entries.values()){
    if(e.team===c.team||e.hp<=0||e.offline||t<e.invUntil)continue;
    const distance=dist(c,e);if(distance<best&&dist(owner,e)<c.aggro*1.5){target=e;best=distance;}
   }
   if(!target&&match.practice){for(const e of match.dummies){const distance=dist(c,e);if(distance<best){target=e;best=distance;}}}
   if(!target){
    const dx=owner.x-c.x,dy=owner.y-c.y,len=Math.hypot(dx,dy);
    if(len>45){const advance=Math.min(c.speed*DT,len-40);c.face=faceOf(dx,dy);move(match,c,dx/len*advance,dy/len*advance);}
    return true;
   }
   const dx=target.x-c.x,dy=target.y-c.y,len=Math.hypot(dx,dy)||1;c.face=faceOf(dx,dy);
   if(len>c.attackRange){const advance=Math.min(c.speed*DT,len-c.attackRange+1);move(match,c,dx/len*advance,dy/len*advance);}
   if(dist(c,target)<=c.attackRange&&t>=c.nextAttack){
    const mid={x:(c.x+target.x)/2,y:(c.y+target.y)/2};
    if(!solidAt(match.arena,mid,2)&&!barrierAt(match,mid,1)){
     c.nextAttack=t+c.attackMs;c.attackUntil=t+250;
     if(target.dmgBy)damage(match,target,c.damage,c.owner,t);else{target.hp-=c.damage;if(target.hp<=0)target.hp=100;}
    }
   }
   return true;
  });
  match.zones=match.zones.filter(z=>{
   if(t>=z.until)return false;
   if(z.pullSpeed)for(const e of match.entries.values()){
    if(e.team===z.team||e.hp<=0||e.offline||t<e.invUntil||dist(e,z)>z.r+PL.radius)continue;
    const dx=z.x-e.x,dy=z.y-e.y,l=Math.hypot(dx,dy);
    if(l>1){const amount=Math.min(l,z.pullSpeed*DT);move(match,e,dx/l*amount,dy/l*amount);}
   }
   if(t>=z.next){z.next+=z.tick;z.pulses=(z.pulses||0)+1;
    for(const e of match.entries.values()){
     const distance=dist(e,z);
     if(e.hp<=0||e.offline||distance>z.r+PL.radius||(z.inner&&distance<z.inner))continue;
     if(z.heal){if(e.team===z.team){const amount=Math.min(PL.hp-e.hp,z.heal);e.hp+=amount;const owner=match.entries.get(z.owner);if(owner)owner.objectivePoints+=amount/10;if(amount>0)fx(match,{k:'heal',id:e.pid,x:e.x,y:e.y,rune:'lux'});}continue;}
     if(e.team===z.team||t<e.invUntil)continue;
     damage(match,e,z.damage,z.owner,t);
     if(e.hp<=0)continue;
     if(z.slow){e.slowUntil=Math.max(e.slowUntil||0,t+z.slow.ms);e.slowMul=z.slow.mul;}
     let lock=0,kind='';
     if(z.freeze&&!z.affected.has(e.uid)){z.affected.add(e.uid);lock=z.freeze;kind='ice';}
     if(z.stun&&(z.pulses-1)%z.stunEvery===0){lock=z.stun;kind='wind';}
     if(lock&&t+lock>(e.lockUntil||0)){e.lockUntil=t+lock;e.lockKind=kind;e.dir={x:0,y:0};}
     if(z.pull){const dx=z.x-e.x,dy=z.y-e.y,l=Math.hypot(dx,dy);if(l>1)move(match,e,dx/l*Math.min(l,z.pull),dy/l*Math.min(l,z.pull));}
    }
   }
   return true;
  });
  match.barriers=match.barriers.filter(b=>t<b.until);
  if(match.practice)return;if(match.mode!=='collector'){Objectives.tick(match,mode,t,(reason,winner)=>finish(match,reason,winner),DT);return;}
  // objetivo: Rune Collector
  if(t>=match.nextCrystal){
   match.nextCrystal=t+mode.crystal_spawn_ms;
   if(match.crystals.length<mode.crystal_max){
    const spots=match.arena.crystal_spots.filter(s=>!match.crystals.some(c=>dist(c,s)<8));
    if(spots.length){const s=spots[Math.floor(rng()*spots.length)];match.crystals.push({id:match.nextEnt++,x:s.x,y:s.y,n:1});}
   }
  }
  for(const e of match.entries.values()){
   if(e.hp<=0||e.offline)continue;
   match.crystals=match.crystals.filter(c=>{if(dist(e,c)>mode.pickup_radius)return true;e.crystals+=c.n;e.picked+=c.n;e.energy=Math.min(E.max,e.energy+c.n*E.crystal);fx(match,{k:'crystal',id:e.pid,x:c.x,y:c.y});return false;});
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
  Objectives.drop(match,entry,now());match.entries.delete(uid);match.clones=match.clones.filter(c=>c.owner!==uid);restore(players.get(entry.pid),entry,reason);
  if(match.phase==="playing"){entry.abandoned=true;match.departed.push(entry);}if(![...match.entries.values()].some(e=>!e.bot)){matches.delete(match.id);return;}
  if(match.phase!=='finished'&&![0,1].every(team=>[...match.entries.values()].some(e=>e.team===team)))finish(match,'forfeit',[...match.entries.values()][0].team);
  else if(match.phase!=='finished')snapshot(match);
 }
 function create(list,room=null){
  const id=WMMatch.newMatchId('rc'),mode=list[0].mode,size=list[0].size,ranked=!!list[0].ranked,pool=room?.practice?['floresta-perdida']:C.modes[mode].arenas.filter(a=>C.arenas[a]);
  const arenaId=pool[Math.floor(rng()*pool.length)],arena={id:arenaId,...C.arenas[arenaId]},t=now(),entries=new Map(),def=enabledRunes()[0];
  if(ranked)list.sort((a,b)=>(b.rating||900)-(a.rating||900));list.forEach((q,i)=>{
   const p=q.bot?{nm:"Bot de treino"}:players.get(q.pid);if(!q.bot&&!room){waits.push(t-q.at);if(waits.length>10)waits.shift();}
   entries.set(q.uid,{uid:q.uid,pid:q.pid,bot:!!q.bot,nm:p.nm,cosmetic:q.cosmetic||"",team:q.team??(ranked?[0,1,1,0][i%4]:i%2),back:q.bot?{}:capture(p),rune:q.bot?(C.runes.ignis?.enabled?"ignis":def):def,picked0:!!q.bot,hp:PL.hp,x:0,y:0,face:i%2===0?3:1,seq:0,ack:0,inputs:[],dir:{x:0,y:0},
    lastInput:t,offline:false,offlineUntil:0,crystals:0,picked:0,kills:0,deaths:0,assists:0,damage:0,objectivePoints:0,energy:0,cd:{basic:0,special:0,ultimate:0},castUntil:0,invUntil:0,
    respawnAt:0,slowUntil:0,slowMul:1,dmgBy:new Map()});
  });
  const match={id,wmGeometry:WMMatch.nativeMap('rc',{x:0,y:0,w:arena.w,h:arena.h},arena.id),result_id:randomUUID(),mode,size,ranked,private:!!room,practice:!!room?.practice,botDuel:!!room?.botDuel,duration:room?room.duration*1000:C.modes[mode].duration_ms,arena,entries,departed:[],phase:'pick',until:t+Q.pick_ms,ends:0,stepped:t,sent:0,startedAt:t,events:[],proj:[],zones:[],barriers:[],clones:[],crystals:[],nextEnt:1,
   nextCrystal:0,hold:null,holdTeam:-1,winner:-1,notice:''};
  Objectives.init(match,C.modes[mode],t);match.dummies=match.practice?[{id:1,x:560,y:384,hp:100},{id:2,x:640,y:300,hp:100},{id:3,x:720,y:384,hp:100}]:[];matches.set(id,match);
  for(const e of entries.values()){
   if(e.bot){spawn(match,e);continue;}const p=players.get(e.pid);queue.delete(e.uid);members.set(e.uid,id);pidToUid.set(e.pid,e.uid);
   p.ctf=id;p.ctfQueued=false;p.in=0;p.il=null;p.hm=PL.hp;p.hp=PL.hp;p.mt=0;p.cy=0;p.ac=0;spawn(match,e);p.x=e.x;p.y=e.y;
  }
  broadcastQueue();for(const a of match.entries.values())for(const b of match.entries.values()){if(a===b||a.bot||b.bot)continue;const viewer=players.get(a.pid),other=players.get(b.pid);if(viewer&&other)sendLooks(viewer,other);}snapshot(match);return match;
 }
 function tryStart(){
  const t=now(),groups=new Map();
  for(const q of queue.values()){const k=q.mode+':'+q.size+':'+Number(!!q.ranked);(groups.get(k)||groups.set(k,[]).get(k)).push(q);}
  for(const list of groups.values()){
   list.sort((a,b)=>a.at-b.at);const full=list[0].size*2;
   if(list.length>=full||(Q.min_per_team<3&&list.length>=2*Q.min_per_team&&t-list[0].at>=Q.fill_wait_ms))create(list.slice(0,full));
  }
 }
 function rebind(p,uid){
  const match=matches.get(members.get(uid)),entry=match?.entries.get(uid);if(!entry||!entry.offline||entry.offlineUntil<=now()||match.phase==='finished'||!canJoin(p,true)||p.wmState)return false;
  const oldId=entry.pid;pidToUid.delete(oldId);entry.pid=p.id;entry.offline=false;entry.offlineUntil=0;lobby.rebind(match,oldId,p.id);entry.inputs=[];entry.moveAt=-Infinity;entry.moveCommand=null;entry.ack=entry.seq;entry.lastInput=now();pidToUid.set(p.id,uid);
  p.ctf=match.id;p.in=0;p.il=null;p.hm=PL.hp;p.hp=entry.hp;p.mt=0;p.cy=0;p.x=entry.x;p.y=entry.y;for(const e of match.entries.values()){if(e===entry||e.bot||e.offline)continue;const other=players.get(e.pid);if(other){sendLooks(p,other);sendLooks(other,p);}}return true;
 }
 function handle(p,m){
  if(!live(p)||p.wmState||(!['admin_cancel','admin_get','admin_start'].includes(m.op)&&!WMMatch.accepts('rc',matches.get(members.get(identity(p)))||lobby.watchedMatch(p),m)))return;
  const t=now(),uid=identity(p),rate=rates.get(uid)||{at:t,count:0};if(t-rate.at>=1000){rate.at=t;rate.count=0;}rates.set(uid,rate);if(++rate.count>40)return;
  if(['profile','history','ranking','statistics','buy','equip'].includes(m.op)){
   if(!progression?.ready)return error(p,'progression_unavailable','Progressão ainda não disponível.');
   const allowed=()=>live(p)&&identity(p)===uid;
   const action=async()=>{
    let data;
    if(m.op==='profile'||m.op==='buy'||m.op==='equip'){
     if((m.op==='buy'||m.op==='equip')&&members.has(uid))throw Error('busy');
     data=m.op==='buy'?await progression.buy(uid,String(m.key||''),allowed):m.op==='equip'?await progression.equip(uid,String(m.key||''),allowed):await progression.profile(uid);
     if(allowed())p.rcProfile=data;
    }else data=await progression[m.op==='ranking'?'leaderboard':m.op](uid);
    if(allowed())emit(p,{op:m.op==='buy'||m.op==='equip'?'profile':m.op,data});
   };
   action().catch(()=>{if(allowed())error(p,'progression_error','Não foi possível concluir a operação de progressão.');});return;
  }
  if(m.op==='resume'){
   const match=matches.get(members.get(uid));
   if(!match||m.instance_id!==WMMatch.scope('rc',match).instance_id||!rebind(p,uid))return error(p,'resume_missing','Reserva de partida indisponivel.');
   emit(p,WMMatch.packet('rc',match,state(match,uid)));return;
  }
  if(m.version===2){
   if(m.op==='leave'&&members.has(uid)){lobby.handle(p,m);leave(uid);return;}
   if(lobby.handle(p,m))return;
  }
  if(m.op==='admin_get'||m.op==='admin_cancel'||m.op==='admin_start'){
   if((p.role|0)<1)return error(p,'forbidden','Acesso restrito.');
   if(m.op==='admin_cancel'){
    const match=matches.get(String(m.match||''));
    if(match&&match.phase!=='finished'){match.score=[0,0];finish(match,'admin_cancel',-1);}
   }
   if(m.op==='admin_start'){
    const mode=C.modes[m.mode],size=m.size;
    if(!mode?.enabled||!mode.sizes.includes(size))return error(p,'bad_mode','Modo inválido.');
    const list=[...queue.values()].filter(q=>q.mode===m.mode&&q.size===size&&!q.ranked&&canJoin(players.get(q.pid),true));
    if(list.length<size*2)return error(p,'not_enough','São necessários jogadores suficientes na fila.');
    create(list.slice(0,size*2));
   }
   emit(p,{op:'admin',queue:[...queue.values()].map(q=>({name:players.get(q.pid)?.nm||'?',mode:q.mode,size:q.size,ranked:q.ranked})),
    matches:[...matches.values()].map(m=>({id:m.id,mode:m.mode,phase:m.phase,players:m.entries.size,arena:m.arena.name,remaining:Math.max(0,m.ends-now())})),
    tick_ms:lastTickMs,max_tick_ms:maxTickMs,ticks:tickCount});return;
  }
  if(m.op==='get'){
   rebind(p,uid);emit(p,queuePacket(uid));const match=matches.get(members.get(uid));const e=match?.entries.get(uid);if(e&&e.pid===p.id&&!e.offline)emit(p,WMMatch.packet('rc',match,state(match,uid)));return;
  }
  if(m.op==='leave'){const q=queue.get(uid),e=matches.get(members.get(uid))?.entries.get(uid);if(q?.pid===p.id||e?.pid===p.id)leave(uid);return;}
  if(m.op==='bot_duel'){
   if(!canJoin(p)||lobby.has(p)||queue.has(uid)||members.has(uid))return error(p,'busy','Saia de outros modos.');
   const mode=typeof m.mode==='string'&&Object.hasOwn(C.modes,m.mode)&&C.modes[m.mode].enabled?m.mode:'rune_battle';
   create([{uid,pid:p.id,team:0,mode,size:1,ranked:false,at:t},{uid:'bot:'+randomUUID(),pid:-1,team:1,bot:true,mode,size:1,ranked:false,at:t}],{duration:180,botDuel:true});return;
  }
  if(m.op==='practice'){
   if(!canJoin(p)||lobby.has(p)||queue.has(uid)||members.has(uid))return error(p,'busy','Saia de outros modos.');
   create([{uid,pid:p.id,mode:'rune_battle',size:3,ranked:false,at:t}],{duration:180,practice:true});return;
  }
  if(m.op==='join'){
   if(members.has(uid)||lobby.has(p))return error(p,'busy','Saia da sala primeiro.');
   const mode=C.modes[m.mode];if(!mode?.enabled)return error(p,'mode_disabled','Esse modo nao esta disponivel.');
   const size=m.size===undefined?mode.sizes[0]:m.size;if(!mode.sizes.includes(size))return error(p,'bad_size','Tamanho de equipe invalido.');
   if(m.ranked&&(!C.ranked.enabled||!progression?.ready||!p.rcProfile))return error(p,'ranked_unavailable','Partidas ranqueadas ainda nao estao disponiveis.');
   if((!queue.has(uid)||queue.get(uid).pid!==p.id)&&!canJoin(p))return error(p,'busy','Saia de outros modos, montarias e interiores antes de entrar.');
   queue.set(uid,{uid,pid:p.id,mode:m.mode,size,ranked:!!m.ranked,rating:p.rcProfile?.rating||900,cosmetic:p.rcProfile?.equipped||"",at:queue.get(uid)?.at||t});p.ctfQueued=true;broadcastQueue();tryStart();return;
  }
  const match=matches.get(members.get(uid)),entry=match?.entries.get(uid);if(!entry||entry.pid!==p.id||entry.offline)return;
  if(m.op==='pick'){
   if(match.phase!=='pick'||!enabledRunes().includes(m.rune))return;entry.rune=m.rune;entry.picked0=true;
   if([...match.entries.values()].every(e=>e.picked0)){match.until=Math.min(match.until,t+500);}snapshot(match);return;
  }
  if(match.phase!=='playing')return;
  if(m.op==='move'){
   if(!Number.isSafeInteger(m.seq)||m.seq<=entry.seq||m.seq>2147483647||!Number.isFinite(m.dx)||!Number.isFinite(m.dy)||Math.abs(m.dx)>1||Math.abs(m.dy)>1||entry.hp<=0)return;
    const l=Math.max(1,Math.hypot(m.dx,m.dy));entry.seq=m.seq;if(l>1||Math.hypot(m.dx,m.dy)>.01)entry.lastInput=t;entry.moveAt=t;entry.moveCommand={seq:m.seq,x:m.dx/l,y:m.dy/l,analog:m.analog===true};entry.inputs.length=0;entry.inputs.push(entry.moveCommand);
  }else if(m.op==='cast'){const prev=entry.cd[m.slot];cast(match,entry,m,t);if(entry.cd[m.slot]!==prev&&t-match.sent>=25)snapshot(match);}
 }
 function tick(){
  const tickStart=performance.now();const t=now();lobby.tick();if(t-lastRateSweep>=60000){lastRateSweep=t;for(const [uid,r] of rates)if(t-r.at>=60000)rates.delete(uid);}
  for(const [uid,q] of [...queue]){if(!canJoin(players.get(q.pid),true))leave(uid,'unavailable');}
  tryStart();
  for(const match of [...matches.values()]){
   for(const [uid,e] of [...match.entries]){
    if(e.bot)continue;if(live(players.get(e.pid))){if(match.phase==='playing'&&e.hp>0&&t-e.lastInput>=Q.afk_ms)leave(uid,'afk');continue;}
    if(!e.offline){e.offline=true;e.offlineUntil=t+Q.reconnect_ms;e.inputs=[];e.moveAt=-Infinity;e.moveCommand=null;e.dir={x:0,y:0};}
    else if(t>=e.offlineUntil){const off=match.entries.get(uid);if(off){if(match.phase==="playing"){off.abandoned=true;match.departed.push(off);}Objectives.drop(match,off,t);if(off.crystals>0&&off.hp>0)match.crystals.push({id:match.nextEnt++,x:off.x,y:off.y,n:off.crystals});match.entries.delete(uid);match.clones=match.clones.filter(c=>c.owner!==uid);members.delete(uid);pidToUid.delete(e.pid);rates.delete(uid);if(![...match.entries.values()].some(x=>!x.bot)){matches.delete(match.id);break;}
     if(match.phase!=='finished'&&![0,1].every(team=>[...match.entries.values()].some(x=>x.team===team)))finish(match,'forfeit',[...match.entries.values()][0].team);}}
   }
   if(!matches.has(match.id))continue;
   if(match.phase==='pick'&&t>=match.until){match.phase='countdown';match.until=t+Q.countdown_ms;snapshot(match);}
   else if(match.phase==='countdown'&&t>=match.until){match.phase='playing';match.ends=t+match.duration;match.stepped=t;match.nextCrystal=t;
    for(const e of match.entries.values())e.lastInput=t;}
   if(match.phase==='playing'){
    let steps=Math.min(4,Math.floor((t-match.stepped)/STEP));while(steps-->0&&match.phase==='playing'){match.stepped+=STEP;step(match);}
    if(t-match.stepped>200)match.stepped=t;
    if(match.phase==='playing'&&t>=match.ends)finish(match,'time');
   }else match.stepped=t;
   if(match.phase==='finished'&&t>=match.until){for(const e of match.entries.values())if(!e.bot)restore(players.get(e.pid),e,match.reason,match.winner);matches.delete(match.id);continue;}
   if(t-match.sent>=C.snapshot_ms)snapshot(match);
  }
  lastTickMs=performance.now()-tickStart;maxTickMs=Math.max(maxTickMs,lastTickMs);tickCount++;
 }
 // desconexao: jogador na fila sai; em partida a entidade fica "offline" ate reconnect_ms e o estado real do jogador volta ja.
 function disconnect(pid){
  const uid=pidToUid.get(pid)??[...queue.values()].find(q=>q.pid===pid)?.uid;
  const match=uid===undefined?null:matches.get(members.get(uid)),entry=match?.entries.get(uid);
  lobby.disconnect(pid,!!entry&&entry.pid===pid&&match.phase!=='finished');
  if(uid===undefined)return;
  if(queue.has(uid)){leave(uid,'disconnect');rates.delete(uid);return;}
  if(!entry||entry.pid!==pid||entry.offline)return;
  const p=players.get(pid);if(p)Object.assign(p,entry.back,{ctf:null,ctfQueued:false});
  entry.offline=true;entry.offlineUntil=now()+Q.reconnect_ms;entry.inputs=[];entry.moveAt=-Infinity;entry.moveCommand=null;entry.dir={x:0,y:0};
 }
 const lobby=require('./match-room-lobby')({
  players,emit,now,eligible:p=>canJoin(p,true),legacyBusy:p=>queue.has(identity(p))||members.has(identity(p)),
  onQueue:(p,v)=>{if(p)p.ctfQueued=v;},
  isRunning:m=>matches.has(m.id),
  launch:(rows,duration,room)=>{
   if(!C.modes[room.mode]?.enabled||rows.length!==room.size*2)return null;
   const list=rows.map(([pid,entry])=>{const p=players.get(pid);return {pid,uid:identity(p),team:entry.team,mode:room.mode,size:room.size,ranked:false,at:now(),cosmetic:p.rcProfile?.equipped||""};});
   return create(list,room);
  },
  rules:{sizes:[3,5],durations:[180,240,300],create:(r,m)=>{if(!Object.hasOwn(C.modes,m.mode)||!C.modes[m.mode].enabled||!C.modes[m.mode].sizes.includes(r.size))return false;r.mode=m.mode;return true;},
   summary:r=>({mode:r.mode,name:r.name+" · "+C.modes[r.mode].name}),canStart:(r,counts)=>counts.every(n=>n===r.size),
   memberInMatch:(m,pid)=>[...m.entries.values()].some(e=>e.pid===pid)}
 });
 return {handle,tick,disconnect,worldMaps:()=>Object.entries(C.arenas).map(([id,a])=>WMMatch.nativeMap('rc',{x:0,y:0,w:a.w,h:a.h},id)),matchContext:p=>{if(!live(p))return null;const match=matches.get(members.get(identity(p))),entry=match?.entries.get(identity(p));return entry?.pid===p.id&&!entry.offline?WMMatch.scope('rc',match):WMMatch.scope('rc',lobby.watchedMatch(p),'spectator');},has:p=>!!p&&(queue.has(identity(p))||members.has(identity(p))||lobby.has(p)),inspect:()=>({matches,queue,members})};
};
module.exports.CONFIG=DEFAULT_CONFIG;
module.exports.isWater=(arenaId,p,config=DEFAULT_CONFIG)=>inWater(config.arenas[arenaId],p);
module.exports.isBlocked=(arenaId,pt,config=DEFAULT_CONFIG)=>solidAt(config.arenas[arenaId],pt,config.player.radius);
