'use strict';
const test = require('node:test');
const assert = require('node:assert');
const create = require('./balloon-invites');

function world() {
  const players = new Map(), inbox = new Map();
  let time = 0;
  const add = (id, bl = 0) => {
    const ws = { readyState: 1 };
    const p = { id, nm: 'p' + id, bl, ws };
    players.set(id, p); inbox.set(ws, []);
    return p;
  };
  const inv = create({ players, send: (ws, m) => inbox.get(ws).push(m), authorized: () => true, now: () => time });
  return { players, add, inv, last: p => inbox.get(p.ws).at(-1), advance: ms => { time += ms; } };
}

test('so entra quem foi convidado e aceitou', () => {
  const w = world(), pilot = w.add(1, 1), friend = w.add(2), other = w.add(3);
  assert.equal(w.inv.allowed(1, 2), false);
  w.inv.handle(pilot, { op: 'invite', id: 2 });
  assert.equal(w.last(friend).op, 'invite');
  assert.equal(w.inv.allowed(1, 2), false);
  w.inv.handle(other, { op: 'accept', from: 1 });
  assert.equal(w.inv.allowed(1, 3), false);
  w.inv.handle(friend, { op: 'accept', from: 1 });
  assert.equal(w.inv.allowed(1, 2), true);
});

test('quem nao esta no balao nao convida; recusar nao libera', () => {
  const w = world(), a = w.add(1, 0), b = w.add(2);
  w.inv.handle(a, { op: 'invite', id: 2 });
  assert.equal(w.last(a).op, 'error');
  a.bl = 1;
  w.inv.handle(a, { op: 'invite', id: 2 });
  w.inv.handle(b, { op: 'decline', from: 1 });
  assert.equal(w.inv.allowed(1, 2), false);
});

test('convite expira em 60 s', () => {
  const w = world(), a = w.add(1, 1), b = w.add(2);
  w.inv.handle(a, { op: 'invite', id: 2 });
  w.advance(60001);
  w.inv.handle(b, { op: 'accept', from: 1 });
  assert.equal(w.inv.allowed(1, 2), false);
});

test('dono saiu do balao ou desconectou: convite perde a validade', () => {
  const w = world(), a = w.add(1, 1), b = w.add(2);
  w.inv.handle(a, { op: 'invite', id: 2 });
  w.inv.handle(b, { op: 'accept', from: 1 });
  a.bl = 0; w.inv.tick();
  assert.equal(w.inv.allowed(1, 2), false);
  assert.equal(w.last(b).op, 'revoked');
  a.bl = 1; w.advance(2000);
  w.inv.handle(a, { op: 'invite', id: 2 });
  w.inv.handle(b, { op: 'accept', from: 1 });
  w.players.delete(1); w.inv.tick();
  assert.equal(w.inv.allowed(1, 2), false);
});
