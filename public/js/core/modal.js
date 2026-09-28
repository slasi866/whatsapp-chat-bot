import { h } from './dom.js';
import { button } from '../components/ui.js';

/**
 * Accessible dialog. Replaces window.confirm so destructive actions can carry
 * real context, and so the wording is in the product's own voice.
 *
 * Focus is trapped while open and returned to the trigger on close, and Escape
 * always resolves to a cancel.
 */
function openDialog({ title, description, content, actions, wide, persistent = false }) {
  const previouslyFocused = document.activeElement;

  return new Promise((resolve) => {
    const close = (result) => {
      document.removeEventListener('keydown', onKeydown, true);
      scrim.remove();
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
      resolve(result);
    };

    const dialog = h(
      'div',
      {
        class: ['modal', wide && 'modal--wide'],
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': title,
      },
      h(
        'div',
        { class: 'modal-head' },
        h('h2', { text: title }),
        description && h('p', { class: 'muted', style: { marginTop: '4px' }, text: description }),
      ),
      content && h('div', { class: 'modal-body' }, content),
      h('div', { class: 'modal-foot' }, actions(close)),
    );

    const scrim = h(
      'div',
      {
        class: 'modal-scrim',
        onClick: (event) => {
          if (!persistent && event.target === scrim) close(null);
        },
      },
      dialog,
    );

    function onKeydown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (persistent) return;
        close(null);
        return;
      }
      if (event.key !== 'Tab') return;

      const focusable = dialog.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', onKeydown, true);
    document.body.appendChild(scrim);

    const autofocus = dialog.querySelector('[data-autofocus]') ?? dialog.querySelector('button');
    if (autofocus instanceof HTMLElement) autofocus.focus();
  });
}

/** Resolves true only when the user picks the confirming action. */
export function confirmDialog({
  title,
  description,
  confirmLabel = 'Lanjutkan',
  cancelLabel = 'Batal',
  danger = false,
  content = null,
}) {
  return openDialog({
    title,
    description,
    content,
    actions: (close) => [
      button({ label: cancelLabel, variant: 'ghost', onClick: () => close(false) }),
      button({
        label: confirmLabel,
        variant: danger ? 'danger' : 'primary',
        autofocus: true,
        onClick: () => close(true),
      }),
    ],
  });
}

/**
 * Confirmation that cannot be given by reflex: the caller names a phrase, and
 * the action stays disabled until it has been typed back exactly. Reserved for
 * things that destroy a paying client's data.
 *
 * Resolves true only when the phrase matched and the action was taken.
 */
export function typeToConfirmDialog({
  title,
  description,
  phrase,
  hint = 'Ketik untuk mengonfirmasi',
  confirmLabel = 'Hapus permanen',
  cancelLabel = 'Batal',
}) {
  const field = h('input', {
    class: 'input',
    type: 'text',
    autocomplete: 'off',
    spellcheck: false,
    placeholder: phrase,
    'aria-label': hint,
    dataset: { autofocus: 'true' },
  });

  return openDialog({
    title,
    description,
    content: h(
      'div',
      { class: 'col', style: { gap: '6px' } },
      h('label', { class: 't-sm strong', text: `${hint}: ${phrase}` }),
      field,
    ),
    actions: (close) => {
      const confirm = button({
        label: confirmLabel,
        variant: 'danger',
        disabled: true,
        onClick: () => close(field.value.trim() === phrase),
      });
      field.addEventListener('input', () => {
        confirm.disabled = field.value.trim() !== phrase;
      });
      // Enter is the natural finish once the phrase is right.
      field.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && field.value.trim() === phrase) {
          event.preventDefault();
          close(true);
        }
      });
      return [button({ label: cancelLabel, variant: 'ghost', onClick: () => close(false) }), confirm];
    },
  });
}

/** Informational dialog with a single dismiss action. */
export function infoDialog({ title, description, content, closeLabel = 'Tutup', wide = false, persistent = false }) {
  return openDialog({
    title,
    description,
    content,
    wide,
    persistent,
    actions: (close) => [
      button({ label: closeLabel, variant: 'primary', autofocus: true, onClick: () => close(true) }),
    ],
  });
}
