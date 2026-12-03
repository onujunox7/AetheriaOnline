'use strict';
const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');
const TILE=8;
function load(file=path.join(__dirname,'map-collision.json.gz')){
 const doc=JSON.parse(zlib.gunzipSync(fs.readFileSync(file),{maxOutputLength:64*1024*1024}));
 if(doc.version!==1||!/^[0-9a-f]{64}$/.test(doc.map_hash)||!Array.isArray(doc.zones))throw Error('Invalid collision manifest');
 const zones=doc.zones.map(z=>{
  if(typeof z.id!=='string'||typeof z.inside!=='boolean'||![z.x,z.y,z.w,z.h].every(Number.isSafeInteger)||z.w<1||z.h<1||z.w*z.h>5000000)throw Error('Invalid collision zone');
  const solid=Buffer.from(z.solid,'base64');
  if(solid.length!==z.w*z.h)throw Error('Truncated collision zone: '+z.id);
  return {...z,solid};
 });
 if(!zones.some(z=>z.id==='world'))throw Error('World collision missing');
 const travel=Array.isArray(doc.travel)?doc.travel:[];
 for(const z of travel){
  if(typeof z.id!=='string'||![z.x,z.y,z.w,z.h].every(Number.isSafeInteger)||z.w<1||z.h<1||!Array.isArray(z.spawn)||z.spawn.length!==2||!z.spawn.every(Number.isFinite))throw Error('Invalid travel zone');
 }
 return {hash:doc.map_hash,version:doc.map_version,zones,travel,doors:Array.isArray(doc.doors)?doc.doors:[]};
}
function zoneAt(data,p){
 return data.zones.find(z=>z.inside===p.inside&&p.x>=z.x&&p.y>=z.y&&p.x<z.x+z.w*TILE&&p.y<z.y+z.h*TILE);
}
function solidAt(z,x,y){
 const tx=Math.floor((x-z.x)/TILE),ty=Math.floor((y-z.y)/TILE);
 return tx<0||ty<0||tx>=z.w||ty>=z.h||z.solid[ty*z.w+tx]!==0;
}
// The center and inset corners avoid accepting a position inside a full wall,
// while allowing client rounding and the smaller of the two walking hitboxes.
function blocked(z,p){
 return solidAt(z,p.x,p.y)||[[2,0],[-2,0],[0,2],[0,-2]].every(([x,y])=>solidAt(z,p.x+x,p.y+y));
}
function clear(z,a,b){
 const d=Math.hypot(b.x-a.x,b.y-a.y);
 const count=Math.max(1,Math.ceil(d/2));
 if(count>8192)return false;
 for(let i=1;i<=count;i++){
  const f=i/count;
  if(blocked(z,{x:a.x+(b.x-a.x)*f,y:a.y+(b.y-a.y)*f}))return false;
 }
 return true;
}
function check(data,previous,target){
 const zone=zoneAt(data,target);
 if(!zone)return {ok:!!specialAt(data,target),reason:target.inside?'special-or-unknown':'outside-world'};
 // A transition or first position may be legitimate, but the destination must be clear.
 if(blocked(zone,target))return {ok:false,reason:'solid-destination'};
 if(!previous||zoneAt(data,previous)!==zone)return {ok:true,reason:'transition'};
 // Recover when a map update places the player inside a new obstacle.
 if(blocked(zone,previous)&&Math.hypot(target.x-previous.x,target.y-previous.y)<=12)return {ok:true,reason:'recover'};
 const a={x:target.x,y:previous.y}, b={x:previous.x,y:target.y};
 const distance=Math.hypot(target.x-previous.x,target.y-previous.y);
 if(distance>96)return {ok:false,reason:'long-move'};
 const ok=clear(zone,previous,target)||(clear(zone,previous,a)&&clear(zone,a,target))||(clear(zone,previous,b)&&clear(zone,b,target));
 return {ok,reason:ok?'clear':'wall'};
}
const close=(p,a,r=24)=>!!p&&Array.isArray(a)&&a.length>=2&&Math.hypot(p.x-a[0],p.y-a[1])<=r;
const center=r=>[Math.round(r[0]+r[2]/2),Math.round(r[1]+r[3]/2)];
const inRect=(p,r,pad=0)=>p.x>=r[0]-pad&&p.y>=r[1]-pad&&p.x<=r[0]+r[2]+pad&&p.y<=r[1]+r[3]+pad;
const specialAt=(data,p)=>p?.inside&&(data.travel||[]).find(z=>z.special&&inRect(p,[z.x,z.y,z.w*8,z.h*8]));
function region(data,p,tower){
 if(!p)return '';
 if(!p.inside)return zoneAt(data,p)?.id||'';
 if(tower&&inRect(p,tower.rect))return 'tower:'+tower.id;
 return zoneAt(data,p)?.id||specialAt(data,p)?.id||'';
}
function towerFor(defs,id,p){
 if(typeof id!=='string'||!p?.inside)return null;
 const slot=defs.findIndex(d=>d.id===id);
 if(slot<0||slot>9)return null;
 const def=defs[slot],x=400+slot*1450;
 // Actual tower bounds (bases, hall, upper floor and right combat rooms).
 const tower={id,rect:[x-264,11900,1410,1000],entry:[def.x,def.y+49],spawn:[[x-136,12204],[x+632,12696]]};
 return inRect(p,tower.rect)?tower:null;
}
function bodyClear(z,x,y){
 if(!z)return false;
 for(let i=0;i<=3;i++)for(let j=0;j<=2;j++){
  if(solidAt(z,x-4.5+9*i/3,y+.5-3.5+7*j/2))return false;
 }
 return true;
}
function territoryLanding(data,def){
 const z=data.zones.find(z=>z.id==='world'),x=def.x,y=def.y+56;
 if(bodyClear(z,x,y))return [x,y];
 for(let r=8;r<=256;r+=8)for(let dy=-r;dy<=r;dy+=8)for(let dx=-r;dx<=r;dx+=8){
  if(Math.max(Math.abs(dx),Math.abs(dy))!==r||dy< -4)continue;
  if(bodyClear(z,x+dx,y+dy))return [x+dx,y+dy];
 }
 return null;
}
function authorizedTransition(data,p,m,from,to,towerDefs){
 const oldTower=towerFor(towerDefs,p.tw,from),newTower=towerFor(towerDefs,m.tw,to);
 const oldId=region(data,from,oldTower),newId=region(data,to,newTower);
 if(!newId)return {ok:false,reason:'unknown-map'};
 if(to.inside&&m.tw&&!newTower)return {ok:false,reason:'invalid-tower'};
 const currentAnchor=[p.x,p.y];
 const rawAnchor=[Math.round(+m.x),Math.round(+m.y)];
 const validAnchor=a=>a.every(Number.isFinite)&&!blocked(data.zones.find(z=>z.id==='world'),{x:a[0],y:a[1]});
 if(!from){
  if(to.inside&&!validAnchor(rawAnchor))return {ok:false,reason:'invalid-return'};
  return {ok:true,anchor:to.inside?rawAnchor:null,tower:newTower};
 }
 if(oldId===newId){
  return {ok:true,anchor:to.inside?currentAnchor:null,tower:newTower,same:true};
 }
 if(!to.inside){
  return {ok:from.inside&&close(to,currentAnchor,24),reason:'invalid-return'};
 }
 // Public worlds can be entered through the menu at their official spawn only.
 const dest=(data.travel||[]).find(z=>z.id===newId);
 if(dest){
  let permitted=dest.menu&&close(to,dest.spawn,24);
  if(dest.cave_entry&&oldId==='vale_dos_rios'){
   const v=data.travel.find(z=>z.id===oldId),c=dest.cave_entry;
   permitted=close(from,[v.x+(c[0]+.5)*8,v.y+(c[1]+.5)*8],24)&&close(to,dest.spawn,24);
  }
  const prev=(data.travel||[]).find(z=>z.id===oldId);
  if(prev?.cave_entry&&newId==='vale_dos_rios'){
   const c=prev.cave_entry;
   permitted=permitted||close(to,[dest.x+(c[0]+.5)*8,dest.y+(c[1]+4.5)*8],24);
  }
  if(!permitted)return {ok:false,reason:'invalid-world-entry'};
  const anchor=dest.entry.length===2?dest.entry:currentAnchor;
  return {ok:validAnchor(anchor),reason:'invalid-return',anchor,tower:null};
 }
 if(newTower){
  const permitted=!from.inside&&close(from,newTower.entry,32)&&newTower.spawn.some(a=>close(to,a,32));
  return {ok:permitted&&validAnchor(newTower.entry),reason:'invalid-tower-entry',anchor:newTower.entry,tower:newTower};
 }
 // Native house doors: both ends must match a real configured portal.
 if(newId==='interior'&&!from.inside){
  const door=(data.doors||[]).find(d=>Array.isArray(d.A)&&Array.isArray(d.B)&&close(from,center(d.A),32)&&close(to,center(d.B),24));
  if(door)return {ok:true,anchor:center(door.A),tower:null};
 }
 return {ok:false,reason:'invalid-transition'};
}
function position(p){return p.in?{inside:true,x:p.ix,y:p.iy}:{inside:false,x:p.x,y:p.y};}
function target(m){return m.in==1&&Number.isFinite(+m.ix)&&Number.isFinite(+m.iy)?{inside:true,x:Math.round(+m.ix),y:Math.round(+m.iy)}:{inside:false,x:Math.round(+m.x),y:Math.round(+m.y)};}
function create({mode='off',file,send,log=console.warn}={}){
 if(!['off','audit','enforce'].includes(mode))throw Error('Invalid MAP_COLLISION_MODE');
 if(mode==='off')return {active:false,checkUpdate:()=>true,checkInteriorSave:()=>true};
 const data=load(file);
 log('[map-collision] '+mode+' '+data.hash.slice(0,12)+' '+data.zones.length+' zones');
 const lastLog=new WeakMap();
 function report(p,result){
  const now=Date.now();
  if(now-(lastLog.get(p)||0)>2000){lastLog.set(p,now);log('[map-collision] '+result.reason+' player='+p.id);}
 }
 function checkUpdate(p,m,exempt=false,teleport=false,towerDefs=[]){
  if(exempt||p.role>=1)return true;
  const to=target(m);
  if(!Number.isFinite(to.x)||!Number.isFinite(to.y)||(m.in==1&&!to.inside)||Math.abs(to.x)>1e6||Math.abs(to.y)>1e6)return false;
  const from=p.ok?position(p):null;
  let result=check(data,from,to);
  const knownTravel=data.travel?.length>0;
  let transition=null;
  if(knownTravel){
   transition=authorizedTransition(data,p,m,from,to,towerDefs);
   if(!transition.ok)result=transition;
   else if(transition.tower){
    // Tower geometry and stair transitions are handled by the tower system.
    result={ok:true,reason:'known-tower'};
   }else if(transition.same===false||!transition.same){
    const zone=zoneAt(data,to);
    result={ok:zone?!blocked(zone,to):!!specialAt(data,to),reason:'destination'};
   }
  }
  // Server-approved world teleports may bypass distance/return checks, never solid tiles.
  if(teleport&&!to.inside&&zoneAt(data,to)&&!blocked(zoneAt(data,to),to))result={ok:true,reason:'authorized-teleport'};
  if(result.ok){
   if(mode==='enforce'&&transition?.anchor&&to.inside){
    m.x=transition.anchor[0];m.y=transition.anchor[1];
   }
   return true;
  }
  report(p,result);
  if(mode==='audit')return true;
  if(from)send(p.ws,{t:'mc',in:from.inside?1:0,x:from.x,y:from.y,...(from.inside?{rx:p.x,ry:p.y}:{})});
  else send(p.ws,{t:'mc',in:0,x:6704,y:17104});
  return false;
 }
 function checkInteriorSave(p,m){
  // The legacy ip message must not overwrite the last authoritative position.
  if(mode!=='enforce'||p.role>=1||!p.ok)return true;
  return !!p.in&&Math.abs(+m.x-p.ix)<=2&&Math.abs(+m.y-p.iy)<=2;
 }
 return {active:true,checkUpdate,checkInteriorSave,data,territoryLanding:def=>territoryLanding(data,def)};
}
module.exports={load,zoneAt,solidAt,blocked,clear,check,create,territoryLanding};
