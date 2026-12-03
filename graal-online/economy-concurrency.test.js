'use strict';
const {test,before,after}=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {Pool}=require('pg'),{Economy,legacyState}=require('./economy');
let pool;
const rid=()=>crypto.randomBytes(16).toString('hex');
before(async()=>{const u=new URL(process.env.AETHERIA_TEST_DATABASE);assert.equal(u.hostname,'127.0.0.1');assert.equal(u.pathname,'/aetheria_test');pool=new Pool({connectionString:u.href});await new Economy(pool).init({});});
after(async()=>{if(pool)await pool.end();});
test('concurrent same request credits exactly once and conflicting replay fails',async()=>{
 const e=new Economy(pool),id='race-'+rid(),r=rid();
 const results=await Promise.all(Array.from({length:8},()=>e.credit(id,50,r)));
 assert.equal(results.filter(x=>!x.duplicate).length,1);assert.equal((await e.ensure(id)).gl,50);
 await assert.rejects(e.credit(id,100,r),{code:'request_conflict'});
 assert.equal((await e.ensure(id)).gl,50);
});
test('competing trades cannot spend the same funds or duplicate the same hat',async()=>{
 const e=new Economy(pool),a='trade-'+rid(),b='trade-'+rid(),c='trade-'+rid();
 await e.ensure(a,{...legacyState(),gl:100,hats:['hat_01']});
 await e.ensure(b);await e.ensure(c);
 const results=await Promise.allSettled([b,c].map(id=>e.trade(a,id,{gl:100,hats:['hat_01']},{gl:0,hats:[]})));
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 const all=await Promise.all([a,b,c].map(id=>e.ensure(id)));
 assert.equal(all.reduce((n,s)=>n+s.gl,0),100);
 assert.equal(all.filter(s=>s.hats.includes('hat_01')).length,1);
 assert.equal(all[0].gl,0);
});
test('revoked transaction rolls back and retry can succeed once',async()=>{
 const e=new Economy(pool),id='rollback-'+rid(),r=rid();
 await e.ensure(id);
 let allowed=true;
 await assert.rejects(e.transact(id,r,'test',s=>{s.gl+=99;allowed=false;},()=>allowed),{code:'session_changed'});
 assert.equal((await e.ensure(id)).gl,0);
 await e.transact(id,r,'test',s=>{s.gl+=99;});
 assert.equal((await e.ensure(id)).gl,99);
});