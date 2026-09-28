"""Live release verification. Creates and deletes its own QA tenant; never sends WhatsApp."""
import json, re, time
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'docs' / 'qa-beta-fixes'
OUT.mkdir(exist_ok=True)
BASE = 'https://pesat-wa-bot.pesat-wa-bot.workers.dev'
key = re.search(r'^ADMIN_API_KEY\s*=\s*(.+)$', (ROOT / '.dev.vars').read_text(), re.M)[1].strip().strip('\"\'')
results = []

def passed(name, **data):
    results.append(dict(test=name, passed=True, **data))
    print(json.dumps(results[-1]), flush=True)
    (OUT / 'live-smoke.json').write_text(json.dumps(results, indent=2), encoding='utf-8')

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    ctx = browser.new_context(viewport={'width': 1440, 'height': 1000})
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    def api(method, path, body=None, expected=200):
        response = ctx.request.fetch(BASE + '/api' + path, method=method,
            headers={'Authorization': 'Bearer ' + key}, data=body, timeout=120000)
        assert response.status == expected, (method, path, response.status, response.text()[:200])
        return response.json()
    health = ctx.request.get(BASE + '/health').json()
    assert health['ok'] and health['schema'] == 5
    passed('deployed-version-schema', version=health['version'], schema=health['schema'])
    for file in ['js/views/inbox.js', 'js/views/settings.js', 'js/views/knowledge.js', 'js/main.js', 'css/views.css']:
        remote = ctx.request.get(BASE + '/' + file).text().replace('\r\n', '\n')
        assert remote == (ROOT / 'public' / file).read_text(encoding='utf-8').replace('\r\n', '\n'), file
    passed('deployed-assets-match-workspace')
    providers = api('GET', '/providers')['providers']
    assert {'pesat','openai','anthropic','deepseek','custom'} <= {item['id'] for item in providers}
    passed('providers-route-live')
    tenant = api('POST', '/tenants', {'name': 'QA Release Smoke', 'slug': 'qa-release-' + str(int(time.time())), 'persona': ''}, 201)['tenant']
    tid = tenant['id']
    prefix = '/tenants/' + tid
    try:
        api('PATCH', prefix, {'name': 'QA Release Verified', 'persona': ''})
        api('PATCH', prefix, {'wa_phone_number_id': 'not-a-phone-id'}, 400)
        saved = api('GET', prefix)['tenant']
        assert not saved['wa_token_set'] and not saved.get('wa_verified_at')
        passed('blank-persona-and-whatsapp-validation')
        page.goto(BASE + '/app/')
        page.locator('#api-key').fill(key)
        page.get_by_role('button', name='Masuk', exact=True).click()
        expect(page.get_by_role('heading', name='Daftar tenant', exact=True)).to_be_visible()
        passed('live-admin-login')
        for route, heading in [('settings','Pengaturan'), ('inbox',''), ('kb','Knowledge base'), ('operations','Operasional')]:
            page.goto(BASE + '/app/#/t/' + tid + '/' + route)
            if heading: expect(page.get_by_role('heading', name=heading, exact=True)).to_be_visible(timeout=15000)
            else: expect(page.locator('.inbox')).to_be_visible(timeout=15000)
            assert 'Gagal memuat' not in page.locator('#content').inner_text()
        page.goto(BASE + '/app/#/t/' + tid + '/settings')
        expect(page.get_by_role('button', name='Cek provider tenant ini')).to_be_visible()
        expect(page.get_by_role('button', name='Panduan ambil token Meta')).to_be_visible()
        page.screenshot(path=str(OUT / 'live-settings.png'), full_page=True)
        passed('live-admin-pages-and-meta-guide')
        doc = api('POST', prefix + '/documents', {'title':'QA Prices','content':'Produk Alpha harganya Rp 100.000. Produk Beta harganya Rp 200.000.'}, 201)
        assert doc['status'] == 'indexing'
        for attempt in range(36):
            rows = api('GET', prefix + '/documents')['documents']
            status = next(row['status'] for row in rows if row['id'] == doc['documentId'])
            if status == 'ready': break
            assert status != 'failed', rows
            page.wait_for_timeout(5000)
        assert status == 'ready', status
        chunks = api('POST', prefix + '/search', {'query':'Berapa harga produk Alpha?'})['chunks']
        assert any('100.000' in item['text'] for item in chunks), chunks
        duplicate = api('POST', prefix + '/documents', {'title':'QA Prices','content':'Produk Alpha harganya Rp 100.000. Produk Beta harganya Rp 200.000.'})
        assert duplicate['deduplicated'] and duplicate['status'] == 'ready'
        passed('live-indexing-ready-retrieval-dedup')
        probe = api('GET', prefix + '/diagnostics/llm')
        assert probe['tool_calling'], probe
        passed('live-provider-both-tools', tools=probe['tools_called'], elapsed_ms=probe['elapsed_ms'])
        readiness = api('GET', prefix + '/readiness')
        assert not readiness['ready']
        assert not next(item['ok'] for item in readiness['checks'] if item['key'] == 'delivery')
        passed('no-false-live-whatsapp-readiness')
        assert not errors, errors
        passed('live-no-browser-errors')
    finally:
        api('DELETE', prefix)
        passed('qa-tenant-cleanup')
        browser.close()
