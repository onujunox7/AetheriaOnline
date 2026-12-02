'use strict';
const {createHash}=require('node:crypto');
module.exports=function compactEconomyResult(result,knownTag){
 const state=result?.state;
 if(!state||!state.looks||typeof state.looks!=='object')return result;
 const tag=createHash('sha256').update(JSON.stringify(state.looks)).digest('hex');
 if(knownTag!==tag)return {...result,looks_etag:tag};
 const {looks,...rest}=state;
 return {...result,state:rest,looks_etag:tag,looks_unchanged:true};
};
