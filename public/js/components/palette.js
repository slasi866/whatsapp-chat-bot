import { h, mount } from '../core/dom.js';
import { icon } from './icon.js';

/**
 * Command palette.
 *
 * One keyboard entry point for everything the sidebar can reach plus the
 * actions that have no obvious home (switch tenant, change theme, sign out).
 * It is deliberately dependency free: the caller passes plain command
 * objects, so this file knows nothing about routes or the session.
 *
 * @typedef {{id: string, section: string, label: string, sub?: string,
 *            iconName?: string, keywords?: string, run: () => void}} Command
 */

let current = null;

function score(command, query) {
  if (!query) return 0;
  const haystack = `${command.label} ${command.sub ?? ''} ${command.keywords ?? ''}`.toLowerCase();
  const index = haystack.indexOf(query);
  // A match at the start of the label outranks one buried in the keywords.
  if (index === -1) return -1;
  return command.label.toLowerCase().startsWith(query) ? 100 : 50 - Math.min(index, 40);
}

/**
 * @param {{commands: Command[], placeholder?: string,
 *          loadMore?: () => Promise<Command[]>}} options
 */
export function openPalette({ commands, placeholder = 'Cari halaman, tenant, atau aksi...', loadMore = null }) {
  if (current) current.close();

  let all = [...commands];
  let matches = all;
  let activeIndex = 0;

  const list = h('div', { class: 'palette-list', role: 'listbox' });
  const input = h('input', {
    type: 'text',
    placeholder,
    spellcheck: false,
    'aria-label': placeholder,
    onInput: () => {
      activeIndex = 0;
      draw();
    },
  });

  function draw() {
    const query = input.value.trim().toLowerCase();
    matches = query
      ? all
          .map((command) => ({ command, rank: score(command, query) }))
          .filter((entry) => entry.rank >= 0)
          .sort((a, b) => b.rank - a.rank)
          .map((entry) => entry.command)
      : all;

    if (!matches.length) {
      mount(
        list,
        h('div', { class: 'empty', style: { padding: '32px 20px' } },
          icon('search', 26),
          h('h3', { text: 'Tidak ada yang cocok' }),
          h('p', { text: 'Coba kata kunci lain, misalnya nama tenant atau nama halaman.' }),
        ),
      );
      return;
    }

    activeIndex = Math.min(activeIndex, matches.length - 1);
    const nodes = [];
    let section = null;
    matches.forEach((command, index) => {
      if (command.section !== section) {
        section = command.section;
        nodes.push(h('div', { class: 'palette-section', text: section }));
      }
      nodes.push(
        h(
          'button',
          {
            class: 'palette-item',
            type: 'button',
            role: 'option',
            dataset: { active: index === activeIndex ? 'true' : 'false', index: String(index) },
            'aria-selected': index === activeIndex,
            onMouseEnter: () => {
              activeIndex = index;
              paintActive();
            },
            onClick: () => choose(command),
          },
          h('span', { class: 'nav-chip' }, icon(command.iconName ?? 'arrowRight', 15)),
          h(
            'span',
            { class: 'col', style: { gap: '1px', minWidth: '0' } },
            h('span', { class: 'truncate', text: command.label }),
            command.sub && h('span', { class: 'sub truncate', text: command.sub }),
          ),
          index === activeIndex ? h('span', { class: 'kbd push', text: 'Enter' }) : null,
        ),
      );
    });
    mount(list, nodes);
  }

  function paintActive() {
    for (const node of list.querySelectorAll('.palette-item')) {
      const isActive = Number(node.dataset.index) === activeIndex;
      node.dataset.active = isActive ? 'true' : 'false';
      node.setAttribute('aria-selected', String(isActive));
      if (isActive) node.scrollIntoView({ block: 'nearest' });
    }
  }

  function move(delta) {
    if (!matches.length) return;
    activeIndex = (activeIndex + delta + matches.length) % matches.length;
    draw();
  }

  function choose(command) {
    close();
    command.run();
  }

  function close() {
    if (current !== api) return;
    current = null;
    document.removeEventListener('keydown', onKeydown, true);
    scrim.remove();
  }

  function onKeydown(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(-1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const command = matches[activeIndex];
      if (command) choose(command);
    }
  }

  const panel = h(
    'div',
    { class: 'palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Perintah cepat' },
    h('div', { class: 'palette-search' }, icon('search', 18), input),
    list,
    h(
      'div',
      { class: 'palette-foot' },
      h('span', { class: 'kbd', text: '↑↓' }),
      h('span', { text: 'pilih' }),
      h('span', { class: 'kbd', text: 'Enter' }),
      h('span', { text: 'buka' }),
      h('span', { class: 'kbd', text: 'Esc' }),
      h('span', { text: 'tutup' }),
    ),
  );

  const scrim = h('div', {
    class: 'palette-scrim',
    onClick: (event) => {
      if (event.target === scrim) close();
    },
  }, panel);

  const api = { close };
  current = api;

  document.addEventListener('keydown', onKeydown, true);
  document.body.appendChild(scrim);
  draw();
  requestAnimationFrame(() => input.focus());

  // Slower sources (the tenant list) fold in without holding the panel back.
  if (loadMore) {
    loadMore()
      .then((extra) => {
        if (current !== api || !extra?.length) return;
        all = [...all, ...extra];
        draw();
      })
      .catch(() => {
        /* The palette still works with the commands it already has. */
      });
  }

  return api;
}

export function closePalette() {
  current?.close();
}

export function paletteIsOpen() {
  return Boolean(current);
}
