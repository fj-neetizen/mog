import './style.css';
import {
  METRICS, aggregate, compare, gaussScore, updateElo, rankFor, tierFor, TIERS, ELO_START,
} from './scoring.js';
import { tierBadge, tierIcon } from './tierIcons.js';
import { Lobby, newRoomCode, normalizeCode, cleanName, clampElo } from './lobby.js';
import { FaceTracker, loadFaceModel } from './face.js';

const COUNTDOWN = 3;
const SCAN_SECONDS = 10;
const RESULT_GRACE_MS = 6000;

// ---------- tiny DOM helper (textContent only: user strings are never parsed as HTML) ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
const $ = (id) => document.getElementById(id);
const fmt1 = (n) => (Number.isFinite(n) ? n.toFixed(1) : '–');
const fmt2 = (n) => (Number.isFinite(n) ? n.toFixed(2) : '–');
const fmtP = (p) => (p > 0.999 ? '>99.9%' : p < 0.001 ? '<0.1%' : `${(p * 100).toFixed(1)}%`);

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------- persistent profile ----------
const store = {
  get name() { return localStorage.getItem('mogpit.name') || ''; },
  set name(v) { localStorage.setItem('mogpit.name', v); },
  get elo() { return clampElo(localStorage.getItem('mogpit.elo') ?? ELO_START); },
  set elo(v) { localStorage.setItem('mogpit.elo', String(Math.round(v))); },
};
function renderMe() {
  const elo = Math.round(store.elo);
  $('meBadge').replaceChildren(store.name ? h('span', {}, h('b', {}, store.name), ` · ${elo} ELO · ${rankFor(elo)}`) : '');
}

// ---------- home ----------
function renderTierLadder() {
  $('tierLadder').replaceChildren(...[...TIERS].reverse().map((t) =>
    h('div', { class: `ladder-row tier-${t.key}` },
      tierIcon(t.key, 34),
      h('b', {}, t.name),
      h('span', { class: 'range' }, `${t.min.toFixed(1)} – ${t.max.toFixed(1)}`))));
}

function renderMetricTable() {
  $('metricTable').replaceChildren(...METRICS.map((m) =>
    h('div', { class: 'metric-row' },
      h('b', {}, m.label),
      h('span', { class: 'd' }, m.blurb),
      h('span', { class: 'w' }, `${Math.round(m.weight * 100)}%`))));
}

function homeError(msg) { $('homeError').textContent = msg || ''; }

function readName() {
  const n = cleanName($('nameInput').value);
  if (!$('nameInput').value.trim()) {
    homeError('Pick a name first.');
    $('nameInput').focus();
    return null;
  }
  store.name = n;
  renderMe();
  return n;
}

// ---------- game state ----------
const S = {
  lobby: null,
  tracker: null,
  stream: null,
  tiles: new Map(),
  phase: 'lobby',
  round: 0,
  pending: null, // host: { round, results: Map, timer }
  lastResultsRound: 0,
};

async function getCamera() {
  const video = { width: { ideal: 960 }, height: { ideal: 720 }, facingMode: 'user' };
  try {
    return await navigator.mediaDevices.getUserMedia({ video, audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    if (e.name === 'NotAllowedError') throw new Error('Camera permission denied. Allow camera access and retry.');
    try { return await navigator.mediaDevices.getUserMedia({ video, audio: false }); } catch (e2) {
      throw new Error(e2.name === 'NotFoundError' ? 'No camera found.' : `Camera error: ${e2.message}`);
    }
  }
}

async function enterLobby({ code, isHost, offline = false }) {
  const name = readName();
  if (!name) return;
  homeError('');
  const buttons = [$('createBtn'), $('soloBtn'), ...document.querySelectorAll('#joinForm button')];
  buttons.forEach((b) => { b.disabled = true; });
  try {
    homeError('');
    $('homeError').textContent = 'Starting camera…';
    S.stream = await getCamera();
    $('homeError').textContent = 'Loading face model…';
    const modelP = loadFaceModel();
    const lobby = new Lobby({ code, isHost, name, elo: store.elo, stream: S.stream, offline });
    S.lobby = lobby;
    wireLobby(lobby);
    $('homeError').textContent = offline ? 'Loading face model…' : 'Connecting to lobby…';
    await Promise.all([lobby.open(), modelP]);
    homeError('');
    showGame();
    if (!offline) history.replaceState(null, '', `/?room=${code}`);
  } catch (e) {
    console.error(e);
    homeError(e.message || String(e));
    S.lobby?.close();
    S.stream?.getTracks().forEach((t) => t.stop());
    S.lobby = null;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

function showGame() {
  const { lobby } = S;
  $('home').hidden = true;
  $('game').hidden = false;
  $('roomCode').textContent = lobby.offline ? 'SOLO' : lobby.code;
  $('copyBtn').hidden = lobby.offline;
  $('micBtn').hidden = lobby.offline || !S.stream.getAudioTracks().length;
  $('startBtn').hidden = !lobby.isHost;
  $('startBtn').textContent = lobby.offline ? 'Start scan' : 'Start round';
  document.querySelector('.side').hidden = lobby.offline;
  setPhase('lobby');
  ensureLocalTile();
  if (!lobby.offline) sysChat(`Lobby ${lobby.code} — share the code or invite link. Up to 6 players.`);
  setInterval(updateLiveChip, 200);
}

function setPhase(p, label) {
  S.phase = p;
  const labels = {
    lobby: S.lobby?.isHost ? 'Start when everyone is in' : 'Waiting for host to start',
    countdown: 'Get ready',
    scan: 'Scanning',
    waiting: 'Crunching numbers',
    results: S.lobby?.isHost ? 'Results — start the next round' : 'Results — waiting for host',
  };
  $('phaseLabel').textContent = label || labels[p] || p;
  $('startBtn').disabled = !['lobby', 'results'].includes(p);
}

// ---------- tiles ----------
function makeTile(id, name, self) {
  const video = h('video', { autoplay: true, playsinline: true, muted: self });
  video.muted = self;
  const tile = h('div', { class: `tile${self ? ' self' : ''}`, 'data-id': id },
    h('div', { class: 'placeholder' }, self ? 'Starting camera…' : 'Connecting video…'),
    video);
  const label = h('div', { class: 'label' }, h('b', { class: 'nm' }, name), h('span', { class: 'elo' }));
  tile.append(label);
  const t = { root: tile, video, label };
  if (self) {
    t.canvas = h('canvas');
    t.hint = h('div', { class: 'hint' });
    t.live = h('div', { class: 'live' });
    tile.append(t.canvas, t.hint, t.live);
  }
  $('grid').append(tile);
  S.tiles.set(id, t);
  return t;
}

function ensureLocalTile() {
  const id = S.lobby.me.id;
  if (S.tiles.has(id)) return;
  const t = makeTile(id, S.lobby.me.name, true);
  t.video.srcObject = S.stream;
  t.video.addEventListener('loadeddata', () => t.root.querySelector('.placeholder')?.remove(), { once: true });
  S.tracker = new FaceTracker(t.video, t.canvas);
  S.tracker.start();
}

function attachStream(id, stream) {
  let t = S.tiles.get(id);
  if (!t) {
    const p = S.lobby.roster.find((x) => x.id === id);
    t = makeTile(id, p?.name || '…', false);
  }
  if (t.video.srcObject !== stream) {
    t.video.srcObject = stream;
    t.video.play().catch(() => {});
  }
  t.root.querySelector('.placeholder')?.remove();
}

function syncTiles(players) {
  const ids = new Set(players.map((p) => p.id));
  for (const [id, t] of S.tiles) {
    if (!ids.has(id)) { t.root.remove(); S.tiles.delete(id); }
  }
  for (const p of players) {
    const t = S.tiles.get(p.id) || (p.id !== S.lobby.me.id ? makeTile(p.id, p.name, false) : null);
    if (!t) continue;
    t.label.querySelector('.nm').textContent = p.name + (p.id === S.lobby.me.id ? ' (you)' : '');
    t.label.querySelector('.elo').textContent = `${Math.round(p.elo)}`;
  }
}

function updateLiveChip() {
  const t = S.tiles.get(S.lobby?.me.id);
  if (!t || !S.tracker) return;
  const hint = S.tracker.hint();
  t.hint.textContent = hint;
  t.hint.className = `hint ${hint === 'Locked on' ? 'ok' : 'bad'}`;
  const a = S.tracker.latest;
  S.liveEma = a ? (S.liveEma == null ? a.composite : S.liveEma * 0.85 + a.composite * 0.15) : S.liveEma;
  const show = S.liveEma != null && S.phase !== 'results';
  t.live.hidden = !show;
  if (show) {
    const tier = tierFor(S.liveEma);
    if (t.live.dataset.tier !== tier.key) {
      t.live.dataset.tier = tier.key;
      t.live.replaceChildren(tierIcon(tier.key, 16), h('span', { class: 'live-text' }));
    }
    t.live.querySelector('.live-text').textContent = `LIVE ${fmt1(S.liveEma)} · ${tier.name}`;
  }
}

function clearStamps() {
  for (const t of S.tiles.values()) {
    t.root.classList.remove('winner', 'loser');
    t.root.querySelector('.stamp')?.remove();
    t.root.querySelector('.tile-tier')?.remove();
  }
}

// ---------- roster + chat ----------
function renderRoster(players) {
  $('rosterList').replaceChildren(...[...players].sort((a, b) => b.elo - a.elo).map((p) =>
    h('li', {},
      h('span', {}, p.name, p.id === S.lobby.me.id ? ' (you)' : '', p.isHost ? h('span', { class: 'host-tag' }, 'host') : null),
      h('span', { class: 'rk' }, `${Math.round(p.elo)} · ${rankFor(p.elo)}`))));
}
function chatLine(...kids) {
  const log = $('chatLog');
  log.append(h('div', {}, ...kids));
  while (log.children.length > 150) log.firstChild.remove();
  log.scrollTop = log.scrollHeight;
}
const sysChat = (text) => chatLine(h('span', { class: 'sys' }, text));

// ---------- lobby wiring ----------
function wireLobby(lobby) {
  let knownIds = new Set();
  lobby.addEventListener('roster', ({ detail: { players } }) => {
    const ids = new Set(players.map((p) => p.id));
    if (S.tiles.size) {
      for (const p of players) if (!knownIds.has(p.id) && p.id !== lobby.me.id) sysChat(`${p.name} joined`);
      for (const id of knownIds) if (!ids.has(id)) sysChat('A player left');
    }
    knownIds = ids;
    renderRoster(players);
    if (S.tiles.size) syncTiles(players);
    // Host: someone left mid-collection — maybe everyone remaining has reported.
    if (lobby.isHost && S.pending) maybeFinalize();
  });
  lobby.addEventListener('stream', ({ detail }) => attachStream(detail.id, detail.stream));
  lobby.addEventListener('leave', ({ detail }) => {
    const t = S.tiles.get(detail.id);
    if (t && !lobby.roster.some((p) => p.id === detail.id)) { t.root.remove(); S.tiles.delete(detail.id); }
  });
  lobby.addEventListener('ended', ({ detail }) => {
    if ($('game').hidden) { homeError(detail.reason); return; }
    toast(detail.reason);
    setTimeout(() => leave(detail.reason), 1500);
  });
  lobby.addEventListener('message', ({ detail: { from, msg } }) => onMessage(from, msg));
}

function onMessage(from, msg) {
  const { lobby } = S;
  // ----- host-only inbound -----
  if (lobby.isHost) {
    if (msg.t === 'result') return hostCollect(from, msg);
    if (msg.t === 'say') {
      const p = lobby.players.get(from);
      const text = String(msg.text || '').slice(0, 200).trim();
      if (p && text) lobby.broadcast({ t: 'chat', name: p.name, text });
      return undefined;
    }
  }
  // ----- broadcasts from host -----
  if (msg.t === 'start') return runRound(Number(msg.round), Math.min(20, Math.max(3, Number(msg.duration) || SCAN_SECONDS)));
  if (msg.t === 'results') return showResults(msg);
  if (msg.t === 'chat') return chatLine(h('b', {}, cleanName(msg.name)), ': ', String(msg.text).slice(0, 200));
  return undefined;
}

// ---------- round flow (all players) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runRound(round, duration) {
  if (['countdown', 'scan', 'waiting'].includes(S.phase)) return;
  S.round = round;
  clearStamps();
  $('results').hidden = true;
  setPhase('countdown');
  $('countdown').hidden = false;
  for (let i = COUNTDOWN; i > 0; i--) {
    const n = $('countNum');
    n.textContent = i;
    n.style.animation = 'none';
    void n.offsetWidth; // restart CSS animation
    n.style.animation = '';
    await sleep(1000);
  }
  $('countdown').hidden = true;

  setPhase('scan');
  $('scanbar').hidden = false;
  S.tracker.beginScan();
  const t0 = performance.now();
  await new Promise((resolve) => {
    const step = () => {
      const p = Math.min(1, (performance.now() - t0) / (duration * 1000));
      S.tracker.scanProgress = p;
      $('scanFill').style.width = `${p * 100}%`;
      const used = S.tracker.frames.length;
      $('scanText').textContent = `Scanning · ${Math.ceil(duration * (1 - p))}s · ${used} frames · ${S.tracker.hint()}`;
      if (p < 1) requestAnimationFrame(step); else resolve();
    };
    step();
  });
  const frames = S.tracker.endScan();
  $('scanbar').hidden = true;
  const r = aggregate(frames);
  setPhase('waiting');
  S.lobby.toHost({
    t: 'result',
    round,
    result: { ok: r.ok, se: r.se, raw: r.raw, framesUsed: r.framesUsed, framesTotal: r.framesTotal },
  });
}

// ---------- host: start, collect, finalize ----------
function hostStart() {
  if (!S.lobby?.isHost || !['lobby', 'results'].includes(S.phase)) return;
  const round = S.round + 1;
  S.pending = { round, results: new Map() };
  S.pending.timer = setTimeout(() => hostFinalize(round), (COUNTDOWN + SCAN_SECONDS) * 1000 + RESULT_GRACE_MS);
  S.lobby.broadcast({ t: 'start', round, duration: SCAN_SECONDS });
}

function hostCollect(from, msg) {
  if (!S.pending || msg.round !== S.pending.round) return;
  S.pending.results.set(from, msg.result);
  maybeFinalize();
}

function maybeFinalize() {
  const ids = [...S.lobby.players.keys()];
  if (ids.every((id) => S.pending.results.has(id))) hostFinalize(S.pending.round);
}

/** Host re-derives every score from the submitted raw metrics so all players are judged by identical math. */
function rescore(result) {
  if (!result?.ok || typeof result.raw !== 'object') return { ok: false, composite: 0, se: 0, scores: {}, raw: {} };
  const raw = {};
  const scores = {};
  let composite = 0;
  for (const m of METRICS) {
    const v = Number(result.raw[m.key]);
    if (!Number.isFinite(v)) return { ok: false, composite: 0, se: 0, scores: {}, raw: {} };
    raw[m.key] = v;
    scores[m.key] = gaussScore(v, m.mu, m.sigma);
    composite += m.weight * scores[m.key];
  }
  const se = Math.min(3, Math.max(0, Number(result.se) || 0));
  return { ok: true, composite, se, raw, scores, framesUsed: Number(result.framesUsed) || 0 };
}

function hostFinalize(round) {
  if (!S.pending || S.pending.round !== round) return;
  clearTimeout(S.pending.timer);
  const { results } = S.pending;
  S.pending = null;
  const entries = [...S.lobby.players.values()].map((p) => {
    const r = rescore(results.get(p.id));
    return { id: p.id, name: p.name, eloBefore: p.elo, ...r, tier: r.ok ? tierFor(r.composite).key : null, missing: !results.has(p.id) };
  });
  const valid = entries.filter((e) => e.ok);
  const newElo = updateElo(valid.map((e) => ({ id: e.id, elo: e.eloBefore, composite: e.composite })));
  for (const e of entries) {
    e.eloAfter = newElo[e.id] ?? e.eloBefore;
    S.lobby.updateElo(e.id, e.eloAfter);
  }
  entries.sort((a, b) => (b.ok - a.ok) || (b.composite - a.composite));
  const ranked = entries.filter((e) => e.ok);
  const matchups = [];
  for (let i = 0; i < ranked.length; i++) {
    for (let j = i + 1; j < ranked.length; j++) {
      const c = compare(ranked[i], ranked[j]);
      matchups.push({ a: ranked[i].id, b: ranked[j].id, ...c });
    }
  }
  S.lobby.broadcast({ t: 'results', round, entries, matchups });
  S.lobby.pushRoster();
}

// ---------- results ----------
function showResults({ round, entries, matchups }) {
  if (round <= S.lastResultsRound) return;
  S.lastResultsRound = round;
  S.round = Math.max(S.round, round);
  setPhase('results');
  const me = entries.find((e) => e.id === S.lobby.me.id);
  if (me && !S.lobby.offline) { store.elo = me.eloAfter; S.lobby.me.elo = me.eloAfter; renderMe(); }
  const nameOf = (id) => entries.find((e) => e.id === id)?.name ?? '?';
  const ranked = entries.filter((e) => e.ok);

  // tile stamps + tier badges
  clearStamps();
  for (const e of ranked) {
    const t = S.tiles.get(e.id);
    if (t) t.root.append(h('div', { class: 'tile-tier' }, tierBadge(e.composite, 22), h('b', {}, fmt2(e.composite))));
  }
  if (ranked.length >= 2) {
    ranked.forEach((e, i) => {
      const t = S.tiles.get(e.id);
      if (!t) return;
      t.root.classList.add(i === 0 ? 'winner' : 'loser');
      t.root.append(h('div', { class: `stamp ${i === 0 ? 'w' : 'l'}` }, i === 0 ? 'Mogs' : 'Mogged'));
    });
  }

  // verdict
  let verdict;
  if (ranked.length >= 2) {
    const top = matchups.find((m) => m.a === ranked[0].id && m.b === ranked[1].id);
    verdict = h('div', { class: 'verdict' },
      h('div', {},
        h('div', { class: 'tier' }, `Round ${round} · ${top.tier}`),
        h('h2', {}, `${ranked[0].name} `, h('span', { class: 'acid' }, top.tier === 'Dead even' ? 'ties' : 'mogs'), ` ${ranked[1].name}`),
        h('div', { class: 'verdict-tiers' }, tierBadge(ranked[0].composite, 26), h('span', { class: 'muted' }, 'vs'), tierBadge(ranked[1].composite, 26))),
      h('div', { class: 'stats' },
        h('div', {}, h('small', {}, 'Gap Δ'), h('b', {}, `+${fmt2(top.delta)}`)),
        h('div', {}, h('small', {}, 'P(true mog)'), h('b', {}, fmtP(top.pWin))),
        h('div', {}, h('small', {}, 'Score'), h('b', {}, `${fmt1(ranked[0].composite)} – ${fmt1(ranked[1].composite)}`))));
  } else if (ranked.length === 1) {
    const e = ranked[0];
    verdict = h('div', { class: 'verdict' },
      h('div', {}, h('div', { class: 'tier' }, `Round ${round} · solo read`),
        h('h2', {}, `${e.name}: ${fmt1(e.composite)}`),
        h('div', { class: 'verdict-tiers' }, tierBadge(e.composite, 30))),
      h('div', { class: 'stats' },
        h('div', {}, h('small', {}, 'Score'), h('b', {}, fmt2(e.composite))),
        h('div', {}, h('small', {}, '± SE'), h('b', {}, fmt2(e.se))),
        h('div', {}, h('small', {}, 'Frames'), h('b', {}, e.framesUsed))));
  } else {
    verdict = h('div', { class: 'verdict' }, h('div', {}, h('div', { class: 'tier' }, `Round ${round}`), h('h2', {}, 'No valid scans')),
      h('p', { class: 'invalid' }, 'Nobody held still facing the camera long enough. Try again with better light.'));
  }

  // player cards
  const cards = entries.map((e, i) => {
    const d = e.eloAfter - e.eloBefore;
    const card = h('article', { class: `pcard${i === 0 && e.ok && ranked.length > 1 ? ' first' : ''}` },
      h('header', {}, h('span', { class: 'name' }, e.name), h('span', { class: 'place' }, e.ok ? `#${i + 1}` : 'no read')));
    if (!e.ok) {
      card.append(h('p', { class: 'invalid' }, e.missing ? 'Did not report a scan.' : 'Scan invalid — face not visible or turned away for most of the round.'));
      return card;
    }
    card.append(
      h('div', { class: 'score' }, fmt2(e.composite), h('small', {}, `± ${fmt2(e.se)}`)),
      h('div', { class: 'tierline' }, tierBadge(e.composite, 22), h('span', { class: 'muted' }, ` · ${e.framesUsed} frames`)),
      S.lobby.offline ? null : h('div', { class: 'elo-line' }, `ELO ${Math.round(e.eloBefore)} → ${Math.round(e.eloAfter)} `,
        h('span', { class: d >= 0 ? 'up' : 'down' }, `(${d >= 0 ? '+' : ''}${d.toFixed(1)})`), ` · ${rankFor(e.eloAfter)}`),
      h('div', { class: 'bars' }, ...METRICS.map((m) => {
        const s = e.scores[m.key];
        return h('div', { class: 'bar', title: m.blurb },
          h('span', {}, m.label),
          h('div', { class: 'track' }, h('div', { class: `fill ${s >= 6.5 ? '' : s >= 3.5 ? 'mid' : 'low'}`, style: `width:${s * 10}%` })),
          h('span', { class: 'v' }, `${m.fmt(e.raw[m.key])}`));
      })));
    return card;
  });

  const parts = [verdict, h('div', { class: 'board' }, ...cards)];
  if (ranked.length > 2) {
    parts.push(h('div', { class: 'panel matrix' }, h('h3', {}, 'Every matchup'),
      h('table', {},
        h('tr', {}, h('th', {}, 'Matchup'), h('th', {}, 'Δ'), h('th', {}, 'P(true mog)'), h('th', {}, 'Verdict')),
        ...matchups.map((m) => h('tr', {},
          h('td', {}, `${nameOf(m.a)} vs ${nameOf(m.b)}`),
          h('td', {}, `+${fmt2(m.delta)}`),
          h('td', {}, fmtP(m.pWin)),
          h('td', {}, m.tier))))));
  }
  $('results').replaceChildren(...parts);
  $('results').hidden = false;
  $('startBtn').textContent = S.lobby.offline ? 'Scan again' : 'Next round';
  $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------- leave ----------
function leave() {
  S.lobby?.close();
  S.tracker?.stop();
  S.stream?.getTracks().forEach((t) => t.stop());
  location.href = '/';
}

// ---------- boot ----------
function boot() {
  renderMe();
  renderMetricTable();
  renderTierLadder();
  $('nameInput').value = store.name;
  const room = normalizeCode(new URLSearchParams(location.search).get('room'));
  if (room) {
    $('codeInput').value = room;
    (store.name ? $('codeInput') : $('nameInput')).focus();
  }
  $('createBtn').addEventListener('click', () => enterLobby({ code: newRoomCode(), isHost: true }));
  $('soloBtn').addEventListener('click', () => enterLobby({ code: 'SOLO', isHost: true, offline: true }));
  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const code = normalizeCode($('codeInput').value);
    if (code.length < 4) { homeError('Enter the lobby code your friend sent you.'); return; }
    enterLobby({ code, isHost: false });
  });
  $('codeInput').addEventListener('input', (e) => { e.target.value = normalizeCode(e.target.value); });
  $('startBtn').addEventListener('click', hostStart);
  $('leaveBtn').addEventListener('click', leave);
  const copy = async () => {
    const url = `${location.origin}/?room=${S.lobby.code}`;
    try { await navigator.clipboard.writeText(url); toast('Invite link copied'); } catch { toast(url); }
  };
  $('copyBtn').addEventListener('click', copy);
  $('roomCode').addEventListener('click', copy);
  $('micBtn').addEventListener('click', () => {
    const tracks = S.stream.getAudioTracks();
    const on = !tracks[0]?.enabled;
    tracks.forEach((t) => { t.enabled = on; });
    $('micBtn').textContent = on ? 'Mic on' : 'Mic off';
  });
  $('chatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chatInput').value.trim();
    if (!text) return;
    S.lobby.toHost({ t: 'say', text });
    $('chatInput').value = '';
  });
  window.addEventListener('beforeunload', () => S.lobby?.close());
}
boot();
