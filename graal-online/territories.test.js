'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Territories, CAPTURE_POINTS, SHIELD_MS } = require('./territories');

const DEF = [{ id: 't1', name: 'Torre', kind: 'tower', x: 1000, y: 1000, r: 100, reward: 50 }];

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
  const state = () => terr.states.get('t1');
  return { terr, add, run, state, sent, credits, queries, players, advance: ms => { time += ms; } };
}

test('guilda sozinha captura e os presentes recebem recompensa uma vez cada', async () => {
  const t = setup();
  t.add(1, 'aa'); t.add(2, 'aa'); t.add(3, 'aa');
  t.run(Math.ceil(CAPTURE_POINTS / 3) + 2);
  assert.equal(t.state().ownerId, 'aa');
  assert.equal(t.credits.length, 3);
  assert.deepEqual(t.credits.map(c => c.amount), [50, 50, 50]);
  assert.equal(new Set(t.credits.map(c => c.rid)).size, 3, 'rid único por conta');
  assert.ok(t.queries.some(q => /UPDATE graal_territories/.test(q.sql)));
});

test('duas guildas juntas na zona congelam a captura', () => {
  const t = setup();
  t.add(1, 'aa'); t.add(2, 'bb');
  t.run(60);
  assert.equal(t.state().contested, true);
  assert.equal(t.state().ownerId, null);
  assert.equal(t.state().progress, 0);
});

test('quem está dentro de casa, em outro mundo ou fora do raio não conta', () => {
  const t = setup();
  t.add(1, 'aa', { in: 1 }); t.add(2, 'aa', { x: 5000 }); t.add(3, 'aa', { hp: 0 }); t.add(4, 'aa', { auth: false }); t.add(5, 'aa', { guildId: null });
  t.run(10);
  assert.equal(t.state().present, 0);
  assert.equal(t.state().progress, 0);
});

test('o escudo impede nova captura e a defesa do dono apaga o progresso do atacante', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.run(CAPTURE_POINTS + 2);
  assert.equal(t.state().ownerId, 'aa');
  a.x = 0; // dono sai
  const b = t.add(2, 'bb'); t.run(30);
  assert.equal(t.state().ownerId, 'aa', 'protegido');
  assert.equal(t.state().progress, 0);
  t.advance(SHIELD_MS + 1000);
  t.run(CAPTURE_POINTS + 5);
  assert.equal(t.state().ownerId, 'bb');
  assert.equal(b.guildId, 'bb');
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

test('ataque ao território de outra guilda avisa o dono', () => {
  const t = setup();
  const a = t.add(1, 'aa'); t.run(CAPTURE_POINTS + 2);
  a.x = 0; t.advance(SHIELD_MS + 1000);
  t.add(2, 'bb'); t.run(3);
  assert.ok(t.sent.some(s => s.m.op === 'event' && s.m.kind === 'attacked' && s.to === 1));
});
