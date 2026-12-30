import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Test-only Node SQLite bridge; production remains Workers-only.
import { createDatabase } from './db-harness.mjs';
import type { Env, Tenant, InboundJob } from '../src/types';
import worker from '../src/index';
import { encryptSecret } from '../src/lib/crypto';
import { storeInboundJob, enqueueJob, processInboundJob, recoverJobs } from '../src/lib/jobs';
import { getOrCreateConversation, appendMessage, reloadConversation, setConversationStatus } from '../src/lib/conversations';
import { claimMessageQuota, getDailyUsage } from '../src/lib/usage';
import { ingestDocument, finalizeDocuments, retrieve } from '../src/lib/rag';
import { dispatchJobOutbox, queueReply, recordReceipt } from '../src/lib/outbox';
import { getTenantById, resolveLlmConfig } from '../src/lib/tenants';
import { captureLead, contextualQuery } from '../src/handlers/message';
import { checkMoneyClaims } from '../src/lib/guardrail';

let db: ReturnType<typeof createDatabase>;
let env: Env;
let tenant: Tenant;
let vectors: Map<string, { id: string; values: number[] }>;
const now = () => Math.floor(Date.now() / 1000);
async function request(path: string, method = 'GET', body?: unknown) {
  return worker.fetch(new Request(`https://qa.test${path}`, { method, headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }), env, {} as ExecutionContext);
}
beforeEach(async () => {
  db = createDatabase(); vectors = new Map();
  const kv = new Map<string,string>();
  env = { DB: db, ENCRYPTION_KEY: btoa('a'.repeat(32)), ADMIN_API_KEY: 'admin', META_APP_SECRET: 'test', META_VERIFY_TOKEN: 'test',
    GRAPH_API_VERSION: 'v23.0', LLM_BASE_URL: 'https://model.test', DEFAULT_MODEL: 'pesat-flash', LLM_API_KEY: 'fixture', EMBEDDING_MODEL: 'fixture',
    CACHE: { get: async (key: string, type: string) => type === 'json' ? JSON.parse(kv.get(key) ?? 'null') : kv.get(key), put: async (key: string,value:string) => {kv.set(key,value);}, delete: async(key:string)=>{kv.delete(key);} },
    AI: { run: vi.fn(async (_model, input) => ({ data: input.text.map(() => [1,0]) })) },
    VECTORIZE: { upsert: vi.fn(async (rows) => { for(const row of rows) vectors.set(row.id,row); }), getByIds: vi.fn(async(ids: string[])=>ids.flatMap((id)=>vectors.has(id)?[vectors.get(id)]:[])), deleteByIds: vi.fn(async(ids)=>{for(const id of ids)vectors.delete(id);}), query: vi.fn(async()=>({matches:[...vectors.keys()].map((id)=>({id,score:0.9}))})) },
    INBOUND: { send: vi.fn(async()=>{}) },
  } as unknown as Env;
  const result = await request('/api/tenants','POST',{ name:'QA',slug:'qa',wa_phone_number_id:'123456789',wa_access_token:'fake',persona:'' });
  expect(result.status).toBe(201); tenant=(await result.json() as {tenant:Tenant}).tenant;
  tenant=(await getTenantById(env,tenant.id))!;
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({messages:[{id:`out-${crypto.randomUUID()}`}]})));
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();db.sqlite.close();});
function job(id='incoming'):InboundJob{return {tenantId:tenant.id,phoneNumberId:'123456789',waMessageId:id,from:'62811111111',contactName:'Budi',text:'Halo',timestamp:now()};}
async function webhook(value: unknown) {
 const raw=JSON.stringify({entry:[{changes:[{value:{metadata:{phone_number_id:'123456789'},...value as object}}]}]});
 const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.META_APP_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const signature=[...new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(raw)))].map((n)=>n.toString(16).padStart(2,'0')).join('');
 return worker.fetch(new Request('https://qa.test/webhook/whatsapp',{method:'POST',headers:{'x-hub-signature-256':`sha256=${signature}`},body:raw}),env,{} as ExecutionContext);
}

describe('beta functional integration with real SQLite',()=>{
 it('migration and blank persona save, name/phone validation, plan defaults',async()=>{
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{persona:'',name:'Updated'})).status).toBe(200);
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{name:''})).status).toBe(400);
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{wa_phone_number_id:'abc'})).status).toBe(400);
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{escalation_number:'abc'})).status).toBe(400);
  const result=await request(`/api/tenants/${tenant.id}`,'PATCH',{plan:'scale'});
  expect((await result.json() as {tenant:Tenant}).tenant.monthly_quota).toBe(25000);
 });
 it('durably retains payload when enqueue fails, then recovers without dropping it',async()=>{
  expect(await storeInboundJob(env,job())).toBe(true);
  vi.mocked(env.INBOUND.send).mockRejectedValueOnce(new Error('queue down'));
  await expect(enqueueJob(env,job())).rejects.toThrow();
  expect(await storeInboundJob(env,job())).toBe(true);
  await enqueueJob(env,job()); await processInboundJob(env,job()); await processInboundJob(env,job());
  expect(db.sqlite.prepare('SELECT status FROM inbound_jobs').get().status).toBe('done');
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM messages WHERE role='user'").get().n).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
 });
 it('quota is idempotent and never exceeds allowance',async()=>{
  tenant.monthly_quota=1;
  expect(await claimMessageQuota(env,tenant,'a')).toEqual({allowed:true,used:1});
  expect(await claimMessageQuota(env,tenant,'a')).toEqual({allowed:true,used:1});
  expect(await claimMessageQuota(env,tenant,'b')).toEqual({allowed:false,used:1});
 });
 it('incoming replay does not extend original timestamp',async()=>{
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Budi');
  await appendMessage(env,conv,{role:'user',content:'old',waMessageId:'same',occurredAt:now()-90000});
  await appendMessage(env,conv,{role:'user',content:'old',waMessageId:'same',occurredAt:now()});
  expect((await reloadConversation(env,conv.id)).last_inbound_at).toBeLessThan(now()-86400);
 });
 it('failed indexing retries instead of false deduplication; replacement switches only when visible',async()=>{
  vi.mocked(env.AI.run).mockRejectedValueOnce(new Error('embedding down'));
  await expect(ingestDocument(env,tenant.id,'Prices','Alpha harga Rp 100.000',null)).rejects.toThrow();
  expect(db.sqlite.prepare('SELECT status FROM documents').get().status).toBe('failed');
  const doc=await ingestDocument(env,tenant.id,'Prices','Alpha harga Rp 100.000',null);
  expect(doc.deduplicated).toBe(false);
  db.sqlite.exec('UPDATE documents SET indexed_at=1');await finalizeDocuments(env,tenant.id);
  expect((await retrieve(env,tenant.id,'Alpha'))[0]?.text).toContain('100.000');
  const replacement=await ingestDocument(env,tenant.id,'Prices','Alpha harga Rp 200.000',null,doc.documentId);
  expect((await retrieve(env,tenant.id,'Alpha')).map((r)=>r.text)).toEqual(['Alpha harga Rp 100.000']);
  db.sqlite.exec('UPDATE documents SET indexed_at=1');await finalizeDocuments(env,tenant.id);
  expect((await retrieve(env,tenant.id,'Alpha')).map((r)=>r.text)).toEqual(['Alpha harga Rp 200.000']);
  expect(replacement.status).toBe('indexing');
 });
 it('takeover cancels a pending bot reply',async()=>{
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Budi');
  await appendMessage(env,conv,{role:'user',content:'Hi',occurredAt:now()});
  const current=await reloadConversation(env,conv.id);
  await queueReply(env,tenant,current,'response','Hello',{jobId:'x'});
  await setConversationStatus(env,conv.id,'human');await dispatchJobOutbox(env,tenant,'x');
  expect(fetch).not.toHaveBeenCalled(); expect(db.sqlite.prepare('SELECT status FROM outbound_messages').get().status).toBe('cancelled');
 });
 it('unknown delivery is visible and never blindly resent',async()=>{
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Budi'); await appendMessage(env,conv,{role:'user',content:'Hi'});
  const current=await reloadConversation(env,conv.id); await queueReply(env,tenant,current,'response','Hello',{jobId:'x'});
  vi.mocked(fetch).mockRejectedValue(new Error('network timeout'));await dispatchJobOutbox(env,tenant,'x');await dispatchJobOutbox(env,tenant,'x');
  expect(fetch).toHaveBeenCalledTimes(1);expect(db.sqlite.prepare("SELECT delivery_status FROM messages WHERE role='assistant'").get().delivery_status).toBe('unknown');
 });
 it('handover response survives queue replay and delivery receipts update transcript',async()=>{
  const media={...job(),mediaType:'image',text:'[image]'}; await storeInboundJob(env,media); await processInboundJob(env,media); await processInboundJob(env,media);
  expect(db.sqlite.prepare('SELECT status FROM conversations').get().status).toBe('human');
  const out=db.sqlite.prepare('SELECT wa_message_id FROM outbound_messages WHERE notification=0').get();
  await recordReceipt(env,tenant.id,out.wa_message_id,'read',now(),null);
  await recordReceipt(env,tenant.id,out.wa_message_id,'sent',now()-1,null);
  expect(db.sqlite.prepare("SELECT delivery_status FROM messages WHERE role='assistant'").get().delivery_status).toBe('read');
  expect(fetch).toHaveBeenCalledTimes(1);
 });
 it('agent send endpoint is idempotent and requires takeover',async()=>{
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Budi');await appendMessage(env,conv,{role:'user',content:'Hi'});
  const path=`/api/tenants/${tenant.id}/conversations/${conv.id}/send`;const body={text:'Reply',request_id:'test-request-123'};
  expect((await request(path,'POST',body)).status).toBe(409);await setConversationStatus(env,conv.id,'human');
  expect((await request(path,'POST',body)).status).toBe(200);expect((await request(path,'POST',body)).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(1);expect((await request(path,'POST',{...body,text:'Different'})).status).toBe(409);
 });
 it('lead capture updates rather than duplicating',async()=>{
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Budi');
  const call={id:'call',type:'function' as const,function:{name:'capture_lead',arguments:JSON.stringify({name:'Budi',interest:'Alpha'})}};
  await Promise.all([captureLead(env,tenant,conv,call),captureLead(env,tenant,conv,call),captureLead(env,tenant,conv,call)]);
  expect(db.sqlite.prepare('SELECT COUNT(*) n FROM leads').get().n).toBe(1);
 });
 it('search finds unloaded contacts and message history uses a stable cursor',async()=>{
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Special contact');
  for(let i=0;i<205;i++)await appendMessage(env,conv,{role:'user',content:`Message ${i}`,occurredAt:now()-300+i});
  const search=await request(`/api/tenants/${tenant.id}/conversations?q=Special`);expect((await search.json() as {total:number}).total).toBe(1);
  const path=`/api/tenants/${tenant.id}/conversations/${conv.id}/messages`;
  const first=await(await request(path)).json() as {messages:unknown[];next_before:string};expect(first.messages.length).toBe(200);
  const second=await(await request(`${path}?before=${first.next_before}`)).json() as {messages:unknown[]};expect(second.messages.length).toBe(5);
 });
 it('zero quota hands off and records fallback; media does not consume generation quota',async()=>{
  db.sqlite.prepare('UPDATE tenants SET monthly_quota = 0 WHERE id = ?').run(tenant.id);await storeInboundJob(env,job());await processInboundJob(env,job());
  expect(db.sqlite.prepare('SELECT status FROM conversations').get().status).toBe('human');
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM messages WHERE role='assistant'").get().n).toBe(1);
  expect(db.sqlite.prepare('SELECT COUNT(*) n FROM quota_claims').get().n).toBe(0);
 });
 it('daily usage excludes older records and beta form persists requests',async()=>{
  db.sqlite.prepare('INSERT INTO usage_daily (tenant_id,day,messages) VALUES (?,?,1)').run(tenant.id,'2000-01-01');expect(await getDailyUsage(env,tenant.id,30)).toEqual([]);
  expect((await request('/api/beta-signup','POST',{name:'Budi',company:'Shop',contact:'budi@example.com'})).status).toBe(201);
  expect(db.sqlite.prepare('SELECT COUNT(*) n FROM beta_requests').get().n).toBe(1);
 });
 it('diagnostic checks both tools and records each provider call separately',async()=>{
  vi.mocked(fetch).mockImplementation(async(_url,init)=>{
   const payload=JSON.parse(String(init?.body));const lead=JSON.stringify(payload.messages).includes('Nama saya Budi');
   return Response.json({choices:[{message:{content:'',tool_calls:[{id:'call',type:'function',function:{
    name:lead?'capture_lead':'escalate_to_human',arguments:JSON.stringify(lead?{name:'Budi',email:'',interest:'Alpha',notes:''}:{reason:'Customer asks for agent',urgency:'normal'})}}]},finish_reason:'tool_calls'}],usage:{prompt_tokens:10,completion_tokens:5}});
  });
  const response=await request(`/api/tenants/${tenant.id}/diagnostics/llm`);
  expect(response.status).toBe(200);
  const body=await response.json() as {checks:Record<string,boolean>;scope:string};
  expect(body.checks).toEqual({escalate_to_human:true,capture_lead:true});
  expect(body.scope).toContain('Tidak mengirim WhatsApp');
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM usage_events WHERE source='diagnostic'").get().n).toBe(2);
 });
 it('exposes custom quota and monthly business margin with an honest cost scope',async()=>{
  await request(`/api/tenants/${tenant.id}`,'PATCH',{plan:'scale',monthly_quota:1234,monthly_revenue:1000000,
    input_cost_per_million:1000,output_cost_per_million:2000,embedding_cost_per_million:500});
  db.sqlite.prepare("INSERT INTO usage_events (id,tenant_id,provider,source,billing,input_tokens,output_tokens,created_at) VALUES ('cost',?,'pesat','generation','platform',1000,500,?)").run(tenant.id,now());
  db.sqlite.prepare('INSERT INTO usage_daily (tenant_id,day,embedding_tokens) VALUES (?,?,1000)').run(tenant.id,new Date().toISOString().slice(0,10));
  const usage=await(await request(`/api/tenants/${tenant.id}/usage`)).json() as {quota_custom:boolean};
  const metrics=await(await request(`/api/tenants/${tenant.id}/metrics`)).json() as {inference_cost:number;inference_margin_percent:number;cost_scope:string};
  expect(usage.quota_custom).toBe(true);expect(metrics.inference_cost).toBe(2.5);
  expect(metrics.inference_margin_percent).toBeCloseTo(99.99975);expect(metrics.cost_scope).toContain('Bukan laba bersih');
 });
 it('localizes deterministic quota fallback for an English tenant',async()=>{
  await request(`/api/tenants/${tenant.id}`,'PATCH',{language:'en'});
  db.sqlite.prepare('UPDATE tenants SET monthly_quota = 0 WHERE id = ?').run(tenant.id);
  await storeInboundJob(env,job());await processInboundJob(env,job());
  expect(db.sqlite.prepare("SELECT content FROM messages WHERE role='assistant'").get().content).toContain('Automatic replies');
 });
 it('paginates and reports real totals beyond the first 200 tenants and documents',async()=>{
  const insertTenant=db.sqlite.prepare(`INSERT INTO tenants (id,name,slug,status,plan,monthly_quota,persona,language,objective,created_at,updated_at)
    VALUES (?,?,?,'active','starter',1000,'','id','penjualan',?,?)`);
  for(let i=0;i<205;i++)insertTenant.run(`bulk-${i}`,`Bulk ${String(i).padStart(3,'0')}`,`bulk-${i}`,now(),now());
  const tenants=await(await request('/api/tenants?limit=50&offset=200')).json() as {tenants:unknown[];total:number};
  expect(tenants.total).toBe(206);expect(tenants.tenants.length).toBe(6);
  const insertDoc=db.sqlite.prepare(`INSERT INTO documents (id,tenant_id,title,content_hash,content,created_at,status,updated_at,indexed_at,reviewed_at)
    VALUES (?,?,?,?,?,?,'ready',?,?,?)`);
  for(let i=0;i<205;i++)insertDoc.run(`bulk-doc-${i}`,tenant.id,`Document ${String(i).padStart(3,'0')}`,`hash-${i}`,'text',now(),now(),now(),now());
  const docs=await(await request(`/api/tenants/${tenant.id}/documents?limit=50&offset=200`)).json() as {documents:unknown[];total:number};
  expect(docs.total).toBe(205);expect(docs.documents.length).toBe(5);
 });
 it('requires Meta config, real inbound, and customer delivery in readiness',async()=>{
  const data=await(await request(`/api/tenants/${tenant.id}/readiness`)).json() as {ready:boolean;checks:Array<{key:string;ok:boolean}>};
  expect(data.ready).toBe(false);
  for(const key of ['meta_configuration','inbound','delivery','agent']) expect(data.checks.find((item)=>item.key===key)?.ok).toBe(false);
 });
 it('judges a WAHA tenant by its own server, not by Meta fields',async()=>{
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{channel:'waha',waha_base_url:'https://waha.test',waha_session:'default',waha_api_key:'secret'})).status).toBe(200);
  const data=await(await request(`/api/tenants/${tenant.id}/readiness`)).json() as {channel:string;checks:Array<{key:string;ok:boolean}>};
  expect(data.channel).toBe('waha');
  expect(data.checks.find((item)=>item.key==='configuration')?.ok).toBe(true);
  // Meta's own checks are meaningless here, so they are not asked of this tenant.
  for(const key of ['meta_configuration','delivery']) expect(data.checks.find((item)=>item.key===key)).toBeUndefined();
 });
 it('blocks wrong product/price and bare prices while keeping contextual query',()=>{
  const chunks=[{title:'Prices',text:'Alpha Rp 100.000. Beta Rp 200.000.',score:1}];
  expect(checkMoneyClaims('Alpha Rp 200.000',chunks).ok).toBe(false);
  expect(checkMoneyClaims('Harganya 999.000 saja',chunks).ok).toBe(false);
  expect(checkMoneyClaims('Alpha Rp 100.000',chunks).ok).toBe(true);
  expect(contextualQuery('warnanya apa?',[{role:'user',content:'Saya mau Alpha'}])).toContain('Alpha');
 });
 it('recovers a crash after handover ownership is committed but before the reply exists',async()=>{
  const prepare=db.prepare.bind(db);let crash=true;
  vi.spyOn(db,'prepare').mockImplementation((sql: string)=>{
   if(crash && sql.includes('INSERT OR IGNORE INTO outbound_messages')){crash=false;throw new Error('simulated interruption');}
   return prepare(sql);
  });
  const incoming={...job(),text:'[image]',mediaType:'image'};
  await storeInboundJob(env,incoming);await expect(processInboundJob(env,incoming)).rejects.toThrow('simulated interruption');
  expect(db.sqlite.prepare('SELECT status FROM conversations').get().status).toBe('human');
  expect(db.sqlite.prepare('SELECT COUNT(*) n FROM outbound_messages').get().n).toBe(0);
  await processInboundJob(env,incoming);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(db.sqlite.prepare("SELECT delivery_status FROM messages WHERE role='assistant'").get().delivery_status).toBe('accepted');
 });
 it('publishes only one competing replacement and removes obsolete search vectors',async()=>{
  const original=await ingestDocument(env,tenant.id,'Prices','Alpha Rp 100.000',null);
  db.sqlite.exec('UPDATE documents SET indexed_at=1');await finalizeDocuments(env,tenant.id);
  await ingestDocument(env,tenant.id,'Prices','Alpha Rp 200.000',null,original.documentId);
  await ingestDocument(env,tenant.id,'Prices','Alpha Rp 300.000',null,original.documentId);
  db.sqlite.exec('UPDATE documents SET indexed_at=1');
  await Promise.all([finalizeDocuments(env,tenant.id),finalizeDocuments(env,tenant.id)]);
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE status='ready'").get().n).toBe(1);
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM documents WHERE status='failed'").get().n).toBe(1);
  expect(vectors.size).toBe(1);
 });
 it('a queue outage does not prevent recovery of already pending outbound messages',async()=>{
  await storeInboundJob(env,job());vi.mocked(env.INBOUND.send).mockRejectedValue(new Error('queue unavailable'));
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Budi');await appendMessage(env,conv,{role:'user',content:'Hi'});
  await queueReply(env,tenant,await reloadConversation(env,conv.id),'reply','Hello',{jobId:'outgoing'});
  await recoverJobs(env);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(db.sqlite.prepare('SELECT status FROM inbound_jobs').get().status).toBe('pending');
 });
 it('agent notification receipts do not claim customer delivery readiness',async()=>{
  const conv=await getOrCreateConversation(env,tenant.id,'628111','Budi');
  await queueReply(env,tenant,conv,'notice','Help',{notification:true,jobId:'notice',recipient:'628222'});
  await dispatchJobOutbox(env,tenant,'notice');
  const out=db.sqlite.prepare('SELECT wa_message_id FROM outbound_messages').get();
  await recordReceipt(env,tenant.id,out.wa_message_id,'delivered',now(),null);
  expect((await getTenantById(env,tenant.id))!.wa_verified_at).toBeNull();
 });
 it('webhook retry recovers enqueue failure and records image/audio/document messages',async()=>{
  const payload={messages:['image','audio','document'].map((type)=>({id:`media-${type}`,from:job().from,type,timestamp:String(now())}))};
  vi.mocked(env.INBOUND.send).mockRejectedValueOnce(new Error('queue outage'));
  expect((await webhook(payload)).status).toBe(500);
  expect((await webhook(payload)).status).toBe(200);
  const rows=db.sqlite.prepare('SELECT payload FROM inbound_jobs').all();
  for(const row of rows) await processInboundJob(env,JSON.parse(row.payload));
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM messages WHERE role='user' AND media_type IS NOT NULL").get().n).toBe(3);
  expect(db.sqlite.prepare("SELECT status FROM conversations").get().status).toBe('human');
 });
 it('takeover during an actual model request suppresses the generated answer',async()=>{
  await ingestDocument(env,tenant.id,'Price','Alpha Rp 100.000',null);
  db.sqlite.exec('UPDATE documents SET indexed_at=1');await finalizeDocuments(env,tenant.id);
  vi.mocked(fetch).mockImplementation(async()=>{
   const conv=db.sqlite.prepare('SELECT id FROM conversations').get();await setConversationStatus(env,conv.id,'human');
   return Response.json({choices:[{message:{content:'Alpha Rp 100.000'},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:5}});
  });
  const incoming={...job(),text:'Berapa harga Alpha?'};await storeInboundJob(env,incoming);await processInboundJob(env,incoming);
  expect(fetch).toHaveBeenCalledTimes(1);expect(String(vi.mocked(fetch).mock.calls[0]?.[0])).toContain('model.test');
  expect(db.sqlite.prepare('SELECT COUNT(*) n FROM outbound_messages').get().n).toBe(0);
 });
 it('no-reference clarification and greetings keep the bot active',async()=>{
  const incoming={...job(),text:'Ada produk Alpha?'};await storeInboundJob(env,incoming);await processInboundJob(env,incoming);
  expect(db.sqlite.prepare('SELECT status FROM conversations').get().status).toBe('bot');
  expect(db.sqlite.prepare("SELECT content FROM messages WHERE role='assistant'").get().content).toContain('nama produk');
 });
 it('rate limiting never discards inbound transcript, including human-owned conversations',async()=>{
  await env.CACHE.put(`rl:contact:${tenant.id}:${job().from}`,'999');
  const conv=await getOrCreateConversation(env,tenant.id,job().from,'Budi');await setConversationStatus(env,conv.id,'human');
  for(let i=0;i<17;i++){const incoming=job(`burst-${i}`);await storeInboundJob(env,incoming);await processInboundJob(env,incoming);}
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM messages WHERE role='user'").get().n).toBe(17);expect(fetch).not.toHaveBeenCalled();
 });
 it('definite handover delivery failures can be explicitly retried without generating again',async()=>{
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({error:{message:'Meta rejection'}},{status:400}));
  const incoming={...job(),text:'agent'};await storeInboundJob(env,incoming);await processInboundJob(env,incoming);
  const out=db.sqlite.prepare('SELECT id,status FROM outbound_messages WHERE notification=0').get();expect(out.status).toBe('failed');
  const response=await request(`/api/tenants/${tenant.id}/outbound/${encodeURIComponent(out.id)}/retry`,'POST',{});
  expect(response.status).toBe(200);expect((await response.json() as {status:string}).status).toBe('accepted');expect(fetch).toHaveBeenCalledTimes(2);
  expect(db.sqlite.prepare("SELECT COUNT(*) n FROM messages WHERE role='assistant'").get().n).toBe(1);
 });
 it('unconfigured agent notification is visible in operations and does not claim delivery',async()=>{
  await request(`/api/tenants/${tenant.id}`,'PATCH',{escalation_number:'62822222222'});
  const incoming={...job(),text:'agent'};await storeInboundJob(env,incoming);await processInboundJob(env,incoming);
  const data=await(await request(`/api/tenants/${tenant.id}/operations`)).json() as {items:Array<{kind:string}>};
  expect(data.items.some((item)=>item.kind==='notification_failed')).toBe(true);
  expect(db.sqlite.prepare("SELECT content FROM messages WHERE role='assistant'").get().content).toContain('ketersediaan agent');
 });
 it('early delivery receipt is reconciled when the send response arrives',async()=>{
  vi.mocked(fetch).mockImplementation(async()=>{
   await webhook({statuses:[{id:'early-receipt',status:'delivered',timestamp:String(now())}]});
   return Response.json({messages:[{id:'early-receipt'}]});
  });
  await storeInboundJob(env,job());await processInboundJob(env,job());
  expect(db.sqlite.prepare("SELECT delivery_status FROM messages WHERE role='assistant'").get().delivery_status).toBe('delivered');
  expect((await getTenantById(env,tenant.id))!.wa_verified_at).toBeGreaterThan(0);
 });
 it('price binding rejects swapped amounts in slash and comma separated lists',()=>{
  for(const separator of ['/',', ',' dan ']){
   const chunks=[{title:'Price',text:`Alpha Rp100.000${separator}Beta Rp200.000`,score:1}];
   expect(checkMoneyClaims('Alpha Rp200.000',chunks).ok).toBe(false);
   expect(checkMoneyClaims('Alpha Rp100.000',chunks).ok).toBe(true);
  }
 });
 it('normalizes units on contextual prices without inventing a second nominal claim',()=>{
  const chunks=[{title:'Prices',text:'Alpha Rp 15.000',score:1}];
  for(const amount of ['15 ribu','15rb','0,015 juta']) expect(checkMoneyClaims(`Harga Alpha ${amount}`,chunks).ok).toBe(true);
  for(const amount of ['15 ribu','15rb','0,015 juta']) expect(checkMoneyClaims(`Harganya ${amount}`,chunks).ok).toBe(true);
 });
});

describe('platform model credentials set from the console',()=>{
 it('reports the deployment credentials until an admin saves any',async()=>{
  const body=await (await request('/api/platform/llm')).json() as Record<string,unknown>;
  expect(body.provider).toBe('pesat');
  expect(body.model).toBe('pesat-flash');
  expect(body.base_url).toBe('https://model.test');
  expect(body.source).toBe('env');
  expect(body.key_from_console).toBe(false);
  // The key itself must never appear in any shape on this endpoint.
  expect(JSON.stringify(body)).not.toContain('fixture');
 });

 it('refuses an external provider without both a key and a model',async()=>{
  expect((await request('/api/platform/llm','PATCH',{llm_provider:'deepseek',model:'deepseek-chat'})).status).toBe(400);
  expect((await request('/api/platform/llm','PATCH',{llm_provider:'deepseek',llm_api_key:'sk-test'})).status).toBe(400);
  expect((await request('/api/platform/llm','PATCH',{llm_provider:'custom',llm_api_key:'sk-test',model:'m',llm_base_url:'http://insecure.test'})).status).toBe(400);
  expect((await request('/api/platform/llm','PATCH',{llm_provider:'tidak-ada',llm_api_key:'sk-test',model:'m'})).status).toBe(400);
 });

 it('moves every platform tenant onto the saved provider and key',async()=>{
  const saved=await request('/api/platform/llm','PATCH',{llm_provider:'deepseek',model:'deepseek-chat',llm_api_key:'sk-deepseek'});
  expect(saved.status).toBe(200);
  const body=await saved.json() as Record<string,unknown>;
  expect(body.source).toBe('console');
  expect(body.key_set).toBe(true);
  expect(JSON.stringify(body)).not.toContain('sk-deepseek');

  const config=await resolveLlmConfig(env,(await getTenantById(env,tenant.id))!);
  expect(config.provider).toBe('deepseek');
  expect(config.baseUrl).toBe('https://api.deepseek.com/v1');
  expect(config.apiKey).toBe('sk-deepseek');
  expect(config.model).toBe('deepseek-chat');
 });

 it('carries the wire format of the saved provider',async()=>{
  await request('/api/platform/llm','PATCH',{llm_provider:'anthropic',model:'claude-sonnet-5',llm_api_key:'sk-ant'});
  const config=await resolveLlmConfig(env,(await getTenantById(env,tenant.id))!);
  expect(config.wire).toBe('anthropic');
 });

 it('clears pinned tenant models when the provider changes under them',async()=>{
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{model:'pesat-pro'})).status).toBe(200);
  const result=await request('/api/platform/llm','PATCH',{llm_provider:'openai',model:'gpt-4.1-mini',llm_api_key:'sk-openai'});
  expect((await result.json() as {models_cleared:number}).models_cleared).toBe(1);
  expect((await getTenantById(env,tenant.id))!.model).toBe(null);

  // The old whitelist belonged to the platform router, so it no longer applies.
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{model:'gpt-4.1'})).status).toBe(200);
 });

 it('leaves a tenant with its own key on its own vendor',async()=>{
  await request(`/api/tenants/${tenant.id}`,'PATCH',{llm_provider:'openai',model:'gpt-4.1',llm_api_key:'sk-tenant'});
  await request('/api/platform/llm','PATCH',{llm_provider:'deepseek',model:'deepseek-chat',llm_api_key:'sk-platform'});
  const config=await resolveLlmConfig(env,(await getTenantById(env,tenant.id))!);
  expect(config.provider).toBe('openai');
  expect(config.apiKey).toBe('sk-tenant');
 });

 it('hands the platform back to the deployment credentials',async()=>{
  await request('/api/platform/llm','PATCH',{llm_provider:'deepseek',model:'deepseek-chat',llm_api_key:'sk-deepseek'});
  const reverted=await request('/api/platform/llm','PATCH',{llm_provider:'pesat',clear_key:true});
  expect(reverted.status).toBe(200);
  const config=await resolveLlmConfig(env,(await getTenantById(env,tenant.id))!);
  expect(config.apiKey).toBe('fixture');
  expect(config.baseUrl).toBe('https://model.test');
 });

 it('refuses a non-admin tenant key',async()=>{
  const response=await worker.fetch(new Request('https://qa.test/api/platform/llm',{headers:{Authorization:'Bearer pk_not_admin'}}),env,{} as ExecutionContext);
  expect(response.status).toBe(401);
 });
});

describe('self-serve trial and billing records',()=>{
 it('creates a usable tenant with its own key, quota and trial window',async()=>{
  const response=await worker.fetch(new Request('https://qa.test/api/signup',{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({company:'Warung Bu Sri',name:'Sri',contact:'sri@example.com'})}),env,{} as ExecutionContext);
  expect(response.status).toBe(201);
  const body=await response.json() as {api_key:string;tenant:{id:string;slug:string};trial:{quota:number;days:number}};
  expect(body.api_key).toMatch(/^pk_/);
  expect(body.tenant.slug).toBe('warung-bu-sri');
  expect(body.trial.quota).toBe(100);

  // The key works immediately, and only on its own tenant.
  const own=await worker.fetch(new Request(`https://qa.test/api/tenants/${body.tenant.id}/usage`,
   {headers:{Authorization:`Bearer ${body.api_key}`}}),env,{} as ExecutionContext);
  expect(own.status).toBe(200);
  expect((await own.json() as {monthly_quota:number}).monthly_quota).toBe(100);

  const others=await worker.fetch(new Request('https://qa.test/api/tenants',
   {headers:{Authorization:`Bearer ${body.api_key}`}}),env,{} as ExecutionContext);
  expect(others.status).toBe(403);

  const row=await getTenantById(env,body.tenant.id);
  expect(row!.plan).toBe('trial');
  expect(row!.source).toBe('self-serve');
  expect(row!.trial_ends_at).toBeGreaterThan(now());
 });

 it('refuses a second trial for the same contact and a malformed one',async()=>{
  const signup=(payload:unknown)=>worker.fetch(new Request('https://qa.test/api/signup',{method:'POST',
   headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),env,{} as ExecutionContext);
  expect((await signup({company:'A',name:'B',contact:'dup@example.com'})).status).toBe(201);
  expect((await signup({company:'A lagi',name:'B',contact:'dup@example.com'})).status).toBe(409);
  expect((await signup({company:'',name:'B',contact:'dup2@example.com'})).status).toBe(400);
  expect((await signup({company:'C',name:'D',contact:'bukan kontak'})).status).toBe(400);
 });

 it('gives two companies with the same name distinct slugs',async()=>{
  const signup=(contact:string)=>worker.fetch(new Request('https://qa.test/api/signup',{method:'POST',
   headers:{'Content-Type':'application/json'},body:JSON.stringify({company:'Toko Sama',name:'X',contact})}),env,{} as ExecutionContext);
  const first=await(await signup('a@example.com')).json() as {tenant:{slug:string}};
  const second=await(await signup('b@example.com')).json() as {tenant:{slug:string}};
  expect(first.tenant.slug).toBe('toko-sama');
  expect(second.tenant.slug).not.toBe(first.tenant.slug);
 });

 it('records an invoice once per month and tracks it until paid',async()=>{
  const created=await request(`/api/tenants/${tenant.id}/invoices`,'POST',{period:'2026-09',amount:1500000});
  expect(created.status).toBe(201);

  // Re-running the same month updates rather than duplicating.
  await request(`/api/tenants/${tenant.id}/invoices`,'POST',{period:'2026-09',amount:1750000});
  const listed=await(await request(`/api/tenants/${tenant.id}/invoices`)).json() as {invoices:{id:string;amount:number;status:string}[];outstanding:number};
  expect(listed.invoices).toHaveLength(1);
  expect(listed.invoices[0]!.amount).toBe(1750000);
  expect(listed.outstanding).toBe(1750000);

  const outstanding=await(await request('/api/billing/outstanding')).json() as {total:number};
  expect(outstanding.total).toBe(1750000);

  expect((await request(`/api/tenants/${tenant.id}/invoices/${listed.invoices[0]!.id}`,'PATCH',{status:'lunas'})).status).toBe(400);
  expect((await request(`/api/tenants/${tenant.id}/invoices/${listed.invoices[0]!.id}`,'PATCH',{status:'paid'})).status).toBe(200);

  const after=await(await request(`/api/tenants/${tenant.id}/invoices`)).json() as {outstanding:number};
  expect(after.outstanding).toBe(0);
 });

 it('refuses to let a tenant key repoint its own WAHA server',async()=>{
  // The stored key travels to whatever base URL the row names, so a tenant who
  // could rewrite it would be handed the key that sends as every tenant there.
  const key=(await(await request(`/api/tenants/${tenant.id}/rotate-key`,'POST')).json() as {api_key:string}).api_key;
  const response=await worker.fetch(new Request(`https://qa.test/api/tenants/${tenant.id}`,{
   method:'PATCH',headers:{Authorization:`Bearer ${key}`,'Content-Type':'application/json'},
   body:JSON.stringify({waha_base_url:'https://attacker.test'}),
  }),env,{} as ExecutionContext);
  expect(response.status).toBe(403);
  expect((await getTenantById(env,tenant.id))!.waha_base_url).not.toBe('https://attacker.test');
 });
 it('carries a WAHA tenant end to end: webhook in, reply out to its own server',async()=>{
  // No WAHA server exists to try this against, so one is faked here. What is
  // being proved is our half: that an inbound hook names the tenant, and that
  // the reply leaves for that tenant's server with its key, not to Meta.
  expect((await request(`/api/tenants/${tenant.id}`,'PATCH',{channel:'waha',waha_base_url:'https://waha.test/',waha_session:'default',waha_api_key:'server-key'})).status).toBe(200);
  const waha=(await getTenantById(env,tenant.id))!;
  expect(waha.waha_hook_token).toBeTruthy();

  const calls:Array<{url:string;key:string|null;body:any}>=[];
  vi.stubGlobal('fetch',vi.fn(async(input:any,init:any)=>{
   const url=String(input);
   if(url.startsWith('https://waha.test')){
    calls.push({url,key:new Headers(init?.headers).get('X-Api-Key'),body:JSON.parse(String(init?.body??'{}'))});
    return Response.json({id:'true_628111@c.us_WAHA1'});
   }
   return Response.json({messages:[{id:`out-${crypto.randomUUID()}`}]});
  }));

  const hook=await worker.fetch(new Request(`https://qa.test/webhook/waha/${waha.waha_hook_token}`,{
   method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({event:'message',payload:{id:'waha-1',from:'628111111111@c.us',fromMe:false,body:'Halo',type:'chat',notifyName:'Budi',timestamp:now()}}),
  }),env,{} as ExecutionContext);
  expect(hook.status).toBe(200);

  const stored=db.sqlite.prepare('SELECT tenant_id, payload FROM inbound_jobs').get();
  expect(stored.tenant_id).toBe(tenant.id);
  expect(JSON.parse(stored.payload)).toMatchObject({from:'628111111111',text:'Halo',phoneNumberId:'default'});
  // An inbound message is the only proof this channel ever gives, so readiness
  // must record it.
  expect(db.sqlite.prepare('SELECT wa_test_received_at t FROM tenants WHERE id = ?').get(tenant.id).t).toBeTruthy();

  const conv=await getOrCreateConversation(env,waha.id,'628111111111','Budi');
  await appendMessage(env,conv,{role:'user',content:'Halo',occurredAt:now()});
  await queueReply(env,waha,await reloadConversation(env,conv.id),'response','Halo juga',{jobId:'waha-1'});
  await dispatchJobOutbox(env,waha,'waha-1');

  const sent=calls.filter((call)=>!call.url.endsWith('/api/startTyping'));
  expect(sent.length).toBe(1);
  expect(sent[0]!.url).toBe('https://waha.test/api/sendText');
  expect(sent[0]!.key).toBe('server-key');
  expect(sent[0]!.body).toMatchObject({session:'default',chatId:'628111111111@c.us',text:'Halo juga'});
 });
 it('refuses to subscribe a webhook without a WhatsApp Business ID',async()=>{
  const response=await request(`/api/tenants/${tenant.id}/whatsapp/subscribe`,'POST');
  expect(response.status).toBe(400);
  expect((await response.json() as {error:string}).error).toContain('WABA');
 });
});
