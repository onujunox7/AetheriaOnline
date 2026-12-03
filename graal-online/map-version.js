'use strict';
const VERSION=/^[a-f0-9]{64}$/;
function create({mode='off',version,send,log=console.warn}={}){
 if(!['off','audit','enforce'].includes(mode))throw Error('Invalid MAP_VERSION_MODE');
 if(mode!=='off'&&!VERSION.test(version||''))throw Error('Map version manifest missing; regenerate collision export');
 const active=mode!=='off';
 const enforce=mode==='enforce';
 function matches(value){return typeof value==='string'&&VERSION.test(value)&&value===version;}
 function reject(ws){
  send(ws,{t:'kick',code:'map_version',r:'Seu mapa está desatualizado. Atualize o jogo completo para entrar no servidor.',required_map:version});
  setTimeout(()=>{if(ws.readyState===1)ws.close(1008,'map version mismatch');},150).unref();
  return false;
 }
 function acceptConnection(ws,req){
  if(!active)return true;
  const params=new URL(req.url||'/','http://localhost').searchParams;
  const values=params.getAll('map_version');
  const ok=values.length===1&&matches(values[0]);
  if(!ok){
   log('[map-version] '+(enforce?'rejected':'audit')+' '+(values.length?'mismatch':'missing'));
   if(enforce)return reject(ws);
  }
  return true;
 }
 function acceptPacket(p,m){
  if(!active)return true;
  if(p.mapVersionRejected)return false;
  if(m.t==='hi'){
   if(matches(m.map_version)){p.mapVersionReady=true;return true;}
   if(!enforce)return true;
   p.mapVersionRejected=true;
   return reject(p.ws);
  }
  if(!enforce||p.mapVersionReady)return true;
  // A valid URL alone is not enough to send gameplay/economy/admin packets.
  p.mapVersionRejected=true;
  return reject(p.ws);
 }
 return {active,enforce,version,acceptConnection,acceptPacket};
}
module.exports={create};
