'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const createFriends = require('./friends');
const describe = require('./friend-profile');
const customLooks = require('./custom-looks');

function accountFixture() {
  const looks = customLooks.empty();
  for (const kind of ['head', 'hat']) {
    looks.library[kind] = [{ id: kind, png: 'data:image/png;base64,' + Buffer.from(kind).toString('base64'), animation: { height: 48, delays: [0.1, 0.2] } }];
    looks.equipped[kind] = kind;
  }
  return {
    account: { id: 'private-account', session: 'private-session', name: 'Private Discord name', data: {
      graal_nick: 'Amigo salvo', graal_skin_v2: JSON.stringify({ b: 7, h: 12, c: ['#123456', null, null, null, null] }),
      graal_equip_v1: JSON.stringify({ e: { h: 6, s: 1, d: 2 } }), graal_profile_v1: JSON.stringify({ st: 'Explorando', tt: 'novato', kills: 3, secret: 'private-value' }), graal_playtime: '600'
    } },
    state: { looks, hat: 'hat_03', kills: 9, gl: 987654 }
  };
}

test('offline friend summary includes saved name and equipped appearance without image payloads', () => {
  const fixture = accountFixture();
  const value = describe(fixture.account, fixture.state, null);
  assert.equal(value.nm, 'Amigo salvo');
  assert.equal(value.appearance.h, 12);
  assert.equal(value.appearance.e.hat, 'hat_03');
  assert.equal(value.skins, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 1000);
});

test('friend profile exposes whitelisted public data and equipped images only', () => {
  const fixture = accountFixture();
  const value = describe(fixture.account, fixture.state, null, true);
  assert.equal(value.profile.st, 'Explorando');
  assert.equal(value.profile.kills, 9);
  assert.equal(value.profile.pt, 600);
  assert.equal(value.profile._h, 12);
  assert.equal(value.skins.hat.png, fixture.state.looks.library.hat[0].png);
  assert.deepEqual(value.skins.head.animation.delays, [0.1, 0.2]);
  assert.doesNotMatch(JSON.stringify(value), /private-|987654|Discord/);
});

test('live visual state replaces saved appearance and changes its revision', () => {
  const fixture = accountFixture();
  const before = describe(fixture.account, fixture.state, null);
  const live = { ok: 1, nm: 'Nome atual', h: 25, b: 11, e: { h: 2, s: 6, d: 6 }, hs: 'data:image/png;base64,YQ==', ts: null, pi: { st: 'Online' } };
  const value = describe(fixture.account, fixture.state, live, true);
  assert.equal(value.nm, 'Nome atual');
  assert.equal(value.appearance.h, 25);
  assert.equal(value.appearance.e.h, 2);
  assert.equal(value.profile.st, 'Online');
  assert.notEqual(before.revision, value.revision);
});

test('initial placeholder name preserves saved nickname and malformed public values stay bounded', () => {
  const fixture = accountFixture();
  fixture.account.data.graal_skin_v2 = JSON.stringify({ h: 999, c: { secret: 'private-value' } });
  const value = describe(fixture.account, fixture.state, { ok: 1, nm: '?', c: { private: true } }, true);
  assert.equal(value.nm, 'Amigo salvo');
  assert.equal(value.appearance.h, 36);
  assert.equal(value.appearance.c, null);
});

function socialFixture(describer) {
  const players = new Map();
  for (let id = 1; id <= 2; id++) players.set(id, { id, acc: 'account-' + id, nm: 'Player ' + id, auth: true, ws: { readyState: 1, messages: [] } });
  const online = new Map([...players.values()].map(player => [player.acc, player]));
  const friends = createFriends({ players, online: code => online.get(code), authorized: player => player.auth,
    send: (socket, message) => socket.messages.push(message), save: () => {}, describe: describer });
  friends.restore({ friends: { 'account-1': [{ a: 'account-2', nm: '?' }] } });
  return { friends, players, online, act: message => friends.handle(players.get(1), message), last: () => players.get(1).ws.messages.at(-1) };
}

test('profile lookup is restricted to added friends and works while the friend is offline', () => {
  const fixture = accountFixture();
  const social = socialFixture((account, player, full) => describe(fixture.account, fixture.state, player, full));
  social.online.delete('account-2');
  social.act({ op: 'get' });
  const entry = social.last().friends[0];
  assert.equal(entry.nm, 'Amigo salvo');
  assert.equal(entry.on, false);
  assert.equal(social.last().details, 1);
  assert.equal(social.last().friends.length, 1);
  social.act({ op: 'profile', f: entry.f });
  assert.equal(social.last().op, 'profile');
  assert.equal(social.last().id, null);
  assert.equal(social.last().profile._h, 12);
  assert.doesNotMatch(JSON.stringify(social.last()), /account-2|private-/);
  social.act({ op: 'profile', f: '0000000000000000' });
  assert.equal(social.last().op, 'error');
  assert.equal(social.last().profile, undefined);
});

test('unauthorized clients cannot read friend profiles', () => {
  const social = socialFixture(() => { throw Error('Unauthorized lookup'); });
  social.players.get(1).auth = false;
  social.act({ op: 'profile', f: '0000000000000000' });
  assert.equal(social.players.get(1).ws.messages.length, 0);
});

test('friend profile response respects the existing packet budget', () => {
  const social = socialFixture((account, player, full) => full ? { skins: { head: { png: 'x'.repeat(610000) } } } : {});
  social.act({ op: 'get' });
  const code = social.last().friends[0].f;
  social.act({ op: 'profile', f: code });
  assert.equal(social.last().op, 'error');
  assert.ok(Buffer.byteLength(JSON.stringify(social.last())) < 1000);
});

test('offline profile keeps the last live head and restores it after a server restart', () => {
  const fixture = accountFixture();
  const packets = [];
  const player = { id: 2, acc: 'account-2', ok: 1, nm: 'Último nome', h: 31, b: 8, e: { h: 3 }, pi: { st: 'Último status' }, ws: { readyState: 1 } };
  const requester = { id: 1, acc: 'account-1', ws: { readyState: 1 } };
  const players = new Map([[1, requester], [2, player]]);
  let saved;
  const options = { players, online: () => null, authorized: () => true, send: (socket, message) => packets.push(message),
    save: data => { saved = data; }, describe: (account, live, full) => describe(fixture.account, fixture.state, live, full) };
  const friends = createFriends(options);
  friends.restore({ friends: { 'account-1': [{ a: 'account-2', nm: '?' }], 'account-2': [{ a: 'account-1', nm: 'Player 1' }] } });
  friends.disconnect(player);
  assert.equal(saved.profiles['account-2'].h, 31);
  assert.equal(saved.profiles['account-2'].hs, undefined);
  const restored = createFriends(options);
  restored.restore(saved);
  restored.handle(requester, { op: 'get' });
  const code = packets.at(-1).friends[0].f;
  assert.equal(packets.at(-1).friends[0].nm, 'Último nome');
  restored.handle(requester, { op: 'profile', f: code });
  assert.equal(packets.at(-1).appearance.h, 31);
  assert.equal(packets.at(-1).profile.st, 'Último status');
  assert.ok(packets.at(-1).skins.head.png);
  assert.doesNotMatch(JSON.stringify(packets.at(-1)), /account-2|private-/);
});
