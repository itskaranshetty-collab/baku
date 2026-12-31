// Longer-running situations that the focused rules tests do not reach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DISCONNECT_GRACE_MS, LATE_MS, TURN_GAP_MS, applyAction, createGame, setConnected, tick, viewFor,
} from '../js/engine.js';

const ENV = { now: 1000, rng: () => 0.5 };
let nextId = 500;
const card = (rank) => ({ id: nextId++, rank, suit: rank === 'JOKER' ? null : 'S' });
const cards = (...ranks) => ranks.map((rank) => (rank ? card(rank) : null));

// Draws skip the gap between turns here, so that most tests can ignore the clock.
function act(state, who, action, env = ENV) {
  const from = action.type === 'draw' ? { ...state, drawAt: 0 } : state;
  const { state: next, error } = applyAction(from, who, action, env);
  assert.equal(error, null, `${who} ${action.type} should succeed: ${error}`);
  return next;
}

function deal(hands, config) {
  const players = hands.map((_, i) => ({ id: `p${i}`, name: `P${i}` }));
  const state = createGame({ players, config }, ENV);
  hands.forEach((hand, i) => { state.players[i].slots = cards(...hand); });
  return state;
}

function play(hands, config) {
  let state = deal(hands, config);
  for (const p of state.players) state = act(state, p.id, { type: 'peek' });
  for (const p of state.players) state = act(state, p.id, { type: 'ready' });
  return state;
}

test('an empty draw pile is refilled from the stack, leaving its top card', () => {
  const state = play([['2', '2', '2', '2'], ['3', '3', '3', '3']]);
  state.deck = [];
  state.stack = cards('4', '5', '6', 'K');
  state.top = { id: 1, cardId: state.stack[3].id, rank: 'K' };
  const under = state.stack.slice(0, 3).map((c) => c.id).sort();
  const top = state.stack[3].id;
  const next = act(state, 'p0', { type: 'draw' });
  assert.deepEqual(next.stack.map((c) => c.id), [top]);
  assert.deepEqual([...next.deck, next.drawn].map((c) => c.id).sort(), under);
});

test('a player who was away for the deal still gets one free look, but only one', () => {
  let state = deal([['2', '3', '4', '5'], ['6', '7', '8', '9']]);
  state = setConnected(state, 'p1', false, ENV);
  state = act(act(state, 'p0', { type: 'peek' }), 'p0', { type: 'ready' });
  const now = ENV.now + DISCONNECT_GRACE_MS;
  state = tick(state, { now });
  assert.equal(state.phase, 'turn');
  state = setConnected(state, 'p1', true, { now });
  state = act(state, 'p1', { type: 'peek' }, { now });
  assert.equal(state.players[1].penalty, 0);
  assert.deepEqual(viewFor(state, 'p1', now).players[1].slots.map((s) => s.card?.rank ?? null), [null, null, '8', '9']);
  state = act(state, 'p1', { type: 'hide' }, { now });
  assert.match(applyAction(state, 'p1', { type: 'peek' }, { now }).error, /start of a round/);
});

test('a player who disappears after drawing has the card played without its power', () => {
  let state = play([['2', '2', '2', '2'], ['3', '3', '3', '3']]);
  state.deck = cards('Q');
  state = act(state, 'p0', { type: 'draw' });
  state = setConnected(state, 'p0', false, ENV);
  state = tick(state, { now: ENV.now + DISCONNECT_GRACE_MS });
  assert.equal(state.phase, 'turn', 'the drawn Q is played, and the power is not used');
  assert.equal(state.power, null);
  assert.equal(state.stack.at(-1).rank, 'Q');
  assert.equal(state.top.rank, 'Q');
  assert.equal(state.players[state.turnIndex].id, 'p1');
});

test('a card played for an absent drawer can be matched by anyone straight away', () => {
  let state = play([['2', '2', '2', '2'], ['3', '3', '3', '3'], ['Q', '4', '4', '4']]);
  state.deck = cards('Q');
  state = act(state, 'p0', { type: 'draw' });
  state = setConnected(state, 'p0', false, ENV);
  state = tick(state, { now: ENV.now + DISCONNECT_GRACE_MS });
  const q = state.top;
  assert.equal(q.rank, 'Q');
  const after = applyAction(state, 'p2', { type: 'throw', topId: q.id, slots: [0] }, { now: ENV.now + DISCONNECT_GRACE_MS }).state;
  assert.equal(after.players[2].slots[0], null);
  assert.equal(after.top.id, q.id);
});

test('the first turn moves round the table each round, even after someone is removed', () => {
  let state = play([['2', '2', '2', '2'], ['3', '3', '3', '3'], ['4', '4', '4', '4']]);
  const starter = () => state.players[state.turnIndex].id;
  assert.equal(starter(), 'p0');
  state = act(act(state, 'p0', { type: 'baku' }), 'p0', { type: 'nextRound' });
  assert.equal(starter(), 'p1');
  for (const p of state.players) state = act(act(state, p.id, { type: 'peek' }), p.id, { type: 'ready' });
  state = act(state, 'p0', { type: 'baku' });
  state = act(state, 'p0', { type: 'remove', targetId: 'p1' });
  state = act(state, 'p0', { type: 'nextRound' });
  assert.equal(starter(), 'p2');
});

test('the log does not name cards shown by a wrong throw or a wrong claim', () => {
  let state = play([['2', '2', '2', '2'], ['K', 'Q', '3', '3']]);
  state.deck = cards('A');
  state = act(act(state, 'p0', { type: 'draw' }), 'p0', { type: 'discard' });
  const topId = state.top.id;
  state = act(state, 'p1', { type: 'throw', topId, slots: [0] }); // a King on an Ace, with 4 cards: wrong
  state = act(state, 'p1', { type: 'throw', topId, slots: [0, 1] }); // King + Queen is not 9: wrong claim
  assert.equal(state.players[1].penalty, 10);
  for (const { text } of state.log.slice(-2)) assert.doesNotMatch(text, /King|Queen/);
});

test('a throw that arrives after LATE_MS of the top changing is refused, so the stack stays as it was', () => {
  let state = play([['2', '2', '2', '2'], ['3', '3', '3', '3'], ['9', '4', '4', '4']]);
  state.deck = cards('9', '3');
  state = act(state, 'p0', { type: 'draw' });
  state = act(state, 'p0', { type: 'discard' });
  const oldTop = state.top;
  state = act(state, 'p1', { type: 'draw' });
  state = act(state, 'p1', { type: 'discard' }, { now: ENV.now + 50 });
  const late = applyAction(state, 'p2', { type: 'throw', topId: oldTop.id, slots: [0] },
    { now: ENV.now + 50 + LATE_MS + 1 });
  assert.equal(late.error, 'Too late, the top card has changed.');
  assert.equal(late.state.players[2].slots[0].rank, '9');
});

test('once a round is over everyone sees every card', () => {
  const state = act(play([['2', '3', '4', '5'], ['6', '7', null, '9']]), 'p0', { type: 'baku' });
  for (const viewer of ['p0', 'p1']) {
    const ranks = viewFor(state, viewer, ENV.now).players.map((p) => p.slots.map((s) => s?.card.rank ?? null));
    assert.deepEqual(ranks, [['2', '3', '4', '5'], ['6', '7', null, '9']]);
  }
});

test('the next player must wait before drawing, but others can throw and Baku can be called', () => {
  let state = play([['2', '2', '2', '2'], ['3', '3', '3', '3'], ['9', '4', '4', '4']]);
  assert.equal(viewFor(state, 'p0', ENV.now).drawIn, 0, 'the first turn of a round starts at once');
  state.deck = cards('5', '9');
  state = act(act(state, 'p0', { type: 'draw' }), 'p0', { type: 'discard' });
  assert.equal(viewFor(state, 'p1', ENV.now + 500).drawIn, TURN_GAP_MS - 500);
  const early = applyAction(state, 'p1', { type: 'draw' }, { now: ENV.now + TURN_GAP_MS - 1 });
  assert.match(early.error, /a moment to react/);
  assert.equal(early.state.players[1].penalty, 0);
  const matched = act(state, 'p2', { type: 'throw', topId: state.top.id, slots: [0] }, { now: ENV.now + 100 });
  assert.equal(matched.drawAt, state.drawAt, 'a match does not make the next player wait longer');
  assert.equal(act(state, 'p2', { type: 'baku' }, { now: ENV.now + 100 }).phase, 'roundEnd');
  assert.equal(applyAction(matched, 'p1', { type: 'draw' }, { now: ENV.now + TURN_GAP_MS }).error, null);
});

test('the gap starts again after a power ends and after a claim puts up a new top card', () => {
  let state = play([['2', '3', '2', '2'], ['3', '3', '3', '3']]);
  state.deck = cards('J');
  state = act(act(state, 'p0', { type: 'draw' }), 'p0', { type: 'discard' });
  const later = { now: ENV.now + 9000 };
  state = act(state, 'p0', { type: 'power', mySlot: 0, targetId: 'p1', slot: 1 }, later);
  assert.equal(viewFor(state, 'p1', later.now).drawIn, TURN_GAP_MS);

  let claim = play([['2', '2', '2', '2'], ['4', '5', '3', '3']]);
  claim.deck = cards('A');
  claim = act(act(claim, 'p0', { type: 'draw' }), 'p0', { type: 'discard' });
  claim = act(claim, 'p1', { type: 'throw', topId: claim.top.id, slots: [0, 1] }, later);
  assert.equal(viewFor(claim, 'p1', later.now).drawIn, TURN_GAP_MS);
});

test('everyone is told the same moves, and never the hidden cards involved', () => {
  let state = play([['2', '6', '2', '2'], ['3', '10', '3', '3'], ['4', '4', '4', '4']]);
  state.deck = cards('8', 'K', 'Q');
  const same = () => {
    const [a, b, c] = ['p0', 'p1', 'p2'].map((id) => viewFor(state, id, ENV.now).moves);
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
    return a.at(-1);
  };
  state = act(state, 'p0', { type: 'draw' });
  const { seq, ...drew } = same();
  assert.deepEqual(drew, { kind: 'draw', playerId: 'p0' });
  state = act(state, 'p0', { type: 'discard' });
  assert.deepEqual(same().cards, [{ rank: 'Q', suit: 'S' }]);
  const places = [{ playerId: 'p0', slot: 1 }, { playerId: 'p1', slot: 1 }];
  state = act(state, 'p0', { type: 'power', mySlot: 1, targetId: 'p1', slot: 1 });
  assert.deepEqual(same(), { seq: seq + 2, kind: 'look', playerId: 'p0', places });
  const swapped = act(state, 'p0', { type: 'powerDone', swap: true });
  assert.deepEqual(swapped.moves.at(-1), { seq: seq + 3, kind: 'swap', playerId: 'p0', places });
  state = act(state, 'p0', { type: 'powerDone', swap: false });
  assert.deepEqual(same(), { seq: seq + 3, kind: 'noSwap', playerId: 'p0', places });
  state = act(act(state, 'p1', { type: 'draw' }), 'p1', { type: 'keep', slot: 1 });
  const { seq: _, ...kept } = same();
  assert.deepEqual(kept, { kind: 'keep', playerId: 'p1', slots: [1], cards: [{ rank: '10', suit: 'S' }] }, 'the kept King stays secret');
});

test('version.txt matches the version in the code, so that pages do not keep updating themselves', () => {
  const code = readFileSync(new URL('../js/update.js', import.meta.url), 'utf8');
  const published = readFileSync(new URL('../version.txt', import.meta.url), 'utf8');
  assert.equal(code.match(/VERSION = (\d+)/)[1], published.trim());
});
