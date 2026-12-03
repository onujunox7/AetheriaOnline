'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),grid=require('./movement-grid'),batch=require('./account-save-batch');
const ordinary=p=>!p.special;
function visible(p,q){return p.id!==q.id&&(p.special||q.special||!!p.in===!!q.in&&(!q.nearbyUpdates||Math.abs((p.in?p.ix:p.x)-(q.in?q.ix:q.x))<=1536&&Math.abs((p.in?p.iy:p.y)-(q.in?q.iy:q.y))<=1536));}
test('grid parity at cell edges, negative coordinates, rooms and special participants',()=>{
 const rows=Array.from({length:1000},(_,i)=>[{id:i,x:(i%31)*511-4100,y:Math.floor(i/31)*407-7000,ix:i%12*512,iy:i%13*511,in:i%7===0,special:i%71===0,nearbyUpdates:i%9!==0}]);
 const query=grid.create(rows,ordinary);let count=0;
 for(const [q] of rows){const expected=rows.filter(([p])=>visible(p,q)).map(([p])=>p.id).sort((a,b)=>a-b),actual=query(q).filter(([p])=>visible(p,q)).map(([p])=>p.id).sort((a,b)=>a-b);assert.deepEqual(actual,expected);count+=query(q).length;}
 assert.ok(count<rows.length**2/2);
});
test('batched saves reduce queries, preserve parameters, isolate failing accounts',async()=>{
 const rows=Array.from({length:33},(_,i)=>['p'+i,'name',null,1,2,'{}',i+1,'code'+i]);let calls=[];
 const pool={query:async(sql,params)=>{calls.push(params);assert.match(sql,/\$6::jsonb/);}};
 assert.equal((await batch.write(pool,rows)).length,33);assert.equal(calls.length,3);assert.deepEqual(calls[0],rows.slice(0,16).flat());
 const bad={query:async(sql,params)=>{if(params.includes('p5'))throw Error('fixture');}};
 const result=await batch.write(bad,rows);assert.equal(result.filter(x=>x.error).length,1);assert.equal(result.find(x=>x.error).id,'p5');
});