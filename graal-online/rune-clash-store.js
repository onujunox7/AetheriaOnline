'use strict';
const crypto=require('node:crypto');
const CATALOG=Object.freeze({
 aurora:{name:'Aurora',cost:150,color:'#a9f6dc'},
 solstice:{name:'Solstício',cost:250,color:'#ffd597'},
 eclipse:{name:'Eclipse',cost:400,color:'#cbb3ff'}
});
const rank=n=>n>=2200?'Ancestral':n>=1900?'Diamante':n>=1600?'Platina':n>=1300?'Ouro':n>=1000?'Prata':'Bronze';
const ratingDelta=outcome=>outcome==='win'?25:outcome==='loss'?-20:0;
class RuneClashStore{
 constructor(pool,{season='season-1'}={}){this.pool=pool;this.season=season;this.ready=false;}
 async init(){
  await this.pool.query(`CREATE TABLE IF NOT EXISTS rune_clash_profiles (
   account_id TEXT PRIMARY KEY, coins INTEGER NOT NULL DEFAULT 0 CHECK(coins>=0),
   cosmetics JSONB NOT NULL DEFAULT '[]'::jsonb, equipped TEXT NOT NULL DEFAULT ''
  ); CREATE TABLE IF NOT EXISTS rune_clash_seasons (
   account_id TEXT NOT NULL, season TEXT NOT NULL, rating INTEGER NOT NULL DEFAULT 900,
   best INTEGER NOT NULL DEFAULT 900, wins INTEGER NOT NULL DEFAULT 0, losses INTEGER NOT NULL DEFAULT 0,
   draws INTEGER NOT NULL DEFAULT 0, mvps INTEGER NOT NULL DEFAULT 0,
   PRIMARY KEY(account_id,season)
  ); CREATE TABLE IF NOT EXISTS rune_clash_matches (
   id UUID PRIMARY KEY, season TEXT NOT NULL, mode TEXT NOT NULL, arena TEXT NOT NULL,
   ranked BOOLEAN NOT NULL, winner INTEGER NOT NULL, reason TEXT NOT NULL,
   duration_ms INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  ); CREATE TABLE IF NOT EXISTS rune_clash_results (
   match_id UUID NOT NULL REFERENCES rune_clash_matches(id) ON DELETE CASCADE,
   account_id TEXT NOT NULL, rune TEXT NOT NULL, outcome TEXT NOT NULL,
   score INTEGER NOT NULL, kills INTEGER NOT NULL, deaths INTEGER NOT NULL, assists INTEGER NOT NULL,
   objective INTEGER NOT NULL, mvp BOOLEAN NOT NULL, coins INTEGER NOT NULL, rating_delta INTEGER NOT NULL,
   PRIMARY KEY(match_id,account_id)
  ); CREATE INDEX IF NOT EXISTS rune_clash_results_account ON rune_clash_results(account_id,match_id);
  CREATE INDEX IF NOT EXISTS rune_clash_rating_idx ON rune_clash_seasons(season,rating DESC);
  `);
  this.ready=true;
 }
 async record(result){
  if(!this.ready)throw Error('progression not initialized');
  const id=result.result_id;if(!/^[a-f0-9-]{36}$/i.test(String(id)))throw Error('invalid result id');
  const conn=await this.pool.connect();
  try{
   await conn.query('BEGIN');
   const inserted=await conn.query('INSERT INTO rune_clash_matches(id,season,mode,arena,ranked,winner,reason,duration_ms) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO NOTHING RETURNING id',[id,this.season,result.mode,result.arena,!!result.ranked,result.winner,result.reason,Math.max(0,Math.round(result.duration_ms))]);
   if(inserted.rowCount){
    // Stable account ordering avoids concurrent transaction deadlocks.
    for(const row of [...result.players].sort((a,b)=>String(a.uid).localeCompare(String(b.uid)))){
     const uid=String(row.uid),delta=result.ranked?ratingDelta(row.outcome):0;
     const coins=row.abandoned?0:Math.max(0,Math.round(row.coins||0));
     await conn.query('INSERT INTO rune_clash_profiles(account_id,coins) VALUES($1,$2) ON CONFLICT(account_id) DO UPDATE SET coins=rune_clash_profiles.coins+EXCLUDED.coins',[uid,coins]);
     await conn.query('INSERT INTO rune_clash_seasons(account_id,season) VALUES($1,$2) ON CONFLICT DO NOTHING',[uid,this.season]);
     const updated=await conn.query(`UPDATE rune_clash_seasons SET rating=GREATEST(0,rating+$3),best=GREATEST(best,rating+$3),
      wins=wins+$4,losses=losses+$5,draws=draws+$6,mvps=mvps+$7 WHERE account_id=$1 AND season=$2 RETURNING rating`,
      [uid,this.season,delta,+ (row.outcome==='win'),+(row.outcome==='loss'),+(row.outcome==='draw'),+(!!row.mvp)]);
     await conn.query('INSERT INTO rune_clash_results(match_id,account_id,rune,outcome,score,kills,deaths,assists,objective,mvp,coins,rating_delta) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
      [id,uid,row.rune,row.outcome,Math.round(row.score),row.kills,row.deaths,row.assists,Math.round((row.objective_points||0)+(row.crystals_collected||0)),!!row.mvp,coins,delta]);
    }
   }
   const receipts=(await conn.query('SELECT account_id,coins,rating_delta FROM rune_clash_results WHERE match_id=$1',[id])).rows;
   await conn.query('COMMIT');return receipts;
  }catch(e){await conn.query('ROLLBACK').catch(()=>{});throw e;}finally{conn.release();}
 }
 async profile(uid){
  const p=(await this.pool.query('SELECT coins,cosmetics,equipped FROM rune_clash_profiles WHERE account_id=$1',[uid])).rows[0]||{coins:0,cosmetics:[],equipped:''};
  const s=(await this.pool.query('SELECT rating,best,wins,losses,draws,mvps FROM rune_clash_seasons WHERE account_id=$1 AND season=$2',[uid,this.season])).rows[0]||{rating:900,best:900,wins:0,losses:0,draws:0,mvps:0};
  return {...p,...s,rank:rank(s.rating),best_rank:rank(s.best),played:s.wins+s.losses+s.draws,season:this.season,catalog:CATALOG};
 }
 async history(uid){
  return (await this.pool.query(`SELECT m.mode,m.arena,m.ranked,m.created_at,r.rune,r.outcome,r.score,r.kills,r.deaths,r.assists,r.objective,r.mvp,r.coins,r.rating_delta
    FROM rune_clash_results r JOIN rune_clash_matches m ON m.id=r.match_id WHERE r.account_id=$1 ORDER BY m.created_at DESC LIMIT 30`,[uid])).rows;
 }
 async statistics(uid){
  return (await this.pool.query(`SELECT m.mode,r.rune,COUNT(*)::int AS played,COUNT(*) FILTER(WHERE r.outcome='win')::int AS wins,
    SUM(r.kills)::int AS kills,SUM(r.assists)::int AS assists FROM rune_clash_results r JOIN rune_clash_matches m ON m.id=r.match_id
    WHERE r.account_id=$1 AND m.season=$2 GROUP BY m.mode,r.rune ORDER BY played DESC`,[uid,this.season])).rows;
 }
 async leaderboard(){
  return (await this.pool.query(`SELECT COALESCE(NULLIF(a.name,''),'Aventureiro') AS name,s.rating,s.wins,s.mvps FROM rune_clash_seasons s
    LEFT JOIN graal_accounts a ON a.discord_id=s.account_id WHERE s.season=$1 AND s.wins+s.losses+s.draws>0
    ORDER BY s.rating DESC,s.wins DESC,s.account_id LIMIT 30`,[this.season])).rows.map(p=>({...p,rank:rank(p.rating)}));
 }
 async buy(uid,key,authorized){
  if(!Object.hasOwn(CATALOG,key))throw Error('unknown_cosmetic');
  const conn=await this.pool.connect();
  try{
   await conn.query('BEGIN');await conn.query('INSERT INTO rune_clash_profiles(account_id) VALUES($1) ON CONFLICT DO NOTHING',[uid]);
   const p=(await conn.query('SELECT coins,cosmetics FROM rune_clash_profiles WHERE account_id=$1 FOR UPDATE',[uid])).rows[0];
   if(!authorized())throw Error('session_changed');
   if(!p.cosmetics.includes(key)){
    if(p.coins<CATALOG[key].cost)throw Error('insufficient_coins');
    await conn.query('UPDATE rune_clash_profiles SET coins=coins-$2,cosmetics=$3::jsonb WHERE account_id=$1',[uid,CATALOG[key].cost,JSON.stringify([...p.cosmetics,key])]);
   }
   await conn.query('COMMIT');return this.profile(uid);
  }catch(e){await conn.query('ROLLBACK').catch(()=>{});throw e;}finally{conn.release();}
 }
 async equip(uid,key,authorized){
  if(key!==''&&!Object.hasOwn(CATALOG,key))throw Error('unknown_cosmetic');
  if(!authorized())throw Error('session_changed');
  const r=await this.pool.query("UPDATE rune_clash_profiles SET equipped=$2 WHERE account_id=$1 AND ($2='' OR cosmetics ? $2) RETURNING equipped",[uid,key]);
  if(!r.rowCount&&key!=='')throw Error('not_owned');
  return this.profile(uid);
 }
}
module.exports={RuneClashStore,CATALOG,rank,ratingDelta};