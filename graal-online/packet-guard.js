'use strict';
// Connection-local limits. No automatic bans; bounded bursts allow network jitter.
function create({now=()=>Date.now(),mode='enforce',log=console.warn}={}){
 if(!['audit','enforce','off'].includes(mode))throw Error('Invalid PACKET_GUARD_MODE');
 const states=new WeakMap();
 function admit(p,bytes){
  if(mode==='off')return true;
  const t=now(),s=states.get(p)||{at:t,packets:240,bytes:3*1024*1024,lastLog:-Infinity};
  const dt=Math.max(0,Math.min(2,(t-s.at)/1000));s.at=t;
  s.packets=Math.min(240,s.packets+dt*120);
  s.bytes=Math.min(3*1024*1024,s.bytes+dt*1024*1024);
  const ok=Number.isSafeInteger(bytes)&&bytes>0&&s.packets>=1&&s.bytes>=bytes;
  if(ok){s.packets--;s.bytes-=bytes;}
  else if(t-s.lastLog>=5000){s.lastLog=t;log('[packet-guard] '+mode+' player='+p.id);}
  states.set(p,s);
  return ok||mode==='audit';
 }
 const coord=v=>typeof v==='number'&&Number.isFinite(v)&&Math.abs(v)<=1e6;
 function valid(m){
  if(!m||typeof m!=='object'||Array.isArray(m)||typeof m.t!=='string'||m.t.length>32||!m.t.length)return false;
  if(m.t==='u'){
   if(!coord(m.x)||!coord(m.y))return false;
   if((m.in===1||m.in===true)&&(!coord(m.ix)||!coord(m.iy)))return false;
   if(m.in!==undefined&&![0,1,false,true].includes(m.in))return false;
  }
  if(m.t==='ip'&&(!coord(m.x)||!coord(m.y)))return false;
  if(m.t==='ph'&&(!Number.isSafeInteger(m.to)||m.to<=0||typeof m.d!=='number'||!Number.isFinite(m.d)||m.d<0))return false;
  return true;
 }
 return {admit,valid};
}
module.exports={create};