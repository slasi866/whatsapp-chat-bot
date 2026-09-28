import json
from pathlib import Path
from playwright.sync_api import sync_playwright, expect
OUT=Path('docs/qa-beta-fixes'); OUT.mkdir(exist_ok=True)
BASE='http://127.0.0.1:8790'
results=[]
def ok(name,**data):
    results.append(dict(test=name,passed=True,**data));print(json.dumps(results[-1]),flush=True)
    (OUT/'browser-regression.json').write_text(json.dumps(results,indent=2),encoding='utf-8')
with sync_playwright() as p:
    browser=p.chromium.launch(headless=True);ctx=browser.new_context(viewport={'width':1440,'height':1000}); page=ctx.new_page()
    errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
    fixture=ctx.request.get(BASE+'/qa-fixture').json();tid=fixture['tenantId']
    page.goto(BASE+'/app/');page.locator('#api-key').fill(fixture['key']);page.get_by_role('button',name='Masuk',exact=True).click()
    # Admin now lands on the platform overview rather than the tenant table.
    expect(page.locator('.stat-label').filter(has_text='Company terdaftar')).to_be_visible();ok('admin-login')
    page.goto(BASE+'/app/#/tenants');expect(page.get_by_role('heading',name='Daftar tenant',exact=True)).to_be_visible();ok('tenant-list')
    def view(name):
        page.goto(BASE+'/app/#/t/'+tid+'/'+name);page.wait_for_timeout(600)
    view('settings');page.locator('#s-name').fill('QA Updated');page.get_by_role('button',name='Simpan perubahan').click()
    expect(page.locator('.toast').filter(has_text='Pengaturan disimpan.').last).to_be_visible();ok('blank-persona-save')
    page.locator('#s-plan').select_option('scale');expect(page.locator('#s-quota')).to_have_value('25000');ok('plan-quota-default')
    page.locator('#s-greeting').fill('Unsaved draft');view('leads');view('settings');expect(page.locator('#s-greeting')).to_have_value('Unsaved draft');ok('settings-draft')
    page.get_by_role('button',name='Simpan perubahan').click();page.wait_for_timeout(500)
    page.get_by_role('button',name='Cek provider tenant ini').click();expect(page.get_by_role('dialog')).to_be_visible();page.keyboard.press('Escape');ok('two-tool-diagnostic')
    view('inbox');page.locator('.conv').nth(0).click();expect(page.locator('.composer textarea')).to_be_disabled()
    page.get_by_role('button',name='Ambil alih',exact=True).click();expect(page.locator('.composer textarea')).to_be_enabled();ok('takeover-composer')
    expect(page.get_by_role('button',name='Muat pesan sebelumnya')).to_be_visible();page.get_by_role('button',name='Muat pesan sebelumnya').click()
    expect(page.locator('.bubble')).to_have_count(205);ok('history-205')
    # Slow the server response so keyboard input overlaps an in-flight send.
    page.evaluate("""async()=>{const {endpoints}=await import('/js/core/api.js');const original=endpoints.sendMessage;window.sendCount=0;endpoints.sendMessage=async(...args)=>{window.sendCount++;await new Promise(r=>setTimeout(r,600));return original(...args);};} """)
    box=page.locator('.composer textarea');box.fill('One reply only');box.press('Enter');page.keyboard.press('Enter');page.keyboard.press('Enter');page.wait_for_timeout(1500)
    assert page.evaluate('window.sendCount')==1;ok('enter-idempotent')
    page.evaluate("""async()=>{const {endpoints}=await import('/js/core/api.js');const original=endpoints.listMessages;endpoints.listMessages=async(...args)=>{const r=await original(...args);if(args[1]==='c0')await new Promise(r=>setTimeout(r,800));return r;};} """)
    page.evaluate("document.querySelectorAll('.conv')[0].click();document.querySelectorAll('.conv')[1].click()")
    page.wait_for_timeout(1200);assert 'Contact 001' in page.locator('.chat-head').inner_text();ok('thread-race-fixed')
    page.get_by_role('button',name='Muat lebih banyak',exact=True).click();page.wait_for_timeout(300)
    page.get_by_role('button',name='Muat lebih banyak',exact=True).click();page.wait_for_timeout(300)
    expect(page.locator('.conv')).to_have_count(120)
    page.locator('.conv').nth(80).click();page.wait_for_timeout(300);page.get_by_role('button',name='Muat ulang',exact=True).click();page.wait_for_timeout(500)
    expect(page.locator('.chat-head')).to_be_visible();expect(page.get_by_role('button',name='Muat lebih banyak',exact=True)).to_have_count(0);ok('pagination-refresh')
    page.locator('.conv-pane select').select_option('human');page.wait_for_timeout(500)
    assert page.locator('.conv .badge--success').count()==0;ok('status-filter')
    page.locator('.conv-pane select').select_option('');page.get_by_placeholder('Cari nama atau nomor...').fill('Contact 080');page.wait_for_timeout(800)
    expect(page.locator('.conv')).to_have_count(1);ok('server-search')
    page.get_by_placeholder('Cari nama atau nomor...').fill('');page.wait_for_timeout(600);page.locator('.conv').first.click();page.wait_for_timeout(1200)
    page.set_viewport_size({'width':390,'height':844});page.wait_for_timeout(500)
    sizes=page.evaluate("({width:document.documentElement.scrollWidth,viewport:innerWidth,composerBottom:document.querySelector('.composer').getBoundingClientRect().bottom,height:innerHeight})")
    page.screenshot(path=str(OUT/'inbox-mobile.png'))
    assert sizes['width']<=sizes['viewport'],sizes
    assert sizes['composerBottom']<=sizes['height']+5,sizes
    ok('mobile-composer',sizes=sizes)
    page.set_viewport_size({'width':1440,'height':1000})
    view('leads');page.get_by_placeholder('Cari lead...').fill('Lead 070');page.wait_for_timeout(600)
    expect(page.get_by_role('cell',name='Lead 070',exact=True)).to_be_visible();ok('lead-server-search')
    view('kb');page.locator('#d-title').fill('QA Draft');page.locator('#d-content').fill('Alpha harga Rp 100.000');view('leads');view('kb')
    expect(page.locator('#d-content')).to_have_value('Alpha harga Rp 100.000');page.get_by_role('button',name='Simpan dan indeks').click();page.wait_for_timeout(700)
    expect(page.get_by_role('button',name='QA Draft',exact=True)).to_be_visible();ok('knowledge-draft-ingest')
    for name in ['usage','operations','settings']:
        view(name);assert 'Gagal memuat' not in page.locator('#content').inner_text();page.screenshot(path=str(OUT/(name+'.png')),full_page=True);ok('view-'+name)
    view('leads')
    page.evaluate("""async()=>{const {endpoints}=await import('/js/core/api.js');const original=endpoints.listConversations;endpoints.listConversations=async(...args)=>{const r=await original(...args);await new Promise(r=>setTimeout(r,1200));return r;};} """)
    page.evaluate("location.hash='#/t/"+tid+"/inbox'");page.wait_for_timeout(100);page.evaluate("location.hash='#/t/"+tid+"/leads'");page.wait_for_timeout(1700)
    expect(page.get_by_role('heading',name='Lead',exact=True)).to_be_visible();expect(page.locator('.inbox')).to_have_count(0);ok('navigation-race-fixed')
    page.goto(BASE);page.locator('[name=name]').fill('Beta User');page.locator('[name=company]').fill('Beta Company');page.locator('[name=contact]').fill('user@example.com')
    # The landing form now creates a trial tenant and hands back its key once.
    page.get_by_role('button',name='Buat akun percobaan').click()
    expect(page.locator('.signup-done')).to_be_visible();expect(page.locator('.signup-key code')).to_contain_text('pk_');ok('self-serve-signup')
    # The beta queue is a card pipeline now, not a table.
    page.goto(BASE+'/app/#/beta-requests');expect(page.locator('.tile-title').filter(has_text='Beta Company').first).to_be_visible();ok('beta-admin-inbox')
    assert not errors,errors;ok('no-browser-errors');browser.close()
