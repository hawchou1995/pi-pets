// Test adapter: use PI's unmodified plugin child. Upstream host services and
// turn events are fixtures; the regular plugin IPC, filesystem, and panel are real.
'use strict';
const {fork}=require('node:child_process'), rl=require('node:readline'), path=require('node:path'), fs=require('node:fs');
const entry=process.env.PI_PETS_HOST_JS, data=process.argv[2], root=path.resolve(__dirname,'../package');
const manifest=require('../package/manifest.json');
if(!entry||!data)throw Error('Set PI_PETS_HOST_JS and pass a temporary data directory');
const child=fork(entry,[],{stdio:['ignore','ignore','inherit','ipc'],env:{SystemRoot:process.env.SystemRoot||'',PATH:process.env.PATH}});
// Single source of truth for the host session title: the panel must surface this title, never the
// raw user prompt, so the integration test reads it back through fixture.session instead of hardcoding it.
const sessionTitle='季度对账复盘';
let seq=0;const pending=new Map();let items=[];
function request(body){return new Promise((resolve,reject)=>{const id=`test-${++seq}`;pending.set(id,{resolve,reject});child.send({...body,id});});}
async function serve(api,args){switch(api){
case 'plugin.getDataPath': return data;
case 'commands.register': case 'commands.unregister': case 'ui.openPanel': return true;
case 'session.get':{const sid=(args&&args[0]&&args[0].sessionId)||'sample';return {sessionId:sid,title:sessionTitle};}
case 'session.listMessages':return {items:[...items].reverse()};
case 'net.fetch':{const r=args[0];if(!manifest.net.domains.includes(new URL(r.url).hostname))throw Error('Undeclared host');const res=await fetch(r.url,{redirect:r.redirect,headers:r.headers,signal:AbortSignal.timeout(r.timeoutMs)});const chunks=[];let size=0;for await(const b of res.body||[]){if((size+=b.length)>r.maxResponseBytes)throw Error('size');chunks.push(b);}return {status:res.status,headers:Object.fromEntries(res.headers),bodyBase64:Buffer.concat(chunks).toString('base64')};}
default:throw Error(`Missing fixture ${api}`);}}
child.on('message',async m=>{if(m.t==='res'){const q=pending.get(m.id);pending.delete(m.id);if(q)(m.ok?q.resolve:q.reject)(m.ok?m.value:new Error(m.error?.message));}else if(m.t==='call'){try{child.send({t:'res',id:m.id,ok:true,value:await serve(m.api,m.args)});}catch(e){child.send({t:'res',id:m.id,ok:false,error:{message:e.message}});}}});
const panel=(channel,payload)=>request({t:'call',method:'panel.invoke',payload:{channel,payload}});
(async()=>{await request({t:'init',pluginId:manifest.id,pluginPath:root,main:manifest.main,manifest});console.log(JSON.stringify({ready:true}));
for await(const line of rl.createInterface({input:process.stdin})){try{const {channel,payload}=JSON.parse(line);let result;
if(channel==='shutdown'){await request({t:'call',method:'lifecycle.unload'});console.log(JSON.stringify({ok:true}));break;}
if(channel==='fixture.rows'){for(const row of payload.rows||[])items.push(row);result=items.length;}
else if(channel==='fixture.event'){const {event,record,...eventData}=payload;if(record)items.push(record);child.send({t:'event',event,args:[eventData]});result=true;}
else if(channel==='app.getAppearance'){result={locale:'zh-CN'};}else if(channel==='fixture.session'){result={sessionId:'sample',title:sessionTitle};}else result=await panel(channel,payload);
console.log(JSON.stringify({ok:true,result}));}catch(e){console.log(JSON.stringify({ok:false,error:e.message}));}}})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>child.kill());
