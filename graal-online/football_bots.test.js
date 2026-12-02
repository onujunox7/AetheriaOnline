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
 let moved=false;
 for(let i=0;i<500;i++){t+=50;game.tick();moved ||= last('state').players.some(x=>x.bot&&initial.players.some(y=>y.id===x.id&&Math.hypot(x.x-y.x,x.y-y.y)>10));}
 const current=last('state');assert.ok(moved,'bots move even if a goal resets their positions at the final sample');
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

for(const size of [2,3,4,5])for(const position of ['attacker','keeper'])test('bots avoid collision deadlocks '+size+'v'+size+' '+position,()=>{
 let t=10000,state;const p={id:1,nm:'Host',ok:true,hp:100,x:100,y:100,ws:{readyState:1}},players=new Map([[1,p]]);
 const game=make({players,send:(_,m)=>{if(m.op==='state')state=m;},authorized:()=>true,viewPlayer:p=>({id:p.id}),now:()=>t});
 const send=(op,fields={})=>game.handle(p,{version:2,op,...fields});
 send('create',{name:'Training',size,duration:120,team:0,bots:true});send('room_position',{position,slot:0});send('start');
 let anchor=null,stuck=0,playing=0;
 for(let i=0;i<2000;i++){
   t+=50;game.tick();
   if(state?.phase!=='playing'||state.owner===1||state.holder===1){anchor=null;stuck=0;continue;}
   playing++;
   if(!anchor||Math.hypot(state.ball.x-anchor.x,state.ball.y-anchor.y)>15){anchor={...state.ball};stuck=0;}else stuck+=50;
   assert.ok(stuck<3000,'ball trapped in bot collision for '+stuck+' ms');
   assert.ok(state.players.every(p=>Number.isFinite(p.x)&&Number.isFinite(p.y)));
 }
 assert.ok(playing>200,'exercises live bot play');
});

test('human tackle assistance wins nearby bot possession without distant steals',()=>{
 let t=10000,state;const p={id:1,nm:'Host',ok:true,hp:100,x:100,y:100,ws:{readyState:1}},players=new Map([[1,p]]);
 const game=make({players,send:(_,m)=>{if(m.op==='state')state=m;},authorized:()=>true,viewPlayer:p=>({id:p.id}),now:()=>t});
 const send=(op,fields={})=>game.handle(p,{version:2,op,...fields});
 send('create',{name:'Training',size:5,duration:120,team:0,bots:true});send('start');
 let assisted=0;
 for(let i=0;i<2000;i++){
   const previous=state;
   if(state?.phase==='playing'){
     const self=state.players.find(e=>e.id===1);
     let dx=state.ball.x-self.x,dy=state.ball.y-self.y,len=Math.hypot(dx,dy)||1;
     if(state.owner===1){dx=1;dy=0;len=1;if(i%7===0)send('kick',{dx:1,dy:0});}
     send('move',{dx:dx/len,dy:dy/len});
   }
   t+=50;game.tick();
   if(state?.phase==='playing'&&previous?.owner>1&&state.owner===1){
     const bot=state.players.find(e=>e.id===previous.owner),self=state.players.find(e=>e.id===1);
     if(bot?.team===1){
       const distance=Math.hypot(bot.x-self.x,bot.y-self.y);
       assert.ok(distance<=17+6.25,'no remote tackles; allow one substep of subsequent motion');
       if(distance>12.15)assisted++;
     }
   }
 }
 assert.ok(assisted>0,'actual tackles beyond the former body collision limit');
});
