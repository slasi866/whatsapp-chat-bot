import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { confirmDialog, infoDialog } from '../core/modal.js';
import { toast } from '../core/toast.js';
import { button, copyField, notice, setLoading } from './ui.js';

/**
 * Handing a company its login.
 *
 * A tenant signs in with an API key that is stored hashed, so it can be shown
 * exactly once, at creation. Until now nothing in the console could reissue or
 * re-send it: a client who lost the key was simply stuck, and the owner had no
 * screen to look at. This is that screen — it issues a fresh key, shows the
 * one-click link that carries it, and writes the message to send, so handing
 * over access is one action instead of a support conversation.
 */
function loginUrl() {
  return `${location.origin}/app/`;
}

function oneClickLink(key) {
  return `${loginUrl()}#k=${key}`;
}

/** The message the owner sends the client, ready to paste into WhatsApp. */
function handoverMessage(tenant, key) {
  return [
    `Halo ${tenant.name},`,
    '',
    'Berikut akses ke dashboard chatbot WhatsApp Anda.',
    '',
    `Buka: ${loginUrl()}`,
    `API key: ${key}`,
    '',
    'Atau klik link ini untuk langsung masuk tanpa menempel key:',
    oneClickLink(key),
    '',
    'Di dalam dashboard ada panduan "Mulai di sini" berisi 5 langkah sampai bot siap melayani customer.',
    '',
    'Simpan key ini baik-baik, karena tidak bisa ditampilkan lagi.',
  ].join('\n');
}

function keyPanel(tenant, key) {
  return h(
    'div',
    { class: 'col', style: { gap: '14px' } },
    notice('Key ini hanya muncul sekali. Salin sekarang, setelah dialog ditutup tidak bisa dilihat lagi.', 'warn'),
    h('div', { class: 'col', style: { gap: '6px' } },
      h('span', { class: 'strong t-sm', text: 'API key tenant' }),
      copyField(key)),
    h('div', { class: 'col', style: { gap: '6px' } },
      h('span', { class: 'strong t-sm', text: 'Link login sekali klik' }),
      copyField(oneClickLink(key)),
      h('span', { class: 'hint', text: 'Client tidak perlu menempel key. Link ini sudah membawanya.' })),
    h('div', { class: 'col', style: { gap: '6px' } },
      h('span', { class: 'strong t-sm', text: 'Pesan siap kirim ke client' }),
      copyField(handoverMessage(tenant, key))),
  );
}

/**
 * Opens the access dialog for one tenant. Issuing a key is deliberately a
 * second, confirmed click, because it revokes whatever the client is using.
 */
export function openClientAccess(tenant, { freshKey = null } = {}) {
  const slot = h('div');

  const issue = button({
    label: 'Buat API key baru untuk client',
    iconName: 'key',
    variant: 'primary',
    onClick: async () => {
      const confirmed = await confirmDialog({
        title: `Buat key baru untuk ${tenant.name}?`,
        description: 'Key lama langsung berhenti berlaku. Kalau client sedang login, dia akan diminta masuk lagi dengan key baru.',
        confirmLabel: 'Buat key baru',
        danger: true,
      });
      if (!confirmed) return;
      setLoading(issue, true);
      try {
        const result = await endpoints.rotateKey(tenant.id);
        mount(slot, keyPanel(tenant, result.api_key));
        toast('Key baru dibuat. Salin sekarang.', 'success');
      } catch (error) {
        toast(error.message, 'error');
      } finally {
        setLoading(issue, false);
      }
    },
  });

  mount(
    slot,
    freshKey
      ? keyPanel(tenant, freshKey)
      : h(
          'div',
          { class: 'col', style: { gap: '14px' } },
          notice(
            'Key tersimpan dalam bentuk terenkripsi, jadi key yang lama tidak bisa ditampilkan kembali. Kalau client belum menerimanya atau kehilangannya, buat key baru di bawah ini.',
            'info',
          ),
          h('div', { class: 'col', style: { gap: '6px' } },
            h('span', { class: 'strong t-sm', text: 'Alamat login client' }),
            copyField(loginUrl())),
          h('div', { class: 'row' }, issue),
        ),
  );

  return infoDialog({
    title: `Akses login untuk ${tenant.name}`,
    description: 'Alamat dashboard, API key, dan pesan yang tinggal dikirim ke client.',
    wide: true,
    closeLabel: 'Tutup',
    content: slot,
  });
}
