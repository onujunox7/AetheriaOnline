'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
for(const [game,make] of [['football',require('./football')],['ctf',require('./capture-flag')]]){
 function fixture(){
  let time=10000;const players=new Map(),packets=new Map();
  const api=make({players,send:(ws,p)=>packets.get(ws.id).push(p),authorized:()=>true,viewPlayer:p=>({id:p.id,nm:p.nm}),now:()=>time});
  for(let id=1;id<=12;id++){players.set(id,{id,nm:'P'+id,ws:{id,readyState:1},ok:true,x:100,y:100,hp:100,hm:100});packets.set(id,[]);}
  return {players,api,send:(id,op,fields={})=>api.handle(players.get(id),{op,version:2,...fields}),last:(id,op)=>packets.get(id).filter(p=>p.op===op).at(-1),packets,advance:ms=>{time+=ms;api.tick();}};
 }
 test(game+' private rooms, limits, host, parallel matches, watch, expiry and rematch',()=>{
  const f=fixture(),{send,last,advance,api,players}=f;
  for(let id=1;id<=12;id++)send(id,'get');
  send(1,'create',{name:'Private',size:1,duration:120,team:0,password:'pass'});
  const a=last(1,'lobby').room.id;
  assert.equal(last(2,'lobby').rooms[0].lock,true);
  assert.ok(!JSON.stringify(last(2,'lobby')).includes('pass'));
  send(2,'join',{room:a,team:1,password:'bad'});assert.equal(last(2,'lobby').room,null);
  send(2,'join',{room:a,team:1,password:'pass'});assert.equal(last(2,'lobby').room.team,1);
  send(3,'join',{room:a,team:1,password:'pass'});assert.equal(last(3,'lobby').room,null);
  send(3,'watch',{room:a,password:'bad'});assert.equal(last(3,'lobby').watching,0);
  send(3,'watch',{room:a,password:'pass'});assert.equal(last(3,'lobby').watching,a);
  send(2,'start');assert.equal(last(2,'lobby').room.status,'waiting');
  send(4,'create',{name:'Public',size:2,duration:180,team:0});const b=last(4,'lobby').room.id;
  send(5,'join',{room:b,team:1});
  send(1,'start');send(4,'start');advance(3100);advance(250);
  assert.notEqual(last(1,'state').match,last(4,'state').match);
  assert.deepEqual(last(1,'state').players.map(p=>p.id),[1,2]);
  assert.deepEqual(last(4,'state').players.map(p=>p.id),[4,5]);
  assert.equal(last(3,'watch').room,a);assert.deepEqual(last(3,'watch').players.map(p=>p.id),[1,2]);
  assert.equal(last(6,'watch'),undefined);
  assert.equal(last(1,'state').remaining,119750);
  send(3,'unwatch');assert.equal(last(3,'lobby').watching,0);
  advance(120000);advance(5000);advance(1000);
  assert.equal(last(1,'lobby').room.status,'waiting');
  assert.equal(last(4,'lobby').room.status,'playing');
  send(1,'leave');assert.equal(last(2,'lobby').room.host,2);
  send(2,'leave');assert.ok(!last(2,'lobby').rooms.some(r=>r.id===a));
  api.disconnect(4);assert.equal(api.has(players.get(4)),false);
 });
 test(game+' password attempts block even correct password',()=>{
  const {send,last,advance}=fixture();send(1,'create',{name:'Secret',size:5,duration:120,team:0,password:'pass'});const room=last(1,'lobby').room.id;
  for(let i=0;i<5;i++)send(2,'join',{room,team:1,password:'no'});
  send(2,'join',{room,team:1,password:'pass'});assert.equal(last(2,'error').op,'error');
  advance(31000);send(2,'join',{room,team:1,password:'pass'});assert.equal(last(2,'lobby').room.id,room);
 });
}
