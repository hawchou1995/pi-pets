"use strict";
const family = new Map([
  ['petdex.dev', ['petdex.dev','assets.petdex.dev']],
  ['assets.petdex.dev', ['assets.petdex.dev']],
  ['codex-pet.org', ['codex-pet.org','assets.codex-pet.org']],
  ['assets.codex-pet.org', ['assets.codex-pet.org']]
]);
async function fetchBytes(netFetch, raw, limit) {
  if(!Number.isSafeInteger(limit)||limit<=0||limit>8*1024*1024) throw Error('Invalid download limit');
  let url=new URL(raw); const allowed=family.get(url.hostname);
  for(let hop=0;hop<=3;hop++) {
    if(url.protocol!=='https:'||url.username||url.password||url.port||!allowed?.includes(url.hostname)) throw Error('Unapproved download destination');
    const headers=url.hostname==='assets.petdex.dev'?{Referer:'https://petdex.dev/'}:{};
    const r=await netFetch({url:url.href,method:'GET',headers,responseType:'base64',maxResponseBytes:limit,timeoutMs:18000,redirect:'manual'});
    if([301,302,303,307,308].includes(r.status)&&r.headers?.location){url=new URL(r.headers.location,url);continue;}
    if(r.status<200||r.status>=300) throw Error(`Download: HTTP ${r.status}`);
    if(typeof r.bodyBase64!=='string'||r.bodyBase64.length>4*Math.ceil(limit/3)) throw Error('Invalid download');
    const bytes=Buffer.from(r.bodyBase64,'base64');if(bytes.length>limit) throw Error('Download too large');return bytes;
  }
  throw Error('Too many redirects');
}
module.exports={fetchBytes};
