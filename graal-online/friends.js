'use strict';
const crypto = require('node:crypto');

// Lista de amigos + mensagens privadas (PM). Tudo é decidido pelo servidor:
// o cliente nunca recebe o id real da conta (acc), só um código público derivado dele.
module.exports = function createFriends({ players, send, authorized, online, save, describe, privateMessages, now = Date.now }) {
  const MAX_FRIENDS = 100, REQ_TTL = 120000, PM_MAX = 200;
  const lists = new Map();      // acc -> Map(acc do amigo -> nome visto por último)
  const profiles = new Map();
  const requests = new Map();   // acc de quem recebe -> Map(acc de quem pediu -> { nm, until })
  const rate = new Map(), pmRate = new Map(), pmQueries = new Map();
  const pub = acc => crypto.createHash('sha256').update('amigo:' + acc).digest('hex').slice(0, 16);
  const live = p => !!p && players.get(p.id) === p && p.ws.readyState === 1 && authorized(p) && !!p.acc;
  const clean = s => String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  const name = p => clean(p && p.nm).slice(0, 24) || '?';
  const emit = (p, data) => { if (p && p.ws.readyState === 1) send(p.ws, { t: 'fr', ...data }); };
  const emitPm = (p, data) => { if (p && p.ws.readyState === 1) send(p.ws, { t: 'pm', ...data }); };
  const error = (p, message) => emit(p, { op: 'error', message });
  const mine = acc => { let l = lists.get(acc); if (!l) { l = new Map(); lists.set(acc, l); } return l; };
  const onlineP = acc => { const p = online(acc); return live(p) ? p : null; };
  const byPub = (map, code) => { for (const acc of map.keys()) if (pub(acc) === code) return acc; return null; };

  function persist() {
    const friends = {};
    for (const [acc, l] of lists) if (l.size) friends[acc] = [...l].map(([a, nm]) => ({ a, nm }));
    const publicProfiles = {};
    for (const [acc, profile] of profiles) if (lists.get(acc)?.size) publicProfiles[acc] = profile;
    save({ friends, profiles: publicProfiles, savedAt: now() });
  }
  function restore(data) {
    lists.clear();
    profiles.clear();
    const f = data && typeof data.friends === 'object' && data.friends ? data.friends : {};
    for (const acc of Object.keys(f)) {
      if (!Array.isArray(f[acc])) continue;
      const l = new Map();
      for (const e of f[acc].slice(0, MAX_FRIENDS)) if (e && typeof e.a === 'string') l.set(e.a, clean(e.nm).slice(0, 24) || '?');
      if (l.size) lists.set(acc, l);
    }
    for (const [acc, profile] of Object.entries(data?.profiles || {})) {
      if (lists.has(acc) && profile && typeof profile === 'object' && !Array.isArray(profile)) profiles.set(acc, profile);
    }
  }
  function expire() {
    const t = now();
    for (const [to, m] of requests) {
      for (const [from, r] of m) if (r.until <= t) m.delete(from);
      if (!m.size) requests.delete(to);
    }
  }
  function view(p) {
    expire();
    const l = mine(p.acc);
    const friends = [...l].map(([acc, nm]) => {
      const o = onlineP(acc);
      const detail = describe ? describe(acc, o?.ok ? o : profiles.get(acc) || o, false) : {};
      const label = clean(detail.nm).slice(0, 24) || (o && name(o) !== '?' ? name(o) : nm);
      if (label !== '?' && label !== nm) l.set(acc, label);
      return { f: pub(acc), nm: label, on: !!o, id: o ? o.id : null, appearance: detail.appearance, revision: detail.revision };
    }).sort((a, b) => (b.on - a.on) || a.nm.localeCompare(b.nm));
    const reqs = [...(requests.get(p.acc) || [])].map(([from, r]) => ({ f: pub(from), nm: r.nm }));
    return { op: 'state', friends, requests: reqs, limit: MAX_FRIENDS, details: describe ? 1 : 0 };
  }
  const state = p => emit(p, view(p));
  // Avisa os amigos que estão online que alguém entrou ou saiu.
  function presence(p) {
    for (const [acc, l] of lists) if (l.has(p.acc)) { const o = onlineP(acc); if (o) state(o); }
  }
  function limited(map, key, per, max) {
    const t = now(); let b = map.get(key);
    if (!b || t - b.at >= per) { b = { at: t, count: 0 }; map.set(key, b); }
    return ++b.count > max;
  }

  function handle(p, m) {
    if (!live(p) || !m || typeof m !== 'object') return;
    if (limited(rate, p.id, 1000, 8)) return;
    expire();
    const l = mine(p.acc);
    if (m.op === 'get') { if (!p.frOn) { p.frOn = 1; connect(p); } return state(p); }
    if (m.op === 'profile' && describe) {
      const acc = byPub(l, String(m.f || ''));
      if (!acc) return error(p, 'Amigo não encontrado.');
      const other = onlineP(acc);
      const detail = describe(acc, other?.ok ? other : profiles.get(acc) || other, true);
      const response = { op: 'profile', f: pub(acc), nm: detail.nm || l.get(acc), on: !!other, id: other ? other.id : null,
        appearance: detail.appearance, revision: detail.revision, profile: detail.profile, skins: detail.skins };
      if (Buffer.byteLength(JSON.stringify(response)) > 600000) return error(p, 'Perfil indisponível no momento.');
      return emit(p, response);
    }
    if (m.op === 'add') {
      const target = Number.isSafeInteger(m.id) ? players.get(m.id) : null;
      if (!live(target) || target.id === p.id || target.acc === p.acc || target.hid || p.hid) return error(p, 'Jogador indisponível.');
      if (l.has(target.acc)) return error(p, 'Esse jogador já é seu amigo.');
      if (l.size >= MAX_FRIENDS) return error(p, 'Sua lista de amigos está cheia.');
      // Se o outro já tinha pedido a amizade, adicionar é o mesmo que aceitar.
      const theirs = requests.get(p.acc);
      if (theirs && theirs.has(target.acc)) return accept(p, target.acc);
      let box = requests.get(target.acc); if (!box) { box = new Map(); requests.set(target.acc, box); }
      if (box.has(p.acc)) return error(p, 'Você já enviou um pedido para esse jogador.');
      if (box.size >= 10) return error(p, 'Esse jogador já tem muitos pedidos pendentes.');
      box.set(p.acc, { nm: name(p), until: now() + REQ_TTL });
      state(target);
      return emit(p, { op: 'notice', message: 'Pedido enviado para ' + name(target) + '.' });
    }
    if (m.op === 'accept' || m.op === 'decline') {
      const box = requests.get(p.acc) || new Map();
      const from = byPub(box, String(m.f || ''));
      if (!from) return error(p, 'O pedido expirou ou foi cancelado.');
      if (m.op === 'decline') { box.delete(from); state(p); return; }
      return accept(p, from);
    }
    if (m.op === 'remove') {
      const acc = byPub(l, String(m.f || ''));
      if (!acc) return error(p, 'Amigo não encontrado.');
      l.delete(acc); mine(acc).delete(p.acc);
      persist(); state(p); const o = onlineP(acc); if (o) state(o);
      return;
    }
    error(p, 'Ação inválida.');
  }
  function accept(p, from) {
    const box = requests.get(p.acc); if (box) box.delete(from);
    const other = onlineP(from);
    const mineL = mine(p.acc), theirL = mine(from);
    if (mineL.size >= MAX_FRIENDS || theirL.size >= MAX_FRIENDS) { state(p); return error(p, 'A lista de amigos está cheia.'); }
    mineL.set(from, other ? name(other) : (mineL.get(from) || '?'));
    theirL.set(p.acc, name(p));
    persist(); state(p); if (other) { state(other); emit(other, { op: 'notice', message: name(p) + ' aceitou seu pedido de amizade.' }); }
  }

  function pmPerson(acc, fallback = {}, full = false) {
    const other = onlineP(acc);
    let snapshot = other;
    if (!other?.ok) {
      snapshot = profiles.get(acc) || other;
      const sentAt = Number(fallback.at || fallback.last_at || 0);
      if (fallback.appearance && (!snapshot || Number(snapshot.at || 0) < sentAt)) snapshot = { ok: 1, ...fallback.appearance };
    }
    const detail = describe ? describe(acc, snapshot, full) : {};
    const result = { f: pub(acc), nm: detail.nm || (other ? name(other) : fallback.nm || '?'), id: other ? other.id : -1, on: !!other };
    if (full) {
      result.appearance = detail.appearance || fallback.appearance || {};
      result.skins = {};
      for (const kind of ['head', 'hat']) if (detail.skins?.[kind]) result.skins[kind] = detail.skins[kind];
    }
    return result;
  }

  async function pmState(acc, before) {
    const stored = await privateMessages.state(acc, before);
    return { persistent: 1, revision: stored.revision, total: stored.total, next: stored.next, before: before || '',
      convos: stored.threads.map(thread => ({ ...pmPerson(thread.peer, thread), last_id: thread.last_id, unread: thread.unread, at: Number(thread.last_at) })),
      notice: stored.notice ? pmPerson(stored.notice.peer, stored.notice, true) : null };
  }

  async function pmPeer(p, code) {
    const friend = byPub(mine(p.acc), code);
    if (friend) return friend;
    const resolved = p.pmPeersAccount === p.acc ? p.pmPeers?.get(code) : null;
    if (resolved) return resolved;
    return (await privateMessages.peers(p.acc)).find(acc => pub(acc) === code) || null;
  }

  function pmLine(row, account) {
    return { mid: String(row.id), rid: row.sender_acc === account ? row.request_id : '', me: row.sender_acc === account,
      x: row.body, at: Number(row.created_at) };
  }

  async function pm(p, m) {
    if (!live(p) || !m || typeof m !== 'object') return;
    const account = p.acc;
    const stillAuthorized = () => live(p) && p.acc === account;
    const fail = (message, retry = false, retryAfter = 0) => emitPm(p, { op: 'error', rid: m.rid, message, retry, retry_after: retryAfter });
    if (!privateMessages) return fail('Mensagens indisponíveis no momento.', true);
    if (m.op === 'send') {
      if (p.muted) return fail('Você está silenciado.');
      if (limited(pmRate, p.id, 10000, 6)) return fail('Devagar! Muitas mensagens seguidas.', true, 10000);
    } else if (limited(pmQueries, p.id, 1000, 20)) {
      return fail('Aguarde um instante.', true, 1000);
    }
    try {
      if (m.op === 'get') {
        const mailbox = await pmState(account, m.before);
        if (stillAuthorized()) emitPm(p, { op: 'state', ...mailbox });
        return;
      }
      if (m.op === 'resolve') {
        const other = Number.isSafeInteger(m.id) ? players.get(m.id) : null;
        if (!live(other) || other.acc === account || other.hid) return fail('Jogador indisponível.');
        if (!p.pmPeers || p.pmPeersAccount !== account) {
          p.pmPeers = new Map();
          p.pmPeersAccount = account;
        }
        if (p.pmPeers.size >= 100 && !p.pmPeers.has(pub(other.acc))) return fail('Abra uma conversa existente.');
        p.pmPeers.set(pub(other.acc), other.acc);
        return emitPm(p, { op: 'resolved', ...pmPerson(other.acc), lookup_id: m.id });
      }
      let peer = null;
      if (m.op === 'send' && Number.isSafeInteger(m.id)) {
        const other = players.get(m.id);
        if (live(other)) peer = other.acc;
      } else if (typeof m.f === 'string') {
        peer = await pmPeer(p, m.f);
      }
      if (!stillAuthorized()) return;
      if (!peer || peer === account) return fail('Destinatário indisponível. Abra novamente o perfil dele.');
      if (m.op === 'history') {
        const history = await privateMessages.history(account, peer, m.before);
        if (stillAuthorized()) emitPm(p, { op: 'history', ...pmPerson(peer), rid: m.rid, before: m.before || '', next: history.next,
          lines: history.rows.map(row => pmLine(row, account)) });
        return;
      }
      if (m.op === 'read') {
        await privateMessages.markRead(account, peer, m.through, stillAuthorized);
        const mailbox = await pmState(account);
        if (stillAuthorized()) emitPm(p, { op: 'read', f: pub(peer), through: String(m.through), mailbox });
        return;
      }
      if (m.op !== 'send') return;
      const x = [...clean(m.x)].slice(0, PM_MAX).join('');
      if (!x) return fail('Escreva uma mensagem.');
      const sender = pmPerson(account, { nm: name(p) }, true);
      const recipient = pmPerson(peer, { nm: mine(account).get(peer) }, true);
      const rid = typeof m.rid === 'string' ? m.rid : crypto.randomBytes(16).toString('hex');
      const row = await privateMessages.append({ from: account, to: peer, requestId: rid, body: x,
        senderName: sender.nm, recipientName: recipient.nm, senderAppearance: sender.appearance, recipientAppearance: recipient.appearance }, stillAuthorized);
      const [senderState, recipientState] = await Promise.all([pmState(account), pmState(peer)]);
      const other = onlineP(peer);
      if (other) emitPm(other, { op: 'msg', ...sender, ...pmLine(row, peer), mailbox: recipientState, friend: mine(peer).has(account) });
      if (stillAuthorized()) emitPm(p, { op: 'sent', ...recipient, ...pmLine(row, account), mailbox: senderState });
    } catch (failure) {
      if (!stillAuthorized()) return;
      if (['invalid_message', 'invalid_message_id', 'request_conflict'].includes(failure.message)) return fail('Não foi possível validar esta mensagem.');
      fail('Não foi possível confirmar o PM. Ele será reenviado.', true, 3000);
    }
  }

  function connect(p) {
    if (!live(p)) return;
    const l = mine(p.acc); const n = name(p);
    // mantém o nome atualizado na lista dos amigos
    let changed = false;
    for (const [acc, fl] of lists) if (n !== '?' && fl.get(p.acc) !== undefined && fl.get(p.acc) !== n) { fl.set(p.acc, n); changed = true; }
    if (changed) persist();
    void l; presence(p);
  }
  function disconnect(p) {
    if (!p?.acc) return;
    if (p.ok && lists.get(p.acc)?.size) {
      profiles.set(p.acc, { ok: 1, nm: name(p), h: p.h, b: p.b, e: p.e, c: p.c, pi: p.pi, at: now() });
      persist();
    }
    rate.delete(p.id);
    pmRate.delete(p.id);
    pmQueries.delete(p.id);
    setImmediate(() => presence(p));
  }

  return { handle, pm, restore, connect, disconnect, tick: expire };
};
