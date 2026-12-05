'use strict';
const WMMatch=require('./world-match-scope');

const FIELD = Object.freeze({ x: 512, y: 1024, w: 576, h: 384, goal: 160 });
const TEAM_SIZE = 5;
const POSITIONS = Object.freeze({ attacker: 2, midfielder: 2, keeper: 1 });
const STEP = 50;
const DURATION = 300000;
const RADIUS = 5;
const SPAWN = 92;          // distÃ¢ncia do centro do campo atÃ© o ponto de saÃ­da de cada time
const SPEED = 125;
const CONTROL_SPEED = SPEED * 0.8; // quem estÃ¡ com a bola corre 20% mais devagar
const TURN_RATE = 14;       // radianos por segundo durante uma curva com a bola

// FÃ­sica da bola (px, segundos). Jogadores sÃ£o corpos cinemÃ¡ticos de massa infinita.
const AREA_DEPTH = 56;
const BODY = 6;            // raio do corpo do jogador
const CONTROL_DISTANCE = BODY + RADIUS + 1;
const CONTROL_PROTECT_MS = 200; // prevent multiple steals during the same contact // bola protegida permanece aos pÃ©s
const SLIDE_MS=600, SLIDE_CD=1200, FALL_MS=450;
const HUMAN_BOT_TACKLE_BODY = BODY*2+8;
const HUMAN_BOT_TACKLE_BALL = BODY+RADIUS+9;
const SLIDE_TACKLE_BODY = BODY*2+20;
const SLIDE_TACKLE_BALL = BODY+RADIUS+20;
const HUMAN_STEAL_PROTECT_MS = 350;
const POST = 2;            // raio da trave
const REACH = 22;          // alcance mÃ¡ximo do chute
const KICK_MIN = 260;      // chute de longe
const KICK_POWER_MIN = 0.45;
const KICK_MAX = 330;      // chute colado na bola
const MAX_BALL = 380;      // velocidade mÃ¡xima da bola
const SUBSTEPS = 4;        // sub-passos por passo de 50 ms (evita atravessar jogadores)
const ROLL_DAMP = 0.55;    // resistÃªncia proporcional Ã  velocidade (1/s)
const ROLL_DRAG = 22;      // atrito de rolamento constante (px/sÂ²)
const BOUNCE_WALL = 0.65;  // restituiÃ§Ã£o nas laterais e no fundo
const BOUNCE_BODY = 0.35;  // restituiÃ§Ã£o no corpo do jogador
const BOUNCE_POST = 0.6;   // restituiÃ§Ã£o nas traves
const GRIP = 0.2;          // atrito tangencial no contato

module.exports = function createFootball({ players, send, authorized, viewPlayer, blocksMove = () => false, now = Date.now, resumeGrace=0 }) {
  const queue = new Map();
  const matches = new Map();
  const members = new Map();
  const rates = new Map();
  const reconnect=WMMatch.reconnectRegistry(now,resumeGrace);
  let nextBot = 8000000000000000;
  const roles = [["attacker",0],["midfielder",0],["keeper",0],["attacker",1],["midfielder",1]];
  let queueUntil = 0;

  const live = p => !!p && players.get(p.id) === p && p.ws.readyState === 1 && authorized(p);
  const eligible = p => live(p) && p.ok && !p.hid && !p.in && !p.spar && !p.sparPending && !p.ctf && !p.ctfQueued &&
    !p.mt && !p.cy && p.hp > 0 && Number.isFinite(p.x) && Number.isFinite(p.y);
  const emit = (p, data) => { if (p && p.ws.readyState === 1) send(p.ws, { t: 'football', ...data }); };
  const error = (p, message) => emit(p, { op: 'error', message });
  const lobby = require('./match-room-lobby')({players,emit,eligible,now,legacyBusy:p=>queue.has(p.id)||members.has(p.id),
    positions:roles,allowBots:true,
    isRunning:match=>matches.has(match.id),launch:(choices,duration,room)=>{
      const entries=new Map(choices.map(([id,m])=>[id,{team:m.team,position:m.position,slot:m.positionSlot}]));
      return start([...entries.keys()],entries,duration,room.bots?room.size:0);
    }});


  function freeSlot(entries, team, position, exclude) {
    const used = new Set([...entries].filter(([id, entry]) => id !== exclude && entry.team === team && entry.position === position).map(([, entry]) => entry.slot));
    for (let slot = 0; slot < POSITIONS[position]; slot++) if (!used.has(slot)) return slot;
    return -1;
  }

  function queuePacket(id) {
    const teams = [{ attacker: 0, midfielder: 0, keeper: 0 }, { attacker: 0, midfielder: 0, keeper: 0 }];
    const lineups = [[], []];
    for (const [memberId, choice] of queue) {
      teams[choice.team][choice.position]++;
      lineups[choice.team].push({ id: memberId, nm: String(players.get(memberId)?.nm || 'Jogador'), ...choice });
    }
    const choice = queue.get(id);
    return { op: 'queue', selection: 1, formation: 1, lineups, slot: choice ? choice.slot : -1, count: queue.size, starts: Math.max(0, queueUntil - now()),
      joined: !!choice, team: choice ? choice.team : -1, position: choice ? choice.position : '', teams };
  }

  function queueState() {
    const teams = new Set([...queue.values()].map(choice => choice.team));
    if (teams.size < 2) queueUntil = 0;
    else if (!queueUntil) queueUntil = now() + 10000;
    for (const id of queue.keys()) emit(players.get(id), queuePacket(id));
  }

  function roster(match) {
    return [...match.entries.values()].filter(entry => entry.bot||!entry.offlineUntil&&players.has(entry.id)).map(entry => {
      const p = players.get(entry.id);
      const appearance=entry.bot ? {b:19,h:36,s:0.6,al:1,fl:0,hp:100,hm:100} : viewPlayer(p);
      return { ...appearance, ...(entry.bot?{id:entry.id,nm:entry.nm,an:entry.an,bot:1,mt:0,cy:0,in:0,il:null}:{}), x: entry.x, y: entry.y, team: entry.team, position: entry.position, slot: entry.slot, ack: entry.ack, kickAck:entry.kickAck||0,kickOk:!!entry.kickOk, keeper: entry.position === 'keeper', slide: Math.max(0,(entry.slideUntil||0)-now()), slideCd:Math.max(0,(entry.slideReady||0)-now()), slideDx:entry.slideDx||0, slideDy:entry.slideDy||0, fall:Math.max(0,(entry.fallUntil||0)-now()), fallSide:entry.fallSide||1 };
    });
  }

  function state(match) {
    const time = now();
    return {
      op: 'state', match: match.id, movement: 3, physics:2, slide:1, kickPower:1, selection: 1, formation: 1, round: match.round,
      phase: match.phase, field: FIELD, score: [...match.score], holder: match.holder, hold: match.hold,
      owner: match.control ? match.control.id : 0,
      remaining: match.ends ? Math.max(0, match.ends - time) : match.duration,
      wait: Math.max(0, match.until - time), ball: { x: match.ball.x, y: match.ball.y },
      bv: { x: Math.round(match.ball.vx * 10) / 10, y: Math.round(match.ball.vy * 10) / 10 },
      players: roster(match), reason: match.reason || '', winner: match.winner ?? -1
    };
  }

  function snapshot(match) {
    const data = state(match);
    for (const entry of match.entries.values()) {
      if(entry.offlineUntil)continue;
      const p = players.get(entry.id);
      // Ping (ida e volta, ms) medido pelo servidor: o cliente usa para alinhar a correÃ§Ã£o da bola.
      const rtt = p && p.ws && Number.isFinite(p.ws.pingMs) ? Math.min(600, Math.max(0, Math.round(p.ws.pingMs))) : 0;
      emit(p, WMMatch.packet('football',match,{ ...data, rtt }));
    }
    match.sent = now();
    lobby.snapshot(match,WMMatch.packet('football',match,data,'spectator'));
  }

  function keeperArea(team) {
    return { x: team === 0 ? FIELD.x : FIELD.x + FIELD.w - AREA_DEPTH,
      y: FIELD.y + FIELD.h / 2 - FIELD.goal / 2 - 34, w: AREA_DEPTH, h: FIELD.goal + 68 };
  }

  function insideArea(team, x, y) {
    const area = keeperArea(team);
    return x >= area.x && x <= area.x + area.w && y >= area.y && y <= area.y + area.h;
  }

  function updateHeldBall(match) {
    const keeper = match.entries.get(match.holder);
    if (!keeper) { match.holder = 0; return false; }
    match.ball.x = keeper.x;
    match.ball.y = keeper.y - BODY - RADIUS - 1;
    match.ball.vx = 0;
    match.ball.vy = 0;
    return true;
  }

  function releasedFrom(match,body,x,y){
    if(match.release?.id!==body.id||now()>=match.release.until)return false;
    const dx=match.ball.x-x,dy=match.ball.y-y;
    if(Math.hypot(dx,dy)>BODY+RADIUS+4){match.release=null;return false;}
    return dx*(match.ball.vx-body.vx)+dy*(match.ball.vy-body.vy)>=0;
  }
  function catchBall(match, motion, t) {
    for (const body of motion) {
      if (!body.keeper || now()<(match.entries.get(body.id)?.fallUntil||0)) continue;
      const x = body.x0 + (body.x1 - body.x0) * t;
      const y = body.y0 + (body.y1 - body.y0) * t;
      if(releasedFrom(match,body,x,y))continue;
      if (!insideArea(body.team, x, y) || !insideArea(body.team, match.ball.x, match.ball.y) ||
          Math.hypot(match.ball.x - x, match.ball.y - y) > BODY + RADIUS) continue;
      // O contato pode ocorrer antes do fim do passo de movimento.
      const keeper = match.entries.get(body.id);
      const limits = keeperArea(body.team);
      keeper.x = Math.max(limits.x + 8, Math.min(limits.x + limits.w - 8, keeper.x));
      keeper.y = Math.max(limits.y + 8, Math.min(limits.y + limits.h - 8, keeper.y));
      const player = players.get(body.id);
      if(player){player.x = keeper.x;player.y = keeper.y;}
      match.holder = body.id;
      match.hold++;
      match.control = null;
      for (const entry of match.entries.values()) {
        const seq=entry.pendingKick?.kickSeq;
        if(Number.isSafeInteger(seq)&&seq>entry.kickAck){entry.kickAck=seq;entry.kickOk=false;}
        entry.pendingKick=null;
      }
      updateHeldBall(match);
      return true;
    }
    return false;
  }

  function reset(match) {
    match.control = null;
    match.release = null;
    match.contacts = new Set();
    match.holder = 0;
    match.hold = 0;
    match.round = (match.round || 0) + 1;
    for (const entry of match.entries.values()) {
      const index = entry.slot;
      const depth = entry.position === 'midfielder' ? SPAWN + 64 : SPAWN;
      entry.x = FIELD.x + FIELD.w / 2 + (entry.team === 0 ? -depth : depth);
      entry.y = FIELD.y + FIELD.h / 2 + (entry.position === 'midfielder' ? [-80, 80][index] : [0, -64][index]);
      if (entry.position === 'keeper') {
        entry.x = entry.team === 0 ? FIELD.x + 24 : FIELD.x + FIELD.w - 24;
        entry.y = FIELD.y + FIELD.h / 2;
      }
      entry.dx = 0;
      entry.dy = 0;
      entry.inputAt = 0;
      entry.inputs = [];
      entry.received = 0;
      entry.ack = 0;
      entry.sequenced = false;
      entry.pendingKick = null;
      entry.pendingSlide=null; entry.slideUntil=entry.slideReady=0; entry.slideDx=entry.slideDy=0; entry.fallUntil=0; entry.fallSide=1;
      entry.botKick = null;
      entry.botBlocked = 0;
      entry.botDetour = null;
      entry.kickAck = 0;
      entry.kickOk = false;
      entry.kickAt = -Infinity;
      const p = players.get(entry.id);
      entry.an = entry.team === 0 ? 'Idle_Right' : 'Idle_Left';
      if(p){p.x = entry.x;p.y = entry.y;p.an = entry.an;}
    }
    match.ball = { x: FIELD.x + FIELD.w / 2, y: FIELD.y + FIELD.h / 2, vx: 0, vy: 0 };
  }

  function start(ids, choices = queue, duration = DURATION, botSize=0) {
    const match = {
      id: WMMatch.newMatchId('football'), wmGeometry:WMMatch.nativeMap('football',FIELD), entries: new Map(), score: [0, 0],
      phase: 'kickoff', until: now() + 3000, ends: 0, stepped: now(), sent: 0, duration
    };
    for (let index = 0; index < ids.length; index++) {
      const p = players.get(ids[index]);
      const choice = choices.get(p.id);
      if(choices===queue) queue.delete(p.id);
      const entry = { id: p.id, account:reconnect.account(p), team: choice.team, position: choice.position, slot: choice.slot, kickAt: -Infinity,
        back: { x: p.x, y: p.y, an: p.an, in: p.in || 0, il: p.il || null } };
      match.entries.set(p.id, entry);
      members.set(p.id, match);
      p.football = match.id;
      p.in = 0;
      p.il = null;
    }
    if(botSize){
      let serial=0;
      for(const team of [0,1]){
        const own=[...match.entries.values()].filter(e=>e.team===team);
        const available=roles.filter(([position,slot])=>!own.some(e=>e.position===position&&e.slot===slot));
        for(let i=own.length;i<botSize;i++){
          const [position,slot]=available.shift();const id=nextBot++;
          match.entries.set(id,{id,bot:true,nm:"Bot "+(++serial),team,position,slot,kickAt:-Infinity});
        }
      }
    }
    matches.set(match.id, match);
    reset(match);
    snapshot(match);
    if(choices===queue){queueUntil = 0;queueState();}
    return match;
  }

  function finish(match, reason, winner) {
    if (match.phase === 'finished') return;
    match.phase = 'finished';
    match.control = null;
    match.contacts = new Set();
    match.holder = 0;
    match.reason = reason;
    match.winner = winner;
    match.until = now() + 4000;
    snapshot(match);
  }

  function returnPlayer(match, entry, reason) {
    reconnect.forget(entry);
    const p = players.get(entry.id);
    if (match.control && match.control.id === entry.id) {
      match.control = null;
      match.ball.vx = 0;
      match.ball.vy = 0;
    }
    if (match.holder === entry.id) {
      match.holder = 0;
      match.ball.vx = 0;
      match.ball.vy = 0;
    }
    members.delete(entry.id);
    match.entries.delete(entry.id);
    if (!p) return;
    delete p.football;
    Object.assign(p, entry.back);
    p.uT = now();
    emit(p, { op: 'end', reason, x: p.x, y: p.y, score: [...match.score], winner: match.winner ?? -1 });
  }

  function suspend(id){
    const p=players.get(id),match=members.get(id),entry=match?.entries.get(id);
    if(entry?.offlineUntil)return true;
    if(!entry||!reconnect.reserve(p,match,entry))return false;
    if(match.holder===id){match.holder=0;match.ball.vx=match.ball.vy=0;}
    if(match.control?.id===id){match.control=null;match.ball.vx=match.ball.vy=0;}
    match.contacts=new Set();match.release=null;
    Object.assign(entry,{inputs:[],dx:0,dy:0,inputAt:0,pendingKick:null,pendingSlide:null,slideUntil:0});
    delete p.football;Object.assign(p,entry.back);lobby.disconnect(id,true);snapshot(match);return true;
  }
  function resume(p,m){
    if(!eligible(p)||members.has(p.id))return;
    const r=reconnect.pending(p);
    if(!r||!matches.has(r.match.id)||m.instance_id!==WMMatch.scope('football',r.match).instance_id)return emit(p,{op:'error',code:'resume_missing'});
    const {match,entry}=reconnect.claim(p,m.instance_id,'football'),old=entry.id;
    match.entries.delete(old);members.delete(old);entry.id=p.id;
    Object.assign(entry,{inputs:[],received:0,ack:0,sequenced:false,dx:0,dy:0,inputAt:0,kickAck:0,kickOk:false,pendingKick:null,pendingSlide:null});
    match.entries.set(p.id,entry);members.set(p.id,match);lobby.rebind(match,old,p.id);
    p.football=match.id;p.in=0;p.il=null;p.x=entry.x;p.y=entry.y;p.uT=now();snapshot(match);
  }
  function leave(id, reason = 'leave') {
    const p = players.get(id);
    const queued = queue.delete(id);
    if (queued) queueState();
    const match = members.get(id);
    if (!match) { emit(p, queuePacket(id)); return; }
    returnPlayer(match, match.entries.get(id), reason);
    if (![...match.entries.values()].some(e=>!e.bot)) { matches.delete(match.id); return; }
    const teams = [0, 0];
    for (const entry of match.entries.values()) teams[entry.team]++;
    if (!teams[0] || !teams[1]) finish(match, 'forfeit', teams[0] ? 0 : 1);
    else snapshot(match);
  }

  function kick(p, match, m) {
    const entry = match.entries.get(p.id);
    if(!entry)return false;
    if(now()<(entry.fallUntil||0))return false;
    const throwing = match.holder === p.id;
    const controlled=match.control?.id===p.id;
    // Bola conduzida sÃ³ sai por chute do dono ou por uma trombada registrada no passo fÃ­sico.
    if (match.control && match.control.id !== p.id) return false;
    if (m.hold !== undefined && !throwing) return false;
    if (match.holder && (!throwing || m.hold !== match.hold || m.match !== match.id || m.round !== match.round)) return false;
    if (match.phase !== 'playing' || (!throwing && now() - entry.kickAt < 350) ||
      !Number.isFinite(m.dx) || !Number.isFinite(m.dy)) return false;
    if(m.power!==undefined && (!Number.isFinite(m.power)||m.power<0||m.power>1))return false;
    const strength=KICK_POWER_MIN+(1-KICK_POWER_MIN)*(m.power??1);
    const length = Math.hypot(m.dx, m.dy);
    const distance = Math.hypot(entry.x - match.ball.x, entry.y - match.ball.y);
    if (length < 0.01 || length > 1.21 || distance > REACH) return false;
    entry.kickAt = now();
    match.control = null;
    if (throwing || controlled || distance < BODY+RADIUS+1) {
      match.holder = 0;
      match.ball.x = entry.x + m.dx / length * (BODY + RADIUS + 1);
      match.ball.y = entry.y + m.dy / length * (BODY + RADIUS + 1);
    }
    // Quanto mais colado na bola, mais forte o chute.
    const contact = BODY + RADIUS;
    const far = Math.min(1, Math.max(0, (distance - contact) / (REACH - contact)));
    const power = (throwing ? KICK_MAX : KICK_MAX - far * (KICK_MAX - KICK_MIN))*strength;
    match.ball.vx = m.dx / length * power;
    match.ball.vy = m.dy / length * power;
    match.release={id:p.id,until:now()+200};
    return true;
  }

  function resolveKick(p,match,m){
    const entry=match.entries.get(p.id);
    if(!entry)return;
    const ok=kick(p,match,m);
    if(Number.isSafeInteger(m.kickSeq)&&m.kickSeq>entry.kickAck){entry.kickAck=m.kickSeq;entry.kickOk=ok;}
    if(ok||m.kickSeq!==undefined)snapshot(match);
  }

  function handle(p, m) {
    if(!live(p)||p.wmState)return;
    if(members.get(p.id)?.entries.get(p.id)?.offlineUntil)return;
    if(!WMMatch.accepts('football',members.get(p.id)||lobby.watchedMatch(p),m))return;
    if(reconnect.pending(p)&&!members.has(p.id)&&m.op!=='resume')return error(p,'Reconecte a partida anterior.');
    const time = now();
    let rate = rates.get(p.id);
    if (!rate || time - rate.at >= 1000) { rate = { at: time, n: 0 }; rates.set(p.id, rate); }
    if (++rate.n > 50) return;
    if(m.op==='resume')return resume(p,m);
    if(lobby.handle(p,m))return;
    if(m.op==='join'&&lobby.has(p))return error(p,'Saia da sala antes de entrar na fila.');
    if (m.op === 'leave') return leave(p.id);
    const match = members.get(p.id);
    if (m.op === 'get') {
      if (match) return emit(p, WMMatch.packet('football',match,state(match)));
      return emit(p, queuePacket(p.id));
    }
    if (m.op === 'join') {
      if (m.version !== 1) return error(p, 'Atualize o jogo para jogar futebol.');
      if (match) return emit(p, WMMatch.packet('football',match,state(match)));
      if (!Number.isInteger(m.team) || m.team < 0 || m.team > 1 || typeof m.position !== 'string' || !Object.hasOwn(POSITIONS, m.position)) {
        return error(p, 'Escolha o time e a posiÃ§Ã£o antes de entrar na fila.');
      }
      if (!eligible(p)) return error(p, 'Entre a pÃ©, vivo e sem carregar itens, no mundo principal e fora do Spar.');
      const previous = queue.get(p.id);
      const samePosition = previous && previous.team === m.team && previous.position === m.position;
      const slot = m.slot === undefined ? (samePosition ? previous.slot : freeSlot(queue.entries(), m.team, m.position, p.id)) : m.slot;
      if (!Number.isInteger(slot) || slot < 0 || slot >= POSITIONS[m.position]) return error(p, 'Essa vaga nÃ£o estÃ¡ disponÃ­vel nesse time.');
      const occupied = [...queue.entries()].some(([id, choice]) => id !== p.id && choice.team === m.team && choice.position === m.position && choice.slot === slot);
      if (occupied) return error(p, 'Essa vaga acabou de ser ocupada. Escolha outra posiÃ§Ã£o no campo.');
      if (samePosition && previous.slot === slot) return emit(p, queuePacket(p.id));
      queue.set(p.id, { team: m.team, position: m.position, slot });
      queueState();
      return;
    }
    if (!match) return;
    if ((m.match !== undefined && m.match !== match.id) || (m.round !== undefined && m.round !== match.round)) return;
    if (m.op === 'position') {
      if (m.match !== match.id || m.round !== match.round || typeof m.position !== 'string' ||
          !Object.hasOwn(POSITIONS, m.position) || match.phase === 'finished') return;
      const entry = match.entries.get(p.id);
      if (entry.position === m.position && (m.slot === undefined || m.slot === entry.slot)) return emit(p, state(match));
      if (match.holder === p.id) return error(p, 'Lance a bola antes de trocar de posiÃ§Ã£o.');
      const slot = m.slot === undefined ? freeSlot(match.entries.entries(), entry.team, m.position, p.id) : m.slot;
      if (!Number.isInteger(slot) || slot < 0 || slot >= POSITIONS[m.position]) return error(p, 'Essa vaga nÃ£o estÃ¡ disponÃ­vel no seu time.');
      const occupied = [...match.entries.values()].some(other => other.id !== p.id && other.team === entry.team && other.position === m.position && other.slot === slot);
      if (occupied) return error(p, 'Essa vaga jÃ¡ estÃ¡ ocupada no seu time.');
      entry.position = m.position;
      entry.slot = slot;
      snapshot(match);
      return;
    }
    if (m.op === 'keeper') return error(p, 'Escolha a posiÃ§Ã£o no menu do futebol.');
    if (m.op === 'slide') {
      const e=match.entries.get(p.id),len=Math.hypot(m.dx,m.dy);
      if(!e||match.phase!=='playing'||m.match!==match.id||m.round!==match.round||!Number.isFinite(m.dx)||!Number.isFinite(m.dy)||len<0.01||len>1.21||
        !Number.isSafeInteger(m.after)||m.after<e.ack||m.after>e.received||e.pendingSlide||time<(e.slideReady||0)||time<(e.fallUntil||0)||match.holder===e.id||match.control?.id===e.id)return;
      e.pendingSlide={after:m.after,dx:m.dx/len,dy:m.dy/len};
      return;
    }
    if (m.op === 'kick') {
      const entry = match.entries.get(p.id);
      if(m.kickSeq!==undefined&&(!Number.isSafeInteger(m.kickSeq)||m.kickSeq<=entry.kickAck||m.kickSeq>1e9||entry.pendingKick))return;
      if (m.after === undefined) return resolveKick(p, match, m);
      if (match.phase !== 'playing' || !Number.isSafeInteger(m.after) || m.after < entry.ack ||
        m.after > entry.received || !Number.isFinite(m.dx) || !Number.isFinite(m.dy) ||
        Math.hypot(m.dx, m.dy) < 0.01 || Math.hypot(m.dx, m.dy) > 1.21) {
        if(m.kickSeq!==undefined){entry.kickAck=m.kickSeq;entry.kickOk=false;snapshot(match);}
        return;
      }
      entry.pendingKick = { after: m.after, dx: m.dx, dy: m.dy, power:m.power, hold: m.hold, match: m.match, round: m.round, kickSeq:m.kickSeq };
      return;
    }
    if (m.op === 'move' && Number.isFinite(m.dx) && Number.isFinite(m.dy) && Math.hypot(m.dx, m.dy) <= 1.21) {
      const entry = match.entries.get(p.id);
      if (m.seq !== undefined) {
        // Cada seq descreve 50 ms. A simulaÃ§Ã£o consome um comando por passo.
        if (match.phase !== 'playing' || m.match !== match.id || m.round !== match.round ||
          !Number.isSafeInteger(m.seq) || m.seq !== entry.received + 1 || m.seq > 1e9 || entry.inputs.length >= 20) return;
        const facing = m.facing;
        if (facing !== undefined && (!facing || typeof facing !== 'object' || Array.isArray(facing) ||
          !Number.isFinite(facing.x) || !Number.isFinite(facing.y) || Math.hypot(facing.x, facing.y) > 1.21)) return;
        entry.sequenced = true;
        entry.received = m.seq;
        entry.inputs.push({ seq: m.seq, dx: m.dx, dy: m.dy,
          facing: facing === undefined ? null : { x: facing.x, y: facing.y } });
        return;
      }
      if (entry.sequenced) return;
      entry.dx = m.dx;
      entry.dy = m.dy;
      entry.inputAt = time;
    }
  }

  function goal(match, team) {
    match.score[team]++;
    match.phase = 'goal';
    match.until = now() + 2500;
    reset(match);
    snapshot(match);
  }

  // ColisÃ£o cÃ­rculo Ã— cÃ­rculo entre a bola e um corpo (jogador ou trave).
  // O corpo tem massa infinita: a bola reflete a velocidade relativa com restituiÃ§Ã£o
  // e perde um pouco de velocidade tangencial (atrito). Um jogador correndo "conduz" a bola.
  function collide(ball, px, py, pvx, pvy, radius, bounce, dribble = false) {
    const minimum = radius + RADIUS;
    let nx = ball.x - px;
    let ny = ball.y - py;
    let distance = Math.hypot(nx, ny);
    if (distance >= minimum) return;
    if (distance < 1e-6) {
      const speed = Math.hypot(pvx, pvy);
      nx = speed ? pvx / speed : 1;
      ny = speed ? pvy / speed : 0;
    } else {
      nx /= distance;
      ny /= distance;
    }
    const rvx = ball.vx - pvx;
    const rvy = ball.vy - pvy;
    const normal = rvx * nx + rvy * ny;
    const bodySpeed = Math.hypot(pvx, pvy);
    // ConduÃ§Ã£o frontal mantÃ©m a linha de movimento e o afastamento lateral existente.
    // A separaÃ§Ã£o radial e a restituiÃ§Ã£o amplificavam pequenos contatos fora do centro.
    if (dribble && bodySpeed > 0 &&
        (nx * pvx + ny * pvy) / bodySpeed >= 0.5 &&
        Math.hypot(ball.vx, ball.vy) <= bodySpeed * 1.5) {
      const dx = pvx / bodySpeed;
      const dy = pvy / bodySpeed;
      const lateral = (ball.x - px) * -dy + (ball.y - py) * dx;
      const forward = Math.sqrt(Math.max(0, minimum * minimum - lateral * lateral));
      ball.x = px + dx * forward - dy * lateral;
      ball.y = py + dy * forward + dx * lateral;
      if (normal < 0) {
        ball.vx = pvx * 1.1;
        ball.vy = pvy * 1.1;
      }
      return 'dribble';
    }
    ball.x = px + nx * minimum;
    ball.y = py + ny * minimum;
    if (normal >= 0) return 'contact'; // jÃ¡ estÃ¡ se afastando
    const tangent = rvx * -ny + rvy * nx;
    const outward = -normal * bounce;
    const slide = tangent * (1 - GRIP);
    ball.vx = pvx + nx * outward + -ny * slide;
    ball.vy = pvy + ny * outward + nx * slide;
    return 'contact';
  }

  function collidePosts(ball) {
    const middle = FIELD.y + FIELD.h / 2;
    let contact = false;
    for (const x of [FIELD.x, FIELD.x + FIELD.w]) {
      if (collide(ball, x, middle - FIELD.goal / 2, 0, 0, POST, BOUNCE_POST)) contact = true;
      if (collide(ball, x, middle + FIELD.goal / 2, 0, 0, POST, BOUNCE_POST)) contact = true;
    }
    return contact;
  }

  // A posse nÃ£o expira por distÃ¢ncia, curva, parada ou parede: a bola acompanha os pÃ©s.
  function steerDribble(match, body, t, dt) {
    const control = match.control;
    if (!body || !control) {
      match.control = null;
      return false;
    }
    let dx = control.dx;
    let dy = control.dy;
    const facingX = body.facing && Math.hypot(body.facing.x, body.facing.y) > 1e-6 ? body.facing.x : body.vx;
    const facingY = body.facing && Math.hypot(body.facing.x, body.facing.y) > 1e-6 ? body.facing.y : body.vy;
    const facingLength = Math.hypot(facingX, facingY);
    if (facingLength > 1e-6) {
      const desiredX = facingX / facingLength;
      const desiredY = facingY / facingLength;
      const angle = Math.atan2(dx * desiredY - dy * desiredX, dx * desiredX + dy * desiredY);
      const turn = Math.max(-TURN_RATE * dt, Math.min(TURN_RATE * dt, angle));
      const cos = Math.cos(turn);
      const sin = Math.sin(turn);
      const previousX = dx;
      dx = previousX * cos - dy * sin;
      dy = previousX * sin + dy * cos;
    }
    const ball = match.ball;
    ball.x = body.x0 + (body.x1 - body.x0) * t + dx * CONTROL_DISTANCE;
    ball.y = body.y0 + (body.y1 - body.y0) * t + dy * CONTROL_DISTANCE;
    ball.vx = body.vx;
    ball.vy = body.vy;
    control.dx = dx;
    control.dy = dy;
    return true;
  }

  function bodyPoint(body, t) {
    return { x: body.x0 + (body.x1 - body.x0) * t, y: body.y0 + (body.y1 - body.y0) * t };
  }

  // Uma trombada sÃ³ conta na transiÃ§Ã£o separado â†’ encostado. Assim dois corpos que
  // continuam sobrepostos nÃ£o ficam roubando a posse um do outro a cada subpasso.
  function stealOnBump(match, motion, t) {
    const previous = match.contacts || new Set();
    const touching = new Set();
    const points = motion.map(body => ({ body, ...bodyPoint(body, t) }));
    let candidate = null;
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const a = points[i];
        const b = points[j];
        const distance = Math.hypot(a.x - b.x, a.y - b.y);
        if (distance > SLIDE_TACKLE_BODY) continue;
        const key = [a.body.id, b.body.id].sort((x, y) => x - y).join(':');
        const locked = previous.has(key);
        // Preserve the contact lock until players actually separate.
        if(locked && distance <= BODY*2+0.5)touching.add(key);
        if (!match.control || now() < match.control.protectedUntil) continue;
        let challenger = null;
        if (a.body.id === match.control.id) challenger = b;
        if (b.body.id === match.control.id) challenger = a;
        if(challenger){
          const carrier=challenger===a?b:a;
          if(challenger.body.team===carrier.body.team||now()<(match.entries.get(challenger.body.id)?.fallUntil||0))continue;
          const bx=match.ball.x-challenger.x,by=match.ball.y-challenger.y;
          const ballDistance=Math.hypot(bx,by);
          const bodyContact=distance<=BODY*2+0.15 && ballDistance<=BODY+RADIUS+2;
          const humanVsBot=!challenger.body.bot && carrier.body.bot;
          // A human pressing toward the ball can tackle a bot just before body
          // collision stops their movement. Use requested input, not velocity.
          const intent=Math.hypot(challenger.body.intentX,challenger.body.intentY);
          const toward=ballDistance<0.01?1:(bx*challenger.body.intentX+by*challenger.body.intentY)/Math.max(0.001,ballDistance*intent);
          const assisted=humanVsBot && intent>=0.15 && toward>=0.05 &&
            distance<=HUMAN_BOT_TACKLE_BODY && ballDistance<=HUMAN_BOT_TACKLE_BALL;
          const slide=match.entries.get(challenger.body.id);
          const slideToward=ballDistance<0.01?1:(bx*(slide?.slideDx||0)+by*(slide?.slideDy||0))/ballDistance;
          const sliding=slide && now()<slide.slideUntil && slideToward>=-0.10 &&
            distance<=SLIDE_TACKLE_BODY && ballDistance<=SLIDE_TACKLE_BALL;
          if(!sliding && !assisted && (locked || !bodyContact))continue;
          if(!candidate||ballDistance<candidate.ballDistance)candidate={...challenger,distance,ballDistance,key,humanVsBot,sliding,carrier};
        }
      }
    }
    match.contacts = touching;
    if (!candidate) return;
    touching.add(candidate.key);
    const body = candidate.body;
    if(candidate.sliding){
      const victim=match.entries.get(candidate.carrier.body.id);
      if(victim){victim.fallUntil=now()+FALL_MS;victim.fallSide=candidate.carrier.x>=candidate.x?1:-1;victim.slideUntil=0;victim.pendingSlide=null;victim.botKick=null;}
    }
    // Preserve the actual contact side, rather than jumping to the new owner's facing.
    let dx = match.ball.x - candidate.x;
    let dy = match.ball.y - candidate.y;
    let length = Math.hypot(dx, dy);
    if (length < 1e-6) {
      dx = body.facing ? body.facing.x : body.vx;
      dy = body.facing ? body.facing.y : body.vy;
      length = Math.hypot(dx, dy);
    }
    if (length < 1e-6) { dx = body.team === 0 ? 1 : -1; dy = 0; length = 1; }
    match.control = { id: body.id, dx: dx / length, dy: dy / length, protectedUntil: now() + (candidate.humanVsBot ? HUMAN_STEAL_PROTECT_MS : CONTROL_PROTECT_MS) };
  }

  // Bolas lentas sÃ£o dominadas no contato. Chutes rÃ¡pidos continuam rebatendo no corpo.
  function acquireControl(match, motion, t) {
    const ball = match.ball;
    if (Math.hypot(ball.vx, ball.vy) > SPEED * 1.5) return false;
    let candidate = null;
    for (const body of motion) {
      if(now()<(match.entries.get(body.id)?.fallUntil||0))continue;
      const point = bodyPoint(body, t);
      if(releasedFrom(match,body,point.x,point.y))continue;
      const distance = Math.hypot(ball.x - point.x, ball.y - point.y);
      if (distance > BODY + RADIUS || (candidate && distance >= candidate.distance)) continue;
      candidate = { body, ...point, distance };
    }
    if (!candidate) return false;
    const body = candidate.body;
    let dx = ball.x - candidate.x;
    let dy = ball.y - candidate.y;
    let length = Math.hypot(dx, dy);
    if (length < 1e-6) {
      dx = body.facing ? body.facing.x : body.vx;
      dy = body.facing ? body.facing.y : body.vy;
      length = Math.hypot(dx, dy);
    }
    if (length < 1e-6) { dx = body.team === 0 ? 1 : -1; dy = 0; length = 1; }
    match.control = { id: body.id, dx: dx / length, dy: dy / length, protectedUntil: now() + CONTROL_PROTECT_MS };
    steerDribble(match, body, t, 0);
    return true;
  }

  function stepBall(match, motion) {
    if (match.holder && updateHeldBall(match)) return;
    const ball = match.ball;
    const dt = STEP / 1000 / SUBSTEPS;
    for (let i = 1; i <= SUBSTEPS; i++) {
      const t = i / SUBSTEPS;
      const carrier = match.control && motion.find(body => body.id === match.control.id);
      if (match.control && !carrier) match.control = null;
      if (carrier && steerDribble(match, carrier, t, dt)) {
        // Test contact with the ball at this substep, not its previous position.
        stealOnBump(match, motion, t);
        if (match.control.id !== carrier.id) {
          const next = motion.find(body => body.id === match.control.id);
          steerDribble(match, next, t, 0);
        }
        // TambÃ©m Ã© possÃ­vel conduzir atÃ© dentro do gol; a rodada reinicia normalmente.
        const mouth = Math.abs(ball.y - FIELD.y - FIELD.h / 2) <= FIELD.goal / 2 - RADIUS;
        if (mouth && ball.x > FIELD.x + FIELD.w) { goal(match, 0); return; }
        if (mouth && ball.x < FIELD.x) { goal(match, 1); return; }
        continue;
      }
      stealOnBump(match, motion, t); // clear contacts while the ball is free
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;
      if (catchBall(match, motion, t)) return;
      if (acquireControl(match, motion, t)) continue;
      for (const body of motion) {
        if(now()<(match.entries.get(body.id)?.fallUntil||0))continue;
        const point = bodyPoint(body, t);
        if(releasedFrom(match,body,point.x,point.y))continue;
        collide(ball, point.x, point.y, body.vx, body.vy, BODY, BOUNCE_BODY);
      }
      collidePosts(ball);
      if (ball.y < FIELD.y + RADIUS || ball.y > FIELD.y + FIELD.h - RADIUS) {
        ball.y = Math.max(FIELD.y + RADIUS, Math.min(FIELD.y + FIELD.h - RADIUS, ball.y));
        ball.vy *= -BOUNCE_WALL;
        ball.vx *= 0.96;
      }
      const mouth = Math.abs(ball.y - FIELD.y - FIELD.h / 2) <= FIELD.goal / 2 - RADIUS;
      if (mouth && ball.x > FIELD.x + FIELD.w + RADIUS) { goal(match, 0); return; }
      if (mouth && ball.x < FIELD.x - RADIUS) { goal(match, 1); return; }
      if (!mouth && (ball.x < FIELD.x + RADIUS || ball.x > FIELD.x + FIELD.w - RADIUS)) {
        ball.x = Math.max(FIELD.x + RADIUS, Math.min(FIELD.x + FIELD.w - RADIUS, ball.x));
        ball.vx *= -BOUNCE_WALL;
        ball.vy *= 0.96;
      }
    }
    // A bola protegida usa a velocidade do dono e nÃ£o sofre atrito de rolamento.
    if (match.control) return;
    const speed = Math.hypot(ball.vx, ball.vy);
    if (speed > 0) {
      const seconds = STEP / 1000;
      const slowed = Math.min(MAX_BALL, speed * Math.exp(-ROLL_DAMP * seconds));
      const next = Math.max(0, slowed - ROLL_DRAG * seconds);
      const scale = next < 1 ? 0 : next / speed;
      ball.vx *= scale;
      ball.vy *= scale;
    }
  }

  // Evaluate a kick lane using real player circles, not just the direction of the goal.
  function botClearance(match,entry){
    const forward=entry.team===0?1:-1, mid=FIELD.y+FIELD.h/2;
    const base=Math.atan2(mid-entry.y,(forward===1?FIELD.x+FIELD.w:FIELD.x)-entry.x);
    let best=null;
    for(const turn of [0,0.4,-0.4,0.85,-0.85,1.35,-1.35,1.7,-1.7]){
      const angle=base+turn,dx=Math.cos(angle),dy=Math.sin(angle);
      if(dx*forward < -0.35)continue;
      const sx=entry.x+dx*CONTROL_DISTANCE,sy=entry.y+dy*CONTROL_DISTANCE;
      let clearance=100;
      for(const other of match.entries.values()){
        if(other.offlineUntil)continue;
        if(other.id===entry.id)continue;
        const ox=other.x-sx,oy=other.y-sy;
        const projection=ox*dx+oy*dy;
        if(projection < -BODY || projection>100)continue;
        clearance=Math.min(clearance,Math.hypot(ox-dx*Math.max(0,projection),oy-dy*Math.max(0,projection)));
      }
      const wallPenalty=(sy+dy*40<FIELD.y+RADIUS||sy+dy*40>FIELD.y+FIELD.h-RADIUS)?30:0;
      const score=Math.min(clearance,32)-Math.abs(turn)*7-wallPenalty;
      if(!best||score>best.score)best={dx,dy,score};
    }
    return best?{dx:best.dx,dy:best.dy}:{dx:forward,dy:0};
  }
  // Look ahead for a blocked lane and pick a stable route around the obstacle.
  // The movement itself still passes through the same solid-body collision.
  function botAvoid(match,entry,dx,dy){
    const len=Math.hypot(dx,dy);
    if(len<0.001){entry.botDetour=null;return {dx,dy};}
    const step=(match.control?.id===entry.id?CONTROL_SPEED:SPEED)*STEP/1000*len;
    const angle=Math.atan2(dy,dx),limits=FIELD;
    function trial(turn){
      const vx=Math.cos(angle+turn),vy=Math.sin(angle+turn);
      const targetX=Math.max(limits.x+8,Math.min(limits.x+limits.w-8,entry.x+vx*step));
      const targetY=Math.max(limits.y+8,Math.min(limits.y+limits.h-8,entry.y+vy*step));
      const x=clipPlayerAxis(match,entry,targetX,'x');
      const y=clipPlayerAxis(match,{...entry,x},targetY,'y');
      const moved=Math.hypot(x-entry.x,y-entry.y);
      let lane=32;
      for(const other of match.entries.values()){
        if(other.offlineUntil)continue;
        if(other.id===entry.id)continue;
        const ox=other.x-entry.x,oy=other.y-entry.y;
        const along=ox*vx+oy*vy;
        if(along<=0||along>32)continue;
        lane=Math.min(lane,Math.abs(ox*vy-oy*vx));
      }
      return {vx,vy,moved,lane,turn,score:moved/Math.max(step,0.001)*4+Math.min(lane,18)/18*3+Math.cos(turn)*2};
    }
    const direct=trial(0);
    if(direct.moved>=step*0.85&&direct.lane>=BODY*2+2){
      entry.botDetour=null;return {dx,dy};
    }
    // Keep the same side briefly so two facing bots do not mirror each other every tick.
    const sign=entry.botDetour&&entry.botDetour.until>now()?entry.botDetour.sign:((entry.slot+entry.team)%2?1:-1);
    let best=direct;
    for(const turn of [sign*0.75,sign*1.3,sign*1.85,-sign*0.75,-sign*1.3,-sign*1.85,sign*2.5,-sign*2.5]){
      const option=trial(turn);
      if(Math.sign(turn)===sign)option.score+=0.55;
      if(option.score>best.score)best=option;
    }
    if(best.turn!==0&&(!entry.botDetour||entry.botDetour.until<=now()||entry.botDetour.sign!==Math.sign(best.turn))){
      entry.botDetour={sign:Math.sign(best.turn),until:now()+450};
    }
    return {dx:best.vx*len,dy:best.vy*len};
  }
  function botInput(match,entry){
    const ball=match.ball, direction=entry.team===0?1:-1, mid=FIELD.y+FIELD.h/2;
    const goalX=direction===1?FIELD.x+FIELD.w+12:FIELD.x-12;
    const owner=match.entries.get(match.holder||match.control?.id);
    const dist=Math.hypot(ball.x-entry.x,ball.y-entry.y);
    if(match.holder===entry.id){
      if(now()-entry.kickAt>650)entry.botKick={dx:direction,dy:0,hold:match.hold,match:match.id,round:match.round};
      return {dx:0,dy:0};
    }
    let tx=ball.x,ty=ball.y;
    if(entry.position==='keeper'&&owner?.id!==entry.id&&[...match.entries.values()].some(e=>e.bot&&e.team===entry.team&&e.position!=='keeper')){
      const area=keeperArea(entry.team);
      tx=area.x+area.w/2;ty=Math.max(area.y+10,Math.min(area.y+area.h-10,ball.y));
      if(insideArea(entry.team,ball.x,ball.y)&&!match.holder){tx=ball.x;ty=ball.y;}
    }else if(owner?.id===entry.id){
      tx=goalX;ty=mid;
    }else{
      const ownBots=[...match.entries.values()].filter(e=>e.bot&&e.team===entry.team);
      const fieldBots=ownBots.filter(e=>e.position!=='keeper');
      const teammates=fieldBots.length?fieldBots:ownBots;
      const nearest=teammates.reduce((best,e)=>!best||Math.hypot(e.x-ball.x,e.y-ball.y)<Math.hypot(best.x-ball.x,best.y-ball.y)?e:best,null);
      if(owner?.team===entry.team||nearest?.id!==entry.id){
        tx=Math.max(FIELD.x+16,Math.min(FIELD.x+FIELD.w-16,ball.x+direction*(entry.position==='midfielder'?-65:55)));
        ty=Math.max(FIELD.y+16,Math.min(FIELD.y+FIELD.h-16,mid+(entry.slot===0?-1:1)*(entry.position==='midfielder'?95:65)));
      }
    }
    if(!match.holder&&(!owner||owner.id===entry.id)&&dist<=REACH&&(Math.abs(goalX-entry.x)<180||entry.position==='keeper'||entry.botBlocked>=450)){
      entry.botKick=botClearance(match,entry);
    }
    // Aproxima o portador pelo corpo, nÃ£o apenas pela bola Ã  frente dele.
    if(owner&&owner.team!==entry.team&&!match.holder&&entry.position!=='keeper'){
      const nearest=[...match.entries.values()].filter(e=>e.bot&&e.team===entry.team&&e.position!=='keeper').sort((a,b)=>Math.hypot(a.x-owner.x,a.y-owner.y)-Math.hypot(b.x-owner.x,b.y-owner.y))[0];
      if(nearest?.id===entry.id){
        // Chega ao lado da bola, contornando o corpo do portador em vez de ficar preso atrÃ¡s.
        const ox=ball.x-owner.x,oy=ball.y-owner.y;
        const gap=Math.hypot(ox,oy)||1;
        const sx=entry.x-owner.x,sy=entry.y-owner.y;
        if(sx*ox+sy*oy<0&&Math.hypot(sx,sy)<38){
          const sign=sx*(-oy)+sy*ox>=0?1:-1;
          tx=owner.x+ox/gap*17-oy/gap*sign*22;
          ty=owner.y+oy/gap*17+ox/gap*sign*22;
        }else{tx=ball.x;ty=ball.y;}
      }
    }
    let dx=tx-entry.x,dy=ty-entry.y,len=Math.hypot(dx,dy);
    if(len<3)return {dx:0,dy:0};
    // SeparaÃ§Ã£o leve evita bots empilhados em posiÃ§Ãµes de apoio.
    if(owner?.id!==entry.id&&Math.hypot(ball.x-tx,ball.y-ty)>20){
      for(const other of match.entries.values()){
        if(other.offlineUntil)continue;
        if(other.id===entry.id||other.team!==entry.team)continue;
        const ox=entry.x-other.x,oy=entry.y-other.y,gap=Math.hypot(ox,oy);
        if(gap>0.01&&gap<20){dx+=ox/gap*(20-gap)*0.9;dy+=oy/gap*(20-gap)*0.9;}
      }
      len=Math.hypot(dx,dy);
    }
    const scale=Math.min(0.88,len/(SPEED*STEP/1000))/Math.max(0.001,len);
    return botAvoid(match,entry,dx*scale,dy*scale);
  }
  // Resolve movement against solid player circles on each axis, preserving sliding.
  function clipPlayerAxis(match,entry,target,axis){
    const start=entry[axis], otherAxis=axis==='x'?'y':'x', d=target-start;
    const time=now();
    if(!d||time<(entry.fallUntil||0))return target;
    for(const other of match.entries.values()){
        if(other.offlineUntil)continue;
      if(other.id===entry.id||time<(other.fallUntil||0))continue;
      const lateral=Math.abs(entry[otherAxis]-other[otherAxis]);
      if(lateral>=BODY*2)continue;
      const reach=Math.sqrt(BODY*BODY*4-lateral*lateral), rel=other[axis]-start;
      if(d*rel<=0)continue; // separating or moving away
      if(Math.abs(rel)<reach){target=start;continue;}
      if(d>0)target=Math.min(target,other[axis]-reach);
      else target=Math.max(target,other[axis]+reach);
    }
    return target;
  }
  function step(match) {
    const motion = [];
    for (const entry of match.entries.values()) {
      if(entry.offlineUntil)continue;
      const p = players.get(entry.id);
      const input = entry.sequenced ? entry.inputs.shift() : null;
      const fresh = !entry.sequenced && now() - entry.inputAt <= 250;
      const fallen=now()<(entry.fallUntil||0);
      const ai=entry.bot&&!fallen?botInput(match,entry):null;
      let dx = ai?ai.dx:input ? input.dx : (fresh ? entry.dx : 0);
      let dy = ai?ai.dy:input ? input.dy : (fresh ? entry.dy : 0);
      if (input) entry.ack = input.seq;
      if(entry.pendingSlide && entry.ack>=entry.pendingSlide.after){
        const req=entry.pendingSlide;entry.pendingSlide=null;
        if(!fallen&&match.holder!==entry.id&&match.control?.id!==entry.id&&now()>=(entry.slideReady||0)){
          entry.slideUntil=now()+SLIDE_MS;entry.slideReady=now()+SLIDE_CD;entry.slideDx=req.dx;entry.slideDy=req.dy;
        }
      }
      // Keep the slide moving even when the movement stick is released.
      if(now()<(entry.slideUntil||0)&&match.holder!==entry.id&&match.control?.id!==entry.id){dx=entry.slideDx;dy=entry.slideDy;}
      if(fallen){dx=0;dy=0;}
      const x0 = entry.x;
      const y0 = entry.y;
      const limits = match.holder === entry.id ? keeperArea(entry.team) : FIELD;
      const speed = match.holder === entry.id || (match.control && match.control.id === entry.id) ? CONTROL_SPEED : SPEED;
      const targetX=Math.max(limits.x + 8, Math.min(limits.x + limits.w - 8, entry.x + dx * speed * STEP / 1000));
      const targetY=Math.max(limits.y + 8, Math.min(limits.y + limits.h - 8, entry.y + dy * speed * STEP / 1000));
      const solidX=clipPlayerAxis(match,entry,targetX,"x");
      if(entry.bot||!blocksMove(p,{x:entry.x,y:entry.y},{x:solidX,y:entry.y}))entry.x=solidX;
      const solidY=clipPlayerAxis(match,entry,targetY,"y");
      if(entry.bot||!blocksMove(p,{x:entry.x,y:entry.y},{x:entry.x,y:solidY}))entry.y=solidY;
      if(entry.bot){
        const intended=Math.hypot(dx,dy)*speed*STEP/1000;
        const actual=Math.hypot(entry.x-x0,entry.y-y0);
        entry.botBlocked=intended>1&&actual<intended*0.4?Math.min(1500,(entry.botBlocked||0)+STEP):Math.max(0,(entry.botBlocked||0)-STEP);
      }
      if(p){p.x = entry.x;p.y = entry.y;p.uT = now();}
      if (dx || dy) {
        entry.facing = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'Right' : 'Left') : (dy > 0 ? 'Down' : 'Up');
      }
      entry.an = (dx || dy ? 'Run_' : 'Idle_') + (entry.facing || (entry.team === 0 ? 'Right' : 'Left'));
      if(p)p.an=entry.an;
      // Velocidade real (jÃ¡ limitada pelas bordas) para a colisÃ£o com a bola.
      motion.push({ id: entry.id, bot:!!entry.bot,intentX:dx,intentY:dy, keeper: entry.position === 'keeper', team: entry.team, x0, y0, x1: entry.x, y1: entry.y, facing: input ? input.facing : null,
        vx: (entry.x - x0) * 1000 / STEP, vy: (entry.y - y0) * 1000 / STEP });
    }
    stepBall(match, motion);
    if(match.phase!=="playing")return;
    for (const entry of match.entries.values()) {
      if(entry.botKick){const request=entry.botKick;entry.botKick=null;kick({id:entry.id},match,request);}
      if (entry.pendingKick && entry.ack >= entry.pendingKick.after) {
        const request = entry.pendingKick;
        entry.pendingKick = null;
        resolveKick(players.get(entry.id), match, request);
      }
    }
  }

  function tick() {
    lobby.tick();
    const time = now();
    let changed = false;
    for (const id of queue.keys()) if (!eligible(players.get(id))) {
      queue.delete(id);
      emit(players.get(id), queuePacket(id));
      changed = true;
    }
    if (changed) queueState();
    if (queueUntil && (queue.size === TEAM_SIZE * 2 || time >= queueUntil)) start([...queue.keys()]);
    for (const match of matches.values()) {
      for (const entry of [...match.entries.values()]) {
        const p = players.get(entry.id);
        if(entry.offlineUntil){if(time>=entry.offlineUntil)leave(entry.id,'disconnect');continue;}
        if (!entry.bot&&(!live(p) || p.hid)) {if(!p||p.ws.readyState===1||!suspend(entry.id))leave(entry.id,'disconnect');}
      }
      if (!matches.has(match.id)) continue;
      if (match.phase === 'finished') {
        if (time >= match.until) {
          for (const entry of [...match.entries.values()]) returnPlayer(match, entry, match.reason);
          matches.delete(match.id);
        }
        continue;
      }
      if (match.ends && time >= match.ends) {
        finish(match, 'time', match.score[0] === match.score[1] ? -1 : (match.score[0] > match.score[1] ? 0 : 1));
        continue;
      }
      if ((match.phase === 'kickoff' || match.phase === 'goal') && time >= match.until) {
        match.phase = 'playing';
        if (!match.ends) match.ends = time + match.duration;
        match.stepped = time;
        snapshot(match);
      }
      if (match.phase === 'playing') {
        let steps = Math.min(4, Math.floor((time - match.stepped) / STEP));
        while (steps-- > 0 && match.phase === 'playing') {
          match.stepped += STEP;
          step(match);
        }
        if (time - match.stepped > 200) match.stepped = time;
      } else {
        match.stepped = time;
      }
      if (time - match.sent >= 50) snapshot(match);
    }
  }

  return {
    handle, tick,
    worldMaps:()=>[WMMatch.nativeMap('football',FIELD)],
    matchContext:p=>live(p)?(members.has(p.id)?WMMatch.scope('football',members.get(p.id)):WMMatch.scope('football',lobby.watchedMatch(p),'spectator')):null,
    has: p => !!p && (queue.has(p.id) || members.has(p.id) || lobby.has(p)||!!reconnect.pending(p)),
    disconnect(id) { if(!suspend(id)){lobby.disconnect(id);leave(id,'disconnect');}rates.delete(id); }
  };
};

module.exports.FIELD = FIELD;
