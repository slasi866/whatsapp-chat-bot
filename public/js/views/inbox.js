import { h, mount } from '../core/dom.js';
import { endpoints } from '../core/api.js';
import { onboardingSlot } from '../components/onboarding.js';
import { store } from '../core/store.js';
import { poll, onTeardown } from '../core/router.js';
import { toast } from '../core/toast.js';
import { icon } from '../components/icon.js';
import { avatar } from '../components/avatar.js';
import { badge, button, notice, searchInput, select, setLoading, textarea } from '../components/ui.js';

/** Meta's delivery states, in the language the rest of the console speaks. */
const DELIVERY_LABELS = {
  queued: 'antre',
  pending: 'antre',
  accepted: 'terkirim ke WhatsApp',
  sent: 'terkirim',
  delivered: 'sampai',
  read: 'dibaca',
  failed: 'gagal',
  cancelled: 'dibatalkan',
  unknown: 'status tidak jelas',
};

const DELIVERY_HINTS = {
  accepted: 'WhatsApp menerima pesan; status sampai/dibaca menyusul.',
  cancelled: 'Tidak jadi dikirim, biasanya karena tenant nonaktif atau percakapan berpindah.',
  unknown: 'Periksa di Operasional sebelum mengirim ulang.',
  failed: 'Lihat detail di Operasional untuk alasan penolakan Meta.',
};

/** WhatsApp's own ceiling for one free-form message, mirrored by the API. */
const MAX_REPLY_CHARS = 4096;
/** Where the backend starts splitting a reply into several messages. */
const SPLIT_AT = 3900;
import { emptyState, skeletonList } from '../components/feedback.js';
import { typingIndicator } from '../core/motion.js';
import { infoDialog, confirmDialog } from '../core/modal.js';
import { input, field } from '../components/ui.js';
import {
  dayKey,
  fmtDayLabel,
  fmtRelative,
  fmtTime,
  serviceWindowLeft,
  withinServiceWindow,
} from '../core/format.js';

/** The inbox owns the full height of the content column. */
export const flush = true;

const LIST_POLL_MS = 12000;
const THREAD_POLL_MS = 5000;
const PAGE_SIZE = 50;

/** Nothing read yet, or a message arrived after the agent last looked. */
function isUnread(conversation) {
  if (!conversation.last_inbound_at) return false;
  return !conversation.agent_read_at || conversation.last_inbound_at > conversation.agent_read_at;
}

const STATUS_OPTIONS = [
  { value: '', label: 'Semua status' },
  { value: 'bot', label: 'Dijawab bot' },
  { value: 'human', label: 'Ditangani agent' },
  { value: 'closed', label: 'Selesai' },
];

export function skeleton() {
  return h(
    'div',
    { class: 'inbox' },
    h(
      'aside',
      { class: 'conv-pane' },
      h('div', { class: 'conv-pane-head' }, h('div', { class: 'skeleton', style: { height: '34px' } })),
      h('div', { class: 'conv-scroll' }, skeletonList(7)),
    ),
    h('section', { class: 'chat' }),
  );
}

export async function render({ isCurrent = () => true } = {}) {
  const tenantId = store.tenantId;
  let convOffset = 0;
  let convHasMore = false;
  let alive = true;
  let listRequest = 0;
  let threadRequest = 0;
  let searchTimer;
  let sending = false;
  const drafts = new Map();
  const requestIds = new Map();
  let history = [];
  let historyCursor = null;
  let historyMore = false;
  onTeardown(() => { alive = false; clearTimeout(searchTimer); });
  const current = () => alive && isCurrent();

  const convScroll = h('div', { class: 'conv-scroll' }, skeletonList(6));
  const chatPane = h('section', { class: 'chat' });

  const statusSelect = select({
    value: store.conversationFilter,
    options: STATUS_OPTIONS,
    onChange: (event) => {
      store.conversationFilter = event.target.value;
      convOffset = 0;
      store.conversations = [];
      loadConversations();
    },
  });

  const refreshButton = button({
    iconName: 'refresh',
    size: 'sm',
    variant: 'ghost',
    title: 'Muat ulang',
    onClick: () => loadConversations(),
  });

  const convPane = h(
    'aside',
    { class: 'conv-pane' },
    h(
      'div',
      { class: 'conv-pane-head' },
      searchInput({
        placeholder: 'Cari nama atau nomor...',
        value: store.conversationQuery,
        onInput: (event) => {
          store.conversationQuery = event.target.value;
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => { convOffset = 0; store.conversations = []; loadConversations(); }, 250);
        },
      }),
      h('div', { class: 'row' }, statusSelect, refreshButton),
    ),
    convScroll,
  );

  // --- Conversation list -------------------------------------------------

  function visibleConversations() {
    const term = store.conversationQuery.trim().toLowerCase();
    if (!term) return store.conversations;
    return store.conversations.filter(
      (conversation) =>
        (conversation.contact_name ?? '').toLowerCase().includes(term) ||
        conversation.contact_wa_id.includes(term),
    );
  }

  function drawConversations() {
    const list = visibleConversations();

    if (list.length === 0) {
      mount(
        convScroll,
        emptyState({
          iconName: store.conversations.length ? 'search' : 'message',
          title: store.conversations.length ? 'Tidak ada yang cocok' : 'Belum ada percakapan',
          message: store.conversations.length
            ? 'Ubah kata kunci atau filter status.'
            : 'Percakapan muncul di sini begitu customer mengirim pesan ke nomor WhatsApp company.',
        }),
      );
      return;
    }

    const listNode = h(
      'div',
      { class: 'stagger' },
      list.map((conversation, index) =>
        h(
          'button',
          {
            class: 'conv',
            style: { '--i': index },
            dataset: { unread: isUnread(conversation) ? 'true' : 'false' },
            role: 'option',
            'aria-selected': conversation.id === store.activeConversationId ? 'true' : 'false',
            onClick: () => selectConversation(conversation.id),
          },
          avatar(conversation.contact_name ?? conversation.contact_wa_id, conversation.contact_wa_id),
          h(
            'div',
            { class: 'conv-main' },
            h(
              'div',
              { class: 'conv-top' },
              h('span', {
                class: 'conv-name',
                text: conversation.contact_name || conversation.contact_wa_id,
              }),
              h('span', { class: 'conv-when', text: fmtRelative(conversation.last_message_at) }),
              isUnread(conversation) && h('i', { class: 'conv-unread', title: 'Belum dibaca' }),
            ),
            h(
              'div',
              { class: 'conv-bottom' },
              conversation.status === 'human'
                ? badge('agent', 'warn', true)
                : badge('bot', 'success', true),
              !withinServiceWindow(conversation.last_inbound_at) &&
                badge('di luar 24 jam', null),
            ),
          ),
        ),
      ),
    );

    const more = convHasMore
      ? h(
          'div',
          { style: { padding: '12px' } },
          button({
            label: 'Muat lebih banyak',
            variant: 'ghost',
            size: 'sm',
            block: true,
            onClick: () => loadConversations(true, true),
          }),
        )
      : null;

    mount(convScroll, listNode, more);
  }

  /**
   * Polling refreshes the first page and merges it in by id, so rows the agent
   * pulled in with "load more" are not thrown away every few seconds.
   */
  function mergeConversations(fresh) {
    const byId = new Map(store.conversations.map((item) => [item.id, item]));
    for (const item of fresh) byId.set(item.id, item);
    store.conversations = [...byId.values()].sort(
      (a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0),
    );
  }

  async function loadConversations(quiet = false, append = false) {
    const request = ++listRequest;
    const requestedOffset = append ? convOffset : 0;
    try {
      const { conversations, has_more, next_offset } = await endpoints.listConversations(
        tenantId,
        store.conversationFilter,
        { limit: PAGE_SIZE, offset: requestedOffset, q: store.conversationQuery },
      );
      if (!current() || request !== listRequest) return;

      if (append) mergeConversations(conversations);
      else if (convOffset > PAGE_SIZE || store.conversations.length > PAGE_SIZE) mergeConversations(conversations);
      else store.conversations = conversations;

      store.conversations = store.conversations.filter((item) => !store.conversationFilter || item.status === store.conversationFilter);
      if (append || store.conversations.length <= PAGE_SIZE) {
        convHasMore = has_more;
        convOffset = next_offset ?? (requestedOffset + conversations.length);
      }
      drawConversations();

    } catch (error) {
      if (!current() || request !== listRequest) return;
      if (!quiet) {
        mount(convScroll, emptyState({ iconName: 'alert', title: 'Gagal memuat', message: error.message }));
      }
    }
  }

  // --- Chat pane ---------------------------------------------------------

  function drawChatPlaceholder() {
    mount(
      chatPane,
      emptyState({
        iconName: 'message',
        title: 'Pilih percakapan',
        message: 'Transkrip dan kolom balasan muncul di sini.',
      }),
    );
  }

  function selectConversation(id) {
    const box = chatPane.querySelector('.composer textarea');
    if (box && store.activeConversationId) drafts.set(store.activeConversationId, box.value);
    history = []; historyCursor = null; historyMore = false;
    store.activeConversationId = id;
    for (const node of convScroll.querySelectorAll('.conv')) {
      node.setAttribute('aria-selected', 'false');
    }
    drawConversations();
    loadMessages(id);
  }

  function buildTranscript(conversation, messages) {
    const scroll = h('div', { class: 'chat-scroll' });

    if (messages.length === 0) {
      scroll.appendChild(
        emptyState({ iconName: 'message', title: 'Belum ada pesan di percakapan ini.' }),
      );
      return scroll;
    }

    let lastDay = null;
    let lastSide = null;
    let lastAuthor = null;
    // Drives the staggered entrance; capped in CSS so long threads stay quick.
    let bubbleIndex = 0;

    for (const message of messages) {
      const currentDay = dayKey(message.created_at);
      if (currentDay !== lastDay) {
        scroll.appendChild(h('div', { class: 'day-sep', text: fmtDayLabel(message.created_at) }));
        lastDay = currentDay;
        lastSide = null;
        lastAuthor = null;
      }

      const outbound = message.role !== 'user';
      const author =
        message.role === 'user'
          ? conversation.contact_name || conversation.contact_wa_id
          : message.role === 'agent'
            ? (message.agent_name ? `Agent - ${message.agent_name}` : 'Agent')
            : 'Bot';

      const grouped = lastSide === outbound;
      scroll.appendChild(
        h(
          'div',
          {
            class: ['bubble', outbound && 'bubble--out', grouped && 'bubble--grouped'],
            style: { '--i': bubbleIndex++ },
          },
          message.content,
          h(
            'div',
            { class: 'bubble-meta' },
            author !== lastAuthor && h('span', { class: 'bubble-author', text: author }),
            h('span', { text: fmtTime(message.created_at) }),
            outbound && message.delivery_status
              && h('span', {
                text: DELIVERY_LABELS[message.delivery_status] ?? message.delivery_status,
                title: message.delivery_error || DELIVERY_HINTS[message.delivery_status] || '',
              }),
          ),
        ),
      );

      lastSide = outbound;
      lastAuthor = author;
    }

    return scroll;
  }

  function buildComposer(conversation) {
    const box = textarea({ placeholder: 'Tulis balasan sebagai agent...' });
    box.rows = 1;
    box.maxLength = MAX_REPLY_CHARS;
    box.disabled = conversation.status !== 'human' || sending;
    box.value = drafts.get(conversation.id) ?? '';

    const counter = h('span', { class: 'composer-count' });
    /**
     * WhatsApp takes 4096 characters per message and the backend splits
     * anything longer than SPLIT_AT, so the counter has to warn before the
     * customer receives one paste as a burst of notifications.
     */
    function paintCounter() {
      const length = box.value.length;
      const parts = Math.ceil(length / SPLIT_AT) || 1;
      counter.textContent = parts > 1
        ? `${length}/${MAX_REPLY_CHARS} · terkirim sebagai ${parts} pesan`
        : `${length}/${MAX_REPLY_CHARS}`;
      counter.dataset.state = parts > 1 ? 'warn' : length > MAX_REPLY_CHARS * 0.9 ? 'near' : 'ok';
    }

    // Grow with the message instead of scrolling a one-line field.
    box.addEventListener('input', () => {
      drafts.set(conversation.id, box.value);
      box.style.height = 'auto';
      box.style.height = `${Math.min(140, box.scrollHeight)}px`;
      paintCounter();
    });
    paintCounter();

    const sendButton = button({
      iconName: 'send',
      variant: 'primary',
      title: 'Kirim',
      disabled: conversation.status !== 'human' || sending,
      onClick: () => send(),
    });

    async function send() {
      if (sending || conversation.status !== 'human' || !current()) return;
      const text = box.value.trim();
      if (!text) {
        toast('Tulis balasan dulu sebelum mengirim.', 'error');
        return;
      }
      if (text.length > MAX_REPLY_CHARS) {
        toast(`Balasan maksimal ${MAX_REPLY_CHARS} karakter.`, 'error');
        return;
      }
      // One paste can become several notifications on the customer's phone,
      // so a split is a decision the agent makes rather than discovers.
      const parts = Math.ceil(text.length / SPLIT_AT);
      if (parts > 1) {
        const go = await confirmDialog({
          title: `Kirim sebagai ${parts} pesan?`,
          description: `Balasan ini ${text.length} karakter, melebihi batas satu pesan WhatsApp, jadi customer akan menerima ${parts} pesan terpisah dan kuota terpakai ${parts} kali.`,
          confirmLabel: `Kirim ${parts} pesan`,
        });
        if (!go) return;
      }
      sending = true;
      box.disabled = true;
      const previous = requestIds.get(conversation.id);
      const requestId = previous?.text === text ? previous.id : crypto.randomUUID();
      requestIds.set(conversation.id, { text, id: requestId });
      setLoading(sendButton, true);

      // Show the message as pending rather than leaving the thread frozen
      // while the Graph API call is in flight.
      const scroll = chatPane.querySelector('.chat-scroll');
      const pending = typingIndicator();
      if (scroll) {
        scroll.appendChild(pending);
        scroll.scrollTop = scroll.scrollHeight;
      }

      try {
        const result = await endpoints.sendMessage(tenantId, conversation.id, text, requestId);
        drafts.delete(conversation.id);
        requestIds.delete(conversation.id);
        box.value = '';
        box.style.height = 'auto';
        paintCounter();
        if (!result.sent) toast('Pengiriman dicatat. Periksa status pesan atau Operasional sebelum mencoba lagi.', 'info');
        if (store.activeConversationId === conversation.id) await loadMessages(conversation.id);
        await loadConversations(true);
      } catch (error) {
        pending.remove();
        toast(error.message, 'error');
      } finally {
        sending = false;
        box.disabled = false;
        setLoading(sendButton, false);
        if (current() && store.activeConversationId === conversation.id) loadMessages(conversation.id, true);
      }
    }

    box.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        send();
      }
    });

    return h(
      'div',
      {},
      h('div', { class: 'composer' }, box, sendButton),
      h(
        'div',
        { class: 'composer-hint' },
        h('span', {
          text: conversation.status === 'human'
            ? 'Enter untuk kirim, Shift+Enter untuk baris baru.'
            : 'Ambil alih percakapan dulu supaya bisa membalas dari sini.',
        }),
        counter,
      ),
    );
  }

  function playNotificationSound() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12); // A5
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    } catch {
      // AudioContext might be restricted by browser autoplay policy
    }
  }

  async function loadMessages(conversationId, quiet = false, older = false) {
    if (!current() || (quiet && sending)) return;
    const request = ++threadRequest;
    let conversation;
    try { conversation = (await endpoints.getConversation(tenantId, conversationId)).conversation; }
    catch (error) { if (current() && !quiet) toast(error.message, 'error'); return; }
    if (!current() || request !== threadRequest || store.activeConversationId !== conversationId) return;
    if (!conversation) return;

    if (!quiet) {
      mount(
        chatPane,
        h('div', { class: 'chat-scroll' }, skeletonList(4)),
      );
    }

    let messages;
    try {
      const data = await endpoints.listMessages(tenantId, conversationId, older ? { before: historyCursor } : {});
      if (!current() || request !== threadRequest || store.activeConversationId !== conversationId) return;
      const firstLoad = history.length === 0;
      const byId = new Map((older || quiet ? history : []).map((m) => [m.id ?? `${m.created_at}:${m.role}:${m.content}`, m]));
      const prevCount = history.length;
      for (const message of data.messages) byId.set(message.id ?? `${message.created_at}:${message.role}:${message.content}`, message);
      history = [...byId.values()].sort((a, b) => a.created_at - b.created_at || (a.cursor_id ?? 0) - (b.cursor_id ?? 0));
      if (older || !quiet || firstLoad) { historyCursor = data.next_before; historyMore = data.has_more; }
      if (quiet && !firstLoad && history.length > prevCount) {
        const latest = history[history.length - 1];
        if (latest && latest.role === 'user') {
          playNotificationSound();
        }
      }
      messages = history;
    } catch (error) {
      if (!current() || request !== threadRequest || store.activeConversationId !== conversationId) return;
      if (!quiet) {
        mount(chatPane, emptyState({ iconName: 'alert', title: 'Gagal memuat', message: error.message }));
      }
      return;
    }

    // A background refresh must not discard what the agent is typing.
    const existingBox = chatPane.querySelector('.composer textarea');
    const draft = existingBox ? existingBox.value : drafts.get(conversationId) ?? '';
    const hadFocus = existingBox && document.activeElement === existingBox;
    const previousScroll = chatPane.querySelector('.chat-scroll');
    const wasAtBottom = previousScroll
      ? previousScroll.scrollHeight - previousScroll.scrollTop - previousScroll.clientHeight < 60
      : true;

    const isHuman = conversation.status === 'human';
    const canReply = withinServiceWindow(conversation.last_inbound_at);

    const ownerButton = button({
      label: isHuman ? 'Kembalikan ke Bot' : 'Ambil Alih',
      iconName: isHuman ? 'bot' : 'user',
      size: 'sm',
      variant: isHuman ? 'default' : 'primary',
      onClick: async () => {
        setLoading(ownerButton, true);
        try {
          if (isHuman) await endpoints.release(tenantId, conversationId);
          else await endpoints.takeover(tenantId, conversationId);
          toast(isHuman ? 'Dikembalikan ke bot.' : 'Percakapan diambil alih.', 'success');
          await loadConversations(true);
          await loadMessages(conversationId);
        } catch (error) {
          toast(error.message, 'error');
          setLoading(ownerButton, false);
        }
      },
    });

    const head = h(
      'header',
      { class: 'chat-head' },
      avatar(conversation.contact_name ?? conversation.contact_wa_id, conversation.contact_wa_id),
      h(
        'div',
        { class: 'truncate' },
        h('div', {
          class: 'strong truncate',
          text: conversation.contact_name || conversation.contact_wa_id,
        }),
        h('div', { class: 't-xs faint truncate', text: conversation.contact_wa_id }),
      ),
      h(
        'div',
        { class: 'row push' },
        isHuman ? badge('agent', 'warn', true) : badge('bot', 'success', true),
        canReply &&
          h(
            'span',
            { class: 'badge' },
            icon('clock', 12),
            h('span', { text: serviceWindowLeft(conversation.last_inbound_at) }),
          ),
        ownerButton,
        button({ label: 'Selesai', size: 'sm', onClick: async () => {
          try { await endpoints.closeConversation(tenantId, conversationId); await loadConversations(); await loadMessages(conversationId); }
          catch (error) { toast(error.message, 'error'); }
        } }),
      ),
    );

    const transcript = buildTranscript(conversation, messages);
    if (historyMore && historyCursor) transcript.prepend(button({ label: 'Muat pesan sebelumnya', size: 'sm', onClick: () => loadMessages(conversationId, true, true) }));

    const footer = canReply
      ? h(
          'div',
          {},
          !isHuman &&
            h(
              'div',
              { class: 'chat-blocked' },
              notice(
                'Bot masih menjawab percakapan ini. Ambil alih dulu agar customer tidak menerima dua jawaban.',
                'warn',
              ),
            ),
          buildComposer(conversation),
        )
      : h(
          'div',
          { class: 'chat-blocked' },
          notice(
            'Sudah lewat 24 jam sejak pesan terakhir customer. Meta menolak balasan teks bebas di luar jendela itu, jadi lanjutkan dengan template yang sudah disetujui.',
            'warn',
          ),
          button({ label: 'Kirim template', disabled: !isHuman, onClick: async () => {
            const name = input({ id: 'template-name', placeholder: 'nama_template' });
            const language = input({ id: 'template-language', value: 'id' });
            const parameters = textarea({ id: 'template-parameters', placeholder: 'Satu parameter body per baris' });
            if (!await confirmDialog({ title: 'Template Meta yang disetujui', description: 'Pastikan nama, bahasa, dan urutan parameter sesuai template di akun Meta.', confirmLabel: 'Kirim template',
              content: h('div', { class: 'col' }, field({ label: 'Nama', control: name }), field({ label: 'Bahasa', control: language }), field({ label: 'Parameter', control: parameters })) })) return;
            try { const result = await endpoints.sendMessage(tenantId, conversationId, '', crypto.randomUUID(), {
              template_name: name.value.trim(), template_language: language.value.trim(), template_params: parameters.value ? parameters.value.split('\n') : [] });
              toast(result.sent ? 'Template diterima API.' : 'Periksa status pengiriman di Operasional.', 'info'); await loadMessages(conversationId);
            } catch (error) { toast(error.message, 'error'); }
          } }),
        );

    mount(chatPane, head, transcript, footer);

    if (older && previousScroll) transcript.scrollTop = transcript.scrollHeight - previousScroll.scrollHeight + previousScroll.scrollTop;
    else if (wasAtBottom) transcript.scrollTop = transcript.scrollHeight;
    else if (previousScroll) transcript.scrollTop = previousScroll.scrollTop;

    const newBox = chatPane.querySelector('.composer textarea');
    if (newBox && draft) {
      newBox.value = draft;
      newBox.style.height = 'auto';
      newBox.style.height = `${Math.min(140, newBox.scrollHeight)}px`;
      if (hadFocus) {
        newBox.focus();
        newBox.setSelectionRange(draft.length, draft.length);
      }
    }
  }

  // --- Wire up -----------------------------------------------------------

  drawChatPlaceholder();
  await loadConversations();
  if (!current()) return h('div');

  if (store.activeConversationId) {
    await loadMessages(store.activeConversationId);
  }
  if (!current()) return h('div');

  poll(() => loadConversations(true), LIST_POLL_MS);
  poll(() => {
    if (store.activeConversationId) loadMessages(store.activeConversationId, true);
  }, THREAD_POLL_MS);

  // The first page after login is also where a new tenant learns what to do.
  return h('div', { class: 'col', style: { gap: '16px' } },
    onboardingSlot(tenantId),
    h('div', { class: 'inbox' }, convPane, chatPane));
}
