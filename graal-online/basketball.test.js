'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createBasketball = require('./basketball');
const { TARGET, MAX_ROOMS } = createBasketball;

function setup(options = {}) {
  const clock = { t: 1000 };
  const players = new Map();
  const send = (ws, msg) => ws.out.push(msg);
  const game = createBasketball({ players, send, authorized: () => true, viewPlayer: p => ({ id: p.id }),
    now: () => clock.t, random: options.random || (() => 0), ...options.extra });
  const add = (id, extra = {}) => {
    const p = { id, nm: 'P' + id, ok: true, hp: 100, x: 10, y: 10, in: 0, ws: { readyState: 1, out: [] }, ...extra };
    players.set(id, p);
    return p;
  };
  const advance = ms => { for (let spent = 0; spent < ms; spent += 50) { clock.t += 50; game.tick(); } };
  const create = (p, extra = {}) => game.handle(p, { op: 'create', version: 2, name: 'Sala', size: 1, duration: 240, team: 0, ...extra });
  const join = (p, room, team, password) => game.handle(p, { op: 'join', version: 2, room: room.id, team, password });
  const watch = (p, room, password) => game.handle(p, { op: 'watch', version: 2, room: room.id, password });
  const last = (p, op) => [...p.ws.out].reverse().find(m => m.op === op);
  // Sala com a no time 0 e b no time 1, partida já em jogo.
  const duel = (size = 1) => {
    const a = add(1); const b = add(2);
    create(a, { size });
    const room = game.roomOf(a);
    join(b, room, 1);
    game.handle(a, { op: 'start' });
    advance(3100);
    return { a, b, room, match: game.matchOf(a) };
  };
  return { clock, players, game, add, advance, create, join, watch, last, duel };
}

test('criar sala exige versão, modo e duração válidos', () => {
  const { add, create, game, last } = setup();
  const a = add(1);
  game.handle(a, { op: 'create', size: 3, duration: 240 });
  assert.match(last(a, 'error').message, /Atualize/);
  create(a, { size: 6 });
  assert.match(last(a, 'error').message, /modo/);
  create(a, { size: 0 });
  assert.match(last(a, 'error').message, /modo/);
  create(a, { duration: 7 });
  assert.match(last(a, 'error').message, /dura/);
  assert.equal(game.has(a), false);
  for (const size of [1, 2, 3, 4, 5]) {
    const p = add(10 + size);
    create(p, { size });
    assert.equal(game.roomOf(p).size, size);
  }
});

test('a lista mostra anfitrião, jogadores, espectadores e status, sem vazar a senha', () => {
  const { add, create, join, watch, advance, game, last } = setup();
  const host = add(1, { nm: 'Ana' });
  create(host, { name: 'Racha do Bairro', size: 2, duration: 180, password: 'segredo' });
  const room = game.roomOf(host);
  const guest = add(2);
  join(guest, room, 1, 'segredo');
  const fan = add(3);
  watch(fan, room, 'segredo');
  advance(300);
  const lobby = last(fan, 'lobby');
  assert.equal(lobby.rooms.length, 1);
  const row = lobby.rooms[0];
  assert.deepEqual({ name: row.name, hostName: row.hostName, size: row.size, duration: row.duration, players: row.players, max: row.max,
    spectators: row.spectators, status: row.status, lock: row.lock }, { name: 'Racha do Bairro', hostName: 'Ana', size: 2, duration: 180,
    players: 2, max: 4, spectators: 1, status: 'waiting', lock: true });
  assert.ok(!JSON.stringify(lobby).includes('segredo'));
  assert.ok(!('hash' in row) && !('salt' in row) && !('password' in row));
  assert.equal(last(host, 'lobby').room.lineups[0][0].nm, 'Ana');
});

test('sala privada exige senha para entrar e para assistir, e erros repetidos bloqueiam', () => {
  const { add, create, join, watch, game, last, advance } = setup();
  const host = add(1);
  create(host, { size: 2, password: 'abc' });
  const room = game.roomOf(host);
  const b = add(2);
  join(b, room, 1);
  assert.match(last(b, 'error').message, /Senha/);
  join(b, room, 1, 'errada');
  assert.match(last(b, 'error').message, /Senha/);
  assert.equal(game.has(b), false);
  watch(b, room, 'x');
  assert.match(last(b, 'error').message, /Senha/);
  for (let i = 0; i < 5; i++) join(b, room, 1, 'chute' + i);
  join(b, room, 1, 'abc');
  assert.match(last(b, 'error').message, /tentativas/);
  const c = add(3);
  join(c, room, 1, 'abc');
  assert.equal(game.has(c), true);
  create(add(4), { name: 'Aberta' });
  advance(300);   // a lista chega no próximo ciclo do servidor
  assert.equal(last(c, 'lobby').rooms.find(r => r.name === 'Aberta').lock, false);
});

test('só o anfitrião inicia, e é preciso um jogador em cada time (ou bots)', () => {
  const { add, create, join, game, last, advance } = setup();
  const a = add(1); const b = add(2);
  create(a, { size: 2 });
  const room = game.roomOf(a);
  game.handle(a, { op: 'start' });
  assert.match(last(a, 'error').message, /cada time/);
  join(b, room, 0);
  game.handle(b, { op: 'start' });
  assert.match(last(b, 'error').message, /anfitri/);
  game.handle(b, { op: 'team', team: 1 });
  assert.equal(last(b, 'lobby').room.team, 1);
  game.handle(a, { op: 'start' });
  const match = game.matchOf(a);
  assert.ok(match);
  assert.equal(a.football, match.id);
  assert.equal(b.football, match.id);
  assert.match(a.football, /^basketball-/);
  assert.equal(match.phase, 'tipoff');
  assert.equal(match.holder, a.id);
  advance(3100);
  assert.equal(match.phase, 'playing');
  // Quem joga recebe 'state'; a lista (com o status) vai para quem não está na partida.
  const fan = add(3);
  advance(1100);
  assert.equal(last(fan, 'lobby').rooms[0].status, 'playing');
});

test('o detalhe da sala diz quem é o anfitrião', () => {
  const { add, create, join, game, last } = setup();
  const a = add(1); const b = add(2);
  create(a, { size: 2 });
  join(b, game.roomOf(a), 1);
  assert.equal(last(a, 'lobby').room.isHost, true);
  assert.equal(last(b, 'lobby').room.isHost, false);
});

test('time cheio recusa mais um jogador e quem já começou não entra, só assiste', () => {
  const { add, create, join, watch, game, last } = setup();
  const host = add(1);
  create(host, { size: 2 });
  const room = game.roomOf(host);
  const mate = add(2); join(mate, room, 0);
  const extra = add(3); join(extra, room, 0);
  assert.match(last(extra, 'error').message, /completo/);
  join(extra, room, 1);
  game.handle(host, { op: 'start' });
  const late = add(4);
  join(late, room, 1);
  assert.match(last(late, 'error').message, /come/);
  watch(late, room);
  assert.ok(last(late, 'watch'));
  assert.equal(game.has(late), true);
  assert.equal(game.matchContext(late).role,'spectator');
});

test('arremesso certo de perto vale 2, devolve a posse ao adversário e reinicia a rodada', () => {
  const { duel, advance, game } = setup({ random: () => 0 });
  const { a, b, match } = duel();
  assert.equal(match.phase, 'playing');
  const entry = match.entries.get(a.id);
  entry.x = 480 - 24 - 40; entry.y = 144;
  match.entries.get(b.id).x = 40;
  const round = match.round;
  game.handle(a, { op: 'shoot', match: match.id, round });
  assert.ok(match.shot);
  assert.equal(match.shot.points, 2);
  advance(1200);
  assert.deepEqual(match.score, [2, 0]);
  assert.equal(match.phase, 'score');
  assert.equal(match.holder, b.id);
  assert.equal(match.round, round + 1);
});

test('arremesso de longe vale 3 e muito longe é recusado', () => {
  const { duel, game, last } = setup({ random: () => 0 });
  const { a, match } = duel();
  const entry = match.entries.get(a.id);
  entry.x = 0; entry.y = 144;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  assert.match(last(a, 'notice').message, /longe/);
  entry.x = 480 - 28 - 160;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  assert.equal(match.shot.points, 3);
});

test('errar o arremesso solta a bola para rebote', () => {
  const { duel, advance, game } = setup({ random: () => 0.99 });
  const { a, b, match } = duel();
  const entry = match.entries.get(a.id);
  entry.x = 480 - 24 - 40; entry.y = 144;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  advance(1200);
  assert.deepEqual(match.score, [0, 0]);
  assert.equal(match.shot, null);
  assert.ok(match.holder === 0 || match.holder === b.id || match.holder === a.id);
});

test('passe chega ao companheiro dentro do cone', () => {
  const { add, create, join, advance, game } = setup();
  const a = add(1); const c = add(2); const b = add(3);
  create(a, { size: 2 });
  const room = game.roomOf(a);
  join(c, room, 0); join(b, room, 1);
  game.handle(a, { op: 'start' });
  advance(3100);
  const match = game.matchOf(a);
  assert.equal(match.holder, a.id);
  const from = match.entries.get(a.id); const mate = match.entries.get(c.id);
  from.x = 100; from.y = 144;
  mate.x = 200; mate.y = 150;
  match.entries.get(b.id).x = 400; match.entries.get(b.id).y = 20;
  game.handle(a, { op: 'pass', dx: 1, dy: 0, match: match.id, round: match.round });
  assert.equal(match.holder, 0);
  advance(700);
  assert.equal(match.holder, c.id);
});

test('quem passa não recupera a bola de imediato', () => {
  const { duel, advance, game } = setup();
  const { a, b, match } = duel();
  match.entries.get(b.id).x = 450; match.entries.get(b.id).y = 20;
  game.handle(a, { op: 'pass', dx: 0, dy: 1, match: match.id, round: match.round });
  assert.equal(match.holder, 0);
  assert.equal(match.lock.id, a.id);
  const passer = match.entries.get(a.id);
  match.ball.x = passer.x; match.ball.y = passer.y; match.ball.vx = 0; match.ball.vy = 0;
  advance(100);
  assert.equal(match.holder, 0);
  advance(400);
  assert.equal(match.holder, a.id);
});

test('adversário rouba a bola ao encostar no driblador', () => {
  const { duel, advance } = setup();
  const { a, b, match } = duel();
  const holder = match.entries.get(a.id); const rival = match.entries.get(b.id);
  holder.x = 200; holder.y = 144; holder.pickedAt = -Infinity;
  rival.x = 240; rival.y = 144;
  advance(100);
  assert.equal(match.holder, a.id);
  rival.x = 205;
  advance(100);
  assert.equal(match.holder, b.id);
});

test('chegar ao placar alvo encerra a partida e a sala volta a aguardar', () => {
  const { duel, advance, game, last } = setup({ random: () => 0 });
  const { a, b, room, match } = duel();
  match.score[0] = TARGET - 2;
  const entry = match.entries.get(a.id);
  entry.x = 480 - 24 - 40; entry.y = 144;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  advance(1200);
  assert.equal(match.phase, 'finished');
  assert.equal(match.reason, 'target');
  assert.equal(match.winner, 0);
  advance(4200);
  assert.equal(game.matchOf(a), undefined);
  assert.equal(a.football, undefined);
  assert.equal(last(a, 'end').reason, 'target');
  assert.equal(game.roomOf(a), room);
  assert.equal(game.roomOf(b), room);
  assert.equal(last(a, 'lobby').room.status, 'waiting');
});

test('sair da partida deixa o outro time ganhar por abandono e a sala continua', () => {
  const { add, create, join, advance, game, last } = setup();
  const a = add(1, { x: 77, y: 88 }); const b = add(2, { x: 55, y: 66 });
  create(a);
  const room = game.roomOf(a);
  join(b, room, 1);
  game.handle(a, { op: 'start' });
  advance(3500);
  game.handle(b, { op: 'leave' });
  const match = game.matchOf(a);
  assert.equal(match.phase, 'finished');
  assert.equal(match.winner, 0);
  assert.equal(b.football, undefined);
  assert.equal(b.x, 55);
  assert.equal(game.has(b), false);
  advance(4500);
  assert.equal(a.football, undefined);
  assert.equal(a.x, 77);
  assert.equal(last(a, 'end').reason, 'forfeit');
  assert.equal(game.roomOf(a), room);
  assert.equal(room.host, a.id);
});

test('anfitrião que sai passa a sala ao jogador mais antigo e a sala vazia fecha', () => {
  const { add, create, join, game, last } = setup();
  const a = add(1); const b = add(2); const c = add(3);
  create(a, { size: 3 });
  const room = game.roomOf(a);
  join(b, room, 0); join(c, room, 1);
  game.handle(a, { op: 'leave' });
  assert.equal(room.host, b.id);
  assert.equal(last(c, 'lobby').room.lineups[0][0].host, true);
  game.handle(b, { op: 'leave' });
  game.handle(c, { op: 'leave' });
  assert.equal(game.roomOf(c), undefined);
  assert.equal(last(c, 'lobby').rooms.length, 0);
});

test('com bots as vagas dos dois times são preenchidas e os bots jogam sozinhos', () => {
  const { add, create, advance, game, last } = setup({ random: () => 0 });
  const a = add(1);
  create(a, { size: 3, bots: true });
  game.handle(a, { op: 'start' });
  const match = game.matchOf(a);
  assert.equal(match.entries.size, 6);
  const teams = [0, 0];
  for (const entry of match.entries.values()) teams[entry.team]++;
  assert.deepEqual(teams, [3, 3]);
  const state = last(a, 'state');
  assert.equal(state.players.length, 6);
  assert.equal(state.size, 3);
  const bots = state.players.filter(entry => entry.id < 0);
  assert.equal(bots.length, 5);
  assert.ok(bots.every(entry => /^Bot /.test(entry.nm)));
  advance(3100);
  const start = [...match.entries.values()].filter(entry => entry.bot).map(entry => ({ x: entry.x, y: entry.y }));
  advance(20000);
  const moved = [...match.entries.values()].filter(entry => entry.bot).some((entry, i) => Math.hypot(entry.x - start[i].x, entry.y - start[i].y) > 5);
  assert.ok(moved, 'os bots se movem');
  assert.ok(match.score[0] + match.score[1] > 0, 'alguém pontua: ' + match.score);
  for (const entry of match.entries.values()) assert.ok(Number.isFinite(entry.x) && Number.isFinite(entry.y));
});

test('a duração da sala vale: a partida acaba por tempo, os bots saem e todos voltam à sala', () => {
  const { add, create, advance, game, last } = setup({ random: () => 0.99 });
  const a = add(1);
  create(a, { size: 2, duration: 120, bots: true });
  const room = game.roomOf(a);
  game.handle(a, { op: 'start' });
  advance(3100);
  const match = game.matchOf(a);
  assert.ok(match.ends - match.stepped > 100000 && match.ends - match.stepped <= 120000);
  advance(118000);
  assert.equal(match.phase === 'finished' || match.phase === 'playing', true);
  advance(10000);
  assert.equal(game.matchOf(a), undefined);
  assert.equal(a.football, undefined);
  assert.ok(last(a, 'end'));
  assert.equal(room.match, null);
  assert.equal(game.roomOf(a), room);
});

test('sair da sala com bots encerra a partida inteira e fecha a sala vazia', () => {
  const { add, create, advance, game, last } = setup();
  const a = add(1);
  create(a, { size: 2, bots: true });
  game.handle(a, { op: 'start' });
  advance(1000);
  game.handle(a, { op: 'leave' });
  assert.equal(game.matchOf(a), undefined);
  assert.equal(a.football, undefined);
  assert.equal(last(a, 'end').reason, 'leave');
  assert.equal(game.roomOf(a), undefined);
  assert.equal(last(a, 'lobby').rooms.length, 0);
});

test('quem desconecta durante a partida sai dela', () => {
  const { duel, advance, game } = setup();
  const { a, b } = duel();
  b.ws.readyState = 3;
  advance(100);
  assert.equal(game.has(b), false);
  assert.equal(game.matchOf(a).phase, 'finished');
});

test('duas salas jogam ao mesmo tempo, isoladas uma da outra', () => {
  const { add, create, join, game, advance } = setup();
  const a1 = add(1); const b1 = add(2); const a2 = add(3); const b2 = add(4);
  create(a1); create(a2);
  join(b1, game.roomOf(a1), 1); join(b2, game.roomOf(a2), 1);
  game.handle(a1, { op: 'start' }); game.handle(a2, { op: 'start' });
  advance(3100);
  const m1 = game.matchOf(a1); const m2 = game.matchOf(a2);
  assert.notEqual(m1.id, m2.id);
  assert.equal(game.matchOf(b1), m1);
  assert.equal(game.matchOf(b2), m2);
  assert.equal(m1.phase, 'playing');
  assert.equal(m2.phase, 'playing');
  // movimentos e placar de uma sala não mexem na outra
  m1.score[0] = 5;
  assert.deepEqual(m2.score, [0, 0]);
  assert.equal(game.sees(a1, b2), false);
  assert.equal(game.sees(b1, a2), false);
});

test('plateia: quem assiste uma sala recebe "watch" só dela e se enxerga com os jogadores dessa sala', () => {
  const { add, create, join, watch, game, advance, last, duel } = setup();
  const { a, b, room } = duel();
  const other = add(5); const c = add(6);
  create(other); join(c, game.roomOf(other), 1);
  game.handle(other, { op: 'start' });
  const fan = add(7); const stranger = add(8);
  watch(fan, room);
  advance(500);
  assert.equal(game.watches(fan), true);
  assert.equal(game.watches(stranger), false);
  const packet = last(fan, 'watch');
  assert.ok(packet, 'o espectador recebe o estado da partida');
  assert.equal(packet.match, game.matchOf(a).id);
  assert.deepEqual(packet.players.map(entry => entry.id).sort(), [1, 2]);
  assert.equal(last(stranger, 'watch'), undefined, 'quem não escolheu uma sala não recebe');
  assert.equal(game.sees(a, fan), true);
  assert.equal(game.sees(fan, b), true);
  assert.equal(game.sees(a, stranger), false);
  assert.equal(game.sees(other, fan), false, 'a plateia não vê as outras salas');
  // o espectador não vira jogador nem entra na partida
  assert.equal(game.matchOf(fan), undefined);
  assert.equal(game.matchOf(a).entries.has(fan.id), false);
  assert.equal(fan.football, undefined);
  assert.equal(last(a, 'state').spectators, 1);
});

test('plateia não mexe na bola nem nas posições da partida', () => {
  const { duel, add, watch, advance, game } = setup();
  const { match, room } = duel();
  const fan = add(9, { x: 240, y: 144 });
  watch(fan, room);
  const before = [...match.entries.values()].map(entry => ({ x: entry.x, y: entry.y }));
  const ball = { ...match.ball };
  advance(400);
  assert.equal(match.entries.size, 2);
  [...match.entries.values()].forEach((entry, i) => assert.deepEqual({ x: entry.x, y: entry.y }, before[i]));
  assert.equal(match.ball.x, ball.x);
  assert.equal(match.holder, 1);
});

test('botView entrega os bots a quem joga e a quem assiste a sala', () => {
  const { add, create, watch, game, advance } = setup();
  const a = add(1);
  create(a, { size: 2, bots: true });
  game.handle(a, { op: 'start' });
  const fan = add(2);
  watch(fan, game.roomOf(a));
  const other = add(3);
  advance(100);
  for (const viewer of [a, fan]) {
    const bots = game.botView(viewer);
    assert.equal(bots.length, 3);
    assert.ok(bots.every(entry => entry.id < 0 && entry.in === undefined));
  }
  assert.deepEqual(game.botView(other), []);
});

test('quem sai do ginásio deixa a sala e a plateia', () => {
  const { add, create, join, watch, game, advance, last } = setup({ extra: { canEnter: p => p.in === 5 } });
  const a = add(1, { in: 5 }); const b = add(2, { in: 5 }); const fan = add(3, { in: 5 });
  create(a, { size: 2 });
  const room = game.roomOf(a);
  join(b, room, 1);
  watch(fan, room);
  advance(100);
  assert.equal(game.has(b), true);
  b.in = 0; fan.in = 0;
  advance(100);
  assert.equal(game.has(b), false);
  assert.equal(game.watches(fan), false);
  assert.equal(room.members.size, 1);
  advance(1100);
  assert.equal(last(a, 'lobby').rooms[0].spectators, 0);
});

test('jogador em outro minigame ou fora do espaço permitido não entra na sala', () => {
  const { add, create, game, last } = setup({ extra: { canEnter: p => p.in === 5, conflict: p => p.busy } });
  const a = add(1, { in: 0 });
  create(a);
  assert.match(last(a, 'error').message, /quadra/);
  const b = add(2, { in: 5, busy: true });
  create(b);
  assert.match(last(b, 'error').message, /outro minigame/);
  const c = add(3, { in: 5 });
  create(c);
  assert.equal(game.has(c), true);
  create(c);
  assert.match(last(c, 'error').message, /sala/);
});

test('rooms grow beyond the previous cap and remain accessible by pagination', () => {
  const { add, create, game, last } = setup();
  for (let i = 1; i <= 70; i++) {const p=add(i);create(p);assert.equal(game.has(p),true);}
  const viewer=add(100);
  game.handle(viewer,{op:'get',page:2});
  const page=last(viewer,'lobby');
  assert.equal(page.total_rooms,70);
  assert.equal(page.page,2);
  assert.equal(page.rooms.length,22);
});

test('nome da sala é limpo e limitado', () => {
  const { add, create, game } = setup();
  const a = add(1);
  create(a, { name: '  <b>Meu</b>\n\tracha ' + 'x'.repeat(60) });
  const name = game.roomOf(a).name;
  assert.ok(name.length <= 24);
  assert.ok(!/[<>\n\t]/.test(name));
  const b = add(2, { nm: 'Beto' });
  create(b, { name: '   ' });
  assert.equal(game.roomOf(b).name, 'Sala de Beto');
});

test('modo interior move ix/iy/ia, preserva a porta x/y e restaura o ponto ao sair', () => {
  const court = { x: 1000, y: 500, w: 480, h: 288 };
  const { add, create, join, advance, game, last } = setup({ extra: { interior: true, court } });
  const inner = (id, ix, iy) => add(id, { in: 1, ix, iy, ia: 'Idle_Down', x: 77, y: 88, il: { x: ix, y: iy, f: 'Down', r: null } });
  const a = inner(1, 1010, 510); const b = inner(2, 1020, 520);
  create(a);
  join(b, game.roomOf(a), 1);
  game.handle(a, { op: 'start' });
  advance(3500);
  const match = game.matchOf(a);
  assert.ok(match);
  assert.ok(a.ix >= court.x && a.ix <= court.x + court.w && a.iy >= court.y && a.iy <= court.y + court.h);
  assert.equal(a.il.x, a.ix);
  assert.equal(a.x, 77);
  assert.equal(a.y, 88);
  assert.match(a.ia, /^Idle_/);
  game.handle(b, { op: 'leave' });
  assert.equal(b.ix, 1020);
  assert.equal(b.iy, 520);
  assert.equal(b.ia, 'Idle_Down');
  assert.equal(b.il.x, 1020);
  assert.equal(last(b, 'end').ix, 1020);
});

test('modo interior recusa quem está no mundo aberto', () => {
  const { add, create, game, last } = setup({ extra: { interior: true } });
  const outside = add(1, { in: 0 });
  create(outside);
  assert.match(last(outside, 'error').message, /quadra/);
  assert.equal(game.has(outside), false);
});

test('bots use a valid collision context with actual speakers and televisions, even after host disconnect', () => {
  const media = {};
  for (const interior of [false, true]) {
    let speakers, televisions, calls = 0, botCalls = 0;
    const f = setup({extra:{interior, blocksMove(p, from, to) {
      assert.ok(p, 'collision context must exist');
      assert.equal(!!p.in, interior);
      assert.match(p.football, /^basketball-/);
      calls++;
      if(p.id<0)botCalls++;
      return speakers.blocksMove(p,from,to)||televisions.blocksMove(p,from,to);
    }}});
    const opts = {players:f.players,send:()=>{},authorized:()=>true,media,now:()=>f.clock.t};
    speakers = require('./speakers')(opts);
    televisions = require('./televisions')(opts);
    speakers.restore({boxes:[{id:'a'.repeat(20),x:100,y:100,volume:50,tracks:[],space:{inside:interior}}]});
    televisions.restore({screens:[{id:'b'.repeat(20),x:200,y:200,volume:50,scale:1,space:{inside:interior}}]});
    const a=f.add(1,{in:interior?1:0,ix:100,iy:100});
    const b=f.add(2,{in:interior?1:0,ix:100,iy:100});
    f.create(a,{size:5,bots:true});
    f.join(b,f.game.roomOf(a),1);
    f.game.handle(a,{op:'start'});
    f.advance(12000);
    assert.ok(calls>0 && botCalls>0);
    f.game.disconnect(a.id);
    f.players.delete(a.id);
    const before=botCalls;
    f.advance(12000);
    assert.ok(botCalls>before,'bots continue with no original host');
    assert.ok(f.game.matchOf(b));
    f.game.disconnect(b.id);
    f.players.delete(b.id);
    f.advance(1000);
  }
});
