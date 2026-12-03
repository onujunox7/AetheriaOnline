'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const wire=require('./state-wire');
function decode(row,keys){
 const result={};for(let i=0;i<keys.length;i++)if(row[i]!==null)result[keys[i]]=row[i];
 if(row.length>keys.length)Object.assign(result,row[keys.length]);return result;
}
test('compact movement preserves zeros, false, null, absent fields and new fields',()=>{
 const obj={id:7,x:0,y:12,nm:'Teste',hp:60,hm:60,sw:0,in:undefined,gt:null,extra:false,bot:true};
 const expected=JSON.parse(JSON.stringify(obj));assert.deepEqual(decode(JSON.parse(JSON.stringify(wire.state(obj))),wire.STATE_FIELDS),expected);
});
test('compact roster preserves full identity and busy state',()=>{
 const obj={id:3,nm:'Teste',b:0,h:0,lv:1,busy:false};
 assert.deepEqual(decode(JSON.parse(JSON.stringify(wire.roster(obj))),wire.ROSTER_FIELDS),obj);
});
test('regular compact states are shorter without dropping gameplay fields',()=>{
 const obj={id:7,x:6704,y:17104,nm:'Teste',an:'Run_Right',al:1,b:19,h:36,s:0.6,sw:0,mt:0,bl:0,r:0,tp:0,lv:1,hp:60,hm:60,kl:0,cy:0,ac:0,fl:0,hb:0,hs:'',hw:0};
 assert.ok(JSON.stringify(wire.state(obj)).length<JSON.stringify(obj).length);
 assert.deepEqual(decode(JSON.parse(JSON.stringify(wire.state(obj))),wire.STATE_FIELDS),obj);
});