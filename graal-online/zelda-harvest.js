'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const PLACE='zelda_online', W=512,H=512, TILE=8, X=172032,Y=81920, REGROW=15000;
const fail=code=>Object.assign(new Error(code),{code});
const key=(x,y)=>x+','+y;
const inside=(x,y)=>Number.isFinite(x)&&Number.isFinite(y)&&x>=X&&y>=Y&&x<X+W*TILE&&y<Y+H*TILE;
function playerInside(p){
 return !!p.ok&&!!p.in&&p.hp>0&&!p.hid&&!p.spar&&!p.football&&!p.ctf&&!p.fishing&&inside(p.ix,p.iy);
}
function validatePickup(p,d){
 if(d.place!==PLACE||!playerInside(p)||!inside(d.x,d.y))throw fail('invalid_source');
 if(Math.hypot(p.ix-d.x,p.iy-d.y)>24)throw fail('source_out_of_range');
}
class ZeldaHarvest {
 constructor(file,economy){
  const m=JSON.parse(fs.readFileSync(file,'utf8'));if(m.w!==W||m.h!==H||!Array.isArray(m.groups))throw Error('Invalid Zelda harvest manifest');
  this.sources=new Map();this.cuts=new Map();this.economy=economy;
  for(const [x,y,t] of m.groups){if(!Number.isInteger(x)||!Number.isInteger(y)||x<0||y<0||x>=W-1||y>=H-1||![2,420].includes(t))throw Error('Invalid Zelda source');this.sources.set(key(x,y),t);}
 }
 validate(p,m){
  if(!playerInside(p)||!p.groundDrops||!Number.isInteger(m.x)||!Number.isInteger(m.y)||!this.sources.has(key(m.x,m.y)))throw fail('invalid_source');
  const x=X+(m.x+1)*TILE,y=Y+(m.y+1)*TILE;
  if(Math.hypot(p.ix-x,p.iy-y)>36)throw fail('source_out_of_range');
  if(!/^Attack_(Up|Down|Left|Right)$/i.test(String(p.ia||''))&&Date.now()-(p.zeldaAttackAt||0)>550)throw fail('invalid_source');
  return {x,y};
 }
 async cut(p,m,authorized){
  return this.economy.transact(p.acc,m.rid,crypto.createHash('sha256').update(JSON.stringify(['zelda_grass',m.x,m.y])).digest('hex'),async(state,db)=>{
   this.validate(p,m);const k='zelda:'+key(m.x,m.y);
   await db.query('INSERT INTO graal_reward_sources(source_id,state) VALUES($1,$2) ON CONFLICT DO NOTHING',[k,JSON.stringify({next:0})]);
   const row=await db.query('SELECT state FROM graal_reward_sources WHERE source_id=$1 FOR UPDATE',[k]);
   const now=Date.now();if(row.rows[0].state.next>now)throw fail('cooldown');
   const at=this.validate(p,m);
   const until=now+REGROW;
   await db.query('UPDATE graal_reward_sources SET state=$2 WHERE source_id=$1',[k,JSON.stringify({next:until})]);
   if(!authorized())throw fail('session_changed');
   let reward=0,drop;
   if(crypto.randomInt(100)<45){
    reward=crypto.randomInt(100)<15?5:1;
    const drops=state.drops||(state.drops=[]);
    if(drops.length>=300)reward=0;
    else{drop={id:'r-'+crypto.createHash('sha256').update('zelda:'+m.rid).digest('hex').slice(0,32),place:PLACE,x:at.x,y:at.y,v:reward,k:'',pop:1,expires:now+REGROW};drops.push(drop);}
   }
   return {reward,source:key(m.x,m.y),cut:{x:m.x,y:m.y,until},...(drop?{drop}:{})};
  },authorized);
 }
 remember(c){
  if(c&&this.sources.has(key(c.x,c.y))&&c.until>Date.now())this.cuts.set(key(c.x,c.y),c);
 }
 snapshot(){
  const now=Date.now(),a=[];
  for(const [k,c] of this.cuts){if(c.until<=now)this.cuts.delete(k);else a.push([c.x,c.y,c.until-now]);}
  return a;
 }
}
module.exports={ZeldaHarvest,validatePickup,playerInside,PLACE,X,Y};