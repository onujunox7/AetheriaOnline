'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Territories, CAPTURE_POINTS, SHIELD_MS, HIT_POINTS, HIT_INTERVAL_MS } = require('./territories');

const DEF = [{ id: 't1', name: 'Torre', kind: 'tower', x: 1000, y: 1000, r: 100, reward: 50 }];
const HITS_TO_CAPTURE = Math.ceil(CAPTURE_POINTS / HIT_POINTS);

function setup() {
  let time = 1000000;
  const sent = [], credits = [], queries = [];
  const players = new Map();
  const pool = { query: async (sql, args) => { queries.push({ sql, args }); return { rows: [], rowCount: 0 }; } };
  const terr = new Territories({
    pool, players, defs: DEF, now: () => time,
    send: (p, m) => sent.push({ to: p.id, m }),
    authorized: p => p.auth !== false,
    credit: (account, amount, rid) => { credits.push({ account, amount, rid }); return Promise.resolve({ state: {} }); }
  });
  const add = (id, guildId, extra = {}) => {
    const p = { id, acc: 'acc' + id, ok: 1, hp: 10, x: 1000, y: 1000, guildId, gt: guildId.slice(0, 2).toUpperCase(), gn: 'Guilda ' + guildId, ...extra };
    players.set(id, p); return p;
  };
  const run = seconds => { for (let i = 0; i < seconds; i++) { time += 1000; terr.tick(); } };
  const hit = (p, n = 1) => { for (let i = 0; i < n; i++) { time += HIT_INTERVAL_MS + 1; terr.handle(p, { v: 1, op: 'hit', id: 't1' }); } };
  const state = () => terr.states.get('t1');
  return { terr, add, run, hit, state, sent, credits, queries, players, advance: ms => { time += ms; } };
}

test('só presença na zona não captura: é preciso bater na bandeira', () => {
  const t = setup();
  t.add(1, 'aa'); t.add(2, 'aa'); t.add(3, 'aa');
  t.run(CAPTURE_POINTS);
  assert.equal(t.state().ownerId, null);
  assert.equal(t.state().progress, 0);
  assert.equal(t.state().present, 3);
});

test('guilda captura batendo na bandeira e os presentes recebem recompensa uma vez cada', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.add(2, 'aa'); t.add(3, 'aa');
  t.hit(a, HITS_TO_CAPTURE);
  assert.equal(t.state().ownerId, 'aa');
  assert.equal(t.credits.length, 3);
  assert.deepEqual(t.credits.map(c => c.amount), [50, 50, 50]);
  assert.equal(new Set(t.credits.map(c => c.rid)).size, 3, 'rid único por conta');
  assert.ok(t.queries.some(q => /UPDATE graal_territories/.test(q.sql)));
});

test('golpes rápidos demais do mesmo jogador contam uma vez só', () => {
  const t = setup();
  const a = t.add(1, 'aa');
  t.hit(a);
  for (let i = 0; i < 10; i++) t.terr.handle(a, { v: 1, op: 'hit', id: 't1' }); // mesmo instante
  assert.equal(t.state().progress, HIT_POINTS);
});

test('golpe de longe, de dentro de casa ou sem guilda não conta', () => {
  const t = setup();
  const far = t.add(1, 'aa', { x: 1080 });          // dentro da zona, mas longe da bandeira
  const inside = t.add(2, 'aa', { in: 1 });
  const nobody = t.add(3, 'aa', { guildId: null });
  const dead = t.add(4, 'aa', { hp: 0 });
  const guest = t.add(5, 'aa', { auth: false });
  for (const p of [far, inside, nobody, dead, guest]) t.hit(p, 5);
  assert.equal(t.state().progress, 0);
});

test('dentro da torre deste território (in + tw) o golpe conta; em casa ou na torre de outro território não', () => {
  const t = setup();
  const tower = t.add(1, 'aa', { in: 1, tw: 't1' });
  const other = t.add(2, 'aa', { in: 1, tw: 'outro' });
  const house = t.add(3, 'aa', { in: 1, tw: '' });
  t.hit(other, 5); t.hit(house, 5);
  assert.equal(t.state().progress, 0);
  t.hit(tower, 1);
  assert.equal(t.state().progress, HIT_POINTS);
});

test('duas guildas juntas na zona travam a bandeira', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.add(2, 'bb');
  t.hit(a, 5);
  t.run(1);
  assert.equal(t.state().contested, true);
  assert.equal(t.state().progress, 0);
  assert.equal(t.state().ownerId, null);
});

test('o escudo impede nova captura e o dono não bate na própria bandeira', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.hit(a, HITS_TO_CAPTURE);
  assert.equal(t.state().ownerId, 'aa');
  t.hit(a, 5);
  assert.equal(t.state().progress, 0, 'dono batendo não faz nada');
  a.x = 0; // dono sai
  const b = t.add(2, 'bb'); t.hit(b, HITS_TO_CAPTURE);
  assert.equal(t.state().ownerId, 'aa', 'protegido');
  assert.equal(t.state().progress, 0);
  t.advance(SHIELD_MS + 1000);
  t.hit(b, HITS_TO_CAPTURE);
  assert.equal(t.state().ownerId, 'bb');
});

test('a defesa do dono na zona apaga o progresso do atacante', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.hit(a, HITS_TO_CAPTURE);
  a.x = 0; t.advance(SHIELD_MS + 1000);
  const b = t.add(2, 'bb'); t.hit(b, 10);
  const before = t.state().progress;
  assert.equal(before, 10 * HIT_POINTS);
  b.x = 0; a.x = 1000; // atacante sai, dono volta
  t.run(10);
  assert.ok(t.state().progress < before, 'dono presente apaga o progresso');
});

test('sem ninguém na zona o progresso do atacante cai devagar', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.hit(a, 10);
  a.x = 0;
  t.run(20);
  assert.ok(t.state().progress < 10 * HIT_POINTS);
});

test('estado só é enviado a quem pediu e handle limita a taxa', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.add(2, 'bb', { x: 0 });
  t.terr.handle(a, { v: 1, op: 'get' });
  assert.equal(t.sent.filter(s => s.m.op === 'state').length, 1);
  assert.equal(t.sent[0].to, 1);
  for (let i = 0; i < 10; i++) t.terr.handle(a, { v: 1, op: 'get' });
  assert.ok(t.sent.length <= 4, 'no máximo 4 por segundo');
  t.terr.handle(a, { v: 2, op: 'get' }); // versão inválida é ignorada
});

test('ataque à bandeira de outra guilda avisa o dono', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.hit(a, HITS_TO_CAPTURE);
  a.x = 0; t.advance(SHIELD_MS + 1000);
  const b = t.add(2, 'bb'); t.hit(b, 1);
  assert.ok(t.sent.some(s => s.m.op === 'event' && s.m.kind === 'attacked' && s.to === 1));
});
