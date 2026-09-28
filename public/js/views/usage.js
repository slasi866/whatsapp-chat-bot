import { h } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { store } from '../core/store.js';
import { fmtNumber } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { dataTable } from '../components/table.js';
import { badge, notice, statTile, card, cardBody, cardHead } from '../components/ui.js';
import { emptyCard, skeletonCards } from '../components/feedback.js';

const COLUMNS = [
  { label: 'Tanggal' },
  { label: 'Pesan', align: 'right' },
  { label: 'Token input', align: 'right' },
  { label: 'Token output', align: 'right' },
  { label: 'Token embedding', align: 'right' },
  { label: 'Token/pesan', align: 'right' },
];

export function skeleton() {
  return h('div', {}, pageHead('Pemakaian', 'Memuat...'), skeletonCards(4));
}

/**
 * When the UTC month rolls over in the reader's own timezone. Quota resets at
 * 00:00 UTC, which in Jakarta is 07:00 the same morning, and a client who does
 * not know that reads the reset as a bug.
 */
function monthResetLocal() {
  const next = new Date();
  next.setUTCMonth(next.getUTCMonth() + 1, 1);
  next.setUTCHours(0, 0, 0, 0);
  return next.toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export async function render() {
  const usage = await endpoints.usage(store.tenantId);
  const metrics = await endpoints.metrics(store.tenantId);

  const used = Number(usage.this_month.messages ?? 0);
  const quota = Number(usage.monthly_quota ?? 0);
  const percent = quota ? (used / quota) * 100 : 0;
  const state = quota === 0 || percent >= 100 ? 'over' : percent >= 80 ? 'warn' : 'ok';

  const totalTokens =
    Number(usage.this_month.input_tokens ?? 0) + Number(usage.this_month.output_tokens ?? 0);
  const perMessage = used ? Math.round(totalTokens / used) : 0;

  const quotaNotice =
    state === 'over'
      ? notice(
          'Kuota bulan ini sudah habis. Bot berhenti menjawab dan mengirim pesan cadangan sampai kuota dinaikkan atau bulan berganti.',
          'danger',
        )
      : state === 'warn'
        ? notice('Kuota bulan ini sudah terpakai di atas 80 persen.', 'warn')
        : null;

  // The daily rows arrive newest first; the sparkline reads left to right.
  const recentMessages = [...usage.daily].reverse().slice(-14).map((day) => Number(day.messages ?? 0));

  return h(
    'div',
    {},
    pageHead('Pemakaian', `Paket ${usage.plan}. Kuota berjalan per bulan kalender UTC, yang berganti pukul ${monthResetLocal()} waktu Anda.`, [
      badge(usage.plan, 'brand'),
      usage.quota_custom && badge('kuota custom', 'warn'),
    ]),
    card(cardHead('Hasil bisnis bulan ini'), cardBody(
      h('div', { class: 'grid cols' },
        statTile({ label: 'Percakapan selesai', value: fmtNumber(metrics.resolved ?? 0), iconName: 'check' }),
        statTile({ label: 'Menunggu agent', value: fmtNumber(metrics.awaiting_agent ?? 0), iconName: 'user' }),
        statTile({ label: 'Lead qualified / won', value: `${metrics.qualified ?? 0} / ${metrics.won ?? 0}`, iconName: 'target' }),
        statTile({ label: 'Konversi lead', value: metrics.leads ? `${Math.round((metrics.won ?? 0) / metrics.leads * 100)}%` : 'Belum ada data', iconName: 'trendUp' }),
        statTile({ label: 'Biaya inferensi platform', value: metrics.inference_cost == null ? 'Tarif belum diisi' : `Rp ${fmtNumber(metrics.inference_cost)}`, iconName: 'wallet' }),
        statTile({ label: 'Biaya per percakapan selesai', value: metrics.inference_cost != null && metrics.resolved ? `Rp ${fmtNumber(metrics.inference_cost / metrics.resolved)}` : 'Belum tersedia', iconName: 'wallet' }),
        statTile({ label: 'Pendapatan dikurangi inferensi', value: metrics.inference_margin == null ? 'Belum tersedia' : `Rp ${fmtNumber(metrics.inference_margin)}`, iconName: 'chart' }),
        statTile({ label: 'Margin setelah inferensi', value: metrics.inference_margin_percent == null ? 'Belum tersedia' : `${metrics.inference_margin_percent.toFixed(1)}%`, iconName: 'pulse' }),
      ), notice(metrics.cost_scope, 'info'),
      dataTable([{ label: 'Provider' }, { label: 'Aktivitas' }, { label: 'Penanggung biaya' }, { label: 'Input' }, { label: 'Output' }], metrics.usage_breakdown ?? [], (row) => [row.provider, row.source, row.billing, fmtNumber(row.input_tokens), fmtNumber(row.output_tokens)]),
    )),
    quotaNotice && h('div', { style: { marginBottom: '16px', maxWidth: '760px' } }, quotaNotice),
    h(
      'div',
      { class: 'grid cols' },
      statTile({
        label: 'Pesan bulan ini',
        iconName: 'message',
        value: fmtNumber(used),
        count: used,
        format: fmtNumber,
        sub: `dari ${fmtNumber(quota)} · sisa ${fmtNumber(usage.remaining)}`,
        meter: { percent, state },
        series: recentMessages.length > 1 ? recentMessages : null,
      }),
      statTile({
        label: 'Token input',
        iconName: 'zap',
        value: fmtNumber(usage.this_month.input_tokens),
        count: usage.this_month.input_tokens,
        format: fmtNumber,
      }),
      statTile({
        label: 'Token output',
        iconName: 'send',
        value: fmtNumber(usage.this_month.output_tokens),
        count: usage.this_month.output_tokens,
        format: fmtNumber,
      }),
      statTile({
        label: 'Rata-rata token/pesan',
        iconName: 'pulse',
        value: fmtNumber(perMessage),
        count: perMessage,
        format: fmtNumber,
        sub: 'dasar perhitungan biaya per balasan',
      }),
      statTile({
        label: 'Token embedding',
        iconName: 'layers',
        value: fmtNumber(usage.this_month.embedding_tokens),
        count: usage.this_month.embedding_tokens,
        format: fmtNumber,
        sub: 'ingest dokumen dan pencarian, ditagih terpisah',
      }),
    ),
    h('div', { class: 'section-title' }, h('h2', { text: 'Harian, 30 hari terakhir (tanggal UTC)' })),
    usage.daily.length === 0
      ? emptyCard({
          iconName: 'chart',
          title: 'Belum ada pemakaian',
          message: 'Angka muncul setelah bot menjawab pesan pertama.',
        })
      : dataTable(COLUMNS, usage.daily, (day) => {
          const tokens = Number(day.input_tokens ?? 0) + Number(day.output_tokens ?? 0);
          return [
            h('span', { class: 'mono', text: day.day }),
            fmtNumber(day.messages),
            fmtNumber(day.input_tokens),
            fmtNumber(day.output_tokens),
            fmtNumber(day.embedding_tokens),
            fmtNumber(day.messages ? Math.round(tokens / day.messages) : 0),
          ];
        }),
    h('p', {
      class: 'muted t-sm',
      style: { marginTop: '12px' },
      text: 'Token input dan output adalah angka yang dilaporkan provider, jadi bisa dipakai langsung menghitung biaya per balasan. Token embedding memakai laporan Workers AI bila tersedia, dan bila tidak dihitung perkiraan dari jumlah karakter.',
    }),
  );
}
