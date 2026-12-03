'use strict';
const {randomBytes}=require('node:crypto');
module.exports=function createRoomInvites({players,emit,now,roomOf,canJoin,roomLive,error}){
 const pending=new Map(),last=new Map();
 const nick=p=>String(p?.nm||'Jogador').slice(0,32);
 function sweep(){
  const t=now();
  for(const [id,v] of pending)if(v.until<=t||players.get(id)!==v.target||players.get(v.from.id)!==v.from||!roomLive(v.room)||roomOf(v.from.id)!==v.room||v.room.host!==v.from.id||v.room.match)pending.delete(id);
  for(const [id,at] of last)if(t-at>60000||!players.has(id))last.delete(id);
 }
 function send(p,m){
  sweep();const r=roomOf(p.id),t=now();
  if(!r||r.match||r.host!==p.id)return error(p,'Somente o anfitrião pode convidar na sala de espera.');
  if(r.members.size>=r.size*2)return error(p,'A sala está cheia.');
  if(t-(last.get(p.id)??-Infinity)<3000)return error(p,'Aguarde alguns segundos antes de convidar novamente.');
  const name=typeof m.name==='string'?m.name.trim().slice(0,32).toLowerCase():'';
  const targetId=Number.isSafeInteger(m.target)?m.target:null;
  if(targetId===null&&!name)return error(p,'Selecione um jogador.');
  const found=[...players.values()].filter(q=>q!==p&&!q.hid&&(targetId!==null?q.id===targetId:String(q.nm||'').toLowerCase()===name)&&canJoin(q)&&!roomOf(q.id));
  if(found.length!==1)return error(p,'Jogador indisponível ou nome não encontrado/ambíguo.');
  const target=found[0];
  if(pending.has(target.id))return error(p,'Este jogador já tem um convite pendente.');
  last.set(p.id,t);
  const token=randomBytes(16).toString('hex');
  pending.set(target.id,{token,from:p,target,room:r,until:t+60000});
  emit(target,{op:'room_invite',token,fromName:nick(p),roomName:String(r.name).slice(0,32),size:r.size,expires:60});
  emit(p,{op:'notice',message:'Convite enviado para '+nick(target)+'.'});
 }
 function reply(p,m){
  sweep();const v=pending.get(p.id);
  if(!v||typeof m.token!=='string'||v.token!==m.token){error(p,'Convite inválido ou expirado.');return null;}
  pending.delete(p.id);
  if(m.accept!==true)return null;
  if(!canJoin(p)||roomOf(p.id)||v.room.members.size>=v.room.size*2){error(p,'Não é possível entrar nessa sala agora.');return null;}
  const counts=[0,0];for(const entry of v.room.members.values())counts[entry.team]++;
  const team=counts[0]<=counts[1]?0:1;
  return {room:v.room,team};
 }
 return {send,reply,sweep,disconnect(id){pending.delete(id);last.delete(id);for(const [target,v]of pending)if(v.from.id===id)pending.delete(target);}};
};
