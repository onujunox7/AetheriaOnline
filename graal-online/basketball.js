'use strict';

const crypto = require('crypto');
const WMMatch=require('./world-match-scope');

// Basquete online por salas (1v1 a 5v5). Cada sala tem a sua partida; o servidor simula jogadores, bola, cestas e cronÃ´metro.
// As coordenadas da quadra ficam no espaÃ§o do interior onde a partida acontece (court).
// As partidas marcam p.football com o id da partida: os guardas de movimento, visibilidade e Spar
// que jÃ¡ tratam o futebol tambÃ©m isolam o jogador no basquete.

const COURT = Object.freeze({ x: 0, y: 0, w: 480, h: 288 });
const SIZES = [1, 2, 3, 4, 5];                       // modos: 1v1 ... 5v5
const DURATIONS = [120, 180, 240, 300, 420, 600];    // duraÃ§Ãµes permitidas (s)
const MAX_ROOMS = null;                                // salas simultÃ¢neas
const STEP = 50;
const DURATION = 240000;
const TARGET = 21;            // vence quem chegar primeiro a este placar
const RADIUS = 4;             // raio da bola
const BODY = 6;               // raio do corpo do jogador
const SPEED = 110;
const DRIBBLE_SPEED = SPEED * 0.85;
const HOOP_INSET = 28;        // distÃ¢ncia da cesta atÃ© a linha de fundo
const ARC = 150;              // a partir desta distÃ¢ncia da cesta, o arremesso vale 3
const SHOT_RANGE = 280;       // alcance mÃ¡ximo do arremesso
const SHOT_SPEED = 260;       // px/s de deslocamento horizontal do arremesso
const SHOT_PEAK = 30;         // altura visual mÃ¡xima do arremesso
const PASS_SPEED = 300;
const PASS_LOCK = 350;        // quem passa ou arremessa nÃ£o recupera a bola imediatamente
const PASS_ASSIST = 0.82;     // cosseno do cone de ajuste automÃ¡tico para um companheiro (~35Â°)
const PICKUP_SPEED = 340;     // bola mais rÃ¡pida que isso passa direto
const PICKUP_REACH = BODY + RADIUS + 1;
const HOLD_OFFSET = 9;        // a bola fica Ã  frente do corpo de quem a segura
const STEAL_COOLDOWN = 600;   // proteÃ§Ã£o depois de pegar a bola
const BOUNCE = 0.5;
const DAMP = 0.9;             // amortecimento proporcional Ã  velocidade (1/s)
const DRAG = 30;              // atrito constante (px/sÂ²)
const SUBSTEPS = 4;
const SPAWN = [0, -64, 64, -112, 112];
const BOT_SPEED = 0.8;        // os bots do treino correm a 80% da velocidade de um jogador
const BOT_HOLD = 650;         // tempo mÃ­nimo com a bola antes de o bot passar ou arremessar
const BOT_SHOT = 160;         // distÃ¢ncia atÃ© a cesta em que o bot arremessa quando estÃ¡ livre
const COUNTDOWN = 10000;      // contagem regressiva (ms) antes de cada partida e intervalo entre partidas

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

module.exports = function createBasketball({ players, send, authorized, viewPlayer, blocksMove = () => false, now = Date.now,
  resumeGrace=0, random = Math.random, court = COURT, interior = false, canEnter = interior ? (p => !!p.in) : (p => !p.in), conflict = () => false }) {
  const rooms = new Map();    // id da sala -> sala
  const roomOf = new Map();   // id do jogador -> sala em que ele estÃ¡ (aguardando ou jogando)
  const watchOf = new Map();  // id do jogador -> id da sala que ele assiste
  const members = new Map();  // id do jogador -> partida em andamento
  const rates = new Map();
  const reconnect=WMMatch.reconnectRegistry(now,resumeGrace);
  const guesses = new Map();  // id do jogador -> { n, until } (tentativas de senha)
  let nextBot = 0;
  let nextRoom = 1;
  const pages=new Map();
  let orderSeq = 0;
  let dirty = true;
  let lobbySent = 0;

  const centerX = court.x + court.w / 2;
  const centerY = court.y + court.h / 2;
  // hoops[team] Ã© a cesta que o time ataca: o time 0 ataca a direita e o time 1 a esquerda.
  const hoops = [{ x: court.x + court.w - HOOP_INSET, y: centerY }, { x: court.x + HOOP_INSET, y: centerY }];

  // Com interior = true a partida acontece dentro de um lugar: a posiÃ§Ã£o real fica em ix/iy/ia (y sem o OFF_Y do cliente)
  // e x/y continuam sendo a porta de entrada. Fora de interior, a posiÃ§Ã£o Ã© x/y/an no mundo aberto.
  const at = p => (interior ? { x: p.ix, y: p.iy } : { x: p.x, y: p.y });
  const anim = (p, an) => { if (interior) p.ia = an; else p.an = an; };
  const put = (p, x, y) => {
    if (interior) { p.ix = x; p.iy = y; if (p.il) { p.il.x = x; p.il.y = y; } } else { p.x = x; p.y = y; }
  };
  const capture = p => (interior ? { x:p.x,y:p.y, ix: p.ix, iy: p.iy, ia: p.ia, il: p.il ? { ...p.il } : null } : { x: p.x, y: p.y, an: p.an });

  const live = p => !!p && players.get(p.id) === p && p.ws.readyState === 1 && authorized(p);
  const eligible = p => live(p) && p.ok && !p.hid && canEnter(p) && !p.football && !p.spar && !p.sparPending && !p.ctf && !p.ctfQueued &&
    !conflict(p) && !p.mt && !p.cy && p.hp > 0 && Number.isFinite(at(p).x) && Number.isFinite(at(p).y);
  // Diz exatamente qual condiÃ§Ã£o de eligible() falhou, em vez de uma mensagem genÃ©rica.
  const whyNot = p => {
    if (!live(p)) return 'Sua sessÃ£o nÃ£o estÃ¡ autorizada. Reconecte e entre na quadra de novo.';
    if (!p.ok) return 'Seu personagem ainda nÃ£o terminou de entrar no mundo.';
    if (p.hid) return 'Saia do modo oculto/espectador para jogar basquete.';
    if (!canEnter(p)) return 'O servidor nÃ£o vÃª vocÃª dentro da quadra. Saia e entre de novo pelo menu Mundos.';
    if (p.football || p.ctf || p.ctfQueued || conflict(p)) return 'Saia do outro minigame antes de jogar basquete.';
    if (p.spar || p.sparPending) return 'Saia do Spar antes de jogar basquete.';
    if (p.mt) return 'Desmonte antes de jogar basquete.';
    if (p.cy) return 'Solte o que estÃ¡ carregando antes de jogar basquete.';
    if (!(p.hp > 0)) return 'VocÃª precisa estar vivo para jogar basquete.';
    return 'PosiÃ§Ã£o invÃ¡lida na quadra. Saia e entre de novo.';
  };
  const emit = (p, data) => { if (p && p.ws.readyState === 1) send(p.ws, { t: 'basketball', ...data }); };
  const error = (p, message) => emit(p, { op: 'error', message });
  const notice = (p, message) => emit(p, { op: 'notice', message });

  const sha = (salt, text) => crypto.createHash('sha256').update(salt + '\u0000' + text).digest();
  const passwordOk = (room, text) => !room.salt || crypto.timingSafeEqual(sha(room.salt, String(text ?? '').slice(0, 32)), room.hash);
  // Limita chutes de senha: 5 erros seguidos bloqueiam novas tentativas por 30 s.
  // O bloqueio vem antes da conferÃªncia: durante os 30 s nem a senha certa passa, senÃ£o dÃ¡ para adivinhar sem limite.
  function passwordError(p, room, text) {
    if (!room.salt) return '';
    const time = now();
    const guess = guesses.get(p.id) || { n: 0, until: 0 };
    if (guess.until > time) return 'Muitas tentativas. Aguarde alguns segundos.';
    if (passwordOk(room, text)) { guesses.delete(p.id); return ''; }
    guess.n++;
    if (guess.n >= 5) { guess.n = 0; guess.until = time + 30000; }
    guesses.set(p.id, guess);
    return 'Senha incorreta.';
  }

  const inGym = p => live(p) && !!p.ok && canEnter(p);
  const statusOf = room => (!room.match ? 'waiting' : (room.match.phase === 'finished' ? 'finished' : 'playing'));

  function freeSlot(room, team, exclude) {
    const used = new Set([...room.members].filter(([id, entry]) => id !== exclude && entry.team === team).map(([, entry]) => entry.slot));
    for (let slot = 0; slot < room.size; slot++) if (!used.has(slot)) return slot;
    return -1;
  }

  // Espectadores da sala: quem estÃ¡ no ginÃ¡sio e escolheu assisti-la. Admins ocultos nÃ£o contam.
  function spectatorsOf(room) {
    let n = 0;
    for (const [id, roomId] of watchOf) if (roomId === room.id) { const p = players.get(id); if (p && !p.hid && watching(p)) n++; }
    return n;
  }

  function startError(room) {
    if (room.match) return 'A partida jÃ¡ comeÃ§ou.';
    if (!room.members.size) return 'A sala estÃ¡ vazia.';
    const teams = [0, 0];
    for (const entry of room.members.values()) teams[entry.team]++;
    if (!room.bots && (!teams[0] || !teams[1])) return 'Precisa de ao menos um jogador em cada time (ou ative os bots).';
    return '';
  }

  function summary(room) {
    const host = players.get(room.host);
    return { id: room.id, name: room.name, host: room.host, hostName: String(host?.nm || 'Jogador'), size: room.size, duration: room.duration,
      players: room.members.size, max: room.size * 2, spectators: spectatorsOf(room), status: statusOf(room), lock: !!room.salt, bots: room.bots };
  }

  function detail(room, viewerId) {
    const lineups = [[], []];
    for (const [id, entry] of [...room.members].sort((a, b) => a[1].order - b[1].order)) {
      lineups[entry.team].push({ id, nm: String(players.get(id)?.nm || 'Jogador'), slot: entry.slot, host: id === room.host });
    }
    const mine = room.members.get(viewerId);
    return { ...summary(room), lineups, team: mine ? mine.team : -1, isHost: viewerId === room.host, invites: true, canStart: viewerId === room.host && startError(room) === '' };
  }

  function lobbyPacket(p) {
    const room = roomOf.get(p.id);
    return { op: 'lobby', ...WMMatch.roomPage(rooms,pages,p.id,summary), room: room ? detail(room, p.id) : null,
      watching: watchOf.get(p.id) || 0, sizes: SIZES, durations: DURATIONS };
  }

  // Lista de salas para quem estÃ¡ no ginÃ¡sio e nÃ£o estÃ¡ em partida (quem joga recebe 'state').
  function lobbyState() {
    dirty = false;
    lobbySent = now();
    for (const p of players.values()) if (inGym(p) && !members.has(p.id)) emit(p, lobbyPacket(p));
  }

  function closeRoom(room) {
    rooms.delete(room.id);
    for (const id of [...room.members.keys()]) roomOf.delete(id);
    for (const [id, roomId] of [...watchOf]) {
      if (roomId !== room.id) continue;
      watchOf.delete(id);
      notice(players.get(id), 'A sala foi fechada.');
    }
    dirty = true;
  }

  // Os bots usam a aparÃªncia de algum jogador real da partida.
  const ownerOf = match => {
    for (const entry of match.entries.values()) if (!entry.bot && players.get(entry.id)) return players.get(entry.id);
    return null;
  };

  function roster(match) {
    const owner = ownerOf(match);
    const list = [];
    for (const entry of match.entries.values()) {
      if (entry.bot) {
        // Bot: aparece como um jogador comum, com a aparÃªncia de quem estÃ¡ na partida e o nome "Bot N".
        if (owner) list.push({ b:19,h:36,s:0.6,al:1,fl:0,hp:100,hm:100,bot:1,id: entry.id, nm: entry.nm, an: entry.an, ia: entry.an, mt: 0, bl: 0, bp: undefined,
          ba: undefined, bw: undefined, bx: undefined, by: undefined, r: undefined, ctf: undefined, cy: 0, x: entry.x, y: entry.y,
          team: entry.team, slot: entry.slot, ack: 0 });
        continue;
      }
      const p = players.get(entry.id);
      if (p&&!entry.offlineUntil) list.push({ ...viewPlayer(p), x: entry.x, y: entry.y, team: entry.team, slot: entry.slot, ack: entry.ack });
    }
    return list;
  }

  function ballZ(match) {
    if (!match.shot) return 0;
    const progress = clamp((now() - match.shot.t0) / match.shot.dur, 0, 1);
    return Math.round(Math.sin(Math.PI * progress) * SHOT_PEAK * 10) / 10;
  }

  function state(match) {
    const time = now();
    const room = match.room;
    return {
      op: 'state', match: match.id, room: room.id, name: room.name, size: room.size, movement: 1, round: match.round, phase: match.phase,
      court, hoops, arc: ARC, target: TARGET, score: [...match.score], holder: match.holder,
      remaining: match.ends ? Math.max(0, match.ends - time) : match.duration,
      wait: Math.max(0, match.until - time), ball: { x: match.ball.x, y: match.ball.y, z: ballZ(match) },
      bv: { x: Math.round(match.ball.vx * 10) / 10, y: Math.round(match.ball.vy * 10) / 10 },
      shot: match.shot ? { team: match.shot.team, points: match.shot.points, from: match.shot.from, to: match.shot.to,
        elapsed: time - match.shot.t0, dur: match.shot.dur } : null,
      players: roster(match), reason: match.reason || '', winner: match.winner ?? -1,
      spectators: spectatorsOf(room)
    };
  }

  // Plateia: quem estÃ¡ no ginÃ¡sio, fora de qualquer sala, e escolheu assistir a uma sala. Cada partida Ã© uma instÃ¢ncia
  // separada (p.football = id da partida): os jogadores de uma sala sÃ³ enxergam a plateia dessa mesma sala.
  const watching = p => !!p && watchOf.has(p.id) && inGym(p) && !roomOf.has(p.id) && !members.has(p.id) && !p.football && !p.ctf;

  // Os remotos esperam in/ix/iy; as posiÃ§Ãµes do servidor jÃ¡ sÃ£o as do interior (sem o OFF_Y).
  const remoteView = list => list.map(entry => (interior ? { ...entry, in: 1, ix: entry.x, iy: entry.y } : entry));

  function spectate(match, data) {
    // Mesma cadÃªncia de quem joga (20/s): a plateia vÃª o jogo sem atraso.
    const packet = WMMatch.packet('basketball',match,{ ...data, op: 'watch', players: remoteView(data.players) },'spectator');
    for (const [id, roomId] of watchOf) {
      if (roomId !== match.room.id) continue;
      const p = players.get(id);
      if (watching(p)) emit(p, packet);
    }
  }

  // Jogadores de uma partida e a plateia dessa mesma sala se enxergam (o isolamento por p.football continua valendo
  // para o resto do mundo): a plateia vÃª o jogo e quem joga vÃª a plateia, em tempo real pelos 'pu'/'st' normais.
  function sees(a, b) {
    if (!a || !b) return false;
    const ma = members.get(a.id);
    const mb = members.get(b.id);
    if (ma && !mb) return watchOf.get(b.id) === ma.room.id && watching(b);
    if (mb && !ma) return watchOf.get(a.id) === mb.room.id && watching(a);
    return false;
  }

  function snapshot(match) {
    const data = state(match);
    for (const entry of match.entries.values()) {
      if(entry.offlineUntil)continue;
      const p = players.get(entry.id);
      const rtt = p && p.ws && Number.isFinite(p.ws.pingMs) ? Math.min(600, Math.max(0, Math.round(p.ws.pingMs))) : 0;
      emit(p, WMMatch.packet('basketball',match,{ ...data, rtt }));
    }
    match.sent = now();
    spectate(match, data);
  }

  function give(match, entry) {
    match.holder = entry.id;
    match.ball.vx = 0;
    match.ball.vy = 0;
    match.lock = null;
    entry.pickedAt = now();
    holdBall(match);
  }

  function holdBall(match) {
    const entry = match.entries.get(match.holder);
    if (!entry) { match.holder = 0; return false; }
    match.ball.x = entry.x + entry.fx * HOLD_OFFSET;
    match.ball.y = entry.y + entry.fy * HOLD_OFFSET;
    match.ball.vx = 0;
    match.ball.vy = 0;
    return true;
  }

  // Reposiciona todos e entrega a bola ao primeiro jogador do time que tem a posse.
  function reset(match, possession) {
    match.holder = 0;
    match.shot = null;
    match.lock = null;
    match.contacts = new Set();
    match.round = (match.round || 0) + 1;
    match.possession = possession;
    for (const entry of match.entries.values()) {
      const depth = 70 + (entry.slot > 0 ? 24 : 0);
      entry.x = centerX + (entry.team === 0 ? -depth : depth);
      entry.y = centerY + (SPAWN[entry.slot] ?? 0);
      entry.fx = entry.team === 0 ? 1 : -1;
      entry.fy = 0;
      entry.dx = 0;
      entry.dy = 0;
      entry.inputAt = 0;
      entry.inputs = [];
      entry.received = 0;
      entry.ack = 0;
      entry.sequenced = false;
      entry.pending = null;
      entry.pickedAt = -Infinity;
      const p = players.get(entry.id);
      entry.an = entry.team === 0 ? 'Idle_Right' : 'Idle_Left';
      entry.actAt = 0;
      if (p&&!entry.offlineUntil) { put(p, entry.x, entry.y); anim(p, entry.an); }
    }
    match.ball = { x: centerX, y: centerY, vx: 0, vy: 0 };
    const starter = [...match.entries.values()].filter(entry => !entry.offlineUntil&&entry.team === possession).sort((a, b) => a.slot - b.slot)[0];
    if (starter) give(match, starter);
  }

  // Inicia a partida da sala: todos os jogadores da sala entram; com bots ativados, as vagas vazias dos dois times sÃ£o preenchidas.
  function start(room) {
    if (room.match) return;
    const match = { id: WMMatch.newMatchId('basketball'), wmGeometry:WMMatch.nativeMap('basketball',court), room, entries: new Map(), score: [0, 0], phase: 'tipoff', until: now() + 3000,
      ends: 0, duration: room.duration * 1000, stepped: now(), sent: 0, possession: 0 };
    for (const [id, entry] of room.members) {
      const p = players.get(id);
      if (!p) continue;
      match.entries.set(id, { id, account:reconnect.account(p), team: entry.team, slot: entry.slot, back: capture(p) });
      members.set(id, match);
      p.football = match.id;
      watchOf.delete(id);
    }
    if (room.bots) {
      let number = 0;
      for (let side = 0; side < 2; side++) {
        const used = new Set([...match.entries.values()].filter(entry => entry.team === side).map(entry => entry.slot));
        for (let slot = 0; slot < room.size; slot++) {
          if (used.has(slot)) continue;
          const id = --nextBot;
          match.entries.set(id, { id, team: side, slot, bot: true, nm: 'Bot ' + (++number), back: null });
        }
      }
    }
    room.match = match;
    reset(match, 0);
    snapshot(match);
    dirty = true;
  }

  // A partida acabou: os bots saem e a sala volta a aguardar (os jogadores continuam nela para uma revanche).
  function dropMatch(match) {
    for (const entry of [...match.entries.values()]) if (entry.bot) match.entries.delete(entry.id);
    if (match.room.match === match) match.room.match = null;
    dirty = true;
  }

  function finish(match, reason, winner) {
    if (match.phase === 'finished') return;
    match.phase = 'finished';
    match.holder = 0;
    match.shot = null;
    match.reason = reason;
    match.winner = winner;
    match.until = now() + 4000;
    snapshot(match);
    dirty = true;
  }

  function returnPlayer(match, entry, reason) {
    reconnect.forget(entry);
    const p = players.get(entry.id);
    if (match.holder === entry.id) {
      match.holder = 0;
      match.lock = { id: entry.id, until: now() + PASS_LOCK };
    }
    members.delete(entry.id);
    match.entries.delete(entry.id);
    if (!p) return;
    delete p.football;
    Object.assign(p, entry.back);
    p.uT = now();
    emit(p, { op: 'end', reason, x: p.x, y: p.y, ix: interior ? p.ix : undefined, iy: interior ? p.iy : undefined,
      score: [...match.score], winner: match.winner ?? -1 });
  }

  function endMatch(match, reason) {
    for (const entry of [...match.entries.values()]) returnPlayer(match, entry, reason);
    dropMatch(match);
  }

  function promoteHost(room) {
    if (room.members.has(room.host)) return;
    const next = [...room.members].sort((a, b) => a[1].order - b[1].order)[0];
    if (next) room.host = next[0];
  }

  // Sai da sala, da partida ou da plateia. O anfitriÃ£o que sai passa a sala ao jogador mais antigo; sala vazia fecha.
  function suspend(id){
    const p=players.get(id),match=members.get(id),entry=match?.entries.get(id);
    if(entry?.offlineUntil)return true;
    if(!entry||!reconnect.reserve(p,match,entry))return false;
    if(match.holder===id){match.holder=0;match.ball.vx=match.ball.vy=0;}
    if(match.shot?.id===id)match.shot=null;
    match.contacts=new Set();match.lock=null;
    Object.assign(entry,{inputs:[],dx:0,dy:0,inputAt:0,pendingAction:null});
    delete p.football;Object.assign(p,entry.back);dirty=true;snapshot(match);return true;
  }
  function resume(p,m){
    if(!eligible(p)||members.has(p.id))return;
    const r=reconnect.pending(p);
    if(!r||r.match.room.match!==r.match||m.instance_id!==WMMatch.scope('basketball',r.match).instance_id)return emit(p,{op:'error',code:'resume_missing'});
    const {match,entry}=reconnect.claim(p,m.instance_id,'basketball'),old=entry.id,room=match.room,choice=room.members.get(old);
    match.entries.delete(old);members.delete(old);room.members.delete(old);roomOf.delete(old);entry.id=p.id;
    Object.assign(entry,{inputs:[],received:0,ack:0,sequenced:false,dx:0,dy:0,inputAt:0,pendingAction:null});
    match.entries.set(p.id,entry);members.set(p.id,match);room.members.set(p.id,choice);roomOf.set(p.id,room);if(room.host===old)room.host=p.id;
    p.football=match.id;put(p,entry.x,entry.y);p.uT=now();dirty=true;snapshot(match);
  }
  function leave(id, reason = 'leave') {
    const p = players.get(id);
    if (watchOf.delete(id)) dirty = true;
    const room = roomOf.get(id);
    if (!room) { if (p) emit(p, lobbyPacket(p)); return; }
    const match = members.get(id);
    if (match) returnPlayer(match, match.entries.get(id), reason);
    room.members.delete(id);
    roomOf.delete(id);
    dirty = true;
    if (!room.members.size) {
      if (room.match) endMatch(room.match, reason);
      closeRoom(room);
      if (p) emit(p, lobbyPacket(p));
      return;
    }
    promoteHost(room);
    const current = room.match;
    if (current && current.phase !== 'finished') {
      const teams = [0, 0];
      for (const entry of current.entries.values()) teams[entry.team]++;
      if (!teams[0] || !teams[1]) finish(current, 'forfeit', teams[0] ? 0 : 1);
      else {
        if (!current.holder && !current.shot && current.phase === 'playing') current.ball.vx = current.ball.vy = 0;
        snapshot(current);
      }
    }
    if (p) emit(p, lobbyPacket(p));
  }

  function direction(entry, m) {
    const length = Math.hypot(m.dx ?? 0, m.dy ?? 0);
    if (length > 0.01) return { x: m.dx / length, y: m.dy / length };
    return { x: entry.fx, y: entry.fy };
  }

  function pass(p, match, m) {
    if (match.phase !== 'playing' || match.holder !== p.id || match.shot) return;
    const entry = match.entries.get(p.id);
    let aim = direction(entry, m);
    // Ajuste automÃ¡tico: se um companheiro estÃ¡ dentro do cone, o passe vai atÃ© ele.
    let best = null;
    for (const mate of match.entries.values()) {
      if(mate.offlineUntil)continue;
      if (mate.id === entry.id || mate.team !== entry.team) continue;
      const dx = mate.x - entry.x;
      const dy = mate.y - entry.y;
      const distance = Math.hypot(dx, dy);
      if (distance < 1e-6) continue;
      const alignment = (dx * aim.x + dy * aim.y) / distance;
      if (alignment >= PASS_ASSIST && (!best || distance < best.distance)) best = { x: dx / distance, y: dy / distance, distance };
    }
    if (best) aim = best;
    match.holder = 0;
    match.lock = { id: p.id, until: now() + PASS_LOCK };
    match.ball.x = entry.x + aim.x * (BODY + RADIUS + 1);
    match.ball.y = entry.y + aim.y * (BODY + RADIUS + 1);
    match.ball.vx = aim.x * PASS_SPEED;
    match.ball.vy = aim.y * PASS_SPEED;
    snapshot(match);
  }

  function shoot(p, match) {
    if (match.phase !== 'playing' || match.holder !== p.id || match.shot) return;
    const entry = match.entries.get(p.id);
    const hoop = hoops[entry.team];
    const distance = Math.hypot(hoop.x - entry.x, hoop.y - entry.y);
    if (distance > SHOT_RANGE) return notice(p, 'Muito longe da cesta.');
    let chance = clamp(0.82 - distance * 0.0034, 0.1, 0.8);
    let guard = Infinity;
    for (const other of match.entries.values()) {
      if(other.offlineUntil)continue;
      if (other.team !== entry.team) guard = Math.min(guard, Math.hypot(other.x - entry.x, other.y - entry.y));
    }
    if (guard < 18) chance *= 0.55;
    else if (guard < 34) chance *= 0.8;
    const duration = clamp(Math.round(distance / SHOT_SPEED * 1000), 500, 1100);
    match.shot = { id: p.id, team: entry.team, points: distance >= ARC ? 3 : 2, make: random() < chance,
      from: { x: match.ball.x, y: match.ball.y }, to: { x: hoop.x, y: hoop.y }, t0: now(), dur: duration };
    match.holder = 0;
    snapshot(match);
  }

  function resolveShot(match) {
    const shot = match.shot;
    match.shot = null;
    if (shot.make) {
      match.score[shot.team] += shot.points;
      if (match.score[shot.team] >= TARGET) {
        match.ball.x = shot.to.x;
        match.ball.y = shot.to.y;
        finish(match, 'target', shot.team);
        return;
      }
      match.phase = 'score';
      match.until = now() + 2500;
      reset(match, 1 - shot.team);
      snapshot(match);
      return;
    }
    // Errou: a bola quica no aro e volta para a quadra, aberta para o rebote.
    const angle = Math.atan2(centerY - shot.to.y, centerX - shot.to.x) + (random() - 0.5) * 1.6;
    const speed = 110 + random() * 90;
    match.ball.x = shot.to.x;
    match.ball.y = shot.to.y;
    match.ball.vx = Math.cos(angle) * speed;
    match.ball.vy = Math.sin(angle) * speed;
    match.lock = { id: shot.id, until: now() + PASS_LOCK };
    snapshot(match);
  }

  const cleanName = (value, fallback) => {
    const text = String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 24);
    return text || fallback;
  };

  const invites=require("./match-room-invites")({players,emit,now,roomOf:id=>roomOf.get(id),canJoin:p=>eligible(p)&&!members.has(p.id)&&!watchOf.has(p.id),roomLive:r=>rooms.get(r.id)===r,error});
  function handle(p, m) {
    if(!live(p)||p.wmState)return;
    if(members.get(p.id)?.entries.get(p.id)?.offlineUntil)return;
    if(!WMMatch.accepts('basketball',members.get(p.id)||(watching(p)?rooms.get(watchOf.get(p.id))?.match:null),m))return;
    if(reconnect.pending(p)&&!members.has(p.id)&&m.op!=='resume')return error(p,'Reconecte a partida anterior.');
    const time = now();
    let rate = rates.get(p.id);
    if (!rate || time - rate.at >= 1000) { rate = { at: time, n: 0 }; rates.set(p.id, rate); }
    if (++rate.n > 50) return;
    if(m.op==='resume')return resume(p,m);
    if(m.op==='invite'&&m.version===2)return invites.send(p,m);
    if(m.op==='invite_reply'&&m.version===2){const accepted=invites.reply(p,m);if(accepted){const {room,team}=accepted;const slot=freeSlot(room,team,p.id);if(slot>=0){room.members.set(p.id,{team,slot,order:++orderSeq});roomOf.set(p.id,room);dirty=true;emit(p,lobbyPacket(p));emit(p,{op:'invite_joined'});}}return;}
    if (m.op === 'leave') return leave(p.id);
    const match = members.get(p.id);
    const room = roomOf.get(p.id);
    if (m.op === 'get' || m.op === 'rooms') {
      WMMatch.pageRequest(pages,p.id,m);
      if (match) return emit(p, WMMatch.packet('basketball',match,state(match)));
      return emit(p, lobbyPacket(p));
    }
    if (m.op === 'unwatch') {
      if (watchOf.delete(p.id)) dirty = true;
      return emit(p, lobbyPacket(p));
    }
    if (m.op === 'create' || m.op === 'join' || m.op === 'watch') {
      if (m.version !== 2) return error(p, 'Atualize o jogo para usar as salas de basquete.');
      if (m.op === 'watch') {
        if (match || room) return error(p, 'Saia da sua sala antes de assistir a outra.');
        if (!inGym(p) || p.football || p.ctf || conflict(p)) return error(p, 'Entre na Quadra de Basquete pelo menu Mundos para assistir.');
        const target = rooms.get(Number(m.room));
        if (!target) return error(p, 'Essa sala nÃ£o existe mais.');
        const wrong = passwordError(p, target, m.password);
        if (wrong) return error(p, wrong);
        watchOf.set(p.id, target.id);
        dirty = true;
        if (target.match) emit(p, WMMatch.packet('basketball',target.match,{ ...state(target.match), op: 'watch', players: remoteView(roster(target.match)) },'spectator'));
        return emit(p, lobbyPacket(p));
      }
      if (match || room) return error(p, 'VocÃª jÃ¡ estÃ¡ em uma sala. Saia dela antes.');
      if (conflict(p) || p.football || p.ctf) return error(p, 'Saia do outro minigame antes de entrar no basquete.');
      if (!eligible(p)) return error(p, whyNot(p));
      if (m.op === 'create') {
        if (!Number.isInteger(m.size) || !SIZES.includes(m.size)) return error(p, 'Escolha o modo: 1v1, 2v2, 3v3, 4v4 ou 5v5.');
        const seconds = Number(m.duration);
        if (!DURATIONS.includes(seconds)) return error(p, 'Escolha uma duraÃ§Ã£o vÃ¡lida para a partida.');

        const password = typeof m.password === 'string' ? m.password.slice(0, 16) : '';
        const salt = password ? crypto.randomBytes(8).toString('hex') : '';
        const created = { id: nextRoom++, name: cleanName(m.name, 'Sala de ' + String(p.nm || 'Jogador').slice(0, 14)), host: p.id,
          size: m.size, duration: seconds, bots: !!m.bots, salt, hash: salt ? sha(salt, password) : null, members: new Map(), match: null };
        rooms.set(created.id, created);
        created.members.set(p.id, { team: m.team === 1 ? 1 : 0, slot: 0, order: ++orderSeq });
        roomOf.set(p.id, created);
        watchOf.delete(p.id);
        dirty = true;
        return emit(p, lobbyPacket(p));
      }
      const target = rooms.get(Number(m.room));
      if (!target) return error(p, 'Essa sala nÃ£o existe mais.');
      if (target.match) return error(p, 'A partida jÃ¡ comeÃ§ou. VocÃª pode assistir.');
      if (!Number.isInteger(m.team) || m.team < 0 || m.team > 1) return error(p, 'Escolha o time antes de entrar na sala.');
      const wrong = passwordError(p, target, m.password);
      if (wrong) return error(p, wrong);
      const slot = freeSlot(target, m.team, p.id);
      if (slot < 0) return error(p, 'Esse time estÃ¡ completo. Escolha o outro.');
      target.members.set(p.id, { team: m.team, slot, order: ++orderSeq });
      roomOf.set(p.id, target);
      watchOf.delete(p.id);
      dirty = true;
      return emit(p, lobbyPacket(p));
    }
    if (room && !match) {
      if (m.op === 'team') {
        if (room.match || !Number.isInteger(m.team) || m.team < 0 || m.team > 1) return;
        const entry = room.members.get(p.id);
        if (entry.team === m.team) return emit(p, lobbyPacket(p));
        const slot = freeSlot(room, m.team, p.id);
        if (slot < 0) return error(p, 'Esse time estÃ¡ completo.');
        entry.team = m.team;
        entry.slot = slot;
        dirty = true;
        return emit(p, lobbyPacket(p));
      }
      if (m.op === 'config') {
        if (room.host !== p.id || room.match) return;
        if (DURATIONS.includes(Number(m.duration))) room.duration = Number(m.duration);
        if (typeof m.bots === 'boolean') room.bots = m.bots;
        dirty = true;
        return emit(p, lobbyPacket(p));
      }
      if (m.op === 'start') {
        if (room.host !== p.id) return error(p, 'SÃ³ o anfitriÃ£o inicia a partida.');
        for (const id of [...room.members.keys()]) if (!eligible(players.get(id))) leave(id, 'ineligible');
        if (!rooms.has(room.id)) return;
        const why = startError(room);
        if (why) return error(p, why);
        return start(room);
      }
    }
    if (!match) return;
    if ((m.match !== undefined && m.match !== match.id) || (m.round !== undefined && m.round !== match.round)) return;
    const entry = match.entries.get(p.id);
    if (m.op === 'pass' || m.op === 'shoot') {
      const act = m.op === 'pass' ? pass : shoot;
      if (m.after === undefined) return act(p, match, m);
      if (match.phase !== 'playing' || !Number.isSafeInteger(m.after) || m.after < entry.ack || m.after > entry.received ||
        !Number.isFinite(m.dx ?? 0) || !Number.isFinite(m.dy ?? 0) || Math.hypot(m.dx ?? 0, m.dy ?? 0) > 1.21) return;
      entry.pending = { act, after: m.after, dx: m.dx ?? 0, dy: m.dy ?? 0 };
      return;
    }
    if (m.op === 'move' && Number.isFinite(m.dx) && Number.isFinite(m.dy) && Math.hypot(m.dx, m.dy) <= 1.21) {
      if (m.seq !== undefined) {
        // Cada seq descreve 50 ms. A simulaÃ§Ã£o consome um comando por passo.
        if (match.phase !== 'playing' || m.match !== match.id || m.round !== match.round ||
          !Number.isSafeInteger(m.seq) || m.seq !== entry.received + 1 || m.seq > 1e9 || entry.inputs.length >= 20) return;
        const facing = m.facing;
        if (facing !== undefined && (!facing || typeof facing !== 'object' || Array.isArray(facing) ||
          !Number.isFinite(facing.x) || !Number.isFinite(facing.y) || Math.hypot(facing.x, facing.y) > 1.21)) return;
        entry.sequenced = true;
        entry.received = m.seq;
        entry.inputs.push({ seq: m.seq, dx: m.dx, dy: m.dy, facing: facing === undefined ? null : { x: facing.x, y: facing.y } });
        return;
      }
      if (entry.sequenced) return;
      entry.dx = m.dx;
      entry.dy = m.dy;
      entry.inputAt = time;
    }
  }

  const bodyPoint = (body, t) => ({ x: body.x0 + (body.x1 - body.x0) * t, y: body.y0 + (body.y1 - body.y0) * t });

  // Roubo de bola: sÃ³ vale na transiÃ§Ã£o separado â†’ encostado, para a posse nÃ£o alternar a cada passo.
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
        if (distance > BODY * 2) continue;
        const key = [a.body.id, b.body.id].sort((x, y) => x - y).join(':');
        touching.add(key);
        if (previous.has(key)) continue;
        let challenger = null;
        if (a.body.id === match.holder && b.body.team !== a.body.team) challenger = b;
        if (b.body.id === match.holder && a.body.team !== b.body.team) challenger = a;
        if (challenger && (!candidate || distance < candidate.distance)) candidate = { ...challenger, distance };
      }
    }
    match.contacts = touching;
    if (!candidate) return;
    const holder = match.entries.get(match.holder);
    if (now() - holder.pickedAt < STEAL_COOLDOWN) return;
    give(match, match.entries.get(candidate.body.id));
  }

  function stepBall(match, motion) {
    if (match.shot) {
      if (now() - match.shot.t0 >= match.shot.dur) resolveShot(match);
      else {
        const progress = (now() - match.shot.t0) / match.shot.dur;
        match.ball.x = match.shot.from.x + (match.shot.to.x - match.shot.from.x) * progress;
        match.ball.y = match.shot.from.y + (match.shot.to.y - match.shot.from.y) * progress;
      }
      return;
    }
    if (match.holder) {
      holdBall(match);
      for (let i = 1; i <= SUBSTEPS; i++) {
        stealOnBump(match, motion, i / SUBSTEPS);
        if (!match.holder) break;
      }
      holdBall(match);
      return;
    }
    const ball = match.ball;
    const dt = STEP / 1000 / SUBSTEPS;
    for (let i = 1; i <= SUBSTEPS; i++) {
      const t = i / SUBSTEPS;
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;
      const speed = Math.hypot(ball.vx, ball.vy);
      if (speed <= PICKUP_SPEED) {
        let candidate = null;
        for (const body of motion) {
          if (match.lock && match.lock.id === body.id && now() < match.lock.until) continue;
          const point = bodyPoint(body, t);
          const distance = Math.hypot(ball.x - point.x, ball.y - point.y);
          if (distance > PICKUP_REACH || (candidate && distance >= candidate.distance)) continue;
          candidate = { id: body.id, distance };
        }
        if (candidate) { give(match, match.entries.get(candidate.id)); return; }
      }
      if (ball.x < court.x + RADIUS || ball.x > court.x + court.w - RADIUS) {
        ball.x = clamp(ball.x, court.x + RADIUS, court.x + court.w - RADIUS);
        ball.vx *= -BOUNCE;
      }
      if (ball.y < court.y + RADIUS || ball.y > court.y + court.h - RADIUS) {
        ball.y = clamp(ball.y, court.y + RADIUS, court.y + court.h - RADIUS);
        ball.vy *= -BOUNCE;
      }
    }
    const speed = Math.hypot(ball.vx, ball.vy);
    if (speed > 0) {
      const seconds = STEP / 1000;
      const next = Math.max(0, speed * Math.exp(-DAMP * seconds) - DRAG * seconds);
      const scale = next < 1 ? 0 : next / speed;
      ball.vx *= scale;
      ball.vy *= scale;
    }
  }

  const norm = (x, y) => {
    const length = Math.hypot(x, y);
    return length > 1e-6 ? { x: x / length, y: y / length } : { x: 0, y: 0 };
  };

  // Ponto para onde o bot quer ir, ou null para ficar parado.
  function botGoal(match, entry) {
    const attack = hoops[entry.team];
    const defend = hoops[1 - entry.team];
    const all = [...match.entries.values()].filter(e=>!e.offlineUntil);
    const foes = all.filter(other => other.team !== entry.team);
    if (match.holder === entry.id) {
      // Com a bola: avanÃ§a atÃ© a cesta desviando de quem estÃ¡ perto.
      if (Math.hypot(attack.x - entry.x, attack.y - entry.y) < 60) return null;
      let dir = norm(attack.x - entry.x, attack.y - entry.y);
      const base = dir;
      for (const foe of foes) {
        const gap = Math.hypot(entry.x - foe.x, entry.y - foe.y);
        if (gap <= 0 || gap >= 46) continue;
        // Defensor Ã  frente: contorna pelo lado oposto a ele (ou pelo lado com mais espaÃ§o) e se afasta um pouco.
        const rel = { x: foe.x - entry.x, y: foe.y - entry.y };
        if (rel.x * base.x + rel.y * base.y < 0) continue;
        const side = { x: -base.y, y: base.x };
        const offset = rel.x * side.x + rel.y * side.y;
        const sign = Math.abs(offset) > 2 ? (offset > 0 ? -1 : 1) : (entry.y < centerY ? 1 : -1);
        const weight = (46 - gap) / 46 * 1.8;
        const away = norm(entry.x - foe.x, entry.y - foe.y);
        dir = { x: dir.x + side.x * sign * weight + away.x * weight * 0.3, y: dir.y + side.y * sign * weight + away.y * weight * 0.3 };
      }
      dir = norm(dir.x, dir.y);
      return { x: entry.x + dir.x * 40, y: entry.y + dir.y * 40 };
    }
    if (match.shot) {
      // Arremesso no ar: todos se posicionam para o rebote.
      const hoop = match.shot.to;
      const inward = norm(centerX - hoop.x, centerY - hoop.y);
      return { x: hoop.x + inward.x * 40, y: hoop.y + inward.y * 40 + (SPAWN[entry.slot] ?? 0) * 0.3 };
    }
    const nearestOf = (team, point) => {
      let best = null;
      for (const other of all) {
        if (other.team !== team) continue;
        const gap = Math.hypot(point.x - other.x, point.y - other.y);
        if (!best || gap < best.gap || (gap === best.gap && other.id < best.id)) best = { id: other.id, gap };
      }
      return best;
    };
    if (!match.holder) {
      // Bola solta: sÃ³ o mais prÃ³ximo de cada time corre atrÃ¡s dela.
      const nearest = nearestOf(entry.team, match.ball);
      if (nearest && nearest.id === entry.id) return { x: match.ball.x + match.ball.vx * 0.15, y: match.ball.y + match.ball.vy * 0.15 };
    } else {
      const holder = match.entries.get(match.holder);
      if (holder && holder.team !== entry.team) {
        // Defesa: o mais prÃ³ximo pressiona quem tem a bola; os outros marcam um adversÃ¡rio pelo lado da prÃ³pria cesta.
        const nearest = nearestOf(entry.team, holder);
        if (nearest && nearest.id === entry.id) return { x: holder.x, y: holder.y };
        const marks = foes.filter(foe => foe.id !== holder.id).sort((a, b) => a.slot - b.slot);
        if (marks.length) {
          const mark = marks[entry.slot % marks.length];
          const guard = norm(defend.x - mark.x, defend.y - mark.y);
          return { x: mark.x + guard.x * 24, y: mark.y + guard.y * 24 };
        }
      }
    }
    // Ataque sem a bola: ocupa o seu ponto perto da cesta adversÃ¡ria.
    const inward = norm(centerX - attack.x, centerY - attack.y);
    const depth = entry.slot === 0 ? 125 : 100;
    return { x: attack.x + inward.x * depth, y: attack.y + (SPAWN[entry.slot] ?? 0) * 1.1 };
  }

  function botMove(match, entry) {
    const goal = botGoal(match, entry);
    if (!goal) return { dx: 0, dy: 0 };
    const dx = goal.x - entry.x;
    const dy = goal.y - entry.y;
    const distance = Math.hypot(dx, dy);
    if (distance < 5) return { dx: 0, dy: 0 };
    const scale = Math.min(1, distance / 14) / distance;
    return { dx: dx * scale, dy: dy * scale };
  }

  // DecisÃ£o de passar ou arremessar de quem estÃ¡ com a bola.
  function botAct(match, entry) {
    if (match.phase !== 'playing' || match.holder !== entry.id || match.shot) return;
    const time = now();
    if (time - entry.pickedAt < BOT_HOLD || time < entry.actAt) return;
    const attack = hoops[entry.team];
    const distance = Math.hypot(attack.x - entry.x, attack.y - entry.y);
    const nearestFoe = (x, y) => {
      let gap = Infinity;
      for (const other of match.entries.values()) if (other.team !== entry.team) gap = Math.min(gap, Math.hypot(other.x - x, other.y - y));
      return gap;
    };
    const guard = nearestFoe(entry.x, entry.y);
    const bot = { id: entry.id, ws: { readyState: 0 } };
    if ((distance <= BOT_SHOT && guard >= 22) || (distance <= SHOT_RANGE && time - entry.pickedAt > 2600)) {
      entry.actAt = time + 500;
      shoot(bot, match);
      return;
    }
    if (guard >= 24) return;
    // Marcado de perto: passa para um companheiro livre que esteja mais perto da cesta.
    let best = null;
    for (const mate of match.entries.values()) {
      if(mate.offlineUntil)continue;
      if (mate.team !== entry.team || mate.id === entry.id) continue;
      const gap = Math.hypot(mate.x - entry.x, mate.y - entry.y);
      if (gap < 40 || gap > 200 || nearestFoe(mate.x, mate.y) < 30) continue;
      const gain = distance - Math.hypot(attack.x - mate.x, attack.y - mate.y);
      if (!best || gain > best.gain) best = { mate, gain };
    }
    if (best) {
      entry.actAt = time + 500;
      pass(bot, match, { dx: best.mate.x - entry.x, dy: best.mate.y - entry.y });
    }
  }

  function step(match) {
    const motion = [];
    for (const entry of match.entries.values()) {
      const p = players.get(entry.id);
      // Bots have no player record. Use their own match space for furniture collisions.
      const collisionPlayer = entry.bot ? { id: entry.id, in: interior ? 1 : 0, football: match.id } : p;
      if (!collisionPlayer||entry.offlineUntil) continue;
      const input = entry.sequenced ? entry.inputs.shift() : null;
      const fresh = !entry.sequenced && now() - entry.inputAt <= 250;
      const move = entry.bot ? botMove(match, entry) : null;
      const dx = move ? move.dx : (input ? input.dx : (fresh ? entry.dx : 0));
      const dy = move ? move.dy : (input ? input.dy : (fresh ? entry.dy : 0));
      if (input) entry.ack = input.seq;
      const x0 = entry.x;
      const y0 = entry.y;
      const speed = (match.holder === entry.id ? DRIBBLE_SPEED : SPEED) * (entry.bot ? BOT_SPEED : 1);
      const targetX = clamp(entry.x + dx * speed * STEP / 1000, court.x + 8, court.x + court.w - 8);
      const targetY = clamp(entry.y + dy * speed * STEP / 1000, court.y + 8, court.y + court.h - 8);
      if (!blocksMove(collisionPlayer, { x: entry.x, y: entry.y }, { x: targetX, y: entry.y })) entry.x = targetX;
      if (!blocksMove(collisionPlayer, { x: entry.x, y: entry.y }, { x: entry.x, y: targetY })) entry.y = targetY;
      if (p) { put(p, entry.x, entry.y); p.uT = now(); }
      const length = Math.hypot(dx, dy);
      const facing = input && input.facing && Math.hypot(input.facing.x, input.facing.y) > 1e-6 ? input.facing : null;
      if (length > 1e-6) { entry.fx = dx / length; entry.fy = dy / length; }
      else if (facing) { const f = Math.hypot(facing.x, facing.y); entry.fx = facing.x / f; entry.fy = facing.y / f; }
      if (length > 1e-6) entry.look = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'Right' : 'Left') : (dy > 0 ? 'Down' : 'Up');
      entry.an = (length > 1e-6 ? 'Run_' : 'Idle_') + (entry.look || (entry.team === 0 ? 'Right' : 'Left'));
      if (p) anim(p, entry.an);
      motion.push({ id: entry.id, team: entry.team, x0, y0, x1: entry.x, y1: entry.y });
    }
    for (const entry of match.entries.values()) {
      if (entry.pending && entry.ack >= entry.pending.after) {
        const request = entry.pending;
        entry.pending = null;
        request.act(players.get(entry.id), match, request);
      }
    }
    for (const entry of match.entries.values()) if (entry.bot) botAct(match, entry);
    stepBall(match, motion);
  }

  function tick() {
    const time = now();
    invites.sweep();
    // Quem saiu do ginÃ¡sio ou desconectou deixa a sala e a plateia.
    for (const id of [...roomOf.keys()]) {
      if (members.has(id)) continue;
      const p = players.get(id);
      if (!live(p) || !p.ok || p.hid || !canEnter(p)) leave(id, 'disconnect');
    }
    for (const id of [...watchOf.keys()]) {
      if (!watching(players.get(id))) { watchOf.delete(id); dirty = true; }
    }
    for (const room of [...rooms.values()]) {
      const match = room.match;
      if (!match) continue;
      for (const entry of [...match.entries.values()]) {
        if (entry.bot) continue;
        const p = players.get(entry.id);
        if(entry.offlineUntil){if(time>=entry.offlineUntil)leave(entry.id,'disconnect');continue;}
        if (!live(p) || p.hid){if(!p||p.ws.readyState===1||!suspend(entry.id))leave(entry.id,'disconnect');}
      }
      if (room.match !== match) continue;   // a sala pode ter fechado
      if (match.phase === 'finished') {
        if (time >= match.until) endMatch(match, match.reason);
        continue;
      }
      if (match.ends && time >= match.ends && !match.shot) {
        finish(match, 'time', match.score[0] === match.score[1] ? -1 : (match.score[0] > match.score[1] ? 0 : 1));
        continue;
      }
      if ((match.phase === 'tipoff' || match.phase === 'score') && time >= match.until) {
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
      if (room.match === match && time - match.sent >= 50) snapshot(match);
    }
    // Lista de salas: logo depois de uma mudanÃ§a e a cada segundo enquanto houver salas (espectadores, status).
    if ((dirty && time - lobbySent >= 200) || (rooms.size && time - lobbySent >= 1000)) lobbyState();
  }

  return {
    handle, tick,
    worldMaps:()=>[WMMatch.nativeMap('basketball',court)],
    matchContext:p=>live(p)?(members.has(p.id)?WMMatch.scope('basketball',members.get(p.id)):WMMatch.scope('basketball',watching(p)?rooms.get(watchOf.get(p.id))?.match:null,'spectator')):null,
    has: p => !!p && (roomOf.has(p.id)||watchOf.has(p.id)||!!reconnect.pending(p)),
    matchOf: p => (p ? members.get(p.id) : undefined),
    roomOf: p => (p ? roomOf.get(p.id) : undefined),
    // Plateia: p assiste a alguma sala? a e b se enxergam (plateia <-> jogadores da mesma sala)? E os bots da partida
    // (que nÃ£o existem em players) para entrar no 'st' de quem joga ou assiste.
    watches: p => !!p && watching(p),
    sees,
    botView(p) {
      if (!p) return [];
      const match = members.get(p.id) || (watching(p) ? rooms.get(watchOf.get(p.id))?.match : null);
      return match ? remoteView(roster(match)).filter(entry => entry.id < 0) : [];
    },
    disconnect(id) { invites.disconnect(id);if(!suspend(id))leave(id,'disconnect');watchOf.delete(id);guesses.delete(id);rates.delete(id);pages.delete(id); }
  };
};

module.exports.COURT = COURT;
module.exports.SIZES = SIZES;
module.exports.DURATIONS = DURATIONS;
module.exports.MAX_ROOMS = MAX_ROOMS;
module.exports.TARGET = TARGET;
module.exports.ARC = ARC;
