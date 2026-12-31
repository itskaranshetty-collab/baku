// Longer-running situations that the focused rules tests do not reach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISCONNECT_GRACE_MS, applyAction, createGame, setConnected, tick, viewFor,
} from '../js/engine.js';

const ENV = { now: 1000, rng: () => 0.5 };
let nextId = 500;
const card = (rank) => ({ id: nextId++, rank, suit: rank === 'JOKER' ? null : 'S' });
const cards = (...ranks) => ranks.map((rank) => (rank ? card(rank) : null));

function act(state, who, action, env = ENV) {
  const { state: next, error } = applyAction(state, who, action, env);
  assert.equal(error, null);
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
  const under = state.stack.slice(0, 3).map((c) => c.id).sort();
  const top = state.stack[3].id;
  const next = act(state, 'p0', { type: 'draw' });
  assert.deepEqual(next.stack.map((c) => c.id), [top]);
  assert.deepEqual([...next.deck, next.drawn].map((c) => c.id).sort(), under);
});

test('matching an Ace restarts the timer so the new Ace can be claimed', () => {
  let state = play([['2', '2', '2', '2'], ['A', '3', '3', '3']]);
  state.deck = cards('A');
  state = act(act(state, 'p0', { type: 'draw' }), 'p0', { type: 'discard' });
  const { id, endsAt } = state.window;
  state = act(state, 'p0', { type: 'pass', windowId: id });
  state = act(state, 'p1', { type: 'match', windowId: id, slot: 0 }, { now: endsAt - 100 });
  assert.equal(state.window.endsAt, endsAt - 100 + state.config.windowMs);
  assert.equal(state.window.claimable.length, 2);
  assert.deepEqual(state.window.passed, []);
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
  assert.equal(state.phase, 'window');
  assert.equal(state.stack.at(-1).rank, 'Q');
  state = tick(state, { now: state.window.endsAt });
  assert.equal(state.phase, 'turn');
  assert.equal(state.players[state.turnIndex].id, 'p1');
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

test('the log does not name cards shown by a wrong match or a wrong claim', () => {
  let state = play([['2', '2', '2', '2'], ['K', 'Q', '3', '3']]);
  state.deck = cards('A');
  state = act(act(state, 'p0', { type: 'draw' }), 'p0', { type: 'discard' });
  const { id: windowId, claimable } = state.window;
  state = act(state, 'p1', { type: 'match', windowId, slot: 0 });
  state = act(state, 'p1', { type: 'claim', windowId, cardId: claimable[0], slots: [0, 1], placeSlot: 0 });
  assert.equal(state.players[1].penalty, 10);
  for (const { text } of state.log.slice(-2)) assert.doesNotMatch(text, /King|Queen/);
});

test('once a round is over everyone sees every card', () => {
  const state = act(play([['2', '3', '4', '5'], ['6', '7', null, '9']]), 'p0', { type: 'baku' });
  for (const viewer of ['p0', 'p1']) {
    const ranks = viewFor(state, viewer, ENV.now).players.map((p) => p.slots.map((s) => s?.card.rank ?? null));
    assert.deepEqual(ranks, [['2', '3', '4', '5'], ['6', '7', null, '9']]);
  }
});
