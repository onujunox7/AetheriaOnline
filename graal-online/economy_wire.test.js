'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),compact=require('./economy-wire');
test('economy wire preserves full state and omits only unchanged cosmetics',()=>{
 const state={v:1,gl:123,looks:{library:{head:[{png:'x'.repeat(210000)}]},equipped:{head:'h'}}};
 const full=compact({ok:true,state},'');assert.equal(full.state,state);assert.match(full.looks_etag,/^[a-f0-9]{64}$/);
 const delta=compact({ok:true,state:{...state,v:2,gl:124}},full.looks_etag);assert.ok(delta.looks_unchanged);assert.equal(delta.state.gl,124);assert.ok(!Object.hasOwn(delta.state,'looks'));assert.ok(Object.hasOwn(state,'looks'));
 const restored={...delta.state,looks:full.state.looks};assert.deepEqual(restored,{...state,v:2,gl:124});
 const next=compact({ok:true,state:{...state,looks:{...state.looks,equipped:{head:''}}}},full.looks_etag);assert.notEqual(next.looks_etag,full.looks_etag);assert.ok(next.state.looks);assert.equal(next.looks_unchanged,undefined);
 assert.deepEqual(compact({ok:false,code:'busy'},full.looks_etag),{ok:false,code:'busy'});
 console.log('WIRE_BYTES full='+Buffer.byteLength(JSON.stringify(full))+' delta='+Buffer.byteLength(JSON.stringify(delta)));
});

test('production request handler negotiates compact data while preserving legacy clients',async()=>{
 const fs=require('node:fs'),vm=require('node:vm');
 const source=fs.readFileSync('server.js','utf8');
 const start=source.indexOf('async function economicRequest('),end=source.indexOf('async function guildRequest(',start);
 let state={v:1,gl:100,looks:{library:{head:[{png:'x'.repeat(210000)}]},equipped:{head:'asset'}}};
 const player={acc:'fixture',economyClient:true,ws:{readyState:1},itemDrops:true};
 const responses=[];
 const handler=vm.runInNewContext(source.slice(start,end)+'\neconomicRequest',{economicSession:()=>true,economy:{ensure:async()=>state,consume:async(_p,m)=>{assert.ok(!('looks_delta' in m));assert.ok(!('looks_etag' in m));state={...state,v:state.v+1,gl:state.gl-1};return {state};}},compactEconomyResult:compact,sendTo:(_ws,m)=>responses.push(m),applyLooks:()=>{},Date,Set});
 const req=async(op,opts={})=>{await handler(player,{t:'eco',op,rid:'a'.repeat(32),...opts});return responses.at(-1);};
 const full=await req('sync',{looks_delta:1});assert.equal(full.ok,true);assert.ok(full.state.looks);assert.ok(full.looks_etag);
 const delta=await req('consume',{looks_delta:1,looks_etag:full.looks_etag});assert.equal(delta.ok,true);assert.equal(delta.state.gl,99);assert.ok(delta.looks_unchanged);assert.ok(!Object.hasOwn(delta.state,'looks'));
 const legacy=await req('sync');assert.ok(legacy.state.looks);assert.equal(legacy.looks_etag,undefined);
 state={...state,v:3,looks:{...state.looks,equipped:{head:''}}};
 const changed=await req('sync',{looks_delta:1,looks_etag:full.looks_etag});assert.ok(changed.state.looks);assert.notEqual(changed.looks_etag,full.looks_etag);
});
