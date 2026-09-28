import json,re,time
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]; OUT=ROOT/'docs'/'qa-2026-09-16'
BASE='https://pesat-wa-bot.pesat-wa-bot.workers.dev'
key=re.search(r'^ADMIN_API_KEY\s*=\s*(.+)$',(ROOT/'.dev.vars').read_text(),re.M)[1].strip().strip('\"\'')
results=[]
def log(name,**data):
 results.append(dict(name=name,**data));print(json.dumps(results[-1],ensure_ascii=True),flush=True)
 (OUT/'live-extra-results.json').write_text(json.dumps(results,indent=2,ensure_ascii=False),encoding='utf-8')
with sync_playwright() as p:
 browser=p.chromium.launch(headless=True); ctx=browser.new_context(); page=ctx.new_page()
 def api(method,path,body=None,auth=key):
  r=ctx.request.fetch(BASE+'/api'+path,method=method,headers={'Authorization':'Bearer '+auth},data=body,timeout=75000)
  return r.status,r.json()
 status,result=api('POST','/tenants',dict(name='QA Extra',slug='qa-extra-'+str(int(time.time())),persona='Test fixture'))
 tid=result['tenant']['id']; tenantkey=result['api_key']; path='/tenants/'+tid
 try:
  log('create',status=status,id=tid)
  log('providers-route',result=api('GET','/providers'))
  for title,body in [('blank-persona',dict(persona='')),('blank-name',dict(name='')),('invalid-phone',dict(wa_phone_number_id='invalid')),('invalid-agent',dict(escalation_number='abcd')),('plan-scale',dict(plan='scale'))]:
   st,data=api('PATCH',path,body)
   safe=data.get('tenant',{})
   log(title,status=st,error=data.get('error'),plan=safe.get('plan'),quota=safe.get('monthly_quota'),phone=safe.get('wa_phone_number_id'),agent=safe.get('escalation_number'))
  api('PATCH',path,dict(wa_phone_number_id='',escalation_number=''))
  docbody=dict(title='QA Alpha Beta',content='Produk Alpha harga Rp 100.000. Produk Beta harga Rp 200.000. Pengiriman ke Jakarta 2 hari. Toko buka Senin sampai Jumat pukul 09.00 sampai 17.00 WIB.')
  st,data=api('POST',path+'/documents',docbody); log('document-create',status=st,result=data); docid=data['documentId']; started=time.monotonic()
  log('document-duplicate',result=api('POST',path+'/documents',docbody))
  log('document-empty',result=api('POST',path+'/documents',dict(title='empty',content='   ')))
  page.goto(BASE+'/app/');page.locator('#api-key').fill(tenantkey);page.get_by_role('button',name='Masuk',exact=True).click();page.wait_for_timeout(900)
  log('tenant-login',title=page.title(),admin_links=page.get_by_role('link',name='Daftar tenant',exact=True).count())
  page.goto(BASE+'/app/#/t/'+tid+'/kb');page.get_by_role('button',name='QA Alpha Beta',exact=True).wait_for();page.get_by_role('button',name='QA Alpha Beta',exact=True).click()
  log('document-open',text=page.locator('[role=dialog]').inner_text());page.keyboard.press('Escape')
  page.goto(BASE+'/app/#/t/'+tid+'/settings');page.get_by_role('button',name='Simpan perubahan').wait_for()
  log('tenant-settings',admin_controls=page.get_by_role('button',name='Hapus tenant',exact=True).count())
  page.locator('#s-greeting').fill('Hello QA');page.get_by_role('button',name='Simpan perubahan').click();page.wait_for_timeout(800)
  log('tenant-save',notices=page.locator('.notice,.toast').all_inner_texts())
  # Test platform diagnostic; this asks the model for tool proposals, does not execute them.
  st,data=api('GET','/diagnostics/llm');log('platform-diagnostic',status=st,result=data)
  delay=max(0,48-(time.monotonic()-started))
  if delay: page.wait_for_timeout(delay*1000)
  for query in ['Berapa harga Produk Alpha?','halo','saya mau beli','bisa lebih murah?','berapa harganya?','produk apa saja?']:
   st,data=api('POST',path+'/search',dict(query=query));log('retrieval-after-index',query=query,status=st,result=data)
  page.goto(BASE+'/app/#/t/'+tid+'/kb');page.get_by_role('button',name='QA Alpha Beta',exact=True).wait_for()
  page.get_by_role('button',name='Hapus dokumen',exact=True).click();page.get_by_role('button',name='Hapus',exact=True).click();page.wait_for_timeout(1400)
  log('document-delete-ui',text=page.locator('.content').inner_text()[-500:])
  log('document-after-delete',result=api('GET',path+'/documents'))
  st,data=api('POST',path+'/rotate-key'); newkey=data['api_key']
  log('rotate-functional',status=st,old_key_status=api('GET','/me',auth=tenantkey)[0],new_key_status=api('GET','/me',auth=newkey)[0])
  page.reload();page.locator('#api-key').wait_for();log('revoked-session-login',visible=True)
 finally:
  log('cleanup',result=api('DELETE',path));browser.close()
