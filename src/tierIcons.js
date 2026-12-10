// Tier badge icons: one hex-badge family that escalates from a bare outline (LTN) to a
// solid gold crown with sparks (Ultimate Chad). Static strings authored here — never user data.
import { tierFor } from './scoring.js';

const HEX = 'M16 2.5 27.7 9.25v13.5L16 29.5 4.3 22.75V9.25Z';
const CROWN = 'M9 21.5V12l4.1 3.6L16 9.5l2.9 6.1L23 12v9.5Z';

export const TIER_STYLE = {
  ltn: { color: '#8b8b94' },
  htn: { color: '#e6e6ea' },
  chadlite: { color: '#ffcf3a' },
  chad: { color: '#c8ff2e' },
  ultimate: { color: '#ffcf3a' },
};

const SVG = {
  ltn: `<path d="${HEX}" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
        <path d="M11.5 16h9" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>`,
  htn: `<path d="${HEX}" fill="currentColor" fill-opacity=".12" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
        <path d="m10.5 19 5.5-5.5 5.5 5.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  chadlite: `<path d="${HEX}" fill="currentColor" fill-opacity=".18" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
        <path d="m10.5 15.5 5.5-5.5 5.5 5.5M10.5 22l5.5-5.5 5.5 5.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  chad: `<path d="${HEX}" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
        <path d="${CROWN}" fill="#09090b" stroke="#09090b" stroke-width="1.2" stroke-linejoin="round"/>
        <path d="M9 24h14" stroke="#09090b" stroke-width="2" stroke-linecap="round"/>`,
  ultimate: `<path d="${HEX}" fill="currentColor" stroke="#c8ff2e" stroke-width="2.4" stroke-linejoin="round"/>
        <path d="${CROWN}" fill="#09090b" stroke="#09090b" stroke-width="1.2" stroke-linejoin="round"/>
        <path d="M9 24h14" stroke="#09090b" stroke-width="2" stroke-linecap="round"/>
        <circle cx="13.1" cy="18.2" r="1.1" fill="#c8ff2e"/><circle cx="16" cy="17" r="1.3" fill="#c8ff2e"/><circle cx="18.9" cy="18.2" r="1.1" fill="#c8ff2e"/>
        <path d="M28.5 2.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7ZM3.5 25l.55 1.4 1.4.55-1.4.55-.55 1.4-.55-1.4-1.4-.55 1.4-.55Z" fill="#c8ff2e"/>`,
};

/** <span class="tier-icon tier-KEY"><svg>…</svg></span> for a tier key. */
export function tierIcon(key, size = 22) {
  const span = document.createElement('span');
  span.className = `tier-icon tier-${key}`;
  span.style.color = TIER_STYLE[key].color;
  span.innerHTML = `<svg viewBox="0 0 32 32" width="${size}" height="${size}" aria-hidden="true">${SVG[key]}</svg>`;
  return span;
}

/** Inline badge: icon + tier name, for a composite score. */
export function tierBadge(composite, size = 20) {
  const t = tierFor(composite);
  const el = document.createElement('span');
  el.className = `tier-badge tier-${t.key}`;
  el.style.color = TIER_STYLE[t.key].color;
  el.append(tierIcon(t.key, size), document.createTextNode(t.name));
  return el;
}

/** Standalone SVG documents (used to export icon files). */
export const tierSvgFile = (key) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="64" height="64" style="color:${TIER_STYLE[key].color}">${SVG[key]}</svg>\n`;

/**
 * Score with its tier attached: [icon] 7.42 HTN — the number is tinted in the tier colour.
 * opts: size (icon px), digits (decimals), name (show tier name), prefix (text before the number).
 */
export function scoreWithTier(composite, { size = 22, digits = 2, name = true, prefix = '' } = {}) {
  const t = tierFor(composite);
  const el = document.createElement('span');
  el.className = `score-tier tier-${t.key}`;
  el.style.color = TIER_STYLE[t.key].color;
  const num = document.createElement('b');
  num.className = 'st-num';
  num.textContent = `${prefix}${Number.isFinite(composite) ? composite.toFixed(digits) : '–'}`;
  el.append(tierIcon(t.key, size), num);
  if (name) {
    const n = document.createElement('span');
    n.className = 'st-name';
    n.textContent = t.name;
    el.append(n);
  }
  return el;
}
