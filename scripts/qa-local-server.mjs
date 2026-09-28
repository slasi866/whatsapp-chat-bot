// Isolated local integration server: real app routes + SQLite, fake external services.
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { build } from 'esbuild';
import { createDatabase } from '../test/db-harness.mjs';
await build({ entryPoints: ['src/index.ts'], bundle: true, platform: 'node', format: 'esm', outfile: '.wrangler/qa-worker.mjs' });
const worker = (await import('../.wrangler/qa-worker.mjs')).default;
const DB = createDatabase();
const kv = new Map(), vectors = new Map();
const env = {
  DB, ADMIN_API_KEY: 'qa-local-admin', ENCRYPTION_KEY: btoa('a'.repeat(32)),
  META_APP_SECRET:'qa', META_VERIFY_TOKEN:'qa', GRAPH_API_VERSION:'v23.0',
  DEFAULT_MODEL:'pesat-flash', LLM_BASE_URL:'https://model.qa/v1', LLM_API_KEY:'qa', EMBEDDING_MODEL:'qa', BUILD_VERSION:'qa-local',
  CACHE: { get:async(k,type)=>type==='json'?JSON.parse(kv.get(k)??'null'):kv.get(k),put:async(k,v)=>{kv.set(k,v);},delete:async(k)=>{kv.delete(k);} },
  AI: { run:async(_model,body)=>({data:body.text.map(()=>[1,0])}) },
  VECTORIZE: { upsert:async(rows)=>{for(const r of rows)vectors.set(r.id,r);},getByIds:async(ids)=>ids.flatMap(id=>vectors.has(id)?[vectors.get(id)]:[]),deleteByIds:async(ids)=>{for(const id of ids)vectors.delete(id);},query:async()=>({matches:[...vectors.keys()].map(id=>({id,score:0.9}))}) },
  INBOUND: { send:async()=>{} },
};
globalThis.fetch = async(url,init) => {
  if(String(url).includes('graph.facebook.com')) return Response.json({messages:[{id:crypto.randomUUID()}],id:'12345',display_phone_number:'+620000'});
  const body=JSON.parse(init.body); const lead=JSON.stringify(body.messages).includes('Nama saya Budi');
  return Response.json({choices:[{message:{content:'',tool_calls:[{id:'call',type:'function',function:{name:lead?'capture_lead':'escalate_to_human',arguments:JSON.stringify(lead?{name:'Budi',interest:'Alpha'}:{reason:'Customer requested agent'})}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:10,completion_tokens:5}});
};
const appRequest=async(path,method='GET',body)=>worker.fetch(new Request('http://localhost'+path,{method,headers:{Authorization:'Bearer qa-local-admin','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}),env,{});
const creation=await(await appRequest('/api/tenants','POST',{name:'QA Local Shop',slug:'qa-local',persona:'',wa_phone_number_id:'123456789',wa_access_token:'qa-token'})).json();
const tid=creation.tenant.id;const now=Math.floor(Date.now()/1000);
for(let i=0;i<120;i++) {
  const id='c'+i; DB.sqlite.prepare('INSERT INTO conversations (id,tenant_id,contact_wa_id,contact_name,status,last_inbound_at,last_message_at,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id,tid,'6280000'+String(i).padStart(4,'0'),'Contact '+String(i).padStart(3,'0'),i%2?'human':'bot',i===119?now-90000:now,now-i,now-i);
  for(let j=0;j<(i<2?205:1);j++)DB.sqlite.prepare('INSERT INTO messages (id,conversation_id,tenant_id,role,content,created_at) VALUES (?,?,?,?,?,?)')
    .run(`${id}-m${j}`,id,tid,'user',`${id} message ${j}`,now-205+j);
}
for(let i=0;i<75;i++)DB.sqlite.prepare('INSERT INTO leads (id,tenant_id,conversation_id,name,phone,interest,created_at) VALUES (?,?,?,?,?,?,?)')
  .run('l'+i,tid,'c'+i,'Lead '+String(i).padStart(3,'0'),'6280000'+i,'Alpha',now-i);
const publicRoot=resolve('public');
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://127.0.0.1');
    if(url.pathname==='/qa-fixture'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({tenantId:tid,key:'qa-local-admin'}));return;}
    if(url.pathname.startsWith('/api/')||url.pathname==='/health'){
      const chunks=[];for await(const chunk of req)chunks.push(chunk);
      const body=Buffer.concat(chunks);const response=await worker.fetch(new Request(url,{method:req.method,headers:req.headers,...(body.length?{body}:{} )}),env,{});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    let file=resolve(publicRoot,'.'+decodeURIComponent(url.pathname));
    if(!file.startsWith(publicRoot)) {res.writeHead(404);res.end();return;}
    if(existsSync(file)&&statSync(file).isDirectory())file=resolve(file,'index.html');
    if(!existsSync(file)){res.writeHead(404);res.end();return;}
    res.setHeader('Content-Type',({'.html':'text/html','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.json':'application/json','.woff2':'font/woff2'})[extname(file)]??'application/octet-stream');res.end(readFileSync(file));
  }catch(error){console.error(error);res.writeHead(500);res.end(JSON.stringify({error:String(error)}));}
});
server.listen(8790,'127.0.0.1',()=>console.log('QA integration server http://127.0.0.1:8790 (isolated fixtures)'));
