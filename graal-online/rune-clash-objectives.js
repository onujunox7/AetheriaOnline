'use strict';
// Objectives own only match state, never the MMORPG. Distances and scoring use server positions.
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y);
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const alive=m=>[...m.entries.values()].filter(e=>e.hp>0&&!e.offline);
const center=m=>({x:m.arena.w/2,y:m.arena.h/2});
const near=(m,p,r)=>[0,1].map(team=>alive(m).filter(e=>e.team===team&&distance(e,p)<=r));
const points=(m,team,n)=>{m.score[team]+=n;};
const goal=(m,c,finish)=>{if(m.score[0]>=c.goal||m.score[1]>=c.goal){if(m.score[0]!==m.score[1])finish('objective',m.score[0]>m.score[1]?0:1);}};
const modes={
 rune_battle:{
  init(){return {};},tick(m,c,t,finish){goal(m,c,finish);},
  kill(m,c,src){if(src)points(m,src.team,1);}
 },
 payload:{
  init(m){return {...center(m),progress:0};},
  tick(m,c,t,finish,dt){
   const o=m.objective,a=near(m,o,c.radius),direction=Math.sign(a[0].length-a[1].length);
   o.progress=clamp(o.progress+direction*c.speed*dt,-1,1);
   o.x=m.arena.w/2+o.progress*(m.arena.w/2-110);
   m.score=[Math.round(Math.max(0,o.progress)*100),Math.round(Math.max(0,-o.progress)*100)];
   for(const e of a[direction===1?0:1])if(direction)e.objectivePoints+=dt;
   if(Math.abs(o.progress)>=1)finish('objective',o.progress>0?0:1);
  }
 },
 portal_control:{
  init(m,t){const c=center(m);return {next:t+30000,round:0,portals:[-220,0,220].map(x=>({x:c.x+x,y:c.y,owner:-1,charge:0}))};},
  tick(m,c,t,finish,dt){
   const o=m.objective,mid=center(m);
   if(t>=o.next){o.next=t+c.rotate_ms;o.round++;for(let i=0;i<3;i++){const p=o.portals[i];p.x=mid.x+(i-1)*220;p.y=mid.y+(o.round%2?(i===1?120:-120):0);p.owner=-1;p.charge=0;}}
   for(const p of o.portals){
    const a=near(m,p,c.radius),d=Math.sign(a[0].length-a[1].length);
    if(d){p.charge=clamp(p.charge+d*dt/c.capture_s,-1,1);if(Math.abs(p.charge)>=1)p.owner=p.charge>0?0:1;else if(p.owner===0&&p.charge<=0||p.owner===1&&p.charge>=0)p.owner=-1;for(const e of a[d>0?0:1])e.objectivePoints+=dt;}
    if(p.owner>=0)points(m,p.owner,dt*c.rate);
   }
   goal(m,c,finish);
  }
 },
 guardian_clash:{
  init(m,t,c){return {next:t,guardians:[{x:110,y:m.arena.h/2,hp:c.guardian_hp,power:0},{x:m.arena.w-110,y:m.arena.h/2,hp:c.guardian_hp,power:0}],orbs:[]};},
  tick(m,c,t,finish,dt){
   const o=m.objective;
   if(t>=o.next){o.next=t+c.spawn_ms;if(o.orbs.length<6){const s=m.arena.crystal_spots[Math.floor(t/c.spawn_ms)%m.arena.crystal_spots.length];if(!o.orbs.some(p=>distance(p,s)<8))o.orbs.push({...s,id:m.nextEnt++});}}
   for(const e of alive(m))o.orbs=o.orbs.filter(p=>{if(distance(e,p)>24)return true;const g=o.guardians[e.team];g.power=Math.min(c.max_power,g.power+1);e.objectivePoints+=1;e.energy=Math.min(100,e.energy+8);return false;});
   for(let team=0;team<2;team++){
    const g=o.guardians[team],enemy=o.guardians[1-team];
    if(g.power>0&&near(m,enemy,c.radius)[team].length){enemy.hp=Math.max(0,enemy.hp-(c.base_damage+g.power*c.power_damage)*dt);for(const e of near(m,enemy,c.radius)[team])e.objectivePoints+=dt;}
    m.score[team]=Math.floor(c.guardian_hp-enemy.hp);
   }
   if(o.guardians.some(g=>g.hp<=0))finish('objective',o.guardians[0].hp===o.guardians[1].hp?-1:o.guardians[0].hp>o.guardians[1].hp?0:1);
  }
 },
 crown_clash:{
  init(m){return {...center(m),carrier:null,lockUntil:0};},
  drop(m,e,t){const o=m.objective;if(o.carrier!==e.uid)return;o.carrier=null;o.x=e.x;o.y=e.y;o.lockUntil=t+500;},
  tick(m,c,t,finish,dt){
   const o=m.objective;let e=m.entries.get(o.carrier);
   if(e&&(e.hp<=0||e.offline)){this.drop(m,e,t);e=null;}
   if(!e&&o.carrier!==null){o.carrier=null;o.lockUntil=t+500;}
   if(!e&&t>=o.lockUntil){e=alive(m).find(p=>distance(p,o)<=c.pickup_radius);if(e)o.carrier=e.uid;}
   if(e){o.x=e.x;o.y=e.y;points(m,e.team,dt*c.rate);e.objectivePoints+=dt;}
   goal(m,c,finish);
  }
 }
};
function init(m,c,t){m.score=[0,0];m.objective=modes[m.mode]?.init(m,t,c)||{};}
function tick(m,c,t,finish,dt){modes[m.mode]?.tick(m,c,t,finish,dt);}
function kill(m,c,src,target,t){modes[m.mode]?.kill?.(m,c,src,target,t);modes[m.mode]?.drop?.(m,target,t);}
function drop(m,e,t){modes[m.mode]?.drop?.(m,e,t);}
function packet(m){const o=m.objective||{};if(m.mode==='crown_clash'){const {carrier,lockUntil,...rest}=o;return {...rest,carrier:m.entries.get(carrier)?.pid??-1};}return o;}
module.exports={init,tick,kill,drop,packet};