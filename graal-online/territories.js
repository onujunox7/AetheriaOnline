'use strict';
/* Guerra de território (Torre / Forte / Castelo).
 * Tudo é decidido aqui no servidor: o cliente só pede o estado ({t:'terr',op:'get'}) e desenha o que recebe.
 * Presença = posição que o servidor já recebe do jogador (p.x, p.y) + guilda confirmada no banco (p.guildId).
 */
const crypto = require('crypto');

const TICK_MS = 1000;
const CAPTURE_POINTS = 300;          // pontos para tomar um território
const HIT_POINTS = 15;               // pontos por golpe na bandeira (300 / 15 = 20 golpes para capturar)
const HIT_INTERVAL_MS = 350;         // um golpe válido por jogador a cada 350 ms
const HIT_RANGE = 56;                // distância máxima do jogador até o pé da bandeira
const DEFEND_RATE = 5;               // pontos/s que o dono tira do progresso do atacante
const DECAY_RATE = 1;                // pontos/s perdidos quando ninguém está capturando
const SHIELD_MS = 10 * 60 * 1000;    // depois de capturado, o território fica protegido
const ALERT_COOLDOWN_MS = 30 * 1000; // aviso "seu território está sendo atacado"

// Posições conferidas em world_solid.bin: área de 33x33 tiles sem colisão ao redor de cada ponto.
const DEFAULT_TERRITORIES = [
  { id: 'torre_norte', name: 'Torre do Norte', kind: 'tower', x: 6912, y: 16480, r: 96, reward: 150 },
  { id: 'torre_oeste', name: 'Torre do Oeste', kind: 'tower', x: 5136, y: 16928, r: 96, reward: 150 },
  { id: 'forte_leste', name: 'Forte do Leste', kind: 'fort', x: 8360, y: 17168, r: 104, reward: 300 },
  { id: 'castelo_sul', name: 'Castelo do Sul', kind: 'castle', x: 6808, y: 18504, r: 112, reward: 600 }
];

class Territories {
  constructor({ pool, players, send, authorized, credit, defs = DEFAULT_TERRITORIES, now = Date.now, log = () => {} }) {
    this.pool = pool; this.players = players; this.send = send; this.authorized = authorized; this.credit = credit;
    this.now = now; this.log = log;
    this.states = new Map();
    for (const def of defs) {
      this.states.set(def.id, { def, ownerId: null, ownerTag: '', ownerName: '', shieldUntil: 0,
        attackerId: null, attackerTag: '', attackerName: '', progress: 0, contested: false, present: 0, alertAt: 0 });
    }
    this.lastTick = 0; this.lastSent = ''; this.busy = false;
  }

  async init() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS graal_territories (
      id TEXT PRIMARY KEY,
      owner_guild_id UUID REFERENCES graal_guilds(id) ON DELETE SET NULL,
      captured_at TIMESTAMPTZ, shield_until TIMESTAMPTZ
    )`);
    for (const id of this.states.keys()) await this.pool.query('INSERT INTO graal_territories(id) VALUES($1) ON CONFLICT DO NOTHING', [id]);
    await this.syncOwners();
  }

  /* Relê dono/tag/nome no banco (chamado no boot e sempre que uma guilda muda ou some). */
  async syncOwners() {
    const rows = await this.pool.query(`SELECT t.id,t.owner_guild_id,t.shield_until,g.name,g.tag
      FROM graal_territories t LEFT JOIN graal_guilds g ON g.id=t.owner_guild_id`);
    for (const row of rows.rows) {
      const state = this.states.get(row.id);
      if (!state) continue;
      state.ownerId = row.owner_guild_id || null;
      state.ownerTag = row.tag || ''; state.ownerName = row.name || '';
      state.shieldUntil = row.shield_until ? new Date(row.shield_until).getTime() : 0;
      if (!state.ownerId) state.shieldUntil = 0;
    }
  }

  /* Dentro de casa não vale, exceto dentro da torre DESTE território (p.tw = id, mandado pelo cliente junto com in:1):
     nesse caso x,y continuam sendo a porta da torre, que fica dentro da zona e do alcance do golpe. */
  _eligible(p, state) {
    if (!p || !p.ok || p.hid || (p.in && p.tw !== state.def.id) || p.hp === 0 || p.football || p.ctf || p.spar || p.bl || !p.guildId) return false;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !this.authorized(p)) return false;
    return Math.hypot(p.x - state.def.x, p.y - state.def.y) <= state.def.r;
  }

  tick() {
    const now = this.now();
    const dt = this.lastTick ? Math.min(3, Math.max(0, (now - this.lastTick) / 1000)) : TICK_MS / 1000;
    this.lastTick = now;
    for (const state of this.states.values()) this._step(state, dt, now);
    this._publish(now);
  }

  _groups(state) {
    const groups = new Map();
    for (const p of this.players.values()) {
      if (!this._eligible(p, state)) continue;
      let group = groups.get(p.guildId);
      if (!group) { group = { id: p.guildId, tag: p.gt || '', name: p.gn || '', members: [] }; groups.set(p.guildId, group); }
      group.members.push(p);
    }
    return groups;
  }

  _step(state, dt, now) {
    const groups = this._groups(state);
    state.present = [...groups.values()].reduce((sum, group) => sum + group.members.length, 0);
    state.contested = groups.size > 1;
    if (state.contested) return; // duas guildas na zona: nada avança

    const group = groups.size === 1 ? [...groups.values()][0] : null;
    if (!group) { // ninguém na zona: o progresso do atacante vai caindo devagar
      if (state.progress > 0) {
        state.progress = Math.max(0, state.progress - DECAY_RATE * dt);
        if (state.progress === 0) state.attackerId = null;
      }
      return;
    }
    if (group.id === state.ownerId) { // dono defendendo: apaga o progresso do atacante
      if (state.progress > 0) {
        state.progress = Math.max(0, state.progress - DEFEND_RATE * dt);
        if (state.progress === 0) state.attackerId = null;
      }
      return;
    }
    // Atacante dentro da zona só segura o progresso (não cai). Quem sobe a barra é o golpe na bandeira: ver hit().
  }

  /* Golpe na bandeira ({t:'terr',v:1,op:'hit',id}). O servidor confere guilda, distância, escudo, disputa e ritmo. */
  hit(p, m) {
    const state = this.states.get(String(m.id || ''));
    if (!state) return;
    const now = this.now();
    if (now - (p.terrHitAt || 0) < HIT_INTERVAL_MS) return;
    p.terrHitAt = now;
    if (!this._eligible(p, state)) return;
    if (Math.hypot(p.x - state.def.x, p.y - state.def.y) > HIT_RANGE) return;
    const groups = this._groups(state);
    if (groups.size > 1) return;                        // duas guildas na zona: bandeira travada
    const group = groups.get(p.guildId);
    if (!group || group.id === state.ownerId) return;   // o dono não bate na própria bandeira
    if (state.ownerId && now < state.shieldUntil) return; // protegido após a última captura
    if (state.attackerId && state.attackerId !== group.id) { // outra guilda assume o ataque: zera o anterior primeiro
      state.progress = Math.max(0, state.progress - HIT_POINTS);
      if (state.progress > 0) { this._publish(now); return; }
      state.attackerId = null;
    }
    if (!state.attackerId) {
      state.attackerId = group.id; state.attackerTag = group.tag; state.attackerName = group.name; state.progress = 0;
      if (state.ownerId && now - state.alertAt > ALERT_COOLDOWN_MS) {
        state.alertAt = now;
        this._notifyGuild(state.ownerId, { kind: 'attacked', territory: state.def.id, name: state.def.name, guild_tag: group.tag, guild_name: group.name });
      }
    }
    state.progress = Math.min(CAPTURE_POINTS, state.progress + HIT_POINTS);
    if (state.progress >= CAPTURE_POINTS) this._capture(state, group, now);
    this._publish(now);
  }

  _capture(state, group, now) {
    const previous = { id: state.ownerId, tag: state.ownerTag, name: state.ownerName };
    state.ownerId = group.id; state.ownerTag = group.tag; state.ownerName = group.name;
    state.shieldUntil = now + SHIELD_MS;
    state.attackerId = null; state.attackerTag = ''; state.attackerName = ''; state.progress = 0;
    const event = { kind: 'captured', territory: state.def.id, name: state.def.name, guild_tag: group.tag, guild_name: group.name,
      previous_tag: previous.tag, previous_name: previous.name };
    for (const p of this.players.values()) if (p.ok && p.terrSub) this.send(p, { t: 'terr', v: 1, op: 'event', ...event });
    this.pool.query('UPDATE graal_territories SET owner_guild_id=$2,captured_at=now(),shield_until=$3 WHERE id=$1',
      [state.def.id, group.id, new Date(state.shieldUntil)]).catch(error => {
      this.log('territory persist: ' + error.message); // ex.: guilda dissolvida no meio da captura
      this.syncOwners().catch(() => {});
    });
    for (const p of group.members) {
      const account = p.acc;
      if (!account) continue;
      const rid = crypto.createHash('sha256').update('terr:' + state.def.id + ':' + now + ':' + account).digest('hex').slice(0, 32);
      Promise.resolve(this.credit(account, state.def.reward, rid, () => p.acc === account && this.authorized(p)))
        .then(result => this.send(p, { t: 'eco', account, op: 'terr_reward', ok: true, ...result }))
        .catch(error => this.log('territory reward: ' + error.message));
    }
  }

  _notifyGuild(guildId, message) {
    for (const p of this.players.values()) if (p.ok && p.guildId === guildId) this.send(p, { t: 'terr', v: 1, op: 'event', ...message });
  }

  _entry(state, now) {
    return { id: state.def.id, name: state.def.name, kind: state.def.kind, x: state.def.x, y: state.def.y, r: state.def.r, reward: state.def.reward,
      owner: state.ownerId ? { tag: state.ownerTag, name: state.ownerName } : null,
      attacker: state.attackerId && state.progress > 0 ? { tag: state.attackerTag, name: state.attackerName } : null,
      progress: Math.floor(state.progress / CAPTURE_POINTS * 100), contested: state.contested,
      shield_s: state.ownerId ? Math.max(0, Math.ceil((state.shieldUntil - now) / 1000)) : 0, present: state.present };
  }

  snapshot() {
    const now = this.now();
    return { t: 'terr', v: 1, op: 'state', territories: [...this.states.values()].map(state => this._entry(state, now)), server_time: now };
  }

  /* Só reenvia quando algo visível mudou (o contador de proteção muda a cada segundo, então é arredondado em 5 s). */
  _publish(now) {
    const body = [...this.states.values()].map(state => { const entry = this._entry(state, now); entry.shield_s = Math.ceil(entry.shield_s / 5) * 5; return entry; });
    const key = JSON.stringify(body);
    if (key === this.lastSent) return;
    this.lastSent = key;
    const message = { t: 'terr', v: 1, op: 'state', territories: [...this.states.values()].map(state => this._entry(state, now)), server_time: now };
    for (const p of this.players.values()) if (p.ok && p.terrSub) this.send(p, message);
  }

  handle(p, m) {
    if (!m || m.v !== 1 || !this.authorized(p)) return;
    if (m.op === 'hit') { this.hit(p, m); return; }
    if (m.op !== 'get') return;
    const now = this.now();
    if (now - (p.terrWindow || 0) > 1000) { p.terrWindow = now; p.terrCount = 0; }
    if (++p.terrCount > 4) return;
    p.terrSub = true;
    this.send(p, this.snapshot());
  }

  /* guilda dissolvida/alterada: dono, tag e nome são relidos; quem ainda está atacando é conferido no próximo tick */
  async guildChanged() {
    await this.syncOwners();
    for (const state of this.states.values()) {
      if (state.attackerId) {
        const live = [...this.players.values()].find(p => p.guildId === state.attackerId);
        if (!live) { state.attackerId = null; state.progress = 0; }
        else { state.attackerTag = live.gt || ''; state.attackerName = live.gn || ''; }
      }
    }
  }
}

module.exports = { Territories, DEFAULT_TERRITORIES, CAPTURE_POINTS, SHIELD_MS, HIT_POINTS, HIT_INTERVAL_MS, HIT_RANGE };
