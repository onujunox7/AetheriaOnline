'use strict';
// Token bucket bounds sustained walking speed while retaining short dash/lag bursts.
// A separate mode permits observation before activating on a public server.
const CAP=96;
function create({mode='audit',send,log=console.warn,now=()=>Date.now()}={}){
 if(!['off','audit','enforce'].includes(mode))throw Error('Invalid MAP_SPEED_MODE');
 const states=new WeakMap();
 function point(p){return p.in?{in:1,x:p.ix,y:p.iy}:{in:0,x:p.x,y:p.y}}
 function update(p,m,{exempt=false,warp=false,mounted=false}={}){
  if(mode==='off')return true;
  const t=now(),from=point(p),inside=m.in==1;
  const to=inside?{in:1,x:Math.round(+m.ix),y:Math.round(+m.iy)}:{in:0,x:Math.round(+m.x),y:Math.round(+m.y)};
  if(![to.x,to.y].every(Number.isFinite))return false;
  if(!p.ok||p.role>=1||exempt||warp||from.in!==to.in||!Number.isFinite(from.x)||!Number.isFinite(from.y)||(inside&&Math.hypot(to.x-from.x,to.y-from.y)>96&&p.tw)){
   states.set(p,{time:t,credit:CAP,lastLog:0});return true;
  }
  const dist=Math.hypot(to.x-from.x,to.y-from.y);
  // Large legal map changes/teleports have already been authorized by map-collision.
  // Only explicit map transitions (recognized by caller) reset movement credit.
  const state=states.get(p)||{time:t,credit:CAP,lastLog:0};
  const maxRate=mounted?285:190;
  state.credit=Math.min(CAP,state.credit+Math.max(0,Math.min(1,(t-state.time)/1000))*maxRate);
  state.time=t;
  const ok=dist<=state.credit+1;
  if(ok)state.credit=Math.max(0,state.credit-dist);
  else{
   if(t-state.lastLog>3000){state.lastLog=t;log('[map-speed] '+mode+' player='+p.id);}
   if(mode==='enforce')send(p.ws,{t:'mc',in:from.in,x:from.x,y:from.y,...(from.in?{rx:p.x,ry:p.y}:{})});
  }
  states.set(p,state);
  return ok||mode==='audit';
 }
 return {active:mode!=='off',update};
}
module.exports={create};
