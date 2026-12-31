// Rendering and input. Knows nothing about networking: it is given views to draw
// and reports what the player wants to do through the callbacks.

import {
  BOTTOM_SLOTS, FAILED_BAKU_PENALTY, JOKER, MAX_PLAYERS, MIN_PLAYERS, PENALTY, TOP_SLOTS, isNegative, rankName,
} from './engine.js';
import { cardFace, preloadCards } from './cards.js';
import { createMotion } from './motion.js';

const SUIT_NAMES = { S: 'spades', H: 'hearts', D: 'diamonds', C: 'clubs' };
const SLOT_NAMES = ['top left', 'top right', 'bottom left', 'bottom right'];
const ALL_SLOTS = [0, 1, 2, 3];
// Nobody reacts to a new top card this quickly, so a tap this soon was aimed at the old one.
const REACTION_MS = 300;
// For the same reason, a throw tapped this soon after the top card is covered still goes to the old one.
const LAST_TAP_MS = 250;
// Stops a double tap from being sent twice while waiting for the host's answer.
const RESEND_MS = 400;
// How long the result of a swap stays on show.
const NOTICE_MS = 3000;

const $ = (id) => document.getElementById(id);

export function createUI(callbacks) {
  let view = null;
  let topSeenAt = 0;
  let lockedUntil = 0;
  let stepKey = '';
  let selection = emptySelection();
  let lastChance = null; // the throw that was ready when the top card changed
  let actionsSignature = '';
  let buttonHandlers = [];
  let toastTimer = null;
  let notice = null; // { text, tone, until }
  let drawReadyAt = 0;
  let deckWait = null;
  const seats = new Map();
  const motion = createMotion($('motion'));

  function act(action) {
    if (performance.now() < lockedUntil) return;
    lockedUntil = performance.now() + RESEND_MS;
    callbacks.onAction(action);
  }

  // -------------------------------------------------------------- screens

  function showScreen(name) {
    for (const id of ['home', 'lobby', 'table']) $(`screen-${id}`).hidden = id !== name;
    $('leave').hidden = name === 'home';
    if (name !== 'table') {
      view = null;
      notice = null;
      motion.clear();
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
    preloadCards();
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
    const enough = lobby.players.length >= MIN_PLAYERS;
    $('start').hidden = !isHost;
    $('start').disabled = !enough;
    $('lobby-hint').textContent = !enough
      ? 'Share the invite link. You need at least 2 players.'
      : isHost ? 'Start when everyone is here. The game runs on your screen: if you switch apps to share the link, come back here.'
        : 'Waiting for the host to start.';
  }

  function setValue(id, value) {
    if (document.activeElement !== $(id)) $(id).value = value;
  }

  // -------------------------------------------------------------- table

  function renderGame(nextView) {
    const penaltyBefore = view?.round === nextView.round ? mySeat().penalty : 0;
    if (view?.top?.id !== nextView.top?.id) {
      topSeenAt = performance.now();
      lastChance = selection.slots.length && view.round === nextView.round ? selection : null;
      if (lastChance) setTimeout(redraw, LAST_TAP_MS + 10);
    }
    const before = view;
    view = nextView;
    lockedUntil = 0;
    updateDeckWait();
    const penalty = mySeat().penalty - penaltyBefore;
    if (penalty > 0 && view.phase !== 'peek' && !isOver()) toast(`Wrong card: +${penalty}`);

    // Put a chosen card back down if the situation it was chosen for has changed.
    const key = view.currentId === view.you ? `${view.round}|${view.phase}|${view.power?.stage}` : String(view.round);
    const slots = mySeat().slots;
    const stale = selection.topId !== view.top?.id
      || selection.slots.some((slot, i) => slots[slot]?.rev !== selection.revs[i]);
    if (key !== stepKey || stale || isOver()) selection = emptySelection();
    stepKey = key;

    const moves = before?.round === view.round && !isOver()
      ? view.moves.filter((m) => m.seq > (before.moves.at(-1)?.seq ?? 0)) : [];
    if (!moves.length && before?.round !== view.round) notice = null;
    moves.forEach(announce);
    redraw();
    // After a dropped connection there may be several to catch up on. Those are not replayed.
    if (moves.length <= 3) for (const move of moves) animate(move, before);
  }

  // The next player has to wait a moment before drawing. The pile shows how long is left.
  function updateDeckWait() {
    const readyAt = performance.now() + view.drawIn;
    if (view.drawIn === 0) {
      if (view.phase !== 'turn') deckWait?.cancel();
      return;
    }
    if (Math.abs(readyAt - drawReadyAt) < 150) return; // the same wait, reported again
    drawReadyAt = readyAt;
    deckWait?.cancel();
    deckWait = $('deck-wait').animate([{ transform: 'scaleY(1)' }, { transform: 'scaleY(0)' }], { duration: view.drawIn });
    setTimeout(redraw, view.drawIn + 20);
  }

  // Tells everyone how a power card ended.
  function announce({ kind, playerId, places, power }) {
    const who = playerId === view.you ? 'You' : nameOf(playerId);
    let text;
    if (kind === 'swap') {
      const other = places[1].playerId;
      text = `${who} swapped cards with ${other === view.you ? 'you' : nameOf(other)}`;
    } else if (kind === 'noSwap') text = `No swap: ${who === 'You' ? 'you' : who} left both cards in place`;
    else if (kind === 'skip') text = `${who} did not use the ${rankName(power)}`;
    else return;
    notice = { text, tone: kind === 'swap' ? 'swap' : 'stay', until: performance.now() + NOTICE_MS };
    setTimeout(redraw, NOTICE_MS + 20);
  }

  // Shows where the cards went. before is the table as it was, which is how this player
  // may know a card that everyone else sees face down.
  function animate({ kind, playerId, slots = [], cards = [], claimed, places = [] }, before) {
    const spot = (id, slot) => seats.get(id).cards[slot];
    const known = (id, slot) => before.players.find((p) => p.id === id)?.slots[slot]?.card ?? null;
    const [deck, stack, drawn] = [$('deck'), $('stack'), $('drawn')];

    if (kind === 'draw') {
      motion.fly(deck, drawn, { duration: 260 });
      motion.hide(drawn, 260);
    } else if (kind === 'play') {
      motion.cover(stack, before.stackTop, 400);
      motion.fly(drawn, stack, { card: cards[0], duration: 400 });
    } else if (kind === 'keep') {
      // First the old card leaves, face up, and then the new one takes its place.
      const place = spot(playerId, slots[0]);
      motion.cover(stack, before.stackTop, 650);
      motion.hide(place, 1000);
      motion.fly(drawn, place, { card: before.drawn, duration: 600, delay: 400, tone: 'new' });
      motion.fly(place, stack, { card: cards[0], duration: 650 });
    } else if (kind === 'match' || kind === 'claim') {
      motion.cover(stack, before.stackTop, 550);
      if (claimed) {
        motion.hide(spot(playerId, slots[0]), 1050);
        motion.fly(stack, spot(playerId, slots[0]), { card: claimed, duration: 600, delay: 450, tone: 'new' });
      }
      slots.forEach((slot, i) => motion.fly(spot(playerId, slot), stack, { card: cards[i] }));
    } else if (kind === 'swap') {
      const [a, b] = places;
      const [first, second] = [spot(a.playerId, a.slot), spot(b.playerId, b.slot)];
      const options = { duration: 1200, bend: 34, tone: 'swap' };
      motion.hide(first, 1200);
      motion.hide(second, 1200);
      motion.fly(first, second, { ...options, card: known(a.playerId, a.slot) });
      motion.fly(second, first, { ...options, card: known(b.playerId, b.slot) });
    } else if (kind === 'noSwap') {
      motion.turnBack(...places.map((p) => spot(p.playerId, p.slot)), 1200);
    }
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
    $('bottom-bar').hidden = isOver();
    $('baku').disabled = view.phase !== 'turn' && view.phase !== 'drawn';
  }

  const isOver = () => view.phase === 'roundEnd' || view.phase === 'matchEnd';
  const mySeat = () => view.players.find((p) => p.id === view.you);
  const nameOf = (id) => view.players.find((p) => p.id === id)?.name ?? '';
  // An Ace or Joker on top can be claimed by anyone with 3 or 4 cards.
  const canClaim = () => Boolean(view.top) && isNegative(view.top) && [3, 4].includes(cardCount(mySeat()))
    && !isOver() && !(view.phase === 'drawn' && view.currentId === view.you);
  const cardCount = (player) => player.slots.filter(Boolean).length;

  // Works out what each tap does now. Everything is played by tapping cards: the pile to
  // draw, the stack to play or throw, your own cards to replace or choose. glow and
  // theirsGlow list the slots to highlight. The prompt is one short line that only
  // changes when there is something for this player to do.
  function getControls() {
    const me = mySeat();
    const myTurn = view.currentId === view.you;
    const out = {
      prompt: '', tone: '', buttons: [], glow: [], onMine: null, theirsGlow: [], onTheirs: null, onDeck: null, onStack: null,
    };

    if (isOver()) {
      out.prompt = resultHeadline();
      return out;
    }
    if (view.phase === 'peek') {
      peekControls(out, me);
      return out;
    }

    const canDraw = myTurn && view.phase === 'turn' && performance.now() >= drawReadyAt;
    out.prompt = myTurn ? 'Your turn' : `${nameOf(view.currentId)}'s turn`;
    if (!myTurn && view.phase === 'power') Object.assign(out, { prompt: describePower(), tone: 'power' });
    else if (notice && performance.now() < notice.until && !canDraw) Object.assign(out, { prompt: notice.text, tone: notice.tone });
    if (canClaim()) {
      const needed = cardCount(me) === 4 ? 2 : 1;
      const claim = `claim the ${rankName(view.top.rank)}: tap ${needed === 2 ? 'two cards that make 9' : 'a 9'}`;
      const chosen = selection.slots.length;
      out.tone = 'claim';
      if (chosen === needed) out.prompt = 'Now tap the stack to claim';
      else if (chosen) out.prompt = 'Now tap the second card';
      else out.prompt = canDraw ? `Your turn, or ${claim}` : `C${claim.slice(1)}`;
    }
    // Whoever's turn it is, you can choose a card and then tap the stack to throw it.
    if (view.top) out.onMine = choose;
    if (selection.slots.length) out.onStack = () => throwCards(selection);
    else if (lastChance && performance.now() - topSeenAt < LAST_TAP_MS) out.onStack = () => throwCards(lastChance);

    if (canDraw) {
      out.onDeck = () => act({ type: 'draw' });
    } else if (myTurn && view.phase === 'drawn') {
      Object.assign(out, { prompt: 'Keep it or play it', tone: '' });
      out.glow = ALL_SLOTS;
      out.onMine = (slot) => act({ type: 'keep', slot });
      out.onStack = () => act({ type: 'discard' });
    } else if (myTurn && view.phase === 'power') {
      powerControls(out);
    }

    // Anyone who was away for the start of the round can still take their free look.
    if (view.me.looking) out.buttons.push(button('Hide my cards', () => act({ type: 'hide' }), 'primary'));
    else if (view.me.looks === 0) out.buttons.push(button('Look at my bottom cards', () => act({ type: 'peek' })));
    return out;
  }

  function peekControls(out, me) {
    if (view.me.looking) {
      out.prompt = 'Remember these, then tap to hide';
      out.glow = BOTTOM_SLOTS;
      out.onMine = () => act({ type: 'ready' });
    } else if (view.me.looks === 0) {
      out.prompt = 'Tap your bottom cards to look';
      out.glow = BOTTOM_SLOTS;
      out.onMine = (slot) => { if (BOTTOM_SLOTS.includes(slot)) act({ type: 'peek' }); };
    } else {
      const waiting = view.players.filter((p) => !p.ready && p.connected).map((p) => p.name);
      out.prompt = me.ready ? `Waiting for ${waiting.join(', ')}` : 'Ready?';
      if (!me.ready) out.buttons.push(button('Ready', () => act({ type: 'ready' }), 'primary'));
      out.buttons.push(button(`Look again (+${PENALTY})`, () => act({ type: 'peek' })));
    }
  }

  function choose(slot) {
    if (performance.now() - topSeenAt < REACTION_MS) return;
    const me = mySeat();
    // Only a claim uses two cards: an Ace or Joker on top, and a full hand.
    const most = isNegative(view.top) && cardCount(me) === 4 ? 2 : 1;
    const slots = selection.slots.includes(slot)
      ? selection.slots.filter((s) => s !== slot)
      : [...selection.slots, slot].slice(-most);
    selection = { topId: view.top.id, slots, revs: slots.map((s) => me.slots[s].rev) };
    redraw();
  }

  function throwCards(chosen) {
    selection = emptySelection();
    lastChance = null;
    act({ type: 'throw', ...chosen });
    redraw();
  }

  const lastLook = () => (view.power?.stage === 'look' ? view.moves.findLast((m) => m.kind === 'look')?.places ?? [] : []);

  // What everyone else reads while a power card is being used.
  function describePower() {
    const { type, playerId } = view.power;
    const using = `${nameOf(playerId)} is using ${withArticle(type)}`;
    const [place] = lastLook();
    if (!place) {
      return `${using} ${{ 7: 'to see their own card', 8: "to see someone's card", J: 'to blind swap', Q: 'to compare two cards' }[type]}`;
    }
    if (type === 'Q') return `${using}: swap these two cards?`;
    const whose = { [playerId]: 'their own', [view.you]: 'your' }[place.playerId] ?? `${nameOf(place.playerId)}'s`;
    return `${using} on ${whose} ${SLOT_NAMES[place.slot]} card`;
  }

  function powerControls(out) {
    out.tone = '';
    const { type, stage } = view.power;
    const done = (swap) => act({ type: 'powerDone', swap });
    if (stage === 'look') {
      if (type === 'Q') {
        out.prompt = 'Swap them?';
        out.buttons.push(button('Swap', () => done(true), 'primary'), button('Leave', () => done(false)));
      } else {
        out.prompt = 'Remember it';
        out.buttons.push(button('Done', () => done(false), 'primary'));
        if (type === '7') out.onMine = () => done(false);
        else out.onTheirs = () => done(false);
      }
      return;
    }

    if (type === '7') {
      out.prompt = 'Look at one of your top cards';
      out.glow = TOP_SLOTS;
      out.onMine = (slot) => (TOP_SLOTS.includes(slot) ? act({ type: 'power', slot }) : choose(slot));
    } else if (type === '8') {
      out.prompt = "Look at someone's top card";
      out.theirsGlow = TOP_SLOTS;
      out.onTheirs = (targetId, slot) => act({ type: 'power', targetId, slot });
    } else {
      const verb = type === 'J' ? 'Blind swap' : 'Compare';
      const [mySlot] = selection.slots;
      if (TOP_SLOTS.includes(mySlot)) {
        out.prompt = `${verb}: now someone else's top card`;
        out.theirsGlow = TOP_SLOTS;
        out.onTheirs = (targetId, slot) => act({ type: 'power', mySlot, targetId, slot });
      } else {
        out.prompt = `${verb}: pick your top card`;
        out.glow = TOP_SLOTS;
      }
    }
    out.buttons.push(button('Skip', () => act({ type: 'powerSkip' })));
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
    seat.root.classList.toggle('is-power', player.id === view.power?.playerId);
    seat.root.classList.toggle('is-away', !player.connected);
    seat.name.textContent = isMe ? `${player.name} (you)` : player.name;
    const info = [`${player.total} pts`];
    if (player.penalty && !isOver()) info.push(`+${player.penalty}`);
    if (!player.connected) info.push('away');
    else if (view.phase === 'peek' && player.ready) info.push('ready');
    seat.info.textContent = info.join(' \u00b7 ');

    const glow = isMe ? controls.glow : controls.theirsGlow;
    const canTap = Boolean(isMe ? controls.onMine : controls.onTheirs);
    const looks = lastLook().filter((p) => p.playerId === player.id).map((p) => p.slot);
    player.slots.forEach((slotInfo, slot) => {
      const node = seat.cards[slot];
      const tappable = Boolean(slotInfo) && canTap && (isMe || TOP_SLOTS.includes(slot));
      const classes = ['card'];
      if (!slotInfo) classes.push('card-empty');
      else if (!slotInfo.card) classes.push('card-back');
      if (slotInfo && glow.includes(slot)) classes.push('is-active');
      if (isMe && selection.slots.includes(slot)) classes.push('is-selected');
      if (looks.includes(slot)) classes.push('mark-looked');
      else if (slotInfo?.mark) classes.push(`mark-${slotInfo.mark}`);
      drawFace(node, slotInfo?.card ?? null, classes, !isMe);
      node.disabled = !tappable;
      const content = !slotInfo ? 'empty' : slotInfo.card ? cardText(slotInfo.card) : 'face down';
      node.setAttribute('aria-label', `${isMe ? 'Your' : `${player.name}'s`} ${SLOT_NAMES[slot]} card, ${content}`);
      node.setAttribute('aria-pressed', String(isMe && selection.slots.includes(slot)));
    });
  }

  function onCardTap(playerId, slot) {
    if (!view) return;
    const controls = getControls();
    if (playerId === view.you) controls.onMine?.(slot);
    else controls.onTheirs?.(playerId, slot);
  }

  function drawCentre({ onDeck, onStack }) {
    $('deck').disabled = !onDeck;
    $('deck').classList.toggle('is-active', Boolean(onDeck));
    $('deck-count').textContent = `${view.deckCount} left`;

    drawFace($('stack'), view.stackTop, [
      'card', 'stack', ...(view.stackTop ? [] : ['card-empty']), ...(onStack ? ['is-active'] : []), ...(canClaim() ? ['can-claim'] : []),
    ]);
    $('stack').disabled = !onStack;
    $('stack').setAttribute('aria-label', `Stack, ${view.stackTop ? `${cardText(view.stackTop)} on top` : 'empty'}`);
    $('stack-label').textContent = selection.slots.length ? 'Throw here' : canClaim() ? 'Claim it?' : 'Stack';

    $('drawn-pile').classList.toggle('is-visible', view.hasDrawn);
    drawFace($('drawn'), view.drawn, ['card', ...(view.drawn ? [] : ['card-back'])]);
    $('drawn-label').textContent = view.drawn ? POWER_LABELS[view.drawn.rank] ?? 'You drew' : 'Drawn';
  }

  function drawStatus({ prompt, tone, buttons }) {
    if ($('prompt').textContent !== prompt) $('prompt').textContent = prompt;
    $('prompt').className = ['prompt', tone ? `tone-${tone}` : view.currentId === view.you && 'is-mine'].filter(Boolean).join(' ');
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
    $('log').replaceChildren(...[...view.log].reverse().map((entry) => el('li', {}, entry.text)));
  }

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
  for (const id of ['cfg-rounds', 'cfg-jokers']) {
    $(id).addEventListener('change', () => callbacks.onConfig({
      rounds: $('cfg-rounds').value,
      jokers: $('cfg-jokers').value,
    }));
  }
  $('deck').addEventListener('click', () => { if (view) getControls().onDeck?.(); });
  $('stack').addEventListener('click', () => { if (view) getControls().onStack?.(); });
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

// Shown under the drawn card. The power only happens if the card is played, not kept.
const POWER_LABELS = { 7: 'See your own', 8: "See another's", J: 'Blind swap', Q: 'Compare' };

function emptySelection() {
  return { topId: undefined, slots: [], revs: [] };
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

function drawFace(node, card, classes, small = false) {
  if (card && (card.suit === 'H' || card.suit === 'D')) classes.push('is-red');
  const className = classes.join(' ');
  if (node.className !== className) node.className = className;
  const face = card ? `${card.rank}|${card.suit}` : '';
  if (node.dataset.face === face) return;
  node.dataset.face = face;
  if (!card) {
    node.replaceChildren();
    return;
  }
  node.replaceChildren(cardFace(card, small));
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    node.animate([{ transform: 'rotateY(90deg)' }, { transform: 'none' }], { duration: 140, easing: 'ease-out' });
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
