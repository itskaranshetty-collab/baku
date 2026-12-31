// Startup: joins the UI to a host or guest session and remembers who you are.

import { createUI } from './ui.js';
import { GuestSession, HostSession, isValidCode } from './net.js';
import { updateIfOutdated } from './update.js';

const NAME_KEY = 'baku.name';
const TOKEN_KEY = 'baku.token'; // this browser's place in its latest room, for rejoining after closing a tab
const TAB_KEY = 'baku.session'; // this tab's place, for rejoining after a refresh
const HOST_KEY = 'baku.hosting'; // the whole game, if this tab is the host, for the same reason
const UPDATED_KEY = 'baku.justUpdated';

let session = null;
let started = false;

const ui = createUI({
  onAction: (action) => session?.send(action),
  onCreate: (name) => open(name, () => HostSession.create(name, handlers)),
  onJoin: (name, code) => join(name, code),
  onStart: () => session?.start?.(),
  onConfig: (config) => session?.setConfig?.(config),
  onLeave: leave,
  onCopyLink: copyLink,
});

const handlers = {
  onLobby(lobby, youId) {
    setRoomInUrl(lobby.code);
    ui.showScreen('lobby');
    ui.renderLobby(lobby, youId);
  },
  onView(view) {
    if (!started) ui.showScreen('table');
    started = true;
    ui.renderGame(view);
  },
  onReject: (message) => ui.toast(message),
  onStatus: (message) => ui.setConnection(message),
  onSave: (snapshot) => save(sessionStorage, HOST_KEY, snapshot),
  onIdentity(code, token) {
    save(sessionStorage, TAB_KEY, { code, token });
    save(localStorage, TOKEN_KEY, { code, token });
  },
  onClosed(message) {
    goHome();
    ui.setHomeError(message);
  },
};

async function open(name, connect) {
  save(localStorage, NAME_KEY, name.trim());
  ui.setHomeError(null);
  ui.setConnection('Connecting...');
  ui.setBusy(true);
  try {
    save(sessionStorage, UPDATED_KEY, true);
    if (await updateIfOutdated()) return;
    sessionStorage.removeItem(UPDATED_KEY);
    session = await connect();
    keepScreenOn();
  } catch (error) {
    goHome();
    ui.setHomeError(error.message);
  } finally {
    ui.setConnection(null);
    ui.setBusy(false);
  }
}

function join(name, code) {
  if (!isValidCode(code)) {
    ui.setHomeError('Room codes are 5 letters and numbers, for example K7MPX.');
    return;
  }
  setRoomInUrl(code);
  open(name, () => GuestSession.join(name, code, savedIdentity(code), handlers));
}

function savedIdentity(code) {
  const tab = load(sessionStorage, TAB_KEY);
  if (tab?.code === code) return { token: tab.token, sameTab: true };
  const browser = load(localStorage, TOKEN_KEY);
  if (browser?.code === code) return { token: browser.token, sameTab: false };
  return null;
}

function leave() {
  const question = session?.isHost
    ? 'You are the host, so leaving ends the game for everyone. Leave?'
    : 'Leave this game?';
  if (!window.confirm(question)) return;
  session?.leave();
  goHome();
}

function goHome() {
  session = null;
  started = false;
  sessionStorage.removeItem(TAB_KEY);
  sessionStorage.removeItem(HOST_KEY);
  setRoomInUrl(null);
  ui.setConnection(null);
  ui.showScreen('home');
  document.getElementById('topbar-info').textContent = '';
}

async function copyLink() {
  try {
    await navigator.clipboard.writeText(location.href);
    ui.toast('Invite link copied.');
  } catch {
    window.prompt('Copy this link:', location.href);
  }
}

// The game runs in the host's page, so it stops if the host's phone locks itself.
async function keepScreenOn() {
  if (!session || document.visibilityState !== 'visible') return;
  try { await navigator.wakeLock?.request('screen'); } catch { /* not allowed, for example on low battery */ }
}

function setRoomInUrl(code) {
  const url = new URL(location.href);
  url.hash = code ? `room=${code}` : '';
  history.replaceState(null, '', url);
}

function roomFromUrl() {
  const code = new URLSearchParams(location.hash.slice(1)).get('room')?.toUpperCase() ?? '';
  return isValidCode(code) ? code : '';
}

function save(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch { /* storage may be blocked */ }
}

function load(storage, key) {
  try { return JSON.parse(storage.getItem(key)); } catch { return null; }
}

document.addEventListener('visibilitychange', keepScreenOn);

// An invite link opened in a tab that already shows Baku only changes the address.
window.addEventListener('hashchange', () => {
  if (!session && roomFromUrl()) document.getElementById('code').value = roomFromUrl();
});

window.addEventListener('beforeunload', (event) => {
  if (session?.isHost && session.hasGuests) event.preventDefault();
});

const savedName = load(localStorage, NAME_KEY) ?? '';
const room = roomFromUrl();
document.getElementById('name').value = savedName;
document.getElementById('code').value = room;
ui.showScreen('home');
if (load(sessionStorage, UPDATED_KEY)) {
  sessionStorage.removeItem(UPDATED_KEY);
  ui.toast('Baku has been updated. Please try again.');
}
// A refresh in the middle of a game goes straight back to the table.
const hosting = load(sessionStorage, HOST_KEY);
if (room && hosting?.code === room) {
  open(savedName, () => HostSession.resume(hosting, handlers));
} else if (room && load(sessionStorage, TAB_KEY)?.code === room) {
  join(savedName, room);
}
