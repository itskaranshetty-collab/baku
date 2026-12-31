// Rendering and input. Knows nothing about networking: it is given views to draw
// and reports what the player wants to do through the callbacks.

import {
  FAILED_BAKU_PENALTY, JOKER, MAX_PLAYERS, MIN_PLAYERS, PENALTY,
  POWER_LOOK_MS, START_LOOK_MS, TOP_SLOTS, rankName,
} from './engine.js';

const SUIT_SYMBOLS = { S: '\u2660', H: '\u2665', D: '\u2666', C: '\u2663' };
const SUIT_NAMES = { S: 'spades', H: 'hearts', D: 'diamonds', C: 'clubs' };
const SLOT_NAMES = ['top left', 'top right', 'bottom left', 'bottom right'];
const ALL_SLOTS = [0, 1, 2, 3];

const $ = (id) => document.getElementById(id);

export function createUI(callbacks) {
  let view = null;
  let receivedAt = 0;
  let selectionKey = '';
  let selection = emptySelection();
  let actionsSignature = '';
  let buttonHandlers = [];
  let toastTimer = null;
  const seats = new Map();

  const act = (action) => callbacks.onAction(action);

  // -------------------------------------------------------------- screens

  function showScreen(name) {
    for (const id of ['home', 'lobby', 'table']) $(`screen-${id}`).hidden = id !== name;
    $('leave').hidden = name === 'home';
    if (name !== 'table') {
      view = null;
      seats.clear();
      $('opponents').replaceChildren();
      $('my-seat').replaceChildren();
    }
  }

  function toast(message) {
    $('toast').textContent = message;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
  }

  function setConnection(message) {
    $('connection').textContent = message ?? '';
    $('connection').hidden = !message;
  }

  function setHomeError(message) {
    $('home-error').textContent = message ?? '';
    $('home-error').hidden = !message;
  }

  function setBusy(busy) {
    for (const id of ['join', 'create', 'name', 'code']) $(id).disabled = busy;
  }

  // -------------------------------------------------------------- lobby

  function renderLobby(lobby, youId) {
    const isHost = lobby.hostId === youId;
    $('topbar-info').textContent = `Room ${lobby.code}`;
    $('lobby-code').textContent = lobby.code;
    $('lobby-count').textContent = `(${lobby.players.length} of ${MAX_PLAYERS})`;
    $('lobby-players').replaceChildren(...lobby.players.map((p) => {
      const tags = [p.id === lobby.hostId && 'host', p.id === youId && 'you'].filter(Boolean);
      return el('li', {}, [p.name, tags.length ? el('span', { class: 'tag' }, tags.join(', ')) : null]);
    }));
    $('lobby-settings').disabled = !isHost;
    setValue('cfg-rounds', lobby.config.rounds);
    setValue('cfg-jokers', lobby.config.jokers);
    setValue('cfg-window', lobby.config.windowMs / 1000);
    const enough = lobby.players.length >= MIN_PLAYERS;
    $('start').hidden = !isHost;
    $('start').disabled = !enough;
    $('lobby-hint').textContent = !enough
      ? 'Share the invite link. You need at least 2 players.'
      : isHost ? 'Start when everyone is here. Keep this tab open: the game runs in it.'
        : 'Waiting for the host to start.';
  }

  function setValue(id, value) {
    if (document.activeElement !== $(id)) $(id).value = value;
  }

  // -------------------------------------------------------------- table

  function renderGame(nextView) {
    const penaltyBefore = view?.round === nextView.round ? mySeat().penalty : 0;
    view = nextView;
    receivedAt = performance.now();
    if (view.phase === 'window' && mySeat().penalty > penaltyBefore) {
      toast(`Wrong card: +${mySeat().penalty - penaltyBefore} points.`);
    }

    const key = [view.round, view.phase, view.currentId, view.window?.id, view.power?.stage].join('|');
    if (key !== selectionKey) {
      selectionKey = key;
      selection = emptySelection();
    }
    redraw();
  }

  function redraw() {
    if (!view) return;
    const controls = getControls();
    $('topbar-info').textContent = `Round ${view.round} of ${view.config.rounds}`;
    drawSeats(controls);
    drawCentre(controls);
    drawStatus(controls);
    drawResults();
    drawLog();
    $('baku').hidden = isOver();
    $('baku').disabled = !canCallBaku();
    updateTimer();
  }

  const isOver = () => view.phase === 'roundEnd' || view.phase === 'matchEnd';
  const mySeat = () => view.players.find((p) => p.id === view.you);
  const nameOf = (id) => view.players.find((p) => p.id === id)?.name ?? '';
  const cardCount = (player) => player.slots.filter(Boolean).length;
  const canCallBaku = () => ['turn', 'drawn', 'window'].includes(view.phase) && !view.pendingPower;

  // Works out what the player can do now: the text, the buttons, and which cards respond to taps.
  // tone is 'act' (your move), 'match' (anyone may react), 'danger' (a mistake costs points) or 'wait'.
  function getControls() {
    const me = mySeat();
    const myTurn = view.currentId === view.you;
    const who = nameOf(view.currentId);
    const out = {
      tone: myTurn ? 'act' : 'wait', title: '', prompt: '', buttons: [],
      mine: [], theirs: [], onMine: null, onTheirs: null, draw: false,
    };

    if (view.phase === 'peek') {
      const waiting = view.players.filter((p) => !p.ready && p.connected).map((p) => p.name);
      out.title = `Round ${view.round}`;
      out.tone = me.ready ? 'wait' : 'act';
      if (me.ready) {
        out.prompt = `Waiting for ${waiting.join(', ')}.`;
      } else if (view.me.looking) {
        out.prompt = 'Memorise your bottom two cards.';
        out.buttons.push(button('Got it, I am ready', () => act({ type: 'ready' }), 'primary'));
      } else if (view.me.looks === 0) {
        out.prompt = 'Look at your bottom two cards. The first look is free.';
        out.buttons.push(button('Look at my bottom cards', () => act({ type: 'peek' }), 'primary'));
      } else {
        out.prompt = 'Ready to play?';
        out.buttons.push(button('Ready', () => act({ type: 'ready' }), 'primary'));
        out.buttons.push(button(`Look again (+${PENALTY} points)`, () => act({ type: 'peek' })));
      }
      return out;
    }

    if (view.phase === 'turn') {
      out.title = myTurn ? 'Your turn' : `${who}'s turn`;
      out.prompt = myTurn ? 'Draw a card from the pile.' : `Waiting for ${who} to draw.`;
      if (myTurn) {
        out.draw = true;
        out.buttons.push(button('Draw a card', () => act({ type: 'draw' }), 'primary'));
      }
    } else if (view.phase === 'drawn') {
      if (myTurn) {
        const power = POWER_HINTS[view.drawn.rank];
        out.title = `You drew ${cardText(view.drawn)}`;
        out.prompt = power
          ? `Play it to ${power}, or tap one of your cards to replace it.`
          : 'Tap one of your cards to replace it, or play it to the stack.';
        out.mine = ALL_SLOTS;
        out.onMine = (slot) => act({ type: 'keep', slot });
        out.buttons.push(button(power ? 'Play it for its power' : 'Play it to the stack', () => act({ type: 'discard' }), 'primary'));
      } else {
        out.title = `${who}'s turn`;
        out.prompt = `${who} drew a card and is deciding what to do.`;
      }
    } else if (view.phase === 'window') {
      windowControls(out, me);
    } else if (view.phase === 'power') {
      powerControls(out, myTurn, who);
    } else if (isOver()) {
      out.tone = 'wait';
      out.title = view.phase === 'matchEnd' ? 'Game over' : 'Round over';
      out.prompt = resultHeadline();
    }

    // Anyone who was away for the start of the round can still take their free look.
    if (!isOver() && view.me.looking) {
      out.buttons.push(button('Hide my cards', () => act({ type: 'hide' })));
    } else if (!isOver() && view.me.looks === 0) {
      out.buttons.push(button('Look at my bottom cards', () => act({ type: 'peek' })));
    }
    return out;
  }

  function windowControls(out, me) {
    const win = view.window;
    const windowId = win.id;
    const held = cardCount(me);

    if (selection.claimId !== null) {
      const claimed = win.claimable.find((c) => c.id === selection.claimId);
      if (claimed) {
        claimControls(out, claimed, held, windowId);
        return;
      }
      selection = emptySelection();
    }

    const card = withArticle(win.rank);
    if (selection.matching) {
      out.tone = 'danger';
      out.title = `Throw away ${card}`;
      out.prompt = `Tap the card you think is ${card}. If you are wrong, you get +${PENALTY}.`;
      out.mine = ALL_SLOTS;
      out.onMine = (slot) => {
        selection = emptySelection();
        act({ type: 'match', windowId, slot });
        redraw();
      };
      out.buttons.push(button('Cancel', () => { selection = emptySelection(); redraw(); }));
      return;
    }

    // Cards do not respond to taps here until the player says they want to throw one
    // away. Otherwise a tap meant for something else, such as a power, costs points.
    const myPower = view.currentId === view.you ? view.pendingPower : null;
    out.tone = view.me.passed ? 'wait' : 'match';
    out.title = myPower ? `You played ${card}` : `Anyone have ${card}?`;
    if (myPower) {
      out.prompt = view.me.passed
        ? `Next you can ${POWER_HINTS[myPower]}. Waiting for the others to finish matching.`
        : `Next you can ${POWER_HINTS[myPower]}. First, anyone can throw away ${card}.`;
      if (!view.me.passed) {
        out.buttons.push(button('Use its power', () => act({ type: 'pass', windowId }), 'primary'));
      }
    } else {
      out.prompt = view.me.passed ? 'Waiting for the others.' : 'If you have one, you can throw it away.';
    }
    out.buttons.push(button(`Throw away ${card}`, () => {
      selection = { ...emptySelection(), matching: true };
      redraw();
    }));
    if (held >= 3) {
      for (const claimable of win.claimable) {
        out.buttons.push(button(`Claim the ${rankName(claimable.rank)}`, () => {
          selection = { ...emptySelection(), claimId: claimable.id };
          redraw();
        }));
      }
    }
    if (!view.me.passed && !myPower) {
      out.buttons.push(button('Pass', () => act({ type: 'pass', windowId }), 'primary'));
    }
  }

  function claimControls(out, claimed, held, windowId) {
    const needed = held === 4 ? 2 : 1;
    const name = rankName(claimed.rank);
    const { slots } = selection;
    const submit = (placeSlot) => {
      act({ type: 'claim', windowId, cardId: claimed.id, slots, placeSlot });
      selection = emptySelection();
      redraw();
    };

    out.tone = 'danger';
    out.title = `Claim the ${name}`;
    out.mine = ALL_SLOTS;
    out.onMine = (slot) => {
      const chosen = slots.includes(slot) ? slots.filter((s) => s !== slot) : [...slots, slot].slice(-needed);
      selection = { ...selection, slots: chosen };
      redraw();
    };
    if (slots.length < needed) {
      out.prompt = needed === 2
        ? `Tap two of your cards that add up to 9. A wrong claim costs +${PENALTY}.`
        : `Tap your 9. A wrong claim costs +${PENALTY}.`;
    } else if (needed === 2) {
      out.prompt = `Where should the ${name} go?`;
      for (const slot of slots) {
        out.buttons.push(button(`Put it ${SLOT_NAMES[slot]}`, () => submit(slot), 'primary'));
      }
    } else {
      out.prompt = `Swap this card for the ${name}? It must be a 9.`;
      out.buttons.push(button('Claim it', () => submit(slots[0]), 'primary'));
    }
    out.buttons.push(button('Cancel', () => { selection = emptySelection(); redraw(); }));
  }

  function powerControls(out, myTurn, who) {
    const { type, stage } = view.power;
    out.title = myTurn ? `Use your ${rankName(type)}` : `${who}'s turn`;
    if (!myTurn) {
      out.prompt = `${who} is using ${withArticle(type)}.`;
      return;
    }
    if (stage === 'look') {
      if (type === 'Q') {
        out.prompt = 'Compare the two cards. Do you want to swap them?';
        out.buttons.push(button('Swap them', () => act({ type: 'powerDone', swap: true }), 'primary'));
        out.buttons.push(button('Leave them', () => act({ type: 'powerDone', swap: false })));
      } else {
        out.prompt = 'Memorise the card.';
        out.buttons.push(button('Done', () => act({ type: 'powerDone' }), 'primary'));
      }
      return;
    }

    if (type === '7') {
      out.prompt = 'Tap one of your top cards to look at it.';
      out.mine = TOP_SLOTS;
      out.onMine = (slot) => act({ type: 'power', slot });
    } else if (type === '8') {
      out.prompt = "Tap another player's top card to look at it.";
      out.theirs = TOP_SLOTS;
      out.onTheirs = (targetId, slot) => act({ type: 'power', targetId, slot });
    } else {
      const purpose = type === 'J' ? 'swap without looking' : 'compare';
      out.mine = TOP_SLOTS;
      out.onMine = (slot) => { selection = { ...selection, slots: [slot] }; redraw(); };
      if (selection.slots.length === 0) {
        out.prompt = `First tap one of your top cards to ${purpose}.`;
      } else {
        out.prompt = "Now tap another player's top card.";
        out.theirs = TOP_SLOTS;
        out.onTheirs = (targetId, slot) => act({ type: 'power', mySlot: selection.slots[0], targetId, slot });
      }
    }
    out.buttons.push(button("Don't use it", () => act({ type: 'powerSkip' })));
  }

  // Seats and their card buttons are created once and then updated in place, so a
  // refresh arriving in the middle of a tap does not swallow the tap.
  function drawSeats(controls) {
    const ids = new Set(view.players.map((p) => p.id));
    for (const [id, seat] of seats) {
      if (!ids.has(id)) {
        seat.root.remove();
        seats.delete(id);
      }
    }
    const start = view.players.findIndex((p) => p.id === view.you);
    const ordered = view.players.map((_, i) => view.players[(start + i) % view.players.length]);
    for (const player of ordered) {
      const isMe = player.id === view.you;
      if (!seats.has(player.id)) {
        const seat = createSeat(player.id, isMe);
        seats.set(player.id, seat);
        $(isMe ? 'my-seat' : 'opponents').append(seat.root);
      }
      updateSeat(seats.get(player.id), player, isMe, controls);
    }
  }

  function createSeat(playerId, isMe) {
    const cards = ALL_SLOTS.map((slot) => {
      const node = el('button', { type: 'button', class: 'card' });
      node.addEventListener('click', () => onCardTap(playerId, slot));
      return node;
    });
    const name = el('span', { class: 'seat-name' });
    const info = el('span', { class: 'seat-info' });
    // Powers only work on top cards, so your own rows are labelled.
    const rowLabels = isMe
      ? el('div', { class: 'row-labels', 'aria-hidden': 'true' }, [el('span', {}, 'Top'), el('span', {}, 'Bottom')])
      : null;
    const root = el('div', { class: 'seat' }, [
      el('div', { class: 'seat-head' }, [name, info]),
      el('div', { class: 'seat-body' }, [rowLabels, el('div', { class: 'grid' }, cards)]),
    ]);
    return { root, name, info, cards };
  }

  function updateSeat(seat, player, isMe, controls) {
    seat.root.classList.toggle('is-me', isMe);
    seat.root.classList.toggle('is-current', player.id === view.currentId && view.phase !== 'peek');
    seat.root.classList.toggle('is-away', !player.connected);
    seat.name.textContent = isMe ? `${player.name} (you)` : player.name;
    const info = [`${player.total} pts`];
    if (player.penalty && !isOver()) info.push(`+${player.penalty}${isMe ? ' this round' : ''}`);
    if (!player.connected) info.push('away');
    else if (view.phase === 'peek' && player.ready) info.push('ready');
    seat.info.textContent = info.join(' \u00b7 ');

    const active = isMe ? controls.mine : controls.theirs;
    player.slots.forEach((slotInfo, slot) => {
      const node = seat.cards[slot];
      const tappable = Boolean(slotInfo) && active.includes(slot);
      const classes = ['card'];
      if (!slotInfo) classes.push('card-empty');
      else if (!slotInfo.card) classes.push('card-back');
      if (tappable) classes.push('is-active');
      if (isMe && selection.slots.includes(slot)) classes.push('is-selected');
      if (slotInfo?.mark) classes.push(`mark-${slotInfo.mark}`);
      drawFace(node, slotInfo?.card ?? null, classes);
      node.disabled = !tappable;
      const content = !slotInfo ? 'empty' : slotInfo.card ? cardText(slotInfo.card) : 'face down';
      node.setAttribute('aria-label', `${isMe ? 'Your' : `${player.name}'s`} ${SLOT_NAMES[slot]} card, ${content}`);
    });
  }

  function onCardTap(playerId, slot) {
    if (!view) return;
    const controls = getControls();
    if (playerId === view.you) {
      if (controls.mine.includes(slot)) controls.onMine(slot);
    } else if (controls.theirs.includes(slot)) {
      controls.onTheirs(playerId, slot);
    }
  }

  function drawCentre(controls) {
    $('deck').disabled = !controls.draw;
    $('deck').classList.toggle('is-active', controls.draw);
    $('deck-count').textContent = `${view.deckCount} left`;
    drawFace($('stack'), view.stackTop, ['card', 'stack', ...(view.stackTop ? [] : ['card-empty'])]);
    $('stack-label').textContent = 'Stack';
    $('stack').parentElement.classList.toggle('is-open', Boolean(view.window));
    $('drawn-pile').classList.toggle('is-visible', view.hasDrawn);
    drawFace($('drawn'), view.drawn, ['card', ...(view.drawn ? [] : ['card-back'])]);
    $('drawn-label').textContent = view.currentId === view.you ? 'You drew' : 'Drawn';
  }

  function drawStatus({ tone, title, prompt, buttons }) {
    $('status').dataset.tone = tone;
    if ($('prompt-title').textContent !== title) $('prompt-title').textContent = title;
    if ($('prompt').textContent !== prompt) $('prompt').textContent = prompt;
    buttonHandlers = buttons.map((b) => b.onClick);
    const signature = JSON.stringify(buttons.map((b) => [b.label, b.kind]));
    if (signature === actionsSignature) return;
    actionsSignature = signature;
    $('actions').replaceChildren(...buttons.map((b, i) => {
      const node = el('button', { type: 'button', class: `btn ${b.kind ? `btn-${b.kind}` : ''}` }, b.label);
      node.addEventListener('click', () => buttonHandlers[i]?.());
      return node;
    }));
  }

  function resultHeadline() {
    const { results } = view;
    if (!results) return '';
    const verb = results.auto ? 'ran out of cards (Auto-Baku)' : 'called Baku';
    return results.success
      ? `${results.callerName} ${verb} and had the lowest points.`
      : `${results.callerName} ${verb} but did not have the lowest points: +${FAILED_BAKU_PENALTY}.`;
  }

  function drawResults() {
    const panel = $('results');
    // The scores appear at the top of the page, which may be out of sight on a phone.
    if (panel.hidden && isOver()) window.scrollTo({ top: 0 });
    panel.hidden = !isOver();
    if (!isOver()) {
      panel.replaceChildren();
      return;
    }
    const isHost = view.hostId === view.you;
    const matchOver = view.phase === 'matchEnd';
    const present = new Set(view.players.map((p) => p.id));
    const rows = view.results.rows.filter((r) => present.has(r.playerId)).sort((a, b) => a.total - b.total);
    const best = rows[0]?.total;
    const winners = rows.filter((r) => r.total === best).map((r) => r.name);

    const heading = matchOver
      ? `${winners.join(' and ')} ${winners.length > 1 ? 'share the win' : 'wins'}!`
      : `Round ${view.round} scores`;
    const signed = (n) => (n > 0 ? `+${n}` : String(n));
    const body = rows.map((r) => el('tr', { class: r.playerId === view.you ? 'is-me' : '' }, [
      el('th', { scope: 'row' }, r.name),
      el('td', {}, String(r.cardPoints)),
      el('td', {}, r.penalty ? signed(r.penalty) : '-'),
      el('td', { title: r.reason ?? '' }, r.bonus ? signed(r.bonus) : '-'),
      el('td', {}, String(r.points)),
      el('td', { class: 'total' }, String(r.total)),
    ]));
    const notes = rows.filter((r) => r.reason).map((r) => el('li', {}, `${r.name}: ${r.reason} (+${r.bonus})`));

    const actions = [];
    if (isHost) {
      const type = matchOver ? 'newMatch' : 'nextRound';
      const deal = el('button', { type: 'button', class: 'btn btn-primary' }, matchOver ? 'Play again' : 'Deal next round');
      deal.disabled = view.players.length < MIN_PLAYERS;
      deal.addEventListener('click', () => act({ type }));
      actions.push(deal);
      for (const p of view.players.filter((q) => !q.connected)) {
        const remove = el('button', { type: 'button', class: 'btn' }, `Remove ${p.name}`);
        remove.addEventListener('click', () => act({ type: 'remove', targetId: p.id }));
        actions.push(remove);
      }
    }

    panel.replaceChildren(
      el('h2', {}, heading),
      el('div', { class: 'table-scroll' }, [el('table', { class: 'scores' }, [
        el('thead', {}, el('tr', {}, ['Player', 'Cards', 'Penalties', 'Baku', 'Round', 'Total']
          .map((t) => el('th', { scope: 'col' }, t)))),
        el('tbody', {}, body),
      ])]),
      notes.length ? el('ul', { class: 'score-notes' }, notes) : '',
      view.history.length > 1 ? historyTable(rows) : '',
      actions.length
        ? el('div', { class: 'actions' }, actions)
        : el('p', { class: 'hint' }, 'Waiting for the host to continue.'),
    );
  }

  function historyTable(rows) {
    return el('details', { class: 'history' }, [
      el('summary', {}, 'All rounds'),
      el('div', { class: 'table-scroll' }, [el('table', { class: 'scores' }, [
        el('thead', {}, el('tr', {}, [el('th', { scope: 'col' }, 'Round'),
          ...rows.map((r) => el('th', { scope: 'col' }, r.name))])),
        el('tbody', {}, view.history.map((h) => el('tr', {}, [
          el('th', { scope: 'row' }, String(h.round)),
          ...rows.map((r) => el('td', {}, String(h.points[r.playerId] ?? '-'))),
        ]))),
      ])]),
    ]);
  }

  function drawLog() {
    const newest = String(view.log.at(-1)?.seq ?? '');
    if ($('log').dataset.newest === newest) return;
    $('log').dataset.newest = newest;
    $('latest').textContent = view.log.at(-1)?.text ?? '';
    $('log').replaceChildren(...[...view.log].reverse().map((entry) => el('li', {}, entry.text)));
  }

  function updateTimer() {
    let left = null;
    let total = 1;
    if (view?.window) [left, total] = [view.window.leftMs, view.config.windowMs];
    else if (view?.me?.looking) [left, total] = [view.me.lookLeftMs, START_LOOK_MS];
    else if (view?.power?.leftMs != null) [left, total] = [view.power.leftMs, POWER_LOOK_MS];
    $('timer').classList.toggle('is-visible', left !== null);
    if (left === null) return;
    const remaining = Math.max(0, left - (performance.now() - receivedAt));
    $('timer-bar').style.width = `${Math.min(100, (remaining / total) * 100)}%`;
  }
  setInterval(updateTimer, 100);

  // -------------------------------------------------------------- wiring

  $('home-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const code = $('code').value.trim().toUpperCase();
    if (!code) {
      setHomeError('Enter a room code, or create a new game.');
      return;
    }
    callbacks.onJoin($('name').value, code);
  });
  $('create').addEventListener('click', () => {
    if ($('name').reportValidity()) callbacks.onCreate($('name').value);
  });
  $('start').addEventListener('click', () => callbacks.onStart());
  $('leave').addEventListener('click', () => callbacks.onLeave());
  $('copy-link').addEventListener('click', () => callbacks.onCopyLink());
  for (const id of ['cfg-rounds', 'cfg-jokers', 'cfg-window']) {
    $(id).addEventListener('change', () => callbacks.onConfig({
      rounds: $('cfg-rounds').value,
      jokers: $('cfg-jokers').value,
      windowMs: Number($('cfg-window').value) * 1000,
    }));
  }
  $('deck').addEventListener('click', () => act({ type: 'draw' }));
  $('rules-open').addEventListener('click', () => $('rules').showModal());
  $('baku').addEventListener('click', () => {
    const early = view.lapsDone < 2 ? 'Fewer than 2 full rounds of turns have been played. ' : '';
    $('baku-warning').textContent =
      `${early}Everyone's cards will be revealed. If you do not have the lowest points, you get +${FAILED_BAKU_PENALTY}.`;
    $('baku-dialog').returnValue = '';
    $('baku-dialog').showModal();
  });
  $('baku-dialog').addEventListener('close', () => {
    if ($('baku-dialog').returnValue === 'confirm') act({ type: 'baku' });
  });

  return { showScreen, renderLobby, renderGame, toast, setConnection, setHomeError, setBusy };
}

// ---------------------------------------------------------------- helpers

const POWER_HINTS = {
  7: 'look at one of your top cards',
  8: "look at another player's top card",
  J: 'swap top cards without looking',
  Q: 'compare and swap top cards',
};

function emptySelection() {
  return { matching: false, claimId: null, slots: [] };
}

function withArticle(rank) {
  return `${rank === 'A' || rank === '8' ? 'an' : 'a'} ${rankName(rank)}`;
}

function button(label, onClick, kind = '') {
  return { label, onClick, kind };
}

function cardText(card) {
  return card.rank === JOKER ? 'a Joker' : `${withArticle(card.rank)} of ${SUIT_NAMES[card.suit]}`;
}

function drawFace(node, card, classes) {
  if (card && (card.suit === 'H' || card.suit === 'D')) classes.push('is-red');
  if (card?.rank === JOKER) classes.push('is-joker');
  const className = classes.join(' ');
  if (node.className !== className) node.className = className;
  const face = card ? `${card.rank}|${card.suit}` : '';
  if (node.dataset.face === face) return;
  node.dataset.face = face;
  if (!card) {
    node.replaceChildren();
    return;
  }
  const [rank, suit] = card.rank === JOKER ? ['\u2605', 'Joker'] : [card.rank, SUIT_SYMBOLS[card.suit]];
  const corner = card.rank === JOKER ? '\u2605' : `${rank}${suit}`;
  node.replaceChildren(
    el('span', { class: 'corner corner-start' }, corner),
    el('span', { class: 'rank' }, rank),
    el('span', { class: 'suit' }, suit),
    el('span', { class: 'corner corner-end' }, corner),
  );
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    node.animate([{ transform: 'rotateY(90deg)' }, { transform: 'none' }], { duration: 220, easing: 'ease-out' });
  }
}

// Text always goes in as text nodes, so player names cannot inject markup.
function el(tag, attributes = {}, children = []) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  for (const child of [children].flat()) {
    if (child !== null && child !== undefined && child !== '') node.append(child);
  }
  return node;
}
