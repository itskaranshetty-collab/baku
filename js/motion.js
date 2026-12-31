// Moving cards. Copies of the cards fly over the table while the real ones, which have
// already been updated, stay where they are and keep accepting taps.

import { cardFace } from './cards.js';

const FULL_FACE_WIDTH = 60; // narrower cards get the simple face, as they do on the table

export function createMotion(layer) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const hidden = new Map(); // node -> the time it should reappear

  // Sends a copy of a card from one place to another. card is null for a face-down card.
  // During the delay the copy waits at the start, so a card can be seen before it leaves.
  function fly(from, to, { card = null, duration = 550, delay = 0, bend = 0, tone = '' } = {}) {
    if (reduced.matches) return;
    const a = placeOf(from);
    const b = placeOf(to);
    if (!a.width || !b.width) return;
    const width = Math.max(a.width, b.width);
    const ghost = makeGhost(card, width, tone);
    const at = (x, y, w) => `translate(${x}px, ${y}px) scale(${w / width})`;
    // bend pushes the middle of the path sideways, so that two swapped cards pass each other.
    const [dx, dy] = [b.x - a.x, b.y - a.y];
    const length = Math.hypot(dx, dy) || 1;
    const middle = (a.width + b.width) / 2 * 1.15;
    const midX = (a.x + b.x) / 2 - (middle - (a.width + b.width) / 2) / 2 - (dy / length) * bend;
    const midY = (a.y + b.y) / 2 - (middle - (a.width + b.width) / 2) * 0.7 + (dx / length) * bend;
    ghost.animate([
      { transform: at(a.x, a.y, a.width), easing: 'ease-in' },
      { transform: at(midX, midY, middle), easing: 'ease-out' },
      { transform: at(b.x, b.y, b.width) },
    ], { duration, delay, fill: 'both' });
    setTimeout(() => ghost.remove(), duration + delay);
  }

  // Shows the card that used to be somewhere until the new one lands on it.
  function cover(node, card, ms) {
    if (reduced.matches || !card) return;
    const place = placeOf(node);
    const ghost = makeGhost(card, place.width);
    ghost.style.transform = `translate(${place.x}px, ${place.y}px)`;
    setTimeout(() => ghost.remove(), ms);
  }

  // Leaves a gap where a card is about to land. The spot can still be tapped.
  function hide(node, ms) {
    if (reduced.matches) return;
    const until = Math.max(hidden.get(node) ?? 0, performance.now() + ms);
    hidden.set(node, until);
    node.style.opacity = '0';
    setTimeout(() => {
      if (hidden.get(node) !== until) return;
      hidden.delete(node);
      node.style.opacity = '';
    }, until - performance.now());
  }

  // Two cards set off towards each other and go back: they could have been swapped but were not.
  function turnBack(first, second, ms) {
    if (reduced.matches) return;
    const [a, b] = [placeOf(first), placeOf(second)];
    const length = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const share = Math.min(0.32, 80 / length);
    for (const [node, from, to] of [[first, a, b], [second, b, a]]) {
      const ghost = makeGhost(null, from.width, 'stay');
      const start = `translate(${from.x}px, ${from.y}px)`;
      const away = `translate(${from.x + (to.x - from.x) * share}px, ${from.y + (to.y - from.y) * share + 12}px)`;
      ghost.animate([
        { transform: start, easing: 'ease-out' },
        { transform: away, offset: 0.35 },
        { transform: away, offset: 0.55, easing: 'ease-in-out' },
        { transform: start },
      ], { duration: ms, fill: 'both' });
      setTimeout(() => ghost.remove(), ms);
      hide(node, ms);
    }
  }

  function clear() {
    layer.replaceChildren();
    for (const node of hidden.keys()) node.style.opacity = '';
    hidden.clear();
  }

  function makeGhost(card, width, tone = '') {
    const ghost = document.createElement('div');
    const red = card && (card.suit === 'H' || card.suit === 'D');
    ghost.className = ['card', 'ghost', !card && 'card-back', red && 'is-red', tone && `ghost-${tone}`].filter(Boolean).join(' ');
    ghost.style.setProperty('--card-w', `${width}px`);
    if (card) ghost.append(cardFace(card, width < FULL_FACE_WIDTH));
    layer.append(ghost);
    return ghost;
  }

  return { fly, cover, hide, turnBack, clear };
}

// Measured from the top of the page, so that scrolling does not pull cards off course, and
// from the layout, because a card that is turning over looks as thin as its edge.
function placeOf(node) {
  let [x, y] = [0, 0];
  for (let part = node; part; part = part.offsetParent) {
    x += part.offsetLeft;
    y += part.offsetTop;
    if (part !== node) { x += part.clientLeft; y += part.clientTop; }
  }
  return { x, y, width: node.offsetWidth };
}
