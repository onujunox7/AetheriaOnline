'use strict';
const { randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const {pageRequest,roomPage}=require('./world-match-scope');
const SIZES = [1,2,3,4,5], DURATIONS = [120,180,240,300,420,600];
module.exports = function makeRoomLobby({players,emit,eligible,now,launch,isRunning,legacyBusy,onQueue=()=>{},positions=null,allowBots=false,rules={}}) {
  const allowedSizes=rules.sizes||SIZES,allowedDurations=rules.durations||DURATIONS;const rooms = new Map(), membership = new Map(), watching = new Map(), subscribers = new Map(), attempts = new Map();
  let nextId = 1, lastPublish = -Infinity;
  const pages=new Map();
  const err=(p,message)=>{emit(p,{op:'error',message});return true;};
  const counts=r=>[0,1].map(team=>[...r.members.values()].filter(v=>v.team===team).length);
  const name=id=>String(players.get(id)?.nm||'Jogador').slice(0,32);
  const validPassword=v=>typeof v==='string'&&v.length<=16;
  // Senhas efemeras: chave secreta em memoria e salt por sala; sem KDF sincrona no loop de 50 ms.
  const key=randomBytes(32);
  const digest=(value,salt)=>createHmac('sha256',key).update(salt).update(value,'utf8').digest();
  function verify(p,r,password) {
    const key=p.id, t=now(), a=attempts.get(key);
    if(a&&a.until>t) return false;
    if(!r.hash) return true;
    if(validPassword(password)&&timingSafeEqual(digest(password,r.salt),r.hash)){attempts.delete(key);return true;}
    const n=a&&t-a.at<30000?a.n+1:1;
    attempts.set(key,{n,at:t,until:n>=5?t+30000:0});return false;
  }
  function summary(r){
    return {id:r.id,name:r.name,host:r.host,hostName:name(r.host),size:r.size,duration:r.duration,
      players:r.members.size,max:r.size*2,spectators:r.watchers.size,status:r.match?(r.match.phase==='finished'?'finished':'playing'):'waiting',lock:!!r.hash,bots:!!r.bots,...(rules.summary?.(r)||{})};
  }
  function pick(r,team,id,position,slot){
    if(!positions)return {team};
    const available=positions.filter(v=>![...r.members].some(([pid,m])=>pid!==id&&m.team===team&&m.position===v[0]&&m.positionSlot===v[1]));
    const selected=position===undefined?available[0]:available.find(v=>v[0]===position&&v[1]===slot);
    return selected?{team,position:selected[0],positionSlot:selected[1]}:null;
  }
  function detail(r,id){
    const lineups=[[],[]]; for(const [pid,m] of r.members)lineups[m.team].push({id:pid,nm:name(pid),slot:lineups[m.team].length,host:r.host===pid,...(positions?{position:m.position,positionSlot:m.positionSlot}:{})});
    return {...summary(r),lineups,team:r.members.get(id)?.team??-1,isHost:r.host===id,invites:true,canStart:!r.match&&r.host===id&&(rules.canStart?rules.canStart(r,counts(r)):(r.bots||counts(r).every(Boolean))),...(positions?{positionSelection:true}:{})};
  }
  function sendLobby(p){
    if(!p)return;
    const r=rooms.get(membership.get(p.id));
    emit(p,{op:'lobby',...roomPage(rooms,pages,p.id,summary),room:r?detail(r,p.id):null,watching:watching.get(p.id)||0,sizes:allowedSizes,durations:allowedDurations});
  }
  function publish(){for(const id of new Set([...subscribers.keys(),...membership.keys(),...watching.keys()]))sendLobby(players.get(id));}
  function unwatch(id){const r=rooms.get(watching.get(id));r?.watchers.delete(id);watching.delete(id);}
  function remove(id){
    const r=rooms.get(membership.get(id));membership.delete(id);
    if(!r)return;
    onQueue(players.get(id),false);
    r.members.delete(id);
    if(r.host===id)r.host=r.members.keys().next().value;
    if(!r.members.size)close(r);
  }
  function close(r){for(const id of r.members.keys()){membership.delete(id);onQueue(players.get(id),false);}
    for(const id of r.watchers){subscribers.set(id,now());watching.delete(id);}rooms.delete(r.id);}
  const invites=require("./match-room-invites")({players,emit,now,roomOf:id=>rooms.get(membership.get(id)),canJoin:p=>eligible(p)&&!legacyBusy(p)&&!watching.has(p.id),roomLive:r=>rooms.get(r.id)===r,error:err});
  function handle(p,m){
    if(!p)return false;
    const op=m.op,id=p.id,r=rooms.get(membership.get(id));
    if(op==='invite'&&m.version===2){invites.send(p,m);return true;}
    if(op==='invite_reply'&&m.version===2){const accepted=invites.reply(p,m);if(accepted){const {room,team}=accepted;const choice=pick(room,team,id);if(choice){room.members.set(id,choice);membership.set(id,room.id);onQueue(p,true);publish();emit(p,{op:'invite_joined'});}}return true;}
    if(op==='get'&&m.version===2){pageRequest(pages,id,m);subscribers.set(id,now());sendLobby(p);return true;}
    if(op==='leave'&&r){subscribers.set(id,now());remove(id);publish();return !r.match;}
    if(op==='unwatch'||(op==='leave'&&watching.has(id))){subscribers.set(id,now());unwatch(id);publish();return true;}
    if(op==='room_position'&&!positions)return false;
    if(!['create','join','watch','team','config','start','room_position'].includes(op))return false;
    if(op==='join'&&m.version!==2)return false;
    if(['create','join','watch'].includes(op)){
      if(m.version!==2)return err(p,'Atualize o jogo para usar salas.');
      if(!eligible(p)||legacyBusy(p)||r)return err(p,'Saia de outras partidas ou salas primeiro.');
      const target=rooms.get(m.room);
      if(op!=='create'&&(!target||!verify(p,target,m.password??'')))return err(p,'Sala inexistente, senha incorreta ou acesso temporariamente bloqueado.');
      if(op==='watch'){
        if(target.watchers.size>=32)return err(p,'Plateia cheia.');
        unwatch(id);target.watchers.add(id);watching.set(id,target.id);publish();return true;
      }
      if(![0,1].includes(m.team))return err(p,'Escolha um time.');
      let room=target;
      if(op==='create'){
        if(!allowedSizes.includes(m.size)||!allowedDurations.includes(m.duration)||!validPassword(m.password??'')||typeof m.name!=='string')return err(p,'Configuração de sala inválida ou limite atingido.');
        const salt=randomBytes(16),password=m.password||'';
        room={id:nextId++,name:m.name.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,24)||'Sala de '+name(id),host:id,size:m.size,duration:m.duration,bots:allowBots&&m.bots===true,salt,hash:password?digest(password,salt):null,members:new Map(),watchers:new Set(),match:null};
        if(rules.create&&!rules.create(room,m,p))return err(p,"Modo indisponível.");rooms.set(room.id,room);
      } else if(room.match||counts(room)[m.team]>=room.size)return err(p,'Sala em jogo ou time cheio.');
      const choice=pick(room,m.team,id);if(!choice)return err(p,'Não há posições livres neste time.');
      unwatch(id);room.members.set(id,choice);membership.set(id,room.id);onQueue(p,true);publish();return true;
    }
    if(!r||r.match)return err(p,'Você precisa estar em uma sala de espera.');
    if(op==='team'){
      if(![0,1].includes(m.team)|| (r.members.get(id).team!==m.team&&counts(r)[m.team]>=r.size))return err(p,'Time indisponível.');
      if(r.members.get(id).team===m.team)return true;
      const choice=pick(r,m.team,id);if(!choice)return err(p,'Não há posições livres neste time.');
      r.members.set(id,choice);publish();return true;
    }
    if(op==='room_position'){
      if(m.version!==2||typeof m.position!=='string'||!Number.isInteger(m.slot))return err(p,'Posição inválida.');
      const choice=pick(r,r.members.get(id).team,id,m.position,m.slot);
      if(!choice)return err(p,'Essa posição já está ocupada ou não existe.');
      r.members.set(id,choice);publish();return true;
    }
    if(r.host!==id)return err(p,'Somente o anfitrião pode alterar ou iniciar a sala.');
    if(op==='config'){
      if(m.duration!==undefined&&!allowedDurations.includes(m.duration))return err(p,'Duração inválida.');
      if(m.duration!==undefined)r.duration=m.duration;
      if(allowBots&&typeof m.bots==='boolean')r.bots=m.bots;
      publish();return true;
    }
    for(const pid of r.members.keys())if(!eligible(players.get(pid)))return err(p,'Um jogador não está disponível.');
    if(rules.canStart?!rules.canStart(r,counts(r)):!r.bots&&!counts(r).every(Boolean))return err(p,'É necessário pelo menos um jogador em cada time.');
    r.match=launch([...r.members],r.duration*1000,r);
    if(!r.match)return err(p,'Não foi possível iniciar a partida.');
    for(const pid of r.members.keys())onQueue(players.get(pid),false);
    publish();return true;
  }
  function tick(){
    const t=now();let changed=false;invites.sweep();
    for(const r of rooms.values()){
      if(r.match&&!isRunning(r.match)){r.match=null;for(const id of r.members.keys())onQueue(players.get(id),true);changed=true;}
      else if(r.match)for(const id of [...r.members.keys()])if(!(rules.memberInMatch?rules.memberInMatch(r.match,id):r.match.entries.has(id))){subscribers.set(id,t);remove(id);changed=true;}
      if(!r.match)for(const id of [...r.members.keys()])if(!eligible(players.get(id))){subscribers.set(id,t);remove(id);changed=true;}
      for(const id of [...r.watchers])if(!eligible(players.get(id))){subscribers.set(id,t);unwatch(id);changed=true;}
    }
    for(const [id,t0] of subscribers)if(t-t0>10000||!players.has(id)){subscribers.delete(id);if(!membership.has(id)&&!watching.has(id))pages.delete(id);}
    for(const [id,a] of attempts)if(t-a.at>60000&&!membership.has(id))attempts.delete(id);
    if(changed||t-lastPublish>=1000){lastPublish=t;publish();}
  }
  function snapshot(match,data){
    for(const r of rooms.values())if(r.match===match&&now()-(r.watchSent??-Infinity)>=200){
      r.watchSent=now();
      const packet={op:'watch',wm_scope:data.wm_scope,match:match.id,room:r.id,score:data.score,remaining:data.remaining,phase:data.phase,field:data.field,
        players:data.players.map(({id,x,y,team})=>({id,x,y,team})),ball:data.ball,flags:data.flags?.map(({x,y,team,carrier})=>({x,y,team,carrier}))};
      for(const id of r.watchers)emit(players.get(id),packet);
    }
  }
  function disconnect(id,retain=false){invites.disconnect(id);if(!retain)remove(id);unwatch(id);subscribers.delete(id);attempts.delete(id);pages.delete(id);publish();}
  function rebind(match,oldId,newId){
    const r=rooms.get(membership.get(oldId));
    if(!r||r.match!==match||!r.members.has(oldId))return;
    const choice=r.members.get(oldId);r.members.delete(oldId);r.members.set(newId,choice);membership.delete(oldId);membership.set(newId,r.id);
    if(r.host===oldId)r.host=newId;publish();
  }
  return {handle,tick,snapshot,disconnect,rebind,watchedMatch:p=>p&&eligible(p)?rooms.get(watching.get(p.id))?.match:null,has:p=>!!p&&(membership.has(p.id)||watching.has(p.id))};
};
