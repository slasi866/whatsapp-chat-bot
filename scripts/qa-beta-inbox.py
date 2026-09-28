"""Browser QA against real local UI, with synthetic API fixtures (no WA sends)."""
import json, time, threading, functools
from pathlib import Path
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'docs'/'qa-2026-09-16'
OUT.mkdir(exist_ok=True)
class Quiet(SimpleHTTPRequestHandler):
    def log_message(self,*args): pass
server=ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Quiet,directory=str(ROOT/'public')))
threading.Thread(target=server.serve_forever,daemon=True).start()
base=f'http://127.0.0.1:{server.server_port}'
now=int(time.time())
tenant=dict(id='qa',name='QA Fixture',slug='qa',status='active',plan='growth',monthly_quota=5000,language='id',persona='Fixture',created_at=now)
convs=[dict(id=f'c{i}',contact_name=f'Contact {i:03}',contact_wa_id=f'62800000{i:04}',status='human' if i%2 else 'bot',last_inbound_at=now,last_message_at=now-i,agent_read_at=None) for i in range(120)]
results=[]
def log(name,**data):
    results.append(dict(name=name,**data)); print(json.dumps(results[-1]),flush=True)
    (OUT/'inbox-fixture-results.json').write_text(json.dumps(results,indent=2),encoding='utf-8')
with sync_playwright() as p:
    b=p.chromium.launch(headless=True)
    page=b.new_page(viewport={'width':1440,'height':1000})
    def route(r):
        u=urlparse(r.request.url); q=parse_qs(u.query); path=u.path
        if path=='/api/me': data=dict(role='admin',tenant=None)
        elif path=='/api/tenants/qa': data=dict(tenant=tenant)
        elif path.endswith('/conversations'):
            items=[c for c in convs if not q.get('status') or c['status']==q['status'][0]]
            offset=int(q.get('offset',['0'])[0]); limit=int(q.get('limit',['50'])[0]); more=len(items)>offset+limit
            data=dict(conversations=items[offset:offset+limit],has_more=more,next_offset=offset+limit if more else None)
        elif path.endswith('/messages'):
            cid=path.split('/')[-2]
            data=dict(messages=[dict(role='user',content=cid+' message '+str(i),created_at=now-200+i) for i in range(200)],has_more=True,next_offset=200)
        elif path.endswith('/takeover') or path.endswith('/release'):
            cid=path.split('/')[-2]; status='human' if path.endswith('/takeover') else 'bot'
            next(c for c in convs if c['id']==cid)['status']=status
            data=dict(status=status)
        elif path.endswith('/leads'):
            offset=int(q.get('offset',['0'])[0]); data=dict(leads=[dict(id=str(i),name=f'Lead {i:03}',phone='628123456789',email=None,interest='produk',notes='',created_at=now) for i in range(offset,min(offset+50,75))],has_more=offset==0,next_offset=50 if offset==0 else None)
        elif path.endswith('/usage'): data=dict(plan='growth',monthly_quota=0,remaining=0,this_month=dict(messages=0,input_tokens=0,output_tokens=0,embedding_tokens=0),daily=[])
        else: data={}
        r.fulfill(status=200,json=data)
    page.route('**/api/**',route)
    page.goto(base+'/app/')
    page.evaluate("localStorage.setItem('sapa.apiKey','qa-fixture')")
    def reset():
        page.goto(base+'/app/#/t/qa/inbox'); page.reload(); page.locator('.conv').first.wait_for(); page.wait_for_timeout(300)
    reset()
    page.locator('.conv').nth(0).click()
    page.locator('.composer textarea').wait_for()
    log('bot-mode-composer',enabled=page.locator('.composer textarea').is_enabled(),warning=page.locator('.chat-blocked').inner_text())
    log('history-truncation',bubbles=page.locator('.bubble').count(),older_button=page.get_by_role('button',name='Muat pesan sebelumnya').count(),text=page.locator('.chat-head').inner_text())
    # Reproduce overlapping thread requests with controlled client latency.
    page.evaluate("""async()=>{const {endpoints}=await import('/js/core/api.js'); const orig=endpoints.listMessages; endpoints.listMessages=async(...args)=>{const result=await orig(...args); if(args[1]==='c0') await new Promise(r=>setTimeout(r,900)); return result;};} """)
    page.evaluate("document.querySelectorAll('.conv')[0].click(); document.querySelectorAll('.conv')[1].click()")
    page.wait_for_timeout(1300)
    log('thread-race',selected=page.locator('.conv[aria-selected=true] .conv-name').inner_text(),displayed=page.locator('.chat-head').inner_text())
    # Rapid Enter sends: mock sender waits without ever contacting WhatsApp.
    page.evaluate("""async()=>{const {endpoints}=await import('/js/core/api.js'); window.qaSends=0; endpoints.sendMessage=async()=>{window.qaSends++; await new Promise(r=>setTimeout(r,1500)); return {sent:true};};} """)
    box=page.locator('.composer textarea'); box.fill('QA duplicate probe'); box.press('Enter'); box.press('Enter'); box.press('Enter')
    log('repeated-enter',send_calls=page.evaluate('window.qaSends'))
    page.wait_for_timeout(2200)
    reset()
    page.get_by_role('button',name='Muat lebih banyak').click(); page.wait_for_timeout(350)
    page.get_by_role('button',name='Muat lebih banyak').click(); page.wait_for_timeout(350)
    log('pagination-end',rows=page.locator('.conv').count(),more=page.get_by_role('button',name='Muat lebih banyak').count())
    page.get_by_role('button',name='Muat ulang',exact=True).click(); page.wait_for_timeout(350)
    log('pagination-after-refresh',rows=page.locator('.conv').count(),more=page.get_by_role('button',name='Muat lebih banyak').count())
    page.locator('.conv').nth(80).click(); page.locator('.chat-head').wait_for()
    page.get_by_role('button',name='Muat ulang',exact=True).click(); page.wait_for_timeout(350)
    log('older-thread-refresh',chat_heads=page.locator('.chat-head').count(),placeholder=page.locator('.chat').inner_text()[:200])
    page.locator('.conv-pane select').select_option('human'); page.wait_for_timeout(350)
    log('status-filter',rows=page.locator('.conv').count(),bot_rows=page.locator('.conv .badge--success').count())
    reset()
    page.get_by_placeholder('Cari nama atau nomor...').fill('Contact 080')
    log('search-unloaded',text=page.locator('.conv-scroll').inner_text(),load_more=page.get_by_role('button',name='Muat lebih banyak').count())
    reset()
    page.locator('.conv').nth(0).click(); page.locator('.chat-head').wait_for()
    page.set_viewport_size({'width':390,'height':844})
    log('mobile-populated-inbox',sizes=page.evaluate("({viewport:innerWidth,body:document.body.scrollWidth,html:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight,composerTop:document.querySelector('.composer').getBoundingClientRect().top,chatScrollHeight:document.querySelector('.chat-scroll').clientHeight})"))
    page.screenshot(path=str(OUT/'inbox-fixture-mobile.png'),full_page=True)
    page.screenshot(path=str(OUT/'inbox-fixture-mobile-viewport.png'))
    page.set_viewport_size({'width':1440,'height':1000})
    page.goto(base+'/app/#/t/qa/leads'); page.get_by_placeholder('Cari nama, nomor, email...').wait_for()
    page.get_by_placeholder('Cari nama, nomor, email...').fill('Lead 070')
    log('lead-search-unloaded',text=page.locator('.content').inner_text())
    page.evaluate("""async()=>{const {endpoints}=await import('/js/core/api.js'); const orig=endpoints.listConversations; endpoints.listConversations=async(...args)=>{const r=await orig(...args);await new Promise(r=>setTimeout(r,1600));return r;};} """)
    page.evaluate("location.hash='#/t/qa/inbox'")
    page.wait_for_timeout(200)
    page.evaluate("location.hash='#/t/qa/leads'")
    page.wait_for_timeout(2000)
    log('navigation-race',url=page.url,title=page.title(),inbox_on_page=page.locator('.inbox').count(),leads_heading=page.get_by_role('heading',name='Lead',exact=True).count())
    b.close()
server.shutdown()
