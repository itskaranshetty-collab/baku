// Rules tests for js/engine.js. The expectations come from the rules brief, not from the
// implementation. Each test builds a small, explicit position with known cards.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISCONNECT_GRACE_MS, JOKER, POWER_LOOK_MS, REVEAL_MS, START_LOOK_MS,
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

const act = (state, who, action, env = ENV) => {
  const result = applyAction(state, who, action, env);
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

// Every connected player passes the open window, closing it.
function passAll(state) {
  const windowId = state.window.id;
  let s = state;
  for (const p of state.players) {
    if (s.phase === 'window' && p.connected) s = act(s, p.id, { type: 'pass', windowId });
  }
  return s;
}

const drawDiscard = (s, who) => act(act(s, who, { type: 'draw' }), who, { type: 'discard' });
const drawKeep = (s, who, slot) => act(act(s, who, { type: 'draw' }), who, { type: 'keep', slot });

// p0 discards `rank` (drawn from the pile) and the window closes with nothing pending.
function afterPowerDiscard(rank, hands = table()) {
  const s = newGame(hands, { deck: [card('2'), card(rank)] });
  return passAll(drawDiscard(s, 'p0'));
}

// Ids of every numeric value in a JSON-like object, found by walking it recursively.
function numbersIn(value, out = new Set()) {
  if (typeof value === 'number') out.add(value);
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => numbersIn(v, out));
  return out;
}

// Checks that `viewer` sees no secret card (id >= 9000) except those listed in `visible`.
// Secret cards are the deck, the drawn card and every card in a hand.
function assertNoLeak(state, viewer, visible = []) {
  const view = viewFor(state, viewer, ENV.now);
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

  test('a new round starts in the peek phase with nobody ready', () => {
    const s = createGame({ players: playerList(3) }, ENV);
    assert.equal(s.phase, 'peek');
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

  test('each further look costs 5', () => {
    let s = fresh(table());
    let now = ENV.now;
    s = act(s, 'p0', { type: 'peek' });
    now += START_LOOK_MS;
    s = tick(s, { now, rng: ENV.rng });
    s = act(s, 'p0', { type: 'peek' }, { now, rng: ENV.rng });
    assert.equal(penalty(s, 'p0'), 5);
    assert.equal(s.players[0].looks, 2);
    now += START_LOOK_MS;
    s = tick(s, { now, rng: ENV.rng });
    s = act(s, 'p0', { type: 'peek' }, { now, rng: ENV.rng });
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

  test('your bottom cards stop showing once the look time runs out', () => {
    let s = act(fresh(table()), 'p0', { type: 'peek' });
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now + START_LOOK_MS - 1), 0, 2) !== null, true);
    s = tick(s, { now: ENV.now + START_LOOK_MS, rng: ENV.rng });
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now + START_LOOK_MS), 0, 2), null);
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

  test('keep puts the drawn card in the slot and sends the replaced card to the stack', () => {
    const hands = table();
    const drawn = card('K');
    let s = newGame(hands, { deck: [card('2'), drawn] });
    s = drawKeep(s, 'p0', 1);
    assert.equal(s.players[0].slots[1].id, drawn.id);
    assert.equal(s.stack.at(-1).id, hands[0][1].id);
  });

  test('keep opens a match window for the replaced card rank', () => {
    let s = newGame(table(), { deck: [card('2')] });
    s = act(act(s, 'p0', { type: 'draw' }), 'p0', { type: 'keep', slot: 1 });
    assert.equal(s.phase, 'window');
    assert.equal(s.window.rank, '4');
  });

  test('discard sends the drawn card to the stack and leaves your hand alone', () => {
    const hands = table();
    const drawn = card('K');
    let s = newGame(hands, { deck: [card('2'), drawn] });
    s = drawDiscard(s, 'p0');
    assert.equal(s.stack.at(-1).id, drawn.id);
    assert.deepEqual(s.players[0].slots.map((c) => c.id), hands[0].map((c) => c.id));
    assert.equal(s.phase, 'window');
  });

  test('keep and discard are refused before drawing', () => {
    const s = newGame(table(), { deck: [card('2')] });
    assert.equal(refuse(s, 'p0', { type: 'keep', slot: 0 }), 'You cannot do that right now.');
    assert.equal(refuse(s, 'p0', { type: 'discard' }), 'You cannot do that right now.');
  });

  test('a second draw in the same turn is refused', () => {
    const s = act(newGame(table(), { deck: [card('2'), card('3')] }), 'p0', { type: 'draw' });
    refuse(s, 'p0', { type: 'draw' });
  });

  test('keep needs a real card in a real slot', () => {
    const s = newGame([[null, card('4'), card('6'), card('5')], table()[1]], { deck: [card('2')] });
    const drawnState = act(s, 'p0', { type: 'draw' });
    refuse(drawnState, 'p0', { type: 'keep', slot: 0 });
    refuse(drawnState, 'p0', { type: 'keep', slot: 4 });
    refuse(drawnState, 'p0', { type: 'keep', slot: -1 });
    refuse(drawnState, 'p0', { type: 'keep', slot: 1.5 });
  });

  test('the turn passes to the next player once the window closes, and wraps round', () => {
    let s = newGame(table(), { deck: [card('2'), card('2')] });
    s = passAll(drawKeep(s, 'p0', 1));
    assert.equal(s.phase, 'turn');
    assert.equal(turnOf(s), 'p1');
    s = passAll(drawDiscard(s, 'p1'));
    assert.equal(turnOf(s), 'p0');
  });
});

// ------------------------------------------------------------------ match window

describe('match window', () => {
  test('a correct match moves that card from the hand to the stack', () => {
    const nine = card('9');
    let s = newGame([cards('9', '4', '6', '5'), [nine, card('3'), card('5'), card('6')]],
      { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'match', windowId: s.window.id, slot: 0 });
    assert.equal(s.players[1].slots[0], null);
    assert.equal(s.stack.at(-1).id, nine.id);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('the turn player may match their own discard', () => {
    const mine = card('9');
    let s = newGame([[mine, card('4'), card('6'), card('5')], table()[1]],
      { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'match', windowId: s.window.id, slot: 0 });
    assert.equal(s.players[0].slots[0], null);
    assert.equal(penalty(s, 'p0'), 0);
  });

  test('several players can match the same window', () => {
    const nines = [card('9'), card('9')];
    let s = newGame([cards('9', '4', '6', '5'), [nines[0], card('3'), card('5'), card('6')],
      [nines[1], card('2'), card('5'), card('6')]], { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'match', windowId: s.window.id, slot: 0 });
    s = act(s, 'p2', { type: 'match', windowId: s.window.id, slot: 0 });
    assert.equal(s.players[1].slots[0], null);
    assert.equal(s.players[2].slots[0], null);
    assert.equal(s.stack.length, 3);
  });

  test('a wrong match costs 5 and the card stays in place', () => {
    const wrong = card('7');
    let s = newGame([cards('9', '4', '6', '5'), [wrong, card('3'), card('5'), card('6')]],
      { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'match', windowId: s.window.id, slot: 0 });
    assert.equal(penalty(s, 'p1'), 5);
    assert.equal(s.players[1].slots[0].id, wrong.id);
    assert.equal(s.phase, 'window');
  });

  test('a wrong match is shown to everyone straight away', () => {
    const wrong = card('7');
    let s = newGame([cards('9', '4', '6', '5'), [wrong, card('3'), card('5'), card('6')]],
      { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'match', windowId: s.window.id, slot: 0 });
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 1, 0), wrong.id);
    assert.equal(visibleId(viewFor(s, 'p1', ENV.now), 1, 0), wrong.id);
  });

  test('a wrong match stops being shown once the reveal time has passed', () => {
    const wrong = card('7');
    let s = newGame([cards('9', '4', '6', '5'), [wrong, card('3'), card('5'), card('6')]],
      { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'match', windowId: s.window.id, slot: 0 });
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now + REVEAL_MS + 1), 1, 0), null);
  });

  test('a match with an out-of-date windowId is refused with no penalty', () => {
    const nine = card('9');
    let s = newGame([cards('9', '4', '6', '5'), [card('9'), card('3'), card('5'), card('6')]],
      { deck: [card('3'), card('2'), nine] });
    s = drawDiscard(s, 'p0');
    const oldWindow = s.window.id;
    s = passAll(s);
    s = drawDiscard(s, 'p1');
    assert.notEqual(s.window.id, oldWindow);
    assert.equal(refuse(s, 'p0', { type: 'match', windowId: oldWindow, slot: 0 }), 'Too late, that chance has passed.');
    assert.equal(penalty(s, 'p0'), 0);
  });

  test('a match needs a card in that slot', () => {
    let s = newGame([cards('9', '4', '6', '5'), [card('9'), card('3'), card('5'), null]],
      { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    refuse(s, 'p1', { type: 'match', windowId: s.window.id, slot: 3 });
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('a match is refused once the window has closed', () => {
    let s = newGame(table(), { deck: [card('2'), card('9')] });
    s = drawDiscard(s, 'p0');
    const windowId = s.window.id;
    s = passAll(s);
    refuse(s, 'p0', { type: 'match', windowId, slot: 0 });
    refuse(s, 'p0', { type: 'pass', windowId });
  });

  test('the window closes when time runs out, not before', () => {
    let s = newGame(table(), { deck: [card('2'), card('2')] });
    s = drawKeep(s, 'p0', 1);
    const endsAt = s.window.endsAt;
    const early = tick(s, { now: endsAt - 1, rng: ENV.rng });
    assert.equal(early.phase, 'window', 'the window stays open before the deadline');
    assert.deepEqual(early.window, s.window);
    const closed = tick(s, { now: endsAt, rng: ENV.rng });
    assert.equal(closed.phase, 'turn');
    assert.equal(turnOf(closed), 'p1');
  });

  test('the window closes only when every connected player has passed', () => {
    let s = newGame([...table(), cards('2', '2', '2', '2')], { deck: [card('2'), card('2')] });
    s = drawKeep(s, 'p0', 1);
    const windowId = s.window.id;
    s = act(s, 'p0', { type: 'pass', windowId });
    s = act(s, 'p1', { type: 'pass', windowId });
    assert.equal(s.phase, 'window');
    s = act(s, 'p2', { type: 'pass', windowId });
    assert.equal(s.phase, 'turn');
  });

  test('losing your last card ends the round at once as an Auto-Baku', () => {
    // p1 holds a Joker and an Ace (-3 in total), so p0 (who ends on 0) is not the lowest.
    let s = newGame([[null, null, null, card('3')], [card(JOKER), card('A'), null, null]],
      { deck: [card('K'), card('3')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'match', windowId: s.window.id, slot: 3 });
    assert.equal(s.phase, 'roundEnd');
    assert.equal(s.results.auto, true);
    assert.equal(s.results.callerId, 'p0');
    assert.equal(rowOf(s, 'p0').bonus, 20, 'someone else is lower, so +20 applies');
    assert.equal(s.results.success, false);
  });
});

// ------------------------------------------------------------------ claims

describe('claim', () => {
  // p0 discards `rank` from the pile. The window is left open for p1 to claim.
  function discardedWindow(rank, hands) {
    const discarded = card(rank);
    const s = newGame(hands, { deck: [card('2'), discarded] });
    return { state: drawDiscard(s, 'p0'), discarded };
  }

  test('two cards totalling 9 (a 10 and an Ace) claim the Ace and leave three cards', () => {
    const ten = card('10');
    const { state: w, discarded } = discardedWindow('A', [table()[0], [ten, card('A'), card('5'), card('6')]]);
    const s = act(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    assert.equal(s.players[1].slots[0].id, discarded.id);
    assert.equal(s.players[1].slots[1], null);
    assert.equal(s.players[1].slots.filter(Boolean).length, 3);
    assert.ok(s.stack.some((c) => c.id === ten.id), 'the given 10 goes to the stack');
    assert.equal(s.stack.some((c) => c.id === discarded.id), false, 'the claimed card leaves the stack');
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('J and Joker total 9 and make a valid claim for a Joker', () => {
    const { state: w, discarded } = discardedWindow(JOKER, [table()[0], [card('J'), card(JOKER), card('5'), card('6')]]);
    const s = act(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 1 });
    assert.equal(s.players[1].slots[1].id, discarded.id);
    assert.equal(s.players[1].slots[0], null);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('with three cards a single 9 is enough', () => {
    const nine = card('9');
    const { state: w, discarded } = discardedWindow('A', [table()[0], [nine, null, card('5'), card('6')]]);
    const s = act(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0], placeSlot: 0 });
    assert.equal(s.players[1].slots[0].id, discarded.id);
    assert.equal(s.players[1].slots.filter(Boolean).length, 3);
    assert.equal(s.stack.at(-1).id, nine.id);
    assert.equal(penalty(s, 'p1'), 0);
  });

  test('a wrong total costs 5, is shown to everyone, and nothing moves', () => {
    const ten = card('10');
    const two = card('2');
    const { state: w, discarded } = discardedWindow('A', [table()[0], [ten, two, card('5'), card('6')]]);
    const s = act(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    assert.equal(penalty(s, 'p1'), 5);
    assert.equal(s.players[1].slots[0].id, ten.id);
    assert.equal(s.players[1].slots[1].id, two.id);
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 1, 0), ten.id);
    assert.equal(visibleId(viewFor(s, 'p0', ENV.now), 1, 1), two.id);
    assert.ok(s.window.claimable.includes(discarded.id), 'the card is still claimable');
  });

  test('a single card that is not a 9 is a wrong claim with three cards', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('5'), null, card('2'), card('6')]]);
    const s = act(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0], placeSlot: 0 });
    assert.equal(penalty(s, 'p1'), 5);
  });

  test('claiming with two cards is refused with no penalty', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), null, null]]);
    refuse(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('with four cards you give exactly two, and with three exactly one', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    const id = w.window.id;
    refuse(w, 'p1', { type: 'claim', windowId: id, cardId: discarded.id, slots: [0], placeSlot: 0 });
    refuse(w, 'p1', { type: 'claim', windowId: id, cardId: discarded.id, slots: [0, 1, 2], placeSlot: 0 });
    assert.equal(penalty(w, 'p1'), 0);
    const three = discardedWindow('A', [table()[0], [card('9'), null, card('5'), card('6')]]);
    refuse(three.state, 'p1', { type: 'claim', windowId: three.state.window.id, cardId: three.discarded.id, slots: [0, 2], placeSlot: 0 });
    assert.equal(penalty(three.state, 'p1'), 0);
  });

  test('the same slot listed twice is refused with no penalty', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    refuse(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 0], placeSlot: 0 });
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('the claimed card must go to one of the places given up', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    refuse(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 2 });
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('only the first valid claim wins; a second claim is refused with no penalty', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    let s = act(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    refuse(s, 'p0', { type: 'claim', windowId: s.window.id, cardId: discarded.id, slots: [1, 3], placeSlot: 1 });
    assert.equal(penalty(s, 'p0'), 0);
  });

  test('a claim with a stale windowId is refused with no penalty', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    refuse(w, 'p1', { type: 'claim', windowId: w.window.id + 1, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('given cards go to the stack without opening another claim or match window', () => {
    const ten = card('10');
    const aceOwn = card('A');
    const { state: w, discarded } = discardedWindow('A', [table()[0], [ten, aceOwn, card('5'), card('6')]]);
    const windowId = w.window.id;
    let s = act(w, 'p1', { type: 'claim', windowId, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    assert.equal(s.window.id, windowId, 'no new window');
    const claimable = viewFor(s, 'p0', ENV.now).window.claimable.map((c) => c.id);
    assert.equal(claimable.includes(ten.id), false);
    assert.equal(claimable.includes(aceOwn.id), false, 'a given Ace is not claimable again');
    refuse(s, 'p0', { type: 'claim', windowId, cardId: aceOwn.id, slots: [1, 3], placeSlot: 1 });
  });

  test('anyone may claim, not only the turn player', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    assert.equal(turnOf(w), 'p0');
    const s = act(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    assert.equal(s.players[1].slots[0].id, discarded.id);
  });

  test('a card that is not an Ace or Joker cannot be claimed', () => {
    const { state: w, discarded } = discardedWindow('5', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    refuse(w, 'p1', { type: 'claim', windowId: w.window.id, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
    assert.equal(penalty(w, 'p1'), 0);
  });

  test('claims are not possible once the window has closed', () => {
    const { state: w, discarded } = discardedWindow('A', [table()[0], [card('10'), card('A'), card('5'), card('6')]]);
    const windowId = w.window.id;
    const closed = passAll(w);
    assert.equal(closed.phase, 'turn');
    refuse(closed, 'p1', { type: 'claim', windowId, cardId: discarded.id, slots: [0, 1], placeSlot: 0 });
  });

  test('an Ace matched onto the stack can itself be claimed', () => {
    const ace1 = card('A');
    const ace2 = card('A');
    let s = newGame([cards('9', '4', '6', '5'), [ace2, card('3'), card('5'), card('6')]],
      { deck: [card('2'), ace1] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'match', windowId: s.window.id, slot: 0 });
    s = act(s, 'p0', { type: 'claim', windowId: s.window.id, cardId: ace2.id, slots: [1, 3], placeSlot: 1 });
    assert.equal(s.players[0].slots[1].id, ace2.id);
  });
});

// ------------------------------------------------------------------ powers

describe('powers', () => {
  for (const rank of ['7', '8', 'J', 'Q']) {
    test(`discarding a ${rank} starts its power once the window closes`, () => {
      const s = afterPowerDiscard(rank);
      assert.equal(s.phase, 'power');
      assert.equal(s.power.type, rank);
      assert.equal(s.power.playerId, 'p0');
      assert.equal(s.power.stage, 'choose');
    });

    test(`keeping a ${rank} gives no power, even though it reached the stack`, () => {
      let s = newGame([cards(rank, '4', '6', '5'), table()[1]], { deck: [card('2')] });
      s = passAll(drawKeep(s, 'p0', 0));
      assert.equal(s.phase, 'turn');
      assert.equal(turnOf(s), 'p1');
      assert.equal(s.power, null);
    });
  }

  test('a non-power discard gives no power', () => {
    let s = newGame(table(), { deck: [card('2')] });
    s = passAll(drawDiscard(s, 'p0'));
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

  test('a 7 look ends by itself after its time limit', () => {
    const s = act(afterPowerDiscard('7'), 'p0', { type: 'power', slot: 0 });
    const later = tick(s, { now: ENV.now + POWER_LOOK_MS, rng: ENV.rng });
    assert.equal(later.phase, 'turn');
    assert.equal(turnOf(later), 'p1');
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
    const after = passAll(drawDiscard(s, 'p0'));
    assert.equal(after.phase, 'turn');
    assert.equal(turnOf(after), 'p1');
  });

  test('8 is skipped when nobody else has a top card', () => {
    const s = newGame([cards('9', '4', '6', '5'), [null, null, card('5'), card('6')]],
      { deck: [card('2'), card('8')] });
    const after = passAll(drawDiscard(s, 'p0'));
    assert.equal(after.phase, 'turn');
    assert.equal(after.power, null);
  });

  test('Baku is refused while a power card is pending in the window', () => {
    let s = newGame(table(), { deck: [card('2'), card('7')] });
    s = drawDiscard(s, 'p0');
    assert.equal(refuse(s, 'p1', { type: 'baku' }), 'Wait until the power card has been resolved.');
  });

  test('Baku is refused while a power is being resolved', () => {
    const s = afterPowerDiscard('7');
    assert.equal(refuse(s, 'p0', { type: 'baku' }), 'Wait until the power card has been resolved.');
  });

  test('a match during a pending power does not cancel the power', () => {
    const nine = card('9');
    let s = newGame([cards('9', '4', '6', '5'), [nine, card('3'), card('5'), card('6')]],
      { deck: [card('2'), card('7')] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'match', windowId: s.window.id, slot: 0 });
    s = passAll(s);
    assert.equal(s.phase, 'power');
    assert.equal(s.power.type, '7');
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
    s0.players[0].penalty = 5; // set up directly: p0 has already made a wrong match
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

  test('Baku can be called in the window after an ordinary discard', () => {
    let s = drawDiscard(newGame(table(), { deck: [card('2')] }), 'p0');
    assert.equal(s.phase, 'window');
    s = act(s, 'p1', { type: 'baku' });
    assert.equal(s.phase, 'roundEnd');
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

  test('a disconnected player does not block the window from closing', () => {
    let s = setConnected(newGame([...table(), cards('2', '2', '2', '2')], { deck: [card('2')] }), 'p2', false, ENV);
    s = drawDiscard(s, 'p0');
    s = act(s, 'p0', { type: 'pass', windowId: s.window.id });
    s = act(s, 'p1', { type: 'pass', windowId: s.window.id });
    assert.equal(s.phase, 'turn');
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

  test('window after a discard: the discarded card is public and nothing else leaks', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('K')] });
    s = drawDiscard(s, 'p0');
    assertNoLeak(s, 'p0', []);
    assertNoLeak(s, 'p1', []);
  });

  test('a 7 look shows the user their own top card and no one else', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('7')] });
    s = passAll(drawDiscard(s, 'p0'));
    s = act(s, 'p0', { type: 'power', slot: 0 });
    assertNoLeak(s, 'p0', [h[0][0].id]);
    assertNoLeak(s, 'p1', []);
  });

  test('an 8 look shows the user the target top card only', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('8')] });
    s = passAll(drawDiscard(s, 'p0'));
    s = act(s, 'p0', { type: 'power', slot: 0, targetId: 'p1' });
    assertNoLeak(s, 'p0', [h[1][0].id]);
    assertNoLeak(s, 'p1', []);
  });

  test('a Q look shows both top cards to the user only, and nothing once it is declined', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('Q')] });
    s = passAll(drawDiscard(s, 'p0'));
    s = act(s, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    assertNoLeak(s, 'p0', [h[0][0].id, h[1][0].id]);
    assertNoLeak(s, 'p1', []);
    s = act(s, 'p0', { type: 'powerDone', swap: false });
    assertNoLeak(s, 'p0', []);
  });

  test('after a J swap nobody can see either of the swapped cards', () => {
    const h = secretHands();
    let s = newGame(h, { deck: [hidden('2'), hidden('J')] });
    s = passAll(drawDiscard(s, 'p0'));
    s = act(s, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 0 });
    assertNoLeak(s, 'p0', []);
    assertNoLeak(s, 'p1', []);
  });

  test('a wrong claim reveals only the cards that were claimed with, to everyone', () => {
    const h = [[hidden('10'), hidden('2'), hidden('5'), hidden('6')], [hidden('4'), hidden('3'), hidden('5'), hidden('6')]];
    const ace = card('A');
    let s = newGame(h, { deck: [hidden('2'), ace] });
    s = drawDiscard(s, 'p0');
    s = act(s, 'p1', { type: 'claim', windowId: s.window.id, cardId: ace.id, slots: [0, 1], placeSlot: 0 });
    assertNoLeak(s, 'p0', [h[1][0].id, h[1][1].id]);
    assertNoLeak(s, 'p1', [h[1][0].id, h[1][1].id]);
  });
});

// ------------------------------------------------------------------ applyAction is pure

describe('applyAction purity', () => {
  test('applyAction never modifies the state it is given', () => {
    let s = newGame(table(), { deck: [card('2'), card('2'), card('9'), card('2')] });
    const windowId = () => s.window?.id ?? 0;
    const steps = [
      () => ['p0', { type: 'draw' }],
      () => ['p0', { type: 'keep', slot: 1 }],
      () => ['p1', { type: 'match', windowId: windowId(), slot: 9 }],
      () => ['p0', { type: 'pass', windowId: windowId() }],
      () => ['p1', { type: 'pass', windowId: windowId() }],
      () => ['p1', { type: 'draw' }],
      () => ['p1', { type: 'discard' }],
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

test('randomised games: no card is lost or duplicated, and every game finishes', () => {
  let roundsEnded = 0;
  for (let g = 0; g < 300; g++) {
    const rng = mulberry32(g + 1);
    const int = (n) => Math.floor(rng() * n);
    const pick = (xs) => xs[int(xs.length)];
    const count = 2 + int(5);
    const jokers = 2 + int(2);
    const config = { jokers, rounds: 1 + int(2), windowMs: 2000 };
    const ids = Array.from({ length: count }, (_, i) => `p${i}`);
    const everyCard = buildDeck(jokers).map((c) => c.id).sort((a, b) => a - b);
    let now = 1000;
    let state = createGame({ players: playerList(count), hostId: 'p0', config }, { now, rng });

    const check = (label) =>
      assert.deepEqual(accountedIds(state), everyCard, `game ${g} after ${label}`);
    check('the deal');

    const apply = (who, action) => {
      const before = state.phase;
      const result = applyAction(state, who, action, { now, rng });
      if (result.error !== null) assert.deepEqual(result.state, state, 'refused actions change nothing');
      state = result.state;
      if (before !== state.phase && (state.phase === 'roundEnd' || state.phase === 'matchEnd')) roundsEnded++;
      check(`${action.type} by ${who}`);
    };

    const slotList = () => Array.from({ length: pick([1, 2, 2, 2, 3]) }, () => int(5) - 1);
    const randomMove = () => {
      const who = rng() < 0.9 ? pick(ids) : 'stranger';
      const windowId = state.window && rng() < 0.9 ? state.window.id : int(6);
      const claimable = state.window?.claimable ?? [];
      switch (pick(['peek', 'hide', 'ready', 'draw', 'draw', 'keep', 'keep', 'discard', 'discard',
        'match', 'match', 'claim', 'claim', 'pass', 'pass', 'power', 'powerDone', 'powerSkip',
        'baku', 'nextRound', 'newMatch', 'bogus'])) {
        case 'keep': return [who, { type: 'keep', slot: int(6) - 1 }];
        case 'match': return [who, { type: 'match', windowId, slot: int(6) - 1 }];
        case 'claim': return [who, {
          type: 'claim', windowId,
          cardId: claimable.length && rng() < 0.8 ? pick(claimable) : int(120),
          slots: slotList(), placeSlot: int(5) - 1,
        }];
        case 'pass': return [who, { type: 'pass', windowId }];
        case 'power': return [who, { type: 'power', slot: int(5) - 1, mySlot: int(5) - 1, targetId: pick(ids) }];
        case 'powerDone': return [who, { type: 'powerDone', swap: rng() < 0.5 }];
        case 'nextRound': case 'newMatch': return ['p0', { type: pick(['nextRound', 'newMatch']) }];
        case 'bogus': return [who, { type: 'bogus' }];
        default: {
          // Any of the remaining action types with no extra fields.
          return [who, { type: pick(['peek', 'hide', 'ready', 'draw', 'discard', 'powerSkip', 'baku']) }];
        }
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
          const p = state.players.find((q) => !q.ready);
          apply(p.id, p.looks === 0 ? { type: 'peek' } : { type: 'ready' });
          break;
        }
        case 'turn':
        case 'drawn':
          apply(state.players[state.turnIndex].id, { type: 'baku' });
          break;
        case 'window':
          now = Math.max(now, state.window.endsAt);
          state = tick(state, { now, rng });
          check('the window timing out');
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
});
