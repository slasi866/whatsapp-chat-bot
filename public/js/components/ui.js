import { h, svg } from '../core/dom.js';
import { countUp, nextFrame, prefersReducedMotion } from '../core/motion.js';
import { icon } from './icon.js';

/**
 * Form and action primitives. Every view builds its interface from these, so
 * spacing, states, and validation wording stay identical across pages.
 */

export function button({
  label,
  variant = 'default',
  size = 'md',
  iconName = null,
  onClick = null,
  type = 'button',
  disabled = false,
  block = false,
  autofocus = false,
  title = null,
  ariaLabel = null,
}) {
  const node = h(
    'button',
    {
      type,
      class: [
        'btn',
        variant !== 'default' && `btn--${variant}`,
        size === 'sm' && 'btn--sm',
        !label && 'btn--icon',
        block && 'btn--block',
      ],
      disabled,
      title,
      'aria-label': ariaLabel ?? (!label ? title : null),
      dataset: autofocus ? { autofocus: 'true' } : {},
      onClick,
    },
    iconName && icon(iconName, size === 'sm' ? 14 : 16),
    label && h('span', { class: 'btn-label', text: label }),
  );
  attachRipple(node);
  return node;
}

/**
 * Grows a circle from the pointer on press. Purely tactile: the element is
 * added on pointerdown and removes itself when its animation ends, so nothing
 * accumulates and reduced-motion viewers get no extra node at all.
 */
export function attachRipple(node) {
  node.addEventListener('pointerdown', (event) => {
    if (prefersReducedMotion() || node.disabled) return;
    const box = node.getBoundingClientRect();
    const size = Math.max(box.width, box.height);
    const ripple = h('span', {
      class: 'ripple',
      style: {
        width: `${size}px`,
        height: `${size}px`,
        left: `${event.clientX - box.left - size / 2}px`,
        top: `${event.clientY - box.top - size / 2}px`,
      },
    });
    ripple.addEventListener('animationend', () => ripple.remove());
    node.appendChild(ripple);
  });
  return node;
}

/** Toggles a button into its spinner state during an in-flight request. */
export function setLoading(node, loading) {
  node.dataset.loading = loading ? 'true' : 'false';
  node.disabled = loading;
}

export function field({ label, control, hint = null, id = null }) {
  return h(
    'div',
    { class: 'field' },
    label && h('label', { for: id, text: label }),
    control,
    hint && (typeof hint === 'string' ? h('span', { class: 'hint', text: hint }) : hint),
  );
}

/**
 * Browsers render their own validation bubbles in the browser's language, so a
 * required field on an Indonesian form says "Please fill out this field". This
 * replaces the text, and clears it on input so a corrected field stops
 * reporting the old complaint.
 */
export function localizeValidation(node, { required = 'Bagian ini wajib diisi.', pattern = 'Format isian belum sesuai.' } = {}) {
  const apply = () => {
    node.setCustomValidity('');
    if (node.validity.valueMissing) node.setCustomValidity(required);
    else if (node.validity.patternMismatch || node.validity.typeMismatch) node.setCustomValidity(pattern);
  };
  node.addEventListener('invalid', apply);
  node.addEventListener('input', () => node.setCustomValidity(''));
  return node;
}

export function input({
  id,
  value = '',
  type = 'text',
  placeholder = '',
  required = false,
  autocomplete = 'off',
  onInput = null,
  onKeydown = null,
  min = null,
  pattern = null,
}) {
  return localizeValidation(h('input', {
    id,
    class: 'input',
    type,
    value,
    placeholder,
    required,
    autocomplete,
    spellcheck: false,
    min,
    pattern,
    onInput,
    onKeydown,
  }), {
    pattern: 'Isian ini belum sesuai format yang diminta.',
  });
}

export function textarea({ id, value = '', placeholder = '', rows = null, required = false }) {
  return h('textarea', { id, class: 'textarea', value, placeholder, rows, required });
}

export function select({ id, value, options, onChange = null }) {
  const node = h(
    'select',
    { id, class: 'select', onChange },
    options.map((option) =>
      h('option', { value: option.value, selected: option.value === value }, option.label),
    ),
  );
  node.value = value ?? '';
  return node;
}

export function checkbox({ id, label, checked = false }) {
  return h(
    'label',
    { class: 'check' },
    h('input', { id, type: 'checkbox', checked }),
    h('span', { text: label }),
  );
}

export function searchInput({ placeholder, value = '', onInput }) {
  return h(
    'div',
    { class: 'search' },
    icon('search', 15),
    h('input', {
      class: 'input',
      type: 'search',
      placeholder,
      value,
      spellcheck: false,
      onInput,
    }),
  );
}

export function badge(label, variant = null, withDot = false) {
  return h(
    'span',
    { class: ['badge', variant && `badge--${variant}`] },
    withDot && h('i', { class: 'dot' }),
    h('span', { text: label }),
  );
}

export function card(...children) {
  return h('section', { class: 'card' }, children);
}

export function cardBody(...children) {
  return h('div', { class: 'card-body' }, children);
}

export function cardHead(title, ...trailing) {
  return h(
    'header',
    { class: 'card-head' },
    h('h2', { text: title }),
    trailing.length ? h('div', { class: 'row push' }, trailing) : null,
  );
}

export function notice(message, kind = 'info', iconName = null) {
  return h(
    'div',
    { class: ['notice', `notice--${kind}`] },
    icon(iconName ?? (kind === 'warn' || kind === 'danger' ? 'alert' : 'info')),
    h('div', {}, message),
  );
}

export function fieldError(message) {
  return h('span', { class: 'field-error', text: message, role: 'alert' });
}

/**
 * Sparkline over a small series. Drawn as an inline SVG so it inherits the
 * brand colour in both themes, and stroked with a dash offset the motion
 * layer animates to zero, which reads as the line being drawn.
 *
 * @param {number[]} series
 */
export function sparkline(series, { width = 160, height = 34 } = {}) {
  const points = series.map(Number).filter((value) => Number.isFinite(value));
  if (points.length < 2) return null;

  const max = Math.max(...points);
  const min = Math.min(...points);
  const span = max - min || 1;
  const step = width / (points.length - 1);
  const coords = points.map((value, index) => [
    index * step,
    // 2px of padding top and bottom keeps the stroke from clipping.
    height - 2 - ((value - min) / span) * (height - 4),
  ]);

  const line = coords.map(([x, y], index) => `${index ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  const area = `${line} L${width} ${height} L0 ${height} Z`;
  // Rough path length, only used to seed the dash animation.
  const length = Math.round(width * 1.4);

  const node = svg(
    `<path class="area" d="${area}"/><path class="line" d="${line}" style="--len:${length}"/>`,
    width,
    'spark',
  );
  node.setAttribute('viewBox', `0 0 ${width} ${height}`);
  node.setAttribute('height', String(height));
  node.setAttribute('preserveAspectRatio', 'none');
  return node;
}

/**
 * @param {{label: string, value: string, count?: number,
 *          format?: (n: number) => string, sub?: string|null,
 *          iconName?: string|null, trend?: {label: string, direction: string}|null,
 *          series?: number[]|null,
 *          meter?: {percent: number, state: string}|null}} options
 * Pass `count` to have the figure count up instead of appearing; the meter
 * always fills from zero, which is why its width is set on the next frame
 * rather than inline.
 */
export function statTile({
  label,
  value,
  count = null,
  format = null,
  sub = null,
  iconName = null,
  trend = null,
  series = null,
  meter = null,
}) {
  // A value that is a sentence rather than a figure gets a smaller size, so a
  // tile reading "Belum ada data" does not shout louder than a real number.
  const isFigure = count !== null || /^[\d.,%\sRp+-]+$/.test(String(value));
  const valueNode = h('div', { class: ['stat-value', !isFigure && 'is-text'], text: value });
  const meterFill = meter ? h('i') : null;

  const node = h(
    'div',
    { class: 'stat' },
    h(
      'div',
      { class: 'stat-top' },
      iconName && h('span', { class: 'stat-icon' }, icon(iconName, 15)),
      h('div', { class: 'stat-label', text: label }),
      trend &&
        h(
          'span',
          { class: ['stat-trend', trend.direction && `stat-trend--${trend.direction}`] },
          icon(trend.direction === 'down' ? 'trendDown' : 'trendUp', 12),
          h('span', { text: trend.label }),
        ),
    ),
    valueNode,
    meterFill && h('div', { class: 'meter', dataset: { state: meter.state } }, meterFill),
    sub && h('div', { class: 'stat-sub', text: sub }),
    series && sparkline(series),
  );

  if (count !== null) countUp(valueNode, count, format ?? ((n) => String(n)));
  if (meterFill) {
    nextFrame(() => {
      meterFill.style.width = `${Math.min(100, meter.percent)}%`;
    });
  }
  return node;
}

/**
 * Compact iconic link. Used where a page needs to point at the next action
 * without spending a whole card on it.
 */
export function quickAction({ href, label, sub = null, iconName = 'arrowRight' }) {
  return h(
    'a',
    { class: 'quick', href },
    h('span', { class: 'nav-chip' }, icon(iconName, 16)),
    h(
      'span',
      { class: 'col', style: { gap: '0', minWidth: '0' } },
      h('span', { class: 'truncate', text: label }),
      sub && h('span', { class: 't-xs faint truncate', text: sub }),
    ),
    icon('arrowRight', 15, 'arrow'),
  );
}

/**
 * One label/value pair. `value` may be a string or a node, so a row can carry
 * a badge as easily as text.
 *
 * @param {{mono?: boolean}} options
 */
export function kvRow(label, value, { mono = false } = {}) {
  return h(
    'div',
    { class: 'kv' },
    h('span', { class: 'k', text: label }),
    typeof value === 'string' || typeof value === 'number'
      ? h('span', { class: ['v', mono && 'mono'], text: String(value) })
      : h('span', { class: 'v' }, value),
  );
}

/** @param {Array<[string, any] | [string, any, {mono?: boolean}]>} entries */
export function kvList(entries) {
  return h(
    'div',
    { class: 'col', style: { gap: '0' } },
    entries.filter(Boolean).map(([label, value, options]) => kvRow(label, value, options)),
  );
}

/** Monospaced value with a copy button, used for freshly issued API keys. */
export function copyField(value) {
  const copyButton = button({
    iconName: 'copy',
    title: 'Salin',
    onClick: async () => {
      try {
        await navigator.clipboard.writeText(value);
        copyButton.replaceChildren(icon('check', 16));
        setTimeout(() => copyButton.replaceChildren(icon('copy', 16)), 1400);
      } catch {
        // Clipboard is blocked outside a secure context; selecting still works.
        const range = document.createRange();
        range.selectNodeContents(code);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      }
    },
  });
  const code = h('code', { text: value });
  return h('div', { class: 'copy-field' }, code, copyButton);
}
