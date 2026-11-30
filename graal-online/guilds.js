'use strict';
const crypto = require('crypto');
const error = code => Object.assign(new Error(code), { code });
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{2,23}$/;
const REQUEST_RE = /^[a-zA-Z0-9_-]{16,96}$/;
const MAX_MEMBERS = 50;
const INVITE_TTL_MS = 24 * 60 * 60 * 1000; // 24h

function fingerprint(value) {
 return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function cleanName(value) {
 if (typeof value !== 'string') throw error('invalid_name');
 const name = value.normalize('NFKC').trim().replace(/\s+/g, ' ');
 if (!NAME_RE.test(name)) throw error('invalid_name');
 return name;
}
const TAG_RE = /^[A-Z0-9]{2,4}$/;
function cleanTag(value) {
 if (typeof value !== 'string') throw error('invalid_tag');
 const tag = value.normalize('NFKC').trim().toUpperCase();
 if (!TAG_RE.test(tag)) throw error('invalid_tag');
 return tag;
}
// Tag automática a partir do nome (iniciais; se faltar, as primeiras letras): "Guarda do Norte" -> "GDN".
function deriveTag(name) {
 const words = name.toUpperCase().replace(/[^A-Z0-9 _-]/g, '').split(/[ _-]+/).filter(Boolean);
 let tag = words.length > 1 ? words.map(word => word[0]).join('') : (words[0] || 'GLD');
 if (tag.length < 2) tag = (words.join('') + 'XX');
 return tag.slice(0, 4);
}

class Guilds {
 constructor(pool, economy, { createFee = 1000 } = {}) {
  if (!Number.isSafeInteger(createFee) || createFee < 0 || createFee > 1000000000) throw error('invalid_fee');
  this.pool = pool; this.economy = economy; this.createFee = createFee;
  this.onChange = null; // (accounts: string[]) => void — servidor atualiza tag/estado de quem foi afetado
 }
 _changed(accounts) {
  try { if (typeof this.onChange === 'function') this.onChange([...new Set(accounts.filter(Boolean))]); } catch (_) { /* hook nunca derruba a operação */ }
 }
 async _memberIds(guildId) {
  const rows = await this.pool.query('SELECT account_id FROM graal_guild_members WHERE guild_id=$1', [guildId]);
  return rows.rows.map(row => row.account_id);
 }
 async playerGuild(account) {
  if (typeof account !== 'string' || !account) return null;
  const result = await this.pool.query(`SELECT g.id,g.name,g.tag FROM graal_guild_members m JOIN graal_guilds g ON g.id=m.guild_id WHERE m.account_id=$1`, [account]);
  return result.rowCount ? { id: result.rows[0].id, name: result.rows[0].name, tag: result.rows[0].tag || '' } : null;
 }
 async _tagFree(db, tag, exceptGuildId = null) {
  const found = await db.query('SELECT id FROM graal_guilds WHERE upper(tag)=$1 AND ($2::uuid IS NULL OR id<>$2::uuid)', [tag, exceptGuildId]);
  return !found.rowCount;
 }
 async _pickTag(db, name, wanted) {
  if (wanted) {
   if (!(await this._tagFree(db, wanted))) throw error('tag_taken');
   return wanted;
  }
  const base = deriveTag(name);
  for (let i = 0; i < 100; i++) {
   const tag = i === 0 ? base : (base.slice(0, 4 - String(i).length) + i);
   if (await this._tagFree(db, tag)) return tag;
  }
  throw error('tag_taken');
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
  await this.pool.query(`CREATE TABLE IF NOT EXISTS graal_guild_invites (
   id UUID PRIMARY KEY, guild_id UUID NOT NULL REFERENCES graal_guilds(id) ON DELETE CASCADE,
   inviter_id TEXT NOT NULL, target_id TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
   expires_at TIMESTAMPTZ NOT NULL,
   CONSTRAINT graal_guild_invites_target_uq UNIQUE(target_id)
  )`);
  await this.pool.query(`CREATE INDEX IF NOT EXISTS graal_guild_invites_expires_idx ON graal_guild_invites(expires_at)`);
  // Tag (2–4 caracteres) mostrada no nick. Guildas antigas ganham uma tag automática.
  await this.pool.query('ALTER TABLE graal_guilds ADD COLUMN IF NOT EXISTS tag TEXT');
  const missing = await this.pool.query('SELECT id,name FROM graal_guilds WHERE tag IS NULL ORDER BY created_at');
  for (const row of missing.rows) {
   const tag = await this._pickTag(this.pool, row.name, null);
   await this.pool.query('UPDATE graal_guilds SET tag=$1 WHERE id=$2 AND tag IS NULL', [tag, row.id]);
  }
  await this.pool.query('CREATE UNIQUE INDEX IF NOT EXISTS graal_guilds_tag_uq ON graal_guilds(upper(tag)) WHERE tag IS NOT NULL');
 }
 async snapshot(account, isOnline = () => false) {
  if (typeof account !== 'string' || !account) throw error('invalid_request');
  const result = await this.pool.query(`SELECT g.id,g.name,g.tag,g.owner_id,g.created_at,m.role
   FROM graal_guild_members m JOIN graal_guilds g ON g.id=m.guild_id WHERE m.account_id=$1`, [account]);
  if (!result.rowCount) {
   // Sem guilda: devolve o convite pendente (se houver) para o cliente poder aceitar/recusar.
   const pending = await this.pool.query(`SELECT i.id,i.expires_at,g.name,g.tag,COALESCE(a.name,'Jogador') AS inviter_name
    FROM graal_guild_invites i JOIN graal_guilds g ON g.id=i.guild_id LEFT JOIN graal_accounts a ON a.discord_id=i.inviter_id
    WHERE i.target_id=$1 AND i.expires_at>now()`, [account]);
   const invite = pending.rowCount ? { id: pending.rows[0].id, guild_name: pending.rows[0].name, guild_tag: pending.rows[0].tag || '',
    inviter_name: String(pending.rows[0].inviter_name).slice(0, 32), expires_at: new Date(pending.rows[0].expires_at).toISOString() } : null;
   return { guild: null, members: [], online_ids: [], invite };
  }
  const guild = result.rows[0];
  const rows = await this.pool.query(`SELECT m.account_id,a.name,m.role
   FROM graal_guild_members m LEFT JOIN graal_accounts a ON a.discord_id=m.account_id
   WHERE m.guild_id=$1 ORDER BY CASE m.role WHEN 'leader' THEN 0 WHEN 'officer' THEN 1 ELSE 2 END,m.joined_at,m.account_id`, [guild.id]);
  const members = rows.rows.map(row => ({ id: row.account_id, name: String(row.name || 'Jogador').slice(0, 32), role: row.role }));
  return { guild: { id: guild.id, name: guild.name, tag: guild.tag || '', role: guild.role, member_count: members.length, max_members: MAX_MEMBERS }, members,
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
  const wantedTag = request.tag === undefined || request.tag === null || request.tag === '' ? null : cleanTag(request.tag);
  const fp = fingerprint(wantedTag ? { op: 'create', name: key, tag: wantedTag } : { op: 'create', name: key });
  try {
   const result = await this.economy.transact(account, request.rid, fp, async (state, db) => {
    if (!authorized()) throw error('session_changed');
    const membership = await db.query('SELECT guild_id FROM graal_guild_members WHERE account_id=$1', [account]);
    if (membership.rowCount) throw error('already_in_guild');
    if (state.gl < this.createFee) throw error('insufficient_glims');
    const id = crypto.randomUUID();
    const tag = await this._pickTag(db, name, wantedTag);
    await db.query('INSERT INTO graal_guilds(id,name,name_key,owner_id,tag) VALUES($1,$2,$3,$4,$5)', [id, name, key, account, tag]);
    await db.query("INSERT INTO graal_guild_members(guild_id,account_id,role) VALUES($1,$2,'leader')", [id, account]);
    state.gl -= this.createFee;
    return { created: { id, name, tag, fee: this.createFee } };
   }, authorized);
   if (!authorized()) throw error('session_changed');
   const guild = result.created || null;
   const snapshot = await this.snapshot(account, isOnline);
   this._changed([account]);
   return { ...snapshot, created: guild, state: result.state, duplicate: !!result.duplicate };
  } catch (e) {
   if (e.code === '23505' && e.constraint === 'graal_guilds_name_key_uq') throw error('name_taken');
   if (e.code === '23505' && e.constraint === 'graal_guilds_tag_uq') throw error('tag_taken');
   if (e.code === '23505' && e.constraint === 'graal_guild_members_account_uq') throw error('already_in_guild');
   throw e;
  }
 }
 async _requireMembership(account, authorized, requiredRole = null) {
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const result = await this.pool.query(`SELECT g.id,g.name,g.owner_id,m.role
   FROM graal_guild_members m JOIN graal_guilds g ON g.id=m.guild_id WHERE m.account_id=$1`, [account]);
  if (!result.rowCount) throw error('not_in_guild');
  const { id: guildId, name, owner_id, role } = result.rows[0];
  if (requiredRole && !['leader','officer'].includes(role)) throw error('insufficient_role');
  if (requiredRole === 'leader' && role !== 'leader') throw error('insufficient_role');
  return { guildId, name, ownerId: owner_id, role };
 }
 async invite(account, request, authorized, isOnline) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid) ||
      typeof request.target_id !== 'string' || !request.target_id) throw error('invalid_request');
  const { guildId, role } = await this._requireMembership(account, authorized, 'officer');
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const targetId = request.target_id;
  if (targetId === account) throw error('cannot_invite_self');
  await this.pool.query('DELETE FROM graal_guild_invites WHERE target_id=$1 AND expires_at<=now()', [targetId]); // convite vencido não bloqueia um novo
  const existing = await this.pool.query('SELECT guild_id FROM graal_guild_members WHERE account_id=$1', [targetId]);
  if (existing.rowCount) throw error('target_already_in_guild');
  const inviteCheck = await this.pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1', [targetId]);
  if (inviteCheck.rowCount) throw error('target_already_invited');
  const count = await this.pool.query('SELECT COUNT(*) FROM graal_guild_members WHERE guild_id=$1', [guildId]);
  if (Number(count.rows[0].count) >= MAX_MEMBERS) throw error('guild_full');
  const inviteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  await this.pool.query(`INSERT INTO graal_guild_invites(id,guild_id,inviter_id,target_id,expires_at)
   VALUES($1,$2,$3,$4,$5)`, [inviteId, guildId, account, targetId, expiresAt]);
  this._changed([targetId]); // o convidado (se online) recebe o convite na hora
  const snapshot = await this.snapshot(account, isOnline);
  return { ...snapshot, invited: { id: inviteId, target_id: targetId, expires_at: expiresAt.toISOString() } };
 }
 async accept(account, request, authorized, isOnline) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid) ||
      typeof request.invitation_id !== 'string' || !request.invitation_id) throw error('invalid_request');
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const invite = await this.pool.query(`SELECT i.id,i.guild_id,i.target_id,i.expires_at,g.name
   FROM graal_guild_invites i JOIN graal_guilds g ON g.id=i.guild_id WHERE i.id=$1`, [request.invitation_id]);
  if (!invite.rowCount) throw error('invite_not_found');
  const { guild_id, target_id, name: guildName } = invite.rows[0];
  if (target_id !== account) throw error('invite_not_for_you');
  if (new Date() > new Date(invite.rows[0].expires_at)) {
   await this.pool.query('DELETE FROM graal_guild_invites WHERE id=$1', [request.invitation_id]);
   throw error('invite_expired');
  }
  const existing = await this.pool.query('SELECT guild_id FROM graal_guild_members WHERE account_id=$1', [account]);
  if (existing.rowCount) throw error('already_in_guild');
  const count = await this.pool.query('SELECT COUNT(*) FROM graal_guild_members WHERE guild_id=$1', [guild_id]);
  if (Number(count.rows[0].count) >= MAX_MEMBERS) throw error('guild_full');
  await this.pool.query('DELETE FROM graal_guild_invites WHERE id=$1', [request.invitation_id]);
  await this.pool.query("INSERT INTO graal_guild_members(guild_id,account_id,role) VALUES($1,$2,'member')", [guild_id, account]);
  const snapshot = await this.snapshot(account, isOnline);
  this._changed(await this._memberIds(guild_id));
  return { ...snapshot, joined: { guild_id, guild_name: guildName } };
 }
 async decline(account, request, authorized) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid) ||
      typeof request.invitation_id !== 'string' || !request.invitation_id) throw error('invalid_request');
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const invite = await this.pool.query('SELECT target_id FROM graal_guild_invites WHERE id=$1', [request.invitation_id]);
  if (!invite.rowCount) throw error('invite_not_found');
  if (invite.rows[0].target_id !== account) throw error('invite_not_for_you');
  await this.pool.query('DELETE FROM graal_guild_invites WHERE id=$1', [request.invitation_id]);
  return { ok: true, guild: null, members: [], online_ids: [], invite: null };
 }
 async leave(account, authorized, isOnline) {
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const result = await this.pool.query(`SELECT g.id,g.owner_id,m.role
   FROM graal_guild_members m JOIN graal_guilds g ON g.id=m.guild_id WHERE m.account_id=$1`, [account]);
  if (!result.rowCount) throw error('not_in_guild');
  const { id: guildId, owner_id, role } = result.rows[0];
  if (role === 'leader') {
   const count = await this.pool.query('SELECT COUNT(*) FROM graal_guild_members WHERE guild_id=$1', [guildId]);
   if (Number(count.rows[0].count) > 1) throw error('leader_must_transfer_first');
   await this.pool.query('DELETE FROM graal_guilds WHERE id=$1', [guildId]);
  } else {
   await this.pool.query('DELETE FROM graal_guild_members WHERE guild_id=$1 AND account_id=$2', [guildId, account]);
  }
  this._changed([account, ...(role === 'leader' ? [] : await this._memberIds(guildId))]);
  return { guild: null, members: [], online_ids: [], invite: null, left: true };
 }
 async kick(account, request, authorized, isOnline) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid) ||
      typeof request.member_id !== 'string' || !request.member_id) throw error('invalid_request');
  const { guildId, role } = await this._requireMembership(account, authorized, 'officer');
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const targetId = request.member_id;
  if (targetId === account) throw error('cannot_kick_self');
  const target = await this.pool.query('SELECT role FROM graal_guild_members WHERE guild_id=$1 AND account_id=$2', [guildId, targetId]);
  if (!target.rowCount) throw error('member_not_found');
  if (target.rows[0].role === 'leader') throw error('cannot_kick_leader');
  if (role === 'officer' && target.rows[0].role === 'officer') throw error('officer_cannot_kick_officer');
  await this.pool.query('DELETE FROM graal_guild_members WHERE guild_id=$1 AND account_id=$2', [guildId, targetId]);
  await this.pool.query('DELETE FROM graal_guild_invites WHERE target_id=$1', [targetId]);
  const snapshot = await this.snapshot(account, isOnline);
  this._changed([targetId, ...(await this._memberIds(guildId))]);
  return { ...snapshot, kicked: targetId };
 }
 async roleSet(account, request, authorized, isOnline) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid) ||
      typeof request.member_id !== 'string' || !request.member_id ||
      typeof request.role !== 'string' || !['officer','member'].includes(request.role)) throw error('invalid_request');
  const { guildId, role } = await this._requireMembership(account, authorized, 'leader');
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const targetId = request.member_id;
  if (targetId === account) throw error('cannot_change_own_role');
  const target = await this.pool.query('SELECT role FROM graal_guild_members WHERE guild_id=$1 AND account_id=$2', [guildId, targetId]);
  if (!target.rowCount) throw error('member_not_found');
  if (target.rows[0].role === 'leader') throw error('cannot_change_leader_role');
  await this.pool.query('UPDATE graal_guild_members SET role=$1 WHERE guild_id=$2 AND account_id=$3', [request.role, guildId, targetId]);
  const snapshot = await this.snapshot(account, isOnline);
  this._changed(await this._memberIds(guildId));
  return { ...snapshot, role_changed: { member_id: targetId, role: request.role } };
 }
 async transfer(account, request, authorized, isOnline) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid) ||
      typeof request.member_id !== 'string' || !request.member_id) throw error('invalid_request');
  const { guildId, role } = await this._requireMembership(account, authorized, 'leader');
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const targetId = request.member_id;
  if (targetId === account) throw error('cannot_transfer_to_self');
  const target = await this.pool.query('SELECT role FROM graal_guild_members WHERE guild_id=$1 AND account_id=$2', [guildId, targetId]);
  if (!target.rowCount) throw error('member_not_found');
  await this.pool.query('UPDATE graal_guild_members SET role=$1 WHERE guild_id=$2 AND account_id=$3', ['leader', guildId, targetId]);
  await this.pool.query('UPDATE graal_guild_members SET role=$1 WHERE guild_id=$2 AND account_id=$3', ['member', guildId, account]);
  await this.pool.query('UPDATE graal_guilds SET owner_id=$1 WHERE id=$2', [targetId, guildId]);
  const snapshot = await this.snapshot(account, isOnline);
  this._changed(await this._memberIds(guildId));
  return { ...snapshot, transferred: { new_leader_id: targetId } };
 }
 async tagSet(account, request, authorized, isOnline) {
  if (typeof account !== 'string' || !account || !request || typeof request !== 'object' ||
      typeof request.rid !== 'string' || !REQUEST_RE.test(request.rid)) throw error('invalid_request');
  const { guildId } = await this._requireMembership(account, authorized, 'leader');
  const tag = cleanTag(request.tag);
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  if (!(await this._tagFree(this.pool, tag, guildId))) throw error('tag_taken');
  try {
   await this.pool.query('UPDATE graal_guilds SET tag=$1 WHERE id=$2', [tag, guildId]);
  } catch (e) {
   if (e.code === '23505') throw error('tag_taken');
   throw e;
  }
  const snapshot = await this.snapshot(account, isOnline);
  this._changed(await this._memberIds(guildId));
  return { ...snapshot, tag_changed: { tag } };
 }
 async disband(account, authorized) {
  if (typeof authorized !== 'function' || !authorized()) throw error('session_changed');
  const result = await this.pool.query('SELECT id,owner_id FROM graal_guilds WHERE owner_id=$1', [account]);
  if (!result.rowCount) throw error('not_guild_leader');
  const members = await this._memberIds(result.rows[0].id);
  await this.pool.query('DELETE FROM graal_guilds WHERE id=$1', [result.rows[0].id]);
  this._changed(members);
  return { guild: null, members: [], online_ids: [], invite: null, disbanded: true };
 }
}

module.exports = { Guilds, cleanName, cleanTag, deriveTag, MAX_MEMBERS };
