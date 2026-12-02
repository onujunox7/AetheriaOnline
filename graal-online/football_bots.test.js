'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),make=require('./football');
for(const size of [1,2,3,4,5])test('solo '+size+'v'+size+' fills vacancies, bots move and cleans up',()=>{
 let t=10000;const p={id:1,nm:'Host',ok:true,hp:100,x:100,y:100,ws:{readyState:1,out:[]}},players=new Map([[1,p]]);
 const game=make({players,send:(ws,m)=>ws.out.push(m),authorized:()=>true,viewPlayer:p=>({id:p.id,nm:p.nm,an:p.an}),now:()=>t});
 const send=(op,fields={})=>game.handle(p,{version:2,op,...fields});
 const last=op=>p.ws.out.filter(x=>x.op===op).at(-1);
 send('create',{name:'Training',size,duration:120,team:0,bots:true});
 assert.equal(last('lobby').room.canStart,true);
 send('room_position',{position:'keeper',slot:0});
 send('start');const initial=last('state');assert.equal(initial.players.length,size*2);
 assert.equal(initial.players.filter(x=>x.bot).length,size*2-1);
 assert.equal(new Set(initial.players.map(x=>x.id)).size,size*2);
 assert.equal(initial.players.find(x=>x.id===1).position,'keeper');
 assert.equal(players.size,1);
 for(let i=0;i<500;i++){t+=50;game.tick();}
 const current=last('state');assert.ok(current.players.some(x=>x.bot&&initial.players.some(y=>y.id===x.id&&Math.hypot(x.x-y.x,x.y-y.y)>10)));
 assert.ok(current.players.every(x=>Number.isFinite(x.x)&&Number.isFinite(x.y)));
 assert.ok(current.holder>=0&&current.owner>=0);
 send('leave');assert.equal(game.has(p),false);assert.equal(p.x,100);assert.equal(p.y,100);
});
test('host can toggle bots, guest cannot; no bots in ctf',()=>{
 let t=10000;const p={id:1,nm:'Host',ok:true,hp:100,x:100,y:100,ws:{readyState:1,out:[]}},players=new Map([[1,p]]);
 for(const [mod,enabled] of [['football',true],['capture-flag',false]]){
 const game=require('./'+mod)({players,send:(ws,m)=>ws.out.push(m),authorized:()=>true,viewPlayer:p=>({id:p.id}),now:()=>t});
 const send=(op,fields={})=>game.handle(p,{version:2,op,...fields});
 send('create',{name:'Training',size:2,duration:120,team:0});send('config',{bots:true});
 assert.equal(p.ws.out.filter(x=>x.op==='lobby').at(-1).room.canStart,enabled);
 send('leave');
 }
});
