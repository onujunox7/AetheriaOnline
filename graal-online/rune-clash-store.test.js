'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {RuneClashStore,rank,ratingDelta}=require('./rune-clash-store');
test('rank thresholds and deltas',()=>{assert.equal(rank(900),'Bronze');assert.equal(rank(2200),'Ancestral');assert.equal(ratingDelta('loss'),-20);});
test('PostgreSQL: idempotent rewards, restart persistence and cosmetic purchase',{skip:!process.env.AETHERIA_TEST_DATABASE},async()=>{
 const {Pool}=require('pg');const pool=new Pool({connectionString:process.env.AETHERIA_TEST_DATABASE}),uid='rc-test-'+crypto.randomUUID(),season='test-'+crypto.randomUUID(),id=crypto.randomUUID();
 try{
  const store=new RuneClashStore(pool,{season});await store.init();
  const row={uid,rune:'lux',outcome:'win',score:10,kills:0,deaths:0,assists:2,objective_points:4,mvp:true,coins:200};
  const result={result_id:id,mode:'crown_clash',arena:'floresta-perdida',ranked:true,winner:0,reason:'objective',duration_ms:60000,players:[row]};
  await Promise.all([store.record(result),store.record(result)]);
  const reopened=new RuneClashStore(pool,{season});await reopened.init();
  let p=await reopened.profile(uid);assert.equal(p.coins,200);assert.equal(p.rating,925);assert.equal(p.wins,1);
  await Promise.all([reopened.buy(uid,'aurora',()=>true),reopened.buy(uid,'aurora',()=>true)]);
  p=await reopened.equip(uid,'aurora',()=>true);assert.equal(p.coins,50);assert.deepEqual(p.cosmetics,['aurora']);assert.equal(p.equipped,'aurora');
  assert.equal((await reopened.history(uid)).length,1);assert.equal((await reopened.statistics(uid))[0].played,1);
 }finally{await pool.query('DELETE FROM rune_clash_matches WHERE id=$1',[id]).catch(()=>{});await pool.query('DELETE FROM rune_clash_seasons WHERE account_id=$1',[uid]).catch(()=>{});await pool.query('DELETE FROM rune_clash_profiles WHERE account_id=$1',[uid]).catch(()=>{});await pool.end();}
});