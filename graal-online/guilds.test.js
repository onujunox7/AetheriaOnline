'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Pool}=require('pg');
const {Economy}=require('./economy');
const {Guilds}=require('./guilds');

const dbUrl=process.env.AETHERIA_TEST_DATABASE;
test('guild persistence, atomic fee, idempotency, authorization and concurrency', {skip:!dbUrl,timeout:30000}, async t=>{
 const pool=new Pool({connectionString:dbUrl,max:6});
 const economy=new Economy(pool),guilds=new Guilds(pool,economy,{createFee:100});
 const suffix=crypto.randomBytes(8).toString('hex'),accounts=Array.from({length:4},(_,i)=>`guild-test-${suffix}-${i}`);
 const createdIds=[];
 await economy.init({});await guilds.init();
 await pool.query('CREATE TABLE IF NOT EXISTS graal_accounts(discord_id TEXT PRIMARY KEY,name TEXT NOT NULL)');
 const authorized=()=>true;
 try{
  for(const id of accounts)await economy.transact(id,crypto.randomBytes(16).toString('hex'),'seed-'+id,s=>{s.gl=1000;});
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
  await pool.query('DELETE FROM graal_economy_receipts WHERE account_id=ANY($1::text[])',[accounts]);
  await pool.query('DELETE FROM graal_economy WHERE account_id=ANY($1::text[])',[accounts]);
  await pool.query('DELETE FROM graal_guild_members WHERE account_id=ANY($1::text[])',[accounts]);
  if(createdIds.length)await pool.query('DELETE FROM graal_guilds WHERE id=ANY($1::uuid[])',[createdIds]);
  await pool.end();
 }
});
