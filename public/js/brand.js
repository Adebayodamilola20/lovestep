// The site's name, in one place: the wordmark below, every page and message read it from here.
// (Only public/index.html repeats it, for link previews.) Two hearts leaning into each other,
// "Sim" in the accent and "phen" in ink with a hand-drawn underline, read as one word.
export const BRAND = 'Simphen';
const [FIRST, SECOND] = ['Sim', 'phen'];

export const HEART = 'M16 28.5C6.4 21.6 2 15.9 2 10.6 2 6.9 4.9 4 8.6 4c3 0 5.4 1.7 7.4 4.4C18 5.7 20.4 4 23.4 4 27.1 4 30 6.9 30 10.6c0 5.3-4.4 11-14 17.9z';

export const LOGO = `<span class="ls-logo" aria-label="${BRAND}">
  <svg class="ls-icon" viewBox="0 0 32 32" aria-hidden="true">
    <g transform="translate(13 7) rotate(14 9 9) scale(0.6)"><path d="${HEART}" fill="oklch(68% 0.13 235)"/></g>
    <g transform="translate(1 5) rotate(-10 9 9) scale(0.66)">
      <path d="${HEART}" fill="var(--color-accent)" stroke="var(--color-paper)" stroke-width="2.4"/>
      <path d="M7 10c.5-2.4 2.4-3.8 4.6-3.6" fill="none" stroke="oklch(100% 0 0 / 0.6)" stroke-width="2.8" stroke-linecap="round"/>
    </g>
  </svg>
  <span class="ls-word" aria-hidden="true"><span class="ls-love ls-joined">${FIRST}</span><span class="ls-step">${SECOND}<svg viewBox="0 0 60 8" preserveAspectRatio="none"><path d="M2 5.5c6-4 10 2 16-1.5s10-3 16 0 10 2.5 14-.5 8-2 10 0"/></svg></span></span>
</span>`;

/**
 * Faded hearts drifting up behind every page: large soft copies of the two-heart mark, with a few
 * small pink and blue hearts among them. Decoration only: hidden from screen readers, never in the
 * way of a tap, and still for anyone who has asked their phone for less motion.
 */
export function mountHearts(root = document.body) {
  if (root.querySelector('.hearts')) return;
  // A fixed arrangement (not random per load), so the page looks the same each visit.
  let seed = 7;
  const rand = () => ((seed = (seed * 9301 + 49297) % 233280) / 233280);
  const pink = 'var(--color-accent)', blue = 'var(--color-them)';
  const one = (fill) => `<path d="${HEART}" fill="${fill}"/>`;
  const pair = `<g transform="translate(13 7) rotate(14 9 9) scale(0.6)">${one(blue)}</g><g transform="translate(1 5) rotate(-10 9 9) scale(0.66)">${one(pink)}</g>`;
  const items = [];
  for (let i = 0; i < 16; i++) {
    const big = i % 3 !== 2;
    const size = big ? 46 + rand() * 54 : 14 + rand() * 10;
    const style = [
      `left:${(rand() * 96).toFixed(1)}%`, `--y:${(rand() * 100).toFixed(1)}vh`,
      `width:${size.toFixed(0)}px`, `height:${size.toFixed(0)}px`,
      `--o:${big ? (0.07 + rand() * 0.07).toFixed(2) : (0.35 + rand() * 0.3).toFixed(2)}`,
      `--d:${(26 + rand() * 30).toFixed(0)}s`, `--delay:${(-rand() * 50).toFixed(0)}s`,
      `--r0:${(-20 + rand() * 40).toFixed(0)}deg`, `--r1:${(-30 + rand() * 60).toFixed(0)}deg`,
    ].join(';');
    items.push(`<svg viewBox="0 0 32 32" style="${style}">${big ? pair : one(i % 2 ? pink : blue)}</svg>`);
  }
  const layer = document.createElement('div');
  layer.className = 'hearts';
  layer.setAttribute('aria-hidden', 'true');
  layer.innerHTML = items.join('');
  root.prepend(layer);
}
