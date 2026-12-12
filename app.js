'use strict';

/* Host-authoritative party game. The host browser owns state; players are
   thin clients over a PeerJS data channel. No server, no backend.

   Identity is a per-tab token, not the peer id, so a refresh can re-attach to
   the same seat. Host state snapshots to sessionStorage for resume. */

const ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'turn:openrelay.metered.ca:80', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443', username: 'openrelayproject', credential: 'openrelayproject' },
  { urls: 'turn:openrelay.metered.ca:443?transport=tcp', username: 'openrelayproject', credential: 'openrelayproject' },
];

const CODE_CHARS = '23456789abcdefghjkmnpqrstuvwxyz';
const PREFIX = 'psych-';
const MAX_PLAYERS = 10;
const HOST_TOKEN = 'host';
const RESUME_TTL = 12 * 3600 * 1000;
const RECONNECT_WINDOW = 45000;

const FALLBACK_PROMPTS = [
  "The worst thing to find in {player}'s fridge",
  "{player}'s go-to karaoke song",
  "What {player} would spend their first million on",
  "{player}'s most useless superpower",
  "The last thing {player} googled",
  "{player}'s dream travel destination",
  "What {player} would name a pet rock",
  "{player}'s most irrational fear",
  "The title of {player}'s autobiography",
  "{player}'s late-night snack of choice",
  "What {player} would do with a free round-the-world ticket",
  "{player}'s most overused word",
];

const app = document.getElementById('app');
const toastEl = document.getElementById('toast');

let defaultPrompts = FALLBACK_PROMPTS;
let prompts = [];
let deckOpen = false;
let draft = '';
let uiKey = '';

let peer = null;
let conn = null;
const conns = new Map();
let hostId = null;

let me = null;
let game = null;
let view = null;
let wakeLock = null;
let prefillCode = '';
let createRounds = 5;

let sess = null;
let connectGen = 0;
let retryTimer = null;

/* ---------- helpers ---------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function save(key, val, store = sessionStorage) {
  try { store.setItem(key, JSON.stringify(val)); } catch { /* private mode or quota */ }
}

function load(key, store = sessionStorage) {
  try { return JSON.parse(store.getItem(key) || 'null'); } catch { return null; }
}

function drop(key, store = sessionStorage) {
  try { store.removeItem(key); } catch { /* private mode */ }
}

function playerToken() {
  let t = null;
  try { t = sessionStorage.getItem('psych.token'); } catch { /* private mode */ }
  if (!t) {
    t = 'p' + Math.random().toString(36).slice(2, 10);
    try { sessionStorage.setItem('psych.token', t); } catch { /* private mode */ }
  }
  return t;
}

let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2800);
}

function shuffle(arr) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function randomCode() {
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return s;
}

function hue(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function initials(name) {
  const parts = String(name).trim().split(/\s+/);
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch { /* denied or unsupported; game still works */ }
}

/* ---------- rendering ---------- */

function render(v) {
  if (!v) { showHome(); return; }
  view = v;
  const key = [v.phase, v.round, v.youAnswered ? 1 : 0, v.myVote || '', v.totalRounds || 0].join(':');
  if (key !== uiKey) {
    uiKey = key;
    app.innerHTML = build(v);
    if (v.phase === 'answer' && !v.youAnswered) {
      const ta = document.getElementById('answerText');
      if (ta) ta.value = draft;
    }
  }
  updateDynamic(v);
}

function updateDynamic(v) {
  const progress = document.getElementById('progress');
  if (progress) progress.textContent = progressText(v);

  if (v.phase === 'lobby') {
    const list = document.getElementById('players');
    if (list) list.innerHTML = playersHtml(v);
    const count = document.getElementById('pcount');
    if (count) count.textContent = `${v.players.length}/${MAX_PLAYERS}`;
    const start = document.getElementById('startBtn');
    if (start) start.disabled = v.players.filter((p) => p.connected).length < 2;
  }

  if (v.phase === 'vote') {
    for (const btn of document.querySelectorAll('.answer-btn')) {
      btn.classList.toggle('picked', btn.dataset.id === v.myVote);
    }
  }
}

function progressText(v) {
  if (v.phase === 'answer') return `${v.answered.length} of ${v.players.length} answers in`;
  if (v.phase === 'vote') return `${v.voteCount} of ${v.voteTotal} votes in`;
  return '';
}

function playersHtml(v) {
  return v.players.map((p) => `
    <li class="${p.connected ? '' : 'off'}">
      <span class="avatar" style="--h:${hue(p.name)}">${esc(initials(p.name))}</span>
      <span class="pname">${esc(p.name)}${p.token === v.you ? ' <em>(you)</em>' : ''}</span>
      ${p.host ? '<span class="host-tag">host</span>' : ''}
      ${p.connected ? '' : '<span class="off-tag">reconnecting</span>'}
    </li>`).join('');
}

function build(v) {
  switch (v.phase) {
    case 'lobby': return buildLobby(v);
    case 'answer': return buildAnswer(v);
    case 'vote': return buildVote(v);
    case 'reveal': return buildReveal(v);
    case 'final': return buildFinal(v);
    default: return buildHome();
  }
}

function buildHome() {
  return `
  <div class="screen">
    <header class="hero">
      <h1>Psych<span>Party</span></h1>
      <p class="tag">Everyone answers. Everyone votes. Funniest wins.</p>
    </header>
    <div class="card">
      <label class="field">
        <span>Your name</span>
        <input id="name" maxlength="16" placeholder="e.g. Tim" autocomplete="nickname">
      </label>
      <div class="field">
        <span>Rounds</span>
        <div class="segment">${roundsSegmentHtml(createRounds, 'pickRounds')}</div>
      </div>
      <button class="btn primary" data-act="create">Create a game</button>
      <div class="or"><span>or join one</span></div>
      <div class="row">
        <input id="code" class="code-input" maxlength="4" placeholder="code" autocapitalize="none" autocomplete="off" spellcheck="false" value="${esc(prefillCode)}">
        <button class="btn" data-act="join">Join</button>
      </div>
    </div>
    <details class="rules">
      <summary>How to play</summary>
      <ol>
        <li>A daft question is asked about one player.</li>
        <li>Everyone writes an answer. There's no right answer.</li>
        <li>Everyone votes for their favourite.</li>
        <li>+1 point per vote received, and +1 for the most votes.</li>
      </ol>
    </details>
    ${deckEditorHtml()}
    <p class="fine">Up to 10 players · no ads · runs in your browser</p>
  </div>`;
}

function roundsSegmentHtml(selected, action) {
  return [3, 5, 7, 10, 0].map((n) => `
    <button class="seg ${selected === n ? 'on' : ''}" data-act="${action}" data-v="${n}">${n === 0 ? '∞' : n}</button>`).join('');
}

function deckEditorHtml() {
  return `
  <details class="rules deck" ${deckOpen ? 'open' : ''}>
    <summary>Question deck <span class="count">${prompts.length}</span></summary>
    <p class="fine">One prompt per line. Use {player} for the subject's name.</p>
    <textarea id="deckText" rows="8" spellcheck="false">${esc(prompts.join('\n'))}</textarea>
    <div class="row">
      <button class="btn" data-act="saveDeck">Save deck</button>
      <button class="btn ghost" data-act="resetDeck">Reset</button>
    </div>
  </details>`;
}

function buildLobby(v) {
  return `
  <div class="screen">
    <div class="code-chip" data-act="copy" role="button" tabindex="0">
      <span class="code-label">Game code</span>
      <strong>${esc(v.code)}</strong>
      <span class="copy-hint">tap to copy invite link</span>
    </div>
    <div class="card">
      <h2>Players <span class="count" id="pcount"></span></h2>
      <ul class="players" id="players"></ul>
      ${v.isHost
        ? `<div class="field">
             <span>Rounds</span>
             <div class="segment">${roundsSegmentHtml(v.totalRounds, 'setRounds')}</div>
           </div>
           <button class="btn primary" id="startBtn" data-act="start">Start game</button>
           <p class="fine">Need at least 2 players to start.</p>
           <button class="btn ghost small" data-act="newGame">New game / new code</button>`
        : `<p class="waiting"><span class="dot"></span>Waiting for the host to start…</p>
           <p class="fine">${v.totalRounds ? v.totalRounds + ' rounds' : 'No round limit'}</p>`}
    </div>
    <p class="warn">${v.isHost
      ? 'Keep this tab open — the game lives in it. A refresh now will resume it.'
      : "Keep this tab open. If it drops, the game will try to reconnect you."}</p>
  </div>`;
}

function buildAnswer(v) {
  return `
  <div class="screen">
    <div class="round-bar"><span>${roundLabel(v)}</span><span>About <b>${esc(v.subject)}</b></span></div>
    <div class="card prompt"><p class="prompt-text">${esc(v.prompt)}</p></div>
    ${v.youAnswered ? `
      <div class="locked">
        <div class="check">✓</div>
        <p>Answer locked in</p>
        <p class="fine">Sit tight — no changing it now.</p>
      </div>` : `
      <div class="card">
        <textarea id="answerText" maxlength="120" rows="3" placeholder="Type your answer…"></textarea>
        <button class="btn primary" data-act="submitAnswer">Lock it in</button>
      </div>`}
    <p class="fine" id="progress"></p>
    ${v.isHost ? `
      <button class="btn ghost small" data-act="skip">${v.subjectAnswered ? 'Skip to voting' : 'Skip this round'}</button>
      <button class="btn ghost small" data-act="end">End game</button>` : ''}
  </div>`;
}

function buildVote(v) {
  return `
  <div class="screen">
    <div class="round-bar"><span>${roundLabel(v)}</span><span>Vote for your favourite</span></div>
    <div class="card prompt small"><p class="prompt-text">${esc(v.prompt)}</p></div>
    <ul class="answers">
      ${v.options.map((o, i) => `
        <li><button class="answer-btn ${o.mine ? 'mine' : ''}" data-act="vote" data-id="${esc(o.id)}" ${o.mine ? 'disabled' : ''}>
          <span class="idx">${String.fromCharCode(65 + i)}</span>
          <span>${esc(o.text)}</span>
          ${o.mine ? '<span class="own-tag">yours</span>' : ''}
        </button></li>`).join('')}
    </ul>
    ${v.myVote ? '<p class="fine center">Vote locked in. Waiting for the rest…</p>' : ''}
    <p class="fine" id="progress"></p>
    ${v.isHost ? `
      <button class="btn ghost small" data-act="skip">Reveal now</button>
      <button class="btn ghost small" data-act="end">End game</button>` : ''}
  </div>`;
}

function buildReveal(v) {
  const r = v.reveal;
  const ranked = [...v.players].sort((a, b) => b.score - a.score);
  return `
  <div class="screen">
    <div class="round-bar"><span>${roundLabel(v)}</span><span>Results</span></div>
    <div class="card prompt small"><p class="prompt-text">${esc(r.prompt)}</p></div>
    <ul class="answers reveal">
      ${r.answers.map((a, i) => `
        <li class="${a.top ? 'top-row' : ''}">
          <div class="ans-head">
            <span class="idx">${String.fromCharCode(65 + i)}</span>
            <span class="txt">${esc(a.text)}</span>
          </div>
          <div class="ans-meta">
            <span class="author">${esc(a.authorName)}</span>
            ${a.top ? '<span class="badge top">most votes</span>' : ''}
            <span class="badge">${a.voteCount} vote${a.voteCount === 1 ? '' : 's'}</span>
            ${a.voters.length ? `<span class="badge quiet">${a.voters.map(esc).join(', ')}</span>` : ''}
          </div>
        </li>`).join('')}
    </ul>
    <div class="deltas">
      ${r.deltas.length
        ? r.deltas.map((d) => `<span class="delta">${esc(d.name)} +${d.points}</span>`).join('')
        : '<span class="fine">No votes this round.</span>'}
    </div>
    <div class="mini-board">
      ${ranked.map((p) => `<div><span>${esc(p.name)}</span><span class="mono">${p.score}</span></div>`).join('')}
    </div>
    ${v.isHost
      ? (v.isLastRound
        ? '<button class="btn primary" data-act="end">Final scores</button>'
        : `<button class="btn primary" data-act="next">Next round</button>
           <button class="btn ghost small" data-act="end">End game</button>`)
      : `<p class="fine center">${v.isLastRound ? 'That was the last round.' : 'Waiting for the host…'}</p>`}
  </div>`;
}

function buildFinal(v) {
  const ranked = [...v.players].sort((a, b) => b.score - a.score);
  const medals = ['🥇', '🥈', '🥉'];
  return `
  <div class="screen">
    <h1 class="final-title">Final scores</h1>
    <div class="card">
      <ol class="board">
        ${ranked.map((p, i) => `<li>
          <span class="rank">${medals[i] || i + 1}</span>
          <span class="pname">${esc(p.name)}</span>
          <span class="score mono">${p.score}</span>
        </li>`).join('')}
      </ol>
    </div>
    ${v.isHost
      ? '<button class="btn primary" data-act="again">Play again</button>'
      : '<p class="fine center">Waiting for the host…</p>'}
  </div>`;
}

function roundLabel(v) {
  return v.totalRounds > 0 ? `Round ${v.round} of ${v.totalRounds}` : `Round ${v.round}`;
}

function showHome() {
  view = null;
  uiKey = 'home';
  app.innerHTML = buildHome();
}

function showReconnecting(msg) {
  uiKey = 'reconnect';
  app.innerHTML = `
  <div class="screen">
    <div class="reconnect">
      <div class="spinner"></div>
      <p>${esc(msg || 'Reconnecting…')}</p>
      <p class="fine">The host may be refreshing. This can take a few seconds.</p>
      <button class="btn ghost small" data-act="giveUp">Leave game</button>
    </div>
  </div>`;
}

/* ---------- networking: host ---------- */

function teardownPeer() {
  if (peer) {
    try { peer.removeAllListeners(); peer.destroy(); } catch { /* already gone */ }
    peer = null;
  }
  conn = null;
  conns.clear();
}

function createGame(name, totalRounds = 5) {
  teardownPeer();
  game = {
    code: null, phase: 'lobby', round: 0, totalRounds, players: [], subjectIndex: -1,
    prompt: '', answers: [], votes: {}, reveal: null, usedPrompts: [],
  };
  me = { role: 'host', name, id: null };
  hostId = null;
  openHostPeer(randomCode(), 0, false);
}

function resumeHost(saved) {
  game = saved.game;
  me = { role: 'host', name: saved.name, id: null };
  hostId = null;
  for (const p of game.players) p.connected = p.token === HOST_TOKEN;
  showReconnecting('Bringing your game back…');
  openHostPeer(game.code, 0, true);
}

function openHostPeer(code, attempt, isResume) {
  if (peer) {
    try { peer.removeAllListeners(); peer.destroy(); } catch { /* retry path */ }
  }
  hostId = null;
  const id = PREFIX + code;

  peer = new Peer(id, { config: { iceServers: ICE } });

  peer.on('open', () => {
    hostId = id;
    me.id = id;
    game.code = code;

    const hp = game.players.find((p) => p.token === HOST_TOKEN);
    if (hp) {
      hp.peerId = id;
      hp.connected = true;
      hp.name = me.name;
    } else {
      game.players.push({ token: HOST_TOKEN, peerId: id, name: me.name, score: 0, connected: true });
    }

    try { history.replaceState(null, '', '#' + code); } catch { /* file:// */ }
    sync();
    if (isResume) toast('Game resumed — code ' + code);
  });

  peer.on('connection', (c) => {
    conns.set(c.peer, c);
    c.on('data', (m) => onHostData(c, m));
    c.on('close', () => onHostClose(c));
    c.on('error', () => { /* transport error; close follows */ });
  });

  peer.on('disconnected', () => { try { peer.reconnect(); } catch { /* gone */ } });

  peer.on('error', (err) => {
    if (err.type === 'unavailable-id') {
      // The old code is held briefly after a reload; retry before giving up.
      if (attempt < 20) return setTimeout(() => openHostPeer(code, attempt + 1, isResume), 1200);
      if (isResume) {
        toast('Old code unavailable — starting a fresh lobby.');
        game.phase = 'lobby';
        game.subjectIndex = -1;
        for (const p of game.players) p.connected = p.token === HOST_TOKEN;
      }
      return openHostPeer(randomCode(), 0, false);
    }
    if (err.type === 'peer-unavailable') return;
    toast('Connection problem: ' + err.type);
  });
}

function onHostData(c, m) {
  if (!game) return;

  if (m.t === 'join') {
    const token = String(m.token || '').slice(0, 24) || playerToken();
    const name = String(m.name || '').trim().slice(0, 16) || 'Player';
    const existing = game.players.find((p) => p.token === token);

    if (existing) {
      existing.peerId = c.peer;
      existing.connected = true;
      if (name) existing.name = name;
      sync();
      return;
    }

    if (game.phase !== 'lobby') return safeSend(c, { t: 'error', msg: 'That game has already started.' });
    if (game.players.length >= MAX_PLAYERS) return safeSend(c, { t: 'error', msg: 'That game is full.' });

    game.players.push({ token, peerId: c.peer, name, score: 0, connected: true });
    sync();
    return;
  }

  const p = game.players.find((x) => x.peerId === c.peer);
  if (!p) return;

  if (m.t === 'answer' && game.phase === 'answer') {
    if (game.answers.some((a) => a.token === p.token)) return;
    const text = String(m.text || '').trim().slice(0, 120);
    if (!text) return;
    game.answers.push({ id: 'a' + (game.answers.length + 1), token: p.token, text });
    if (everyoneAnswered()) toVote();
    else sync();
    return;
  }

  if (m.t === 'vote' && game.phase === 'vote') {
    const target = game.answers.find((a) => a.id === m.answerId);
    if (!target) return;
    if (target.token === p.token) return;
    game.votes[p.token] = m.answerId;
    if (everyoneVoted()) toReveal();
    else sync();
  }
}

function onHostClose(c) {
  conns.delete(c.peer);
  if (!game) return;
  const p = game.players.find((x) => x.peerId === c.peer);
  if (!p) return;

  if (game.phase === 'lobby') {
    game.players = game.players.filter((x) => x !== p);
  } else {
    p.connected = false;
  }
  sync();
}

function safeSend(c, msg) {
  try { if (c.open) c.send(msg); } catch { /* peer vanished */ }
}

function persist() {
  if (!game || me?.role !== 'host') return;
  save('psych.host', { at: Date.now(), name: me.name, game });
}

/* ---------- game transitions ---------- */

function nameOf(token) {
  return game.players.find((p) => p.token === token)?.name || '?';
}

function connectedPlayers() {
  return game.players.filter((p) => p.connected);
}

function everyoneAnswered() {
  return connectedPlayers().every((p) => game.answers.some((a) => a.token === p.token));
}

function everyoneVoted() {
  const voters = connectedPlayers().filter((p) => game.answers.some((a) => a.token === p.token));
  return voters.length > 1 && voters.every((p) => game.votes[p.token]);
}

function nextSubjectIndex() {
  const n = game.players.length;
  for (let i = 1; i <= n; i++) {
    const idx = (game.subjectIndex + i) % n;
    if (game.players[idx].connected) return idx;
  }
  return (game.subjectIndex + 1) % n;
}

function startGame() {
  const first = game.players.findIndex((p) => p.connected);
  if (first < 0 || connectedPlayers().length < 2) return toast('Need at least 2 players.');
  game.round = 1;
  game.subjectIndex = first;
  game.answers = [];
  game.votes = {};
  game.reveal = null;
  game.usedPrompts = [];
  game.prompt = pickPrompt(game.players[first].name);
  game.phase = 'answer';
  sync();
}

function toVote() {
  game.answers = shuffle(game.answers);
  game.votes = {};
  game.phase = 'vote';
  sync();
}

function toReveal() {
  const counts = {};
  for (const answerId of Object.values(game.votes)) counts[answerId] = (counts[answerId] || 0) + 1;
  const best = Math.max(0, ...Object.values(counts));

  const scores = new Map();
  for (const a of game.answers) scores.set(a.token, { token: a.token, name: nameOf(a.token), points: 0 });
  for (const a of game.answers) {
    const entry = scores.get(a.token);
    if (entry) entry.points += counts[a.id] || 0;
  }
  if (best > 0) {
    for (const a of game.answers) {
      if ((counts[a.id] || 0) === best) scores.get(a.token).points += 1;
    }
  }

  const deltas = [...scores.values()].filter((d) => d.points > 0);
  for (const d of deltas) {
    const p = game.players.find((x) => x.token === d.token);
    if (p) p.score += d.points;
  }

  game.reveal = {
    prompt: game.prompt,
    answers: game.answers.map((a) => ({
      id: a.id,
      text: a.text,
      authorName: nameOf(a.token),
      voteCount: counts[a.id] || 0,
      top: best > 0 && (counts[a.id] || 0) === best,
      voters: Object.entries(game.votes)
        .filter(([, aid]) => aid === a.id)
        .map(([token]) => nameOf(token)),
    })),
    deltas,
  };
  game.phase = 'reveal';
  sync();
}

function isLastRound() {
  return game.totalRounds > 0 && game.round >= game.totalRounds;
}

function nextRound() {
  if (isLastRound()) return endGame();
  game.round += 1;
  game.subjectIndex = nextSubjectIndex();
  game.answers = [];
  game.votes = {};
  game.reveal = null;
  game.prompt = pickPrompt(game.players[game.subjectIndex].name);
  game.phase = 'answer';
  sync();
}

function skipRound() {
  if (isLastRound()) {
    toast('Last round skipped — ending game.');
    return endGame();
  }
  game.round += 1;
  game.subjectIndex = nextSubjectIndex();
  game.answers = [];
  game.votes = {};
  game.reveal = null;
  game.prompt = pickPrompt(game.players[game.subjectIndex].name);
  game.phase = 'answer';
  toast('Round skipped — no answer from the subject.');
  sync();
}

function forceAdvance() {
  if (game.phase === 'vote') return toReveal();
  if (game.phase === 'answer') {
    const subject = game.players[game.subjectIndex];
    const answered = subject && game.answers.some((a) => a.token === subject.token);
    return answered ? toVote() : skipRound();
  }
}

function endGame() {
  game.phase = 'final';
  sync();
}

function resetToLobby() {
  game.players = game.players.filter((p) => p.connected);
  for (const p of game.players) p.score = 0;
  game.phase = 'lobby';
  game.round = 0;
  game.subjectIndex = -1;
  game.answers = [];
  game.votes = {};
  game.reveal = null;
  game.prompt = '';
  game.usedPrompts = [];
  sync();
}

function pickPrompt(subjectName) {
  if (!prompts.length) prompts = defaultPrompts;
  let pool = prompts.filter((p) => !game.usedPrompts.includes(p));
  if (!pool.length) { game.usedPrompts = []; pool = prompts; }
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  game.usedPrompts.push(chosen);
  return chosen.replace(/\{player\}/g, subjectName);
}

/* ---------- views ---------- */

function viewFor(token) {
  const g = game;
  const subject = g.subjectIndex >= 0 ? g.players[g.subjectIndex] : null;
  const base = {
    code: g.code,
    phase: g.phase,
    round: g.round,
    you: token,
    isHost: token === HOST_TOKEN,
    totalRounds: g.totalRounds || 0,
    isLastRound: (g.totalRounds || 0) > 0 && g.round >= g.totalRounds,
    players: g.players.map((p) => ({
      token: p.token, name: p.name, score: p.score, connected: p.connected, host: p.token === HOST_TOKEN,
    })),
    subject: subject ? subject.name : null,
  };

  if (g.phase === 'lobby' || g.phase === 'final') return base;

  base.prompt = g.prompt;

  if (g.phase === 'answer') {
    base.answered = g.answers.map((a) => a.token);
    base.youAnswered = base.answered.includes(token);
    base.subjectAnswered = !!subject && base.answered.includes(subject.token);
    return base;
  }

  if (g.phase === 'vote') {
    base.options = g.answers.map((a) => ({
      id: a.id, text: a.text, mine: a.token === token,
    }));
    base.myVote = g.votes[token] || null;
    base.voteCount = Object.keys(g.votes).length;
    base.voteTotal = g.answers.length;
    return base;
  }

  if (g.phase === 'reveal') {
    base.reveal = g.reveal;
    return base;
  }

  return base;
}

function sync() {
  if (!game) return;
  for (const [pid, c] of conns) {
    const p = game.players.find((x) => x.peerId === pid);
    if (p) safeSend(c, { t: 'view', v: viewFor(p.token) });
  }
  render(viewFor(HOST_TOKEN));
  persist();
}

/* ---------- networking: client ---------- */

function startSession(code, name, isRejoin) {
  save('psych.session', { code, name });
  me = { role: 'player', name, id: null };
  sess = { code, name, token: playerToken(), deadline: Date.now() + RECONNECT_WINDOW };
  draft = '';
  showReconnecting(isRejoin ? 'Reconnecting to the game…' : 'Joining the game…');
  openConn();
}

function openConn() {
  const gen = ++connectGen;
  const st = sess;
  if (!st) return;

  teardownPeer();

  peer = new Peer({ config: { iceServers: ICE } });

  peer.on('open', () => {
    if (gen !== connectGen) return;
    conn = peer.connect(PREFIX + st.code, { reliable: true });

    conn.on('open', () => {
      if (gen !== connectGen) return;
      st.deadline = Date.now() + RECONNECT_WINDOW;
      conn.send({ t: 'join', name: st.name, token: st.token });
    });

    conn.on('data', (m) => { if (gen === connectGen) onClientData(m); });
    conn.on('close', () => { if (gen === connectGen) scheduleRetry(); });
    conn.on('error', () => { if (gen === connectGen) scheduleRetry(); });
  });

  peer.on('error', (err) => {
    if (gen !== connectGen) return;
    const fatal = err.type === 'unavailable-id';
    if (fatal) return giveUp('Could not start a connection.');
    scheduleRetry();
  });

  setTimeout(() => {
    if (gen === connectGen && !(conn && conn.open)) scheduleRetry();
  }, 8000);
}

function scheduleRetry() {
  if (!sess) return;
  if (Date.now() > sess.deadline) return giveUp('The host did not come back.');
  connectGen++;
  showReconnecting('Reconnecting to the game…');
  clearTimeout(retryTimer);
  retryTimer = setTimeout(openConn, 1500);
}

function onClientData(m) {
  if (m.t === 'view') {
    me.id = m.v.you;
    if (sess) sess.deadline = Date.now() + RECONNECT_WINDOW;
    render(m.v);
  } else if (m.t === 'error') {
    giveUp(m.msg);
  }
}

function giveUp(msg) {
  sess = null;
  connectGen++;
  clearTimeout(retryTimer);
  teardownPeer();
  drop('psych.session');
  showHome();
  if (msg) toast(msg);
}

/* ---------- actions ---------- */

function send(m) {
  if (me && me.role === 'host') onHostData({ peer: hostId, open: true, send() {} }, m);
  else if (conn && conn.open) conn.send(m);
}

function hostAct(action) {
  if (!me || me.role !== 'host' || !game) return;
  if (action === 'start') startGame();
  else if (action === 'next') nextRound();
  else if (action === 'skip') forceAdvance();
  else if (action === 'end') endGame();
  else if (action === 'again') resetToLobby();
  else if (action === 'newGame') {
    const name = me.name;
    const rounds = game.totalRounds;
    drop('psych.host');
    createGame(name, rounds);
  }
}

async function act(name, ds) {
  const nameVal = () => (document.getElementById('name')?.value || '').trim();
  const codeVal = () => (document.getElementById('code')?.value || '').trim().toLowerCase();

  switch (name) {
    case 'create': {
      const n = nameVal();
      if (!n) return toast('Enter your name first.');
      createGame(n, createRounds);
      break;
    }
    case 'join': {
      const n = nameVal();
      if (!n) return toast('Enter your name first.');
      const c = codeVal();
      if (!/^[a-z0-9]{4}$/.test(c)) return toast('Enter the 4-letter game code.');
      startSession(c, n, false);
      break;
    }
    case 'giveUp':
      giveUp();
      break;
    case 'copy': {
      const code = view?.code || game?.code || '';
      if (!code) break;
      const link = location.origin + location.pathname + '#' + code;
      try { await navigator.clipboard.writeText(link); toast('Invite link copied'); }
      catch { toast(link); }
      break;
    }
    case 'submitAnswer': {
      const text = (document.getElementById('answerText')?.value || '').trim();
      if (!text) return toast('Write something first.');
      draft = '';
      send({ t: 'answer', text });
      break;
    }
    case 'vote':
      send({ t: 'vote', answerId: ds.id });
      break;
    case 'pickRounds': {
      createRounds = Number(ds.v) || 0;
      save('psych.rounds', createRounds);
      for (const b of document.querySelectorAll('.seg[data-act="pickRounds"]')) {
        b.classList.toggle('on', Number(b.dataset.v) === createRounds);
      }
      break;
    }
    case 'setRounds':
      if (me?.role === 'host' && game && game.phase === 'lobby') {
        game.totalRounds = Number(ds.v) || 0;
        sync();
      }
      break;
    case 'saveDeck': {
      const list = (document.getElementById('deckText')?.value || '')
        .split('\n').map((s) => s.trim()).filter(Boolean);
      if (list.length < 5) return toast('Add at least 5 prompts.');
      prompts = list;
      save('psych.deck', list, localStorage);
      deckOpen = true;
      showHome();
      toast(`Deck saved — ${list.length} prompts`);
      break;
    }
    case 'resetDeck':
      prompts = defaultPrompts;
      drop('psych.deck', localStorage);
      deckOpen = true;
      showHome();
      toast('Default deck restored');
      break;
    case 'start':
    case 'next':
    case 'skip':
    case 'end':
    case 'again':
    case 'newGame':
      hostAct(name);
      break;
  }
}

/* ---------- boot ---------- */

app.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  act(el.dataset.act, el.dataset);
});

app.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (e.target.id === 'code') { e.preventDefault(); act('join', {}); }
  if (e.target.id === 'name') { e.preventDefault(); document.getElementById('code')?.focus(); }
});

app.addEventListener('input', (e) => {
  if (e.target.id === 'answerText') draft = e.target.value;
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') keepAwake();
});

window.addEventListener('beforeunload', (e) => {
  if (me?.role === 'host' && game && game.phase !== 'lobby') {
    e.preventDefault();
    e.returnValue = '';
  }
});

async function init() {
  keepAwake();

  try {
    const res = await fetch('questions.json');
    const data = await res.json();
    if (Array.isArray(data) && data.length) defaultPrompts = data;
  } catch { /* offline or blocked; built-in prompts are fine */ }

  const savedDeck = load('psych.deck', localStorage);
  if (Array.isArray(savedDeck) && savedDeck.length) prompts = savedDeck;
  if (!prompts.length) prompts = defaultPrompts;

  const savedRounds = load('psych.rounds');
  if (typeof savedRounds === 'number' && savedRounds >= 0) createRounds = savedRounds;

  prefillCode = (location.hash.replace('#', '') || '').toLowerCase().slice(0, 4);
  if (!/^[a-z0-9]{4}$/.test(prefillCode)) prefillCode = '';

  const hostSaved = load('psych.host');
  if (hostSaved && hostSaved.game && hostSaved.game.code && Date.now() - (hostSaved.at || 0) < RESUME_TTL) {
    resumeHost(hostSaved);
    return;
  }

  const session = load('psych.session');
  if (session && session.code && session.name && /^[a-z0-9]{4}$/.test(session.code)) {
    startSession(session.code, session.name, true);
    return;
  }

  showHome();
}

init();
