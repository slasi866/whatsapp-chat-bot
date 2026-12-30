import { h } from '../core/dom.js';

/**
 * Brand lockup.
 *
 * The mark is an SVG asset rather than inline markup so the browser caches it
 * once and the same file serves the favicon, the landing page, and the
 * console. Product naming lives here, so a rename is a change to one file.
 */

export const BRAND = {
  /** Wordmark shown everywhere the product names itself. */
  name: 'Pesat',
  /** Used where the product needs its full name, e.g. document titles. */
  full: 'Pesat AI',
  /** The console itself, which is a named surface of the product. */
  console: 'Pesat Dashboard',
  tagline: 'Platform AI Agent WhatsApp Pintar untuk Bisnis',
};

export function brandMark(large = false) {
  return h('img', {
    class: ['brand-mark', large && 'brand-mark--lg'],
    src: '/img/logo-mark.svg',
    alt: '',
    width: large ? 44 : 34,
    height: large ? 44 : 34,
    'aria-hidden': 'true',
  });
}

/**
 * @param {{href?: string|null, sub?: string|null, large?: boolean}} options
 */
export function brandLockup({ href = null, sub = BRAND.console.split(' ')[1], large = false } = {}) {
  const inner = [
    brandMark(large),
    h(
      'span',
      { class: 'brand-text' },
      h('span', { class: 'brand-name', text: BRAND.name }),
      sub && h('span', { class: 'brand-sub', text: sub }),
    ),
  ];
  return href
    ? h('a', { class: 'brand', href, 'aria-label': BRAND.console }, inner)
    : h('span', { class: 'brand' }, inner);
}
