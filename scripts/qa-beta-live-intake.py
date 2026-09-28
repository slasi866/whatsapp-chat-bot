"""Exercises the deployed webhook/Queue/D1 with synthetic media and NO WhatsApp credentials."""
import hashlib, hmac, json, re, time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BASE = 'https://pesat-wa-bot.pesat-wa-bot.workers.dev'
config = (ROOT / '.dev.vars').read_text()
def secret(name):
    return re.search(r'^' + name + r'\s*=\s*(.+)$', config, re.M)[1].strip().strip('\"\'')

with sync_playwright() as p:
    ctx = p.request.new_context(base_url=BASE, extra_http_headers={'Authorization':'Bearer ' + secret('ADMIN_API_KEY')})
    def api(method, path, body=None):
        r = ctx.fetch('/api' + path, method=method, data=body)
        assert r.ok, (method, path, r.status, r.text()[:200])
        return r.json()
    stamp = str(int(time.time()))
    phone_id = '99999' + stamp
    tenant = api('POST', '/tenants', {'name':'QA Synthetic Intake','slug':'qa-intake-' + stamp,'wa_phone_number_id':phone_id})['tenant']
    assert not tenant['wa_token_set']
    prefix = '/tenants/' + tenant['id']
    result = {'environment':'deployed Worker + Queue + D1; synthetic webhook; no Meta delivery', 'checks':[]}
    try:
        body = json.dumps({'entry':[{'changes':[{'value':{'metadata':{'phone_number_id':phone_id},
            'messages':[{'id':'qa-' + stamp + '-' + kind,'from':'620000000000','type':kind,'timestamp':stamp} for kind in ['image','audio','document']]}}]}]})
        signature = hmac.new(secret('META_APP_SECRET').encode(), body.encode(), hashlib.sha256).hexdigest()
        for _ in range(2):
            response = ctx.post('/webhook/whatsapp', data=body, headers={'x-hub-signature-256':'sha256=' + signature})
            assert response.status == 200, response.status
        for attempt in range(30):
            conversations = api('GET', prefix + '/conversations')['conversations']
            if conversations:
                messages = api('GET', prefix + '/conversations/' + conversations[0]['id'] + '/messages')['messages']
                if len(messages) == 3: break
            time.sleep(2)
        assert len(conversations) == 1 and len(messages) == 3
        assert {m['media_type'] for m in messages} == {'image','audio','document'}
        assert all(m['role'] == 'user' for m in messages)
        result['checks'].append('duplicate webhook delivered exactly three media transcripts through real Queue')
        jobs = api('GET', prefix + '/operations?kind=jobs')['items']
        assert len(jobs) == 3 and all(j['status'] == 'failed' for j in jobs)
        result['checks'].append('missing WhatsApp credentials recorded as visible failed jobs')
        assert api('GET', prefix + '/operations?kind=outbound')['items'] == []
        result['checks'].append('no outbound was generated or sent')
    except Exception as error:
        result['passed'] = False
        result['error'] = str(error)
        raise
    finally:
        api('DELETE', prefix)
        result['checks'].append('synthetic QA tenant removed')
        ctx.dispose()
        (ROOT / 'docs/qa-beta-fixes/live-intake.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
    (ROOT / 'docs/qa-beta-fixes/live-intake.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
    print(json.dumps(result), flush=True)
