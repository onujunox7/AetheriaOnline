'use strict';
const SQL='INSERT INTO graal_accounts (discord_id,name,avatar,created_at,last_seen,data,pid,pid_code) VALUES ';
const CONFLICT=' ON CONFLICT (discord_id) DO UPDATE SET name=EXCLUDED.name, avatar=EXCLUDED.avatar, last_seen=EXCLUDED.last_seen, data=EXCLUDED.data, pid=COALESCE(graal_accounts.pid, EXCLUDED.pid), pid_code=COALESCE(graal_accounts.pid_code, EXCLUDED.pid_code)';
async function write(pool,rows){
 const results=[];
 for(let start=0;start<rows.length;start+=16){
  const chunk=rows.slice(start,start+16);
  const placeholders=chunk.map((_,i)=>'('+Array.from({length:8},(_,j)=>'$'+(i*8+j+1)+(j===5?'::jsonb':'')).join(',')+')').join(',');
  try{await pool.query(SQL+placeholders+CONFLICT,chunk.flat());for(const row of chunk)results.push({id:row[0]});}
  catch(error){
   if(chunk.length===1){results.push({id:chunk[0][0],error});continue;}
   for(const row of chunk){
    try{await pool.query(SQL+'($1,$2,$3,$4,$5,$6::jsonb,$7,$8)'+CONFLICT,row);results.push({id:row[0]});}
    catch(error){results.push({id:row[0],error});}
   }
  }
 }
 return results;
}
module.exports={write};