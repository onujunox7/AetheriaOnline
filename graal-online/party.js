'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');

// Ephemeral parties belong to authenticated socket sessions, never client claims.
module.exports = function createParties({ players, send, authorized, now = Date.now, persistentFile=null, log=console.warn }) {
  const LIMIT = 5, TTL = 60000;
  const membership = new Map(), invitations = new Map(), rate = new Map();
  let nextId = 1;
  const groups=new Map(), accountGroups=new Map();
  let durableFault=false;
  const account=p=>p?.acc==null?null:crypto.createHash('sha256').update(String(p.acc)).digest('hex');
  const validHash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
  function persist(){
    if(!persistentFile)return true;
    if(durableFault)return false;
    let tmp;
    try{
      fs.mkdirSync(path.dirname(persistentFile),{recursive:true});
      tmp=persistentFile+'.'+crypto.randomUUID()+'.tmp';
      const data={v:1,nextId,groups:[...groups.values()].filter(g=>g.accounts.size).map(g=>({id:g.id,scope:g.scope,accounts:[...g.accounts],leaderAccount:g.leaderAccount}))};
      fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600});fs.renameSync(tmp,persistentFile);
      return true;
    }catch(e){if(tmp)try{fs.unlinkSync(tmp);}catch{} durableFault=true;log('[party] persistence unavailable: '+e.code);return false;}
  }
  if(persistentFile){
    try{
      const data=JSON.parse(fs.readFileSync(persistentFile,'utf8'));
      if(data.v!==1||!Number.isSafeInteger(data.nextId)||data.nextId<1||!Array.isArray(data.groups))throw Error('invalid party store');
      for(const r of data.groups){
        if(!Number.isSafeInteger(r.id)||r.id<1||r.id>=data.nextId||groups.has(r.id)||typeof r.scope!=='string'||!/^party_[a-f0-9-]{36}$/.test(r.scope)||!Array.isArray(r.accounts)||r.accounts.length<1||r.accounts.length>LIMIT||!r.accounts.every(validHash)||new Set(r.accounts).size!==r.accounts.length||!r.accounts.includes(r.leaderAccount)||r.accounts.some(a=>accountGroups.has(a)))throw Error('invalid party record');
        const g={id:r.id,scope:r.scope,accounts:new Set(r.accounts),leaderAccount:r.leaderAccount,members:new Set(),leader:null};groups.set(g.id,g);
        for(const a of g.accounts)accountGroups.set(a,g);
      }
      nextId=data.nextId;
    }catch(e){if(e.code!=='ENOENT'){groups.clear();accountGroups.clear();durableFault=true;log('[party] persistent store rejected');}}
  }
  const size=g=>persistentFile?g.accounts.size:g.members.size;
  function bind(p){
    if(!persistentFile)return membership.get(p.id);
    if(durableFault||!live(p)||p.hid)return null;
    const a=account(p),g=accountGroups.get(a),old=membership.get(p.id);
    if(old&&old!==g){old.members.delete(p.id);membership.delete(p.id);if(old.leader===p.id)old.leader=old.members.values().next().value??null;}
    if(!g)return null;
    if(membership.get(p.id)===g)return g;
    for(const id of g.members)if(id!==p.id&&account(players.get(id))===a){g.members.delete(id);membership.delete(id);}
    g.members.add(p.id);membership.set(p.id,g);
    if(g.leader===null||g.leaderAccount===a||!live(players.get(g.leader)))g.leader=p.id;
    return g;
  }
  function newGroup(p){
    const a=account(p);
    const g={id:nextId++,leader:p.id,members:new Set([p.id]),scope:'party_'+crypto.randomUUID(),accounts:new Set(a?[a]:[]),leaderAccount:a};
    membership.set(p.id,g);
    if(persistentFile){groups.set(g.id,g);accountGroups.set(a,g);}
    return g;
  }
  const live = p => !!p && players.get(p.id) === p && p.ws.readyState === 1 && authorized(p);
  const emit = (id, data) => { const p = players.get(id); if (p) send(p.ws, { t: 'party', ...data }); };
  const error = (p, message) => emit(p.id, { op: 'error', message });
  const view = group => group ? {
    id: group.id, leader: group.leader, limit: LIMIT, offline: size(group)-group.members.size,
    members: [...group.members].map(id => ({ id, nm: String(players.get(id)?.nm || '?').slice(0, 24) }))
  } : null;
  function state(id) {
    const pending = invitations.get(id);
    emit(id, { op: 'state', party: view(membership.get(id)), invitation: pending ? {
      from: pending.from, nm: String(players.get(pending.from)?.nm || '?').slice(0, 24),
      remaining: Math.max(0, pending.until - now())
    } : null });
  }
  function broadcast(group) { for (const id of group.members) state(id); }
  function clearInvites(predicate) {
    for (const [id, invite] of invitations) if (predicate(id, invite)) {
      invitations.delete(id); state(id);
    }
  }
  function expire() { clearInvites((id, invite) => invite.until <= now() || !live(players.get(invite.from))); }
  function remove(id,explicit=true) {
    const group = membership.get(id);
    membership.delete(id);
    clearInvites((target, invite) => target === id || invite.from === id);
    if (group) {
      group.members.delete(id);
      if(persistentFile&&explicit){
        const a=account(players.get(id));
        if(a){group.accounts.delete(a);accountGroups.delete(a);}
        if(group.leaderAccount===a)group.leaderAccount=group.accounts.values().next().value??null;
        if(!group.accounts.size)groups.delete(group.id);
      }
      if (group.leader === id) group.leader = group.members.values().next().value??null;
      if(persistentFile&&explicit&&!persist())return;
      broadcast(group);
    }
    state(id);
  }
  function handle(p, m) {
    if (!live(p)) return;
    if(persistentFile&&(durableFault||!account(p)||p.hid))return error(p,'Grupo persistente indisponivel.');
    const time = now();
    // Bound all operations (including refresh); an excessive burst has no effects.
    let bucket = rate.get(p.id);
    if (!bucket || time - bucket.at >= 1000) { bucket = { at: time, count: 0 }; rate.set(p.id, bucket); }
    if (++bucket.count > 8) return;
    expire();
    let group = bind(p);
    if (m.op === 'get') return state(p.id);
    if (m.op === 'create') {
      if (group) return state(p.id);
      group = newGroup(p);
      if(!persist())return error(p,"Grupo persistente indisponivel.");
      clearInvites(id => id === p.id);
      return state(p.id);
    }
    if (m.op === 'leave') return remove(p.id);
    if (m.op === 'decline') {
      const invite = invitations.get(p.id);
      if (!invite || m.from !== invite.from) return error(p, 'Convite indisponível.');
      invitations.delete(p.id);
      emit(invite.from, { op: 'notice', message: 'Convite recusado.' });
      return state(p.id);
    }
    if (m.op === 'accept') {
      const invite = invitations.get(p.id);
      if (!invite || m.from !== invite.from) return error(p, 'O convite expirou ou foi cancelado.');
      const invitedGroup = membership.get(invite.from);
      if (group || !invitedGroup || invitedGroup.id !== invite.group || invitedGroup.leader !== invite.from) {
        invitations.delete(p.id); state(p.id);
        return error(p, 'Este convite não está mais disponível.');
      }
      if (size(invitedGroup) >= LIMIT) return error(p, 'A party está cheia.');
      invitations.delete(p.id);
      invitedGroup.members.add(p.id); membership.set(p.id, invitedGroup);
      if(persistentFile){const a=account(p);invitedGroup.accounts.add(a);accountGroups.set(a,invitedGroup);}
      if(!persist())return error(p,"Grupo persistente indisponivel.");
      return broadcast(invitedGroup);
    }
    if ((!group && m.op !== 'invite') || (group && group.leader !== p.id)) return error(p, 'Somente o líder pode fazer isso.');
    const target = Number.isSafeInteger(m.id) ? players.get(m.id) : null;
    if (!live(target) || target.id === p.id) return error(p, 'Jogador indisponível.');
    if (m.op === 'invite') {
      if (target.hid || p.hid) return error(p, 'Jogador indisponível.');
      if (group && size(group) >= LIMIT) return error(p, 'A party está cheia.');
      if (bind(target)||persistentFile&&accountGroups.has(account(target))) return error(p, 'Esse jogador já está em uma party.');
      if (invitations.has(target.id)) return error(p, 'Esse jogador já tem um convite pendente.');
      // Profile invites create a group only after every target/permission check succeeds.
      if (!group) {
        group = newGroup(p);
        if(!persist())return error(p,"Grupo persistente indisponivel.");
        clearInvites(id => id === p.id);
      }
      invitations.set(target.id, { from: p.id, group: group.id, until: time + TTL });
      state(p.id);
      state(target.id);
      return emit(p.id, { op: 'notice', message: 'Convite enviado. Válido por 60 segundos.' });
    }
    if (!group.members.has(target.id)) return error(p, 'Esse jogador não pertence à sua party.');
    if (m.op === 'kick') return remove(target.id);
    if (m.op === 'promote') {
      group.leader = target.id;
      if(persistentFile){group.leaderAccount=account(target);if(!persist())return error(p,"Grupo persistente indisponivel.");}
      clearInvites((id, invite) => invite.group === group.id);
      return broadcast(group);
    }
    error(p, 'Ação inválida.');
  }
  return { handle, tick: expire, groupFor(p) { if(!live(p))return null;const g=bind(p);return persistentFile?g?.scope??null:g?.id??null; }, disconnect(id) { remove(id,!persistentFile); rate.delete(id); } };
};
