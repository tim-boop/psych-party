'use strict';

/* Host-authoritative party game. The host browser owns state; players are
   thin clients over a PeerJS data channel. No server, no backend. */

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

/* ---------- helpers ---------- */

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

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
  const key = [v.phase, v.round, v.youAnswered ? 1 : 0, v.myVote || ''].join(':');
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
    if (start) start.disabled = v.players.length < 2;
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
      <span class="pname">${esc(p.name)}${p.id === v.you ? ' <em>(you)</em>' : ''}</span>
      ${p.host ? '<span class="host-tag">host</span>' : ''}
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
        ? `<button class="btn primary" id="startBtn" data-act="start">Start game</button>
           <p class="fine">Need at least 2 players to start.</p>`
        : `<p class="waiting"><span class="dot"></span>Waiting for the host to start…</p>`}
    </div>
  </div>`;
}

function buildAnswer(v) {
  return `
  <div class="screen">
    <div class="round-bar"><span>Round ${v.round}</span><span>About <b>${esc(v.subject)}</b></span></div>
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
    ${v.isHost ? '<button class="btn ghost small" data-act="skip">Skip waiting</button>' : ''}
  </div>`;
}

function buildVote(v) {
  return `
  <div class="screen">
    <div class="round-bar"><span>Round ${v.round}</span><span>Vote for your favourite</span></div>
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
    ${v.isHost ? '<button class="btn ghost small" data-act="skip">Reveal now</button>' : ''}
  </div>`;
}

function buildReveal(v) {
  const r = v.reveal;
  const ranked = [...v.players].sort((a, b) => b.score - a.score);
  return `
  <div class="screen">
    <div class="round-bar"><span>Round ${v.round}</span><span>Results</span></div>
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
      ? `<button class="btn primary" data-act="next">Next round</button>
         <button class="btn ghost small" data-act="end">End game</button>`
      : '<p class="fine center">Waiting for the host…</p>'}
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

function showHome() {
  view = null;
  uiKey = 'home';
  app.innerHTML = buildHome();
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

function createGame(name) {
  teardownPeer();
  game = {
    code: null, phase: 'lobby', round: 0, players: [], subjectIndex: -1,
    prompt: '', answers: [], votes: {}, reveal: null, usedPrompts: [],
  };
  me = { role: 'host', name, id: null };
  hostId = null;
  startHostPeer(0);
}

function startHostPeer(attempt) {
  const code = randomCode();
  const id = PREFIX + code;

  if (peer) {
    try { peer.removeAllListeners(); peer.destroy(); } catch { /* retry path */ }
  }

  peer = new Peer(id, { config: { iceServers: ICE } });

  peer.on('open', () => {
    hostId = id;
    me.id = id;
    game.code = code;
    game.players = [{ id: hostId, name: me.name, score: 0, connected: true }];
    try { history.replaceState(null, '', '#' + code); } catch { /* file:// */ }
    sync();
  });

  peer.on('connection', (c) => {
    conns.set(c.peer, c);
    c.on('data', (m) => onHostData(c, m));
    c.on('close', () => onHostClose(c));
    c.on('error', () => { /* transport error; close follows */ });
  });

  peer.on('disconnected', () => { try { peer.reconnect(); } catch { /* gone */ } });

  peer.on('error', (err) => {
    if (err.type === 'unavailable-id' && attempt < 6) return startHostPeer(attempt + 1);
    if (err.type === 'peer-unavailable') return;
    toast('Connection problem: ' + err.type);
  });
}

function onHostData(c, m) {
  if (!game) return;

  if (m.t === 'join') {
    if (game.phase !== 'lobby') return safeSend(c, { t: 'error', msg: 'That game has already started.' });
    if (game.players.some((p) => p.id === c.peer)) return;
    if (game.players.length >= MAX_PLAYERS) return safeSend(c, { t: 'error', msg: 'That game is full.' });
    const name = String(m.name || '').trim().slice(0, 16) || 'Player';
    game.players.push({ id: c.peer, name, score: 0, connected: true });
    sync();
    return;
  }

  const p = game.players.find((x) => x.id === c.peer);
  if (!p) return;

  if (m.t === 'answer' && game.phase === 'answer') {
    if (game.answers.some((a) => a.playerId === p.id)) return;
    const text = String(m.text || '').trim().slice(0, 120);
    if (!text) return;
    game.answers.push({ id: 'a' + (game.answers.length + 1), playerId: p.id, text });
    if (everyoneAnswered()) toVote();
    else sync();
    return;
  }

  if (m.t === 'vote' && game.phase === 'vote') {
    const target = game.answers.find((a) => a.id === m.answerId);
    if (!target) return;
    if (target.playerId === p.id) return;
    game.votes[p.id] = m.answerId;
    if (everyoneVoted()) toReveal();
    else sync();
  }
}

function onHostClose(c) {
  conns.delete(c.peer);
  if (!game) return;
  const p = game.players.find((x) => x.id === c.peer);
  if (!p) return;
  if (game.phase === 'lobby') {
    game.players = game.players.filter((x) => x.id !== c.peer);
  } else {
    p.connected = false;
  }
  sync();
}

function safeSend(c, msg) {
  try { if (c.open) c.send(msg); } catch { /* peer vanished */ }
}

/* ---------- game transitions ---------- */

function nameOf(id) {
  return game.players.find((p) => p.id === id)?.name || '?';
}

function connectedPlayers() {
  return game.players.filter((p) => p.connected);
}

function everyoneAnswered() {
  return connectedPlayers().every((p) => game.answers.some((a) => a.playerId === p.id));
}

function everyoneVoted() {
  const voters = connectedPlayers().filter((p) => game.answers.some((a) => a.playerId === p.id));
  return voters.length > 1 && voters.every((p) => game.votes[p.id]);
}

function startGame() {
  if (game.players.length < 2) return toast('Need at least 2 players.');
  game.round = 1;
  game.subjectIndex = 0;
  game.answers = [];
  game.votes = {};
  game.reveal = null;
  game.usedPrompts = [];
  game.prompt = pickPrompt(game.players[0].name);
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
  for (const a of game.answers) {
    scores.set(a.playerId, { id: a.playerId, name: nameOf(a.playerId), points: 0 });
  }
  for (const a of game.answers) {
    const entry = scores.get(a.playerId);
    if (entry) entry.points += counts[a.id] || 0;
  }
  if (best > 0) {
    for (const a of game.answers) {
      if ((counts[a.id] || 0) === best) scores.get(a.playerId).points += 1;
    }
  }

  const deltas = [...scores.values()].filter((d) => d.points > 0);
  for (const d of deltas) {
    const p = game.players.find((x) => x.id === d.id);
    if (p) p.score += d.points;
  }

  game.reveal = {
    prompt: game.prompt,
    answers: game.answers.map((a) => ({
      id: a.id,
      text: a.text,
      authorName: nameOf(a.playerId),
      voteCount: counts[a.id] || 0,
      top: best > 0 && (counts[a.id] || 0) === best,
      voters: Object.entries(game.votes)
        .filter(([, aid]) => aid === a.id)
        .map(([pid]) => nameOf(pid)),
    })),
    deltas,
  };
  game.phase = 'reveal';
  sync();
}

function nextRound() {
  game.round += 1;
  game.subjectIndex = (game.subjectIndex + 1) % game.players.length;
  game.answers = [];
  game.votes = {};
  game.reveal = null;
  game.prompt = pickPrompt(game.players[game.subjectIndex].name);
  game.phase = 'answer';
  sync();
}

function forceAdvance() {
  if (game.phase === 'vote') return toReveal();
  if (game.phase === 'answer') {
    const subject = game.players[game.subjectIndex];
    if (!game.answers.some((a) => a.playerId === subject.id)) {
      return toast("The subject hasn't answered yet.");
    }
    return toVote();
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

function viewFor(playerId) {
  const g = game;
  const subject = g.subjectIndex >= 0 ? g.players[g.subjectIndex] : null;
  const base = {
    code: g.code,
    phase: g.phase,
    round: g.round,
    you: playerId,
    isHost: playerId === hostId,
    players: g.players.map((p) => ({
      id: p.id, name: p.name, score: p.score, connected: p.connected, host: p.id === hostId,
    })),
    subject: subject ? subject.name : null,
  };

  if (g.phase === 'lobby' || g.phase === 'final') return base;

  base.prompt = g.prompt;

  if (g.phase === 'answer') {
    base.answered = g.answers.map((a) => a.playerId);
    base.youAnswered = base.answered.includes(playerId);
    return base;
  }

  if (g.phase === 'vote') {
    base.options = g.answers.map((a) => ({
      id: a.id, text: a.text, mine: a.playerId === playerId,
    }));
    base.myVote = g.votes[playerId] || null;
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
  for (const [pid, c] of conns) safeSend(c, { t: 'view', v: viewFor(pid) });
  render(viewFor(hostId));
}

/* ---------- networking: client ---------- */

function joinGame(name, code) {
  teardownPeer();
  me = { role: 'player', name, id: null };
  const target = PREFIX + code;

  peer = new Peer({ config: { iceServers: ICE } });

  peer.on('open', () => {
    conn = peer.connect(target, { reliable: true });
    const timer = setTimeout(() => {
      if (!conn || !conn.open) failJoin('Could not reach that game. Check the code.');
    }, 20000);

    conn.on('open', () => {
      clearTimeout(timer);
      conn.send({ t: 'join', name });
      try { history.replaceState(null, '', '#' + code); } catch { /* file:// */ }
    });

    conn.on('data', (m) => {
      if (m.t === 'view') {
        me.id = m.v.you;
        render(m.v);
      } else if (m.t === 'error') {
        failJoin(m.msg);
      }
    });

    conn.on('close', () => { if (!view) failJoin('Lost connection to the host.'); });
  });

  peer.on('error', (err) => {
    if (err.type === 'peer-unavailable') failJoin('No game found with that code.');
    else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
      failJoin('Connection problem — try again.');
    }
  });

  toast('Connecting…');
}

function failJoin(msg) {
  teardownPeer();
  showHome();
  toast(msg);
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
}

async function act(name, ds) {
  const nameVal = () => (document.getElementById('name')?.value || '').trim();
  const codeVal = () => (document.getElementById('code')?.value || '').trim().toLowerCase();

  switch (name) {
    case 'create': {
      const n = nameVal();
      if (!n) return toast('Enter your name first.');
      createGame(n);
      break;
    }
    case 'join': {
      const n = nameVal();
      if (!n) return toast('Enter your name first.');
      const c = codeVal();
      if (!/^[a-z0-9]{4}$/.test(c)) return toast('Enter the 4-letter game code.');
      joinGame(n, c);
      break;
    }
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
    case 'saveDeck': {
      const list = (document.getElementById('deckText')?.value || '')
        .split('\n').map((s) => s.trim()).filter(Boolean);
      if (list.length < 5) return toast('Add at least 5 prompts.');
      prompts = list;
      try { localStorage.setItem('psych.deck', JSON.stringify(list)); } catch { /* private mode */ }
      deckOpen = true;
      showHome();
      toast(`Deck saved — ${list.length} prompts`);
      break;
    }
    case 'resetDeck':
      prompts = defaultPrompts;
      try { localStorage.removeItem('psych.deck'); } catch { /* private mode */ }
      deckOpen = true;
      showHome();
      toast('Default deck restored');
      break;
    case 'start':
    case 'next':
    case 'skip':
    case 'end':
    case 'again':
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
  try {
    const res = await fetch('questions.json');
    const data = await res.json();
    if (Array.isArray(data) && data.length) defaultPrompts = data;
  } catch { /* offline or blocked; built-in prompts are fine */ }

  try {
    const saved = JSON.parse(localStorage.getItem('psych.deck') || 'null');
    if (Array.isArray(saved) && saved.length) prompts = saved;
  } catch { /* corrupt entry; ignore */ }

  if (!prompts.length) prompts = defaultPrompts;

  prefillCode = (location.hash.replace('#', '') || '').toLowerCase().slice(0, 4);
  if (!/^[a-z0-9]{4}$/.test(prefillCode)) prefillCode = '';
  showHome();
  keepAwake();
}

init();
