// Peer-to-peer sessions. The host's browser owns the game; guests send actions
// and receive only their own view. Both session types share one interface:
//   send(action), leave(), and the handlers passed in:
//   onLobby(lobby, youId), onView(view), onReject(message), onStatus(message|null), onClosed(message)
// The host also reports onSave(snapshot), which HostSession.resume can pick up after a refresh.

import {
  applyAction, createGame, normaliseConfig, setConnected, tick, viewFor, DEFAULT_CONFIG, MAX_PLAYERS,
} from './engine.js';

// Raise this when the messages change. The host turns away players on another version and tells
// them to refresh. The prefix must stay the same, or they would only see "no game found".
const PROTOCOL = 3;
const ID_PREFIX = 'baku-card-game-v3-';
// No letters or digits that are easily confused when read aloud.
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 5;
const TICK_MS = 200;
const PING_MS = 3000;
const SILENCE_MS = 12000;
const CONNECT_TIMEOUT_MS = 15000;
const RETRY_MS = 3000;
const GIVE_UP_MS = 180000;
// How long to keep looking for a game: the host may be in another app, sending the invite.
const FIND_MS = 30000;
const REOPEN_MS = 120000;
// How long a refreshed host waits for the others to come back to the waiting room.
const LOBBY_RETURN_MS = 45000;

export function isValidCode(code) {
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_LETTERS.includes(c));
}

export function cleanName(name) {
  return String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 16) || 'Player';
}

function randomText(length, letters) {
  const bytes = crypto.getRandomValues(new Uint32Array(length));
  return Array.from(bytes, (n) => letters[n % letters.length]).join('');
}

const newCode = () => randomText(CODE_LENGTH, CODE_LETTERS);
const newToken = () => randomText(24, 'abcdefghijklmnopqrstuvwxyz0123456789');

// How browsers find a direct route to each other. There is no relay (TURN) server: the ones
// PeerJS lists by default no longer exist. Two strict networks may therefore fail to connect.
const PEER_CONFIG = {
  iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }],
};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// token proves to the introduction service that a returning host owns the room code.
function openPeer(id, token) {
  return new Promise((resolve, reject) => {
    const peer = id ? new window.Peer(id, { token, config: PEER_CONFIG }) : new window.Peer({ config: PEER_CONFIG });
    const timer = setTimeout(() => finish(new Error('timeout')), CONNECT_TIMEOUT_MS);
    const finish = (error) => {
      clearTimeout(timer);
      peer.off('open', onOpen);
      peer.off('error', finish);
      if (error) {
        peer.destroy();
        reject(error);
      } else {
        resolve(peer);
      }
    };
    const onOpen = () => finish(null);
    peer.on('open', onOpen);
    peer.on('error', finish);
  });
}

function describeError(error) {
  switch (error?.type) {
    case 'peer-unavailable': return 'No game found with that code. Check the code, and ask the host to have Baku open on their screen.';
    case 'browser-incompatible': return 'This browser does not support peer-to-peer connections.';
    default: return 'Could not connect to the host. Try again, or switch between Wi-Fi and mobile data. Some work networks and VPNs block this.';
  }
}

// ---------------------------------------------------------------- host

export class HostSession {
  static async create(name, handlers) {
    for (let attempt = 0; ; attempt++) {
      const code = newCode();
      const peerToken = newToken();
      try {
        const peer = await openPeer(ID_PREFIX + code, peerToken);
        const host = { id: 'p1', name: cleanName(name), token: null };
        return new HostSession(peer, { code, peerToken, nextId: 2, config: DEFAULT_CONFIG, members: [host], game: null }, handlers);
      } catch (error) {
        if (error.type !== 'unavailable-id' || attempt >= 4) throw new Error(describeError(error));
      }
    }
  }

  // Reopens a room after the host's page was reloaded. The others reconnect by themselves.
  static async resume(saved, handlers) {
    const deadline = Date.now() + REOPEN_MS;
    for (;;) {
      try {
        return new HostSession(await openPeer(ID_PREFIX + saved.code, saved.peerToken), saved, handlers);
      } catch (error) {
        if (Date.now() > deadline) throw new Error(describeError(error));
        await pause(2000);
      }
    }
  }

  constructor(peer, saved, handlers) {
    this.peer = peer;
    this.peerToken = saved.peerToken;
    this.code = saved.code;
    this.handlers = handlers;
    this.youId = 'p1';
    this.nextId = saved.nextId;
    this.config = { ...saved.config };
    this.members = saved.members.map((m) => ({ ...m, conn: null, lastSeen: Date.now() }));
    this.game = saved.game;
    for (const m of this.members) if (this.game && m.id !== this.youId) this.game = setConnected(this.game, m.id, false);
    this.stopped = false;

    peer.on('connection', (conn) => this.#accept(conn));
    // Losing the introduction service only stops new joins, so reconnect quietly.
    peer.on('disconnected', () => {
      setTimeout(() => { if (!peer.destroyed && peer.disconnected) peer.reconnect(); }, 1000);
    });
    peer.on('error', (error) => console.warn('Peer error:', error.type));
    this.timer = setInterval(() => this.#onTick(), TICK_MS);

    // After a phone sleeps or changes network, the introduction service may have forgotten
    // this room without the page noticing, so register again. Games in progress carry on.
    let hiddenAt = 0;
    this.onVisible = () => {
      if (document.visibilityState === 'hidden') hiddenAt = Date.now();
      else if (Date.now() - hiddenAt > 3000) this.#register();
    };
    this.onOnline = () => this.#register();
    document.addEventListener('visibilitychange', this.onVisible);
    window.addEventListener('online', this.onOnline);

    if (this.game) this.#sendViews();
    else this.#sendLobby();
  }

  get isHost() { return true; }
  get hasGuests() { return this.members.some((m) => m.conn); }

  send(action) {
    this.#apply(this.youId, action);
  }

  setConfig(config) {
    if (this.game) return;
    this.config = normaliseConfig({ ...this.config, ...config });
    this.#sendLobby();
  }

  start() {
    if (this.game || this.members.length < 2) return;
    this.game = createGame({
      players: this.members.map(({ id, name }) => ({ id, name })),
      hostId: this.youId,
      config: this.config,
    });
    this.#sendViews();
  }

  #register() {
    if (this.stopped || this.peer.destroyed) return;
    if (!this.peer.disconnected) this.peer.disconnect();
    this.peer.reconnect();
  }

  #save() {
    const { code, peerToken, nextId, config, game } = this;
    this.handlers.onSave?.({ code, peerToken, nextId, config, game, members: this.members.map(({ id, name, token }) => ({ id, name, token })) });
  }

  leave() {
    this.stopped = true;
    clearInterval(this.timer);
    document.removeEventListener('visibilitychange', this.onVisible);
    window.removeEventListener('online', this.onOnline);
    for (const m of this.members) if (m.conn?.open) m.conn.send({ t: 'closed', message: 'The host ended the game.' });
    // Give the goodbye a moment to go out before the connections close.
    setTimeout(() => this.peer.destroy(), 300);
  }

  #accept(conn) {
    let member = null;
    conn.on('data', (message) => {
      if (this.stopped || !message || typeof message !== 'object') return;
      if (message.t === 'hello' && !member) {
        member = this.#join(conn, message);
      } else if (member && member.conn === conn) {
        member.lastSeen = Date.now();
        if (message.t === 'ping') conn.send({ t: 'pong' });
        else if (message.t === 'action') this.#apply(member.id, message.action);
        else if (message.t === 'bye') this.#drop(member);
      }
    });
    const lost = () => { if (member && member.conn === conn) this.#drop(member); };
    conn.on('close', lost);
    conn.on('error', lost);
  }

  #join(conn, { token, sameTab, name, protocol = 3 }) {
    const refuse = (message) => {
      conn.send({ t: 'closed', message });
      setTimeout(() => conn.close(), 500);
      return null;
    };
    if (protocol !== PROTOCOL) return refuse('You and the host have different versions of Baku. Both of you should refresh the page.');

    const known = typeof token === 'string' ? this.members.find((m) => m.token === token) : null;
    // A second tab in the same browser sends the same saved token. In the waiting
    // room, treat it as another player unless it is really the same tab reloading.
    if (known && (!known.conn || sameTab === true || this.game)) {
      const old = known.conn;
      Object.assign(known, { conn, lastSeen: Date.now() });
      if (old && old !== conn) old.close();
      if (this.game) this.game = setConnected(this.game, known.id, true);
      this.#welcome(known);
      return known;
    }

    if (this.game) return refuse('That game has already started.');
    if (this.members.length >= MAX_PLAYERS) return refuse('That game is full.');

    const member = {
      id: `p${this.nextId++}`, name: this.#uniqueName(cleanName(name)), token: newToken(), conn, lastSeen: Date.now(),
    };
    this.members.push(member);
    this.#welcome(member);
    return member;
  }

  #uniqueName(name) {
    const taken = new Set(this.members.map((m) => m.name.toLowerCase()));
    let candidate = name;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${name.slice(0, 14)} ${n}`;
    return candidate;
  }

  #welcome(member) {
    member.conn.send({ t: 'welcome', youId: member.id, token: member.token });
    if (this.game) this.#sendViews();
    else this.#sendLobby();
  }

  #drop(member) {
    // Guests disconnect in response to the host leaving; by then there is nothing to update.
    if (this.stopped) return;
    const { conn } = member;
    member.conn = null;
    conn?.close();
    if (this.game) {
      this.game = setConnected(this.game, member.id, false);
      this.#sendViews();
    } else {
      this.members = this.members.filter((m) => m !== member);
      this.#sendLobby();
    }
  }

  #apply(playerId, action) {
    if (!this.game) return;
    const { state, error } = applyAction(this.game, playerId, action);
    if (error) {
      const member = this.members.find((m) => m.id === playerId);
      if (playerId === this.youId) this.handlers.onReject(error);
      else if (member?.conn?.open) member.conn.send({ t: 'reject', message: error });
      return;
    }
    this.game = state;
    this.#removeKicked();
    this.#sendViews();
  }

  #removeKicked() {
    const ids = new Set(this.game.players.map((p) => p.id));
    for (const m of this.members.filter((x) => !ids.has(x.id))) {
      if (m.conn?.open) m.conn.send({ t: 'closed', message: 'The host removed you from the game.' });
    }
    this.members = this.members.filter((m) => ids.has(m.id));
  }

  #onTick() {
    const now = Date.now();
    for (const m of this.members) if (m.conn && now - m.lastSeen > SILENCE_MS) this.#drop(m);
    if (!this.game) {
      const here = this.members.filter((m) => m.conn || m.id === this.youId || now - m.lastSeen < LOBBY_RETURN_MS);
      if (here.length < this.members.length) {
        this.members = here;
        this.#sendLobby();
      }
      return;
    }
    const next = tick(this.game, { now });
    if (next !== this.game) {
      this.game = next;
      this.#sendViews();
    }
  }

  #sendLobby() {
    const lobby = {
      code: this.code,
      hostId: this.youId,
      config: this.config,
      players: this.members.map(({ id, name }) => ({ id, name })),
    };
    for (const m of this.members) if (m.conn?.open) m.conn.send({ t: 'lobby', lobby });
    this.#save();
    this.handlers.onLobby(lobby, this.youId);
  }

  #sendViews() {
    const now = Date.now();
    for (const m of this.members) {
      if (m.conn?.open) m.conn.send({ t: 'view', view: viewFor(this.game, m.id, now) });
    }
    this.#save();
    this.handlers.onView(viewFor(this.game, this.youId, now));
  }
}

// ---------------------------------------------------------------- guest

export class GuestSession {
  // identity: { token, sameTab } from an earlier visit, if any.
  static async join(name, code, identity, handlers) {
    const session = new GuestSession(cleanName(name), code, identity, handlers);
    const deadline = Date.now() + FIND_MS;
    for (;;) {
      try {
        await session.#connect();
        return session;
      } catch (error) {
        if (error.refusal || error.type === 'browser-incompatible' || Date.now() > deadline) {
          session.#stop();
          throw new Error(error.refusal ?? describeError(error));
        }
        handlers.onStatus('Looking for the game. The host needs to have Baku open on their screen.');
        await pause(2000);
      }
    }
  }

  constructor(name, code, identity, handlers) {
    this.name = name;
    this.code = code;
    this.token = identity?.token ?? null;
    this.sameTab = Boolean(identity?.sameTab);
    this.handlers = handlers;
    this.youId = null;
    this.peer = null;
    this.conn = null;
    this.lastSeen = 0;
    this.stopped = false;
    this.reconnecting = false;
    this.timer = setInterval(() => this.#heartbeat(), PING_MS);
    // Phones suspend background tabs, so check straight away on return.
    this.onVisible = () => { if (document.visibilityState === 'visible') this.#heartbeat(); };
    document.addEventListener('visibilitychange', this.onVisible);
  }

  get isHost() { return false; }

  send(action) {
    if (this.conn?.open && !this.reconnecting) this.conn.send({ t: 'action', action });
    else this.handlers.onReject('Not connected. Trying to reconnect.');
  }

  leave() {
    if (this.conn?.open) this.conn.send({ t: 'bye' });
    setTimeout(() => this.#stop(), 300);
    this.stopped = true;
  }

  // Resolves once the host has said welcome.
  async #connect() {
    if (!this.peer || this.peer.destroyed || this.peer.disconnected) {
      this.peer?.destroy();
      this.peer = await openPeer();
    }
    const { peer } = this;
    if (this.stopped) {
      peer.destroy();
      return;
    }
    await new Promise((resolve, reject) => {
      const conn = peer.connect(ID_PREFIX + this.code, { reliable: true });
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        peer.off('error', settle);
        if (error) {
          conn.close();
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => settle(new Error('timeout')), CONNECT_TIMEOUT_MS);
      peer.on('error', settle);
      conn.on('open', () => {
        conn.send({ t: 'hello', name: this.name, token: this.token, sameTab: this.sameTab, protocol: PROTOCOL });
      });
      conn.on('data', (message) => {
        this.lastSeen = Date.now();
        if (message.t === 'closed' && !settled) {
          settle(Object.assign(new Error('refused'), { refusal: message.message }));
          return;
        }
        if (message.t === 'welcome') {
          this.conn = conn;
          this.youId = message.youId;
          this.token = message.token;
          this.sameTab = true;
          this.handlers.onIdentity?.(this.code, message.token);
          settle(null);
        }
        if (this.conn === conn) this.#receive(message);
      });
      const lost = () => {
        settle(new Error('closed'));
        if (this.conn === conn) this.#reconnect();
      };
      conn.on('close', lost);
      conn.on('error', lost);
    });
  }

  #receive(message) {
    if (this.stopped) return;
    if (message.t === 'lobby') this.handlers.onLobby(message.lobby, this.youId);
    else if (message.t === 'view') this.handlers.onView(message.view);
    else if (message.t === 'reject') this.handlers.onReject(message.message);
    else if (message.t === 'closed') this.#close(message.message);
  }

  #heartbeat() {
    if (this.stopped || !this.conn || this.reconnecting) return;
    if (!this.conn.open || Date.now() - this.lastSeen > SILENCE_MS) this.#reconnect();
    else this.conn.send({ t: 'ping' });
  }

  async #reconnect() {
    if (this.stopped || this.reconnecting) return;
    this.reconnecting = true;
    this.handlers.onStatus('Connection lost. Reconnecting...');
    const old = this.conn;
    this.conn = null;
    old?.close();
    const deadline = Date.now() + GIVE_UP_MS;
    while (!this.stopped) {
      try {
        await this.#connect();
        this.reconnecting = false;
        this.handlers.onStatus(null);
        return;
      } catch (error) {
        if (error.refusal) return this.#close(error.refusal);
        if (Date.now() > deadline) return this.#close('Lost the connection to the host. The game may have ended.');
        await pause(RETRY_MS);
      }
    }
  }

  #close(message) {
    if (this.stopped) return;
    this.#stop();
    this.handlers.onClosed(message);
  }

  #stop() {
    this.stopped = true;
    clearInterval(this.timer);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.peer?.destroy();
  }
}
