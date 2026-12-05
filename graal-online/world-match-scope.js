'use strict';
// Native game controllers own simulation, membership and reconnect. WM owns
// the identity contract, not a duplicate set of players or a second physics loop.
const {createHash,randomUUID}=require('node:crypto');
const mapId=(mode,arena)=>({football:'minigame_football',basketball:'quadra_basquete',ctf:'minigame_capture_flag',rc:'rune_arena_'+String(arena||'').replace(/[^a-z0-9_]/gi,'_')})[mode];
function newMatchId(mode){return mode+'-'+randomUUID();}
function instanceId(world,map,match){return createHash('sha256').update(JSON.stringify([world,map,match])).digest('hex').slice(0,32);}
function nativeMap(mode,rect,arena){
 const id=mapId(mode,arena);
 if(!id||![rect.x,rect.y,rect.w,rect.h].every(Number.isFinite)||rect.w<=0||rect.h<=0)throw Error('Invalid native match geometry');
 return {world_id:'aetheria',map_id:id,mode,runtime:'native_match',origin:[rect.x,rect.y],bounds:[0,0,rect.w,rect.h],unit:'pixel',...(mode==='basketball'?{terrain_source:'quadra_basquete'}:mode==='rc'?{lobby_source:'rune_coliseum'}:{}),...(arena?{arena}: {})};
}
function localPoint(scope,x,y){return scope?.origin&&Number.isFinite(x)&&Number.isFinite(y)?[x-scope.origin[0],y-scope.origin[1]]:null;}

const scopeCache=new WeakMap();
function scope(mode,match,role='player'){
 if(!match||!['football','basketball','ctf','rc'].includes(mode))return null;
 let base=scopeCache.get(match);
 if(!base){
  const map_id=mapId(mode,match.arena?.id),instance_id=instanceId('aetheria',map_id,match.id);
  base={...match.wmGeometry,world_id:'aetheria',map_id,instance_id,mode,match_id:match.id};scopeCache.set(match,base);
 }
 return {...base,role};
}
function packet(mode,match,data,role='player'){return {...data,wm_scope:scope(mode,match,role)};}
function accepts(mode,match,msg,role='player'){
 if(msg.match!==undefined&&msg.match!==match?.id)return false;
 if(msg.wm_match_instance!==undefined&&msg.wm_match_instance!==scope(mode,match,role)?.instance_id)return false;
 return true;
}
function createResolver(controllers){
 function context(p){
  if(!p||p.wmState)return null;
  for(const service of Object.values(controllers)){
   const s=service.matchContext(p);if(s)return s;
  }
  return null;
 }
 const busy=p=>Object.values(controllers).some(s=>s.has(p)||s.matchContext(p));
 function matchFor(p,map){const s=context(p);return s&&s.map_id===map?s.match_id:null;}
 function catalog(){return Object.values(controllers).flatMap(s=>s.worldMaps?.()||[]);}
 function localContext(p){const s=context(p);return s?{...s,position:localPoint(s,p.in?p.ix:p.x,p.in?p.iy:p.y)}:null;}

 function sees(p,q){const a=context(p),b=context(q);return a||b?!!a&&!!b&&a.instance_id===b.instance_id:null;}
 // Spectators receive state, never simulation input. Keep social/transport
 // traffic and explicit native menu operations; do not forward world attacks.
 function admit(p,m){
  const s=context(p);if(!s){
   if(m.wm_match_instance!==undefined)return false;
   if(Object.hasOwn(controllers,m.t)&&['create','join','watch','invite_reply','bot_duel','practice','resume'].includes(m.op))return !Object.entries(controllers).some(([mode,service])=>mode!==m.t&&service.has(p));
   return true;
  }
  if(m.wm_match_instance!==undefined&&m.wm_match_instance!==s.instance_id)return false;
  if(m.t===s.mode)return s.role==='player'||['get','rooms','watch','unwatch','leave','profile','history','ranking','statistics'].includes(m.op);
  if(['hi','lag','ping','pm','fr','party','guild','c','chat','ch','ty','pi','auth','sv','wm','cl'].includes(m.t))return true;
  // Gym spectators retain native walking, but no world combat/loot.
  return s.role==='spectator'&&s.mode==='basketball'&&['u','ip'].includes(m.t);
 }
 return {context,busy,matchFor,sees,admit,catalog,localContext};
}
// Bound each transport response, not the number of rooms.
const PAGE_SIZE=24;
function pageRequest(pages,id,msg){
 if(msg.page===undefined&&msg.query===undefined)return;
 const old=pages.get(id)||{page:0,query:''};
 pages.set(id,{page:Number.isSafeInteger(msg.page)?Math.max(0,msg.page):old.page,query:typeof msg.query==='string'?msg.query.trim().slice(0,64).toLowerCase():old.query});
}
function roomPage(rooms,pages,id,summary){
 const req=pages.get(id)||{page:0,query:''};
 const matches=r=>!req.query||String(summary(r).name).toLowerCase().includes(req.query);
 let total=0;for(const r of rooms.values())if(matches(r))total++;
 const page=Math.min(req.page,Math.max(0,Math.ceil(total/PAGE_SIZE)-1)),rows=[];
 let index=0;for(const r of rooms.values()){if(!matches(r))continue;if(index++<page*PAGE_SIZE)continue;if(rows.length>=PAGE_SIZE)break;rows.push(summary(r));}
 return {rooms:rows,page,page_size:PAGE_SIZE,total,total_rooms:rooms.size,query:req.query,limit:0};
}
// A reservation is created by the native controller on transport loss.
// Client-supplied match IDs cannot create or transfer a reservation.
function reconnectRegistry(now,grace){
 const saved=new Map();
 const account=p=>p?.acc==null?null:String(p.acc);
 function reserve(p,match,entry){
  const a=entry.account;
  if(!grace||a==null||!p||p.hid||match.phase==='finished'||saved.has(a))return false;
  entry.offlineUntil=now()+grace;saved.set(a,{match,entry,until:entry.offlineUntil});return true;
 }
 function forget(entry){if(entry.account!=null&&saved.get(entry.account)?.entry===entry)saved.delete(entry.account);}
 function pending(p){
  const a=account(p),r=saved.get(a);
  return r&&r.until>now()&&r.match.phase!=='finished'?r:null;
 }
 function claim(p,instance,mode){
  const r=pending(p);if(!r||instance!==scope(mode,r.match).instance_id)return null;
  forget(r.entry);r.entry.offlineUntil=0;return r;
 }
 return {reserve,forget,pending,claim,account};
}
module.exports={scope,packet,accepts,newMatchId,createResolver,mapId,pageRequest,roomPage,reconnectRegistry,instanceId,nativeMap,localPoint};
