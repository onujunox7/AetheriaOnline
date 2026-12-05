'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createDungeons = require('./dungeons');
const {center} = require('./dungeon');
const {createFixture, waitFor} = require('./dungeon_fixture');
const map = require('./dungeon_brasas.json');
const ruins = require('./dungeon_ruins.json');

test('reviewed generated map is identical in client/backend and has a separate coordinate range', () => {
  const client = fs.readFileSync(path.join(process.env.WM_PROJECT || path.resolve(__dirname, '../../../Aetheriav1/graal-godot'), 'data/dungeon_brasas.json'));
  assert.deepEqual(client, fs.readFileSync(path.join(__dirname, 'dungeon_brasas.json')));
  assert.equal(map.generator.seed, 619);
  assert.equal(map.rooms.length, 9);
  assert.equal(Buffer.from(map.s, 'base64').length, map.w * map.h);
  assert.equal(Buffer.from(map.t, 'base64').length, map.w * map.h * 2);
  for (const old of [ruins, require('./dungeon_castle.json'), require('./dungeon_catacumbas.json')]) {
    assert.notEqual(map.layout, old.layout);
    assert.notEqual(map.progress_key, old.progress_key);
    const separated = map.origin[0] + map.w * 8 <= old.origin[0] || old.origin[0] + old.w * 8 <= map.origin[0] ||
      map.origin[1] + map.h * 8 <= old.origin[1] || old.origin[1] + old.h * 8 <= map.origin[1];
    assert.ok(separated);
  }
});

test('generated dungeon shares guards, key, puzzle and boss while completing each explorer separately', () => {
  let now = 1000;
  const players = new Map(), messages = new Map();
  for (const [id, selected] of [[1, map], [2, map], [3, ruins]]) {
    const spawn = center(selected.spawn);
    players.set(id, {id, acc: 'brasas-test-' + id, ok: true, in: true, hp: 300, hm: 300,
      ix: selected.origin[0] + spawn.x, iy: selected.origin[1] + spawn.y, ws: {id, readyState: 1}});
    messages.set(id, []);
  }
  const game = createDungeons({players, send: (ws, data) => messages.get(ws.id).push(data),
    authorized: () => true, now: () => now, getCombatState: () => ({lvl: 10, up: 0})});
  const command = (id, op, extra = {}, selected = map) => game.handle(players.get(id), {map: selected.id, op, ...extra});
  const state = (id = 1, selected = map) => {
    command(id, 'get', {}, selected);
    return messages.get(id).findLast(m => m.op === 'state' && m.map === selected.id);
  };
  const at = (id, cell, dy = 16) => {
    const p = players.get(id), point = center(cell);
    p.ix = map.origin[0] + point.x; p.iy = map.origin[1] + point.y + dy;
  };
  const interact = (id, objectId) => {
    at(id, map.objects.find(o => o.id === objectId).cell);
    command(id, 'interact', {id: objectId});
  };
  const fight = enemyId => {
    for (let n = 0; n < 20; n++) {
      const enemy = state().enemies.find(e => e.id === enemyId);
      if (!enemy.hp) return;
      const p = players.get(1);
      p.ix = map.origin[0] + enemy.x; p.iy = map.origin[1] + enemy.y + 14;
      command(1, 'hit', {enemy: enemyId, weapon: 'sword'});
      now += 1100; game.tick();
    }
    assert.fail('enemy not defeated: ' + enemyId);
  };
  assert.equal(state().inside, true);
  command(1, 'interact', {id: 'key'});
  assert.equal(state().key, false, 'distant chest request rejected');
  interact(1, 'key');
  assert.equal(state().key, false, 'guards must be defeated');
  interact(1, 'boss_gate');
  assert.equal(state().gate, false);
  for (const enemy of map.enemies.filter(e => e.room === 'guards')) fight(enemy.id);
  assert.equal(state(2).gates.guards_gate, true);
  interact(1, 'key');
  assert.equal(state(2).key, true);
  interact(1, 'boss_gate');
  assert.equal(state().gate, false, 'key alone does not skip the puzzle');
  interact(1, 'west');
  assert.deepEqual(state().flames, []);
  for (const id of ['east', 'north', 'west']) interact(1, id);
  assert.equal(state(2).solved, true);
  interact(1, 'boss_gate');
  assert.equal(state(2).gate, true);
  interact(1, 'relic');
  assert.equal(state().complete, false, 'living boss protects relic');
  fight('warden');
  assert.equal(state(2).gates.relic_gate, true);
  interact(1, 'relic');
  assert.equal(state().complete, true);
  assert.equal(state(2).complete, false);
  interact(2, 'relic');
  assert.equal(state(2).complete, true);
  assert.equal(state(3, ruins).key, false, 'old dungeon state preserved');
});

test('production WebSocket handler admits the generated dungeon and keeps old explorers isolated', {timeout: 12000}, async t => {
  const f = await createFixture(map); t.after(() => f.close());
  const explorer = await f.connect(map), other = await f.connect(ruins);
  explorer.enter(); other.enter();
  await waitFor(() => explorer.state()?.inside && other.state()?.inside);
  assert.equal(explorer.state().layout, map.layout);
  assert.equal(explorer.state().enemies.length, 5);
  assert.equal(other.state().map, ruins.id);
  explorer.send({map: ruins.id, op: 'interact', id: 'key'});
  other.send({op: 'get'});
  await waitFor(() => other.state()?.inside);
  assert.equal(other.state().key, false);
});
