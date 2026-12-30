import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { go, tenantPath } from '../core/router.js';
import { pageHead } from '../components/shell.js';
import { badge, button, card, cardBody, notice } from '../components/ui.js';
import { skeletonTable } from '../components/feedback.js';
import { toast } from '../core/toast.js';
import { wahaConnectCard } from '../components/waha-connect.js';

/**
 * Every WhatsApp number on the platform, and the one screen that connects them.
 *
 * Scanning a QR is ours to do, not the client's: the session, the server and
 * the key behind it all belong to us, and a client who could reach them could
 * reach the other clients too. So this page exists on the platform side only,
 * shaped like the "device" lists Indonesian WhatsApp gateways use, because
 * that is the shape anyone selling this has already seen.
 */
const STATUS_LOOK = {
  WORKING: { label: 'tersambung', tone: 'success' },
  SCAN_QR_CODE: { label: 'menunggu scan', tone: 'warn' },
  STARTING: { label: 'menyala', tone: 'warn' },
  STOPPED: { label: 'berhenti', tone: 'danger' },
  FAILED: { label: 'gagal', tone: 'danger' },
  UNREACHABLE: { label: 'server mati', tone: 'danger' },
  BELUM_DISET: { label: 'belum diset', tone: 'danger' },
};

export function skeleton() {
  return h('div', {}, pageHead('Perangkat WhatsApp', 'Memuat...', [], 'Platform'), skeletonTable(4, 4));
}

export async function render({ isCurrent = () => true } = {}) {
  const slot = h('div', { class: 'col', style: { gap: '16px' } });
  const page = h(
    'div',
    {},
    pageHead('Perangkat WhatsApp', 'Semua nomor WhatsApp yang terdaftar, beserta status koneksinya.', [], 'Platform'),
    slot,
  );

  async function load() {
    let data;
    try {
      data = await endpoints.wahaDevices();
    } catch (error) {
      mount(slot, notice(error.message, 'danger'));
      return;
    }
    if (!isCurrent()) return;

    if (!data.devices.length) {
      mount(slot, notice(
        'Belum ada company yang menggunakan WAHA. Buat company baru atau ubah pengaturan koneksi WhatsApp di Pengaturan.',
        'info',
      ));
      return;
    }

    const rows = data.devices.map((device) => {
      const look = STATUS_LOOK[device.status] ?? { label: String(device.status).toLowerCase(), tone: 'danger' };
      const connectable = device.status !== 'BELUM_DISET';

      return card(cardBody(h(
        'div',
        { class: 'row wrap', style: { gap: '14px', alignItems: 'center', justifyContent: 'space-between' } },
        h(
          'div',
          { class: 'col', style: { gap: '4px', minWidth: '220px' } },
          h(
            'div',
            { class: 'row', style: { gap: '8px', alignItems: 'center' } },
            h('span', { class: 'strong', text: device.name }),
            badge(look.label, look.tone, look.tone !== 'danger'),
          ),
          h('span', {
            class: 'muted t-sm',
            text: device.number
              ? `+${device.number}${device.push_name ? ` · ${device.push_name}` : ''}`
              : device.hint ?? 'Nomor belum tersambung.',
          }),
          h('span', { class: 'hint', text: `sesi ${device.session}${device.server ? ` · ${device.server}` : ''}` }),
        ),
        h(
          'div',
          { class: 'row', style: { gap: '8px' } },
          connectable
            ? button({
                label: device.status === 'WORKING' ? 'Kelola' : 'Sambungkan',
                variant: device.status === 'WORKING' ? 'default' : 'primary',
                size: 'sm',
                onClick: () => openConnect(device),
              })
            : null,
          connectable && device.status !== 'WORKING'
            ? button({
                label: 'Restart Sesi',
                size: 'sm',
                onClick: () => restartDevice(device),
              })
            : null,
          // The number is usually in someone else's hand, and a QR lives under
          // a minute: sending screenshots never catches it, so send a link.
          connectable
            ? button({
                label: 'Link scan',
                size: 'sm',
                onClick: () => shareScanLink(device),
              })
            : null,
          button({
            label: 'Setelan',
            size: 'sm',
            onClick: () => go(tenantPath(device.id, 'settings')),
          }),
        ),
      )));
    });

    mount(slot, h('div', { class: 'col', style: { gap: '12px' } }, ...rows));

    if (data.devices.length === 1 && data.devices[0].status !== 'WORKING') {
      openConnect(data.devices[0]);
    }
  }

  /**
   * The QR itself, in place: the list collapses into one device so the scan
   * happens on the same screen rather than behind a dialog that hides which
   * client is being connected.
   */
  function openConnect(device) {
    const back = button({
      label: 'Kembali ke daftar',
      size: 'sm',
      onClick: () => { mount(slot, h('div', {})); load(); },
    });
    mount(slot, h(
      'div',
      { class: 'col', style: { gap: '12px' } },
      h('div', { class: 'row', style: { gap: '10px', alignItems: 'center' } }, back, h('span', { class: 'strong', text: device.name })),
      notice(
        'Scan QR ini pakai HP yang memegang nomor tersebut. Kalau HP-nya di tangan orang lain, kirimkan link scan supaya mereka bisa scan sendiri.',
        'info',
      ),
      wahaConnectCard(device.id),
    ));
    toast('Sesi disiapkan. QR muncul dalam beberapa detik.', 'info');
  }


  async function restartDevice(device) {
    try {
      toast('Memulai ulang sesi WAHA...', 'info');
      await endpoints.wahaStart(device.id, 'start');
      toast('Perintah restart berhasil dikirim. Memperbarui status...', 'success');
      setTimeout(load, 2500);
    } catch (error) {
      toast(error.message || 'Gagal memulai ulang sesi', 'error');
    }
  }

  /**
   * Mints a short-lived link the number's owner can open themselves, and puts
   * it on the clipboard with a message ready to paste into a chat.
   */
  async function shareScanLink(device) {
    try {
      const data = await endpoints.wahaScanLink(device.id);
      const message = `Mohon bantuannya untuk menyambungkan nomor WhatsApp ${device.name}.

`
        + `Buka link ini di laptop atau komputer, lalu scan QR-nya dengan HP yang memegang nomor tersebut `
        + `(WhatsApp > Perangkat tertaut > Tautkan perangkat):
${data.url}

`
        + `Link berlaku 1 tahun.`;
      try {
        await navigator.clipboard.writeText(message);
        toast('Link scan sudah disalin. Tinggal tempel ke chat.', 'success');
      } catch {
        // Clipboard is blocked on some browsers; the link still has to reach them.
        prompt('Salin link ini dan kirim ke pemegang nomor:', data.url);
      }
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  mount(slot, skeletonTable(3, 3));
  await load();
  return page;
}
