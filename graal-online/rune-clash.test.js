'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const create=require('./rune-clash');
const CONFIG=structuredClone(create.CONFIG);

function fixture(count=6,overrides={}){
 let t=1000;const players=new Map(),inbox=new Map();let results=[];
 const config=structuredClone(CONFIG);Object.assign(config.queue,{afk_ms:1e9},overrides.queue||{}); // AFK desligado por padrao: os testes nao enviam movimento
 const send=(ws,m)=>ws.log.push(m);
 const rc=create({players,send,authorized:()=>true,now:()=>t,rng:()=>0.5,config,onResult:r=>results.push(r),identity:p=>p.acc,canEnterInterior:overrides.canEnterInterior});
 const add=id=>{const p={id,acc:'acc'+id,nm:'P'+id,ok:true,x:500+id,y:700,hp:100,hm:100,an:'Idle_Down',mt:0,cy:0,ws:{readyState:1,log:[]}};players.set(id,p);return p;};
 for(let i=1;i<=count;i++)add(i);
 const f={t:()=>t,players,rc,results:()=>results,config,add,
  request(id,op,extra={}){rc.handle(players.get(id),{op,...extra});},
  latest(id=1,op='state'){const log=players.get(id).ws.log;for(let i=log.length-1;i>=0;i--)if(log[i].op===op)return log[i];},
  advance(ms){const end=t+ms;while(t<end){t=Math.min(end,t+50);rc.tick();}},
  match(){return [...rc.inspect().matches.values()][0];},
  startMatch(size=3){for(let i=1;i<=size*2;i++)f.request(i,'join',{mode:'collector',size});f.advance(100);f.advance(config.queue.pick_ms);f.advance(config.queue.countdown_ms+50);},
  entry(id){return f.match().entries.get('acc'+id);},
  step(id,dx,dy){const e=f.entry(id);f.request(id,'move',{seq:e.seq+1,dx,dy});f.advance(50);}};
 return f;
}

test('fila: 6 jogadores formam 3v3, escolhem runas, contagem, jogo; isolamento e restauracao',()=>{
 const f=fixture(6);const back=structuredClone({...f.players.get(1),ws:null});
 for(let i=1;i<=6;i++)f.request(i,'join',{mode:'collector',size:3});
 f.advance(100);
 const m=f.match();assert.ok(m,'partida nao criada');assert.equal(m.phase,'pick');
 for(const team of [0,1])assert.equal([...m.entries.values()].filter(e=>e.team===team).length,3);
 for(let i=1;i<=6;i++){assert.match(f.players.get(i).ctf,/^rc-/);assert.equal(f.players.get(i).ctfQueued,false);}
 f.request(1,'pick',{rune:'glacius'});f.request(2,'pick',{rune:'unknown'});
 assert.equal(f.entry(1).rune,'glacius');assert.notEqual(f.entry(2).rune,'unknown','runa desativada nao pode ser escolhida');
 f.advance(12100);assert.equal(f.match().phase,'countdown');f.advance(3100);assert.equal(f.match().phase,'playing');
 for(const e of f.match().entries.values())assert.equal(e.hp,100);
 f.advance(300000);assert.equal(f.latest(1).phase,'finished');assert.equal(f.latest(1).winner,-1);
 const res=f.results()[0];assert.equal(res.players.length,6);assert.equal(res.players.filter(p=>p.mvp).length,1);assert.equal(res.players[0].coins_persisted,false);
 f.advance(9000);assert.equal(f.match(),undefined);
 const p=f.players.get(1);assert.equal(p.ctf,null);assert.equal(p.x,back.x);assert.equal(p.y,back.y);assert.equal(p.hp,back.hp);
});

test('partida parcial so comeca apos espera maxima e com ao menos um por equipe; fila tem ETA so com dados',()=>{
 const f=fixture(2);f.request(1,'join',{mode:'collector',size:3});f.advance(14000);assert.equal(f.match(),undefined);
 assert.equal(f.latest(1,'queue').eta,null);
 f.request(2,'join',{mode:'collector',size:3});f.advance(100);assert.equal(f.match(),undefined,'espera maxima ainda nao passou para o primeiro? (passou)');
});

test('cancelar fila; modo desativado, tamanho invalido e ranqueada recusados; sem duplicar fila',()=>{
 const f=fixture(3);
 f.request(1,'join',{mode:'unknown'});assert.equal(f.latest(1,'error').code,'mode_disabled');
 f.request(1,'join',{mode:'collector',size:4});assert.equal(f.latest(1,'error').code,'bad_size');
 f.request(1,'join',{mode:'collector',size:3,ranked:true});assert.equal(f.latest(1,'error').code,'ranked_unavailable');
 f.request(1,'join',{mode:'collector',size:3});f.request(1,'join',{mode:'collector',size:3});assert.equal(f.rc.inspect().queue.size,1);
 f.request(1,'leave');assert.equal(f.rc.inspect().queue.size,0);assert.equal(f.players.get(1).ctfQueued,false);
 f.players.get(2).in=true;f.request(2,'join',{mode:'collector',size:3});assert.equal(f.latest(2,'error').code,'busy');
});

test('movimento e do servidor: limites, obstaculos, replay e coordenadas forjadas',()=>{
 const f=fixture(6);f.startMatch();const e=f.entry(1);
 const obstacle={x:350,y:240,w:60,h:85};f.match().arena.obstacles=[obstacle];
 e.x=obstacle.x-14;e.y=obstacle.y+obstacle.h/2;
 for(let i=0;i<30;i++)f.step(1,1,0);
 assert.ok(e.x<obstacle.x-4.5,'atravessou obstaculo');
 const x=e.x;f.request(1,'move',{seq:1,dx:1,dy:0,x:99999,y:99999});f.advance(50);assert.equal(e.x,x);
 f.request(1,'move',{seq:9999,dx:Infinity,dy:0});f.advance(50);assert.equal(e.x,x);
 for(let i=0;i<400;i++)f.step(1,0,-1);assert.ok(e.y>=3,'limite do corpo de costas do GPlayer');
});

test('habilidades: recarga validada no servidor; projetil fere inimigo e nao aliado; parede bloqueia',()=>{
 const f=fixture(6);f.startMatch();
 f.request(1,'pick',{rune:'ignis'});// ignorado fora da fase pick
 const a=f.entry(1),enemy=[...f.match().entries.values()].find(e=>e.team!==a.team),ally=[...f.match().entries.values()].find(e=>e.team===a.team&&e!==a);
 a.rune='ignis';a.x=300;a.y=384;enemy.x=360;enemy.y=384;ally.x=330;ally.y=384;
 const castOnce=()=>f.request(a.uid.slice(3)|0,'cast',{slot:'basic',ax:1,ay:0});
 castOnce();f.advance(500);assert.equal(ally.hp,100,'fogo amigo');assert.ok(enemy.hp<100,'inimigo nao foi ferido');
 const hp=enemy.hp;a.invUntil=0;castOnce();f.advance(50);assert.equal(f.match().proj.length,0,'recarga ignorada');
 f.advance(700);castOnce();f.advance(500);assert.ok(enemy.hp<hp,'segundo disparo apos recarga nao feriu');
 f.request(1,'cast',{slot:'basic',ax:NaN,ay:0});f.request(1,'cast',{slot:'ultimate',ax:1,ay:0});// invalidos ignorados
 // fortaleza de pedra
 a.rune='terra';a.cd.ultimate=0;a.energy=100;ally.x=100;ally.y=100;enemy.x=420;enemy.y=384;enemy.invUntil=0;a.x=300;a.y=384;
 f.request(1,'cast',{slot:'ultimate',ax:0,ay:1});f.advance(50);assert.ok(f.match().barriers.length>=1);
 const before=enemy.hp;a.rune='ignis';a.cd.basic=0;f.request(1,'cast',{slot:'basic',ax:1,ay:0});f.advance(800);assert.equal(enemy.hp,before,'projetil atravessou a barreira');
});

test('morte: cristais caem, respawn automatico com invulnerabilidade, K/D/A contados',()=>{
 const f=fixture(6);f.startMatch();const m=f.match();
 const a=f.entry(1),victim=[...m.entries.values()].find(e=>e.team!==a.team);
 victim.crystals=4;victim.x=300;victim.y=384;victim.hp=5;victim.invUntil=0;a.x=240;a.y=384;a.rune='ignis';
 f.request(1,'cast',{slot:'basic',ax:1,ay:0});f.advance(600);
 assert.equal(victim.hp,0);assert.equal(a.kills,1);assert.equal(victim.deaths,1);assert.equal(victim.crystals,0);
 assert.ok(m.crystals.some(c=>c.n===4),'cristais nao cairam');
 f.advance(5100);assert.equal(victim.hp,100,'respawn automatico falhou');assert.ok(victim.invUntil>f.t());
});

test('Rune Collector: 15 cristais por 15s vencem; cair abaixo interrompe a contagem',()=>{
 const f=fixture(6);f.startMatch();const m=f.match();const mine=[...m.entries.values()].filter(e=>e.team===0);
 mine[0].crystals=15;f.advance(100);assert.ok(f.latest(1).hold,'contagem nao iniciou');assert.equal(f.latest(1).hold.team,0);
 f.advance(10000);mine[0].crystals=14;f.advance(100);assert.equal(f.latest(1).hold,null,'contagem nao foi interrompida');
 mine[0].crystals=15;f.advance(100);f.advance(14000);assert.equal(f.match().phase,'playing');f.advance(1200);
 assert.equal(f.latest(1).phase,'finished');assert.equal(f.latest(1).winner,0);assert.equal(f.latest(1).reason,'hold');
 const res=f.results()[0];assert.equal(res.players.find(p=>p.team===0).outcome,'win');assert.equal(res.players.find(p=>p.team===1).outcome,'loss');
});

test('cristais aparecem na arena, sao coletados e contam para a equipe',()=>{
 const f=fixture(6);f.startMatch();f.advance(2500);const m=f.match();assert.ok(m.crystals.length>=1);
 const c=m.crystals[0],a=f.entry(1);a.x=c.x;a.y=c.y;f.advance(100);assert.equal(a.crystals,1);assert.equal(f.latest(1).crystals_team[a.team],1);
});

test('desconexao: jogador volta a ficar fora do modo, reconecta na janela e recupera a entidade',()=>{
 const f=fixture(6);f.startMatch();const e=f.entry(3);e.x=640;e.y=300;
 f.players.get(3).ws.readyState=3;f.players.delete(3);f.rc.disconnect(3);
 assert.equal(e.offline,true);
 const np=f.add(33);np.acc='acc3';np.id=33;f.players.set(33,np);
 f.advance(10000);f.request(33,'get');
 assert.equal(e.offline,false);assert.equal(e.pid,33);assert.equal(np.ctf,f.match().id);assert.equal(e.x,640);
 // quem nao volta e removido apos a janela
 f.players.get(4).ws.readyState=3;f.players.delete(4);f.rc.disconnect(4);f.advance(31000);
 assert.ok(!f.match().entries.has('acc4'));
});

test('AFK e removido; equipe sem jogadores perde por abandono',()=>{
 const f=fixture(2,{queue:{afk_ms:20000,min_per_team:1}});for(let i=1;i<=2;i++)f.request(i,'join',{mode:'collector',size:3});
 f.advance(100);f.advance(f.config.queue.fill_wait_ms+100);f.advance(f.config.queue.pick_ms);f.advance(f.config.queue.countdown_ms+50);
 const m=f.match();assert.ok(m,'partida parcial nao criada');
 f.advance(21000);assert.equal(m.phase==='finished'||!f.match(),true,'AFK nao foi tratado');
});

test('duas partidas simultaneas ficam isoladas',()=>{
 const f=fixture(12);for(let i=1;i<=12;i++)f.request(i,'join',{mode:'collector',size:3});f.advance(100);
 const ms=[...f.rc.inspect().matches.values()];assert.equal(ms.length,2);
 assert.notEqual(f.players.get(1).ctf,f.players.get(12).ctf);
 for(const m of ms)for(const e of m.entries.values())assert.equal(f.players.get(e.pid).ctf,m.id);
 const ids=new Set([...ms[0].entries.keys()]);for(const k of ms[1].entries.keys())assert.ok(!ids.has(k));
});

test('quatro supremas: energia, recarga, tempestade, prisao, tornado e fortaleza',()=>{
 for(const rune of ['ignis','glacius','zephyr','terra']){
  const f=fixture(6);f.startMatch();const m=f.match(),a=f.entry(1),enemy=f.entry(2);
  a.rune=rune;a.x=420;a.y=384;enemy.x=600;enemy.y=384;enemy.invUntil=0;
  for(const e of m.entries.values())if(e!==a&&e!==enemy){e.x=e.team===0?100:1100;e.y=60;}
  const cast=()=>f.request(1,'cast',{slot:'ultimate',ax:1,ay:0,energy:99999});
  cast();assert.equal(m.zones.length+m.barriers.length,0,'sem energia nao pode usar suprema');
  a.energy=100;cast();assert.equal(a.energy,0);assert.ok(a.cd.ultimate>f.t());
  const count=m.zones.length+m.barriers.length;assert.ok(count>0,rune);
  a.energy=100;cast();assert.equal(m.zones.length+m.barriers.length,count,'recarga ignorada');
  if(rune==='terra'){assert.equal(m.barriers.length,12);assert.equal(m.zones[0].kind,'fortress');}
  else{
   const zone=m.zones[0];enemy.x=zone.x-35;enemy.y=zone.y;
   const oldDist=Math.hypot(enemy.x-zone.x,enemy.y-zone.y);
   f.advance(550);assert.ok(enemy.hp<100,rune+' dano');
   if(rune==='glacius')assert.ok(enemy.lockUntil>f.t()&&enemy.lockKind==='ice');
   if(rune==='zephyr')assert.ok(enemy.lockUntil>f.t()&&enemy.lockKind==='wind');
  }
  f.advance(6500);assert.equal(m.zones.length+m.barriers.length,0,'efeito nao expirou');
 }
});
test('energia vem de dano efetivo/cristal; identidade interna nunca vai para resultados',()=>{
 const f=fixture(6);f.startMatch();const m=f.match(),a=f.entry(1),e=f.entry(2);
 a.x=400;a.y=384;e.x=450;e.y=384;e.hp=3;e.invUntil=0;a.rune='ignis';
 f.request(1,'cast',{slot:'basic',ax:1,ay:0});f.advance(300);assert.equal(a.energy,3);
 m.crystals.push({id:9999,x:a.x,y:a.y,n:2});f.advance(50);assert.equal(a.energy,19);
 assert.equal(f.latest(1).you.uid,undefined);a.crystals=15;f.advance(15200);
 const result=f.latest(1).results;assert.ok(result);assert.ok(result.players.every(p=>!('uid' in p)));
});
test('AFK: movimento zero nao prolonga a sessao',()=>{
 const f=fixture(6,{queue:{afk_ms:20000}});f.startMatch();
 for(let i=0;i<420;i++){const e=f.entry(1);if(!e)break;f.request(1,'move',{seq:i+1,dx:0,dy:0});f.advance(50);}
 assert.equal(f.players.get(1).ctf,null);
});
function startMode(mode,size=3,arena='floresta-perdida'){
 const f=fixture(size*2);f.config.modes[mode].arenas=[arena];
 for(let i=1;i<=size*2;i++)f.request(i,'join',{mode,size});
 f.advance(100);f.advance(f.config.queue.pick_ms);f.advance(f.config.queue.countdown_ms+50);
 assert.equal(f.match()?.phase,'playing');return f;
}
test('5v5 requires ten players, six arenas have valid spawn points and open crystal spots',()=>{
 const f=fixture(10);
 for(let i=1;i<=6;i++)f.request(i,'join',{mode:'collector',size:5});
 f.advance(20000);assert.equal(f.match(),undefined);
 for(let i=7;i<=10;i++)f.request(i,'join',{mode:'collector',size:5});
 assert.equal(f.match().entries.size,10);
 for(const [id,a] of Object.entries(f.config.arenas)){
  for(const p of [...a.spawns.flat(),...a.crystal_spots])assert.equal(create.isBlocked(id,p,f.config),false,id+' '+JSON.stringify(p));
 }
});
test('Rune Battle counts eliminations and wins at target',()=>{
 const f=startMode('rune_battle'),m=f.match(),a=f.entry(1),e=f.entry(2);
 m.score[0]=24;a.x=400;a.y=384;e.x=450;e.y=384;e.hp=1;e.invUntil=0;
 f.request(1,'cast',{slot:'basic',ax:1,ay:0});f.advance(500);
 assert.equal(m.winner,0);assert.equal(m.phase,'finished');assert.equal(m.score[0],25);
});
test('Payload contest and delivery; Portal Control capture, score and relocation',()=>{
 let f=startMode('payload'),m=f.match(),a=f.entry(1),e=f.entry(2),o=m.objective;
 a.x=o.x;a.y=o.y;e.x=o.x;e.y=o.y;f.advance(1000);assert.equal(o.progress,0);
 e.x=1100;e.y=50;f.advance(1000);assert.ok(o.progress>0);
 for(const p of m.entries.values())if(p!==a){p.x=100;p.y=60;}o.progress=.999;a.x=m.arena.w/2+.999*(m.arena.w/2-110);a.y=o.y;o.x=a.x;
 f.advance(100);assert.equal(m.winner,0);
 f=startMode('portal_control');m=f.match();a=f.entry(1);o=m.objective;const p=o.portals[0];
 a.x=p.x;a.y=p.y;f.advance(4000);assert.equal(p.owner,0);assert.ok(m.score[0]>0);
 const oldY=p.y;f.advance(31000);assert.notEqual(p.y,oldY);
 m.score[0]=150;f.advance(50);assert.equal(m.winner,0);
});
test('Guardian Clash energy pickup, guardian attack, win; Crown Clash possession and drop',()=>{
 let f=startMode('guardian_clash'),m=f.match(),a=f.entry(1),o=m.objective;
 f.advance(2500);const orb=o.orbs[0];assert.ok(orb);a.x=orb.x;a.y=orb.y;f.advance(50);
 assert.ok(o.guardians[0].power>0);a.x=o.guardians[1].x;a.y=o.guardians[1].y;
 o.guardians[1].hp=1;f.advance(500);assert.equal(m.winner,0);
 f=startMode('crown_clash');m=f.match();a=f.entry(1);o=m.objective;
 a.x=o.x;a.y=o.y;f.advance(1000);assert.equal(o.carrier,a.uid);assert.ok(m.score[0]>0);
 assert.equal(f.latest(1).objective.carrier,a.pid);
 f.request(1,'leave');assert.equal(o.carrier,null);
 const teammate=f.entry(3);teammate.x=o.x;teammate.y=o.y;f.advance(600);assert.equal(o.carrier,teammate.uid);
 m.score[0]=90;f.advance(50);assert.equal(m.winner,0);
});

test('special rework: frost protection, seismic damage, two hostile shadows and non-stacking blessing',()=>{
 const f=fixture(6);f.startMatch();const m=f.match(),a=f.entry(1),e=f.entry(2),ally=f.entry(3);
 m.arena.obstacles=[];for(const unit of m.entries.values()){unit.invUntil=0;unit.x=100;unit.y=100;}
 a.x=400;a.y=384;e.x=460;e.y=384;ally.x=410;ally.y=400;
 a.rune='glacius';e.rune='ignis';f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.ok(a.guardUntil>f.t());f.request(2,'cast',{slot:'basic',ax:-1,ay:0});f.advance(500);assert.equal(a.hp,93);
 a.rune='terra';a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});f.advance(800);
 assert.equal(e.hp,82);assert.ok(e.slowUntil>f.t());assert.equal(m.barriers.length,0);
 a.rune='umbra';a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});assert.equal(m.clones.length,2);assert.ok(m.clones.every(c=>c.hp===22&&c.ownerPid===1));
 const before=e.hp;f.advance(1800);assert.ok(e.hp<before);assert.ok(e.hp>=before-20);assert.equal(ally.hp,100);
 const clone=m.clones[0];clone.hp=1; e.x=clone.x+30;e.y=clone.y;e.cd.basic=0;f.request(2,'cast',{slot:'basic',ax:-1,ay:0});f.advance(200);assert.ok(m.clones.length<2);
 f.advance(5200);assert.ok(m.clones.length>0);for(const c of m.clones)c.hp=0;f.advance(50);assert.equal(m.clones.length,0);
 a.rune='lux';a.cd.special=0;a.x=400;a.y=384;ally.x=420;ally.y=384;ally.hp=50;e.x=480;e.y=384;e.hp=100;e.invUntil=0;
 f.request(1,'cast',{slot:'special',ax:1,ay:0});assert.equal(ally.hp,50);assert.ok(a.buffUntil>f.t()&&ally.buffUntil>f.t());assert.ok(!(e.buffUntil>f.t()));
 a.cd.basic=0;f.request(1,'cast',{slot:'basic',ax:1,ay:0});f.advance(500);assert.equal(e.hp,89);
 f.advance(5000);a.cd.basic=0;f.request(1,'cast',{slot:'basic',ax:1,ay:0});f.advance(500);assert.equal(e.hp,80);
 a.energy=100;f.request(1,'cast',{slot:'ultimate',ax:1,ay:0});f.advance(550);assert.ok(ally.hp>50);assert.ok(ally.invUntil<=f.t());
});
test('private Rune Clash room: password, invite, full teams, spectator, no coins, host control',()=>{
 const f=fixture(8),room=(id,op,extra={})=>f.request(id,op,{version:2,...extra});
 room(1,'create',{name:'Teste',mode:'crown_clash',size:3,duration:180,team:0,password:'secret'});
 const r=f.latest(1,'lobby').room;assert.ok(r.lock);assert.equal(r.mode,'crown_clash');
 room(2,'join',{room:r.id,team:1,password:'wrong'});assert.equal(f.latest(2,'error').op,'error');
 room(1,'invite',{name:'P2'});const inv=f.latest(2,'room_invite');assert.ok(inv);
 room(2,'invite_reply',{token:inv.token,accept:true});assert.equal(f.latest(2,'lobby').room.id,r.id);
 room(2,'start');assert.equal(f.match(),undefined);
 room(1,'start');assert.equal(f.match(),undefined);
 for(let i=3;i<=6;i++)room(i,'join',{room:r.id,team:i%2?0:1,password:'secret'});
 room(7,'watch',{room:r.id,password:'secret'});assert.equal(f.latest(7,'lobby').watching,r.id);
 room(1,'start');const m=f.match();assert.ok(m.private);assert.equal(m.mode,'crown_clash');assert.equal(m.duration,180000);assert.equal(m.entries.size,6);
 f.advance(f.config.queue.pick_ms+f.config.queue.countdown_ms+300);
 assert.equal(m.phase,'playing');assert.equal(f.latest(7,'watch').players.length,6);
 assert.equal(f.players.get(7).ctf,undefined);
 m.score[0]=90;f.advance(100);assert.equal(m.winner,0);
 assert.ok(m.results.players.every(r=>r.coins===0&&!r.coins_persisted));
 f.advance(9000);assert.equal(f.match(),undefined);assert.equal(f.players.get(1).ctf,null);
});
test('admin monitor and cancel enforce role and no rewards',()=>{
 const f=fixture(6);f.startMatch();const m=f.match();
 f.request(1,'admin_cancel',{match:m.id});assert.equal(f.latest(1,'error').code,'forbidden');assert.equal(m.phase,'playing');
 f.players.get(1).role=1;f.request(1,'admin_get');assert.equal(f.latest(1,'admin').matches.length,1);
 f.request(1,'admin_cancel',{match:m.id});assert.equal(m.phase,'finished');assert.equal(m.winner,-1);assert.ok(m.results.players.every(p=>p.coins===0));
});
test('ranked and casual queues separate when persistence explicitly available; abandonment no coins',()=>{
 let t=1000;const players=new Map(),config=structuredClone(CONFIG);
 config.ranked.enabled=true;config.queue.pick_ms=100;config.queue.countdown_ms=100;
 const progression={ready:true,record:async()=>[]};
 const rc=create({players,send:(ws,m)=>ws.log.push(m),authorized:()=>true,now:()=>t,config,progression});
 for(let i=1;i<=12;i++)players.set(i,{id:i,acc:'rank-'+i,nm:'P'+i,hp:100,hm:100,x:500,y:500,ok:true,rcProfile:{rating:900+i*100,equipped:''},ws:{readyState:1,log:[]}});
 for(let i=1;i<=12;i++)rc.handle(players.get(i),{op:'join',mode:'collector',size:3,ranked:i%2===0});
 assert.equal(rc.inspect().matches.size,2);assert.ok([...rc.inspect().matches.values()].some(m=>m.ranked));assert.ok([...rc.inspect().matches.values()].some(m=>!m.ranked));
 t+=100;rc.tick();t+=100;rc.tick();
 const m=[...rc.inspect().matches.values()].find(m=>m.ranked);assert.equal(m.phase,'playing');
 const leave=[...m.entries.values()].find(e=>e.team===0);
 rc.handle(players.get(leave.pid),{op:'leave'});assert.equal(m.departed.length,1);assert.ok(m.departed[0].abandoned);
 players.get(2).role=1;rc.handle(players.get(2),{op:'admin_cancel',match:m.id});
 assert.equal(m.results.players.find(r=>r.uid===leave.uid).coins,0);
});
test('Coliseum eligibility, original interior state and isolated practice targets',()=>{
 const f=fixture(1,{canEnterInterior:p=>p.ix===188600&&p.iy===82100});
 const p=f.players.get(1);p.in=1;p.ix=180000;p.iy=82000;
 f.request(1,'practice');assert.equal(f.latest(1,'error').code,'busy');
 p.ix=188600;p.iy=82100;p.il={x:p.ix,y:p.iy,f:'Down',r:{x:500,y:700}};
 const saved=structuredClone(p.il);
 f.request(1,'practice');const m=f.match();assert.ok(m.practice);assert.equal(m.entries.size,1);assert.equal(p.in,0);
 f.advance(f.config.queue.pick_ms+100);f.advance(f.config.queue.countdown_ms+100);assert.equal(m.phase,'playing');
 const a=f.entry(1),d=m.dummies[0];a.x=d.x-70;a.y=d.y;
 f.request(1,'cast',{slot:'basic',ax:1,ay:0});f.advance(500);assert.ok(d.hp<100);assert.ok(a.energy>0);
 f.request(1,'leave');assert.equal(p.in,1);assert.deepEqual(p.il,saved);assert.equal(p.ix,188600);assert.equal(p.hp,100);
});
test('solo bot duel: all six objectives, genuine bot movement and casting, no account or reward, clean return',()=>{
 for(const mode of Object.keys(CONFIG.modes)){
  const f=fixture(1),p=f.players.get(1),back={x:p.x,y:p.y,hp:p.hp};
  f.request(1,'bot_duel',{mode});const m=f.match();
  assert.equal(m.mode,mode);assert.equal(m.entries.size,2);assert.ok(m.private&&m.botDuel);assert.equal(f.players.size,1);
  const a=f.entry(1),bot=[...m.entries.values()].find(e=>e.bot);assert.equal(bot.team,1);assert.equal(f.latest().players.find(e=>e.bot).id,-1);
  f.request(1,'pick',{rune:'lux'});f.advance(600);f.advance(f.config.queue.countdown_ms+100);
  assert.equal(m.phase,'playing');const start={x:bot.x,y:bot.y};f.advance(1500);
  assert.ok(Math.hypot(bot.x-start.x,bot.y-start.y)>10,mode+' bot stuck');
  a.x=400;a.y=384;bot.x=560;bot.y=384;a.invUntil=0;bot.invUntil=0;f.advance(1000);
  assert.ok(bot.cd.basic>0,mode+' no attack');
  f.request(1,'leave');assert.equal(f.match(),undefined);assert.equal(f.rc.inspect().members.size,0);
  assert.deepEqual({x:p.x,y:p.y,hp:p.hp},back);assert.equal(f.results().length,0);
 }
});
test('bot duel disconnect and timeout do not leave orphan matches or persist results',()=>{
 const f=fixture(1);f.request(1,'bot_duel',{mode:'rune_battle'});f.request(1,'pick',{rune:'ignis'});f.advance(600+f.config.queue.countdown_ms+100);
 const m=f.match();m.ends=f.t()+50;f.advance(100);assert.equal(m.phase,'finished');assert.ok(m.results.players.every(r=>r.coins===0));assert.equal(f.results().length,0);
 f.advance(f.config.queue.results_ms+100);assert.equal(f.match(),undefined);
 f.request(1,'bot_duel',{mode:'collector'});f.rc.disconnect(1);f.players.delete(1);f.advance(f.config.queue.reconnect_ms+100);assert.equal(f.match(),undefined);
});
test('movement uses full configured speed through short packet gaps, newest input wins and stale input expires',()=>{
 const f=fixture(6);f.startMatch();const e=f.entry(1);
 e.x=400;e.y=384;const start=e.x;
 f.request(1,'move',{seq:1,dx:1,dy:0});f.advance(100);
 assert.ok(Math.abs(e.x-start-f.config.player.speed*.1)<.001);
 f.request(1,'move',{seq:2,dx:1,dy:0});
 f.request(1,'move',{seq:3,dx:0,dy:0});
 const stopped=e.x;f.advance(100);assert.equal(e.x,stopped);assert.equal(e.ack,3);
 f.request(1,'move',{seq:4,dx:1,dy:0});f.advance(350);
 assert.ok(Math.abs(e.x-stopped-f.config.player.speed*.15)<.001);
 const expired=e.x;f.advance(300);assert.equal(e.x,expired);
 f.request(1,'move',{seq:3,dx:1,dy:0});f.advance(100);assert.equal(e.x,expired);
});
test('normal Aetheria walk: 125 cardinal, 150 diagonal, same diagonal facing, server speed contract',()=>{
 const f=fixture(6);f.startMatch();const e=f.entry(1);
 e.x=400;e.y=384;f.request(1,'move',{seq:1,dx:1,dy:0});f.advance(100);
 assert.ok(Math.abs(e.x-412.5)<.001);
 const x=e.x,y=e.y;f.request(1,'move',{seq:2,dx:-1,dy:1});f.advance(100);
 assert.ok(Math.abs(Math.hypot(e.x-x,e.y-y)-15)<.001);
 assert.equal(e.face,2);
 const snap=f.latest();assert.equal(snap.movement.speed,125);assert.equal(snap.movement.diagonal,1.2);
 assert.equal(snap.players.find(p=>p.id===1).move_speed,125);
 assert.equal(snap.movement.profile,'zelda');
});
test('Zelda joystick: full speed in every direction, native facing snap, validated inputs',()=>{
 const f=fixture(6);f.startMatch();const e=f.entry(1);e.x=640;e.y=384;
 f.request(1,'move',{seq:1,dx:-Math.SQRT1_2,dy:Math.SQRT1_2,analog:true});f.advance(100);
 assert.ok(Math.abs(Math.hypot(e.x-640,e.y-384)-12.5)<1e-6);assert.equal(e.face,2);
 f.request(1,'move',{seq:2,dx:0.1/Math.hypot(0.1,1),dy:-1/Math.hypot(0.1,1),analog:true});f.advance(50);
 assert.equal(e.face,0);const before={x:e.x,y:e.y};
 f.request(1,'move',{seq:3,dx:Infinity,dy:0,analog:true});f.advance(50);
 assert.ok(Math.hypot(e.x-before.x,e.y-before.y)<=6.250001);
});
test('native forest uses the Zelda cell grid and keeps swimming tiles separate from solids',()=>{
 const arena=CONFIG.arenas['floresta-perdida'];assert.equal(arena.layout,'forest_native_v1');
 for(const rect of [...arena.obstacles,...arena.water]){
  for(const key of ['x','y','w','h'])assert.equal(rect[key]%8,0,`${key} must use the native 8-unit grid`);
  assert.ok(rect.w>0&&rect.h>0&&rect.x>=0&&rect.y>=0&&rect.x+rect.w<=arena.w&&rect.y+rect.h<=arena.h);
 }
 for(const wet of arena.water){
  const point={x:wet.x+wet.w/2,y:wet.y+wet.h/2};
  assert.equal(arena.obstacles.some(o=>point.x>=o.x&&point.x<o.x+o.w&&point.y>=o.y&&point.y<o.y+o.h),false);
 }
});
test('forest grid: swim areas are not solid, trees/fences/shrubs/stumps are solid; water walk is slower',()=>{
 const a=CONFIG.arenas['floresta-perdida'];assert.equal(a.layout,'forest_native_v1');assert.ok(a.water.length>0);
 assert.equal(create.isBlocked('floresta-perdida',{x:640,y:330}),false);
 const p={x:232,y:116};assert.ok(create.isWater('floresta-perdida',p));assert.equal(create.isBlocked('floresta-perdida',p),false);
 for(const pt of [{x:128,y:264},{x:392,y:255},{x:640,y:92}])assert.ok(create.isBlocked('floresta-perdida',pt),JSON.stringify(pt));
 const f=fixture(6);f.startMatch();const e=f.entry(1);e.x=p.x;e.y=p.y;f.request(1,'move',{seq:1,dx:1,dy:0});f.advance(100);assert.ok(Math.abs(e.x-p.x-9)<.001);
 assert.equal(f.latest().players.find(p=>p.id===1).swimming,true);
});

test('lightning dash damages each traversed enemy once, excludes allies and respects walls and cooldown',()=>{
 const f=fixture(6);f.startMatch();const m=f.match(),a=f.entry(1),e=f.entry(2),ally=f.entry(3),e2=f.entry(4),blocked=f.entry(6);
 m.arena.obstacles=[];for(const u of m.entries.values()){u.x=100;u.y=100;u.invUntil=0;}
 a.rune='zephyr';a.x=300;a.y=384;e.x=335;e.y=384;ally.x=350;ally.y=384;e2.x=390;e2.y=384;blocked.x=465;blocked.y=384;
 f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.equal(e.hp,92);assert.equal(e2.hp,92);assert.equal(ally.hp,100);assert.equal(blocked.hp,100);assert.equal(a.x,420);
 assert.equal(a.cd.special-f.t(),6000);
 const evt=(f.latest(1).events||[]).find(v=>v.k==='cast'&&v.id===a.pid)||m.events.find(v=>v.k==='cast'&&v.id===a.pid);assert.equal(evt.fromX,300);assert.equal(evt.x,420);
 f.request(1,'cast',{slot:'special',ax:-1,ay:0});assert.equal(e.hp,92);
 a.cd.special=0;a.x=300;a.y=384;m.arena.obstacles=[{x:345,y:340,w:20,h:100}];e2.x=390;
 f.request(1,'cast',{slot:'special',ax:1,ay:0});assert.equal(e2.hp,92);assert.ok(a.x<345);
});

test('special balance: persistent shadows, refill only missing units, five second buffs and larger fissure',()=>{
 const f=fixture(6);f.startMatch();const m=f.match(),a=f.entry(1),enemy=f.entry(2);
 m.arena.obstacles=[];for(const u of m.entries.values()){u.x=100;u.y=100;u.invUntil=0;}
 a.x=400;a.y=384;a.rune='umbra';
 f.request(1,'cast',{slot:'special',ax:1,ay:0});
 const first=m.clones.map(c=>c.id);assert.equal(first.length,2);
 f.advance(60000);assert.deepEqual(m.clones.map(c=>c.id),first);
 a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.deepEqual(m.clones.map(c=>c.id),first);assert.equal(a.cd.special,0);
 a.hp=0;a.respawnAt=0;f.advance(1000);assert.deepEqual(m.clones.map(c=>c.id),first);a.hp=100;
 m.clones[0].hp=0;f.advance(50);assert.equal(m.clones.length,1);
 m.clones[0].hp=12;a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.equal(m.clones.length,2);assert.equal(m.clones[0].id,first[1]);assert.equal(m.clones[0].hp,12);
 a.rune='glacius';a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.equal(a.guardUntil-f.t(),5000);
 a.rune='lux';a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.equal(a.buffUntil-f.t(),5000);
 a.rune='terra';a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.equal(m.zones.at(-1).slow.ms,2500);
 a.rune='ignis';a.cd.special=0;f.request(1,'cast',{slot:'special',ax:1,ay:0});
 assert.equal(m.zones.at(-1).r,68);
 f.request(1,'leave');assert.equal(m.clones.length,0);
});

test('six ultimate rework: healing only, continuous pull, closed fortress, meteor slow, freeze and electric pulses',()=>{
 for(const rune of ['ignis','glacius','zephyr','terra','umbra','lux']){
  const f=fixture(6);f.startMatch();const m=f.match(),a=f.entry(1),e=f.entry(2),ally=f.entry(3);
  m.arena.obstacles=[];for(const u of m.entries.values()){u.x=100;u.y=100;u.invUntil=0;}
  a.rune=rune;a.x=400;a.y=384;a.energy=100;
  f.request(1,'cast',{slot:'ultimate',ax:1,ay:0});
  const z=m.zones[0];assert.ok(z,rune);
  e.x=z.x+45;e.y=z.y;ally.x=z.x;ally.y=z.y;ally.hp=50;
  if(rune==='terra'){
   assert.equal(m.barriers.length,12);
   for(let i=0;i<12;i++){const b=m.barriers[i],n=m.barriers[(i+1)%12];assert.ok(Math.hypot(b.x-n.x,b.y-n.y)<b.r+n.r);}
   e.x=z.x+70;f.advance(300);assert.equal(e.hp,95);assert.equal(ally.hp,50);
  }else if(rune==='lux'){
   e.hp=50;f.advance(550);assert.equal(e.hp,50);assert.equal(ally.hp,58);assert.ok(ally.invUntil<=f.t());ally.x=z.x+200;f.advance(1000);assert.equal(ally.hp,58);
  }else if(rune==='umbra'){
   f.advance(200);assert.ok(e.x<z.x+30);f.advance(400);assert.equal(e.hp,93);
  }else{
   f.advance(550);
   if(rune==='ignis'){assert.equal(e.hp,86);assert.equal(e.slowMul,.65);assert.ok(e.slowUntil-f.t()>=1900);}
   if(rune==='glacius'){assert.equal(e.hp,94);assert.equal(e.lockKind,'ice');assert.ok(e.lockUntil-f.t()>=1900);const x=e.x;f.request(2,'move',{seq:1,dx:1,dy:0});f.advance(100);assert.equal(e.x,x);const cd=e.cd.basic;f.request(2,'cast',{slot:'basic',ax:1,ay:0});assert.equal(e.cd.basic,cd);}
   if(rune==='zephyr'){assert.equal(e.hp,93);assert.equal(e.lockKind,'wind');assert.ok(e.lockUntil>f.t());f.advance(400);assert.ok(e.lockUntil<=f.t());}
   assert.equal(ally.hp,50);
  }
 }
});
