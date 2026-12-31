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

export const REVEAL_MS = 4000;
export const DISCONNECT_GRACE_MS = 10000;
// A throw still counts if it reaches the host this soon after its target was covered,
// so that a slow connection does not cost anyone a card they threw in time. It allows for
// the trip there and back plus the last-moment taps that ui.js accepts (LAST_TAP_MS).
export const LATE_MS = 600;
// How long the next player must wait before drawing, so that everyone can react to the last turn.
export const TURN_GAP_MS = 2000;

export const DEFAULT_CONFIG = { jokers: 2, rounds: 5 };

const SLOT_NAMES = ['top left', 'top right', 'bottom left', 'bottom right'];
const LOG_LIMIT = 40;
const MOVE_LIMIT = 8;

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
      slots: [null, null, null, null], revs: [0, 0, 0, 0], penalty: 0, looks: 0, looking: false, ready: false,
    })),
    round: 0,
    starterIndex: -1,
    history: [],
    log: [],
    logSeq: 0,
    moves: [],
    moveSeq: 0,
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
    player.revs = player.revs.map((rev) => rev + 1);
    Object.assign(player, { penalty: 0, looks: 0, looking: false, ready: false });
  }
  Object.assign(state, {
    phase: 'peek',
    deck,
    stack: [],
    turnIndex: state.starterIndex,
    turnsTaken: 0,
    drawn: null,
    top: null, // the card everyone can throw at: { id, cardId, rank }
    prevTop: null,
    drawAt: 0, // the earliest time the next card may be drawn
    topSeq: state.topSeq ?? 0,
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

// Housekeeping that depends on the clock: ends reveals and skips absent players.
// Nobody who is present is ever timed. Returns the same object when nothing changed.
export function tick(state, env = {}) {
  const { now } = withDefaults(env);
  const next = structuredClone(state);
  let changed = false;

  if (next.marks.some((m) => m.until <= now)) {
    next.marks = next.marks.filter((m) => m.until > now);
    changed = true;
  }
  if (next.phase === 'peek') {
    changed = beginTurnsIfReady(next, now) || changed;
  } else if (isRoundLive(next) && isAway(currentPlayer(next), now)) {
    skipAwayPlayer(next, now);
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
  const { power, top } = state;
  const isPowerUser = Boolean(power) && power.playerId === playerId;

  const canSee = (owner, slot) => {
    if (finished) return true;
    if (owner.id === playerId && owner.looking && BOTTOM_SLOTS.includes(slot)) return true;
    return isPowerUser && power.seen.some((s) => s.playerId === owner.id && s.slot === slot);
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
        // rev changes whenever the card here does, so a throw can say which card it meant.
        return { card: shown ? publicCard(card) : null, mark: mark?.kind ?? null, rev: p.revs[slot] };
      }),
    })),
    me: viewer ? { looks: viewer.looks, looking: viewer.looking } : null,
    deckCount: state.deck.length,
    stackCount: state.stack.length,
    stackTop: state.stack.length ? publicCard(state.stack.at(-1)) : null,
    hasDrawn: state.drawn !== null,
    drawn: state.drawn && current.id === playerId ? publicCard(state.drawn) : null,
    top: top && { id: top.id, rank: top.rank },
    drawIn: state.phase === 'turn' ? Math.max(0, state.drawAt - now) : 0,
    power: power && {
      type: power.type,
      playerId: power.playerId,
      stage: power.stage,
      seen: isPowerUser ? power.seen.map(({ playerId: id, slot }) => ({ playerId: id, slot })) : [],
    },
    results: state.results && structuredClone(state.results),
    history: structuredClone(state.history),
    log: state.log.map((entry) => ({ ...entry })),
    moves: structuredClone(state.moves),
  };
}

// ---------------------------------------------------------------- actions

const ACTIONS = {
  // Start-of-round look at the bottom row. Free once, +5 for each further look.
  // Someone who was away during the deal can still take their first look later.
  peek(state, player) {
    require(state.phase === 'peek' || (player.looks === 0 && isRoundLive(state)),
      'You can only look at your bottom cards at the start of a round.');
    require(!player.looking, 'You are already looking.');
    if (player.looks > 0) {
      player.penalty += PENALTY;
      player.ready = false;
      addLog(state, `${player.name} looked at their bottom cards again (+${PENALTY}).`);
    }
    player.looks += 1;
    player.looking = true;
  },

  hide(_state, player) {
    player.looking = false;
  },

  ready(state, player, _action, env) {
    require(state.phase === 'peek', 'The round has already started.');
    require(player.looks > 0, 'Look at your bottom cards first.');
    player.ready = true;
    player.looking = false;
    beginTurnsIfReady(state, env.now);
  },

  draw(state, player, _action, env) {
    requireTurn(state, player, 'turn');
    require(env.now >= state.drawAt, 'Give everyone a moment to react first.');
    if (state.deck.length === 0) reshuffleStack(state, env.rng);
    require(state.deck.length > 0, 'There are no cards left to draw.');
    state.drawn = state.deck.pop();
    state.phase = 'drawn';
    addLog(state, `${player.name} drew a card.`);
    addMove(state, 'draw', player);
  },

  keep(state, player, { slot }, env) {
    requireTurn(state, player, 'drawn');
    const replaced = requireCard(player, slot);
    setSlot(player, slot, state.drawn);
    state.drawn = null;
    addMark(state, player, slot, 'placed', env.now);
    addLog(state, `${player.name} kept the card (${SLOT_NAMES[slot]}) and played ${describe(replaced)}.`);
    addMove(state, 'keep', player, { slots: [slot], cards: [replaced] });
    playToStack(state, replaced, env.now);
    nextTurn(state, env.now);
  },

  discard(state, player, _action, env) {
    requireTurn(state, player, 'drawn');
    const card = state.drawn;
    state.drawn = null;
    addLog(state, `${player.name} played ${describe(card)} from the pile.`);
    addMove(state, 'play', player, { cards: [card] });
    playToStack(state, card, env.now);
    if (POWER_RANKS.includes(card.rank)) startPower(state, card.rank, env.now);
    else nextTurn(state, env.now);
  },

  // Throws cards at the top of the stack. Anyone can, at any time, until it is covered.
  // One card: it must have the same number as the top card. If the top card is an Ace or
  // Joker, cards worth 9 claim it instead: two from a hand of 4, or one from a hand of 3.
  // The claimed card goes to the first slot given; the last card given ends up on top.
  // topId and revs say which cards the player was looking at, so that a throw overtaken
  // by someone else's move is refused rather than penalised.
  throw(state, player, { topId, slots, revs }, env) {
    const target = findTarget(state, topId, env.now);
    require(Array.isArray(slots) && (slots.length === 1 || slots.length === 2) && new Set(slots).size === slots.length,
      'Choose a card to throw.');
    const given = slots.map((slot) => requireCard(player, slot));
    require(slots.every((slot, i) => revs?.[i] === undefined || revs[i] === player.revs[slot]),
      'That card has just been swapped.');

    if (given.length === 1 && given[0].rank === target.rank) {
      matchTop(state, player, slots[0], target, env.now);
      return;
    }

    const held = cardCount(player);
    const canClaim = isNegative(target) && ((held === 4 && given.length === 2) || (held === 3 && given.length === 1));
    require(given.length === 1 || canClaim, 'Throw one card at a time.');
    const index = state.stack.findIndex((card) => card.id === target.cardId);
    require(!canClaim || index >= 0, 'Someone else claimed it first.');

    const sum = given.reduce((total, card) => total + cardValue(card), 0);
    if (!canClaim || sum !== CLAIM_SUM) {
      player.penalty += PENALTY;
      for (const slot of slots) addMark(state, player, slot, 'wrong', env.now, true);
      // The log outlasts the reveal, so it must not name the card: remembering is the game.
      addLog(state, `${player.name} threw the wrong card${given.length > 1 ? 's' : ''} (+${PENALTY}).`);
      return;
    }

    const [claimed] = state.stack.splice(index, 1);
    for (const slot of slots) setSlot(player, slot, null);
    setSlot(player, slots[0], claimed);
    addMark(state, player, slots[0], 'placed', env.now);
    addLog(state, `${player.name} claimed ${describe(claimed)} with ${given.map(describe).join(' and ')}.`);
    addMove(state, 'claim', player, { slots: [...slots], cards: given, claimed });
    if (target.late) {
      state.stack.splice(-1, 0, ...given);
    } else {
      state.stack.push(...given);
      setTop(state, given.at(-1), env.now);
    }
    settlePower(state, env.now);
  },

  // 7: { slot }   8: { targetId, slot }   J and Q: { mySlot, targetId, slot }
  power(state, player, { slot, mySlot, targetId }, env) {
    requireTurn(state, player, 'power');
    const { power } = state;
    require(power.stage === 'choose', 'You have already chosen.');

    if (power.type === '7') {
      requireTopCard(player, slot);
      lookAt(state, player, [player, slot]);
      addMark(state, player, slot, 'looked', env.now);
      addLog(state, `${player.name} looked at their own ${SLOT_NAMES[slot]} card.`);
      return;
    }

    const target = state.players.find((p) => p.id === targetId);
    require(target && target.id !== player.id, 'Choose another player.');
    const theirs = requireTopCard(target, slot);

    if (power.type === '8') {
      lookAt(state, player, [target, slot]);
      addMark(state, target, slot, 'looked', env.now);
      addLog(state, `${player.name} looked at ${target.name}'s ${SLOT_NAMES[slot]} card.`);
      return;
    }

    const mine = requireTopCard(player, mySlot);
    if (power.type === 'J') {
      swapCards(state, player, mySlot, mine, target, slot, theirs, env.now);
      endPower(state, env.now);
      return;
    }
    lookAt(state, player, [player, mySlot], [target, slot]);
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
        addMove(state, 'noSwap', player, { places: power.seen.map(({ playerId, slot }) => ({ playerId, slot })) });
      }
    }
    endPower(state, env.now);
  },

  powerSkip(state, player, _action, env) {
    requireTurn(state, player, 'power');
    require(state.power.stage === 'choose', 'You have already used this card.');
    addLog(state, `${player.name} did not use the ${rankName(state.power.type)}.`);
    addMove(state, 'skip', player, { power: state.power.type });
    endPower(state, env.now);
  },

  baku(state, player) {
    require(state.phase !== 'power', 'Wait until the power card has been used.');
    require(state.phase === 'turn' || state.phase === 'drawn', 'You cannot call Baku right now.');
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
  setTop(state, card, now);
}

// Everyone's throws are aimed at a top card by id. The one before it is remembered for a
// moment, for throws that were already on their way when it was covered.
function setTop(state, card, now) {
  state.prevTop = state.top && { ...state.top, endedAt: now };
  state.topSeq += 1;
  state.top = { id: state.topSeq, cardId: card.id, rank: card.rank };
  state.drawAt = now + TURN_GAP_MS;
}

function findTarget(state, topId, now) {
  const { top, prevTop } = state;
  require(isRoundLive(state) && top, 'There is nothing to match yet.');
  if (topId === top.id) return { ...top, late: false };
  require(prevTop && topId === prevTop.id && now - prevTop.endedAt <= LATE_MS, 'Too late, the top card has changed.');
  return { ...prevTop, late: true };
}

function matchTop(state, player, slot, target, now) {
  const card = player.slots[slot];
  setSlot(player, slot, null);
  if (target.late) {
    state.stack.splice(-1, 0, card); // slides in under the card that covered its target
  } else {
    state.stack.push(card);
    state.top.cardId = card.id; // same number, so the same id: others can still match it
  }
  addLog(state, `${player.name} matched with ${describe(card)}.`);
  addMove(state, 'match', player, { slots: [slot], cards: [card] });
  if (cardCount(player) === 0) endRound(state, player, true);
  else settlePower(state, now);
}

function startPower(state, type, now) {
  if (!powerIsUsable(state, type)) {
    addLog(state, `There are no top cards to use the ${rankName(type)} on.`);
    nextTurn(state, now);
    return;
  }
  state.phase = 'power';
  state.power = { type, playerId: currentPlayer(state).id, stage: 'choose', seen: [] };
}

// Throws can happen while a power is in use. If one takes away a card the power needs, the power ends.
function settlePower(state, now) {
  if (state.phase !== 'power') return;
  const { type, stage, seen } = state.power;
  const intact = stage === 'choose'
    ? powerIsUsable(state, type)
    : seen.every((s) => state.players.find((p) => p.id === s.playerId).slots[s.slot]?.id === s.cardId);
  if (!intact) endPower(state, now);
}

function powerIsUsable(state, type) {
  const user = currentPlayer(state);
  const hasTop = (p) => TOP_SLOTS.some((slot) => p.slots[slot]);
  const othersHaveTop = state.players.some((p) => p.id !== user.id && hasTop(p));
  if (type === '7') return hasTop(user);
  if (type === '8') return othersHaveTop;
  return hasTop(user) && othersHaveTop;
}

function lookAt(state, player, ...places) {
  state.power.stage = 'look';
  state.power.seen = places.map(([owner, slot]) => ({ playerId: owner.id, slot, cardId: owner.slots[slot].id }));
  addMove(state, 'look', player, { places: places.map(([owner, slot]) => ({ playerId: owner.id, slot })) });
}

function swapCards(state, player, mySlot, mine, target, slot, theirs, now) {
  setSlot(player, mySlot, theirs);
  setSlot(target, slot, mine);
  addMark(state, player, mySlot, 'swapped', now);
  addMark(state, target, slot, 'swapped', now);
  addMove(state, 'swap', player, { places: [{ playerId: player.id, slot: mySlot }, { playerId: target.id, slot }] });
  addLog(state, `${player.name} swapped their ${SLOT_NAMES[mySlot]} card with ${target.name}'s ${SLOT_NAMES[slot]} card.`);
}

function endPower(state, now) {
  state.power = null;
  nextTurn(state, now);
}

function nextTurn(state, now) {
  state.turnIndex = (state.turnIndex + 1) % state.players.length;
  state.turnsTaken += 1;
  state.phase = 'turn';
  state.drawAt = now + TURN_GAP_MS;
}

function skipAwayPlayer(state, now) {
  addLog(state, `${currentPlayer(state).name} is away, so their turn was skipped.`);
  if (state.phase === 'drawn') {
    playToStack(state, state.drawn, now);
    state.drawn = null;
  }
  state.power = null;
  nextTurn(state, now);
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
  Object.assign(state, { drawn: null, power: null, marks: [] });
  for (const p of state.players) p.looking = false;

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

function setSlot(player, slot, card) {
  player.slots[slot] = card;
  player.revs[slot] += 1;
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

// Recent moves, so that every screen can animate what happened. Everyone gets the same list,
// so it may only name cards that were played face up on the stack.
function addMove(state, kind, player, { cards, claimed, ...details } = {}) {
  const face = ({ rank, suit }) => ({ rank, suit });
  state.moveSeq += 1;
  state.moves.push({
    seq: state.moveSeq, kind, playerId: player.id, ...details,
    ...(cards && { cards: cards.map(face) }), ...(claimed && { claimed: face(claimed) }),
  });
  if (state.moves.length > MOVE_LIMIT) state.moves.shift();
}

function addLog(state, text) {
  state.logSeq += 1;
  state.log.push({ seq: state.logSeq, text });
  if (state.log.length > LOG_LIMIT) state.log.shift();
}
