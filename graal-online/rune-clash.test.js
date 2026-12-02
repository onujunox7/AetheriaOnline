'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const create=require('./rune-clash');
const CONFIG=structuredClone(create.CONFIG);

function fixture(count=6,overrides={}){
 let t=1000;const players=new Map(),inbox=new Map();let results=[];
 const config=structuredClone(CONFIG);Object.assign(config.queue,{afk_ms:1e9},overrides.queue||{}); // AFK desligado por padrao: os testes nao enviam movimento
 const send=(ws,m)=>ws.log.push(m);
 const rc=create({players,send,authorized:()=>true,now:()=>t,rng:()=>0.5,config,onResult:r=>results.push(r),identity:p=>p.acc});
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
 f.request(1,'pick',{rune:'glacius'});f.request(2,'pick',{rune:'umbra'});
 assert.equal(f.entry(1).rune,'glacius');assert.notEqual(f.entry(2).rune,'umbra','runa desativada nao pode ser escolhida');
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
 f.request(1,'join',{mode:'rune_battle'});assert.equal(f.latest(1,'error').code,'mode_disabled');
 f.request(1,'join',{mode:'collector',size:4});assert.equal(f.latest(1,'error').code,'bad_size');
 f.request(1,'join',{mode:'collector',size:3,ranked:true});assert.equal(f.latest(1,'error').code,'ranked_unavailable');
 f.request(1,'join',{mode:'collector',size:3});f.request(1,'join',{mode:'collector',size:3});assert.equal(f.rc.inspect().queue.size,1);
 f.request(1,'leave');assert.equal(f.rc.inspect().queue.size,0);assert.equal(f.players.get(1).ctfQueued,false);
 f.players.get(2).in=true;f.request(2,'join',{mode:'collector',size:3});assert.equal(f.latest(2,'error').code,'busy');
});

test('movimento e do servidor: limites, obstaculos, replay e coordenadas forjadas',()=>{
 const f=fixture(6);f.startMatch();const e=f.entry(1);
 const obstacle=f.config.arenas['floresta-perdida'].obstacles[0];
 e.x=obstacle.x-14;e.y=obstacle.y+30;
 for(let i=0;i<30;i++)f.step(1,1,0);
 assert.ok(e.x<=obstacle.x-f.config.player.radius+.01,'atravessou obstaculo');
 const x=e.x;f.request(1,'move',{seq:1,dx:1,dy:0,x:99999,y:99999});f.advance(50);assert.equal(e.x,x);
 f.request(1,'move',{seq:9999,dx:Infinity,dy:0});f.advance(50);assert.equal(e.x,x);
 for(let i=0;i<400;i++)f.step(1,0,-1);assert.ok(e.y>=f.config.player.radius);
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
 // parede de pedra
 a.rune='terra';a.cd.special=0;ally.x=100;ally.y=100;enemy.x=420;enemy.y=384;enemy.invUntil=0;a.x=300;a.y=384;
 f.request(1,'cast',{slot:'special',ax:1,ay:0});f.advance(50);assert.ok(f.match().barriers.length>=1);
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
 const f=fixture(2,{queue:{afk_ms:20000}});for(let i=1;i<=2;i++)f.request(i,'join',{mode:'collector',size:3});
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
