'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
for(const [mode,make] of [['football',require('./football')],['ctf',require('./capture-flag')],['basketball',require('./basketball')]]){
 test(mode+' invitation consent, privacy, expiry, replay, host-only and capacity',()=>{
  let t=10000;const players=new Map();
  for(let i=1;i<=6;i++)players.set(i,{id:i,nm:'P'+i,ok:true,hp:100,x:100,y:100,in:0,ws:{readyState:1,out:[]}});
  const game=make({players,send:(ws,m)=>ws.out.push(m),authorized:()=>true,viewPlayer:p=>({id:p.id,nm:p.nm}),now:()=>t});
  const send=(i,op,v={})=>game.handle(players.get(i),{version:2,op,...v});
  const last=(i,op)=>players.get(i).ws.out.filter(m=>m.op===op).at(-1);
  send(1,'create',{name:'Private',size:2,duration:240,team:0,password:'secret'});
  assert.equal(last(1,'lobby').room.invites,true);
  send(1,'invite',{name:'p2'});let invitation=last(2,'room_invite');assert.ok(invitation);assert.ok(!JSON.stringify(invitation).includes('secret'));
  send(3,'invite_reply',{token:invitation.token,accept:true});assert.equal(game.has(players.get(3)),false);
  send(2,'invite_reply',{token:invitation.token,accept:false});assert.equal(game.has(players.get(2)),false);
  send(2,'invite_reply',{token:invitation.token,accept:true});assert.equal(game.has(players.get(2)),false);
  t+=3100;send(1,'invite',{name:'P2'});invitation=last(2,'room_invite');
  send(2,'invite_reply',{token:invitation.token,accept:true});assert.equal(game.has(players.get(2)),true);assert.ok(last(2,'invite_joined'));assert.equal(last(2,'lobby').room.team,1);
  send(2,'invite',{name:'P3'});assert.ok(last(2,'error'));assert.equal(last(3,'room_invite'),undefined);
  t+=3100;send(1,'invite',{name:'P3'});invitation=last(3,'room_invite');t+=61000;send(3,'invite_reply',{token:invitation.token,accept:true});assert.equal(game.has(players.get(3)),false);
  t+=3100;send(1,'invite',{name:'P3'});invitation=last(3,'room_invite');send(1,'leave');send(3,'invite_reply',{token:invitation.token,accept:true});assert.equal(game.has(players.get(3)),false);
 });
}
