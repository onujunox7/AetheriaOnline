'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createPvp = require('./pvp');
function setup() {
  let time = 100000;
  const players = new Map(), events = [];
  for (const id of [1, 2]) players.set(id, { id, acc: 'test-' + id, pi: { spo: 0 }, authorized: true });
  const pvp = createPvp({ players, authorized: player => player.authorized, send: (player, state) => events.push({ id: player.id, ...state }),
    broadcast: () => {}, now: () => time });
  return { players, pvp, events, advance(ms) { time += ms; pvp.tick(); }, last: () => events.at(-1) };
}
test('PvP enables and disables immediately outside combat', () => {
  const s = setup(), p = s.players.get(1);
  s.pvp.request(p, true);
  assert.equal(p.pi.spo, 1);
  s.pvp.request(p, false);
  assert.equal(p.pi.spo, 0);
  assert.equal(s.last().pending, false);
});
test('disabling during combat keeps both parties vulnerable for ten seconds', () => {
  const s = setup(), p = s.players.get(1), q = s.players.get(2);
  s.pvp.request(p, true); s.pvp.request(q, true);
  s.pvp.hit(p, q);
  s.pvp.request(p, false);
  assert.equal(p.pi.spo, 1);
  assert.equal(s.last().remaining_ms, 10000);
  s.advance(9999);
  assert.equal(p.pi.spo, 1);
  s.advance(1);
  assert.equal(p.pi.spo, 0);
  assert.equal(q.pi.spo, 1);
});
test('new hits renew the countdown and repeated profile packets cannot bypass it', () => {
  const s = setup(), p = s.players.get(1), q = s.players.get(2);
  s.pvp.profile(p, true); s.pvp.profile(q, true);
  s.pvp.hit(p, q); s.pvp.request(p, false);
  s.advance(7000);
  s.pvp.hit(p, q);
  s.pvp.profile(p, false);
  assert.equal(p.pi.spo, 1);
  s.advance(9999);
  assert.equal(p.pi.spo, 1);
  s.advance(1);
  assert.equal(p.pi.spo, 0);
});
test('repeated profile sync does not restart or cancel a pending disable', () => {
  const s = setup(), p = s.players.get(1), q = s.players.get(2);
  s.pvp.profile(p, true); s.pvp.profile(q, true);
  s.pvp.hit(p, q); s.pvp.request(p, false);
  s.advance(5000);
  s.pvp.profile(p, true);
  s.pvp.profile(p, false);
  s.advance(5000);
  assert.equal(p.pi.spo, 0);
});
test('clicking enable cancels a pending disable', () => {
  const s = setup(), p = s.players.get(1), q = s.players.get(2);
  s.pvp.request(p, true); s.pvp.request(q, true);
  s.pvp.hit(p, q); s.pvp.request(p, false);
  s.pvp.request(p, true);
  assert.equal(s.last().pending, false);
  s.advance(10000);
  assert.equal(p.pi.spo, 1);
});
test('reconnecting retains countdown and its completed state by account', () => {
  const s = setup(), p = s.players.get(1), q = s.players.get(2);
  s.pvp.profile(p, true); s.pvp.profile(q, true);
  s.pvp.hit(p, q); s.pvp.request(p, false);
  s.players.delete(1);
  s.advance(11000);
  const reconnect = { id: 3, acc: p.acc, pi: { spo: 1 }, authorized: true };
  s.players.set(3, reconnect);
  s.pvp.profile(reconnect, true);
  assert.equal(reconnect.pi.spo, 0);
});
test('unauthorized players cannot change PvP state', () => {
  const s = setup(), p = s.players.get(1);
  p.authorized = false;
  s.pvp.request(p, true);
  assert.equal(p.pi.spo, 0);
  assert.equal(s.events.length, 0);
});
