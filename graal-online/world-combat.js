'use strict';
// Conservative compatibility envelope, not a replacement for authoritative PvE.
const {PLAYER_HIT_INV_MS}=require('./combat-timing');
function limits(state){
 if(!state||!Number.isSafeInteger(state.lvl)||state.lvl<1||state.lvl>999)return null;
 const lvl=state.lvl,points=(lvl-1)*3,up=Math.max(0,Math.min(5,Number(state.up)||0));
 // Max legal HP allocation and strongest special sword (2x, PvP halves damage).
 return {hp:60+10*(lvl-1)+10*points,damage:Math.max(4,Math.ceil(12+3*lvl+19+4*up+3*points))};
}
function create({mode='audit',now=Date.now,log=console.warn}={}){
 if(!['off','audit','enforce'].includes(mode))throw Error('Invalid WORLD_COMBAT_MODE');
 const logs=new WeakMap(), combat=new WeakMap();
 function warn(p,reason){
  const t=now();if(t-(logs.get(p)??-Infinity)>=5000){logs.set(p,t);log('[world-combat] '+mode+' '+reason+' player='+p.id);}
 }
 function damage(p,state,requested){
  const cap=limits(state);
  if(mode==='off'||!cap)return requested;
  if(requested>cap.damage)warn(p,'damage');
  return mode==='enforce'?Math.min(requested,cap.damage):requested;
 }
 function report(p,state,hp,hm){
  const cap=limits(state);
  if(mode==='off'||!cap)return {hp,hm};
  const max=Math.min(hm,cap.hp),reported=Math.min(hp,max);
  if(hm>cap.hp||hp>max)warn(p,'health-limit');
  let accepted=reported;
  const s=combat.get(p),t=now();
  if(s&&t<s.until&&Number.isFinite(p.hp)){
   const regen=Math.min(5,Math.floor(Math.max(0,t-s.regenAt)/15000)*5);
   const allowed=p.hp===0?(t>=s.deathAt+4000?max:0):Math.min(max,p.hp+regen);
   if(accepted>allowed){warn(p,'health-increase');accepted=allowed;}
   if(mode==='enforce'&&accepted>p.hp&&p.hp>0)s.regenAt=t;
  }
  return mode==='enforce'?{hp:accepted,hm:max}:{hp,hm};
 }
 function hit(victim,amount){
  if(mode==='off')return false;
  const t=now(),s=combat.get(victim)||{regenAt:t,deathAt:-Infinity,until:0};
  if(t>=s.until)s.regenAt=t;
  s.until=t+10000;
  if(mode==='enforce'){
   victim.hp=Math.max(0,victim.hp-amount);
   if(victim.hp===0)s.deathAt=t;
  }
  combat.set(victim,s);
  return mode==='enforce';
 }
 function reset(p){combat.delete(p);}
 return {damage,report,hit,reset,enforce:mode==='enforce',active:mode!=='off'};
}
module.exports={create,limits};