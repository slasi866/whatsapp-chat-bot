import json, re, time, hashlib
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'docs' / 'qa-2026-09-16'
OUT.mkdir(exist_ok=True)
BASE = 'https://pesat-wa-bot.pesat-wa-bot.workers.dev'
key = re.search(r'^ADMIN_API_KEY\s*=\s*(.+)$', (ROOT / '.dev.vars').read_text(), re.M)[1].strip().strip('\"\'')
results = []
def log(name, **data):
    results.append(dict(name=name, **data))
    print(json.dumps(results[-1], ensure_ascii=True), flush=True)
    (OUT / 'browser-results.json').write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(viewport={'width':1440,'height':1000})
    page = ctx.new_page()
    page.on('pageerror', lambda e: log('pageerror', error=str(e)))
    page.goto(BASE, wait_until='domcontentloaded')
    page.wait_for_timeout(1200)
    log('landing', title=page.title(), broken_anchors=page.evaluate("Array.from(document.querySelectorAll('a[href^=\"#\"]')).filter(a=>!document.getElementById(a.hash.slice(1))).map(a=>a.getAttribute('href'))"), contact=page.locator('#kontak').inner_text())
    for item in page.locator('details').all():
        item.locator('summary').click()
    log('faq', total=page.locator('details').count(), opened=page.locator('details[open]').count())
    page.goto(BASE+'/app/', wait_until='domcontentloaded')
    page.locator('#api-key').fill(key)
    page.get_by_role('button', name='Masuk', exact=True).click()
    page.wait_for_timeout(1800)
    log('login', title=page.title(), text=page.locator('body').inner_text()[:1600])
    if page.locator('#api-key').count():
        raise RuntimeError('Admin login did not succeed')
    def api(method, path, body=None):
        r=ctx.request.fetch(BASE+'/api'+path,method=method,headers={'Authorization':'Bearer '+key},data=body)
        try: data=r.json()
        except: data={'text':r.text()[:300]}
        return r.status,data
    # Compare deployed JS to working tree without touching existing tenant data.
    for file in ['js/views/inbox.js','js/views/settings.js','js/views/knowledge.js','js/main.js']:
        r=ctx.request.get(BASE+'/'+file)
        local=(ROOT/'public'/file).read_text(encoding='utf-8').replace('\r\n','\n')
        log('version', file=file, matches_local=r.text().replace('\r\n','\n')==local)
    page.get_by_role('link',name='+ Tenant baru',exact=True).click()
    page.locator('#f-name').fill('QA Beta 20260916')
    page.locator('#f-slug').fill('qa-beta-'+str(int(time.time())))
    if page.get_by_role('button',name='Panduan ambil token Meta').count():
        page.get_by_role('button',name='Panduan ambil token Meta').click()
        log('meta-guide', text=page.locator('[role=dialog]').inner_text()[:800])
        page.keyboard.press('Escape')
    else: log('meta-guide', available=False)
    page.get_by_role('button',name='Buat tenant',exact=True).click()
    page.get_by_role('button',name='Sudah saya simpan').wait_for()
    page.get_by_role('button',name='Sudah saya simpan').click()
    page.wait_for_timeout(1200)
    log('create-tenant', url=page.url, text=page.locator('body').inner_text()[:700])
    tenant=page.url.split('/t/')[1].split('/')[0]
    (OUT/'test-tenant.json').write_text(json.dumps({'id':tenant,'base':BASE}),encoding='utf-8')
    def view(name):
        page.goto(BASE+'/app/#/t/'+tenant+'/'+name)
        page.wait_for_timeout(950)
    for name in ['inbox','leads','usage','settings','kb']:
        view(name)
        log('view-'+name,text=page.locator('body').inner_text()[-1700:])
        page.screenshot(path=str(OUT/(name+'-desktop.png')),full_page=True)
    view('settings')
    page.locator('#s-name').fill('QA Beta Edited')
    page.get_by_role('button',name='Simpan perubahan').click()
    page.wait_for_timeout(700)
    log('settings-save-empty-persona', notices=page.locator('.notice,.toast').all_inner_texts())
    page.locator('#s-persona').fill('QA beta fixture. No real customer messaging.')
    page.get_by_role('button',name='Simpan perubahan').click()
    page.wait_for_timeout(700)
    log('settings-save-with-persona', notices=page.locator('.notice,.toast').all_inner_texts())
    page.locator('#s-name').fill('')
    page.get_by_role('button',name='Simpan perubahan').click()
    page.wait_for_timeout(700)
    log('settings-empty-name', notices=page.locator('.notice,.toast').all_inner_texts())
    page.locator('#s-name').fill('QA Beta Edited')
    page.locator('#s-phone').fill('not-a-phone-id')
    page.get_by_role('button',name='Simpan perubahan').click()
    page.wait_for_timeout(700)
    log('settings-invalid-phone', notices=page.locator('.notice,.toast').all_inner_texts())
    page.goto(BASE+'/app/#/tenants')
    page.wait_for_timeout(800)
    log('invalid-phone-badge', text=page.get_by_role('row').filter(has_text='QA Beta Edited').inner_text())
    view('settings')
    page.locator('#s-phone').fill('')
    page.locator('#s-quota').fill('0')
    page.get_by_role('button',name='Simpan perubahan').click()
    page.wait_for_timeout(700)
    view('usage')
    log('zero-quota', text=page.locator('body').inner_text())
    view('kb')
    page.locator('#d-title').fill('QA Harga')
    page.locator('#d-content').fill('Produk Alpha harga Rp 100.000. Produk Beta harga Rp 200.000. Pengiriman ke Jakarta 2 hari.')
    page.get_by_role('button',name='Simpan dan indeks').click()
    page.wait_for_timeout(5000)
    log('kb-ingest',text=page.locator('body').inner_text()[-1800:])
    page.get_by_role('button',name='Simpan dan indeks').wait_for(state='visible')
    for query in ['Berapa harga Produk Alpha?', 'halo', 'saya mau beli', 'bisa lebih murah?']:
        page.locator('#q').fill(query)
        page.get_by_role('button',name='Cari',exact=True).click()
        page.wait_for_timeout(2300)
        log('retrieval', query=query, text=page.locator('.passage,.notice--warn,.notice--danger').all_inner_texts())
    for name in ['inbox','settings','usage','kb','leads']:
        view(name)
        page.set_viewport_size({'width':390,'height':844})
        page.wait_for_timeout(400)
        log('mobile-'+name, sizes=page.evaluate('({viewport:innerWidth,body:document.body.scrollWidth,html:document.documentElement.scrollWidth})'))
        page.screenshot(path=str(OUT/(name+'-mobile.png')),full_page=True)
        page.set_viewport_size({'width':1440,'height':1000})
    view('settings')
    if page.get_by_role('button',name='Cek provider tenant ini').count():
        page.get_by_role('button',name='Cek provider tenant ini').click()
        page.wait_for_timeout(10000)
        log('diagnostics',text=page.locator('[role=dialog]').all_inner_texts())
    else: log('diagnostics',available=False)
    if page.locator('[role=dialog]').count(): page.keyboard.press('Escape')
    page.get_by_role('button',name='Rotasi API key',exact=True).click()
    page.get_by_role('button',name='Rotasi sekarang',exact=True).click()
    page.get_by_role('button',name='Sudah saya simpan').wait_for()
    page.get_by_role('button',name='Sudah saya simpan').click()
    log('rotate-key',success=True)
    page.get_by_role('button',name='Hapus tenant',exact=True).click()
    page.get_by_role('button',name='Hapus permanen',exact=True).click()
    page.wait_for_timeout(1600)
    log('delete-qa-tenant',url=page.url,notices=page.locator('.toast').all_inner_texts())
    browser.close()
