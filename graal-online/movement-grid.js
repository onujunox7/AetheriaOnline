'use strict';
// The grid only narrows candidate lists. The original visibility predicate
// remains authoritative, including sports, spectators and cross-space rules.
function create(rows,ordinary,cell=1536){
 const cells=new Map(),special=[];
 for(const row of rows){
  const p=row[0],x=p.in?p.ix:p.x,y=p.in?p.iy:p.y;
  if(!ordinary(p)||!Number.isFinite(x)||!Number.isFinite(y)){special.push(row);continue;}
  const key=(p.in?1:0)+':'+Math.floor(x/cell)+':'+Math.floor(y/cell);
  let bucket=cells.get(key);if(!bucket)cells.set(key,bucket=[]);bucket.push(row);
 }
 return q=>{
  const x=q.in?q.ix:q.x,y=q.in?q.iy:q.y;
  if(!q.nearbyUpdates||!ordinary(q)||!Number.isFinite(x)||!Number.isFinite(y))return rows;
  const cx=Math.floor(x/cell),cy=Math.floor(y/cell),prefix=(q.in?1:0)+':',out=special.slice();
  for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){const b=cells.get(prefix+(cx+dx)+':'+(cy+dy));if(b)for(const row of b)out.push(row);}
  return out;
 };
}
module.exports={create};