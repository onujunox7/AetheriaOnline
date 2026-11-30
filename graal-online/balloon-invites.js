'use strict';

// Convites do balao: so o piloto convida; so quem aceitou pode ser passageiro.
// Os convites ficam em memoria e valem enquanto o dono continuar dentro do balao.
module.exports = function createBalloonInvites({ players, send, authorized, now = Date.now }) {
  const TTL = 60000;
  const pending = new Map(); // convidado -> { from, until }
  const guests = new Map();  // piloto -> Set de convidados que aceitaram
  const rate = new Map();
  const live = p => !!p && players.get(p.id) === p && p.ws.readyState === 1 && authorized(p);
  const piloting = p => live(p) && p.bl === 1;
  const emit = (id, data) => { const p = players.get(id); if (p) send(p.ws, { t: 'binv', ...data }); };
  const name = p => String(p?.nm || '?').slice(0, 24);

  function tick() {
    for (const [target, invite] of pending) {
      if (invite.until > now() && piloting(players.get(invite.from)) && live(players.get(target))) continue;
      pending.delete(target);
      emit(target, { op: 'cancel', from: invite.from });
    }
    for (const [pilot, set] of guests) {
      const gone = !piloting(players.get(pilot));
      for (const id of set) {
        if (!gone && live(players.get(id))) continue;
        set.delete(id);
        emit(id, { op: 'revoked', from: pilot });
      }
      if (gone || !set.size) guests.delete(pilot);
    }
    for (const id of rate.keys()) if (!players.has(id)) rate.delete(id);
  }

  function handle(p, m) {
    if (!live(p)) return;
    const time = now();
    let bucket = rate.get(p.id);
    if (!bucket || time - bucket.at >= 1000) { bucket = { at: time, count: 0 }; rate.set(p.id, bucket); }
    if (++bucket.count > 5) return;
    tick();
    const error = message => emit(p.id, { op: 'error', message });
    if (m.op === 'invite') {
      if (!piloting(p)) return error('Entre no seu bal\u00e3o para convidar.');
      const target = Number.isSafeInteger(m.id) ? players.get(m.id) : null;
      if (!live(target) || target.id === p.id || target.hid || p.hid) return error('Jogador indispon\u00edvel.');
      if (guests.get(p.id)?.has(target.id)) return error('Esse jogador j\u00e1 foi convidado.');
      if (pending.has(target.id)) return error('Esse jogador j\u00e1 tem um convite pendente.');
      pending.set(target.id, { from: p.id, until: time + TTL });
      emit(target.id, { op: 'invite', from: p.id, nm: name(p), remaining: TTL });
      return emit(p.id, { op: 'notice', message: 'Convite do bal\u00e3o enviado.' });
    }
    if (m.op === 'accept' || m.op === 'decline') {
      const invite = pending.get(p.id);
      if (!invite || invite.from !== m.from) return error('O convite expirou ou foi cancelado.');
      pending.delete(p.id);
      if (m.op === 'decline') return emit(invite.from, { op: 'notice', message: name(p) + ' recusou o convite do bal\u00e3o.' });
      if (!guests.has(invite.from)) guests.set(invite.from, new Set());
      guests.get(invite.from).add(p.id);
      emit(invite.from, { op: 'notice', message: name(p) + ' aceitou o convite do bal\u00e3o.' });
      return emit(p.id, { op: 'accepted', from: invite.from, nm: name(players.get(invite.from)) });
    }
    error('A\u00e7\u00e3o inv\u00e1lida.');
  }

  const allowed = (pilot, guest) => !!guests.get(pilot)?.has(guest);
  return { handle, tick, allowed };
};
