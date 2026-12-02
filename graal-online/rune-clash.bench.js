'use strict';
const {performance}=require('node:perf_hooks');
const create=require('./rune-clash');
const config=structuredClone(create.CONFIG);
Object.assign(config.queue,{pick_ms:100,countdown_ms:100,afk_ms:1e9});
let t=100000,bytes=0,packets=0;
const players=new Map();
for(let i=1;i<=60;i++)players.set(i,{id:i,acc:'bench-'+i,nm:'P'+i,ok:1,x:6500,y:17000,hp:100,hm:100,ws:{readyState:1}});
const rc=create({players,send:(ws,m)=>{bytes+=Buffer.byteLength(JSON.stringify(m));packets++},authorized:()=>true,config,now:()=>t});
for(const p of players.values())rc.handle(p,{op:'join',mode:'collector',size:3});
for(let i=0;i<8;i++){t+=50;rc.tick()}
if(rc.inspect().matches.size!==10)throw Error('Expected ten matches');
const before=process.memoryUsage(),cpu=process.cpuUsage();
bytes=0;packets=0;
const samples=[],start=performance.now();
for(let i=1;i<=1200;i++){
 const then=performance.now();t+=50;
 for(const p of players.values()){
  rc.handle(p,{op:'move',seq:i,dx:Math.cos(i*.1+p.id),dy:Math.sin(i*.1+p.id)});
  if(i%20===0)rc.handle(p,{op:'cast',slot:'basic',ax:1,ay:0});
  if(i%180===0)rc.handle(p,{op:'cast',slot:'special',ax:1,ay:0});
 }
 rc.tick();samples.push(performance.now()-then);
}
const duration=performance.now()-start,used=process.cpuUsage(cpu),after=process.memoryUsage();samples.sort((a,b)=>a-b);
console.log(JSON.stringify({matches:rc.inspect().matches.size,players:60,simulated_seconds:60,ticks:samples.length,wall_ms:+duration.toFixed(2),tick_p50_ms:+samples[599].toFixed(3),tick_p95_ms:+samples[1139].toFixed(3),tick_max_ms:+samples.at(-1).toFixed(3),cpu_ms:+((used.user+used.system)/1000).toFixed(2),rss_before_mb:+(before.rss/1048576).toFixed(2),rss_after_mb:+(after.rss/1048576).toFixed(2),heap_before_mb:+(before.heapUsed/1048576).toFixed(2),heap_after_mb:+(after.heapUsed/1048576).toFixed(2),packets,payload_bytes:bytes,avg_payload_bytes:Math.round(bytes/packets)}));