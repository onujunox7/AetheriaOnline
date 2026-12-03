'use strict';

const { HATS } = require('./economy');

// Trocas seguras entre jogadores autenticados; toda transferência passa pelo banco via economy.trade.
module.exports = function createTrades({ players, send, authorized, economy, now = Date.now }) {
  const TTL = 60000;
  const invitations = new Map(); // targetId -> { from, until }
  const sessions = new Map();    // sessionId -> { id, a, b, busy }
  const byPlayer = new Map();    // playerId -> sessionId
  const rate = new Map();
  let nextId = 1;

  const live = p => !!p && players.get(p.id) === p && p.ws.readyState === 1 && authorized(p) && !p.spar && !p.football && !p.ctf;
  const emit = (id, data) => { const p = players.get(id); if (p) send(p.ws, { t: 'trade', ...data }); };
  const error = (p, message) => emit(p.id, { op: 'error', message });
  const nmOf = id => String(players.get(id)?.nm || '?').slice(0, 24);
  const fishCount = (eco, k) => {
    const raw = eco?.fish?.[k];
    if (raw && typeof raw === 'object') return Math.max(0, Math.floor(Number(raw.count || 0)));
    return Math.max(0, Math.floor(Number(raw || 0)));
  };

  function makeSide(p) {
    return { id: p.id, nm: nmOf(p.id), glims: 0, hats: [], fish: {}, locked: false, confirmed: false };
  }

  function state(id) {
    const sid = byPlayer.get(id);
    const tr = sid ? sessions.get(sid) || null : null;
    const inv = invitations.get(id);
    emit(id, {
      op: 'state',
      trade: tr ? { id: tr.id, a: tr.a, b: tr.b } : null,
      invitation: inv ? { from: inv.from, nm: nmOf(inv.from), remaining: Math.max(0, inv.until - now()) } : null,
    });
  }

  function expire() {
    const t = now();
    for (const [id, inv] of invitations) {
      if (inv.until <= t || !live(players.get(inv.from))) {
        invitations.delete(id);
        state(id);
      }
    }
  }

  function cancelSession(playerId, reason = 'Troca cancelada.') {
    const sid = byPlayer.get(playerId);
    if (!sid) return;
    const tr = sessions.get(sid);
    sessions.delete(sid);
    if (!tr) return;
    byPlayer.delete(tr.a.id);
    byPlayer.delete(tr.b.id);
    emit(tr.a.id, { op: 'cancelled', message: reason });
    emit(tr.b.id, { op: 'cancelled', message: reason });
  }

  function disconnect(id) {
    rate.delete(id);
    invitations.delete(id);
    for (const [targetId, inv] of invitations) {
      if (inv.from === id) { invitations.delete(targetId); state(targetId); }
    }
    cancelSession(id, 'O outro jogador desconectou.');
  }

  async function handle(p, m) {
    if (!live(p)) return;
    const t = now();
    let bucket = rate.get(p.id);
    if (!bucket || t - bucket.at >= 1000) { bucket = { at: t, count: 0 }; rate.set(p.id, bucket); }
    if (++bucket.count > 12) return;
    expire();

    const op = String(m?.op || '');
    if (op === 'get') return state(p.id);

    if (op === 'invite') {
      const target = Number.isSafeInteger(m.id) ? players.get(m.id) : null;
      if (!live(target) || target.id === p.id || target.acc === p.acc || target.hid || p.hid) return error(p, 'Jogador indisponível para troca.');
      if (byPlayer.has(p.id) || byPlayer.has(target.id)) return error(p, 'Um dos jogadores já está em troca.');
      if (invitations.has(target.id)) return error(p, 'Esse jogador já tem um pedido de troca pendente.');
      invitations.set(target.id, { from: p.id, until: t + TTL });
      emit(p.id, { op: 'notice', message: `Pedido de troca enviado para ${nmOf(target.id)}.` });
      return state(target.id);
    }

    if (op === 'decline') {
      const inv = invitations.get(p.id);
      if (!inv || m.from !== inv.from) return error(p, 'Convite indisponível.');
      invitations.delete(p.id);
      emit(inv.from, { op: 'notice', message: `${nmOf(p.id)} recusou a troca.` });
      return state(p.id);
    }

    if (op === 'accept') {
      const inv = invitations.get(p.id);
      if (!inv || m.from !== inv.from) return error(p, 'O pedido de troca expirou.');
      const other = players.get(inv.from);
      invitations.delete(p.id);
      if (!live(other) || other.acc === p.acc || byPlayer.has(other.id) || byPlayer.has(p.id)) {
        state(p.id);
        return error(p, 'O jogador não está mais disponível.');
      }
      const sid = `tr_${nextId++}`;
      const tr = { id: sid, a: makeSide(other), b: makeSide(p), busy: false };
      sessions.set(sid, tr);
      byPlayer.set(other.id, sid);
      byPlayer.set(p.id, sid);
      state(other.id);
      return state(p.id);
    }

    const sid = byPlayer.get(p.id);
    const tr = sid ? sessions.get(sid) : null;
    if (!tr) return state(p.id);
    const side = tr.a.id === p.id ? tr.a : tr.b;

    if (op === 'cancel') { if(tr.busy)return; return cancelSession(p.id, `${nmOf(p.id)} cancelou a troca.`); }

    if (op === 'offer') {
      if (side.locked || tr.busy) return error(p, 'Destrave sua oferta antes de editar.');
      const eco = economy.peek(p.acc) || await economy.ensure(p.acc);
      if(!live(p)||sessions.get(sid)!==tr||byPlayer.get(p.id)!==sid||side.locked||tr.busy)return;
      const maxGl = Math.max(0, Math.floor(Number(eco?.gl || 0)));
      const glims = Number.isSafeInteger(m.glims) ? Math.max(0, Math.min(maxGl, m.glims)) : 0;
      const ownedHats = new Set(Array.isArray(eco?.hats) ? eco.hats : []);
      const hats = Array.isArray(m.hats)
        ? [...new Set(m.hats.map(String))].filter(h => HATS.has(h) && ownedHats.has(h)).slice(0, 20)
        : [];
      const fish = {};
      if (m.fish && typeof m.fish === 'object') {
        for (const [k, v] of Object.entries(m.fish).slice(0, 50)) {
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(k) || ['__proto__','constructor','prototype'].includes(k)) continue;
          const req = Math.floor(Number(v || 0));
          const maxF = fishCount(eco, k);
          if (req > 0 && maxF > 0) fish[k] = Math.min(maxF, req);
        }
      }
      side.glims = glims;
      side.hats = hats;
      side.fish = fish;
      // Anti-scam: qualquer alteração destrava os dois lados
      tr.a.locked = false; tr.a.confirmed = false;
      tr.b.locked = false; tr.b.confirmed = false;
      state(tr.a.id);
      return state(tr.b.id);
    }

    if (op === 'lock') {
      if (side.confirmed || tr.busy) return;
      side.locked = !!m.locked;
      if (!side.locked) { tr.a.confirmed = false; tr.b.confirmed = false; }
      state(tr.a.id);
      return state(tr.b.id);
    }

    if (op === 'confirm') {
      if (tr.busy) return;
      if (!tr.a.locked || !tr.b.locked) return error(p, 'Os dois precisam travar a oferta antes de confirmar.');
      side.confirmed = true;
      if (!tr.a.confirmed || !tr.b.confirmed) {
        state(tr.a.id);
        return state(tr.b.id);
      }
      const pA = players.get(tr.a.id);
      const pB = players.get(tr.b.id);
      if (!live(pA) || !live(pB)) return cancelSession(p.id, 'Jogador indisponível.');
      tr.busy = true;
      try {
        const { stateA, stateB } = await economy.trade(
          pA.acc, pB.acc,
          { gl: tr.a.glims, hats: tr.a.hats, fish: tr.a.fish },
          { gl: tr.b.glims, hats: tr.b.hats, fish: tr.b.fish },
          () => live(pA) && sessions.get(sid)===tr,
          () => live(pB) && sessions.get(sid)===tr
        );
        sessions.delete(sid);
        if(byPlayer.get(tr.a.id)===sid)byPlayer.delete(tr.a.id);
        if(byPlayer.get(tr.b.id)===sid)byPlayer.delete(tr.b.id);
        send(pA.ws, { t: 'eco', op: 'sync', account: pA.acc, state: stateA });
        send(pB.ws, { t: 'eco', op: 'sync', account: pB.acc, state: stateB });
        emit(pA.id, { op: 'done', message: 'Troca concluída!' });
        emit(pB.id, { op: 'done', message: 'Troca concluída!' });
      } catch (_err) {
        if(sessions.get(sid)===tr)cancelSession(p.id, 'Não foi possível concluir a troca (saldo ou itens inválidos).');
      }
    }
  }

  return { handle, disconnect, tick: expire };
};
