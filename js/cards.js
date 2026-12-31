// Draws the front of a playing card as an SVG, on a grid 100 wide and 140 high.

import { JOKER } from './engine.js';

const SVG = 'http://www.w3.org/2000/svg';

// Suit shapes, centred on 0,0 and about 100 across. Drawn rather than typed, because
// some phones turn the suit characters into emoji.
const SUIT_PATHS = {
  H: 'M0 46C-10 26-48 6-48-20C-48-38-35-46-24-46C-12-46-4-39 0-28C4-39 12-46 24-46C35-46 48-38 48-20C48 6 10 26 0 46Z',
  D: 'M0-50C10-30 24-12 39 0C24 12 10 30 0 50C-10 30-24 12-39 0C-24-12-10-30 0-50Z',
  S: 'M0-48C10-28 46-8 46 16C46 31 35 38 24 38C15 38 7 33 4 25C5 36 9 44 16 48H-16C-9 44-5 36-4 25C-7 33-15 38-24 38C-35 38-46 31-46 16C-46-8-10-28 0-48Z',
  C: 'M-22-25A22 22 0 1 1 22-25A22 22 0 1 1-22-25ZM-48 11A22 22 0 1 1-4 11A22 22 0 1 1-48 11ZM4 11A22 22 0 1 1 48 11A22 22 0 1 1 4 11ZM-9-10H9C4 12 6 38 16 48H-16C-6 38-4 12-9-10Z',
};
const STAR_PATH = 'M0-50L12-16L48-15L19 6L29 40L0 20L-29 40L-19 6L-48-15L-12-16Z';

// Where the suit marks go on each number card. Marks below the middle are upside down.
const [LEFT, MID, RIGHT] = [32, 50, 68];
const pair = (y) => [[LEFT, y], [RIGHT, y]];
const PIPS = {
  2: [[MID, 27], [MID, 113]],
  3: [[MID, 27], [MID, 70], [MID, 113]],
  4: [...pair(27), ...pair(113)],
  5: [...pair(27), [MID, 70], ...pair(113)],
  6: [...pair(27), ...pair(70), ...pair(113)],
  7: [...pair(27), [MID, 48.5], ...pair(70), ...pair(113)],
  8: [...pair(27), [MID, 48.5], ...pair(70), [MID, 91.5], ...pair(113)],
  9: [...pair(27), ...pair(55.6), [MID, 70], ...pair(84.4), ...pair(113)],
  10: [...pair(27), [MID, 41.5], ...pair(55.6), ...pair(84.4), [MID, 98.5], ...pair(113)],
};

const COURT_NAMES = { J: 'jack', Q: 'queen', K: 'king' };
const SUIT_FILES = { S: 'spades', H: 'hearts', D: 'diamonds', C: 'clubs' };
const courtImage = (rank, suit) => `img/${COURT_NAMES[rank]}-${SUIT_FILES[suit]}.webp`;

// Loads the court pictures ahead of time, so that none appears blank when first turned over.
const loaded = [];
export function preloadCards() {
  if (loaded.length) return;
  for (const rank of Object.keys(COURT_NAMES)) {
    for (const suit of Object.keys(SUIT_FILES)) {
      const image = new Image();
      image.src = courtImage(rank, suit);
      loaded.push(image);
    }
  }
}

// small: just a large number and suit, for cards too small to show a full face.
export function cardFace(card, small = false) {
  const svg = node('svg', { viewBox: '0 0 100 140', class: 'face', 'aria-hidden': 'true' });
  svg.append(...(small ? smallFace(card) : fullFace(card)));
  return svg;
}

function smallFace({ rank, suit }) {
  if (rank === JOKER) {
    return [shape(STAR_PATH, 50, 52, 66), text('Joker', 50, 118, 33, { class: 'rank', textLength: 84 })];
  }
  return [
    text(rank, 50, 66, 70, { class: 'rank', ...(rank === '10' && { textLength: 78 }) }),
    shape(SUIT_PATHS[suit], 50, 103, 48),
  ];
}

function fullFace({ rank, suit }) {
  if (rank === JOKER) return jokerFace();
  const middle = PIPS[rank]
    ? PIPS[rank].map(([x, y]) => shape(SUIT_PATHS[suit], x, y, 23, y > 70))
    : rank === 'A'
      ? [shape(SUIT_PATHS[suit], 50, 70, 58)]
      : [node('image', { href: courtImage(rank, suit), x: 17.5, y: 18, width: 65, height: 104, preserveAspectRatio: 'none' })];
  return [
    ...middle,
    ...bothCorners(() => [
      text(rank, 10.5, 22, 24, { class: 'rank', ...(rank === '10' && { textLength: 18 }) }),
      shape(SUIT_PATHS[suit], 10.5, 34, 15),
    ]),
  ];
}

function jokerFace() {
  const suits = [['H', 38, 50, -18], ['S', 65, 54, 18], ['C', 36, 86, 18], ['D', 63, 90, -12]];
  return [
    ...suits.map(([suit, x, y, turn]) => {
      const mark = shape(SUIT_PATHS[suit], 0, 0, 27);
      mark.setAttribute('class', suit === 'H' || suit === 'D' ? 'red-mark' : 'black-mark');
      const group = node('g', { transform: `translate(${x} ${y}) rotate(${turn})` });
      group.append(mark);
      return group;
    }),
    ...bothCorners(() => [...'JOKER'].map((letter, i) => text(letter, 10, 19 + i * 14.5, 16, { class: 'rank' }))),
  ];
}

// The same marks in the top left and, upside down, in the bottom right.
function bothCorners(draw) {
  const turned = node('g', { transform: 'rotate(180 50 70)' });
  turned.append(...draw());
  return [...draw(), turned];
}

function shape(d, x, y, size, upsideDown = false) {
  const scale = size / 100;
  return node('path', { d, transform: `translate(${x} ${y}) scale(${scale} ${upsideDown ? -scale : scale})` });
}

function text(content, x, y, size, attributes = {}) {
  const out = node('text', { x, y, 'font-size': size, 'text-anchor': 'middle', ...attributes });
  if (attributes.textLength) out.setAttribute('lengthAdjust', 'spacingAndGlyphs');
  out.textContent = content;
  return out;
}

function node(tag, attributes) {
  const out = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) out.setAttribute(name, value);
  return out;
}
