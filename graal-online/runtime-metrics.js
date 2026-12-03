'use strict';
const {monitorEventLoopDelay}=require('node:perf_hooks');
function start({players,clients,pool,intervalMs=Number(process.env.AETHERIA_METRICS_INTERVAL_MS||0),log=console.log}={}){
 if(!Number.isSafeInteger(intervalMs)||intervalMs<1000||intervalMs>300000)return ()=>{};
 const histogram=monitorEventLoopDelay({resolution:20});histogram.enable();
 let last=process.cpuUsage(),at=process.hrtime.bigint();
 const timer=setInterval(()=>{
  const t=process.hrtime.bigint(),cpu=process.cpuUsage(last),elapsed=Number(t-at)/1000;last=process.cpuUsage();at=t;
  const mem=process.memoryUsage();let buffered=0,maxBuffered=0,open=0;
  for(const c of clients){if(c.readyState===1)open++;const n=c.bufferedAmount||0;buffered+=n;maxBuffered=Math.max(maxBuffered,n);}
  const m={players:players.size,open,buffered,maxBuffered,rssMB:Math.round(mem.rss/1048576),heapMB:Math.round(mem.heapUsed/1048576),eventLoopP95Ms:Number((histogram.percentile(95)/1e6).toFixed(1)),cpuOneCorePct:Number(((cpu.user+cpu.system)/Math.max(1,elapsed)*100).toFixed(1)),dbTotal:pool.totalCount,dbIdle:pool.idleCount,dbWaiting:pool.waitingCount};
  histogram.reset();log('[runtime-metrics] '+JSON.stringify(m));
 },intervalMs);timer.unref();
 return ()=>{clearInterval(timer);histogram.disable();};
}
module.exports={start};