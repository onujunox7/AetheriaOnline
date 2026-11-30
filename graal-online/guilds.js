'use strict';
const crypto = require('crypto');
const error = code => Object.assign(new Error(code), { code });
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{2,23}$/;
const REQUEST_RE = /^[a-zA-Z0-9_-]{16,96}$/;
const MAX_MEMBERS = 50;

function fingerprint(value) {
 return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function cleanName(value) {
 if (typeof value !== 'string') throw error('invalid_name');
 const name = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
 if (!NAME_RE.test(name)) throw error('invalid_name');
 return name;
}

class Guilds {
 constructor(pool, economy, { createFee = 1000 } = {}) {
  if (!Number.isSafeInteger(createFee) || createFee < 0 || createFee > 1000000000) throw error('invalid_fee');
  this.pool = pool; this.economy = economy; this.createFee = createFee;
 }
 async init() {
  await this.pool.query(`CREATE TABLE IF NOT EXISTS graal_guilds (
   id UUID PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL,
   owner_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   CONSTRAINT graal_guilds_name_key_uq UNIQUE(name_key)
  )`);
  await this.pool.query(`CREATE TABLE IF NOT EXISTS graal_guild_members (
   guild_id UUID NOT NULL REFERENCES graal_guilds(id) ON DELETE CASCADE,
   account_id TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('leader','officer','member')),
   joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   CONSTRAINT graal_guild_members_pk PRIMARY KEY(guild_id,account_id),
   CONSTRAINT graal_guild_members_account_uq UNIQUE(account_id)
  )`);
 }
 async snapshot(account, isOnline = () => false) {
  if (typeof account !== 'string' || !account) throw error('invalid_request');
  const result = await this.pool.query(`SELECT g.id,g.name,g.owner_id,g.created_at,m.role
   FROM graal_guild_members m JOIN graal_guilds g ON g.id=m.guild_id WHERE m.account_id=$1`, [account]);
  if (!result.rowCount) return { guild: null, members: [], online_ids: [] };
  const guild = result.rows[0];
  const rows = await this.pool.query(`SELECT m.account_id,a.name,m.role
   FROM graal_guild_members m LEFT JOIN graal_accounts a ON a.discord_id=m.account_id
   WHERE m.guild_id=$1 ORDER BY CASE m.role WHEN 'leader' THEN 0 WHEN 'officer' THEN 1 ELSE 2 END,m.joined_at,m.account_id`, [guild.id]);
  const members = rows.rows.map(row => ({ id: row.account_id, name: String(row.name || 'Jogador').slice(0, 32), role: row.role }));
  return { guild: { id: guild.id, name: guild.name, role: guild.role, member_count: members.length, max_members: MAX_MEMBERS }, members,
   online_ids: members.filter(member => isOnline(member.id)).map(member => member.id) };
 }
 async get(account, authorized, isOnline) {
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const state = await this.snapshot(account, isOnline);
  if (!authorized()) throw error('session_changed');
  return state;
 }
 async create(account, request, authorized, eligible, isOnline) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid)) throw error('invalid_request');
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  if (eligible !== true) throw error('forbidden');
  const name = cleanName(request.name), key = name.toLowerCase();
  const fp = fingerprint({ op: 'create', name: key });
  try {
   const result = await this.economy.transact(account, request.rid, fp, async (state, db) => {
    if (!authorized()) throw error('session_changed');
    const membership = await db.query('SELECT guild_id FROM graal_guild_members WHERE account_id=$1', [account]);
    if (membership.rowCount) throw error('already_in_guild');
    if (state.gl < this.createFee) throw error('insufficient_glims');
    const id = crypto.randomUUID();
    await db.query('INSERT INTO graal_guilds(id,name,name_key,owner_id) VALUES($1,$2,$3,$4)', [id, name, key, account]);
    await db.query("INSERT INTO graal_guild_members(guild_id,account_id,role) VALUES($1,$2,'leader')", [id, account]);
    state.gl -= this.createFee;
    return { created: { id, name, fee: this.createFee } };
   }, authorized);
   if (!authorized()) throw error('session_changed');
   const guild = result.created || null;
   const snapshot = await this.snapshot(account, isOnline);
   return { ...snapshot, created: guild, state: result.state, duplicate: !!result.duplicate };
  } catch (e) {
   if (e.code === '23505' && e.constraint === 'graal_guilds_name_key_uq') throw error('name_taken');
   if (e.code === '23505' && e.constraint === 'graal_guild_members_account_uq') throw error('already_in_guild');
   throw e;
  }
 }
}

module.exports = { Guilds, cleanName, MAX_MEMBERS };
