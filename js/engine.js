// Baku rules engine. No page or network code lives here.
//
// Every exported function that changes the game takes a state and returns a new
// one; the state passed in is never modified. `env` supplies the clock and the
// random source so that tests can control both: { now: ms, rng: () => 0..1 }.
//
// Slots are numbered 0 and 1 (top row), 2 and 3 (bottom row). An empty slot is null.

export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
export const SUITS = ['S', 'H', 'D', 'C'];
export const JOKER = 'JOKER';
export const POWER_RANKS = ['7', '8', 'J', 'Q'];
export const TOP_SLOTS = [0, 1];
export const BOTTOM_SLOTS = [2, 3];

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 6;
export const PENALTY = 5;
export const FAILED_BAKU_PENALTY = 20;
export const TIE_PENALTY = 10;
export const CLAIM_SUM = 9;

export const START_LOOK_MS = 10000;
export const POWER_LOOK_MS = 8000;
export const REVEAL_MS = 4000;
export const DISCONNECT_GRACE_MS = 10000;

export const DEFAULT_CONFIG = { jokers: 2, windowMs: 8000, rounds: 5 };

const SLOT_NAMES = ['top left', 'top right', 'bottom left', 'bottom right'];
const LOG_LIMIT = 40;

class RuleError extends Error {}

// ---------------------------------------------------------------- cards

export function cardValue(card) {
  switch (card.rank) {
    case JOKER: return -2;
    case 'A': return -1;
    case 'J': return 11;
    case 'Q': return 12;
    case 'K': return 13;
    default: return Number(card.rank);
  }
}

export function rankName(rank) {
  const names = { A: 'Ace', J: 'Jack', Q: 'Queen', K: 'King', [JOKER]: 'Joker' };
  return names[rank] ?? rank;
}

export function isNegative(card) {
  return cardValue(card) < 0;
}

export function buildDeck(jokers = DEFAULT_CONFIG.jokers) {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) deck.push({ id: deck.length, rank, suit });
  }
  for (let i = 0; i < jokers; i++) deck.push({ id: deck.length, rank: JOKER, suit: null });
  return deck;
}

export function shuffle(cards, rng = Math.random) {
  const out = [...cards];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function normaliseConfig(config = {}) {
  const clamp = (value, low, high, fallback) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : fallback;
  };
  return {
    jokers: clamp(config.jokers, 2, 3, DEFAULT_CONFIG.jokers),
    windowMs: clamp(config.windowMs, 2000, 20000, DEFAULT_CONFIG.windowMs),
    rounds: clamp(config.rounds, 1, 20, DEFAULT_CONFIG.rounds),
  };
}

// ---------------------------------------------------------------- setup

export function createGame({ players, hostId, config }, env = {}) {
  if (players.length < MIN_PLAYERS || players.length > MAX_PLAYERS) {
    throw new Error(`Baku needs ${MIN_PLAYERS} to ${MAX_PLAYERS} players`);
  }
  const state = {
    config: normaliseConfig(config),
    hostId: hostId ?? players[0].id,
    players: players.map(({ id, name }) => ({
      id, name, connected: true, disconnectedAt: null, total: 0,
      slots: [null, null, null, null], penalty: 0, looks: 0, lookUntil: null, ready: false,
    })),
    round: 0,
    starterIndex: -1,
    history: [],
    log: [],
    logSeq: 0,
  };
  startRound(state, withDefaults(env));
  return state;
}

function startRound(state, env) {
  let deck = shuffle(buildDeck(state.config.jokers), env.rng);
  state.round += 1;
  state.starterIndex = (state.starterIndex + 1) % state.players.length;
  for (const player of state.players) {
    player.slots = deck.slice(0, 4);
    deck = deck.slice(4);
    Object.assign(player, { penalty: 0, looks: 0, lookUntil: null, ready: false });
  }
  Object.assign(state, {
    phase: 'peek',
    deck,
    stack: [],
    turnIndex: state.starterIndex,
    turnsTaken: 0,
    drawn: null,
    window: null,
    windowSeq: state.windowSeq ?? 0,
    pendingPower: null,
    power: null,
    marks: [],
    results: null,
  });
  addLog(state, `Round ${state.round} dealt. Look at your bottom two cards.`);
}

// ---------------------------------------------------------------- public API

export function applyAction(state, playerId, action, env = {}) {
  const next = structuredClone(state);
  const handler = Object.hasOwn(ACTIONS, action?.type) ? ACTIONS[action.type] : null;
  const player = next.players.find((p) => p.id === playerId);
  if (!handler) return { state, error: 'Unknown action.' };
  if (!player) return { state, error: 'You are not in this game.' };
  try {
    handler(next, player, action, withDefaults(env));
    return { state: next, error: null };
  } catch (err) {
    if (err instanceof RuleError) return { state, error: err.message };
    throw err;
  }
}

// Moves the clock on: closes windows, hides cards, skips absent players.
// Returns the same object when nothing changed.
export function tick(state, env = {}) {
  const { now, rng } = withDefaults(env);
  const next = structuredClone(state);
  let changed = false;

  if (next.marks.some((m) => m.until <= now)) {
    next.marks = next.marks.filter((m) => m.until > now);
    changed = true;
  }
  for (const player of next.players) {
    if (player.lookUntil !== null && player.lookUntil <= now) {
      player.lookUntil = null;
      changed = true;
    }
  }

  if (next.phase === 'peek') {
    changed = beginTurnsIfReady(next, now) || changed;
  } else if (next.phase === 'window') {
    if (next.window.endsAt <= now || everyonePassed(next)) {
      closeWindow(next);
      changed = true;
    }
  } else if (next.phase === 'power' && next.power.lookUntil !== null && next.power.lookUntil <= now) {
    endPower(next);
    changed = true;
  } else if (['turn', 'drawn', 'power'].includes(next.phase) && isAway(currentPlayer(next), now)) {
    skipAwayPlayer(next, { now, rng });
    changed = true;
  }
  return changed ? next : state;
}

export function setConnected(state, playerId, connected, env = {}) {
  const { now } = withDefaults(env);
  const next = structuredClone(state);
  const player = next.players.find((p) => p.id === playerId);
  if (!player || player.connected === connected) return state;
  player.connected = connected;
  player.disconnectedAt = connected ? null : now;
  addLog(next, `${player.name} ${connected ? 'is back' : 'lost connection'}.`);
  return next;
}

// What one player is allowed to see. Hidden cards are reduced to "a card is here".
export function viewFor(state, playerId, now = Date.now()) {
  const finished = state.phase === 'roundEnd' || state.phase === 'matchEnd';
  const viewer = state.players.find((p) => p.id === playerId);
  const current = currentPlayer(state);
  const { power, window: win } = state;
  const isPowerUser = Boolean(power) && power.playerId === playerId;
  // Checked here as well as in tick(), so nothing is shown past its time.
  const isLooking = (player) => player.lookUntil !== null && player.lookUntil > now;

  const canSee = (owner, slot) => {
    if (finished) return true;
    if (owner.id === playerId && isLooking(owner) && BOTTOM_SLOTS.includes(slot)) return true;
    if (isPowerUser && power.stage === 'look' && (power.lookUntil === null || power.lookUntil > now)) {
      return power.seen.some((s) => s.playerId === owner.id && s.slot === slot);
    }
    return false;
  };

  return {
    you: playerId,
    hostId: state.hostId,
    config: { ...state.config },
    phase: state.phase,
    round: state.round,
    currentId: finished ? null : current.id,
    lapsDone: Math.floor(state.turnsTaken / state.players.length),
    players: state.players.map((p) => ({
      id: p.id,
      name: p.name,
      connected: p.connected,
      total: p.total,
      penalty: p.penalty,
      ready: p.ready,
      slots: p.slots.map((card, slot) => {
        if (!card) return null;
        const mark = state.marks.find((m) => m.playerId === p.id && m.slot === slot && m.cardId === card.id && m.until > now);
        const shown = canSee(p, slot) || mark?.revealed;
        return { card: shown ? publicCard(card) : null, mark: mark?.kind ?? null };
      }),
    })),
    me: viewer
      ? {
          looks: viewer.looks,
          looking: isLooking(viewer),
          lookLeftMs: isLooking(viewer) ? viewer.lookUntil - now : null,
          passed: Boolean(win?.passed.includes(playerId)),
        }
      : null,
    deckCount: state.deck.length,
    stackCount: state.stack.length,
    stackTop: state.stack.length ? publicCard(state.stack.at(-1)) : null,
    hasDrawn: state.drawn !== null,
    drawn: state.drawn && current.id === playerId ? publicCard(state.drawn) : null,
    window: win && {
      id: win.id,
      rank: win.rank,
      leftMs: Math.max(0, win.endsAt - now),
      claimable: state.stack.filter((c) => win.claimable.includes(c.id)).map(publicCard),
    },
    pendingPower: state.pendingPower,
    power: power && {
      type: power.type,
      playerId: power.playerId,
      stage: power.stage,
      leftMs: power.lookUntil !== null ? Math.max(0, power.lookUntil - now) : null,
      seen: isPowerUser ? power.seen.map((s) => ({ ...s })) : [],
    },
    results: state.results && structuredClone(state.results),
    history: structuredClone(state.history),
    log: state.log.map((entry) => ({ ...entry })),
  };
}

// ---------------------------------------------------------------- actions

const ACTIONS = {
  // Start-of-round look at the bottom row. Free once, +5 for each further look.
  // Someone who was away during the deal can still take their first look later.
  peek(state, player, _action, env) {
    require(state.phase === 'peek' || (player.looks === 0 && isRoundLive(state)),
      'You can only look at your bottom cards at the start of a round.');
    require(player.lookUntil === null, 'You are already looking.');
    if (player.looks > 0) {
      player.penalty += PENALTY;
      player.ready = false;
      addLog(state, `${player.name} looked at their bottom cards again (+${PENALTY}).`);
    }
    player.looks += 1;
    player.lookUntil = env.now + START_LOOK_MS;
  },

  hide(_state, player) {
    player.lookUntil = null;
  },

  ready(state, player, _action, env) {
    require(state.phase === 'peek', 'The round has already started.');
    require(player.looks > 0, 'Look at your bottom cards first.');
    player.ready = true;
    player.lookUntil = null;
    beginTurnsIfReady(state, env.now);
  },

  draw(state, player, _action, env) {
    requireTurn(state, player, 'turn');
    if (state.deck.length === 0) reshuffleStack(state, env.rng);
    require(state.deck.length > 0, 'There are no cards left to draw.');
    state.drawn = state.deck.pop();
    state.phase = 'drawn';
    addLog(state, `${player.name} drew a card.`);
  },

  keep(state, player, { slot }, env) {
    requireTurn(state, player, 'drawn');
    const replaced = requireCard(player, slot);
    player.slots[slot] = state.drawn;
    state.drawn = null;
    addMark(state, player, slot, 'placed', env.now);
    addLog(state, `${player.name} kept the card (${SLOT_NAMES[slot]}) and played ${describe(replaced)}.`);
    playToStack(state, replaced, env.now);
  },

  discard(state, player, _action, env) {
    requireTurn(state, player, 'drawn');
    const card = state.drawn;
    state.drawn = null;
    if (POWER_RANKS.includes(card.rank)) state.pendingPower = card.rank;
    addLog(state, `${player.name} played ${describe(card)} from the pile.`);
    playToStack(state, card, env.now);
  },

  match(state, player, { windowId, slot }, env) {
    const win = requireWindow(state, windowId);
    const card = requireCard(player, slot);
    if (card.rank !== win.rank) {
      player.penalty += PENALTY;
      addMark(state, player, slot, 'wrong', env.now, true);
      // The log outlasts the reveal, so it must not name the card: remembering is the game.
      addLog(state, `${player.name} tried to match with the wrong card (+${PENALTY}).`);
      return;
    }
    player.slots[slot] = null;
    state.stack.push(card);
    addLog(state, `${player.name} matched with ${describe(card)}.`);
    if (cardCount(player) === 0) {
      endRound(state, player, true);
      return;
    }
    if (isNegative(card)) {
      // A newly discarded Ace or Joker gets its own full claim window.
      win.claimable.push(card.id);
      win.endsAt = env.now + state.config.windowMs;
      win.passed = [];
    }
  },

  // slots: the cards to give up (two with a 4-card hand, one with a 3-card hand).
  // placeSlot: which of those places the claimed card goes to.
  claim(state, player, { windowId, cardId, slots, placeSlot }, env) {
    const win = requireWindow(state, windowId);
    require(win.claimable.includes(cardId), 'That card has already been claimed.');
    const held = cardCount(player);
    require(held === 4 || held === 3, 'You need 3 or 4 cards to make a claim.');
    const needed = held === 4 ? 2 : 1;
    require(Array.isArray(slots) && slots.length === needed && new Set(slots).size === needed,
      needed === 2 ? 'Choose two cards that add up to 9.' : 'Choose a single 9.');
    const given = slots.map((slot) => requireCard(player, slot));
    require(slots.includes(placeSlot), 'Choose which place the claimed card goes to.');

    const sum = given.reduce((total, card) => total + cardValue(card), 0);
    if (sum !== CLAIM_SUM) {
      player.penalty += PENALTY;
      for (const slot of slots) addMark(state, player, slot, 'wrong', env.now, true);
      addLog(state, `${player.name} made a wrong claim (+${PENALTY}).`);
      return;
    }

    const index = state.stack.findIndex((c) => c.id === cardId);
    const [claimed] = state.stack.splice(index, 1);
    win.claimable = win.claimable.filter((id) => id !== cardId);
    for (const slot of slots) player.slots[slot] = null;
    player.slots[placeSlot] = claimed;
    state.stack.push(...given);
    addMark(state, player, placeSlot, 'placed', env.now);
    addLog(state, `${player.name} claimed ${describe(claimed)} with ${given.map(describe).join(' and ')}.`);
  },

  pass(state, player, { windowId }) {
    const win = requireWindow(state, windowId);
    if (!win.passed.includes(player.id)) win.passed.push(player.id);
    if (everyonePassed(state)) closeWindow(state);
  },

  // 7: { slot }   8: { targetId, slot }   J and Q: { mySlot, targetId, slot }
  power(state, player, { slot, mySlot, targetId }, env) {
    requireTurn(state, player, 'power');
    const { power } = state;
    require(power.stage === 'choose', 'You have already chosen.');

    if (power.type === '7') {
      requireTopCard(player, slot);
      lookAt(state, [{ playerId: player.id, slot }], env.now + POWER_LOOK_MS);
      addMark(state, player, slot, 'looked', env.now);
      addLog(state, `${player.name} looked at their own ${SLOT_NAMES[slot]} card.`);
      return;
    }

    const target = state.players.find((p) => p.id === targetId);
    require(target && target.id !== player.id, 'Choose another player.');
    const theirs = requireTopCard(target, slot);

    if (power.type === '8') {
      lookAt(state, [{ playerId: target.id, slot }], env.now + POWER_LOOK_MS);
      addMark(state, target, slot, 'looked', env.now);
      addLog(state, `${player.name} looked at ${target.name}'s ${SLOT_NAMES[slot]} card.`);
      return;
    }

    const mine = requireTopCard(player, mySlot);
    if (power.type === 'J') {
      swapCards(state, player, mySlot, mine, target, slot, theirs, env.now);
      endPower(state);
      return;
    }
    lookAt(state, [{ playerId: player.id, slot: mySlot }, { playerId: target.id, slot }], null);
    addLog(state, `${player.name} is comparing their ${SLOT_NAMES[mySlot]} card with ${target.name}'s ${SLOT_NAMES[slot]} card.`);
  },

  // Finishes a look. For a Queen, { swap: true } also exchanges the two cards.
  powerDone(state, player, { swap }, env) {
    requireTurn(state, player, 'power');
    const { power } = state;
    require(power.stage === 'look', 'Choose a card first.');
    if (power.type === 'Q') {
      if (swap === true) {
        const [a, b] = power.seen;
        const target = state.players.find((p) => p.id === b.playerId);
        swapCards(state, player, a.slot, player.slots[a.slot], target, b.slot, target.slots[b.slot], env.now);
      } else {
        addLog(state, `${player.name} decided not to swap.`);
      }
    }
    endPower(state);
  },

  powerSkip(state, player) {
    requireTurn(state, player, 'power');
    require(state.power.stage === 'choose', 'You have already used this card.');
    addLog(state, `${player.name} did not use the ${rankName(state.power.type)}.`);
    endPower(state);
  },

  baku(state, player) {
    require(isRoundLive(state) && state.phase !== 'peek', 'You cannot call Baku right now.');
    require(state.phase !== 'power' && state.pendingPower === null,
      'Wait until the power card has been resolved.');
    endRound(state, player, false);
  },

  nextRound(state, player, _action, env) {
    requireHost(state, player);
    require(state.phase === 'roundEnd', 'The round is not over yet.');
    require(state.players.length >= MIN_PLAYERS, 'You need at least 2 players.');
    startRound(state, env);
  },

  newMatch(state, player, _action, env) {
    requireHost(state, player);
    require(state.phase === 'matchEnd', 'The match is not over yet.');
    require(state.players.length >= MIN_PLAYERS, 'You need at least 2 players.');
    for (const p of state.players) p.total = 0;
    Object.assign(state, { round: 0, history: [] });
    startRound(state, env);
  },

  remove(state, player, { targetId }) {
    requireHost(state, player);
    require(!isRoundLive(state), 'Players can only be removed between rounds.');
    const index = state.players.findIndex((p) => p.id === targetId);
    require(index >= 0 && targetId !== state.hostId, 'That player cannot be removed.');
    const [removed] = state.players.splice(index, 1);
    if (index <= state.starterIndex) state.starterIndex -= 1;
    state.turnIndex = 0;
    addLog(state, `${removed.name} was removed from the game.`);
  },
};

// ---------------------------------------------------------------- flow

function beginTurnsIfReady(state, now) {
  const present = state.players.filter((p) => !isAway(p, now));
  if (present.length === 0 || !present.every((p) => p.ready)) return false;
  state.phase = 'turn';
  addLog(state, `${currentPlayer(state).name} goes first.`);
  return true;
}

function playToStack(state, card, now) {
  state.stack.push(card);
  state.windowSeq += 1;
  state.window = {
    id: state.windowSeq,
    rank: card.rank,
    endsAt: now + state.config.windowMs,
    claimable: isNegative(card) ? [card.id] : [],
    passed: [],
  };
  state.phase = 'window';
}

function everyonePassed(state) {
  return state.players.every((p) => !p.connected || state.window.passed.includes(p.id));
}

function closeWindow(state) {
  state.window = null;
  const type = state.pendingPower;
  state.pendingPower = null;
  if (type && powerIsUsable(state, type)) {
    state.phase = 'power';
    state.power = { type, playerId: currentPlayer(state).id, stage: 'choose', seen: [], lookUntil: null };
    return;
  }
  if (type) addLog(state, `There are no top cards to use the ${rankName(type)} on.`);
  nextTurn(state);
}

function powerIsUsable(state, type) {
  const user = currentPlayer(state);
  const hasTop = (p) => TOP_SLOTS.some((slot) => p.slots[slot]);
  const othersHaveTop = state.players.some((p) => p.id !== user.id && hasTop(p));
  if (type === '7') return hasTop(user);
  if (type === '8') return othersHaveTop;
  return hasTop(user) && othersHaveTop;
}

function lookAt(state, seen, until) {
  Object.assign(state.power, { stage: 'look', seen, lookUntil: until });
}

function swapCards(state, player, mySlot, mine, target, slot, theirs, now) {
  player.slots[mySlot] = theirs;
  target.slots[slot] = mine;
  addMark(state, player, mySlot, 'swapped', now);
  addMark(state, target, slot, 'swapped', now);
  addLog(state, `${player.name} swapped their ${SLOT_NAMES[mySlot]} card with ${target.name}'s ${SLOT_NAMES[slot]} card.`);
}

function endPower(state) {
  state.power = null;
  nextTurn(state);
}

function nextTurn(state) {
  state.turnIndex = (state.turnIndex + 1) % state.players.length;
  state.turnsTaken += 1;
  state.phase = 'turn';
}

function skipAwayPlayer(state, env) {
  const player = currentPlayer(state);
  addLog(state, `${player.name} is away, so their turn was skipped.`);
  if (state.phase === 'drawn') {
    const card = state.drawn;
    state.drawn = null;
    playToStack(state, card, env.now);
  } else if (state.phase === 'power') {
    endPower(state);
  } else {
    nextTurn(state);
  }
}

function reshuffleStack(state, rng) {
  if (state.stack.length <= 1) return;
  const top = state.stack.pop();
  state.deck = shuffle(state.stack, rng);
  state.stack = [top];
  addLog(state, 'The draw pile ran out, so the stack was reshuffled.');
}

function endRound(state, caller, auto) {
  if (state.drawn) state.stack.push(state.drawn);
  Object.assign(state, { drawn: null, window: null, pendingPower: null, power: null, marks: [] });
  for (const p of state.players) p.lookUntil = null;

  const rows = state.players.map((p) => {
    const cardPoints = p.slots.reduce((sum, card) => sum + (card ? cardValue(card) : 0), 0);
    return { playerId: p.id, name: p.name, cardPoints, penalty: p.penalty, bonus: 0, reason: null };
  });
  const score = (row) => row.cardPoints + row.penalty;
  const lowest = Math.min(...rows.map(score));
  const callerRow = rows.find((row) => row.playerId === caller.id);

  if (score(callerRow) > lowest) {
    callerRow.bonus = FAILED_BAKU_PENALTY;
    callerRow.reason = 'Called Baku without the lowest points';
  } else {
    for (const row of rows) {
      if (row !== callerRow && score(row) === lowest) {
        row.bonus = TIE_PENALTY;
        row.reason = 'Tied for lowest without calling Baku';
      }
    }
  }
  for (const row of rows) {
    const player = state.players.find((p) => p.id === row.playerId);
    row.points = score(row) + row.bonus;
    player.total += row.points;
    row.total = player.total;
  }

  state.results = { callerId: caller.id, callerName: caller.name, auto, success: callerRow.bonus === 0, rows };
  state.history.push({ round: state.round, points: Object.fromEntries(rows.map((r) => [r.playerId, r.points])) });
  state.phase = state.round >= state.config.rounds ? 'matchEnd' : 'roundEnd';
  addLog(state, auto ? `${caller.name} has no cards left: Auto-Baku!` : `${caller.name} called Baku!`);
}

// ---------------------------------------------------------------- helpers

function withDefaults(env) {
  return { now: env.now ?? Date.now(), rng: env.rng ?? Math.random };
}

function require(condition, message) {
  if (!condition) throw new RuleError(message);
}

function requireTurn(state, player, phase) {
  require(isRoundLive(state) && currentPlayer(state).id === player.id, 'It is not your turn.');
  require(state.phase === phase, 'You cannot do that right now.');
}

function requireHost(state, player) {
  require(player.id === state.hostId, 'Only the host can do that.');
}

function requireWindow(state, windowId) {
  require(state.phase === 'window' && state.window.id === windowId, 'Too late, that chance has passed.');
  return state.window;
}

function requireCard(player, slot) {
  require(Number.isInteger(slot) && slot >= 0 && slot < 4 && player.slots[slot], 'There is no card there.');
  return player.slots[slot];
}

function requireTopCard(player, slot) {
  require(TOP_SLOTS.includes(slot), 'Power cards only work on top cards.');
  return requireCard(player, slot);
}

function isRoundLive(state) {
  return state.phase !== 'roundEnd' && state.phase !== 'matchEnd';
}

function isAway(player, now) {
  return !player.connected && now - player.disconnectedAt >= DISCONNECT_GRACE_MS;
}

function currentPlayer(state) {
  return state.players[state.turnIndex];
}

function cardCount(player) {
  return player.slots.filter(Boolean).length;
}

function publicCard({ id, rank, suit }) {
  return { id, rank, suit };
}

function describe(card) {
  const name = rankName(card.rank);
  return `${/^(A|8)/.test(name) ? 'an' : 'a'} ${name}`;
}

function addMark(state, player, slot, kind, now, revealed = false) {
  state.marks = state.marks.filter((m) => !(m.playerId === player.id && m.slot === slot));
  state.marks.push({
    playerId: player.id, slot, kind, revealed, cardId: player.slots[slot].id, until: now + REVEAL_MS,
  });
}

function addLog(state, text) {
  state.logSeq += 1;
  state.log.push({ seq: state.logSeq, text });
  if (state.log.length > LOG_LIMIT) state.log.shift();
}
