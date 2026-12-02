'use strict';
const fs=require('node:fs'),crypto=require('node:crypto');
const {error,digest,questEvent}=require('./economy');
const {playerInside,X,Y}=require('./zelda-harvest');
const {MONSTER_HIT_INV_MS}=require('./combat-timing');
class ZeldaMonsterRewards{
 constructor(file,economy){
  this.economy=economy;this.sources=new Map();this.health=new Map();this.original=new Map();
  for(const a of JSON.parse(fs.readFileSync(file,'utf8'))){
   if(this.sources.has(a.id)||!Number.isInteger(a.lv)||a.lv<1||a.lv>100)throw Error('Invalid Zelda monster catalog');
   const e=a.lv-1;
   this.sources.set(a.id,{...a,homeX:X+(a.x+1)*8,homeY:Y+(a.y+1)*8,maxHP:Math.round(a.base_hp*(1+.15*e)),xp:Math.round(a.base_xp*(1+.2*e)),def:a.base_res*2+Math.floor(e/3)*2+a.lv*3+Math.round(a.base_def+e*1.5)});
  }
  this.original=new Map(this.sources);
 }
 updateSpawns(add,rem){
  const removed=new Set(rem);
  const next=new Map();
  for(const [id,s] of this.original){
   if(!removed.has(s.homeX+','+(s.homeY+80000)))next.set(id,s);
  }
  const templates=new Map([...this.original.values()].map(s=>[s.type,s]));
  for(const a of add){
   if(!/^zelda_[0-6]$/.test(a.k)||!Number.isSafeInteger(a.id))continue;
   const x=a.x,y=a.y-80000;
   if(x<X||x>=X+4096||y<Y||y>=Y+4096)continue;
   const t=templates.get(Number(a.k.slice(6)));if(!t)continue;
   const lv=Math.max(1,Math.min(100,a.lv|0)),e=lv-1,id='admin:'+a.id;
   next.set(id,{...t,id,lv,homeX:x,homeY:y,gx:Math.floor((x-X)/512),gy:Math.floor((y-Y)/512),maxHP:Math.round(t.base_hp*(1+.15*e)),xp:Math.round(t.base_xp*(1+.2*e)),def:t.base_res*2+Math.floor(e/3)*2+lv*3+Math.round(t.base_def+e*1.5)});
  }
  this.sources=next;
 }
 async init(){
  const rows=await this.economy.pool.query("SELECT source_id,state FROM graal_reward_sources WHERE source_id LIKE 'zelda-mob:%'");
  for(const r of rows.rows)if(this.sources.has(r.source_id.slice(10)))this.health.set(r.source_id.slice(10),r.state);
 }
 signature(s){return digest([s.id,s.lv,s.maxHP,s.xp,s.def]);}
 fresh(s){return {hp:s.maxHP,next:0,hit:0,signature:this.signature(s)};}
 snapshot(){
  const now=Date.now();
  return [...this.sources.values()].map(s=>{const m=this.health.get(s.id);return [s.id,m&&m.signature===this.signature(s)&&(m.hp>0||m.next>now)?m.hp:s.maxHP];});
 }
 validate(p,m){
  const s=this.sources.get(m.sid);
  if(!s||!playerInside(p)||!Number.isSafeInteger(m.x)||!Number.isSafeInteger(m.y))throw error('invalid_source');
  const sx=X+s.gx*512,sy=Y+s.gy*512;
  if(m.x<X||m.x>=X+4096||m.y<Y||m.y>=Y+4096||Math.hypot(m.x-s.homeX,m.y-s.homeY)>512||Math.hypot(m.x-p.ix,m.y-p.iy)>32)throw error('source_out_of_range');
  if(!/^Attack_(Up|Down|Left|Right)$/i.test(String(p.ia||''))&&Date.now()-(p.zeldaAttackAt||0)>550)throw error('invalid_source');
  return s;
 }
 async hit(p,m,authorized){
  const result=await this.economy.transact(p.acc,m.rid,digest([m.op,m.sid,m.x,m.y]),async(state,db)=>{
   const s=this.validate(p,m),key='zelda-mob:'+s.id,now=Date.now();
   if((state.nextHit||0)>now)throw error('cooldown');
   await db.query('INSERT INTO graal_reward_sources(source_id,state) VALUES($1,$2) ON CONFLICT DO NOTHING',[key,JSON.stringify(this.fresh(s))]);
   const row=await db.query('SELECT state FROM graal_reward_sources WHERE source_id=$1 FOR UPDATE',[key]);
   let mob=row.rows[0].state;
   if(mob.signature!==this.signature(s))mob=this.fresh(s);
   if(mob.hp<=0){if(mob.next>now)throw error('cooldown');mob=this.fresh(s);}
   if(mob.hit>now)throw error('cooldown');
   this.validate(p,m);
   const damage=Math.max(3,Math.round(state.lvl*5+30+state.up*8+crypto.randomInt(1,20))-s.def);
   mob.hp=Math.max(0,mob.hp-damage);mob.hit=now+MONSTER_HIT_INV_MS;state.nextHit=now+350;
   let xp=0,reward=0;
   if(mob.hp===0){
    mob.next=now+30000;xp=s.xp;state.kills++;state.exp+=xp;
    while(state.exp>=100){state.exp-=100;state.lvl=Math.min(999,state.lvl+1);}
    questEvent(state,'kill');questEvent(state,'mon');
    if(crypto.randomInt(100)<70){const roll=crypto.randomInt(100);reward=roll>=95?30:roll>=60?5:1;state.gl=Math.min(1000000000,state.gl+reward);}
   }
   if(!authorized())throw error('session_changed');
   await db.query('UPDATE graal_reward_sources SET state=$2 WHERE source_id=$1',[key,JSON.stringify(mob)]);
   return {sid:s.id,hp:mob.hp,damage,xp,reward,mob};
  },authorized);
  if(!result.duplicate)this.health.set(result.sid,result.mob);
  return result;
 }
}
module.exports={ZeldaMonsterRewards};