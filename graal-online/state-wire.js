'use strict';
const STATE_FIELDS=["id","ct","ak","ad","x","y","nm","gt","an","al","b","h","s","sw","mt","bl","bp","ba","bw","bx","by","r","tp","lv","hp","hm","kl","ctf","cy","ac","fl","hb","hs","hw","in","ix","iy","ia"], ROSTER_FIELDS=["id","nm","b","h","lv","busy"];
const STATE_SET=new Set(STATE_FIELDS),ROSTER_SET=new Set(ROSTER_FIELDS);
function pack(row,fields){const known=fields===STATE_FIELDS?STATE_SET:ROSTER_SET,a=fields.map(k=>row[k]??null),extra={};for(const [k,v] of Object.entries(row))if(v!==undefined&&(!known.has(k)||v===null))extra[k]=v;if(Object.keys(extra).length)a.push(extra);return a;}
module.exports={STATE_FIELDS,ROSTER_FIELDS,state:row=>pack(row,STATE_FIELDS),roster:row=>pack(row,ROSTER_FIELDS)};

function delta(base,next){
 const out=[next[0]];
 for(let i=1;i<=STATE_FIELDS.length;i++){
  const a=base[i]??null,b=next[i]??null;
  if(a===b)continue;
  if(typeof a==='object'&&typeof b==='object'&&JSON.stringify(a)===JSON.stringify(b))continue;
  out.push(i,b);
 }
 return out;
}
function createTracker(){
 let epoch=0,latest=new Map(),rosterText='';
 return {
  get epoch(){return epoch;},
  movement(row){
   const packed=pack(row,STATE_FIELDS),base=latest.get(row.id);
   return {full:JSON.stringify([row.id,-1,packed]),delta:base?JSON.stringify(delta(base,packed)):null};
  },
  prepare(entries,roster){
   const prev=epoch,previous=latest;
   epoch++;latest=new Map();
   const rows=entries.map(([p,row])=>{
    const packed=pack(row,STATE_FIELDS);latest.set(row.id,packed);
    const base=previous.get(row.id);
    return {p,id:row.id,full:[row.id,-1,packed],delta:base?delta(base,packed):null};
   });
   const online=JSON.stringify(roster.map(row=>pack(row,ROSTER_FIELDS))),changed=online!==rosterText;
   rosterText=online;
   return {prev,epoch,rows,online,changed,keyframe:epoch%10===0};
  },
  snapshot(prepared,self,bots,visible){
   const useBase=!prepared.keyframe&&self.deltaEpoch===prepared.prev&&self.deltaIds instanceof Set&&prepared.prev>0;
   const ids=[],updates=[],nextIds=new Set();
   for(const r of prepared.rows){
    if(!visible(r.p,self))continue;
    ids.push(r.id);nextIds.add(r.id);
    const d=useBase&&self.deltaIds.has(r.id)?r.delta:null;
    if(!d)updates.push(r.full);else if(d.length>1)updates.push(d);
   }
   for(const bot of bots){ids.push(bot.id);updates.push([bot.id,-1,pack(bot,STATE_FIELDS)]);}
   const packet={t:'st',fmt:2,epoch:prepared.epoch,base:useBase?prepared.prev:0,ids,p:updates};
   if(!useBase||prepared.changed)packet.online=JSON.parse(prepared.online);
   return {packet,ids:nextIds};
  }
 };
}
module.exports.delta=delta;
module.exports.createTracker=createTracker;
