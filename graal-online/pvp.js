'use strict';
module.exports = function createPvp({ players, authorized, send, broadcast, now = Date.now }) {
  const accounts = new Map();
  const allowed = player => !!player?.acc && authorized(player);
  function entry(player, initial = false) {
    let state = accounts.get(player.acc);
    if (!state) {
      state = { enabled: !!initial, combatUntil: 0, disableAt: 0, updatedAt: now() };
      accounts.set(player.acc, state);
    }
    return state;
  }
  function publish(player, state) {
    if (player.pi) {
      const changed = player.pi.spo !== Number(state.enabled);
      player.pi.spo = Number(state.enabled);
      if (changed && !player.hid) broadcast(player, { t: 'pi', id: player.id, ...player.pi });
    }
    send(player, { t: 'pvp', enabled: state.enabled, pending: state.disableAt > 0,
      remaining_ms: Math.max(0, state.disableAt - now()) });
  }
  function request(player, enabled, explicit = true) {
    if (!allowed(player)) return false;
    const state = entry(player, player.pi?.spo);
    if (enabled) {
      if (!state.enabled || explicit) {
        state.enabled = true;
        state.disableAt = 0;
      }
    } else if (state.enabled) {
      if (state.combatUntil > now()) {
        if (!state.disableAt) state.disableAt = now() + 10000;
      } else if (!state.disableAt) {
        state.enabled = false;
      }
    }
    state.updatedAt = now();
    publish(player, state);
    return state.enabled;
  }
  function profile(player, enabled) {
    if (!allowed(player)) return !!enabled;
    const existing = accounts.get(player.acc);
    if (!player.pvpProfileSeen && existing) {
      player.pvpProfileSeen = true;
      publish(player, existing);
      return existing.enabled;
    }
    player.pvpProfileSeen = true;
    entry(player, enabled);
    return request(player, enabled, false);
  }
  function hit(first, second) {
    for (const player of [first, second]) {
      if (!allowed(player)) continue;
      const state = entry(player, player.pi?.spo);
      state.combatUntil = now() + 10000;
      if (state.disableAt) state.disableAt = state.combatUntil;
      state.updatedAt = now();
      publish(player, state);
    }
  }
  function tick() {
    const connected = new Set();
    for (const player of players.values()) {
      if (!allowed(player)) continue;
      connected.add(player.acc);
      const state = accounts.get(player.acc);
      if (!state?.disableAt || state.disableAt > now()) continue;
      state.enabled = false;
      state.disableAt = 0;
      state.updatedAt = now();
      publish(player, state);
    }
    for (const [account, state] of accounts) {
      if (connected.has(account)) continue;
      if (state.disableAt && state.disableAt <= now()) {
        state.enabled = false;
        state.disableAt = 0;
      }
      if (now() - state.updatedAt > 3600000) accounts.delete(account);
    }
  }
  return { request, profile, hit, tick };
};
