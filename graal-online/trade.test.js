'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const createTrades = require('./trade');

test('fluxo completo de troca: convite, aceite, oferta, anti-scam, trava e confirmação', async () => {
  const players = new Map();
  const sent = [];
  const p1 = { id: 1, acc: 'acc1', nm: 'Alice', ws: { readyState: 1 } };
  const p2 = { id: 2, acc: 'acc2', nm: 'Bob', ws: { readyState: 1 } };
  players.set(1, p1);
  players.set(2, p2);

  const states = {
    acc1: { v: 1, gl: 500, hats: ['hat_01'], hat: 'hat_01', fish: { carp: { count: 2, best_g: 500 } } },
    acc2: { v: 1, gl: 100, hats: ['hat_03'], hat: '', fish: {} },
  };

  const economy = {
    peek: acc => states[acc],
    ensure: async acc => states[acc],
    trade: async (idA, idB, offA, offB) => {
      const sA = states[idA], sB = states[idB];
      sA.gl = sA.gl - offA.gl + offB.gl;
      sB.gl = sB.gl - offB.gl + offA.gl;
      sA.hats = [...new Set([...sA.hats.filter(h => !offA.hats.includes(h)), ...offB.hats])];
      sB.hats = [...new Set([...sB.hats.filter(h => !offB.hats.includes(h)), ...offA.hats])];
      sA.v++; sB.v++;
      return { stateA: sA, stateB: sB };
    },
  };

  const trades = createTrades({
    players,
    send: (ws, msg) => sent.push({ to: ws === p1.ws ? 1 : 2, msg }),
    authorized: () => true,
    economy,
  });

  await trades.handle(p1, { t: 'trade', op: 'invite', id: 2 });
  await trades.handle(p2, { t: 'trade', op: 'accept', from: 1 });
  await trades.handle(p1, { t: 'trade', op: 'offer', glims: 200, hats: ['hat_01'], fish: {} });
  await trades.handle(p2, { t: 'trade', op: 'offer', glims: 0, hats: ['hat_03'], fish: {} });

  // Trava ambos, depois p2 destrava -> anti-scam destrava confirmação
  await trades.handle(p1, { t: 'trade', op: 'lock', locked: true });
  await trades.handle(p2, { t: 'trade', op: 'lock', locked: true });
  await trades.handle(p1, { t: 'trade', op: 'confirm' });
  await trades.handle(p2, { t: 'trade', op: 'confirm' });

  assert.equal(states.acc1.gl, 300);
  assert.equal(states.acc2.gl, 300);
  assert.deepEqual(states.acc1.hats, ['hat_03']);
  assert.deepEqual(states.acc2.hats, ['hat_01']);
  assert.ok(sent.some(e => e.to === 1 && e.msg.t === 'trade' && e.msg.op === 'done'));
  assert.ok(sent.some(e => e.to === 2 && e.msg.t === 'trade' && e.msg.op === 'done'));
});
