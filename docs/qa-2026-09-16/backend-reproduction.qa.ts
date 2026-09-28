// Diagnostic reproductions: assertions document observed defects, not desired behavior.
// Run only via the adjacent vitest.qa.config.mjs; excluded from the normal unit suite.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as tenants from '../../src/lib/tenants';
import * as conversations from '../../src/lib/conversations';
import * as signatures from '../../src/lib/signature';
import * as rag from '../../src/lib/rag';
import * as usage from '../../src/lib/usage';
import * as whatsapp from '../../src/lib/whatsapp';
import * as ratelimit from '../../src/lib/ratelimit';
import * as llm from '../../src/lib/llm';
import { checkMoneyClaims } from '../../src/lib/guardrail';
import { handleInbound } from '../../src/handlers/message';
import webhook from '../../src/routes/webhook';

afterEach(()=>vi.restoreAllMocks());
const tenant:any={id:'qa',slug:'qa',name:'QA',status:'active',wa_token_enc:'fixture',monthly_quota:100,persona:'',language:'en'};
const job:any={tenantId:'qa',from:'62000000000',phoneNumberId:'fixture',waMessageId:'wamid.qa',text:'Hello',timestamp:1};
const conv:any={id:'c',tenant_id:'qa',contact_wa_id:job.from,status:'bot',last_inbound_at:1};
function inboundSetup(){
 vi.spyOn(tenants,'getTenantById').mockResolvedValue(tenant);
 vi.spyOn(tenants,'getTenantToken').mockResolvedValue('fixture');
 vi.spyOn(tenants,'resolveLlmConfig').mockResolvedValue({} as any);
 vi.spyOn(ratelimit,'checkRateLimit').mockResolvedValue(true);
 vi.spyOn(conversations,'getOrCreateConversation').mockImplementation(async()=>({...conv}));
 vi.spyOn(conversations,'appendMessage').mockResolvedValue(undefined);
 vi.spyOn(conversations,'getRecentHistory').mockResolvedValue([{role:'user',content:job.text}]);
 const status=vi.spyOn(conversations,'setConversationStatus').mockResolvedValue(undefined);
 const quota=vi.spyOn(usage,'claimMessageQuota').mockResolvedValue({allowed:true,used:1});
 vi.spyOn(usage,'recordTokens').mockResolvedValue(undefined);
 const send=vi.fn().mockResolvedValue('out');
 vi.spyOn(whatsapp,'createWhatsAppClient').mockReturnValue({sendText:send,markRead:vi.fn().mockResolvedValue(undefined),sendTemplate:vi.fn()} as any);
 return {send,status,quota};
}
describe('QA diagnostic reproductions (observed behavior)',()=>{
 it('failed queue enqueue is permanently deduplicated on webhook retry',async()=>{
  vi.spyOn(signatures,'verifyMetaSignature').mockResolvedValue(true);
  vi.spyOn(tenants,'getTenantByPhoneNumberId').mockResolvedValue(tenant);
  vi.spyOn(conversations,'claimMessage').mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const send=vi.fn().mockRejectedValue(new Error('queue unavailable'));
  const env:any={INBOUND:{send},META_APP_SECRET:'fixture'};
  const body={entry:[{changes:[{value:{metadata:{phone_number_id:'fixture'},messages:[{id:'wamid.qa',from:job.from,type:'text',text:{body:'Hello'}}]}}]}]};
  const request=()=>webhook.request('/whatsapp',{method:'POST',body:JSON.stringify(body)},env);
  expect((await request()).status).toBe(500); expect((await request()).status).toBe(200); expect(send).toHaveBeenCalledTimes(1);
 });
 it('image inbound is acknowledged without queueing or transcript',async()=>{
  vi.spyOn(signatures,'verifyMetaSignature').mockResolvedValue(true);
  vi.spyOn(tenants,'getTenantByPhoneNumberId').mockResolvedValue(tenant);
  const send=vi.fn();
  const res=await webhook.request('/whatsapp',{method:'POST',body:JSON.stringify({entry:[{changes:[{value:{metadata:{phone_number_id:'fixture'},messages:[{id:'image',from:job.from,type:'image'}]}}]}]})},{INBOUND:{send}} as any);
  expect(res.status).toBe(200); expect(send).not.toHaveBeenCalled();
 });
 it('failed embedding leaves a document that retry falsely treats as indexed',async()=>{
  let existing:any=null;
  const stmt=(sql:string):any=>({bind:()=>stmt(sql),first:async()=>existing,run:async()=>{if(sql.startsWith('INSERT INTO documents')) existing={id:'doc-existing',chunk_count:1};}});
  const ai=vi.fn().mockRejectedValue(new Error('AI unavailable'));
  const env:any={DB:{prepare:stmt},AI:{run:ai}};
  await expect(rag.ingestDocument(env,'qa','Title','Product Alpha costs Rp 100.000.',null)).rejects.toThrow('AI unavailable');
  expect(await rag.ingestDocument(env,'qa','Title','Product Alpha costs Rp 100.000.',null)).toEqual({documentId:'doc-existing',chunkCount:1,deduplicated:true});
  expect(ai).toHaveBeenCalledTimes(1);
 });
 it('same failed queue job charges quota and sends fallback on every attempt',async()=>{
  const {send,quota}=inboundSetup();
  vi.spyOn(rag,'retrieve').mockRejectedValue(new Error('retrieval outage'));
  await expect(handleInbound({} as any,job)).rejects.toThrow();
  await expect(handleInbound({} as any,job)).rejects.toThrow();
  expect(quota).toHaveBeenCalledTimes(2); expect(send).toHaveBeenCalledTimes(2);
  expect(conversations.appendMessage).toHaveBeenCalledTimes(2); // Only inbound stored; fallback invisible in inbox.
 });
 it('empty retrieval forces human ownership and Indonesian text even for English tenant',async()=>{
  const {send,status}=inboundSetup(); vi.spyOn(rag,'retrieve').mockResolvedValue([]);
  await handleInbound({} as any,job);
  expect(status).toHaveBeenCalledWith(expect.anything(),'c','human');
  expect(send).toHaveBeenCalledWith(job.from,expect.stringContaining('Saya belum punya informasi'));
 });
 it('quota exhausted sends fallback without handover or stored outbound',async()=>{
  const {send,status,quota}=inboundSetup(); quota.mockResolvedValue({allowed:false,used:100});
  await handleInbound({} as any,job);
  expect(send).toHaveBeenCalledTimes(1); expect(status).not.toHaveBeenCalled();
  expect(conversations.appendMessage).toHaveBeenCalledTimes(1);
 });
 it('agent takeover during generation does not stop the final bot send',async()=>{
  const {send}=inboundSetup(); let owner='bot';
  vi.spyOn(rag,'retrieve').mockImplementation(async()=>{owner='human';return [{title:'FAQ',text:'Hello',score:1}];});
  vi.spyOn(llm,'complete').mockResolvedValue({text:'Hello from bot',toolCalls:[],inputTokens:1,outputTokens:1,finishReason:'stop'});
  await handleInbound({} as any,job);
  expect(owner).toBe('human'); expect(send).toHaveBeenCalledWith(job.from,'Hello from bot');
  expect(conversations.getOrCreateConversation).toHaveBeenCalledTimes(1);
 });
 it('wrong-product price passes current evidence check',()=>{
  expect(checkMoneyClaims('Produk Alpha Rp 200.000',[{title:'Prices',text:'Produk Alpha Rp 100.000. Produk Beta Rp 200.000.',score:1}]).ok).toBe(true);
 });
 it('unsupported plain-number price passes current evidence check',()=>{
  expect(checkMoneyClaims('Harganya 999.000 saja',[{title:'Prices',text:'Produk Alpha Rp 100.000.',score:1}]).ok).toBe(true);
 });
 it('capture_lead repeated by the model creates duplicate records',async()=>{
  inboundSetup(); vi.spyOn(rag,'retrieve').mockResolvedValue([{title:'FAQ',text:'Product Alpha',score:1}]);
  vi.spyOn(llm,'complete').mockResolvedValue({text:'',toolCalls:[{id:'call',type:'function',function:{name:'capture_lead',arguments:JSON.stringify({name:'Budi',interest:'Alpha'})}}],inputTokens:1,outputTokens:1,finishReason:'tool_calls'});
  const run=vi.fn().mockResolvedValue({}); const stmt:any={bind:()=>stmt,run};
  await handleInbound({DB:{prepare:()=>stmt}} as any,job);
  expect(run).toHaveBeenCalledTimes(3);
 });
 it('handover reply send failure is not retried after ownership becomes human',async()=>{
  const {send,status}=inboundSetup(); let owner='bot';
  vi.mocked(conversations.getOrCreateConversation).mockImplementation(async()=>({...conv,status:owner}));
  status.mockImplementation(async(_env,_id,next)=>{owner=next;});
  vi.spyOn(rag,'retrieve').mockResolvedValue([]); send.mockRejectedValue(new Error('WhatsApp outage'));
  await expect(handleInbound({} as any,job)).rejects.toThrow();
  expect(owner).toBe('human'); send.mockClear().mockResolvedValue('recovered');
  await handleInbound({} as any,job);
  expect(send).not.toHaveBeenCalled();
 });
});
