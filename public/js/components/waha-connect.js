import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { badge, button, card, cardBody, cardHead, notice } from './ui.js';

/**
 * Connecting a WhatsApp number, inside our own console.
 *
 * WAHA has its own dashboard, but it is a door to the whole server: every
 * tenant's session lives there, behind one key that can send as any of them.
 * A client can never be handed that, and the owner should not have to learn
 * it either. So the only thing that page was ever needed for — the QR, and
 * the button that produces one — is rebuilt here, scoped to this tenant.
 *
 * The QR expires every few seconds and the session dies if it goes unscanned,
 * so this polls while it is on screen and stops as soon as it is not.
 */
export function wahaConnectCard(tenantId) {
  const slot = h('div', {});
  const wrapper = card(
    cardHead('Sambungkan nomor WhatsApp'),
    cardBody(slot),
  );

  let timer = null;
  let stopped = false;

  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };

  // Nothing tells a detached node it was removed, so each tick checks whether
  // it is still on the page before asking the server anything.
  const alive = () => !stopped && wrapper.isConnected;

  let firstRun = true;
  async function refresh() {
    if (!firstRun && !alive()) return stop();
    firstRun = false;
    let state;
    try {
      state = await endpoints.wahaSession(tenantId);
    } catch (error) {
      mount(slot, notice(error.message, 'danger'));
      timer = setTimeout(refresh, 8000);
      return;
    }
    if (!alive()) return stop();

    const connected = state.status === 'WORKING';
    const scanning = state.status === 'SCAN_QR_CODE';
    const dead = ['STOPPED', 'FAILED'].includes(state.status);

    if (dead) {
      mount(slot, h('p', { class: 'muted t-sm', text: 'Menyalakan sesi...' }));
      try {
        await endpoints.wahaStart(tenantId, 'start');
      } catch { /* refresh will show the error */ }
      timer = setTimeout(refresh, 3000);
      return;
    }

    const startButton = button({
      label: connected ? 'Ganti nomor' : 'Sambungkan nomor',
      variant: connected ? 'default' : 'primary',
      size: 'sm',
      onClick: async () => {
        try {
          if (connected && !confirm('Putuskan nomor yang sekarang, lalu sambungkan nomor lain?')) return;
          if (connected) await endpoints.wahaStart(tenantId, 'logout');
          await endpoints.wahaStart(tenantId, 'start');
          mount(slot, h('p', { class: 'muted t-sm', text: 'Menyalakan sesi...' }));
          setTimeout(refresh, 2500);
        } catch (error) {
          mount(slot, notice(error.message, 'danger'));
        }
      },
    });

    const rows = [
      h(
        'div',
        { class: 'row', style: { gap: '10px', alignItems: 'center' } },
        connected ? badge('tersambung', 'success', true)
          : scanning ? badge('menunggu scan', 'warn', true)
          : badge(String(state.status ?? 'tidak diketahui').toLowerCase(), 'danger'),
        connected && state.number ? h('span', { class: 't-sm strong', text: `+${state.number}` }) : null,
        connected && state.name ? h('span', { class: 'muted t-sm', text: state.name }) : null,
      ),
      h('p', { class: 'muted t-sm', text: state.hint ?? '' }),
    ];

    if (scanning) {
      const image = h('img', {
        alt: 'QR WhatsApp',
        style: { width: '232px', height: '232px', borderRadius: 'var(--radius-md)', background: '#fff', padding: '8px' },
      });
      rows.push(image, h('p', {
        class: 'hint',
        text: 'QR berganti sendiri setiap beberapa detik. Kalau sesi berhenti sebelum sempat discan, klik Sambungkan nomor lagi.',
      }));
      if (state.qr) {
        image.src = state.qr;
      } else {
        endpoints.wahaQr(tenantId)
          .then((data) => { if (alive() && data.image) image.src = data.image; })
          .catch(() => {});
      }
    }

    rows.push(h('div', { class: 'row', style: { gap: '8px', marginTop: '4px' } }, startButton));
    mount(slot, h('div', { class: 'col', style: { gap: '12px' } }, ...rows));

    const starting = state.status === 'STARTING';
    timer = setTimeout(refresh, scanning ? 5000 : starting ? 3000 : 15000);
  }

  mount(slot, h('p', { class: 'muted t-sm', text: 'Memeriksa status sesi...' }));
  refresh();
  return wrapper;
}
