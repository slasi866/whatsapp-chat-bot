import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { store } from '../core/store.js';
import { fmtNumber } from '../core/format.js';
import { pageHead } from '../components/shell.js';
import { badge, button, card, cardBody, cardHead, notice, setLoading, textarea } from '../components/ui.js';
import { icon } from '../components/icon.js';
import { typingIndicator } from '../core/motion.js';
import { toast } from '../core/toast.js';

/**
 * Rehearsal room.
 *
 * The same retrieval, prompt, model and price guardrail the live bot uses,
 * with nothing written and nothing sent. It is the demo surface for a
 * prospective client, and the way a knowledge base gets corrected before a
 * real customer meets it.
 */

const OUTCOMES = {
  answered: { label: 'dijawab bot', tone: 'success' },
  handover: { label: 'dialihkan ke agent', tone: 'warn' },
  no_reference: { label: 'tidak ada referensi', tone: 'danger' },
  indexing: { label: 'dokumen masih diindeks', tone: 'info' },
  blocked_price: { label: 'harga ditahan guardrail', tone: 'danger' },
  advisor_question: { label: 'pertanyaan advisor', tone: 'info' },
  advisor_final: { label: 'rekap diagnosa', tone: 'success' },
};

export function skeleton() {
  return h('div', {}, pageHead('Coba bot', 'Memuat...', [], 'Company'));
}

export async function render() {
  const tenantId = store.tenantId;
  /** Kept in memory only: a rehearsal leaves no trace anywhere. */
  const history = [];

  const thread = h('div', { class: 'chat-scroll', style: { minHeight: '320px', maxHeight: '52vh' } });
  const detail = h('div', { class: 'col', style: { gap: '10px' } });

  const advisorMode = store.tenant?.bot_mode === 'advisor';
  const box = textarea({
    placeholder: advisorMode
      ? 'Tulis seperti customer, misalnya: halo, saya punya Kopi Senja di Malang'
      : 'Tulis pertanyaan seperti customer, misalnya: berapa harga paket paling murah?',
  });
  box.rows = 2;

  const askButton = button({ label: advisorMode ? 'Kirim' : 'Tanya bot', iconName: 'send', variant: 'primary', onClick: () => ask() });

  function bubble(text, outbound, meta = null) {
    return h(
      'div',
      { class: ['bubble', outbound && 'bubble--out'] },
      text,
      meta && h('div', { class: 'bubble-meta' }, meta),
    );
  }

  /** The options WhatsApp would draw as buttons; clicking one answers with it. */
  function choiceRow(choices) {
    return h(
      'div',
      { class: 'row wrap', style: { gap: '8px', marginTop: '8px', alignSelf: 'flex-start', maxWidth: '90%' } },
      choices.map((option) => button({
        label: option,
        size: 'sm',
        onClick: () => { box.value = option; ask(); },
      })),
    );
  }

  function drawDetail(result) {
    if (result.advisor) {
      const { advisor } = result;
      detail.replaceChildren(
        h(
          'div',
          { class: 'row wrap', style: { gap: '8px' } },
          badge(advisor.final ? 'sesi selesai' : `pertanyaan ${advisor.questionNumber} dari ${advisor.maxQuestions}`, advisor.final ? 'success' : 'info', true),
          badge(`${fmtNumber(result.inputTokens + result.outputTokens)} token`),
          badge(`${fmtNumber(result.elapsedMs)} ms`),
          advisor.brand ? badge(`brand: ${advisor.brand}`) : null,
        ),
        advisor.final
          ? notice('Di WhatsApp, setelah rekap ini bot mengirim tombol "Buka Proposal" berisi link pesat.ai/advisor?sid=...', 'info')
          : null,
        advisor.choices.length
          ? h(
              'div',
              { class: 'col', style: { gap: '6px' } },
              h('div', { class: 'section-title' }, h('h2', { text: advisor.choices.length > 3 ? 'Dikirim sebagai list (lebih dari 3 opsi)' : 'Dikirim sebagai tombol' })),
              h('div', { class: 'row wrap', style: { gap: '6px' } }, advisor.choices.map((option) => badge(option))),
            )
          : notice('Model tidak mengirim pilihan ganda di giliran ini.', advisor.final ? 'info' : 'warn'),
        h('div', { class: 'section-title' }, h('h2', { text: 'Gambar yang akan dibuat' })),
        advisor.imagePrompt
          ? h('div', { class: 'passage-text', text: advisor.imagePrompt })
          : notice('Model tidak menyertakan tag [IMAGE:...] di giliran ini.', 'warn'),
      );
      return;
    }
    const outcome = OUTCOMES[result.outcome] ?? { label: result.outcome, tone: null };
    // replaceChildren coerces null into the literal text "null", so the
    // conditional rows are filtered out before they reach it.
    const rows = [
      h(
        'div',
        { class: 'row wrap', style: { gap: '8px' } },
        badge(outcome.label, outcome.tone, true),
        badge(`${fmtNumber(result.inputTokens + result.outputTokens)} token`),
        badge(`${fmtNumber(result.elapsedMs)} ms`),
      ),
      result.handoverReason ? notice(result.handoverReason, 'warn') : null,
      result.lead
        ? notice(
            `Bot akan mencatat lead: ${Object.entries(result.lead).map(([key, value]) => `${key}=${value}`).join(', ')}. Di simulasi ini tidak disimpan.`,
            'info',
          )
        : null,
      h('div', { class: 'section-title' }, h('h2', { text: `Passage yang dibaca (${result.passages.length})` })),
      result.passages.length
        ? h(
            'div',
            { class: 'col', style: { gap: '8px' } },
            result.passages.map((passage, index) =>
              h(
                'div',
                { class: 'passage', style: { '--i': index } },
                h(
                  'div',
                  { class: 'passage-head' },
                  h('strong', { text: passage.title }),
                  h('span', { class: 'push' }, badge(`skor ${passage.score.toFixed(3)}`)),
                ),
                h('div', { class: 'passage-text', text: passage.text }),
              ),
            ),
          )
        : notice(
            'Tidak ada passage yang cocok, jadi bot akan mengaku belum tahu dan menawarkan agent. Tambahkan dokumen untuk pertanyaan seperti ini.',
            'warn',
          ),
    ];
    detail.replaceChildren(...rows.filter(Boolean));
  }

  let started = false;

  async function ask() {
    const text = box.value.trim();
    if (!text) {
      toast('Tulis pertanyaannya dulu.', 'error');
      return;
    }

    if (!started) {
      thread.replaceChildren();
      started = true;
    }
    thread.appendChild(bubble(text, false, 'Customer (simulasi)'));
    const pending = typingIndicator();
    thread.appendChild(pending);
    thread.scrollTop = thread.scrollHeight;
    box.value = '';
    setLoading(askButton, true);

    try {
      const result = await endpoints.simulate(tenantId, text, history);
      pending.remove();
      thread.appendChild(bubble(result.reply, true, OUTCOMES[result.outcome]?.label ?? result.outcome));
      if (result.advisor?.choices.length) thread.appendChild(choiceRow(result.advisor.choices));
      thread.scrollTop = thread.scrollHeight;
      history.push({ role: 'user', content: text }, { role: 'assistant', content: result.reply });
      drawDetail(result);
    } catch (error) {
      pending.remove();
      thread.appendChild(
        h('div', { style: { alignSelf: 'center', maxWidth: '90%' } }, notice(error.message, 'danger')),
      );
    } finally {
      setLoading(askButton, false);
      box.focus();
    }
  }

  box.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      ask();
    }
  });

  mount(
    thread,
    h(
      'div',
      { class: 'empty', style: { margin: 'auto' } },
      icon('bot', 28),
      h('h3', { text: 'Belum ada percakapan simulasi' }),
      h('p', {
        text: 'Tanyakan apa saja seperti customer. Tidak ada pesan yang dikirim ke WhatsApp, tidak ada lead yang tersimpan, dan percakapan ini tidak muncul di Inbox.',
      }),
    ),
  );

  const reset = button({
    label: 'Mulai ulang',
    iconName: 'refresh',
    onClick: () => {
      history.length = 0;
      started = false;
      mount(thread, h('div', { class: 'empty', style: { margin: 'auto' } }, icon('bot', 28), h('h3', { text: 'Percakapan simulasi direset' })));
      detail.replaceChildren();
    },
  });

  return h(
    'div',
    {},
    pageHead(
      'Coba bot',
      'Uji jawaban bot tanpa customer sungguhan. Aman dipakai untuk demo maupun memperbaiki knowledge base.',
      [reset],
      'Company',
    ),
    notice(
      'Simulasi memakai dokumen, persona, dan model yang sama dengan bot sungguhan. Tidak ada pesan terkirim ke WhatsApp dan tidak ada lead yang tersimpan, tetapi token model tetap terpakai dan tercatat di Pemakaian.',
      'info',
    ),
    h(
      'div',
      { class: 'grid split', style: { marginTop: '16px' } },
      card(
        cardHead('Percakapan simulasi'),
        h('div', { style: { background: 'var(--c-chat-bg)' } }, thread),
        h('div', { class: 'composer' }, box, askButton),
        h('div', { class: 'composer-hint' }, h('span', { text: 'Enter untuk kirim, Shift+Enter untuk baris baru.' })),
      ),
      card(cardHead('Di balik jawaban'), cardBody(detail)),
    ),
  );
}
