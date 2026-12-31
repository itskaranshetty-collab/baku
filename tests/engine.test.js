// Rules tests for js/engine.js. The expectations come from the rules brief, not from the
// implementation. Each test builds a small, explicit position with known cards.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISCONNECT_GRACE_MS, JOKER, LATE_MS, REVEAL_MS,
  applyAction, buildDeck, cardValue, createGame, normaliseConfig, setConnected, tick, viewFor,
} from '../js/engine.js';

const ENV = { now: 1000, rng: () => 0.5 };
let nextId = 100;
let nextHidden = 9001;

const card = (rank, id = nextId++) =>
  (rank === JOKER ? { id, rank: JOKER, suit: null } : { id, rank, suit: 'S' });
const cards = (...ranks) => ranks.map((rank) => card(rank));
// Hidden cards get ids from 9001 upwards so that a leak is easy to spot.
const hidden = (rank) => card(rank, nextHidden++);

const playerList = (n) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `P${i}` }));

// A game in the peek phase with explicit hands (4 entries each, null for an empty slot).
function fresh(hands, { deck = [], stack = [], config = {}, host = 0 } = {}) {
  const state = createGame({ players: playerList(hands.length), hostId: `p${host}`, config }, ENV);
  state.players.forEach((p, i) => { p.slots = [...hands[i]]; });
  state.deck = [...deck];
  state.stack = [...stack];
  return state;
}

const at = (now) => ({ now, rng: ENV.rng });

// Draws skip the gap between turns here, so that most tests can ignore the clock.
const act = (state, who, action, env = ENV) => {
  const from = action.type === 'draw' ? { ...state, drawAt: 0 } : state;
  const result = applyAction(from, who, action, env);
  assert.equal(result.error, null, `${who} ${action.type} should succeed: ${result.error}`);
  return result.state;
};

const refuse = (state, who, action, env = ENV) => {
  const result = applyAction(state, who, action, env);
  assert.notEqual(result.error, null, `${who} ${action.type} should be refused`);
  assert.deepEqual(result.state, state, 'a refused action must leave the state unchanged');
  return result.error;
};

function startTurns(state) {
  let s = state;
  for (const p of s.players) s = act(s, p.id, { type: 'peek' });
  for (const p of s.players) s = act(s, p.id, { type: 'ready' });
  assert.equal(s.phase, 'turn');
  return s;
}

const newGame = (hands, opts) => startTurns(fresh(hands, opts));
const table = () => [cards('9', '4', '6', '5'), cards('8', '3', '5', '6')];
const penalty = (s, who) => s.players.find((p) => p.id === who).penalty;
const totalOf = (s, who) => s.players.find((p) => p.id === who).total;
const rowOf = (s, who) => s.results.rows.find((r) => r.playerId === who);
const turnOf = (s) => s.players[s.turnIndex].id;
const visibleId = (view, pi, slot) => view.players[pi].slots[slot]?.card?.id ?? null;
const revOf = (s, viewer, pi, slot, now = ENV.now) => viewFor(s, viewer, now).players[pi].slots[slot].rev;
const cardCountOf = (s, who) => s.players.find((p) => p.id === who).slots.filter(Boolean).length;

const drawDiscard = (s, who, env = ENV) => act(act(s, who, { type: 'draw' }, env), who, { type: 'discard' }, env);
const drawKeep = (s, who, slot, env = ENV) => act(act(s, who, { type: 'draw' }, env), who, { type: 'keep', slot }, env);

// Throws. `revs` is optional; when given it must be one entry per slot.
const throwAction = (topId, slots, revs) => (revs ? { type: 'throw', topId, slots, revs } : { type: 'throw', topId, slots });
const throwAt = (s, who, topId, slots, { now = ENV.now, revs } = {}) => act(s, who, throwAction(topId, slots, revs), at(now));
const refuseThrow = (s, who, topId, slots, { now = ENV.now, revs } = {}) => refuse(s, who, throwAction(topId, slots, revs), at(now));

// p0 discards `rank` from the pile (it becomes the top). `hands` are the other players' hands.
function discardedTop(rank, ...hands) {
  const discarded = card(rank);
  const s = newGame([table()[0], ...hands], { deck: [card('2'), discarded] });
  return { state: drawDiscard(s, 'p0'), discarded };
}

// Three players. p0 discards a 9 (top A), then p1 discards a 3 at the same moment, so A is the
// previous top and only a late throw can still reach it. p2 holds a 9.
function twoTops() {
  const nine = card('9');
  const three = card('3');
  const p2 = [card('9'), card('4'), card('6'), card('5')];
  let s = newGame([cards('4', '5', '6', '8'), cards('2', '3', '5', '6'), p2], { deck: [three, nine] });
  s = drawDiscard(s, 'p0');
  const A = s.top;
  s = drawDiscard(s, 'p1');
  return { s, A, p2nine: p2[0] };
}

// Three players. p0 discards an Ace (top A), then p1 discards a 3. The Ace stays in the stack.
function aceThenThree(claimerHand) {
  const ace = card('A');
  const three = card('3');
  let s = newGame([table()[0], cards('2', '3', '5', '6'), claimerHand], { deck: [three, ace] });
  s = drawDiscard(s, 'p0');
  const A = s.top;
  s = drawDiscard(s, 'p1');
  return { s, A, ace };
}

// Ids of every numeric value in a JSON-like object, found by walking it recursively.
function numbersIn(value, out = new Set()) {
  if (typeof value === 'number') out.add(value);
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => numbersIn(v, out));
  return out;
}

// Checks that `viewer` sees no secret card (id >= 9000) except those listed in `visible`.
// Secret cards are the deck, the drawn card and every card in a hand.
function assertNoLeak(state, viewer, visible = [], now = ENV.now) {
  const view = viewFor(state, viewer, now);
  const seen = numbersIn(view);
  const secret = [
    ...state.deck,
    ...(state.drawn ? [state.drawn] : []),
    ...state.players.flatMap((p) => p.slots.filter(Boolean)),
  ].map((c) => c.id).filter((id) => id >= 9000 && !visible.includes(id));
  const leaked = secret.filter((id) => seen.has(id));
  assert.deepEqual(leaked, [], `${viewer} can see hidden card ids ${leaked}`);
}

// ------------------------------------------------------------------ setup and deal

describe('setup and deal', () => {
  test('refuses fewer than 2 or more than 6 players', () => {
    assert.throws(() => createGame({ players: playerList(1) }, ENV));
    assert.throws(() => createGame({ players: playerList(7) }, ENV));
  });

  test('accepts every player count from 2 to 6', () => {
    for (let n = 2; n <= 6; n++) {
      assert.equal(createGame({ players: playerList(n) }, ENV).players.length, n);
    }
  });

  test('deck is 52 cards plus 2 or 3 jokers, with unique ids', () => {
    for (const jokers of [2, 3]) {
      const deck = buildDeck(jokers);
      assert.equal(deck.length, 52 + jokers);
      assert.equal(deck.filter((c) => c.rank === JOKER).length, jokers);
      const standard = deck.filter((c) => c.rank !== JOKER);
      assert.equal(standard.length, 52);
      assert.equal(new Set(standard.map((c) => `${c.rank}${c.suit}`)).size, 52);
      assert.equal(new Set(deck.map((c) => c.id)).size, deck.length);
    }
  });

  test('card values: 2-10 face value, J 11, Q 12, K 13, Ace -1, Joker -2', () => {
    const value = (rank) => cardValue(card(rank));
    assert.equal(value('2'), 2);
    assert.equal(value('10'), 10);
    assert.equal(value('J'), 11);
    assert.equal(value('Q'), 12);
    assert.equal(value('K'), 13);
    assert.equal(value('A'), -1);
    assert.equal(value(JOKER), -2);
  });

  test('the jokers setting is clamped to 2 or 3', () => {
    assert.equal(normaliseConfig({ jokers: 1 }).jokers, 2);
    assert.equal(normaliseConfig({ jokers: 3 }).jokers, 3);
    assert.equal(normaliseConfig({ jokers: 9 }).jokers, 3);
  });

  test('deals four cards to each player and the rest to the draw pile', () => {
    const s = createGame({ players: playerList(6), config: { jokers: 3 } }, ENV);
    for (const p of s.players) {
      assert.equal(p.slots.length, 4);
      assert.ok(p.slots.every(Boolean), 'every dealt slot holds a card');
    }
    assert.equal(s.deck.length, 55 - 24);
    const ids = [...s.deck, ...s.players.flatMap((p) => p.slots)].map((c) => c.id);
    assert.equal(new Set(ids).size, 55);
  });

  test('a new round starts in the peek phase with nobody ready, and no top card', () => {
    const s = createGame({ players: playerList(3) }, ENV);
    assert.equal(s.phase, 'peek');
    assert.equal(s.top, null);
    for (const p of s.players) {
      assert.equal(p.ready, false);
      assert.equal(p.looks, 0);
    }
  });

  test('unknown actions and players who are not in the game are refused', () => {
    const s = fresh(table());
    assert.equal(refuse(s, 'p0', { type: 'bogus' }), 'Unknown action.');
    assert.equal(refuse(s, 'ghost', { type: 'peek' }), 'You are not in this game.');
  });

  test('retired window actions are refused as unknown', () => {
    const s = newGame(table(), { deck: [card('2')] });
    for (const type of ['match', 'claim', 'pass']) {
      assert.equal(refuse(s, 'p0', { type, windowId: 1, slot: 0 }), 'Unknown action.');
    }
  });
});

// ------------------------------------------------------------------ start of round peek

describe('start of round peek', () => {
  test('the first look is free and shows only your own bottom two cards', () => {
    const hands = table();
    let s = fresh(hands);
    s = act(s, 'p0', { type: 'peek' });
    assert.equal(penalty(s, 'p0'), 0);
    const view = viewFor(s, 'p0', ENV.now);
    assert.equal(visibleId(view, 0, 2), hands[0][2].id);
    assert.equal(visibleId(view, 0, 3), hands[0][3].id);
    assert.equal(visibleId(view, 0, 0), null, 'own top cards stay hidden');
    assert.equal(visibleId(view, 1, 2), null, "another player's bottom cards stay hidden");
  });

  test('a look has no time limit: bottom cards stay visible until ready or hide', () => {
    const hands = table();
    let s = act(fresh(hands), 'p0', { type: 'peek' });
    const muchLater = ENV.now + 10 * 60 * 1000;
    s = tick(s, { now: muchLater, rng: ENV.rng });
    assert.equal(visibleId(viewFor(s, 'p0', muchLater), 0, 2), hands[0][2].id);
    s = act(s, 'p0', { type: 'hide' }, at(muchLater));
    assert.equal(visibleId(viewFor(s, 'p0', muchLater), 0, 2), null);
  });

  test('ready ends the look', () => {
    let s = act(fresh(table()), 'p0', { type: 'peek' });
    s = act(s, 'p0', { type: 'ready' });
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 0, 2), null);
  });

  test('each further look costs 5', () => {
    let s = act(fresh(table()), 'p0', { type: 'peek' });
    s = act(s, 'p0', { type: 'hide' });
    s = act(s, 'p0', { type: 'peek' });
    assert.equal(penalty(s, 'p0'), 5);
    assert.equal(s.players[0].looks, 2);
    s = act(s, 'p0', { type: 'hide' });
    s = act(s, 'p0', { type: 'peek' });
    assert.equal(penalty(s, 'p0'), 10);
  });

  test('you cannot ready before you have looked', () => {
    const s = fresh(table());
    assert.equal(refuse(s, 'p0', { type: 'ready' }), 'Look at your bottom cards first.');
  });

  test('you cannot start a second look while one is open', () => {
    const s = act(fresh(table()), 'p0', { type: 'peek' });
    assert.equal(refuse(s, 'p0', { type: 'peek' }), 'You are already looking.');
  });

  test('turns begin only once every player has readied', () => {
    let s = fresh(table());
    s = act(s, 'p0', { type: 'peek' });
    s = act(s, 'p0', { type: 'ready' });
    assert.equal(s.phase, 'peek');
    s = act(s, 'p1', { type: 'peek' });
    s = act(s, 'p1', { type: 'ready' });
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p0');
  });

  test('a player who is away during the deal blocks ready only until the grace period ends', () => {
    let s = setConnected(fresh(table()), 'p1', false, ENV);
    s = act(s, 'p0', { type: 'peek' });
    s = act(s, 'p0', { type: 'ready' });
    assert.equal(s.phase, 'peek', 'p1 is still within the grace period');
    const early = tick(s, { now: ENV.now + DISCONNECT_GRACE_MS - 1, rng: ENV.rng });
    assert.equal(early.phase, 'peek');
    const late = tick(s, { now: ENV.now + DISCONNECT_GRACE_MS, rng: ENV.rng });
    assert.equal(late.phase, 'turn');
  });
});

// ------------------------------------------------------------------ turn: draw, keep or discard

describe('turn: draw, then keep or discard', () => {
  test('only the turn player may draw', () => {
    const s = newGame(table(), { deck: [card('2')] });
    assert.equal(refuse(s, 'p1', { type: 'draw' }), 'It is not your turn.');
  });

  test('draw takes the top of the pile and shows it to the drawer only', () => {
    const top = card('K');
    let s = newGame(table(), { deck: [card('2'), top] });
    s = act(s, 'p0', { type: 'draw' });
    assert.equal(s.phase, 'drawn');
    assert.equal(viewFor(s, 'p0', ENV.now).drawn.id, top.id);
    assert.equal(viewFor(s, 'p1', ENV.now).drawn, null);
  });

  test('keep puts the drawn card in the slot, the replaced card on the stack, and passes the turn at once', () => {
    const hands = table();
    const drawn = card('K');
    let s = newGame(hands, { deck: [card('2'), drawn] });
    s = drawKeep(s, 'p0', 1);
    assert.equal(s.players[0].slots[1].id, drawn.id);
    assert.equal(s.stack.at(-1).id, hands[0][1].id);
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
  });

  test('keep and discard each give the stack a new top id, and the top is the last card on the stack', () => {
    const hands = table();
    let s = newGame(hands, { deck: [card('2'), card('3')] });
    assert.equal(s.top, null);
    s = drawKeep(s, 'p0', 1);
    const first = s.top;
    assert.equal(first.rank, '4');
    assert.equal(first.cardId, hands[0][1].id);
    assert.equal(s.stack.at(-1).id, first.cardId);
    s = drawDiscard(s, 'p1');
    assert.notEqual(s.top.id, first.id);
    assert.equal(s.top.rank, '2');
    assert.equal(s.stack.at(-1).id, s.top.cardId);
  });

  test('discard sends the drawn card to the stack and leaves your hand alone, and the turn passes at once', () => {
    const hands = table();
    const drawn = card('K');
    let s = newGame(hands, { deck: [card('2'), drawn] });
    s = drawDiscard(s, 'p0');
    assert.equal(s.stack.at(-1).id, drawn.id);
    assert.deepEqual(s.players[0].slots.map((c) => c.id), hands[0].map((c) => c.id));
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
  });

  test('keep and discard are refused before drawing', () => {
    const s = newGame(table(), { deck: [card('2')] });
    assert.equal(refuse(s, 'p0', { type: 'keep', slot: 0 }), 'You cannot do that right now.');
    assert.equal(refuse(s, 'p0', { type: 'discard' }), 'You cannot do that right now.');
  });

  test('a second draw in the same turn is refused', () => {
    const s = act(newGame(table(), { deck: [card('2'), card('3')] }), 'p0', { type: 'draw' });
    assert.equal(refuse(s, 'p0', { type: 'draw' }), 'You cannot do that right now.');
  });

  test('keep needs a real card in a real slot', () => {
    const s = newGame([[null, card('4'), card('6'), card('5')], table()[1]], { deck: [card('2')] });
    const drawnState = act(s, 'p0', { type: 'draw' });
    refuse(drawnState, 'p0', { type: 'keep', slot: 0 });
    refuse(drawnState, 'p0', { type: 'keep', slot: 4 });
    refuse(drawnState, 'p0', { type: 'keep', slot: -1 });
    refuse(drawnState, 'p0', { type: 'keep', slot: 1.5 });
  });

  test('the turn wraps round the table', () => {
    let s = newGame(table(), { deck: [card('2'), card('2')] });
    s = drawKeep(s, 'p0', 1);
    assert.equal(turnOf(s), 'p1');
    s = drawDiscard(s, 'p1');
    assert.equal(turnOf(s), 'p0');
  });

  test('rev changes whenever the card in a slot changes, and empty slots show null', () => {
    const hands = [[null, card('4'), card('6'), card('5')], table()[1]];
    let s = newGame(hands, { deck: [card('2'), card('K')] });
    const before = revOf(s, 'p1', 0, 1);
    s = drawKeep(s, 'p0', 1);
    assert.notEqual(revOf(s, 'p1', 0, 1), before);
    assert.equal(viewFor(s, 'p1', ENV.now).players[0].slots[0], null);
  });
});

// ------------------------------------------------------------------ throw: matching the top card

describe('throw: matching the top card', () => {
  test('nothing can be thrown before the first card is on the stack', () => {
    const s = newGame(table(), { deck: [card('2')] });
    assert.equal(refuseThrow(s, 'p1', 1, [0]), 'There is nothing to match yet.');
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('a matching card leaves the hand and goes on the stack, and the top id stays the same', () => {
    const nine = card('9');
    const thrower = [nine, card('3'), card('5'), card('6')];
    let s = newGame([table()[0], thrower], { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    const top = s.top;
    s = throwAt(s, 'p1', top.id, [0]);
    assert.equal(s.players[1].slots[0], null);
    assert.equal(s.stack.at(-1).id, nine.id);
    assert.equal(s.top.id, top.id, 'others can still match the same top');
    assert.equal(s.top.cardId, nine.id);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('several players can match the same top id, and each one leaves their hand', () => {
    const n1 = card('9');
    const n2 = card('9');
    let s = newGame([table()[0], [n1, card('3'), card('5'), card('6')], [n2, card('2'), card('5'), card('6')]],
      { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    const top = s.top;
    s = throwAt(s, 'p1', top.id, [0]);
    s = throwAt(s, 'p2', top.id, [0]);
    assert.equal(s.players[1].slots[0], null);
    assert.equal(s.players[2].slots[0], null);
    assert.equal(s.stack.length, 3);
    assert.equal(s.top.id, top.id);
    assert.equal(s.top.cardId, n2.id, 'the last match is on top');
  });

  test('a throw can happen during someone else\'s drawn phase', () => {
    const n2 = card('9');
    let s = newGame([table()[0], table()[1], [n2, card('2'), card('5'), card('6')]],
      { deck: [card('3'), card('9')] });
    s = drawDiscard(s, 'p0');
    const top = s.top;
    s = act(s, 'p1', { type: 'draw' });
    assert.equal(s.phase, 'drawn');
    s = throwAt(s, 'p2', top.id, [0]);
    assert.equal(s.phase, 'drawn', 'p1 is still drawing');
    assert.ok(s.drawn, 'p1 still holds the drawn card');
    assert.equal(s.players[2].slots[0], null);
  });

  test('a wrong card costs 5, stays in the hand, and is shown to everyone until REVEAL_MS passes', () => {
    const wrong = card('7');
    let s = newGame([table()[0], [wrong, card('3'), card('5'), card('6')]], { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    const top = s.top;
    s = throwAt(s, 'p1', top.id, [0]);
    assert.equal(penalty(s, 'p1'), 5);
    assert.equal(s.players[1].slots[0].id, wrong.id);
    assert.deepEqual(s.top, top, 'a wrong card does not change the top');
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 1, 0), wrong.id);
    assert.equal(visibleId(viewFor(s, 'p1', ENV.now), 1, 0), wrong.id);
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now + REVEAL_MS - 1), 1, 0), wrong.id);
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now + REVEAL_MS + 1), 1, 0), null);
  });

  test('the log does not name a wrong card', () => {
    const wrong = card('7');
    let s = newGame([table()[0], [wrong, card('3'), card('5'), card('6')]], { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    s = throwAt(s, 'p1', s.top.id, [0]);
    const last = s.log.at(-1).text;
    assert.match(last, /wrong card/);
    assert.doesNotMatch(last, /\b7\b|Seven|a 7/);
  });
});

describe('throw: refusals cost nothing', () => {
  // p0 discards a 9; p1 holds a 9 in slot 0 and an empty slot 1.
  function nineOnTop(p1hand = [card('9'), card('3'), card('5'), card('6')]) {
    const s = newGame([table()[0], p1hand], { deck: [card('2'), card('9')] });
    return drawDiscard(s, 'p0');
  }

  test('an empty slot is refused with no penalty', () => {
    const s = nineOnTop([card('9'), null, card('5'), card('6')]);
    assert.equal(refuseThrow(s, 'p1', s.top.id, [1]), 'There is no card there.');
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('duplicate slots are refused with no penalty', () => {
    const s = nineOnTop();
    refuseThrow(s, 'p1', s.top.id, [0, 0]);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('an unknown topId is refused with no penalty', () => {
    const s = nineOnTop();
    refuseThrow(s, 'p1', 99999, [0]);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('a topId that is out of date (after LATE_MS) is refused with no penalty', () => {
    const { s, A } = twoTops();
    refuseThrow(s, 'p2', A.id, [0], { now: ENV.now + LATE_MS + 1 });
    assert.equal(penalty(s, 'p2'), 0);
  });

  test('a stale rev (the card was swapped meanwhile) is refused with no penalty', () => {
    const s = nineOnTop();
    const rev = revOf(s, 'p1', 1, 0);
    refuseThrow(s, 'p1', s.top.id, [0], { revs: [rev + 1] });
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('a current rev is accepted', () => {
    const s = nineOnTop();
    const rev = revOf(s, 'p1', 1, 0);
    const after = throwAt(s, 'p1', s.top.id, [0], { revs: [rev] });
    assert.equal(after.players[1].slots[0], null);
  });
});

// ------------------------------------------------------------------ throw at an Ace or Joker: claims

describe('throw: claims on an Ace or Joker', () => {
  test('two cards totalling 9 (a 10 and an Ace) claim the Ace and leave three cards', () => {
    const ten = card('10');
    const ownAce = card('A');
    const { state: w, discarded } = discardedTop('A', [ten, ownAce, card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0, 1]);
    assert.equal(s.players[1].slots[0].id, discarded.id);
    assert.equal(s.players[1].slots[1], null);
    assert.equal(cardCountOf(s, 'p1'), 3);
    assert.equal(s.stack.some((c) => c.id === discarded.id), false, 'the claimed card leaves the stack');
    assert.equal(s.stack.at(-2).id, ten.id, 'the given 10 is on the stack');
    assert.equal(s.stack.at(-1).id, ownAce.id, 'the last card given is on top');
    assert.equal(s.top.cardId, ownAce.id);
    assert.notEqual(s.top.id, w.top.id, 'the last card given gets a new top id');
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('J and Joker total 9 and make a valid claim for a Joker', () => {
    const { state: w, discarded } = discardedTop(JOKER, [card('J'), card(JOKER), card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0, 1]);
    assert.equal(s.players[1].slots[0].id, discarded.id);
    assert.equal(s.players[1].slots[1], null);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('with three cards a single 9 is enough', () => {
    const nine = card('9');
    const { state: w, discarded } = discardedTop('A', [nine, null, card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0]);
    assert.equal(s.players[1].slots[0].id, discarded.id);
    assert.equal(cardCountOf(s, 'p1'), 3);
    assert.equal(s.stack.at(-1).id, nine.id);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('with four cards a single 9 is only a wrong card', () => {
    const { state: w, discarded } = discardedTop('A', [card('9'), card('4'), card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0]);
    assert.equal(penalty(s, 'p1'), 5);
    assert.equal(s.stack.some((c) => c.id === discarded.id), true, 'the Ace stays where it is');
  });

  test('a wrong total of two cards costs 5, is shown to everyone, and nothing moves', () => {
    const ten = card('10');
    const two = card('2');
    const { state: w } = discardedTop('A', [ten, two, card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0, 1]);
    assert.equal(penalty(s, 'p1'), 5);
    assert.equal(s.players[1].slots[0].id, ten.id);
    assert.equal(s.players[1].slots[1].id, two.id);
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 1, 0), ten.id);
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 1, 1), two.id);
    assert.deepEqual(s.top, w.top, 'the Ace is still the top, so it is still claimable');
  });

  test('a single card that is not a 9 is a wrong card with three cards', () => {
    const { state: w } = discardedTop('A', [card('5'), null, card('2'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0]);
    assert.equal(penalty(s, 'p1'), 5);
    assert.equal(s.players[1].slots[0].id, w.players[1].slots[0].id);
  });

  test('two cards with a three-card hand are refused with no penalty', () => {
    const { state: w } = discardedTop('A', [card('10'), card('A'), null, card('6')]);
    refuseThrow(w, 'p1', w.top.id, [0, 1]);
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('two cards when the top is not an Ace or Joker are refused with no penalty', () => {
    const { state: w } = discardedTop('5', [card('10'), card('A'), card('5'), card('6')]);
    refuseThrow(w, 'p1', w.top.id, [0, 1]);
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('three or more cards are never a claim', () => {
    const { state: w } = discardedTop('A', [card('10'), card('A'), card('5'), card('6')]);
    refuseThrow(w, 'p1', w.top.id, [0, 1, 2]);
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('two cards that do not make 9 on an Ace are a wrong claim (+5), not a refusal', () => {
    const { state: w } = discardedTop('A', [card('10'), card('A'), card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [2, 3]);
    assert.equal(penalty(s, 'p1'), 5);
  });

  test('the same slot listed twice is refused with no penalty', () => {
    const { state: w } = discardedTop('A', [card('10'), card('A'), card('5'), card('6')]);
    refuseThrow(w, 'p1', w.top.id, [0, 0]);
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('an Ace matched by an Ace is a match, not a claim', () => {
    const ownAce = card('A');
    const { state: w, discarded } = discardedTop('A', [ownAce, card('3'), card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0]);
    assert.equal(s.players[1].slots[0], null);
    assert.equal(s.stack.at(-1).id, ownAce.id);
    assert.equal(s.stack.some((c) => c.id === discarded.id), true);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('an Ace given on a claim is itself open to a claim by someone else', () => {
    const ten = card('10');
    const ownAce = card('A');
    const { state: w } = discardedTop('A', [ten, ownAce, card('5'), card('6')], [card('J'), card(JOKER), card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0, 1]);
    const claimed = throwAt(s, 'p2', s.top.id, [0, 1]);
    assert.equal(claimed.players[2].slots[0].id, ownAce.id);
    assert.equal(penalty(claimed, 'p2'), 0);
  });
});

// ------------------------------------------------------------------ races

describe('races: the previous top card for LATE_MS', () => {
  test('a match at exactly LATE_MS still counts, and goes directly under the current top', () => {
    const { s: w, A, p2nine } = twoTops();
    const s = throwAt(w, 'p2', A.id, [0], { now: ENV.now + LATE_MS });
    assert.equal(s.players[2].slots[0], null);
    assert.equal(penalty(s, 'p2'), 0);
    assert.equal(s.stack.at(-2).id, p2nine.id, 'the late match sits under the current top');
    assert.equal(s.stack.at(-1).rank, '3');
    assert.deepEqual(s.top, w.top, 'the current top and its id do not change');
  });

  test('a match at LATE_MS + 1 is refused with no penalty', () => {
    const { s: w, A } = twoTops();
    refuseThrow(w, 'p2', A.id, [0], { now: ENV.now + LATE_MS + 1 });
    assert.equal(penalty(w, 'p2'), 0);
  });

  test('a late claim at exactly LATE_MS works when the Ace is still in the stack', () => {
    const ten = card('10');
    const pA = card('A');
    const { s: w, A, ace } = aceThenThree([ten, pA, card('5'), card('6')]);
    const s = throwAt(w, 'p2', A.id, [0, 1], { now: ENV.now + LATE_MS });
    assert.equal(s.players[2].slots[0].id, ace.id);
    assert.equal(s.players[2].slots[1], null);
    assert.equal(s.stack.some((c) => c.id === ace.id), false);
    assert.equal(s.stack.at(-3).id, ten.id);
    assert.equal(s.stack.at(-2).id, pA.id);
    assert.deepEqual(s.top, w.top, 'the current top does not change');
  });

  test('a late claim at LATE_MS + 1 is refused with no penalty', () => {
    const { s: w, A } = aceThenThree([card('10'), card('A'), card('5'), card('6')]);
    refuseThrow(w, 'p2', A.id, [0, 1], { now: ENV.now + LATE_MS + 1 });
    assert.equal(penalty(w, 'p2'), 0);
  });

  test('a second two-card claim on the same Ace is refused with no penalty', () => {
    const { state: w } = discardedTop('A',
      [card('10'), card('A'), card('5'), card('6')],
      [card('10'), card('A'), card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0, 1]);
    refuseThrow(s, 'p2', w.top.id, [0, 1]);
    assert.equal(penalty(s, 'p2'), 0);
  });

  test('a second single-9 claim on the same Ace is refused with no penalty', () => {
    const { state: w } = discardedTop('A',
      [card('10'), card('A'), card('5'), card('6')],
      [card('9'), null, card('5'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0, 1]);
    refuseThrow(s, 'p2', w.top.id, [0]);
    assert.equal(penalty(s, 'p2'), 0);
  });

  test('a second claim with one wrong card (three cards) after the Ace is taken is refused with no penalty', () => {
    const { state: w } = discardedTop('A',
      [card('10'), card('A'), card('5'), card('6')],
      [card('5'), null, card('2'), card('6')]);
    const s = throwAt(w, 'p1', w.top.id, [0, 1]);
    refuseThrow(s, 'p2', w.top.id, [0]);
    assert.equal(penalty(s, 'p2'), 0, 'the Ace is already claimed, so this is refused, not penalised');
  });

  test('a late last card gives Auto-Baku', () => {
    const nine = card('9');
    let s = newGame([[card('9'), card('2'), card('2'), card('2')], [nine, null, null, null]],
      { deck: [card('2'), card('K')] });
    s = drawKeep(s, 'p0', 0);
    const topA = s.top;
    assert.equal(topA.rank, '9');
    s = drawDiscard(s, 'p1', at(2000));
    assert.equal(s.top.rank, '2');
    s = throwAt(s, 'p1', topA.id, [0], { now: 2000 + LATE_MS });
    assert.equal(s.phase, 'roundEnd');
    assert.equal(s.results.auto, true);
    assert.equal(s.results.callerId, 'p1');
  });

  test('a late last card at LATE_MS + 1 is refused, so the player is not out', () => {
    const nine = card('9');
    let s = newGame([[card('9'), card('2'), card('2'), card('2')], [nine, null, null, null]],
      { deck: [card('2'), card('K')] });
    s = drawKeep(s, 'p0', 0);
    const topA = s.top;
    s = drawDiscard(s, 'p1', at(2000));
    refuseThrow(s, 'p1', topA.id, [0], { now: 2000 + LATE_MS + 1 });
  });
});

// ------------------------------------------------------------------ powers

describe('powers', () => {
  // p0 discards `rank` from the pile and the power starts at once.
  function afterPowerDiscard(rank, hands = table()) {
    return drawDiscard(newGame(hands, { deck: [card('2'), card(rank)] }), 'p0');
  }

  for (const rank of ['7', '8', 'J', 'Q']) {
    test(`discarding a ${rank} starts its power at once`, () => {
      const s = afterPowerDiscard(rank);
      assert.equal(s.phase, 'power');
      assert.equal(s.power.type, rank);
      assert.equal(s.power.playerId, 'p0');
      assert.equal(s.power.stage, 'choose');
    });

    test(`keeping a ${rank} gives no power, even though it reached the stack`, () => {
      let s = newGame([cards(rank, '4', '6', '5'), table()[1]], { deck: [card('2')] });
      s = drawKeep(s, 'p0', 0);
      assert.equal(s.phase, 'turn');
      assert.equal(turnOf(s), 'p1');
      assert.equal(s.power, null);
      assert.equal(s.top.rank, rank);
    });
  }

  test('a non-power discard gives no power', () => {
    let s = newGame(table(), { deck: [card('2')] });
    s = drawDiscard(s, 'p0');
    assert.equal(s.phase, 'turn');
    assert.equal(s.power, null);
  });

  test('powers only target top-row cards', () => {
    const s = afterPowerDiscard('7');
    refuse(s, 'p0', { type: 'power', slot: 2 });
    const eight = afterPowerDiscard('8');
    refuse(eight, 'p0', { type: 'power', slot: 2, targetId: 'p1' });
  });

  test('7 lets you look at your own top card, and only you see it', () => {
    let s = afterPowerDiscard('7');
    const own = s.players[0].slots[0];
    s = act(s, 'p0', { type: 'power', slot: 0 });
    assert.equal(s.power.stage, 'look');
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 0, 0), own.id);
    assert.equal(visibleId(viewFor(s, 'p1', ENV.now), 0, 0), null);
  });

  test('a 7 look lasts until powerDone, with no time limit', () => {
    const before = afterPowerDiscard('7');
    const own = before.players[0].slots[0];
    let s = act(before, 'p0', { type: 'power', slot: 0 });
    const muchLater = ENV.now + 10 * 60 * 1000;
    s = tick(s, { now: muchLater, rng: ENV.rng });
    assert.equal(s.phase, 'power');
    assert.equal(s.power.stage, 'look');
    assert.equal(visibleId(viewFor(s, 'p0', muchLater), 0, 0), own.id);
    s = act(s, 'p0', { type: 'powerDone', swap: false }, at(muchLater));
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
  });

  test('8 lets you look at another player\'s top card and not your own', () => {
    let s = act(afterPowerDiscard('8'), 'p0', { type: 'power', slot: 0, targetId: 'p1' });
    assert.equal(s.power.stage, 'look');
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 1, 0), s.players[1].slots[0].id);
    assert.equal(visibleId(viewFor(s, 'p1', ENV.now), 1, 0), null, 'the target does not see their own card');
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 0, 0), null);
  });

  test('8 cannot target yourself or a bottom card', () => {
    const s = afterPowerDiscard('8');
    assert.equal(refuse(s, 'p0', { type: 'power', slot: 0, targetId: 'p0' }), 'Choose another player.');
    refuse(s, 'p0', { type: 'power', slot: 2, targetId: 'p1' });
  });

  test('J swaps your top card with theirs and nobody sees the swap', () => {
    let s = afterPowerDiscard('J');
    const mine = s.players[0].slots[0];
    const theirs = s.players[1].slots[0];
    s = act(s, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
    assert.equal(s.players[0].slots[0].id, theirs.id);
    assert.equal(s.players[1].slots[0].id, mine.id);
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 0, 0), null);
    assert.equal(visibleId(viewFor(s, 'p1', ENV.now), 1, 0), null);
  });

  test('Q shows you both cards, and you can swap them', () => {
    let s = afterPowerDiscard('Q');
    const mine = s.players[0].slots[0];
    const theirs = s.players[1].slots[0];
    s = act(s, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    const view = viewFor(s, 'p0', ENV.now);
    assert.equal(visibleId(view, 0, 0), mine.id);
    assert.equal(visibleId(view, 1, 0), theirs.id);
    assert.equal(visibleId(viewFor(s, 'p1', ENV.now), 1, 0), null);
    s = act(s, 'p0', { type: 'powerDone', swap: true });
    assert.equal(s.players[0].slots[0].id, theirs.id);
    assert.equal(s.players[1].slots[0].id, mine.id);
    assert.equal(turnOf(s), 'p1');
  });

  test('Q can be declined, leaving both cards where they are', () => {
    let s = afterPowerDiscard('Q');
    const mine = s.players[0].slots[0];
    const theirs = s.players[1].slots[0];
    s = act(s, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    s = act(s, 'p0', { type: 'powerDone', swap: false });
    assert.equal(s.players[0].slots[0].id, mine.id);
    assert.equal(s.players[1].slots[0].id, theirs.id);
    assert.equal(turnOf(s), 'p1');
  });

  test('a power can be skipped', () => {
    let s = act(afterPowerDiscard('J'), 'p0', { type: 'powerSkip' });
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
  });

  test('only the player who discarded the power card may use it', () => {
    const s = afterPowerDiscard('7');
    assert.equal(refuse(s, 'p1', { type: 'power', slot: 0 }), 'It is not your turn.');
  });

  test('a power can only be used once', () => {
    const s = act(afterPowerDiscard('7'), 'p0', { type: 'power', slot: 0 });
    assert.equal(refuse(s, 'p0', { type: 'power', slot: 1 }), 'You have already chosen.');
  });

  test('a power with no usable target is skipped, so 7 needs a top card of yours', () => {
    const s = newGame([[null, null, card('6'), card('5')], table()[1]], { deck: [card('2'), card('7')] });
    const after = drawDiscard(s, 'p0');
    assert.equal(after.phase, 'turn');
    assert.equal(turnOf(after), 'p1');
  });

  test('8 is skipped when nobody else has a top card', () => {
    const s = newGame([cards('9', '4', '6', '5'), [null, null, card('5'), card('6')]],
      { deck: [card('2'), card('8')] });
    const after = drawDiscard(s, 'p0');
    assert.equal(after.phase, 'turn');
    assert.equal(after.power, null);
  });

  test('Baku is refused while a power card is being used', () => {
    const s = afterPowerDiscard('7');
    assert.equal(refuse(s, 'p0', { type: 'baku' }), 'Wait until the power card has been used.');
  });

  test('a throw during a pending power does not cancel the power', () => {
    const nine = card('7');
    let s = newGame([cards('9', '4', '6', '5'), [nine, card('3'), card('5'), card('6')]],
      { deck: [card('2'), card('7')] });
    s = drawDiscard(s, 'p0');
    s = throwAt(s, 'p1', s.top.id, [0]);
    assert.equal(s.phase, 'power');
    assert.equal(s.power.type, '7');
    assert.equal(s.power.stage, 'choose');
  });

  test('throwing the card a 7 is looking at ends the power, and the next turn starts', () => {
    // p0 holds a 7 in slot 0. p0 discards another 7 and looks at its own 7.
    let s = newGame([[card('7'), card('4'), card('6'), card('5')], table()[1]], { deck: [card('2'), card('7')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'power', slot: 0 });
    assert.equal(s.power.stage, 'look');
    s = throwAt(s, 'p0', s.top.id, [0]);
    assert.equal(s.power, null);
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
  });

  test('a Queen comparison ends when one of the compared cards is thrown, and the next turn starts', () => {
    const theirQ = card('Q');
    const s0 = afterPowerDiscard('Q', [cards('5', '4', '6', '8'), [theirQ, card('3'), card('5'), card('6')]]);
    let s = act(s0, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    assert.equal(s.power.stage, 'look');
    s = throwAt(s, 'p1', s.top.id, [0]);
    assert.equal(s.power, null);
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
    assert.notEqual(refuse(s, 'p0', { type: 'powerDone', swap: true }), null);
  });

  test('a throw that takes the last target of an 8 ends the power, and the next turn starts', () => {
    const s = afterPowerDiscard('8', [cards('9', '4', '6', '5'), [card('8'), null, card('5'), card('6')]]);
    const after = throwAt(s, 'p1', s.top.id, [0]);
    assert.equal(after.power, null);
    assert.equal(after.phase, 'turn');
    assert.equal(turnOf(after), 'p1');
  });

  test('a J swap leaves the swapped-out card with its old rev, and a throw with that rev is refused', () => {
    const s0 = afterPowerDiscard('J', [cards('5', '4', '6', '8'), [card('J'), card('3'), card('5'), card('6')]]);
    const oldRev = revOf(s0, 'p1', 1, 0);
    const s = act(s0, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    refuseThrow(s, 'p1', s.top.id, [0], { revs: [oldRev] });
    assert.equal(penalty(s, 'p1'), 0);
    // With the current rev the card now in slot 0 (a 5) is just a wrong card.
    const wrong = throwAt(s, 'p1', s.top.id, [0], { revs: [revOf(s, 'p1', 1, 0)] });
    assert.equal(penalty(wrong, 'p1'), 5);
  });
});

// ------------------------------------------------------------------ baku and scoring

describe('baku and scoring', () => {
  test('Baku cannot be called during the peek', () => {
    assert.equal(refuse(fresh(table()), 'p0', { type: 'baku' }), 'You cannot call Baku right now.');
  });

  test('the lowest caller scores only their card total', () => {
    const s = applyAction(newGame([cards('2', '3', '4', '5'), cards('6', '6', '6', '6')]), 'p0', { type: 'baku' }, ENV).state;
    assert.equal(rowOf(s, 'p0').points, 14);
    assert.equal(rowOf(s, 'p1').points, 24);
    assert.equal(rowOf(s, 'p0').bonus, 0);
    assert.equal(s.results.success, true);
    assert.equal(s.results.callerId, 'p0');
    assert.equal(s.results.auto, false);
  });

  test('a caller who is not the lowest gets +20', () => {
    const s = applyAction(newGame([cards('5', '5', '5', '5'), cards('2', '2', '2', '2')]), 'p0', { type: 'baku' }, ENV).state;
    assert.equal(rowOf(s, 'p0').points, 20 + 20);
    assert.equal(rowOf(s, 'p1').points, 8);
    assert.equal(s.results.success, false);
  });

  test('when the caller ties for lowest, each tied other player gets +10 and the caller gets nothing', () => {
    const s = applyAction(newGame([cards('3', '3', '3', '3'), cards('6', '2', '2', '2')]), 'p0', { type: 'baku' }, ENV).state;
    assert.equal(rowOf(s, 'p0').points, 12);
    assert.equal(rowOf(s, 'p0').bonus, 0);
    assert.equal(rowOf(s, 'p1').points, 12 + 10);
    assert.equal(s.results.success, true);
  });

  test('with three players tied at the lowest, every tied non-caller gets +10', () => {
    const s = applyAction(newGame([cards('2', '2', '2', '2'), cards('2', '2', '2', '2'), cards('2', '2', '2', '2')]),
      'p0', { type: 'baku' }, ENV).state;
    assert.equal(rowOf(s, 'p0').points, 8);
    assert.equal(rowOf(s, 'p1').points, 8 + 10);
    assert.equal(rowOf(s, 'p2').points, 8 + 10);
  });

  test('penalties count toward the round score when comparing', () => {
    const s0 = newGame([cards('2', '2', '2', '2'), cards('3', '3', '3', '3')]);
    s0.players[0].penalty = 5; // set up directly: p0 has already made a wrong throw
    const s = applyAction(s0, 'p0', { type: 'baku' }, ENV).state;
    assert.equal(rowOf(s, 'p0').points, 13 + 20, 'penalised 13 is not the lowest, so +20');
    assert.equal(rowOf(s, 'p1').points, 12);
  });

  test('a drawn card that was never played is not scored', () => {
    let s = newGame([cards('2', '2', '2', '2'), cards('5', '5', '5', '5')], { deck: [card('K')] });
    s = act(s, 'p0', { type: 'draw' });
    s = act(s, 'p0', { type: 'baku' });
    assert.equal(rowOf(s, 'p0').cardPoints, 8);
    assert.equal(rowOf(s, 'p0').points, 8);
  });

  test('anyone can call Baku on another player\'s turn', () => {
    let s = newGame([cards('9', '9', '9', '9'), cards('2', '2', '2', '2')]);
    assert.equal(turnOf(s), 'p0');
    s = act(s, 'p1', { type: 'baku' });
    assert.equal(s.results.callerId, 'p1');
    assert.equal(s.phase, 'roundEnd');
  });

  test('Baku can be called by the next player right after an ordinary discard', () => {
    let s = drawDiscard(newGame(table(), { deck: [card('2')] }), 'p0');
    assert.equal(s.phase, 'turn');
    s = act(s, 'p1', { type: 'baku' });
    assert.equal(s.phase, 'roundEnd');
  });

  test('Baku is refused during a J power, even by someone other than the power user', () => {
    const s = drawDiscard(newGame(table(), { deck: [card('2'), card('J')] }), 'p0');
    assert.equal(s.phase, 'power');
    assert.equal(refuse(s, 'p1', { type: 'baku' }), 'Wait until the power card has been used.');
  });
});

// ------------------------------------------------------------------ rounds and match

describe('rounds and the match', () => {
  test('totals accumulate, and only the host can start the next round', () => {
    let s = newGame([cards('2', '2', '2', '2'), cards('6', '6', '6', '6')], { config: { rounds: 2 } });
    s = act(s, 'p0', { type: 'baku' });
    assert.equal(totalOf(s, 'p0'), 8);
    assert.equal(totalOf(s, 'p1'), 24);
    assert.equal(refuse(s, 'p1', { type: 'nextRound' }), 'Only the host can do that.');
    s = act(s, 'p0', { type: 'nextRound' });
    assert.equal(s.round, 2);
    assert.equal(s.phase, 'peek');
    assert.equal(totalOf(s, 'p0'), 8, 'totals carry over');
    assert.equal(totalOf(s, 'p1'), 24);
    assert.equal(penalty(s, 'p0'), 0, 'penalties reset each round');
  });

  test('nextRound is refused while the round is still going', () => {
    const s = newGame(table());
    assert.equal(refuse(s, 'p0', { type: 'nextRound' }), 'The round is not over yet.');
  });

  test('when the last round ends the match ends, and only the host can start a new one', () => {
    let s = newGame([cards('2', '2', '2', '2'), cards('6', '6', '6', '6')], { config: { rounds: 1 } });
    s = act(s, 'p0', { type: 'baku' });
    assert.equal(s.phase, 'matchEnd');
    assert.equal(refuse(s, 'p1', { type: 'newMatch' }), 'Only the host can do that.');
    assert.equal(refuse(s, 'p0', { type: 'nextRound' }), 'The round is not over yet.');
    s = act(s, 'p0', { type: 'newMatch' });
    assert.equal(s.round, 1);
    assert.equal(s.phase, 'peek');
    assert.equal(totalOf(s, 'p0'), 0);
    assert.equal(totalOf(s, 'p1'), 0);
  });

  test('a new match is refused while the match is still going', () => {
    assert.equal(refuse(newGame(table()), 'p0', { type: 'newMatch' }), 'The match is not over yet.');
  });

  test('remove is host only, between rounds only, and cannot remove the host', () => {
    let s = newGame([cards('2', '2', '2', '2'), cards('6', '6', '6', '6'), cards('5', '5', '5', '5')]);
    assert.equal(refuse(s, 'p0', { type: 'remove', targetId: 'p1' }), 'Players can only be removed between rounds.');
    s = act(s, 'p0', { type: 'baku' });
    assert.equal(refuse(s, 'p1', { type: 'remove', targetId: 'p2' }), 'Only the host can do that.');
    assert.equal(refuse(s, 'p0', { type: 'remove', targetId: 'p0' }), 'That player cannot be removed.');
    s = act(s, 'p0', { type: 'remove', targetId: 'p2' });
    assert.equal(s.players.length, 2);
  });
});

// ------------------------------------------------------------------ disconnection

describe('disconnection', () => {
  test('a disconnected turn holder is skipped once the grace period has passed', () => {
    const s = setConnected(newGame(table()), 'p0', false, ENV);
    const early = tick(s, { now: ENV.now + DISCONNECT_GRACE_MS - 1, rng: ENV.rng });
    assert.equal(turnOf(early), 'p0');
    const late = tick(s, { now: ENV.now + DISCONNECT_GRACE_MS, rng: ENV.rng });
    assert.equal(late.phase, 'turn');
    assert.equal(turnOf(late), 'p1');
  });

  test('a disconnected player does not block a throw, and nobody present is ever timed out', () => {
    let s = setConnected(newGame([...table(), cards('2', '2', '2', '2')], { deck: [card('2')] }), 'p2', false, ENV);
    s = drawDiscard(s, 'p0');
    const thrown = throwAt(s, 'p1', s.top.id, [0], { now: ENV.now + 10 * DISCONNECT_GRACE_MS });
    assert.equal(thrown.phase, 'turn');
    assert.equal(tick(s, { now: ENV.now + DISCONNECT_GRACE_MS - 1 }), s, 'nothing changes before the grace period');
    const present = newGame(table(), { deck: [card('2')] });
    assert.equal(tick(present, { now: 10 ** 9 }), present, 'a present turn holder is never skipped');
  });
});

// ------------------------------------------------------------------ hidden information

describe('hidden information in viewFor', () => {
  const secretHands = () => [
    [hidden('9'), hidden('4'), hidden('6'), hidden('5')],
    [hidden('8'), hidden('3'), hidden('5'), hidden('6')],
  ];

  test('peek: a player sees only their own bottom cards after looking', () => {
    const h = secretHands();
    let s = fresh(h, { deck: [hidden('2'), hidden('K')] });
    assertNoLeak(s, 'p0', []);
    s = act(s, 'p0', { type: 'peek' });
    assertNoLeak(s, 'p0', [h[0][2].id, h[0][3].id]);
    assertNoLeak(s, 'p1', []);
  });

  test('drawn: only the drawer sees the drawn card', () => {
    const h = secretHands();
    const drawn = hidden('K');
    let s = newGame(h, { deck: [hidden('2'), drawn] });
    s = act(s, 'p0', { type: 'draw' });
    assertNoLeak(s, 'p0', [drawn.id]);
    assertNoLeak(s, 'p1', []);
  });

  test('after a discard: the discarded card is public and nothing else leaks', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('K')] });
    s = drawDiscard(s, 'p0');
    assertNoLeak(s, 'p0', []);
    assertNoLeak(s, 'p1', []);
  });

  test('a 7 look shows the user their own top card and no one else', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('7')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'power', slot: 0 });
    assertNoLeak(s, 'p0', [h[0][0].id]);
    assertNoLeak(s, 'p1', []);
  });

  test('an 8 look shows the user the target top card only', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('8')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'power', slot: 0, targetId: 'p1' });
    assertNoLeak(s, 'p0', [h[1][0].id]);
    assertNoLeak(s, 'p1', []);
  });

  test('a Q look shows both top cards to the user only, and nothing once it is declined', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('Q')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    assertNoLeak(s, 'p0', [h[0][0].id, h[1][0].id]);
    assertNoLeak(s, 'p1', []);
    s = act(s, 'p0', { type: 'powerDone', swap: false });
    assertNoLeak(s, 'p0', []);
  });

  test('after a J swap nobody can see either of the swapped cards', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('J')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    assertNoLeak(s, 'p0', []);
    assertNoLeak(s, 'p1', []);
  });

  test('a wrong claim of two hidden cards reveals them to everyone', () => {
    const h = [[hidden('10'), hidden('2'), hidden('5'), hidden('6')], [hidden('4'), hidden('3'), hidden('5'), hidden('6')]];
    const ace = card('A');
    let s = newGame(h, { deck: [hidden('2'), ace] });
    s = drawDiscard(s, 'p0');
    s = throwAt(s, 'p1', s.top.id, [0, 1]); // 4 + 3 is not 9
    assert.equal(penalty(s, 'p1'), 5);
    assertNoLeak(s, 'p0', [h[1][0].id, h[1][1].id]);
    assertNoLeak(s, 'p1', [h[1][0].id, h[1][1].id]);
  });
});

// ------------------------------------------------------------------ applyAction is pure

describe('applyAction purity', () => {
  test('applyAction never modifies the state it is given', () => {
    let s = newGame(table(), { deck: [card('2'), card('2'), card('9'), card('2')] });
    const topId = () => s.top?.id ?? 0;
    const steps = [
      () => ['p0', { type: 'draw' }],
      () => ['p0', { type: 'keep', slot: 1 }],
      () => ['p1', { type: 'throw', topId: topId(), slots: [9] }],
      () => ['p1', { type: 'throw', topId: topId(), slots: [0, 1], revs: [0, 0] }],
      () => ['p1', { type: 'draw' }],
      () => ['p1', { type: 'discard' }],
      () => ['p1', { type: 'throw', topId: topId(), slots: [0] }],
      () => ['p0', { type: 'baku' }],
      () => ['p0', { type: 'bogus' }],
    ];
    for (const makeStep of steps) {
      const [who, action] = makeStep();
      const before = structuredClone(s);
      const result = applyAction(s, who, action, ENV);
      assert.deepEqual(s, before, `${action.type} changed the input state`);
      s = result.state;
    }
    const before = structuredClone(s);
    tick(s, { now: 10 ** 9, rng: ENV.rng });
    setConnected(s, 'p0', false, ENV);
    assert.deepEqual(s, before);
  });
});

// ------------------------------------------------------------------ randomised simulation

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Every card currently in a pile, hand or the drawn slot, as a sorted list of ids.
function accountedIds(state) {
  const all = [
    ...state.deck,
    ...state.stack,
    ...state.players.flatMap((p) => p.slots.filter(Boolean)),
  ];
  if (state.drawn) all.push(state.drawn);
  return all.map((c) => c.id).sort((a, b) => a - b);
}

test('randomised games: no card is lost or duplicated, the top card is on the stack, and every game finishes', () => {
  let roundsEnded = 0;
  let throwsAccepted = 0;
  for (let g = 0; g < 300; g++) {
    const rng = mulberry32(g + 1);
    const int = (n) => Math.floor(rng() * n);
    const pick = (xs) => xs[int(xs.length)];
    const count = 2 + int(5);
    const jokers = 2 + int(2);
    const config = { jokers, rounds: 1 + int(2) };
    const ids = Array.from({ length: count }, (_, i) => `p${i}`);
    const everyCard = buildDeck(jokers).map((c) => c.id).sort((a, b) => a - b);
    const oldTops = []; // every top id seen so far, so that stale topIds can be thrown
    let now = 1000;
    let state = createGame({ players: playerList(count), hostId: 'p0', config }, { now, rng });

    const check = (label) => {
      assert.deepEqual(accountedIds(state), everyCard, `game ${g} after ${label}`);
      const live = state.phase !== 'roundEnd' && state.phase !== 'matchEnd';
      if (state.top && !oldTops.includes(state.top.id)) oldTops.push(state.top.id);
      if (live && state.top) {
        assert.equal(state.top.cardId, state.stack.at(-1)?.id,
          `game ${g} after ${label}: state.top is not the last card in the stack`);
      }
    };
    check('the deal');

    const apply = (who, action) => {
      const before = state.phase;
      const result = applyAction(state, who, action, { now, rng });
      if (result.error !== null) assert.deepEqual(result.state, state, 'refused actions change nothing');
      else if (action.type === 'throw') throwsAccepted++;
      state = result.state;
      if (before !== state.phase && (state.phase === 'roundEnd' || state.phase === 'matchEnd')) roundsEnded++;
      check(`${action.type} by ${who}`);
    };

    const slotList = () => Array.from({ length: pick([1, 2, 2, 2, 3]) }, () => int(5) - 1);
    const randomMove = () => {
      const who = rng() < 0.9 ? pick(ids) : 'stranger';
      const player = state.players.find((p) => p.id === who);
      switch (pick(['peek', 'hide', 'ready', 'draw', 'draw', 'keep', 'keep', 'discard', 'discard',
        'throw', 'throw', 'throw', 'throw', 'power', 'powerDone', 'powerSkip',
        'baku', 'nextRound', 'newMatch', 'bogus'])) {
        case 'keep': return [who, { type: 'keep', slot: int(6) - 1 }];
        case 'throw': {
          const slots = slotList();
          let topId;
          if (state.top && rng() < 0.6) topId = state.top.id;
          else if (oldTops.length && rng() < 0.7) topId = pick(oldTops); // stale
          else topId = int(60);
          // Revs: usually the current rev, sometimes stale, sometimes missing.
          const revs = rng() < 0.4 ? undefined : slots.map((slot) => (player && rng() < 0.7 ? player.revs[slot] : int(12)));
          return [who, { type: 'throw', topId, slots, revs }];
        }
        case 'power': return [who, { type: 'power', slot: int(5) - 1, mySlot: int(5) - 1, targetId: pick(ids) }];
        case 'powerDone': return [who, { type: 'powerDone', swap: rng() < 0.5 }];
        case 'nextRound': case 'newMatch': return ['p0', { type: pick(['nextRound', 'newMatch']) }];
        case 'bogus': return [who, { type: 'bogus' }];
        default:
          // Any of the remaining action types with no extra fields.
          return [who, { type: pick(['peek', 'hide', 'ready', 'draw', 'discard', 'powerSkip', 'baku']) }];
      }
    };

    for (let step = 0; step < 300; step++) {
      now += int(3000);
      const roll = rng();
      if (roll < 0.05) {
        state = tick(state, { now, rng });
        check('a tick');
      } else if (roll < 0.08) {
        state = setConnected(state, pick(ids), rng() < 0.5, { now });
        check('a connection change');
      } else {
        const [who, action] = randomMove();
        apply(who, action);
      }
    }

    // Drive the game to the end with legal moves, so that every game must finish.
    // Everyone is reconnected first: with every player away, the engine (correctly) waits.
    for (const id of ids) state = setConnected(state, id, true, { now });
    let guard = 0;
    while (state.phase !== 'matchEnd' && guard++ < 500) {
      switch (state.phase) {
        case 'peek': {
          // If everyone was already ready but away, the host's next tick starts the turns.
          const p = state.players.find((q) => !q.ready);
          if (p) apply(p.id, p.looks === 0 ? { type: 'peek' } : { type: 'ready' });
          else state = tick(state, { now, rng });
          break;
        }
        case 'turn':
        case 'drawn':
          apply(state.players[state.turnIndex].id, { type: 'baku' });
          break;
        case 'power': {
          const who = state.players[state.turnIndex].id;
          apply(who, state.power.stage === 'choose' ? { type: 'powerSkip' } : { type: 'powerDone', swap: false });
          break;
        }
        case 'roundEnd':
          apply('p0', { type: 'nextRound' });
          break;
        default:
          throw new Error(`game ${g} got stuck in phase ${state.phase}`);
      }
    }
    assert.equal(state.phase, 'matchEnd', `game ${g} did not finish`);
  }
  assert.ok(roundsEnded > 0, 'the simulation should complete rounds');
  assert.ok(throwsAccepted > 0, 'the simulation should accept some throws');
});
