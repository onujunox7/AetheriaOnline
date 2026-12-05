'use strict';
// V2 authority. Only server-owned catalog, authentication and room membership
// determine identity. The legacy protocol must never route gameplay to this space.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const {offers,buy,questEvent,digest}=require('./economy');
const {TYPES,rewardMonsterKill}=require('./combat-rewards');
const {MONSTER_HIT_INV_MS}=require('./combat-timing');
const compactEconomyResult=require('./economy-wire');
const createDungeon=require('./dungeon');
const DUNGEON_SOURCES=new Set(['dungeon_ruins','dungeon_castle','dungeon_catacumbas','dungeon_brasas']);
const SIDE=64,CELLS=SIDE*SIDE,BYTES=CELLS*3,WATER_BYTES=CELLS*4,LIMIT=1048575;
const RESPAWN_MS=4000;
const blobSize=r=>r.water_plane?WATER_BYTES:BYTES;
const POLICY=new Set(['shared','owner','party','match']);
const idOk=v=>typeof v==='string'&&/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(v);
const sha=v=>crypto.createHash('sha256').update(v).digest('hex');
const hashOk=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const int=Number.isSafeInteger;
const point=p=>Array.isArray(p)&&p.length===2&&p.every(int);
const pixel=v=>typeof v==='number'&&Number.isFinite(v)&&Math.abs(v)<=LIMIT*8;
const inside=(r,x,y)=>x>=r.min[0]&&y>=r.min[1]&&x<r.min[0]+r.w&&y<r.min[1]+r.h;
const near=(a,b,r)=>Math.hypot(a[0]-b[0],a[1]-b[1])<=r;
const center=c=>[(c[0]+.5)*8,(c[1]+.5)*8];
const linkSize=s=>point(s)&&s.every(v=>v>=1&&v<=64);
const linkInside=(r,p,s)=>linkSize(s)&&inside(r,...p)&&inside(r,p[0]+s[0]-1,p[1]+s[1]-1);
const inArea=(xy,p,s)=>xy[0]>=p[0]&&xy[1]>=p[1]&&xy[0]<p[0]+s[0]*8&&xy[1]<p[1]+s[1]*8;
const localSpawn=r=>center([r.min[0]+r.spawn[0],r.min[1]+r.spawn[1]]);
const key=(x,y)=>x+','+y;
const own=(obj,k)=>Object.hasOwn(obj,k);
const record=v=>v&&typeof v==='object'&&!Array.isArray(v);
// Stable cross-language encoding; the portal graph is deliberately excluded.
function terrainEncode(v){
 if(v===null||v===undefined)return 'null';
 if(typeof v==='string')return 's'+Buffer.byteLength(v,'utf8')+':'+v;
 if(typeof v==='number')return 'n'+v.toFixed(9);
 if(typeof v==='boolean')return v?'true':'false';
 if(Array.isArray(v))return '['+v.map(terrainEncode).join(',')+']';
 return '{'+Object.keys(v).sort().map(k=>terrainEncode(k)+terrainEncode(v[k])).join(',')+'}';
}
function terrainVersion(doc){const {portals,revision,...terrain}=doc;return sha(terrainEncode(terrain));}
function terrainLayoutVersion(doc){
 const {portals,revision,...terrain}=doc;
 const maps={...terrain.maps};
 for(const [id,r] of Object.entries(maps)){
  if(Array.isArray(r.map?.edits)&&r.map.edits.length===0){
   const tilesets={...r.tilesets};delete tilesets.objs;
   maps[id]={...r,tilesets};
  }
 }
 return sha(terrainEncode({...terrain,maps}));
}
function load(root){
 const bytes=fs.readFileSync(path.join(root,'catalog.json'));
 const version=sha(bytes);
 const doc=JSON.parse(bytes);
 if(doc.version!==2||!['worlds','maps','instances','portals'].every(k=>record(doc[k])))throw Error('Invalid V2 catalog');
 const manifest=JSON.parse(fs.readFileSync(path.join(root,'collision-rules.json'),'utf8'));
 if(manifest.version!==2||manifest.catalog_hash!==version||!record(manifest.maps))throw Error('V2 collision rules do not match catalog');
 const maps=new Map();
 const waterTiles=new Set(manifest.water_tiles||[]);
 for(const [id,r] of Object.entries(doc.maps)){
  if(!idOk(id)||!record(r)||r.v!==2||!own(doc.worlds,r.world_id)||!POLICY.has(r.policy)||!point(r.min)||!int(r.w)||!int(r.h)||r.w<1||r.h<1||r.min.some(v=>v%SIDE!==0||v< -LIMIT)||r.min[0]+r.w>LIMIT||r.min[1]+r.h>LIMIT||!int(r.floor)||r.floor<0||r.floor>4095||![0,1].includes(r.solid)||!record(r.chunks)||!point(r.spawn)||!inside(r,r.min[0]+r.spawn[0],r.min[1]+r.spawn[1]))throw Error('Invalid V2 map: '+id);
  if((r.water_plane!==undefined&&typeof r.water_plane!=="boolean")||!["gt","graal","zelda","dungeon"].includes(r.atlas??"gt")||(r.atlas==="zelda"&&!r.water_plane))throw Error("Invalid V2 atlas or water plane: "+id);
  if((r.pvp!==undefined&&typeof r.pvp!=='boolean')||(r.pvp===true&&r.atlas==='dungeon'))throw Error('Invalid V2 PvP policy: '+id);
  for(const [k,h] of Object.entries(r.chunks)){
   const pair=k.split(',').map(Number);
   if(!point(pair)||key(...pair)!==k||!hashOk(h)||pair[0]*SIDE>=r.min[0]+r.w||pair[1]*SIDE>=r.min[1]+r.h||(pair[0]+1)*SIDE<=r.min[0]||(pair[1]+1)*SIDE<=r.min[1])throw Error('Invalid chunk reference: '+id);
  }
  let dungeonDefinition=null;
  if(r.baked_source!==undefined&&(!["vale_dos_rios","gruta_pedreira","caverna_boreal","gruta_dunas","quadra_basquete","rune_coliseum"].includes(r.baked_source)||!r.water_plane||!r.source_details||typeof r.source_details!=="object"||Array.isArray(r.source_details)))throw Error("Invalid baked source: "+id);
  if(r.atlas==="dungeon"){
   if(!DUNGEON_SOURCES.has(r.dungeon_source)||!r.water_plane)throw Error("Invalid dungeon source: "+id);
   const source=require("./"+r.dungeon_source+".json");
   if(source.layout!==r.dungeon_layout)throw Error("Dungeon layout mismatch: "+id);
   const {t,s,slot,origin,...metadata}=source;dungeonDefinition=metadata;
  }
  const rules=manifest.maps[id];
  if(!record(rules)||!record(rules.pieces)||!Array.isArray(r.map?.edits))throw Error('Missing V2 collision rules: '+id);
  const pieces=new Map();
  for(const [k,p] of Object.entries(rules.pieces)){
   if(!int(+k)||+k<0||!int(p.tw)||!int(p.th)||p.tw<1||p.th<1||p.tw*p.th>16*1024*1024||typeof p.s!=='string')throw Error('Invalid piece collision: '+id);
   const solid=Buffer.from(p.s,'base64');
   if(solid.length!==p.tw*p.th)throw Error('Truncated piece collision: '+id);
   pieces.set(+k,{...p,solid});
  }
  const edits=[];
  for(const e of r.map.edits){
   if(!record(e)||!['s','e','v','o','f'].includes(e.k)||!int(e.x)||!int(e.y))throw Error('Invalid V2 edit: '+id);
   const piece=pieces.get(e.i);
   if((e.k==='o'||e.k==='f')&&!piece)throw Error('Unknown piece: '+id);
   const w=piece?piece.tw*(e.k==='f'?Math.max(1,e.cols||1):1):e.w;
   const h=piece?piece.th*(e.k==='f'?Math.max(1,e.rows||1):1):e.h;
   if(!int(w)||!int(h)||w<1||h<1)throw Error('Invalid V2 edit dimensions: '+id);
   edits.push({e,piece,w,h});
  }
  const entities=new Map(),entityRegions=new Map();
  if(r.entities!==undefined&&!record(r.entities))throw Error('Invalid entity catalog: '+id);
  for(const [eid,e] of Object.entries(r.entities||{})){
   if(!idOk(eid)||!record(e)||!point(e.cell)||!inside(r,...e.cell)||!['npc','monster'].includes(e.kind))throw Error('Invalid entity: '+id);
   const xy=center(e.cell);
   let definition;
   if(e.kind==='npc'){
    if(typeof e.name!=='string'||!e.name.trim()||e.name.length>100||!Array.isArray(e.items)||e.items.length>128)throw Error('Invalid NPC: '+id);
    definition={id:eid,kind:e.kind,xy,nm:e.name,it:e.items,fl:Array.isArray(e.lines)?e.lines.filter(l=>typeof l==='string').slice(0,32):[]};
   }else{
    if(!own(TYPES,e.monster)||!int(e.level)||e.level<1||e.level>100)throw Error('Invalid monster: '+id);
    const base=TYPES[e.monster],level=e.level;
    definition={id:eid,kind:e.kind,xy,k:e.monster,lv:level,max:Math.max(1,Math.round(base[0]*(1+(['sk','skE'].includes(e.monster)?.12:.15)*(level-(e.monster==='skE'?3:1)))))};
   }
   entities.set(eid,definition);
   const region=key(Math.floor(xy[0]/512),Math.floor(xy[1]/512));
   if(!entityRegions.has(region))entityRegions.set(region,[]);
   entityRegions.get(region).push(definition);
  }
  maps.set(id,{...r,id,edits,entities,entityRegions,dungeonDefinition});
 }
 for(const [id,i] of Object.entries(doc.instances)){
  if(!idOk(id)||!maps.has(i.map_id)||!POLICY.has(i.policy)||typeof i.persistent!=='boolean')throw Error('Invalid V2 instance configuration: '+id);
 }
 const validTemplate=(id,map)=>typeof id==='string'&&own(doc.instances,id)&&doc.instances[id].map_id===map;
 for(const [id,r] of maps){
  if(r.entry_size!==undefined&&(!linkSize(r.entry_size)||!point(r.entry)||r.entry[0]<4||r.entry[1]<4||r.entry[0]-4+r.entry_size[0]*8>26*64*8||r.entry[1]-4+r.entry_size[1]*8>43*64*8))throw Error('Invalid V2 house entry area: '+id);
  if(r.arrival_size!==undefined&&!linkInside(r,[r.min[0]+r.spawn[0],r.min[1]+r.spawn[1]],r.arrival_size))throw Error('Invalid V2 house arrival area: '+id);
  if(r.entry_template!==undefined&&(!validTemplate(r.entry_template,id)||!point(r.entry)))throw Error('Invalid V2 house entry template: '+id);
 }
 for(const [id,p] of Object.entries(doc.portals)){
  if(!idOk(id)||!maps.has(p.source)||!maps.has(p.target)||!point(p.from)||!point(p.to)||!inside(maps.get(p.source),...p.from)||!inside(maps.get(p.target),...p.to))throw Error('Invalid V2 portal: '+id);
  if(p.bidirectional!==undefined&&typeof p.bidirectional!=='boolean')throw Error('Invalid V2 portal direction: '+id);
  if(p.template!==undefined&&!validTemplate(p.template,p.target))throw Error('Invalid V2 portal template: '+id);
  if(!linkInside(maps.get(p.source),p.from,p.from_size??[1,1])||!linkInside(maps.get(p.target),p.to,p.to_size??[1,1]))throw Error('Invalid V2 portal area: '+id);
 }
 const cache=new Map(),blank=new Map();
 function raw(map,cx,cy){
  const hash=map.chunks[key(cx,cy)];
  if(!hash){
   const k=key(map.floor,map.solid)+","+blobSize(map);
   if(!blank.has(k)){
    const b=Buffer.alloc(blobSize(map));
    for(let i=0;i<CELLS;i++)b.writeUInt16LE(map.floor,i*2);
    b.fill(map.solid,CELLS*2,CELLS*3);
    if(blank.size>=8)blank.delete(blank.keys().next().value);
    blank.set(k,b);
   }
   return blank.get(k);
  }
  if(cache.has(hash)){const b=cache.get(hash);if(b.length!==blobSize(map))throw Error("Wrong chunk format");cache.delete(hash);cache.set(hash,b);return b;}
  const f=path.join(root,'chunks',hash+'.bin');
  if(fs.statSync(f).size!==blobSize(map))throw Error('Truncated V2 chunk');
  const b=fs.readFileSync(f);
  if(sha(b)!==hash)throw Error('Corrupt V2 chunk');
  if(cache.size>=24)cache.delete(cache.keys().next().value);
  cache.set(hash,b);return b;
 }
 function flags(map,x,y){
  const tx=Math.floor(x/8),ty=Math.floor(y/8);
  if(!inside(map,tx,ty))return {solid:true,water:false};
  const cx=Math.floor(tx/SIDE),cy=Math.floor(ty/SIDE);
  let flag,water;
  try{
   const b=raw(map,cx,cy),i=(ty-cy*SIDE)*SIDE+tx-cx*SIDE;
   flag=b[CELLS*2+i]!==0;
   water=map.water_plane?b[CELLS*3+i]!==0:waterTiles.has(b.readUInt16LE(i*2));
  }catch{return {solid:true,water:false};}
  const bx=tx-map.min[0],by=ty-map.min[1];
  let zeldaWater=water;
  // Evaluate overlays in painter order, identical to GPlaces._render_record.
  for(const {e,piece,w,h} of map.edits){
   const dx=bx-e.x,dy=by-e.y;
   if(map.atlas==="zelda"&&["s","v","e","o","t"].includes(e.k)&&dx>=0&&dy>=0&&dx<Math.max(1,e.w??1)&&dy<Math.max(1,e.h??1))zeldaWater=false;
   if(dx<0||dy<0||dx>=w||dy>=h)continue;
   if(e.k==='s'){flag=+e.v>0;water=false;continue;}
   if(e.k==='e'){flag=false;water=false;continue;}
   if(e.k==='v'){flag=true;water=false;continue;}
   let px=dx%piece.tw,py=dy%piece.th;
   if(e.fx)px=piece.tw-1-px;
   if(e.fy)py=piece.th-1-py;
   const bit=piece.solid[py*piece.tw+px]>0;
   if(bit||piece.rep){flag=bit;water=false;}
  }
  return {solid:flag,water:map.atlas==="zelda"?zeldaWater:water};
 }
 const solid=(map,x,y)=>flags(map,x,y).solid;
 const water=(map,x,y)=>flags(map,x,y).water;
 function bodyClear(map,x,y){
  return [[0,0],[-3,0],[3,0],[0,-2],[0,2]].every(([dx,dy])=>{const f=flags(map,x+dx,y+dy);return !f.solid||f.water;});
 }
 function clear(map,from,to){
  const n=Math.max(1,Math.ceil(Math.hypot(to[0]-from[0],to[1]-from[1])/2));
  if(n>100)return false;
  for(let i=1;i<=n;i++)if(!bodyClear(map,from[0]+(to[0]-from[0])*i/n,from[1]+(to[1]-from[1])*i/n))return false;
  return true;
 }
 return {doc,version,terrainVersion:terrainVersion(doc),terrainLayoutVersion:terrainLayoutVersion(doc),maps,raw,solid,water,bodyClear,clear,cacheBytes:()=>[...cache.values(),...blank.values()].reduce((n,b)=>n+b.length,0)};
}
function create({root,sessionDir,players,send,authorized,groupFor=()=>null,matchFor=()=>null,matchContext=()=>null,matchCatalog=()=>[],canEnter=()=>true,nativeContext=()=>null,nativeLocation=()=>null,economy=null,now=Date.now,onEnter=()=>{},onLeave=()=>{},log=console.warn}){
 const db=load(root),spaces=new Map();
 const runtimePortals=new Map(Object.entries(db.doc.portals));
 const overlap=(a,as,b,bs)=>a.every((v,i)=>v<b[i]+bs[i]&&b[i]<v+as[i]);
 for(const [id,p] of Object.entries(db.doc.portals)){
  const both=p.bidirectional??(!!db.doc.canonical_maps&&!!p.from_size&&!!p.to_size&&!p.template);
  if(!both||Object.values(db.doc.portals).some(other=>other.source===p.target&&overlap(other.from,other.from_size??[1,1],p.to,p.to_size??[1,1])))continue;
  runtimePortals.set('reverse:'+id,{source:p.target,target:p.source,from:p.to,to:p.from,from_size:p.to_size??[1,1],to_size:p.from_size??[1,1]});
 }
 const portalRegions=new Map();
 for(const [id,p] of runtimePortals){
  if(!portalRegions.has(p.source))portalRegions.set(p.source,[]);
  portalRegions.get(p.source).push([id,p]);
 }
 const houseOrigin=r=>[r.min[0]+r.spawn[0],r.min[1]+r.spawn[1]];
 const contact=(r,xy,origin,size)=>{
  if(inArea(xy,origin,size))return true;
  const foot=[xy[0],xy[1]+.5],reach=[6.5,5.5];
  return foot.every((v,i)=>v+reach[i]>=origin[i]&&v-reach[i]<=origin[i]+size[i]*8);
 };
 const accessCache=new Map();
 function portalContact(r,xy,portal){
  const size=portal.from_size??[1,1],origin=portal.from;
  if(contact(r,xy,origin.map(v=>v*8),size))return true;
  if(xy.some((v,i)=>v<(origin[i]-8)*8||v>=(origin[i]+size[i]+8)*8))return false;
  const key=JSON.stringify([r.id,origin,size]);
  if(!accessCache.has(key)){
   const safe=arrival(r,origin,size,true);
   accessCache.set(key,safe&&!inArea(safe,origin.map(v=>v*8),size)?safe:null);
  }
  const at=accessCache.get(key);
  return !!at&&inArea(xy,at.map(v=>Math.floor(v/8)*8),[1,1]);
 }
 const houseAt=(r,xy)=>!!r.arrival_size&&point(r.entry)&&contact(r,xy,houseOrigin(r).map(v=>v*8),r.arrival_size);
 const rectangularAt=(r,xy)=>{
  for(const [id,p] of portalRegions.get(r.id)||[])if(p.from_size&&inArea(xy,p.from.map(v=>v*8),p.from_size))return id;
  for(const [id,p] of portalRegions.get(r.id)||[])if(p.from_size&&portalContact(r,xy,p))return id;
  return houseAt(r,xy)?'@house':'';
 };
 function arrival(map,origin,size=[1,1],preferCenter=false){
  for(let radius=0;radius<=8;radius++){
   let best=null,bestDistance=Infinity;
   for(let y=Math.max(map.min[1],origin[1]-radius);y<Math.min(map.min[1]+map.h,origin[1]+size[1]+radius);y++){
    for(let x=Math.max(map.min[0],origin[0]-radius);x<Math.min(map.min[0]+map.w,origin[0]+size[0]+radius);x++){
     if(radius>0&&x>=origin[0]-radius+1&&x<origin[0]+size[0]+radius-1&&y>=origin[1]-radius+1&&y<origin[1]+size[1]+radius-1)continue;
     const xy=center([x,y]);
     // Match the client HB_PS footprint at a tile center (three columns, two rows).
      if(!db.water(map,...xy)&&[0,4].every(dy=>[-4.5,0,4.5].every(dx=>!db.solid(map,xy[0]+dx,xy[1]+dy)))){
       if(!preferCenter||radius===0)return xy;
       const distance=(x+.5-origin[0]-size[0]/2)**2+(y+.5-origin[1]-size[1]/2)**2;
       if(distance<bestDistance){bestDistance=distance;best=xy;}
      }
    }
   }
   if(best)return best;
  }
  return null;
 }
 const sessionPath=p=>path.join(sessionDir,sha(String(p.acc))+'.json');
 const emit=(p,op,data={})=>send(p.ws,{t:'wm',op,...data});
 const error=(p,code)=>emit(p,'error',{code});
 const safeSave=(p,s)=>{
  if(!sessionDir||!p.acc||!s.persistent)return;
  try{
   fs.mkdirSync(sessionDir,{recursive:true});
   const target=sessionPath(p),tmp=target+'.'+crypto.randomUUID()+'.tmp';
   const d={version:db.version,map:s.map,template:s.template,scope:s.scope,xy:s.xy,anchor:s.anchor,back:s.back,deadUntil:s.deadUntil||0};
   fs.writeFileSync(tmp,JSON.stringify(d),{flag:'wx'});fs.renameSync(tmp,target);
  }catch(e){log('[wm] session persistence failed: '+e.code);}
 };
 const removeSave=p=>{if(sessionDir&&p.acc)try{fs.unlinkSync(sessionPath(p));}catch(e){if(e.code!=='ENOENT')log('[wm] session cleanup failed: '+e.code);}};
 function config(p,mapId,template){
  const map=db.maps.get(mapId);
  if(!map)return null;
  const i=template?db.doc.instances[template]:null;
  if(template&&(!own(db.doc.instances,template)||!i||i.map_id!==mapId))return null;
  const policy=i?.policy||map.policy;
  let scope;
  if(policy==='shared')scope='public';
  if(policy==='owner')scope='owner:'+String(p.acc);
  if(policy==='party'){const group=groupFor(p);if(group==null)return null;scope='party:'+String(group);}
  if(policy==='match'){const match=matchFor(p,mapId);if(match==null)return null;scope='match:'+String(match);}
  if(!scope)return null;
  return {map,template:template||'',policy,scope,persistent:(policy==='owner'||policy==='shared'||policy==='party')&&(i?.persistent??true),instance:sha(JSON.stringify([map.world_id,mapId,template||'',scope])).slice(0,32)};
 }
 const membership=(p,s)=>config(p,s.map,s.template)?.instance===s.instance;
 function persistDungeon(space){
   if(!sessionDir||!space?.persistent||!space.dungeon||space.persistenceFault)return;
   let tmp;
   try{
    const d=space.dungeon.persistentSnapshot(),payload=JSON.stringify({version:db.version,map:space.map,instance:space.id,state:d});
    if(space.saved===payload)return;
    const dir=path.join(sessionDir,'dungeons');fs.mkdirSync(dir,{recursive:true});
    const target=path.join(dir,space.id+'.json');tmp=target+'.'+crypto.randomUUID()+'.tmp';
    fs.writeFileSync(tmp,payload,{flag:'wx',mode:0o600});fs.renameSync(tmp,target);space.saved=payload;
   }catch(e){if(tmp)try{fs.unlinkSync(tmp);}catch{}space.persistenceFault=true;log('[wm] dungeon persistence failed: '+e.code);}
  }
  function detach(p){
  const s=p.wmState;if(!s)return;
  const space=spaces.get(s.instance);space?.members.delete(p);
  if(space&&space.members.size===0){if(space.dungeon){persistDungeon(space);space.emptyAt=now();}else spaces.delete(s.instance);}
  p.wmState=null;
 }
 function ensureSpace(c){
  let space=spaces.get(c.instance);
  if(space)return space;
  space={id:c.instance,members:new Set(),entities:new Map(),map:c.map.id,lastTick:now(),emptyAt:null,persistent:c.persistent,lastPersist:now()};
  if(c.map.dungeonDefinition){
   space.dungeon=createDungeon({players,authorized,send,now,map:c.map.dungeonDefinition,getCombatState:p=>economy?.peek(p.acc)||{},context:{
    persistent:space.persistent,member:p=>space.members.has(p)&&p.wmState?.instance===space.id&&membership(p,p.wmState),
    members:()=>space.members,point:p=>({x:p.wmState.xy[0],y:p.wmState.xy[1]}),
    solid:(x,y)=>db.solid(c.map,x,y),
    emit:(p,packet)=>send(p.ws,{...packet,wm_instance_id:space.id,wm_map_id:c.map.id})
   }});
   if(sessionDir&&space.persistent){
    try{
     const raw=fs.readFileSync(path.join(sessionDir,'dungeons',space.id+'.json'),'utf8'),d=JSON.parse(raw);
     if(d.version!==db.version||d.map!==space.map||d.instance!==space.id||!space.dungeon.restoreSnapshot(d.state))throw Error('invalid dungeon snapshot');
     space.saved=raw;
    }catch(e){if(e.code!=='ENOENT'){space.persistenceFault=true;log('[wm] dungeon snapshot rejected');}}
   }
  }
  spaces.set(c.instance,space);return space;
 }
 function attach(p,c,xy,anchor,back=[],deadUntil=0){
  if(!xy.every(pixel)||!db.bodyClear(c.map,...xy))return error(p,'blocked');
  const previous=p.wmState;
  const legacy=previous?.legacy||{ok:p.ok,x:p.x,y:p.y,in:p.in,ix:p.ix,iy:p.iy,ia:p.ia,il:p.il};
  const target=ensureSpace(c);
  if(target.persistenceFault){if(!target.members.size)spaces.delete(c.instance);return error(p,'persistence_invalid');}
  if(target.dungeon&&target.dungeon.blocked(...xy)){if(!target.members.size&&target.emptyAt===null)spaces.delete(c.instance);return error(p,"blocked");}
  detach(p);
  const space=ensureSpace(c);space.emptyAt=null;
  const s={map:c.map.id,world:c.map.world_id,instance:c.instance,template:c.template,scope:c.scope,policy:c.policy,persistent:c.persistent,xy,anchor,back,legacy,at:now(),credit:16,an:deadUntil?'Dead_Down':'Idle_Down',lastSave:now(),chunkAt:0,chunkCount:0,deadUntil};
  s.linkGuard=rectangularAt(c.map,xy);
  if(deadUntil)p.hp=0;
  p.wmState=s;space.members.add(p);
  // Exclude from legacy host selection, simulation and snapshots.
  p.ok=0;
  if(!previous)onEnter(p);
  if(!s.persistent)removeSave(p);else safeSave(p,s);
  emit(p,'enter',{world_id:s.world,map_id:s.map,instance_id:s.instance,x:xy[0],y:xy[1],anchor,version:db.version,hp:p.hp});
  return true;
 }
 function leave(p,notify=true){
  const s=p.wmState;if(!s)return false;
  detach(p);removeSave(p);
  Object.assign(p,s.legacy,{x:s.anchor[0],y:s.anchor[1],in:0,il:null,uT:now()});
  onLeave(p);
  if(notify)emit(p,'leave',{anchor:s.anchor});
  return true;
 }
 // Native coordinates come only from the server's accepted legacy movement
 // state and its trusted map manifest. No client-supplied arrival coordinates.
 function nativeTransfer(p,c,xy,anchor,location){
  if(!location||!xy.every(pixel)||!anchor.every(pixel)||!db.bodyClear(c.map,...xy))return error(p,'blocked');
  const s=p.wmState;
  if(s){detach(p);removeSave(p);Object.assign(p,s.legacy);}
  const dest=location.inside?anchor:[location.x,location.y];
  Object.assign(p,{ok:1,x:dest[0],y:dest[1],in:location.inside?1:0,ix:location.inside?location.x:0,iy:location.inside?location.y:0,ia:'Idle_Down',an:'Idle_Down',tw:'',uT:now()});
  p.il=location.inside?{x:p.ix,y:p.iy,f:'Down',r:{x:p.x,y:p.y}}:null;
  p.wmNativeGuard=rectangularAt(c.map,xy);
  onLeave(p);
  emit(p,'native_enter',{map_id:c.map.id,x:xy[0],y:xy[1],anchor:dest,version:db.version,hp:p.hp});
  return true;
 }
 function observeNative(p){
  if(!p.wmNativeGuard||p.wmState)return;
  const current=nativeContext(p),map=current&&db.maps.get(current.id);
  if(!map||rectangularAt(map,current.xy)!==p.wmNativeGuard)p.wmNativeGuard='';
 }
 function fromNative(p,m){
  if(!db.doc.canonical_maps||p.wmState||!p.ok||p.hp<=0||p.ecoBusy)return error(p,'entry_denied');
  const current=nativeContext(p),map=current&&db.maps.get(current.id);
  const portal=runtimePortals.get(m.portal_id);
  if(!map||!portal||portal.source!==map.id||!current.xy.every(pixel)||!portalContact(map,current.xy,portal))return error(p,'portal_distance');
  if(p.wmNativeGuard===m.portal_id)return error(p,'link_locked');
  if(db.solid(map,...current.xy)||db.water(map,...current.xy))return error(p,'blocked');
  const c=config(p,portal.target,portal.template||'');
  if(!c)return error(p,'permission');
  const xy=arrival(c.map,portal.to,portal.to_size??[1,1],true),anchor=[p.x,p.y];
  if(!xy||!anchor.every(pixel))return error(p,'blocked');
  const location=c.policy==='shared'&&!c.template?nativeLocation(c.map.id,xy):null;
  if(location)return nativeTransfer(p,c,xy,anchor,location);
  return attach(p,c,xy,anchor);
 }
 // Client defines public links; the service only authorizes map membership
 // and a safe arrival. No portal identifier or server link lookup is required.
 const ordinaryMap=r=>!!r&&r.policy==='shared'&&!r.dungeonDefinition&&!['Dungeons','Arenas','Minigames'].includes(r.category);
 function clientTravel(p,m){
  if(!db.doc.canonical_maps||p.hp<=0||p.ecoBusy)return error(p,'entry_denied');
  const s=p.wmState,current=s?null:nativeContext(p);
  const source=db.maps.get(s?.map||current?.id);
  if(!ordinaryMap(source)||(s&&(!membership(p,s)||s.template||s.deadUntil))||(!s&&(!p.ok||!current)))return error(p,'permission');
  if(m.terrain_version!==db.terrainVersion&&m.terrain_version!==db.terrainLayoutVersion)return error(p,'version');
  const c=config(p,m.map_id,'');
  if(!c||!ordinaryMap(c.map)||c.template||c.policy!=='shared')return error(p,'permission');
  const xy=[m.x,m.y];
  if(!xy.every(pixel)||!db.bodyClear(c.map,...xy)||db.water(c.map,...xy))return error(p,'blocked');
  const stamp=now();
  if(p.clientTravelAt!==undefined&&stamp-p.clientTravelAt<100)return error(p,'link_locked');
  const anchor=s?.anchor||[p.x,p.y];
  if(!anchor.every(pixel))return error(p,'blocked');
  const location=nativeLocation(c.map.id,xy);
  const previous=s?.back?.at(-1);
  const back=s?(previous&&previous.map===c.map.id?s.back.slice(0,-1):[...s.back,{map:s.map,template:s.template,instance:s.instance,xy:s.xy}].slice(-128)):[];
  const ok=location?nativeTransfer(p,c,xy,anchor,location):attach(p,c,xy,anchor,back);
  if(ok===true)p.clientTravelAt=stamp;
  return ok;
 }
 function resume(p){
  if(!sessionDir||p.wmState||!canEnter(p,true))return error(p,'resume_denied');
  try{
   const saved=JSON.parse(fs.readFileSync(sessionPath(p),'utf8'));
   if(saved.version!==db.version||!Array.isArray(saved.xy)||!Array.isArray(saved.anchor)||!saved.anchor.every(pixel)||!Array.isArray(saved.back))return error(p,'resume_invalid');
   const c=config(p,saved.map,saved.template);
   if(!c||!c.persistent||c.scope!==saved.scope)return error(p,'resume_denied');
   const deadUntil=saved.deadUntil??0;
   if(!int(deadUntil)||deadUntil<0)return error(p,'resume_invalid');
   return attach(p,c,saved.xy,saved.anchor,saved.back,Math.min(deadUntil,now()+RESPAWN_MS));
  }catch{return error(p,'resume_missing');}
 }
 function handle(p,m){
  if(!authorized(p))return error(p,'auth');
  if(m.op==='hello'){emit(p,'hello',{version:db.version,terrain_version:db.terrainVersion,terrain_layout_version:db.terrainLayoutVersion,client_links:1});return true;}
  if(m.op==='match_context'){emit(p,'match_context',{scope:matchContext(p)});return true;}
  if(m.op==='match_catalog'){
   const maps=matchCatalog().map(entry=>({...entry,terrain_map_ids:[...db.maps.values()].filter(r=>entry.terrain_source&&r.baked_source===entry.terrain_source).map(r=>r.id)}));
   emit(p,'match_catalog',{maps,scope:matchContext(p)});return true;
  }

  if(m.version!==db.version)return error(p,'version');
  if(m.op==='client_travel')return clientTravel(p,m);
  const s=p.wmState;
  if(m.op==='native_portal')return fromNative(p,m);
  if(m.op==='resume')return resume(p);
  if(m.op==='join'){
   if(s||!canEnter(p,false)||!p.ok||p.in||p.hp===0||p.ecoBusy)return error(p,'entry_denied');
   const requested=typeof m.template==='string'?m.template:'';
   const record=db.maps.get(m.map_id);
   // Preserve explicit, authorized instance selection; ordinary doorway
   // entry uses the authored template when no override was requested.
   const c=config(p,m.map_id,requested||record?.entry_template||'');
   if(!c)return error(p,'permission');
   const anchor=[p.x,p.y];
   if(!anchor.every(pixel))return error(p,'entry_denied');
   if(Array.isArray(c.map.entry)&&c.map.entry.length===2&&!(c.map.entry_size?anchor.every((v,i)=>v>=c.map.entry[i]-8&&v<c.map.entry[i]+c.map.entry_size[i]*8):near(anchor,c.map.entry,24)))return error(p,'entry_distance');
   const xy=c.map.arrival_size?arrival(c.map,houseOrigin(c.map),c.map.arrival_size):localSpawn(c.map);
   return xy?attach(p,c,xy,anchor):error(p,'blocked');
  }
  if(!s)return error(p,'not_in_instance');
  if(!membership(p,s)){leave(p);return error(p,'permission');}
  if(m.instance_id!==s.instance)return error(p,'instance');
  if((s.deadUntil||p.hp<=0)&&!['chunk','move'].includes(m.op)&&!(m.op==='dungeon'&&m.action==='get'))return error(p,'dead');
  if(p.ecoBusy&&['portal','house_exit','back','leave'].includes(m.op))return error(p,'busy');
  const map=db.maps.get(s.map);
  switch(m.op){
   case 'move':{
    if(s.deadUntil||p.hp<=0)return false;
    const to=[m.x,m.y],t=now();
    // Administrative drag is a server-verified privilege, not a client bypass.
    if(m.admin_drag===true&&p.role>=1&&ordinaryMap(map)&&!s.template&&!p.ecoBusy&&to.every(pixel)&&inside(map,Math.floor(to[0]/8),Math.floor(to[1]/8))){
     s.xy=to.map(Math.round);s.at=t;s.credit=48;s.an='Idle_Down';s.linkGuard='';
     if(t-s.lastSave>=5000&&db.bodyClear(map,...s.xy)){s.lastSave=t;safeSave(p,s);}
     return true;
    }
    s.credit=Math.min(48,s.credit+Math.max(0,Math.min(250,t-s.at))*.36);s.at=t;
    const distance=to.every(pixel)?Math.hypot(to[0]-s.xy[0],to[1]-s.xy[1]):Infinity;
    const dungeon=spaces.get(s.instance)?.dungeon;
    if(p.hp<=0||distance>s.credit||!db.clear(map,s.xy,to)||dungeon&&!dungeon.clearPath({x:s.xy[0],y:s.xy[1]},{x:to[0],y:to[1]})){emit(p,'correct',{instance_id:s.instance,x:s.xy[0],y:s.xy[1]});return false;}
    s.credit-=distance;s.xy=to.map(Math.round);
    if(s.linkGuard&&rectangularAt(map,s.xy)!==s.linkGuard)s.linkGuard='';
    if(typeof m.an==='string'&&/^(Idle|Run|Attack|Jump|Dead)_(Up|Down|Left|Right)$/.test(m.an))s.an=m.an;
    if(t-s.lastSave>=5000){s.lastSave=t;safeSave(p,s);}
    return true;
   }
   case 'dungeon':{
    const dungeon=spaces.get(s.instance)?.dungeon;
    if(!dungeon||!['get','hit','interact'].includes(m.action))return error(p,'unsupported');
    dungeon.handle(p,{op:m.action,enemy:m.enemy,weapon:m.weapon,id:m.id});if(m.action!=='get')persistDungeon(spaces.get(s.instance));return true;
   }
   case 'pvp_hit':{
    const space=spaces.get(s.instance),stamp=now();
    if(map.pvp!==true||space?.dungeon||p.hid||p.ecoBusy)return false;
    if(!int(m.target_id)||stamp<(s.nextAttackAt||0)||db.water(map,...s.xy))return false;
    const target=players.get(m.target_id),v=target?.wmState;
    if(!target||target===p||!v||v.instance!==s.instance||!space?.members.has(target)||!authorized(target)||!membership(target,v)||target.hid||target.hp<=0||v.deadUntil)return false;
    if(stamp<(v.hurtAt||0)||!near(s.xy,v.xy,56)||db.water(map,...v.xy)||!db.clear(map,s.xy,v.xy))return false;
    s.nextAttackAt=stamp+350;
    v.hurtAt=stamp+850;
    const damage=Math.min(10,target.hp);
    target.hp-=damage;
    emit(target,'hurt',{instance_id:s.instance,hp:target.hp,damage,x:s.xy[0],y:s.xy[1]});
    if(target.hp===0)markDeath(target);
    return true;
   }
   case 'chunk':{
    const cx=m.cx,cy=m.cy;
    if(!int(cx)||!int(cy)||Math.abs(cx-Math.floor(s.xy[0]/(8*SIDE)))>4||Math.abs(cy-Math.floor(s.xy[1]/(8*SIDE)))>4)return error(p,'chunk_range');
    const hash=map.chunks[key(cx,cy)];
    if(!hash||hash!==m.hash)return error(p,'chunk_hash');
    const t=now();if(t-s.chunkAt>=1000){s.chunkAt=t;s.chunkCount=0;}
    if(++s.chunkCount>32)return error(p,'chunk_rate');
    try{emit(p,'chunk',{map_id:s.map,instance_id:s.instance,cx,cy,hash,raw:db.raw(map,cx,cy).toString('base64')});return true;}catch{return error(p,'chunk_corrupt');}
   }
   case 'portal':{
    const portal=runtimePortals.get(m.portal_id);
    if(!portal||portal.source!==s.map||!(portal.from_size?portalContact(map,s.xy,portal):near(s.xy,center(portal.from),10)))return error(p,'portal_distance');
    if(s.linkGuard===m.portal_id)return error(p,'link_locked');
    if(portal.from_size&&(db.solid(map,...s.xy)||db.water(map,...s.xy)))return error(p,'blocked');
    const c=config(p,portal.target,portal.template||'');
    if(!c)return error(p,'permission');
    const previous=s.back.at(-1);
    const returning=previous&&previous.map===c.map.id&&previous.instance===c.instance&&previous.map!==s.map;
    const back=returning?s.back.slice(0,-1):[...s.back,{map:s.map,template:s.template,instance:s.instance,xy:s.xy}];
    // Bound only transition history, not maps or instances; avoid unbounded recursive travel history.
    if(back.length>128)return error(p,'return_history');
    const xy=portal.to_size?arrival(c.map,portal.to,portal.to_size,!!db.doc.canonical_maps):center(portal.to);
    if(xy&&db.doc.canonical_maps&&c.policy==='shared'&&!c.template){
     const location=nativeLocation(c.map.id,xy);
     if(location)return nativeTransfer(p,c,xy,s.anchor,location);
    }
    return xy?attach(p,c,xy,s.anchor,back):error(p,'blocked');
   }
   case 'house_exit':{
    if(!houseAt(map,s.xy))return error(p,'portal_distance');
    if(s.linkGuard==='@house')return error(p,'link_locked');
    if(db.solid(map,...s.xy)||db.water(map,...s.xy))return error(p,'blocked');
    const b=s.back.at(-1);
    if(!b)return leave(p);
    const c=config(p,b.map,b.template);
    if(!c||c.instance!==b.instance)return error(p,'permission');
    return attach(p,c,b.xy,s.anchor,s.back.slice(0,-1));
   }
   case 'back':{
    const b=s.back.at(-1);if(!b)return leave(p);
    const c=config(p,b.map,b.template);
    if(!c||c.instance!==b.instance)return leave(p);
    return attach(p,c,b.xy,s.anchor,s.back.slice(0,-1));
   }
   case 'leave':return leave(p);
   default:return error(p,'unsupported');
  }
 }
 function markDeath(p){
  const s=p.wmState;if(!s||s.deadUntil)return;
  p.hp=0;s.deadUntil=now()+RESPAWN_MS;s.an='Dead_Down';s.credit=0;
  safeSave(p,s);
 }
 function respawn(p,space){
  const s=p.wmState,map=db.maps.get(s.map),spawn=map.arrival_size?arrival(map,houseOrigin(map),map.arrival_size):localSpawn(map);
  const clear=xy=>db.bodyClear(map,...xy)&&!space.dungeon?.blocked(...xy);
  const xy=spawn&&clear(spawn)?spawn:clear(s.xy)?s.xy:null;
  p.hp=Math.max(1,p.hm||1);s.deadUntil=0;s.an='Idle_Down';s.at=now();s.credit=16;s.hurtAt=now()+2000;
  if(xy)s.xy=[...xy];
  s.linkGuard=rectangularAt(map,s.xy);
  emit(p,'respawn',{instance_id:s.instance,hp:p.hp,x:s.xy[0],y:s.xy[1]});
  if(!xy){leave(p);return;}
  safeSave(p,s);
 }
 function regional(map,xy,radius){
  const result=[];
  for(let cy=Math.floor((xy[1]-radius)/512);cy<=Math.floor((xy[1]+radius)/512);cy++)
   for(let cx=Math.floor((xy[0]-radius)/512);cx<=Math.floor((xy[0]+radius)/512);cx++)
    for(const e of map.entityRegions.get(key(cx,cy))||[])if(near(e.xy,xy,radius))result.push(e);
  return result;
 }
 function simulate(space){
  const map=db.maps.get(space.map),stamp=now(),delta=Math.min(.2,Math.max(0,(stamp-space.lastTick)/1000));
  space.lastTick=stamp;
  const wanted=new Map(),members=[...space.members].filter(p=>p.wmState&&authorized(p)&&membership(p,p.wmState));
  for(const p of members)for(const e of regional(map,p.wmState.xy,1024))wanted.set(e.id,e);
  for(const [id,e] of wanted){
   if(e.kind!=='monster')continue;
   if(!space.entities.has(id)){
    const mob={...e,xy:[...e.xy],hp:e.max,readyAt:0,face:'Down',walking:false,hitAt:0,loaded:!economy};
    space.entities.set(id,mob);
    if(economy){
     mob.loading=true;
     const source='wm:'+space.id+':'+id;
     economy.pool.query('SELECT state FROM graal_reward_sources WHERE source_id=$1',[source]).then(row=>{
      if(row.rowCount){const h=row.rows[0].state;mob.hp=h.hp;mob.readyAt=h.readyAt;}
      mob.loaded=true;
     }).catch(()=>{mob.retryAt=now()+1000;}).finally(()=>{mob.loading=false;});
    }
   }
   const m=space.entities.get(id);
   if(!m.loaded){
    if(!m.loading&&(m.retryAt||0)<=stamp)space.entities.delete(id);
    continue;
   }
   if(m.hp<=0){if(m.readyAt<=stamp&&!m.pending){m.hp=m.max;m.xy=[...e.xy];}else continue;}
   if(m.pending)continue;
   const targets=members.filter(p=>p.hp>0&&!p.hid&&near(p.wmState.xy,m.xy,120)&&near(p.wmState.xy,e.xy,200));
   const target=targets.sort((a,b)=>Math.hypot(a.wmState.xy[0]-m.xy[0],a.wmState.xy[1]-m.xy[1])-Math.hypot(b.wmState.xy[0]-m.xy[0],b.wmState.xy[1]-m.xy[1]))[0];
   const goal=target?target.wmState.xy:e.xy,dx=goal[0]-m.xy[0],dy=goal[1]-m.xy[1],distance=Math.hypot(dx,dy);
   m.walking=false;
   if(target&&distance<=18){
    if(stamp>=m.hitAt&&stamp>=(target.wmState.hurtAt||0)&&db.clear(map,m.xy,goal)){
     m.hitAt=stamp+1400;target.wmState.hurtAt=stamp+850;
     const damage=Math.max(1,3+Math.floor(m.lv/2));
     target.hp=Math.max(0,target.hp-damage);
     emit(target,'hurt',{instance_id:target.wmState.instance,hp:target.hp,damage,x:m.xy[0],y:m.xy[1]});
     if(target.hp===0)markDeath(target);
    }
   }else if(distance>2){
    const step=Math.min(distance,40*delta),to=[m.xy[0]+dx/distance*step,m.xy[1]+dy/distance*step];
    if(db.clear(map,m.xy,to)&&!db.water(map,...to)){m.xy=to;m.walking=true;m.face=Math.abs(dx)>Math.abs(dy)?(dx<0?'Left':'Right'):(dy<0?'Up':'Down');}
   }
  }
  for(const [id,m] of space.entities)if(!wanted.has(id)&&!m.pending&&!m.loading)space.entities.delete(id);
 }
 async function economic(p,m){
  const s=p.wmState,account=p.acc;
  const reply=result=>{if(authorized(p)&&p.acc===account){if(m.looks_delta===1)result=compactEconomyResult(result,m.looks_etag);send(p.ws,{t:'eco',account,rid:m.rid,op:m.op,...result});}};
  const auth=()=>authorized(p)&&p.acc===account&&p.wmState===s&&membership(p,s)&&(m.op==='sync'||(!s.deadUntil&&p.hp>0));
  if(!s||!auth()||m.wm_instance_id!==s.instance||m.wm_map_id!==s.map)return reply({ok:false,code:'session_changed'});
  if(!economy||typeof m.rid!=='string'||!/^[a-f0-9]{32}$/.test(m.rid))return reply({ok:false,code:'invalid_request'});
  if(p.ecoBusy)return reply({ok:false,code:'busy'});
  const t=now();if(t-(p.wmEcoAt||0)>=1000){p.wmEcoAt=t;p.wmEcoCount=0;}
  if((p.wmEcoCount=(p.wmEcoCount||0)+1)>30)return reply({ok:false,code:'busy'});
  const map=db.maps.get(s.map),space=spaces.get(s.instance);
  const actor={...p,ok:1,in:0,x:s.xy[0],y:s.xy[1],groundDrops:false};
  const fingerprint=digest([s.instance,m.op,m.entity_id,m.index,m.quote,m.kind,m.hat,...(m.op==='wm_pickup'?[m.id]:[])]);
  p.ecoBusy=true;
  try{
   let result;
   if(m.op==='sync')result={state:await economy.ensure(account)};
   else if(m.op==='equip')result=await economy.equip(actor,{op:'equip',rid:m.rid,hat:m.hat,instance_id:s.instance},auth);
   else if(m.op==='catalog'||m.op==='buy'){
    const e=map.entities.get(m.entity_id);
    if(!e||e.kind!=='npc')throw Object.assign(Error('shop_out_of_range'),{code:'shop_out_of_range'});
    if(m.op==='catalog'&&(!near(s.xy,e.xy,48)||p.hp<=0))throw Object.assign(Error('shop_out_of_range'),{code:'shop_out_of_range'});
    const npc={x:e.xy[0],y:e.xy[1],nm:e.nm,it:e.it};
    if(m.op==='catalog')result={items:offers(npc),entity_id:e.id,x:m.x,y:m.y,state:await economy.ensure(account)};
    else result=await economy.transact(account,m.rid,fingerprint,state=>{
     if(!auth())throw Object.assign(Error('session_changed'),{code:'session_changed'});
     if(!near(s.xy,e.xy,48)||p.hp<=0)throw Object.assign(Error('shop_out_of_range'),{code:'shop_out_of_range'});
     const item=npc.it[m.index];if(!int(m.index)||!item||digest(item)!==m.quote)throw Object.assign(Error('shop_changed'),{code:'shop_changed'});
     return buy(state,item,actor);
    },auth);
   }else if(m.op==='consume'&&m.kind==='pot'){
    result=await economy.consume(actor,{op:'consume',rid:m.rid,kind:'pot',instance_id:s.instance},auth);
   }else if(m.op==='wm_pickup'){
    result=await economy.transact(account,m.rid,fingerprint,state=>{
     if(!auth())throw Object.assign(Error('session_changed'),{code:'session_changed'});
     const list=state.wm_drops||[],index=list.findIndex(d=>d.id===m.id&&d.instance===s.instance&&d.map===s.map&&d.expires>Date.now());
     if(index<0)throw Object.assign(Error('drop_unavailable'),{code:'drop_unavailable'});
     const d=list[index];
     if(p.hp<=0||!near(s.xy,[d.x,d.y],24)||!db.clear(map,s.xy,[d.x,d.y]))throw Object.assign(Error('source_out_of_range'),{code:'source_out_of_range'});
     const key=d.k===''?'gl':d.k,cap=key==='gl'?1000000000:key==='a'?60:30;
     if(!['gl','a','b'].includes(key)||!int(d.v)||d.v<1)throw Object.assign(Error('invalid_source'),{code:'invalid_source'});
     if(state[key]>=cap)throw Object.assign(Error('capacity'),{code:'capacity'});
     const collected=Math.min(d.v,cap-state[key]);state[key]+=collected;list.splice(index,1);
     return {drop_id:d.id,collected,kind:d.k};
    },auth);
   }else if(m.op==='wm_hit'){
    let mob;
    let claimed=false;
    try{
     result=await economy.transact(account,m.rid,fingerprint,async(state,sql)=>{
      if(!auth())throw Object.assign(Error('session_changed'),{code:'session_changed'});
      mob=space.entities.get(m.entity_id);
      if(!mob||!mob.loaded||mob.pending||!near(s.xy,mob.xy,56)||p.hp<=0||db.water(map,...s.xy)||!db.clear(map,s.xy,mob.xy))throw Object.assign(Error('invalid_source'),{code:'invalid_source'});
      mob.pending=true;claimed=true;
      if((state.nextHit||0)>now()||(s.nextAttackAt||0)>now())throw Object.assign(Error('cooldown'),{code:'cooldown'});
      const source='wm:'+s.instance+':'+mob.id;
      const initial={hp:mob.max,readyAt:0,hitAt:0};
      await sql.query('INSERT INTO graal_reward_sources(source_id,state) VALUES($1,$2) ON CONFLICT DO NOTHING',[source,JSON.stringify(initial)]);
      const row=await sql.query('SELECT state FROM graal_reward_sources WHERE source_id=$1 FOR UPDATE',[source]);
      const health=row.rows[0].state;
      if(health.hp<=0){if(health.readyAt>now())throw Object.assign(Error('cooldown'),{code:'cooldown'});health.hp=mob.max;}
      if(health.hitAt>now())throw Object.assign(Error('cooldown'),{code:'cooldown'});
      const damage=Math.max(3,Math.round(state.lvl*5+30+state.up*8)-TYPES[mob.k][1]-mob.lv*3-6);
      health.hp=Math.max(0,health.hp-damage);health.hitAt=now()+MONSTER_HIT_INV_MS;state.nextHit=now()+350;
      let reward=0;
      if(health.hp===0){health.readyAt=now()+30000;const award=p.groundDrops?(kind,value)=>{
       const drops=state.wm_drops||(state.wm_drops=[]);if(drops.length>=300)return false;
       const xy=mob.xy.map(Math.round);if(!db.bodyClear(map,...xy))return false;
       drops.push({id:'w-'+digest([s.instance,m.rid,kind]).slice(0,32),instance:s.instance,map:s.map,x:xy[0],y:xy[1],v:value,k:kind,expires:Date.now()+15000});return true;
      }:null;reward=rewardMonsterKill(state,actor,{x:mob.xy[0],y:mob.xy[1]},mob.k,mob.lv,m.rid,award);}
      await sql.query('UPDATE graal_reward_sources SET state=$2 WHERE source_id=$1',[source,JSON.stringify(health)]);
      return {entity_id:mob.id,hp:health.hp,readyAt:health.readyAt,damage,reward,dead:health.hp===0};
     },auth);
     if(!result.duplicate){mob.hp=result.hp;mob.readyAt=result.readyAt;s.nextAttackAt=now()+350;}
    }finally{if(claimed)mob.pending=false;}
   }else throw Object.assign(Error('invalid_request'),{code:'invalid_request'});
   if(!auth())return reply({ok:false,code:'session_changed'});
   if(result.effect&&!result.duplicate){if(result.effect==='heal')p.hp=p.hm;else if(result.effect.startsWith('hp:'))p.hp=Math.min(p.hm,p.hp+Number(result.effect.slice(3)));}
   reply({ok:true,...result});
  }catch(e){reply({ok:false,code:['invalid_request','session_changed','shop_out_of_range','shop_changed','insufficient_glims','already_owned','capacity','unknown_item','not_owned','empty','request_conflict','invalid_source','cooldown','drop_unavailable','source_out_of_range'].includes(e.code)?e.code:'temporarily_unavailable'});}
  finally{p.ecoBusy=false;}
 }
 function tick(){
  for(const space of spaces.values()){
   if(space.dungeon){
    if(space.emptyAt!==null&&now()-space.emptyAt>=30000){persistDungeon(space);spaces.delete(space.id);continue;}
    space.dungeon.tick();
     if(now()-space.lastPersist>=5000){space.lastPersist=now();persistDungeon(space);}
   }
   simulate(space);
   for(const p of [...space.members]){
    const s=p.wmState;
    if(!s||players.get(p.id)!==p||!authorized(p)){disconnect(p);continue;}
    if(!membership(p,s)){leave(p);continue;}
    if(p.hp<=0||s.deadUntil){markDeath(p);if(now()>=s.deadUntil)respawn(p,space);if(p.wmState!==s)continue;}
    if(p.ws.bufferedAmount>256*1024)continue;
    const rows=[];
    for(const q of space.members){
     const v=q.wmState;
     if(!v||v.instance!==space.id||players.get(q.id)!==q||!authorized(q)||!membership(q,v)||q.hid||!near(s.xy,v.xy,2048))continue;
     rows.push({id:q.id,x:v.xy[0],y:v.xy[1],nm:q.nm||'Jogador',an:v.an,b:q.b||0,h:q.h||0,s:q.s||.6,hp:q.hp||0,hm:q.hm||0,lv:q.lv||1,sw:db.water(db.maps.get(v.map),...v.xy)?1:0});
    }
    const map=db.maps.get(s.map);
    const entities=regional(map,s.xy,1024).map(e=>{
     if(e.kind==='npc')return {id:e.id,kind:e.kind,x:e.xy[0],y:e.xy[1],nm:e.nm,fl:e.fl};
     const m=space.entities.get(e.id);
     return m?.loaded?{id:m.id,kind:'monster',k:m.k,lv:m.lv,hp:m.hp,hm:m.max,x:m.xy[0],y:m.xy[1],face:m.face,walking:m.walking}:null;
    }).filter(Boolean);
    const drops=(economy?.peek(p.acc)?.wm_drops||[]).filter(d=>d.instance===s.instance&&d.map===s.map&&d.expires>Date.now()&&near(s.xy,[d.x,d.y],1024));
    emit(p,'state',{instance_id:s.instance,self_hp:p.hp,players:rows,entities,drops});
   }
  }
 }
 function disconnect(p){if(!p.wmState)return;if(p.hp<=0)markDeath(p);safeSave(p,p.wmState);detach(p);}
 return {version:db.version,handle,economic,tick,disconnect,leave,db,spaces,matchContext,matchFor,observeNative,isActive:p=>!!p?.wmState};
}
module.exports={create,load,SIDE,BYTES,WATER_BYTES};
