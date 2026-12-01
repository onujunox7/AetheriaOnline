'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createBasketball = require('./basketball');
const { TEAM_SIZE, TARGET } = createBasketball;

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
  const join = (p, team) => game.handle(p, { op: 'join', version: 1, team });
  const last = (p, op) => [...p.ws.out].reverse().find(m => m.op === op);
  return { clock, players, game, add, advance, join, last };
}

test('exige versão e time para entrar na fila', () => {
  const { add, game, last } = setup();
  const a = add(1);
  game.handle(a, { op: 'join', team: 0 });
  assert.match(last(a, 'error').message, /Atualize/);
  game.handle(a, { op: 'join', version: 1 });
  assert.match(last(a, 'error').message, /time/);
  assert.equal(game.has(a), false);
});

test('começa dez segundos depois de ter os dois times e marca p.football', () => {
  const { add, join, advance, game } = setup();
  const a = add(1); const b = add(2);
  join(a, 0); join(b, 1);
  advance(9500);
  assert.equal(game.matchOf(a), undefined);
  advance(1000);
  const match = game.matchOf(a);
  assert.ok(match);
  assert.equal(a.football, match.id);
  assert.match(a.football, /^basketball-/);
  assert.equal(match.phase, 'tipoff');
  assert.equal(match.holder, a.id);
});

test('times completos iniciam na hora e um time cheio recusa mais um jogador', () => {
  const { add, join, game, last } = setup();
  const all = [];
  for (let i = 0; i < TEAM_SIZE; i++) { all.push(add(10 + i)); join(all[i], 0); }
  const extra = add(99);
  join(extra, 0);
  assert.match(last(extra, 'error').message, /completo/);
  for (let i = 0; i < TEAM_SIZE; i++) { const p = add(20 + i); join(p, 1); all.push(p); }
  game.tick();
  assert.ok(game.matchOf(all[0]));
  assert.equal(game.matchOf(all[0]).entries.size, TEAM_SIZE * 2);
});

test('arremesso certo de perto vale 2, devolve a posse ao adversário e reinicia a rodada', () => {
  const { add, join, advance, game } = setup({ random: () => 0 });
  const a = add(1); const b = add(2);
  join(a, 0); join(b, 1);
  advance(10500);
  advance(3000);
  const match = game.matchOf(a);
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
  const { add, join, advance, game, last } = setup({ random: () => 0 });
  const a = add(1); const b = add(2);
  join(a, 0); join(b, 1);
  advance(13500);
  const match = game.matchOf(a);
  const entry = match.entries.get(a.id);
  entry.x = 0; entry.y = 144;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  assert.match(last(a, 'notice').message, /longe/);
  entry.x = 480 - 24 - 130;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  assert.equal(match.shot.points, 3);
});

test('errar o arremesso solta a bola para rebote', () => {
  const { add, join, advance, game } = setup({ random: () => 0.99 });
  const a = add(1); const b = add(2);
  join(a, 0); join(b, 1);
  advance(13500);
  const match = game.matchOf(a);
  const entry = match.entries.get(a.id);
  entry.x = 480 - 24 - 40; entry.y = 144;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  advance(1200);
  assert.deepEqual(match.score, [0, 0]);
  assert.equal(match.shot, null);
  assert.ok(match.holder === 0 || match.holder === b.id || match.holder === a.id);
});

test('passe chega ao companheiro dentro do cone', () => {
  const { add, join, advance, game } = setup();
  const a = add(1); const c = add(2); const b = add(3);
  join(a, 0); join(c, 0); join(b, 1);
  advance(13500);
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
  const { add, join, advance, game } = setup();
  const a = add(1); const b = add(2);
  join(a, 0); join(b, 1);
  advance(13500);
  const match = game.matchOf(a);
  match.entries.get(b.id).x = 450; match.entries.get(b.id).y = 20;
  game.handle(a, { op: 'pass', dx: 0, dy: 1, match: match.id, round: match.round });
  assert.equal(match.holder, 0);
  assert.equal(match.lock.id, a.id);
  // Com a bola colada em quem passou, o bloqueio impede a recaptura até expirar.
  const passer = match.entries.get(a.id);
  match.ball.x = passer.x; match.ball.y = passer.y; match.ball.vx = 0; match.ball.vy = 0;
  advance(100);
  assert.equal(match.holder, 0);
  advance(400);
  assert.equal(match.holder, a.id);
});

test('adversário rouba a bola ao encostar no driblador', () => {
  const { add, join, advance, game } = setup();
  const a = add(1); const b = add(2);
  join(a, 0); join(b, 1);
  advance(13500);
  const match = game.matchOf(a);
  const holder = match.entries.get(a.id); const rival = match.entries.get(b.id);
  holder.x = 200; holder.y = 144; holder.pickedAt = -Infinity;
  rival.x = 240; rival.y = 144;
  advance(100);
  assert.equal(match.holder, a.id);
  rival.x = 205;
  advance(100);
  assert.equal(match.holder, b.id);
});

test('time de um jogador que sai perde por abandono e todos voltam à posição de origem', () => {
  const { add, join, advance, game, last } = setup();
  const a = add(1, { x: 77, y: 88 }); const b = add(2, { x: 55, y: 66 });
  join(a, 0); join(b, 1);
  advance(10500);
  game.handle(b, { op: 'leave' });
  const match = game.matchOf(a);
  assert.equal(match.phase, 'finished');
  assert.equal(match.winner, 0);
  assert.equal(b.football, undefined);
  assert.equal(b.x, 55);
  advance(4500);
  assert.equal(a.football, undefined);
  assert.equal(a.x, 77);
  assert.equal(last(a, 'end').reason, 'forfeit');
});

test('jogador em outro minigame ou fora do espaço permitido não entra na fila', () => {
  const { add, join, game, last } = setup({ extra: { canEnter: p => p.in === 5, conflict: p => p.busy } });
  const a = add(1, { in: 0 });
  join(a, 0);
  assert.match(last(a, 'error').message, /quadra/);
  const b = add(2, { in: 5, busy: true });
  join(b, 0);
  assert.match(last(b, 'error').message, /outro minigame/);
  const c = add(3, { in: 5 });
  join(c, 0);
  assert.equal(game.has(c), true);
});

test('chegar ao placar alvo encerra a partida', () => {
  const { add, join, advance, game } = setup({ random: () => 0 });
  const a = add(1); const b = add(2);
  join(a, 0); join(b, 1);
  advance(13500);
  const match = game.matchOf(a);
  match.score[0] = TARGET - 2;
  const entry = match.entries.get(a.id);
  entry.x = 480 - 24 - 40; entry.y = 144;
  game.handle(a, { op: 'shoot', match: match.id, round: match.round });
  advance(1200);
  assert.equal(match.phase, 'finished');
  assert.equal(match.reason, 'target');
  assert.equal(match.winner, 0);
});

test('modo interior move ix/iy/ia, preserva a porta x/y e restaura o ponto ao sair', () => {
  const court = { x: 1000, y: 500, w: 480, h: 288 };
  const { add, join, advance, game, last } = setup({ extra: { interior: true, court } });
  const inner = (id, ix, iy) => add(id, { in: 1, ix, iy, ia: 'Idle_Down', x: 77, y: 88, il: { x: ix, y: iy, f: 'Down', r: null } });
  const a = inner(1, 1010, 510); const b = inner(2, 1020, 520);
  join(a, 0); join(b, 1);
  advance(10500);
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
  const { add, join, game, last } = setup({ extra: { interior: true } });
  const outside = add(1, { in: 0 });
  join(outside, 0);
  assert.match(last(outside, 'error').message, /quadra/);
  assert.equal(game.has(outside), false);
});

test('treino: exige versão e time e começa na hora com bots nos dois times', () => {
  const { add, game, last } = setup();
  const a = add(1);
  game.handle(a, { op: 'practice', team: 0 });
  assert.match(last(a, 'error').message, /Atualize/);
  game.handle(a, { op: 'practice', version: 1 });
  assert.match(last(a, 'error').message, /time/);
  assert.equal(game.has(a), false);
  game.handle(a, { op: 'practice', version: 1, team: 1 });
  const match = game.matchOf(a);
  assert.ok(match);
  assert.equal(a.football, match.id);
  assert.equal(match.entries.size, TEAM_SIZE * 2);
  const teams = [0, 0];
  for (const entry of match.entries.values()) teams[entry.team]++;
  assert.deepEqual(teams, [TEAM_SIZE, TEAM_SIZE]);
  assert.equal(match.entries.get(a.id).team, 1);
  assert.equal(match.holder, a.id);
  const state = last(a, 'state');
  assert.equal(state.players.length, TEAM_SIZE * 2);
  const bots = state.players.filter(entry => entry.id < 0);
  assert.equal(bots.length, TEAM_SIZE * 2 - 1);
  assert.ok(bots.every(entry => /^Bot /.test(entry.nm)));
});

test('treino: sair encerra a partida, remove os bots e devolve o jogador', () => {
  const { add, game, last, advance } = setup();
  const a = add(1);
  game.handle(a, { op: 'practice', version: 1, team: 0 });
  advance(1000);
  game.handle(a, { op: 'leave' });
  assert.equal(game.matchOf(a), undefined);
  assert.equal(a.football, undefined);
  assert.equal(last(a, 'end').reason, 'leave');
  advance(5000);
  assert.equal(game.has(a), false);
});

test('treino: quem desconecta encerra a partida com bots', () => {
  const { add, game, advance } = setup();
  const a = add(1);
  game.handle(a, { op: 'practice', version: 1, team: 0 });
  advance(500);
  a.ws.readyState = 3;
  advance(100);
  assert.equal(game.matchOf(a), undefined);
});

test('treino: os bots jogam sozinhos, atacam e marcam pontos sem travar', () => {
  const { add, game, last, advance } = setup({ random: () => 0 });
  const a = add(1);
  game.handle(a, { op: 'practice', version: 1, team: 0 });
  advance(3100);
  const match = game.matchOf(a);
  assert.equal(match.phase, 'playing');
  const start = [...match.entries.values()].filter(entry => entry.bot).map(entry => ({ x: entry.x, y: entry.y }));
  advance(20000);
  const moved = [...match.entries.values()].filter(entry => entry.bot).some((entry, i) => Math.hypot(entry.x - start[i].x, entry.y - start[i].y) > 5);
  assert.ok(moved, 'os bots se movem');
  assert.ok(match.score[0] + match.score[1] > 0, 'alguém pontua: ' + match.score);
  for (const entry of match.entries.values()) assert.ok(Number.isFinite(entry.x) && Number.isFinite(entry.y));
  assert.equal(last(a, 'state').players.length, TEAM_SIZE * 2);
});

test('treino: partida de treino acaba por tempo e devolve todos', () => {
  const { add, game, last, advance } = setup({ random: () => 0.99 });
  const a = add(1);
  game.handle(a, { op: 'practice', version: 1, team: 0 });
  advance(250000);
  assert.equal(game.matchOf(a), undefined);
  assert.equal(a.football, undefined);
  assert.ok(last(a, 'end'));
});
