import { store } from '../core/store.js';

/**
 * Floating In-App AI Assistant + Bug/Feature Ticket widget (JDP AI Fixer Skill).
 *
 * Guarantees:
 * - No direct code/DB mutation: mutating tool calls create a pending action
 *   and require an explicit 2-step confirmation click ("Ya, lanjutkan").
 * - Uses Bearer auth from the active session (store.key).
 */

let mountedEl = null;

function injectStyles() {
  if (document.getElementById('asisten-chat-styles')) return;
  const style = document.createElement('style');
  style.id = 'asisten-chat-styles';
  style.textContent = `
    .asisten-fab {
      position: fixed; right: 20px; bottom: 20px; z-index: 9990;
      display: inline-flex; align-items: center; gap: 8px;
      height: 46px; padding: 0 18px; border-radius: 999px;
      background: linear-gradient(135deg, #00d68f, #00a8a8);
      color: #062118; font-weight: 700; font-size: 13px; border: none;
      box-shadow: 0 8px 24px rgba(0, 214, 143, 0.35); cursor: pointer;
    }
    .asisten-panel {
      position: fixed; right: 20px; bottom: 76px; z-index: 9991;
      width: min(380px, calc(100vw - 24px)); height: min(520px, calc(100vh - 104px));
      display: flex; flex-direction: column; overflow: hidden;
      background: #0d1624; color: #f2f7f8;
      border: 1px solid rgba(255,255,255,0.14); border-radius: 16px;
      box-shadow: 0 18px 48px rgba(0,0,0,0.55); font-family: inherit;
    }
    .asisten-head {
      padding: 12px 14px; border-bottom: 1px solid rgba(255,255,255,0.08);
      display: flex; align-items: center; justify-content: space-between;
      background: #09121d;
    }
    .asisten-tabs {
      display: flex; gap: 4px; padding: 8px 10px;
      border-bottom: 1px solid rgba(255,255,255,0.08); background: #09121d;
    }
    .asisten-tab {
      flex: 1; padding: 6px 8px; border-radius: 8px; border: 1px solid transparent;
      background: transparent; color: #9fb0c0; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .asisten-tab.active {
      background: rgba(0,214,143,0.14); border-color: rgba(0,214,143,0.4); color: #00d68f;
    }
    .asisten-body {
      flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px;
    }
    .asisten-msg {
      padding: 9px 12px; border-radius: 12px; font-size: 13px; line-height: 1.45;
      white-space: pre-wrap; max-width: 88%;
    }
    .asisten-msg.user { align-self: flex-end; background: #0f4c45; color: #ecfdf5; }
    .asisten-msg.assistant { align-self: flex-start; background: #162235; color: #e2e8f0; }
    .asisten-confirm {
      border: 1px solid rgba(251,191,36,0.45); background: rgba(251,191,36,0.08);
      border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px;
      font-size: 12px;
    }
    .asisten-row { display: flex; gap: 6px; }
    .asisten-btn {
      border: 1px solid rgba(255,255,255,0.18); background: #162235; color: #e2e8f0;
      padding: 6px 10px; border-radius: 8px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .asisten-btn.primary { background: #00d68f; color: #062118; border-color: #00d68f; }
    .asisten-foot {
      padding: 10px; border-top: 1px solid rgba(255,255,255,0.08);
      display: flex; gap: 6px; background: #09121d;
    }
    .asisten-input, .asisten-textarea {
      width: 100%; background: #07101b; color: #f2f7f8;
      border: 1px solid rgba(255,255,255,0.16); border-radius: 10px;
      padding: 8px 10px; font-size: 13px; font-family: inherit;
    }
    .asisten-ticket {
      border: 1px solid rgba(255,255,255,0.1); border-radius: 10px; padding: 9px 10px;
      background: #101b2d; font-size: 12px; display: flex; flex-direction: column; gap: 4px;
    }
    .asisten-badge {
      display: inline-block; padding: 2px 7px; border-radius: 999px; font-size: 10px;
      font-weight: 700; background: rgba(56,189,248,0.16); color: #7dd3fc;
    }
  `;
  document.head.appendChild(style);
}

async function apiCall(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(store.key ? { Authorization: `Bearer ${store.key}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export function destroyAsistenChat() {
  mountedEl?.remove();
  mountedEl = null;
}

export function initAsistenChat() {
  destroyAsistenChat();
  injectStyles();

  const root = document.createElement('div');
  root.id = 'asisten-chat-root';
  let open = false;
  let activeTab = 'chat';

  const fab = document.createElement('button');
  fab.type = 'button';
  fab.className = 'asisten-fab';
  fab.textContent = 'Asisten AI & Tiket';

  const panel = document.createElement('div');
  panel.className = 'asisten-panel';
  panel.hidden = true;

  const body = document.createElement('div');
  body.className = 'asisten-body';

  const foot = document.createElement('div');
  foot.className = 'asisten-foot';

  const head = document.createElement('div');
  head.className = 'asisten-head';
  head.innerHTML = `<strong style="font-size:13px;">Asisten AI & Laporan Tiket</strong>`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'asisten-btn';
  closeBtn.textContent = 'Tutup';
  closeBtn.onclick = () => { open = false; panel.hidden = true; };
  head.appendChild(closeBtn);

  const tabs = document.createElement('div');
  tabs.className = 'asisten-tabs';
  const tabDefs = [
    ['chat', 'Chat'],
    ['bug', 'Lapor Bug'],
    ['feature', 'Minta Fitur'],
    ['tickets', 'Tiket'],
  ];
  const tabEls = {};
  for (const [key, label] of tabDefs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'asisten-tab';
    b.textContent = label;
    b.onclick = () => setTab(key);
    tabEls[key] = b;
    tabs.appendChild(b);
  }

  panel.append(head, tabs, body, foot);
  root.append(fab, panel);
  document.body.appendChild(root);
  mountedEl = root;

  fab.onclick = () => {
    open = !open;
    panel.hidden = !open;
    if (open) setTab(activeTab);
  };

  function renderPendingCard(pa) {
    const card = document.createElement('div');
    card.className = 'asisten-confirm';
    const title = document.createElement('div');
    title.innerHTML = `<strong>Konfirmasi Aksi</strong>`;
    const desc = document.createElement('div');
    desc.textContent = pa.summary || `Jalankan ${pa.tool}?`;
    const row = document.createElement('div');
    row.className = 'asisten-row';
    const yes = document.createElement('button');
    yes.type = 'button';
    yes.className = 'asisten-btn primary';
    yes.textContent = 'Ya, lanjutkan';
    const no = document.createElement('button');
    no.type = 'button';
    no.className = 'asisten-btn';
    no.textContent = 'Batal';
    const decide = async (approve) => {
      yes.disabled = true;
      no.disabled = true;
      try {
        const res = await apiCall('/chat/confirm', {
          method: 'POST',
          body: JSON.stringify({ action_id: pa.id, approve }),
        });
        card.textContent = approve
          ? `Tiket dibuat (${res.ticket?.id ?? ''}, status: ${res.ticket?.status ?? 'antri'}).`
          : 'Aksi dibatalkan.';
      } catch (err) {
        card.textContent = err.message;
      }
    };
    yes.onclick = () => decide(true);
    no.onclick = () => decide(false);
    row.append(yes, no);
    card.append(title, desc, row);
    body.appendChild(card);
  }

  async function renderChat() {
    body.innerHTML = '';
    foot.style.display = 'flex';
    foot.innerHTML = '';
    const inp = document.createElement('input');
    inp.className = 'asisten-input';
    inp.placeholder = 'Tanya atau bilang: lapor bug ...';
    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'asisten-btn primary';
    send.textContent = 'Kirim';
    foot.append(inp, send);

    try {
      const s = await apiCall('/chat/session');
      if (!s.messages?.length) {
        const welcome = document.createElement('div');
        welcome.className = 'asisten-msg assistant';
        welcome.textContent = 'Halo! Saya Asisten AI internal. Saya bisa bantu cek tiket atau membuat laporan bug/fitur (selalu dengan konfirmasi 2 langkah).';
        body.appendChild(welcome);
      }
      for (const m of s.messages ?? []) {
        const el = document.createElement('div');
        el.className = `asisten-msg ${m.role === 'user' ? 'user' : 'assistant'}`;
        el.textContent = m.content;
        body.appendChild(el);
      }
      for (const pa of s.pending_actions ?? []) renderPendingCard(pa);
      body.scrollTop = body.scrollHeight;
    } catch (err) {
      const e = document.createElement('div');
      e.className = 'asisten-msg assistant';
      e.textContent = err.message;
      body.appendChild(e);
    }

    const doSend = async () => {
      const msg = inp.value.trim();
      if (!msg) return;
      inp.value = '';
      send.disabled = true;
      const u = document.createElement('div');
      u.className = 'asisten-msg user';
      u.textContent = msg;
      body.appendChild(u);
      body.scrollTop = body.scrollHeight;
      try {
        const res = await apiCall('/chat/message', {
          method: 'POST',
          body: JSON.stringify({ message: msg, page_url: location.href }),
        });
        const a = document.createElement('div');
        a.className = 'asisten-msg assistant';
        a.textContent = res.reply;
        body.appendChild(a);
        if (res.pending_action) renderPendingCard(res.pending_action);
        body.scrollTop = body.scrollHeight;
      } catch (err) {
        const e = document.createElement('div');
        e.className = 'asisten-msg assistant';
        e.textContent = err.message;
        body.appendChild(e);
      } finally {
        send.disabled = false;
      }
    };
    send.onclick = doSend;
    inp.onkeydown = (e) => { if (e.key === 'Enter') doSend(); };
  }

  function renderTicketForm(type) {
    body.innerHTML = '';
    foot.style.display = 'none';
    const info = document.createElement('div');
    info.className = 'asisten-msg assistant';
    info.textContent = type === 'bug'
      ? 'Laporkan kendala/bug. Tiket langsung masuk antrian AI Fixer CI.'
      : 'Ajukan ide fitur baru. Admin akan review & menyetujui sebelum dikerjakan.';
    const title = document.createElement('input');
    title.className = 'asisten-input';
    title.placeholder = type === 'bug' ? 'Judul singkat bug' : 'Judul singkat fitur';
    const desc = document.createElement('textarea');
    desc.className = 'asisten-textarea';
    desc.rows = 5;
    desc.placeholder = type === 'bug' ? 'Jelaskan masalah & langkah kejadian...' : 'Jelaskan fitur yang dibutuhkan...';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'asisten-btn primary';
    btn.textContent = type === 'bug' ? 'Kirim Laporan Bug' : 'Kirim Permintaan Fitur';
    const status = document.createElement('div');
    status.style.fontSize = '12px';

    btn.onclick = async () => {
      if (desc.value.trim().length < 5) {
        status.textContent = 'Deskripsi minimal 5 karakter.';
        return;
      }
      btn.disabled = true;
      status.textContent = 'Mengirim...';
      try {
        const res = await apiCall('/tickets', {
          method: 'POST',
          body: JSON.stringify({
            type,
            title: title.value.trim(),
            description: desc.value.trim(),
            page_url: location.href,
          }),
        });
        status.textContent = `Berhasil! Tiket ${res.ticket?.id} (${res.ticket?.status}).`;
        title.value = '';
        desc.value = '';
      } catch (err) {
        status.textContent = err.message;
      } finally {
        btn.disabled = false;
      }
    };
    body.append(info, title, desc, btn, status);
  }

  async function renderTickets() {
    body.innerHTML = 'Memuat tiket...';
    foot.style.display = 'none';
    try {
      const res = await apiCall('/tickets');
      body.innerHTML = '';
      const list = res.tickets ?? [];
      if (!list.length) {
        body.innerHTML = '<div class="asisten-msg assistant">Belum ada tiket.</div>';
        return;
      }
      for (const t of list) {
        const card = document.createElement('div');
        card.className = 'asisten-ticket';
        const top = document.createElement('div');
        top.style.display = 'flex';
        top.style.justifyContent = 'space-between';
        top.style.gap = '6px';
        const name = document.createElement('strong');
        name.textContent = t.title || t.id;
        const b = document.createElement('span');
        b.className = 'asisten-badge';
        b.textContent = t.status;
        top.append(name, b);
        const sub = document.createElement('div');
        sub.style.color = '#9fb0c0';
        sub.textContent = `${t.type} · ${t.id}${t.fix_attempts ? ` · percobaan ${t.fix_attempts}` : ''}`;
        card.append(top, sub);
        if (t.status === 'menunggu_verifikasi') {
          const okBtn = document.createElement('button');
          okBtn.type = 'button';
          okBtn.className = 'asisten-btn primary';
          okBtn.textContent = 'Sudah Beres';
          okBtn.onclick = async () => {
            await apiCall(`/tickets/${t.id}/verify`, { method: 'POST', body: JSON.stringify({ ok: true }) });
            renderTickets();
          };
          card.appendChild(okBtn);
        }
        body.appendChild(card);
      }
    } catch (err) {
      body.textContent = err.message;
    }
  }

  function setTab(key) {
    activeTab = key;
    for (const [k, el] of Object.entries(tabEls)) el.classList.toggle('active', k === key);
    if (key === 'chat') renderChat();
    else if (key === 'bug') renderTicketForm('bug');
    else if (key === 'feature') renderTicketForm('feature');
    else if (key === 'tickets') renderTickets();
  }
}
