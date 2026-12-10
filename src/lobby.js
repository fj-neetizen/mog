// Private-lobby networking over WebRTC (PeerJS).
// Topology: data messages go through the host (star); audio/video is a full mesh between players.
// Nothing touches a server except the PeerJS signalling broker that introduces peers to each other.

import Peer from 'peerjs';

const PREFIX = 'mogpit-v1-';
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const MAX_PLAYERS = 6;

export function newRoomCode(len = 5) {
  const a = new Uint32Array(len);
  crypto.getRandomValues(a);
  return [...a].map((n) => ALPHABET[n % ALPHABET.length]).join('');
}
export const normalizeCode = (s) => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

function peerOptions() {
  const opts = {
    debug: 1,
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ],
    },
  };
  // Local testing only: point at a self-hosted PeerServer with ?signal=host:port (ignored on real domains).
  const sig = new URLSearchParams(location.search).get('signal');
  if (sig && ['localhost', '127.0.0.1'].includes(location.hostname)) {
    const [host, port] = sig.split(':');
    Object.assign(opts, { host, port: Number(port), path: '/', secure: false });
  }
  return opts;
}

const randId = () => Math.random().toString(36).slice(2, 10);

/**
 * Events (CustomEvent detail):
 *  ready {id}           — signalling connected
 *  roster {players}     — player list changed
 *  message {from, msg}  — game message (host receives client msgs + its own; clients receive host broadcasts)
 *  stream {id, stream}  — remote media arrived
 *  leave {id}           — remote media gone
 *  ended {reason}       — lobby is gone (host left / room missing / error)
 */
export class Lobby extends EventTarget {
  constructor({ code, isHost, name, elo, stream, offline = false }) {
    super();
    this.code = code;
    this.isHost = isHost;
    this.offline = offline;
    this.stream = stream;
    this.me = { id: offline ? 'solo' : isHost ? PREFIX + code : `${PREFIX}${code}-${randId()}`, name, elo };
    this.hostId = PREFIX + code;
    this.players = new Map(); // host-side authoritative roster: id -> {id,name,elo,conn}
    this.roster = [];
    this.calls = new Map();
    this.conn = null;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  async open() {
    if (this.offline) {
      this.players.set(this.me.id, { ...this.me, isHost: true });
      this.pushRoster();
      this.emit('ready', { id: this.me.id });
      return;
    }
    this.peer = new Peer(this.me.id, peerOptions());
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Could not reach the matchmaking server. Check your connection and retry.')), 15000);
      this.peer.once('open', () => { clearTimeout(t); resolve(); });
      this.peer.once('error', (err) => {
        clearTimeout(t);
        if (err.type === 'unavailable-id') reject(new Error('That lobby code is already in use. Try again.'));
        else reject(new Error(`Network error: ${err.type || err.message}`));
      });
    });
    this.peer.on('error', (err) => {
      if (err.type === 'peer-unavailable') {
        const missing = String(err.message || '');
        if (!this.isHost && missing.includes(this.hostId) && !this.joined) this.emit('ended', { reason: 'Lobby not found. Check the code.' });
        return;
      }
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) console.warn('peer', err);
    });
    this.peer.on('disconnected', () => { if (!this.closed) this.peer.reconnect(); });
    this.peer.on('call', (call) => {
      call.answer(this.stream);
      this.wireCall(call);
    });

    if (this.isHost) {
      this.players.set(this.me.id, { ...this.me, isHost: true });
      this.peer.on('connection', (conn) => this.acceptConnection(conn));
      this.pushRoster();
    } else {
      await this.connectToHost();
    }
    this.emit('ready', { id: this.me.id });
  }

  // ---------- host side ----------
  acceptConnection(conn) {
    conn.on('open', () => {
      if (this.players.size >= MAX_PLAYERS) {
        conn.send({ t: 'full' });
        setTimeout(() => conn.close(), 300);
        return;
      }
      conn.on('data', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'hello') {
          this.players.set(conn.peer, {
            id: conn.peer, conn, isHost: false,
            name: cleanName(msg.name), elo: clampElo(msg.elo),
          });
          this.pushRoster();
          return;
        }
        if (!this.players.has(conn.peer)) return;
        this.emit('message', { from: conn.peer, msg });
      });
      conn.on('close', () => this.dropPlayer(conn.peer));
      conn.on('error', () => this.dropPlayer(conn.peer));
    });
  }

  dropPlayer(id) {
    if (!this.players.delete(id)) return;
    this.closeCall(id);
    this.pushRoster();
  }

  pushRoster() {
    const players = [...this.players.values()].map(({ id, name, elo, isHost }) => ({ id, name, elo, isHost }));
    this.broadcast({ t: 'roster', players });
  }

  /** Host: send to every client and deliver to itself. */
  broadcast(msg) {
    if (!this.isHost) return;
    for (const p of this.players.values()) if (p.conn?.open) p.conn.send(msg);
    this.handleFromHost(msg);
  }

  updateElo(id, elo) {
    const p = this.players.get(id);
    if (p) p.elo = elo;
  }

  // ---------- client side ----------
  async connectToHost() {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Lobby not found or not responding. Check the code.')), 12000);
      this.conn = this.peer.connect(this.hostId, { reliable: true });
      this.conn.on('open', () => {
        clearTimeout(t);
        this.joined = true;
        this.conn.send({ t: 'hello', name: this.me.name, elo: this.me.elo });
        resolve();
      });
      this.conn.on('error', (e) => { clearTimeout(t); reject(e); });
    });
    this.conn.on('data', (msg) => {
      if (msg?.t === 'full') { this.emit('ended', { reason: `Lobby is full (max ${MAX_PLAYERS}).` }); return; }
      this.handleFromHost(msg);
    });
    this.conn.on('close', () => { if (!this.closed) this.emit('ended', { reason: 'The host closed the lobby.' }); });
  }

  // ---------- both ----------
  handleFromHost(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'roster') {
      this.roster = msg.players;
      this.emit('roster', { players: msg.players });
      this.syncMedia();
      return;
    }
    this.emit('message', { from: this.hostId, msg });
  }

  /** Send a message to the host (the host delivers it to itself). */
  toHost(msg) {
    if (this.isHost) this.emit('message', { from: this.me.id, msg });
    else if (this.conn?.open) this.conn.send(msg);
  }

  syncMedia() {
    if (this.offline || !this.stream) return;
    const ids = new Set(this.roster.map((p) => p.id));
    for (const id of [...this.calls.keys()]) if (!ids.has(id)) this.closeCall(id);
    for (const p of this.roster) {
      if (p.id === this.me.id || this.calls.has(p.id)) continue;
      // Deterministic caller avoids duplicate calls: the lexicographically smaller id dials.
      if (this.me.id < p.id) this.wireCall(this.peer.call(p.id, this.stream));
    }
  }

  wireCall(call) {
    if (!call) return;
    const prev = this.calls.get(call.peer);
    if (prev && prev !== call) prev.close();
    this.calls.set(call.peer, call);
    call.on('stream', (stream) => this.emit('stream', { id: call.peer, stream }));
    call.on('close', () => {
      if (this.calls.get(call.peer) === call) this.calls.delete(call.peer);
      this.emit('leave', { id: call.peer });
    });
    call.on('error', () => this.closeCall(call.peer));
  }

  closeCall(id) {
    const c = this.calls.get(id);
    this.calls.delete(id);
    try { c?.close(); } catch { /* already closed */ }
    this.emit('leave', { id });
  }

  close() {
    this.closed = true;
    for (const id of [...this.calls.keys()]) this.closeCall(id);
    try { this.conn?.close(); } catch { /* noop */ }
    try { this.peer?.destroy(); } catch { /* noop */ }
  }
}

export function cleanName(s) {
  const n = String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 20);
  return n || 'Anon';
}
export function clampElo(e) {
  const n = Number(e);
  return Number.isFinite(n) ? Math.max(0, Math.min(4000, n)) : 1000;
}
