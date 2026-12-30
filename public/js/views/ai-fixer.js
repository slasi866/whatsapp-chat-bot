import { h, mount } from '../core/dom.js';
import { api } from '../core/api.js';
import { toast } from '../core/toast.js';
import { pageHead } from '../components/shell.js';
import { badge, button, card, cardBody, cardHead, field, input, notice, setLoading } from '../components/ui.js';

export function skeleton() {
  return h('div', {}, pageHead('AI Fixer & Tiket', 'Memuat...'));
}

export async function render() {
  const [cfg, tData] = await Promise.all([
    api.get('/platform/settings/ai'),
    api.get('/platform/tickets'),
  ]);

  const enabledToggle = h('input', { type: 'checkbox', checked: Boolean(cfg.ai_fixer_enabled) });
  const repoInput = input({ id: 'af-repo', value: cfg.github_repo || 'slasi866/whatsapp-chat-bot' });
  const maxAttemptsInput = input({ id: 'af-attempts', type: 'number', value: String(cfg.ai_max_attempts ?? 3), min: '1', max: '10' });
  const maxStepsInput = input({ id: 'af-steps', type: 'number', value: String(cfg.llm_max_steps ?? 40), min: '5', max: '60' });

  const saveBtn = button({
    label: 'Simpan Pengaturan',
    variant: 'primary',
    onClick: async () => {
      setLoading(saveBtn, true);
      try {
        await api.put('/platform/settings/ai', {
          ai_fixer_enabled: enabledToggle.checked,
          github_repo: repoInput.value.trim(),
          ai_max_attempts: Number(maxAttemptsInput.value || 3),
          llm_max_steps: Number(maxStepsInput.value || 40),
        });
        toast('Pengaturan AI Fixer disimpan.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        setLoading(saveBtn, false);
      }
    },
  });

  const ticketSlot = h('div', { class: 'col', style: { gap: '10px' } });

  async function refreshTickets() {
    const fresh = await api.get('/platform/tickets');
    const list = fresh.tickets ?? [];
    if (!list.length) {
      mount(ticketSlot, notice('Belum ada laporan bug atau permintaan fitur.', 'info'));
      return;
    }
    mount(
      ticketSlot,
      ...list.map((t) => {
        const actions = [];
        if (t.status === 'menunggu_approval') {
          actions.push(
            button({
              label: 'Setujui & Jalankan',
              size: 'sm',
              variant: 'primary',
              onClick: async () => {
                await api.post(`/platform/tickets/${t.id}/approve`, {});
                toast('Tiket disetujui.', 'success');
                refreshTickets();
              },
            }),
            button({
              label: 'Tolak',
              size: 'sm',
              variant: 'danger',
              onClick: async () => {
                await api.post(`/platform/tickets/${t.id}/reject`, { note: 'Ditolak admin.' });
                toast('Tiket ditolak.', 'info');
                refreshTickets();
              },
            }),
          );
        } else if (['antri', 'eskalasi', 'revisi', 'gagal'].includes(t.status)) {
          actions.push(
            button({
              label: 'Jalankan Fixer',
              size: 'sm',
              onClick: async () => {
                const res = await api.post(`/platform/tickets/${t.id}/dispatch`, {});
                toast(res.dispatch?.ok ? 'Fixer dipicu di GitHub Actions.' : (res.dispatch?.error || 'Dispatch gagal.'), res.dispatch?.ok ? 'success' : 'error');
                refreshTickets();
              },
            }),
          );
        }

        return card(
          cardHead(
            `${t.type.toUpperCase()} · ${t.title || t.id}`,
            badge(t.status, t.status === 'selesai' ? 'success' : t.status === 'eskalasi' ? 'danger' : 'info', true),
          ),
          cardBody(
            h('div', { class: 'col', style: { gap: '8px' } },
              h('p', { class: 't-sm', text: t.description }),
              h('span', { class: 't-xs faint', text: `ID: ${t.id} · Pelapor: ${t.reporter_email || t.reporter_nama || '-'} · Percobaan: ${t.fix_attempts}` }),
              t.last_error ? notice(t.last_error, 'warn') : null,
              actions.length ? h('div', { class: 'row wrap', style: { gap: '8px' } }, ...actions) : null,
            ),
          ),
        );
      }),
    );
  }

  // Initial render from prefetched tData
  const initialTickets = tData.tickets ?? [];
  if (!initialTickets.length) {
    mount(ticketSlot, notice('Belum ada laporan bug atau permintaan fitur.', 'info'));
  } else {
    refreshTickets();
  }

  return h(
    'div',
    { class: 'col', style: { gap: '16px', maxWidth: '920px' } },
    pageHead('AI Fixer & Tiket', 'Kelola asisten AI internal, laporan bug, persetujuan fitur, dan GitHub Actions AI Fixer.'),
    card(
      cardHead('Pengaturan AI Fixer', badge(`${cfg.llm?.model || 'deepseek-chat'}`, 'brand', true)),
      cardBody(
        h('div', { class: 'col', style: { gap: '14px' } },
          h('div', { class: 'row wrap', style: { gap: '10px' } },
            badge(`FIXER_TOKEN: ${cfg.fixer_token_set ? 'terpasang' : 'belum diisi'}`, cfg.fixer_token_set ? 'success' : 'warn', true),
            badge(`GITHUB_TOKEN: ${cfg.github_token_set ? 'terpasang' : 'belum diisi'}`, cfg.github_token_set ? 'success' : 'warn', true),
          ),
          h('label', { class: 'row', style: { gap: '8px', alignItems: 'center' } }, enabledToggle, h('span', { text: 'Aktifkan AI Fixer otomatis untuk tiket bug & fitur yang disetujui' })),
          h('div', { class: 'grid form' },
            field({ label: 'GitHub Repository', id: 'af-repo', control: repoInput }),
            field({ label: 'Maks. percobaan sebelum eskalasi', id: 'af-attempts', control: maxAttemptsInput }),
            field({ label: 'Maks. langkah LLM per run', id: 'af-steps', control: maxStepsInput }),
          ),
          h('div', { class: 'row' }, saveBtn),
        ),
      ),
    ),
    card(
      cardHead('Daftar Tiket Bug & Fitur'),
      cardBody(ticketSlot),
    ),
  );
}
