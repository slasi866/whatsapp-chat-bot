import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { isAdmin, store } from '../core/store.js';
import { toast } from '../core/toast.js';
import { confirmDialog, infoDialog } from '../core/modal.js';
import { pageHead } from '../components/shell.js';
import { dataTable } from '../components/table.js';
import { emptyState, skeletonTable } from '../components/feedback.js';
import { fmtDateTime, fmtNumber } from '../core/format.js';
import { bindDraft } from '../core/draft.js';
import { badge, button, card, cardBody, cardHead, field, input, notice, searchInput, setLoading, textarea } from '../components/ui.js';

const COLUMNS = [
  { label: 'Judul', wrap: true },
  { label: 'Chunk', align: 'right' },
  { label: 'Ditambahkan' },
  { label: '', actions: true },
];

export function skeleton() {
  return h('div', {}, pageHead('Knowledge base', 'Memuat...'), skeletonTable(5, 4));
}

export async function render({ isCurrent = () => true } = {}) {
  const tenantId = store.tenantId;
  const initial = await endpoints.listDocuments(tenantId, { limit: 50 });
  if (!isCurrent()) return h('div');
  let documents = initial.documents;
  let nextOffset = initial.next_offset;
  let hasMore = initial.has_more;
  const editingInput = h('input', { id: 'd-editing-id', type: 'hidden', value: '' });
  /** Client-side filter: the list is already loaded, so this is instant. */
  let filterText = '';
  const filterInput = searchInput({
    placeholder: 'Cari judul dokumen...',
    onInput: (event) => {
      filterText = event.target.value.trim().toLowerCase();
      drawTable(documents);
    },
  });
  let draft;
  const more = button({ label: 'Muat lebih banyak dokumen', onClick: async () => {
    setLoading(more, true);
    try { const data = await endpoints.listDocuments(tenantId, { limit: 50, offset: nextOffset });
      documents.push(...data.documents); nextOffset = data.next_offset; hasMore = data.has_more;
      more.hidden = !hasMore; drawTable(documents); countHeading.textContent = `${documents.length} dari ${data.total} dokumen dimuat`;
    } catch (error) { toast(error.message, 'error'); } finally { setLoading(more, false); }
  } });
  more.hidden = !hasMore;
  async function refresh() {
    const data = await endpoints.listDocuments(tenantId, { limit: 50 });
    documents = data.documents; nextOffset = data.next_offset; hasMore = data.has_more;
    more.hidden = !hasMore; drawTable(documents); countHeading.textContent = `${documents.length} dari ${data.total} dokumen dimuat`;
  }

  // --- AI Auto-Research --------------------------------------------------
  const researchQueryInput = textarea({
    id: 'ai-research-query',
    rows: 3,
    placeholder: 'Contoh: Mie Ayam Bakso Nakal Cikarang, jual mie ayam 15rb, bakso urat 18rb, es teh 5rb, buka jam 10.00-21.00 WIB, atau masukkan URL website/sosmed...',
  });
  const researchStatus = h('div', {});
  const researchButton = button({
    label: 'Mulai Riset AI & Buat Dokumen Otomatis',
    variant: 'primary',
    iconName: 'sparkles',
    type: 'button',
    onClick: async () => {
      const q = researchQueryInput.value.trim();
      if (!q) {
        toast('Masukkan nama brand, URL website, atau info singkat bisnis Anda.', 'warn');
        return;
      }
      setLoading(researchButton, true);
      researchStatus.replaceChildren(
        notice('AI sedang menganalisis dan menyusun dokumen Knowledge Base terstruktur... Mohon tunggu sekitar 10-20 detik.', 'info'),
      );
      try {
        const res = await endpoints.autoResearchKnowledge(tenantId, { query: q, auto_save: true });
        toast('Riset AI selesai! Dokumen bisnis berhasil dibuat dan diindeks.', 'success');
        researchStatus.replaceChildren(
          notice(
            `Berhasil membuat ${res.documents?.length ?? 4} dokumen Knowledge Base otomatis (Profil Bisnis, Katalog Produk & Harga, Jam Buka & Pemesanan, serta FAQ). Dokumen langsung masuk ke antrean indeks di tabel bawah!`,
            'success',
          ),
        );
        researchQueryInput.value = '';
        await refresh();
      } catch (err) {
        researchStatus.replaceChildren(notice(err.message, 'danger'));
      } finally {
        setLoading(researchButton, false);
      }
    },
  });
  const researchCard = card(
    cardHead('Riset Otomatis dengan AI', badge('Otomatis', 'success')),
    cardBody(
      h(
        'div',
        { class: 'col', style: { gap: '14px' } },
        h('p', {
          class: 'muted t-sm',
          text: 'Cukup masukkan nama brand, link website, atau deskripsi singkat bisnis Anda. AI akan meriset dan otomatis menghasilkan 4 dokumen lengkap siap pakai (Profil Bisnis, Produk & Harga, Jam Buka & Lokasi, serta FAQ). Sangat cepat tanpa perlu ketik manual satu per satu!',
        }),
        field({ label: 'Nama Bisnis / Brand, Website, atau Info Singkat', id: 'ai-research-query', control: researchQueryInput }),
        h('div', { class: 'row' }, researchButton),
        researchStatus,
      ),
    ),
  );

  // --- Add document ------------------------------------------------------

  const titleInput = input({ id: 'd-title', placeholder: 'Daftar Harga 2026', required: true });
  const contentInput = textarea({
    id: 'd-content',
    rows: 9,
    required: true,
    placeholder:
      'Tempel teks harga, FAQ, kebijakan pengembalian, jam operasional, area pengiriman...',
  });
  const addError = h('div', {});
  const addButton = button({ label: 'Simpan dan indeks', variant: 'primary', type: 'submit' });

  const counter = h('span', { class: 'hint', text: '0 karakter' });
  contentInput.addEventListener('input', () => {
    counter.textContent = `${fmtNumber(contentInput.value.length)} karakter`;
  });

  const addForm = h(
    'form',
    {
      onSubmit: async (event) => {
        event.preventDefault();
        addError.replaceChildren();
        setLoading(addButton, true);
        try {
          const body = {
            title: titleInput.value,
            content: contentInput.value,
          };
          const result = editingInput.value ? await endpoints.updateDocument(tenantId, editingInput.value, body) : await endpoints.createDocument(tenantId, body);
          draft.clear(); editingInput.value = ''; addButton.querySelector('.btn-label').textContent = 'Simpan dan indeks';
          toast(
            result.deduplicated
              ? 'Dokumen identik sudah ada, tidak diindeks ulang.'
              : `Dokumen tersimpan; status ${result.status}.`,
            'success',
          );

          // Two documents with the same text compete for every question, and
          // one very long document crowds out the short, sharp passages.
          const warnings = [];
          if (result.duplicateOf) {
            warnings.push(
              `Isi dokumen ini sama persis dengan "${result.duplicateOf.title}". Keduanya akan bersaing di pencarian; hapus salah satu bila tidak sengaja.`,
            );
          }
          if (result.oversized) {
            warnings.push(
              'Dokumen ini sangat panjang. Pecah per topik (harga, pengiriman, garansi) supaya bot mengambil passage yang paling relevan.',
            );
          }
          if (warnings.length) {
            addError.replaceChildren(...warnings.map((message) => notice(message, 'warn')));
          }

          // The index is eventually consistent, so say so instead of letting
          // the client test retrieval, see nothing, and assume it failed.
          if (result.searchable_after_seconds) {
            addError.replaceChildren(
              notice(
                `Dokumen tersimpan. Butuh sekitar ${result.searchable_after_seconds} detik sebelum bisa ditemukan pencarian, jadi tes retrieval yang dijalankan sekarang mungkin masih kosong.`,
                'info',
              ),
            );
          }

          titleInput.value = '';
          contentInput.value = '';
          counter.textContent = '0 karakter';
          titleInput.focus();

          // Refresh the table in place rather than reloading the page.
          await refresh();
          setLoading(addButton, false);
        } catch (error) {
          addError.replaceChildren(notice(error.message, 'danger'));
          setLoading(addButton, false);
        }
      },
    },
    cardBody(
      h(
        'div',
        { class: 'col', style: { gap: '16px' } },
        editingInput,
        field({ label: 'Judul', id: 'd-title', control: titleInput }),
        h(
          'div',
          { class: 'field' },
          h('label', { for: 'd-content', text: 'Isi dokumen' }),
          contentInput,
          h(
            'div',
            { class: 'row' },
            h('span', {
              class: 'hint',
              text: 'Teks biasa. PDF dan DOCX harus diubah ke teks lebih dulu.',
            }),
            h('span', { class: 'push' }, counter),
          ),
        ),
        h('div', { class: 'row' }, addButton),
        addError,
      ),
    ),
  );
  draft = bindDraft(addForm, `knowledge.${tenantId}`);
  if (editingInput.value) addButton.querySelector('.btn-label').textContent = 'Simpan versi pengganti';
  counter.textContent = `${fmtNumber(contentInput.value.length)} karakter`;

  // --- Retrieval preview -------------------------------------------------

  const queryInput = input({ id: 'q', placeholder: 'berapa ongkir ke Malang?' });
  const resultSlot = h('div', {});
  const searchButton = button({ label: 'Cari', iconName: 'search', onClick: () => runSearch() });

  async function runSearch() {
    const query = queryInput.value.trim();
    if (!query) return;
    setLoading(searchButton, true);
    mount(resultSlot, h('div', { class: 'skeleton', style: { height: '72px', marginTop: '14px' } }));

    try {
      const { chunks, indexing } = await endpoints.search(tenantId, query);
      if (chunks.length === 0) {
        mount(
          resultSlot,
          h(
            'div',
            { style: { marginTop: '14px' } },
            indexing
              ? notice(
                  'Dokumen terbaru belum selesai diindeks, jadi belum bisa ditemukan. Tunggu sekitar satu menit lalu coba lagi. Ini bukan tanda unggahannya gagal.',
                  'info',
                )
              : notice(
                  'Tidak ada passage yang cocok. Untuk pertanyaan ini bot akan mengaku tidak tahu dan menawarkan agent.',
                  'warn',
                ),
          ),
        );
        return;
      }
      mount(
        resultSlot,
        h(
          'div',
          { class: 'col', style: { gap: '10px', marginTop: '14px' } },
          chunks.map((chunk, index) =>
            h(
              'div',
              { class: 'passage', style: { '--i': index } },
              h(
                'div',
                { class: 'passage-head' },
                h('span', { class: 'strong t-sm', text: chunk.title }),
                h('span', { class: 'push' }, badge(`skor ${chunk.score.toFixed(3)}`, 'brand')),
              ),
              h('div', { class: 'passage-text', text: chunk.text }),
            ),
          ),
        ),
      );
    } catch (error) {
      mount(resultSlot, h('div', { style: { marginTop: '14px' } }, notice(error.message, 'danger')));
    } finally {
      setLoading(searchButton, false);
    }
  }

  queryInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      runSearch();
    }
  });

  // --- Document table ----------------------------------------------------

  const tableSlot = h('div', {});
  const countHeading = h('h2', { text: `${documents.length} dari ${initial.total ?? documents.length} dokumen dimuat` });

  function drawTable(rows) {
    const visible = filterText
      ? rows.filter((row) => String(row.title ?? '').toLowerCase().includes(filterText))
      : rows;
    rows = visible;
    if (rows.length === 0) {
      const isFiltered = Boolean(filterText && (initial.total ?? documents.length) > 0);
      mount(
        tableSlot,
        h(
          'div',
          { class: 'card' },
          emptyState({
            iconName: 'book',
            title: isFiltered ? 'Dokumen tidak ditemukan' : 'Knowledge base masih kosong',
            message: isFiltered
              ? `Tidak ada judul dokumen yang cocok dengan "${filterText}".`
              : 'Tanpa dokumen, bot tidak punya bahan menjawab dan akan selalu mengaku tidak tahu. Mulai dari daftar harga dan FAQ.',
          }),
        ),
      );
      return;
    }

    mount(
      tableSlot,
      dataTable(COLUMNS, rows, (document_) => [
        // The stored text is readable without deleting and re-uploading to
        // find out what is actually in the knowledge base.
        h(
          'button',
          {
            class: 'link-cell',
            title: 'Lihat isi dokumen',
            onClick: async () => {
              try {
                const { document: full } = await endpoints.getDocument(tenantId, document_.id);
                await infoDialog({
                  title: full.title,
                  description: `${fmtNumber(full.chunk_count)} chunk · ditambahkan ${fmtDateTime(full.created_at)}`,
                  wide: true,
                  content: h('div', { class: 'passage-text', text: full.content }),
                });
              } catch (error) {
                toast(error.message, 'error');
              }
            },
          },
          document_.title,
        ),
        h('div', {}, fmtNumber(document_.chunk_count), badge(document_.status ?? 'ready', document_.status === 'failed' ? 'warn' : null),
          h('div', {
            class: 'hint',
            text: [`v${document_.version ?? 1}`, document_.error].filter(Boolean).join(' · '),
          })),
        h('span', { class: 't-sm muted', text: fmtDateTime(document_.created_at) }),
        h('div', { class: 'row wrap' },
        document_.status === 'ready' && button({ label: 'Edit', size: 'sm', onClick: async () => {
          try { const { document: full } = await endpoints.getDocument(tenantId, document_.id);
            tabButtons.manual?.click();
            editingInput.value = document_.id; titleInput.value = full.title; contentInput.value = full.content;
            titleInput.dispatchEvent(new Event('input', { bubbles: true }));
            addButton.querySelector('.btn-label').textContent = 'Simpan versi pengganti';
            titleInput.focus(); addError.replaceChildren(notice('Versi lama tetap aktif sampai pengganti selesai diindeks.', 'info'));
          } catch (error) { toast(error.message, 'error'); }
        } }),
        document_.status === 'failed' && button({ label: 'Indeks ulang', size: 'sm', onClick: async () => {
          try { await endpoints.retryDocument(tenantId, document_.id); await refresh(); } catch (error) { toast(error.message, 'error'); }
        } }),
        button({ label: 'Versi', size: 'sm', onClick: async () => {
          try { const data = await endpoints.documentVersions(tenantId, document_.id); await infoDialog({ title: 'Riwayat versi', wide: true,
            content: h('div', { class: 'col' }, data.versions.map((v) => h('section', {}, h('strong', { text: `v${v.version} · ${v.status}` }), h('p', { text: v.content })))) });
          } catch (error) { toast(error.message, 'error'); }
        } }),
        button({
          iconName: 'trash',
          size: 'sm',
          variant: 'danger',
          title: 'Hapus dokumen',
          onClick: async () => {
            const confirmed = await confirmDialog({
              title: 'Hapus dokumen?',
              description: `"${document_.title}" akan dihapus beserta ${document_.chunk_count} chunk dan vektornya. Bot tidak akan bisa menjawab dari dokumen ini lagi.`,
              confirmLabel: 'Hapus',
              danger: true,
            });
            if (!confirmed) return;
            try {
              await endpoints.deleteDocument(tenantId, document_.id);
              toast('Dokumen dihapus.', 'success');
              await refresh();
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        })),
      ]),
    );
  }

  drawTable(documents);

  // --- Internal KB Chatbot (Asisten KB) & Hermes Self-Learning -----------
  const kbChatHistory = [];
  const kbThread = h('div', {
    class: 'chat-scroll',
    style: { minHeight: '210px', maxHeight: '340px', background: 'var(--c-chat-bg)', padding: '14px', borderRadius: '10px' },
  });
  function kbBubble(text, outbound, actions = []) {
    return h(
      'div',
      { class: ['bubble', outbound && 'bubble--out'] },
      h('div', { text, style: { whiteSpace: 'pre-wrap' } }),
      actions.length > 0
        ? h('div', { class: 'row wrap', style: { gap: '6px', marginTop: '8px' } }, actions.map((a) => badge(a.detail, 'success', true)))
        : null,
    );
  }
  kbThread.appendChild(
    kbBubble(
      'Halo! Saya Asisten KB internal Anda.\n\nCukup ketik perintah seperti "tambahkan promo diskon 20% sampai akhir bulan" atau "ubah jam buka jadi 09.00-21.00", saya akan langsung rapikan & perbarui Knowledge Base untuk Anda.',
      false,
    ),
  );

  const kbChatInput = textarea({
    id: 'kb-chat-input',
    rows: 2,
    placeholder: 'Contoh: Tambahkan paket Pro Rp750rb/bulan, atau ubah jam buka jadi 08.00 - 21.00 WIB...',
  });
  const kbChatSend = button({
    label: 'Kirim',
    iconName: 'send',
    variant: 'primary',
    type: 'button',
    onClick: () => sendKbChat(),
  });
  async function sendKbChat(preset = null) {
    const text = (preset ?? kbChatInput.value).trim();
    if (!text) return;
    kbThread.appendChild(kbBubble(text, true));
    kbThread.scrollTop = kbThread.scrollHeight;
    if (!preset) kbChatInput.value = '';
    setLoading(kbChatSend, true);
    try {
      const res = await endpoints.kbChat(tenantId, text, kbChatHistory);
      kbChatHistory.push({ role: 'user', content: text }, { role: 'assistant', content: res.reply });
      kbThread.appendChild(kbBubble(res.reply, false, res.actions_applied ?? []));
      kbThread.scrollTop = kbThread.scrollHeight;
      if (res.documents_changed) {
        toast('Knowledge base diperbarui oleh Asisten KB.', 'success');
        await refresh();
      }
    } catch (err) {
      kbThread.appendChild(notice(err.message, 'danger'));
    } finally {
      setLoading(kbChatSend, false);
      kbChatInput.focus();
    }
  }
  kbChatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendKbChat();
    }
  });

  const kbChatCard = card(
    cardHead('Ngobrol untuk Update Knowledge Base', badge('Paling Mudah', 'success', true)),
    cardBody(
      h(
        'div',
        { class: 'col', style: { gap: '12px' } },
        h(
          'div',
          { class: 'row wrap', style: { gap: '6px' } },
          button({ label: '+ Tambah produk / harga', size: 'sm', onClick: () => { kbChatInput.value = 'Tambahkan info produk baru: '; kbChatInput.focus(); } }),
          button({ label: 'Ubah jam buka', size: 'sm', onClick: () => { kbChatInput.value = 'Ubah jam operasional kami menjadi '; kbChatInput.focus(); } }),
          button({ label: 'Cek isi KB saat ini', size: 'sm', onClick: () => sendKbChat('Apa saja info dan dokumen yang sudah tersimpan di Knowledge Base saat ini?') }),
        ),
        kbThread,
        h('div', { class: 'composer' }, kbChatInput, kbChatSend),
      ),
    ),
  );

  const hermesResult = h('div', {});
  const hermesBtn = button({
    label: 'Jalankan Hermes Auto-Learn Sekarang',
    iconName: 'sparkles',
    variant: 'primary',
    type: 'button',
    onClick: async () => {
      setLoading(hermesBtn, true);
      hermesResult.replaceChildren(notice('Hermes sedang membaca riwayat chat & koreksi admin 7 hari terakhir...', 'info'));
      try {
        const res = await endpoints.hermesLearn(tenantId);
        if (res.learned?.length > 0) {
          toast(`Hermes mempelajari ${res.learned.length} pembaruan baru!`, 'success');
          hermesResult.replaceChildren(
            h(
              'div',
              { class: 'col', style: { gap: '8px' } },
              notice(`Hermes menemukan & menyimpan ${res.learned.length} pembaruan KB otomatis:`, 'success'),
              ...res.learned.map((l) =>
                notice(`${l.replaced ? '[Diperbarui]' : '[Baru]'} ${l.title} — ${l.reason}`, 'info'),
              ),
            ),
          );
          await refresh();
        } else {
          hermesResult.replaceChildren(notice(res.skippedReason || 'Belum ada kesalahan berulang baru yang perlu ditambahkan.', 'info'));
        }
      } catch (err) {
        hermesResult.replaceChildren(notice(err.message, 'danger'));
      } finally {
        setLoading(hermesBtn, false);
      }
    },
  });
  const hermesCard = card(
    cardHead('Hermes Self-Learning KB', badge('Otomatis Tiap Malam', 'info')),
    cardBody(
      h(
        'div',
        { class: 'col', style: { gap: '12px' } },
        h('p', {
          class: 'muted t-sm',
          text: 'Seperti Hermes, sistem ini membaca pertanyaan customer yang berulang kali tidak terjawab atau dikoreksi oleh admin di Inbox, lalu otomatis menambah atau memperbarui dokumen Knowledge Base agar bot tidak mengulangi kesalahan yang sama.',
        }),
        h('div', { class: 'row' }, hermesBtn),
        hermesResult,
      ),
    ),
  );

  // --- Tabbed workspace for calm UX --------------------------------------
  const panels = {
    chat: kbChatCard,
    hermes: hermesCard,
    manual: card(cardHead('Tambah atau Edit Dokumen Manual'), addForm),
    research: researchCard,
    search: card(
      cardHead('Tes Retrieval (Pencarian Bot)'),
      cardBody(
        h(
          'div',
          { class: 'col', style: { gap: '10px' } },
          h('p', {
            class: 'muted t-sm',
            text: 'Lihat passage yang akan dibaca bot untuk sebuah pertanyaan, sebelum customer menanyakannya.',
          }),
          h('div', { class: 'row' }, h('div', { style: { flex: '1' } }, queryInput), searchButton),
          resultSlot,
        ),
      ),
    ),
  };
  const admin = isAdmin();
  const primaryTabs = [
    { key: 'chat', label: 'Chat Asisten KB' },
    { key: 'hermes', label: 'Hermes Auto-Learn' },
  ];
  const advancedTabs = [
    { key: 'manual', label: 'Form Manual' },
    { key: 'research', label: 'Riset Web AI' },
    { key: 'search', label: 'Tes Pencarian' },
  ];
  const tabButtons = {};
  function activateTab(key) {
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== key;
    for (const [k, btn] of Object.entries(tabButtons)) {
      btn.classList.toggle('btn--primary', k === key);
    }
  }
  const makeTabBtn = (td) => {
    const b = button({ label: td.label, size: 'sm', onClick: () => activateTab(td.key) });
    tabButtons[td.key] = b;
    return b;
  };
  const advancedNodes = advancedTabs.map((td) => {
    const btn = makeTabBtn(td);
    if (!admin) btn.hidden = true;
    return btn;
  });
  const moreToggle = admin
    ? null
    : button({
        label: 'Opsi lanjutan',
        size: 'sm',
        variant: 'ghost',
        onClick: () => {
          const showing = advancedNodes.some((n) => !n.hidden);
          for (const n of advancedNodes) n.hidden = showing;
          moreToggle.textContent = showing ? 'Opsi lanjutan' : 'Sembunyikan opsi lanjutan';
          if (showing) activateTab('chat');
        },
      });
  const tabBar = h(
    'div',
    { class: 'row wrap', style: { gap: '8px', marginBottom: '4px' } },
    ...primaryTabs.map(makeTabBtn),
    ...advancedNodes,
    moreToggle,
  );
  activateTab('chat');

  return h(
    'div',
    {},
    pageHead(
      'Info & Asisten Knowledge Base',
      'Perbarui info bisnis semudah mengobrol dengan asisten internal, aktifkan Hermes self-learning, atau kelola dokumen manual.',
    ),
    h(
      'div',
      { class: 'col', style: { gap: '14px', maxWidth: '880px' } },
      tabBar,
      ...Object.values(panels),
    ),
    h('div', { class: 'section-title' }, countHeading, h('div', { style: { minWidth: '240px' } }, filterInput)),
    tableSlot,
    more,
    button({ label: 'Perbarui status indexing', onClick: () => refresh().catch((error) => toast(error.message, 'error')) }),
  );
}
