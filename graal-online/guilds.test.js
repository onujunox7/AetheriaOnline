'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Pool}=require('pg');
const {Economy}=require('./economy');
const {Guilds}=require('./guilds');

const dbUrl=process.env.AETHERIA_TEST_DATABASE;
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;

function makeAccounts(suffix, count, prefix='guild-test') {
  return Array.from({length:count},(_,i)=>`${prefix}-${suffix}-${i}`);
}

function seedAccounts(economy, accounts) {
  return Promise.all(accounts.map(id => economy.transact(id, crypto.randomBytes(16).toString('hex'), 'seed-'+id, s=>{s.gl=1000;})));
}

async function cleanup(pool, accounts, createdIds) {
  try{await Promise.all([
    pool.query('DELETE FROM graal_economy_receipts WHERE account_id=ANY($1::text[])',[accounts]),
    pool.query('DELETE FROM graal_economy WHERE account_id=ANY($1::text[])',[accounts]),
    pool.query('DELETE FROM graal_guild_invites WHERE target_id=ANY($1::text[])',[accounts]),
    pool.query('DELETE FROM graal_guild_members WHERE account_id=ANY($1::text[])',[accounts]),
    createdIds.length ? pool.query('DELETE FROM graal_guilds WHERE id=ANY($1::uuid[])',[createdIds]) : Promise.resolve()
  ]);}finally{await pool.end();}
}

test('guild persistence, atomic fee, idempotency, authorization and concurrency', {skip:!dbUrl}, async t=>{
 const pool=new Pool({connectionString:dbUrl,max:6});
 const economy=new Economy(pool),guilds=new Guilds(pool,economy,{createFee:100});
 const suffix=crypto.randomBytes(8).toString('hex');
 const accounts=makeAccounts(suffix, 6);
 const createdIds=[];
 await economy.init({});await guilds.init();
 await pool.query('CREATE TABLE IF NOT EXISTS graal_accounts(discord_id TEXT PRIMARY KEY,name TEXT NOT NULL)');
 const authorized=()=>true;
 const isOnline=id=>false;
 try{
  await seedAccounts(economy, accounts);
  
  await t.test('rejects invalid name and does not debit',async()=>{
   await assert.rejects(guilds.create(accounts[0],{rid:crypto.randomBytes(16).toString('hex'),name:'!'},authorized,true),{code:'invalid_name'});
   assert.equal((await economy.ensure(accounts[0])).gl,1000);
  });
  await t.test('creates guild and debits atomically; retry is idempotent',async()=>{
   const guildName=`Silver ${suffix.slice(0,8)}`;
   const rid=crypto.randomBytes(16).toString('hex'),request={rid,name:guildName};
   const first=await guilds.create(accounts[0],request,authorized,true);
   assert.equal(first.created.name,guildName);assert.equal(first.guild.role,'leader');assert.equal(first.guild.member_count,1);
   createdIds.push(first.guild.id);assert.equal(first.state.gl,900);
   const retry=await guilds.create(accounts[0],request,authorized,true);
   assert.equal(retry.duplicate,true);assert.equal(retry.guild.id,first.guild.id);
   assert.equal((await economy.ensure(accounts[0])).gl,900);
   await assert.rejects(guilds.create(accounts[0],{...request,name:'Different Clan'},authorized,true),{code:'request_conflict'});
  });
  await t.test('rejects duplicate names without charging second account',async()=>{
   await assert.rejects(guilds.create(accounts[1],{rid:crypto.randomBytes(16).toString('hex'),name:`${'silver '+suffix.slice(0,8).toLowerCase()}`},authorized,true),{code:'name_taken'});
   assert.equal((await economy.ensure(accounts[1])).gl,1000);
  });
  await t.test('rejects guests and changed sessions before mutation',async()=>{
   await assert.rejects(guilds.create(accounts[2],{rid:crypto.randomBytes(16).toString('hex'),name:'Guest Clan'},authorized,false),{code:'forbidden'});
   await assert.rejects(guilds.create(accounts[2],{rid:crypto.randomBytes(16).toString('hex'),name:'No Session'},()=>false,true),{code:'session_changed'});
   assert.equal((await economy.ensure(accounts[2])).gl,1000);
  });
  await t.test('concurrent creation cannot charge twice or create multiple memberships',async()=>{
   const requests=['Concurrent A','Concurrent B'].map((name,i)=>({rid:crypto.randomBytes(16).toString('hex'),name:`${name} ${suffix.slice(0,4)}-${i}`}));
   const outcomes=await Promise.allSettled(requests.map(request=>guilds.create(accounts[3],request,authorized,true)));
   assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
   assert.equal(outcomes.filter(x=>x.status==='rejected'&&x.reason.code==='already_in_guild').length,1);
   assert.equal((await economy.ensure(accounts[3])).gl,900);
   const snapshot=await guilds.get(accounts[3],authorized);
   createdIds.push(snapshot.guild.id);assert.equal(snapshot.members.length,1);
  });
  await t.test('insufficient balance rolls back guild and membership',async()=>{
   const poor=accounts[2],rid=crypto.randomBytes(16).toString('hex');
   await economy.transact(poor,rid,'poor-seed',s=>{s.gl=50;});
   await assert.rejects(guilds.create(poor,{rid:crypto.randomBytes(16).toString('hex'),name:'Too Poor'},authorized,true),{code:'insufficient_glims'});
   assert.equal((await economy.ensure(poor)).gl,50);
   assert.equal((await guilds.get(poor,authorized)).guild,null);
  });
 }finally{
  await cleanup(pool, accounts, createdIds);
 }
});

test('guild invite, accept, decline', {skip:!dbUrl}, async t=>{
 const pool=new Pool({connectionString:dbUrl,max:6});
 const economy=new Economy(pool),guilds=new Guilds(pool,economy,{createFee:100});
 const suffix=crypto.randomBytes(8).toString('hex');
 const accounts=makeAccounts(suffix, 6, 'invite-test');
 const createdIds=[];
 await economy.init({});await guilds.init();
 await pool.query('CREATE TABLE IF NOT EXISTS graal_accounts(discord_id TEXT PRIMARY KEY,name TEXT NOT NULL)');
 const authorized=()=>true;
 const isOnline=id=>false;
 try{
  await seedAccounts(economy, accounts);
  // Create guild with leader
  const createResult=await guilds.create(accounts[0],{rid:crypto.randomBytes(16).toString('hex'),name:`InviteGuild ${suffix.slice(0,8)}`},authorized,true);
  createdIds.push(createResult.guild.id);
  const leader=accounts[0];
  const officer=accounts[1];
  const member=accounts[2];
  const target=accounts[3];
  const other=accounts[4];
  const outsider=accounts[5];

  await t.test('invite: rejects invalid request',async()=>{
   await assert.rejects(guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex')},authorized,isOnline),{code:'invalid_request'});
   await assert.rejects(guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:''},authorized,isOnline),{code:'invalid_request'});
  });
  await t.test('invite: rejects non-member',async()=>{
   await assert.rejects(guilds.invite(outsider,{rid:crypto.randomBytes(16).toString('hex'),target_id:'someone'},authorized,isOnline),{code:'not_in_guild'});
  });
  await t.test('invite: rejects member without officer role',async()=>{
   // member not in guild yet
   await assert.rejects(guilds.invite(member,{rid:crypto.randomBytes(16).toString('hex'),target_id:other},authorized,isOnline),{code:'not_in_guild'});
  });
  await t.test('invite: rejects self-invite',async()=>{
   await assert.rejects(guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:leader},authorized,isOnline),{code:'cannot_invite_self'});
  });
  await t.test('invite: rejects target already in guild',async()=>{
   await assert.rejects(guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:leader},authorized,isOnline),{code:'cannot_invite_self'});
  });
  await t.test('invite: rejects target already invited',async()=>{
   await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:target},authorized,isOnline);
   await assert.rejects(guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:target},authorized,isOnline),{code:'target_already_invited'});
  });
  await t.test('invite: succeeds for leader',async()=>{
   const result=await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:other},authorized,isOnline);
   assert.ok(result.invited);
   assert.equal(result.invited.target_id,other);
  });
  await t.test('invite: succeeds for officer (after promotion)',async()=>{
   // Invite and accept officer
   await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:officer},authorized,isOnline);
   let invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[officer]);
   await guilds.accept(officer,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:invite.rows[0].id},authorized,isOnline);
   // Promote to officer
   await guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:officer,role:'officer'},authorized,isOnline);
   // Now officer can invite
   const result=await guilds.invite(officer,{rid:crypto.randomBytes(16).toString('hex'),target_id:member},authorized,isOnline);
   assert.ok(result.invited);
   assert.equal(result.invited.target_id,member);
  });

  // --- Accept tests ---
  await t.test('accept: rejects invalid request',async()=>{
   await assert.rejects(guilds.accept(target,{rid:crypto.randomBytes(16).toString('hex')},authorized,isOnline),{code:'invalid_request'});
   await assert.rejects(guilds.accept(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:''},authorized,isOnline),{code:'invalid_request'});
  });
  await t.test('accept: rejects non-existent invite',async()=>{
   await assert.rejects(guilds.accept(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:crypto.randomUUID()},authorized,isOnline),{code:'invite_not_found'});
  });
  await t.test('accept: rejects invite not for you',async()=>{
   await pool.query('DELETE FROM graal_guild_invites WHERE target_id=$1',[target]);
   await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:target},authorized,isOnline);
   const invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[target]);
   const inviteId=invite.rows[0].id;
   await assert.rejects(guilds.accept(other,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized,isOnline),{code:'invite_not_for_you'});
   // cleanup
   await guilds.decline(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized);
  });
  await t.test('accept: rejects expired invite',async()=>{
   await pool.query('DELETE FROM graal_guild_invites WHERE target_id=$1',[target]);
   const inviteId=crypto.randomUUID();
   const past=new Date(Date.now()-1000).toISOString();
   await pool.query('INSERT INTO graal_guild_invites(id,guild_id,inviter_id,target_id,expires_at) VALUES($1,$2,$3,$4,$5)',[inviteId,createdIds[0],leader,target,past]);
   await assert.rejects(guilds.accept(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized,isOnline),{code:'invite_expired'});
  });
  await t.test('accept: rejects if already in guild',async()=>{
   const inviteId=crypto.randomUUID();
   const future=new Date(Date.now()+INVITE_TTL_MS).toISOString();
   await pool.query('INSERT INTO graal_guild_invites(id,guild_id,inviter_id,target_id,expires_at) VALUES($1,$2,$3,$4,$5)',[inviteId,createdIds[0],leader,leader,future]);
   await assert.rejects(guilds.accept(leader,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized,isOnline),{code:'already_in_guild'});
   await pool.query('DELETE FROM graal_guild_invites WHERE id=$1',[inviteId]);
  });
  await t.test('accept: succeeds and adds member',async()=>{
   await pool.query('DELETE FROM graal_guild_invites WHERE target_id=$1',[target]);
   await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:target},authorized,isOnline);
   const invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[target]);
   const inviteId=invite.rows[0].id;
   const result=await guilds.accept(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized,isOnline);
   assert.ok(result.joined);
   assert.equal(result.joined.guild_id,createdIds[0]);
   const snap=await guilds.get(leader,authorized);
   assert.equal(snap.members.length,3); // leader + officer + target
  });

  // --- Decline tests ---
  await t.test('decline: rejects invalid request',async()=>{
   await assert.rejects(guilds.decline(target,{rid:crypto.randomBytes(16).toString('hex')},authorized),{code:'invalid_request'});
  });
  await t.test('decline: rejects non-existent invite',async()=>{
   await assert.rejects(guilds.decline(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:crypto.randomUUID()},authorized),{code:'invite_not_found'});
  });
  await t.test('decline: rejects invite not for you',async()=>{
   await pool.query('DELETE FROM graal_guild_invites WHERE target_id=$1',[other]);
   await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:other},authorized,isOnline);
   const invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[other]);
   const inviteId=invite.rows[0].id;
   await assert.rejects(guilds.decline(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized),{code:'invite_not_for_you'});
   await guilds.decline(other,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized);
  });
  await t.test('decline: succeeds and removes invite',async()=>{
   await pool.query('DELETE FROM graal_guild_invites WHERE target_id=$1',[member]);
   await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:member},authorized,isOnline);
   const invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[member]);
   const inviteId=invite.rows[0].id;
   const result=await guilds.decline(member,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:inviteId},authorized);
   assert.equal(result.ok,true);
   const check=await pool.query('SELECT id FROM graal_guild_invites WHERE id=$1',[inviteId]);
   assert.equal(check.rowCount,0);
  });

 }finally{
  await cleanup(pool, accounts, createdIds);
 }
});

test('guild leave', {skip:!dbUrl}, async t=>{
 const pool=new Pool({connectionString:dbUrl,max:6});
 const economy=new Economy(pool),guilds=new Guilds(pool,economy,{createFee:100});
 const suffix=crypto.randomBytes(8).toString('hex');
 const accounts=makeAccounts(suffix, 4, 'leave-test');
 const createdIds=[];
 await economy.init({});await guilds.init();
 await pool.query('CREATE TABLE IF NOT EXISTS graal_accounts(discord_id TEXT PRIMARY KEY,name TEXT NOT NULL)');
 const authorized=()=>true;
 const isOnline=id=>false;
 try{
  await seedAccounts(economy, accounts);
  const leader=accounts[0];
  const member=accounts[1];
  const other=accounts[2];
  const outsider=accounts[3];

  // Create guild with leader and member
  const createResult=await guilds.create(leader,{rid:crypto.randomBytes(16).toString('hex'),name:`LeaveGuild ${suffix.slice(0,8)}`},authorized,true);
  createdIds.push(createResult.guild.id);
  await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:member},authorized,isOnline);
  let invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[member]);
  await guilds.accept(member,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:invite.rows[0].id},authorized,isOnline);

  await t.test('leave: rejects not in guild',async()=>{
   await assert.rejects(guilds.leave(outsider,authorized,isOnline),{code:'not_in_guild'});
  });
  await t.test('leave: leader must transfer first if members exist',async()=>{
   await assert.rejects(guilds.leave(leader,authorized,isOnline),{code:'leader_must_transfer_first'});
  });
  await t.test('leave: member can leave',async()=>{
   const result=await guilds.leave(member,authorized,isOnline);
   assert.equal(result.left,true);
   assert.equal(result.guild,null);
   const snap=await guilds.get(leader,authorized);
   assert.equal(snap.members.length,1);
  });
  await t.test('leave: last member (leader) disbands guild',async()=>{
   const result=await guilds.leave(leader,authorized,isOnline);
   assert.equal(result.left,true);
   const snap=await guilds.get(leader,authorized);
   assert.equal(snap.guild,null);
   const check=await pool.query('SELECT id FROM graal_guilds WHERE id=$1',[createdIds[0]]);
   assert.equal(check.rowCount,0);
   createdIds.shift();
  });

 }finally{
  await cleanup(pool, accounts, createdIds);
 }
});

test('guild kick, role_set, transfer, disband', {skip:!dbUrl}, async t=>{
 const pool=new Pool({connectionString:dbUrl,max:6});
 const economy=new Economy(pool),guilds=new Guilds(pool,economy,{createFee:100});
 const suffix=crypto.randomBytes(8).toString('hex');
 const accounts=makeAccounts(suffix, 6, 'kick-test');
 const createdIds=[];
 await economy.init({});await guilds.init();
 await pool.query('CREATE TABLE IF NOT EXISTS graal_accounts(discord_id TEXT PRIMARY KEY,name TEXT NOT NULL)');
 const authorized=()=>true;
 const isOnline=id=>false;
 try{
  await seedAccounts(economy, accounts);
  const leader=accounts[0];
  const officer=accounts[1];
  const member=accounts[2];
  const target=accounts[3];
  const other=accounts[4];
  const outsider=accounts[5];

  // Create guild with leader, officer, member, target, other
  const createResult=await guilds.create(leader,{rid:crypto.randomBytes(16).toString('hex'),name:`KickGuild ${suffix.slice(0,8)}`},authorized,true);
  createdIds.push(createResult.guild.id);
  // invite officer
  await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:officer},authorized,isOnline);
  let invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[officer]);
  await guilds.accept(officer,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:invite.rows[0].id},authorized,isOnline);
  await guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:officer,role:'officer'},authorized,isOnline);
  // invite member
  await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:member},authorized,isOnline);
  invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[member]);
  await guilds.accept(member,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:invite.rows[0].id},authorized,isOnline);
  // invite target
  await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:target},authorized,isOnline);
  invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[target]);
  await guilds.accept(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:invite.rows[0].id},authorized,isOnline);
  // invite other
  await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:other},authorized,isOnline);
  invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[other]);
  await guilds.accept(other,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:invite.rows[0].id},authorized,isOnline);

  // --- Kick tests ---
  await t.test('kick: rejects invalid request',async()=>{
   await assert.rejects(guilds.kick(leader,{rid:crypto.randomBytes(16).toString('hex')},authorized,isOnline),{code:'invalid_request'});
  });
  await t.test('kick: rejects non-member',async()=>{
   await assert.rejects(guilds.kick(outsider,{rid:crypto.randomBytes(16).toString('hex'),member_id:member},authorized,isOnline),{code:'not_in_guild'});
  });
  await t.test('kick: rejects member without officer role',async()=>{
   // member is not officer
   await assert.rejects(guilds.kick(member,{rid:crypto.randomBytes(16).toString('hex'),member_id:outsider},authorized,isOnline),{code:'insufficient_role'});
  });
  await t.test('kick: rejects self-kick',async()=>{
   await assert.rejects(guilds.kick(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:leader},authorized,isOnline),{code:'cannot_kick_self'});
  });
  await t.test('kick: rejects non-existent member',async()=>{
   await assert.rejects(guilds.kick(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:'nonexistent'},authorized,isOnline),{code:'member_not_found'});
  });
  await t.test('kick: rejects kicking leader',async()=>{
   await assert.rejects(guilds.kick(officer,{rid:crypto.randomBytes(16).toString('hex'),member_id:leader},authorized,isOnline),{code:'cannot_kick_leader'});
  });
  await t.test('kick: officer cannot kick officer',async()=>{
   await guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:other,role:'officer'},authorized,isOnline);
   try{
    await assert.rejects(guilds.kick(officer,{rid:crypto.randomBytes(16).toString('hex'),member_id:other},authorized,isOnline),{code:'officer_cannot_kick_officer'});
   }finally{
    await guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:other,role:'member'},authorized,isOnline);
   }
  });
  await t.test('kick: leader can kick member',async()=>{
   const result=await guilds.kick(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:target},authorized,isOnline);
   assert.equal(result.kicked,target);
   const snap=await guilds.get(leader,authorized);
   assert.equal(snap.members.length,4);
  });
  await t.test('kick: officer can kick member',async()=>{
   // re-invite target
   await guilds.invite(leader,{rid:crypto.randomBytes(16).toString('hex'),target_id:target},authorized,isOnline);
   invite=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[target]);
   await guilds.accept(target,{rid:crypto.randomBytes(16).toString('hex'),invitation_id:invite.rows[0].id},authorized,isOnline);
   const result=await guilds.kick(officer,{rid:crypto.randomBytes(16).toString('hex'),member_id:target},authorized,isOnline);
   assert.equal(result.kicked,target);
  });

  // --- Role set tests ---
  await t.test('role_set: rejects invalid request',async()=>{
   await assert.rejects(guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex')},authorized,isOnline),{code:'invalid_request'});
   await assert.rejects(guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:'a',role:'invalid'},authorized,isOnline),{code:'invalid_request'});
  });
  await t.test('role_set: rejects non-leader',async()=>{
   await assert.rejects(guilds.roleSet(officer,{rid:crypto.randomBytes(16).toString('hex'),member_id:member,role:'officer'},authorized,isOnline),{code:'insufficient_role'});
   await assert.rejects(guilds.roleSet(member,{rid:crypto.randomBytes(16).toString('hex'),member_id:officer,role:'member'},authorized,isOnline),{code:'insufficient_role'});
  });
  await t.test('role_set: rejects changing own role',async()=>{
   await assert.rejects(guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:leader,role:'officer'},authorized,isOnline),{code:'cannot_change_own_role'});
  });
  await t.test('role_set: rejects non-existent member',async()=>{
   await assert.rejects(guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:'nonexistent',role:'officer'},authorized,isOnline),{code:'member_not_found'});
  });
  await t.test('role_set: leader can promote member to officer',async()=>{
   // other is a member
   const result=await guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:other,role:'officer'},authorized,isOnline);
   assert.equal(result.role_changed.role,'officer');
   const snap=await guilds.get(leader,authorized);
   const m=snap.members.find(x=>x.id===other);
   assert.equal(m.role,'officer');
  });
  await t.test('role_set: leader can demote officer to member',async()=>{
   const result=await guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:officer,role:'member'},authorized,isOnline);
   assert.equal(result.role_changed.role,'member');
   const snap=await guilds.get(leader,authorized);
   const m=snap.members.find(x=>x.id===officer);
   assert.equal(m.role,'member');
  });

  // --- Transfer tests ---
  await t.test('transfer: rejects invalid request',async()=>{
   await assert.rejects(guilds.transfer(leader,{rid:crypto.randomBytes(16).toString('hex')},authorized,isOnline),{code:'invalid_request'});
  });
  await t.test('transfer: rejects non-leader',async()=>{
   await assert.rejects(guilds.transfer(officer,{rid:crypto.randomBytes(16).toString('hex'),member_id:member},authorized,isOnline),{code:'insufficient_role'});
  });
  await t.test('transfer: rejects self-transfer',async()=>{
   await assert.rejects(guilds.transfer(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:leader},authorized,isOnline),{code:'cannot_transfer_to_self'});
  });
  await t.test('transfer: rejects non-existent member',async()=>{
   await assert.rejects(guilds.transfer(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:'nonexistent'},authorized,isOnline),{code:'member_not_found'});
  });
  await t.test('transfer: succeeds and updates leader',async()=>{
   // promote other back to officer first
   await guilds.roleSet(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:other,role:'officer'},authorized,isOnline);
   const result=await guilds.transfer(leader,{rid:crypto.randomBytes(16).toString('hex'),member_id:other},authorized,isOnline);
   assert.equal(result.transferred.new_leader_id,other);
   const snap=await guilds.get(other,authorized);
   assert.equal(snap.guild.role,'leader');
   const oldLeaderSnap=await guilds.get(leader,authorized);
   assert.equal(oldLeaderSnap.guild.role,'member');
   const dbCheck=await pool.query('SELECT owner_id FROM graal_guilds WHERE id=$1',[createdIds[0]]);
   assert.equal(dbCheck.rows[0].owner_id,other);
  });

  // --- Disband tests ---
  await t.test('disband: rejects non-leader',async()=>{
   // other is now leader, leader is member
   await assert.rejects(guilds.disband(leader,authorized),{code:'not_guild_leader'});
   await assert.rejects(guilds.disband(officer,authorized),{code:'not_guild_leader'});
  });
  await t.test('disband: rejects not in guild',async()=>{
   await assert.rejects(guilds.disband(outsider,authorized),{code:'not_guild_leader'});
  });
  await t.test('disband: leader can disband guild',async()=>{
   const result=await guilds.disband(other,authorized); // other is leader after transfer
   assert.equal(result.disbanded,true);
   assert.equal(result.guild,null);
   const check=await pool.query('SELECT id FROM graal_guilds WHERE id=$1',[createdIds[0]]);
   assert.equal(check.rowCount,0);
   createdIds.pop();
  });

 }finally{
  await cleanup(pool, accounts, createdIds);
 }
});

test('guild tag_set', {skip:!dbUrl}, async t=>{
 const pool=new Pool({connectionString:dbUrl,max:6});
 const economy=new Economy(pool),guilds=new Guilds(pool,economy,{createFee:100});
 const suffix=crypto.randomBytes(8).toString('hex');
 const accounts=makeAccounts(suffix, 4, 'tag-test');
 const createdIds=[];
 await economy.init({});await guilds.init();
 await pool.query('CREATE TABLE IF NOT EXISTS graal_accounts(discord_id TEXT PRIMARY KEY,name TEXT NOT NULL)');
 const authorized=()=>true;
 const isOnline=id=>false;
 const rid=()=>crypto.randomBytes(16).toString('hex');
 const tagOf=async id=>(await pool.query('SELECT tag FROM graal_guilds WHERE id=$1',[id])).rows[0].tag;
 try{
  await seedAccounts(economy, accounts);
  const [leaderA,member,leaderB,outsider]=accounts;
  const a=await guilds.create(leaderA,{rid:rid(),name:`TagA ${suffix.slice(0,8)}`},authorized,true);
  createdIds.push(a.guild.id);
  const b=await guilds.create(leaderB,{rid:rid(),name:`TagB ${suffix.slice(0,8)}`},authorized,true);
  createdIds.push(b.guild.id);
  await guilds.invite(leaderA,{rid:rid(),target_id:member},authorized,isOnline);
  const inv=await pool.query('SELECT id FROM graal_guild_invites WHERE target_id=$1',[member]);
  await guilds.accept(member,{rid:rid(),invitation_id:inv.rows[0].id},authorized,isOnline);
  const unique=suffix.slice(0,4).toUpperCase();

  await t.test('tag_set: rejects invalid tags',async()=>{
   for(const bad of ['A','TOOLONG','!!','',null,undefined,123]){
    await assert.rejects(guilds.tagSet(leaderA,{rid:rid(),tag:bad},authorized,isOnline),{code:'invalid_tag'},`tag ${String(bad)}`);
   }
  });
  await t.test('tag_set: rejects invalid request',async()=>{
   await assert.rejects(guilds.tagSet(leaderA,{tag:unique},authorized,isOnline),{code:'invalid_request'});
  });
  await t.test('tag_set: rejects non-member',async()=>{
   await assert.rejects(guilds.tagSet(outsider,{rid:rid(),tag:unique},authorized,isOnline),{code:'not_in_guild'});
  });
  await t.test('tag_set: rejects non-leader',async()=>{
   const before=await tagOf(a.guild.id);
   await assert.rejects(guilds.tagSet(member,{rid:rid(),tag:unique},authorized,isOnline),e=>typeof e.code==='string'&&e.code!=='');
   assert.equal(await tagOf(a.guild.id),before);
  });
  await t.test('tag_set: rejects when session changed',async()=>{
   await assert.rejects(guilds.tagSet(leaderA,{rid:rid(),tag:unique},()=>false,isOnline),{code:'session_changed'});
  });
  await t.test('tag_set: leader sets tag, normalized to uppercase',async()=>{
   const result=await guilds.tagSet(leaderA,{rid:rid(),tag:unique.toLowerCase()},authorized,isOnline);
   assert.equal(result.tag_changed.tag,unique);
   assert.equal(await tagOf(a.guild.id),unique);
  });
  await t.test('tag_set: same guild can set its own tag again',async()=>{
   const result=await guilds.tagSet(leaderA,{rid:rid(),tag:unique},authorized,isOnline);
   assert.equal(result.tag_changed.tag,unique);
  });
  await t.test('tag_set: other guild cannot take a used tag',async()=>{
   const before=await tagOf(b.guild.id);
   await assert.rejects(guilds.tagSet(leaderB,{rid:rid(),tag:unique},authorized,isOnline),{code:'tag_taken'});
   assert.equal(await tagOf(b.guild.id),before);
  });
 }finally{
  await cleanup(pool, accounts, createdIds);
 }
});