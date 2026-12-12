'use strict';

/* Host-authoritative party game over a public MQTT-over-WSS relay.
   The host browser owns state; players publish actions and receive their own
   view. No server, no accounts, no NAT traversal.

   Topics:
     <root>/<code>/in            players -> host (join, answer, vote, bye)
     <root>/<code>/out/<token>   host -> one player (that player's view)

   Identity is a per-tab token, so a refresh re-attaches to the same seat. */

const BROKERS = [
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://mqtt.eclipseprojects.io:443/mqtt',
];

const TOPIC_ROOT = 'shoutouts';
const CODE_LEN = 4;
const CODE_WORDS = `able ache acid acre aged aide airy ally also alto amid arch area army arts atom aunt auto avid away axis
baby back bake bald ball band bank bare barn base bass bath bead beak beam bean bear beat bell belt bend bent best bike bill bind bird bite blot blow blue blur boat body boil bold bolt bond bone book boom boot bore born boss both bout bowl brew brow bulb bulk bull bump burn bury bush bust busy byte
cafe cage cake calf call calm came camp cane cape card care cart case cash cast cave cell cent chap char chat chef chew chin chip chop cite city clad clap claw clay clip club clue coal coat code coil coin cold cola come cone cook cool cope copy cord core cork corn cost cosy crab crew crib crop crow cube cult curb cure curl cute
dare dark dart dash data date dawn deal dean dear debt deck deed deep deer deft dent deny desk dial dice diet dine dirt disc dish disk dive dock dome done door dose dove down drag draw drew drip drop drum dual duck duel duet duke dull dump dune dusk dust duty
each earl earn ease east easy echo edge edit else emit envy even ever exam exit
face fact fade fail fair fake fall fame fang fare farm fast fate fear feat feed feel feet fell felt fern file fill film find fine fire firm fish five flag flap flat flaw flea fled flee flew flex flip flow foam foil fold folk fond font food fool foot ford fork form fort four free frog from fuel full fund fury fuse fuss fuzz
gain gala game gang gate gave gaze gear gene gift girl give glad glee glow glue goal goat goes gold golf gone good gown grab gram gray grew grey grid grim grin grip grit grow gulf gulp guru guys
hail hair half hall halo halt hand hang hard hare harm harp haul have hawk haze head heal heap hear heat heel held helm help herb herd here hero hers hide high hike hill hint hire hive hold hole holy home hone hood hoof hook hoop hope hops horn hose host hour huge hulk hull hunt hurl hurt hush husk hymn
icon idea idle idol inch info into iris iron isle item
jack jade jail jazz jeep jest jets join joke jolt jump junk jury just
keen keep kept kick kiln kind king kiss kite knee knew knit knob knot know
lace lack lady laid lake lamb lame lamp land lane last late lava lawn lead leaf lean leap left lend lens lent less life lift like limb lime line link lint lion lips list live load loaf loan lock loft logo lone long look loom loop loot lord lose loss lost loud love luck lump lung lure lush
made mail main make male mall malt mane many maps mare mark mars mask mass mast mate math maze meal mean meat meet meld melt memo mend menu mere mesh mess mild mile milk mill mind mine mint mist mood moon moor moot more moss most moth move mule mute
nail name nape nave near neat neck need nest news next nice nick nine node none noon norm nose note noun nova
oats obey odds once only onto ooze open oral oven over
pace pack page paid pail pain pair pale palm pane park part pass past path pave pawn peak pear peat peck peel peer pelt perk pest pets pick pier pike pile pill pine pink pint pipe pits plan play plea plot plow ploy plug plum plus poem poet poke pole poll pond pony pool poor pope pore pork port pose post pour pray prep prey prim prop pull pulp pump punt pure push
quit quiz
race rack raft rage raid rail rain rake ramp rang rank rant rare rate rave read real ream reap rear reed reef reel rein rely rent rest ribs rice rich ride rife rift ring rink riot ripe rise risk rite road roam roar robe rock rode role roll roof rook room root rope rose rout ruby rude ruin rule rune rung rush rust
sack safe sage said sail sale salt same sand sane sang sank save scan scar seal seam seat seed seek seem seen self sell semi send sent ship shoe shop shot show shut sick side sift sigh sign silk sing sink sire site size skew skid slam slap sled slew slid slim slip slot slow snap snug soap soar sock soda sofa soft soil sold sole some song soon sort soul soup sour span spar spin spot spun spur star stay stem step stew stir stop stub stud stun such suit sung sunk sure swan swap swim
tack tail take tale talk tall tame tank tape task team tear tech tell tend tent term test text than that thaw them then they thin this thus tide tidy tied tile till tilt time tiny tire told toll tomb tone took tool torn toss tour town tree trek trim trio trip trot true tube tuck tuna tune turf turn tusk twin type
ugly undo unit unto upon urge used user
vain vale vary vase vast veil vein vent verb very vest veto vibe vice view vine visa void volt vote
wage wait wake walk wall wand want ward warm warn warp wash wasp wave wavy ways weak wear weed week weep well went were west what when whim whip whom wick wide wife wild will wind wing wink wipe wire wise wish with wolf wood wool word wore work worm worn wrap wren
yard yarn yeah year yell yelp yoga your yule
zero zest zinc zone zoom`.split(/\s+/);
const MAX_PLAYERS = 10;
const HOST_TOKEN = 'host';
const RESUME_TTL = 12 * 3600 * 1000;
const HEARTBEAT_MS = 8000;
const HOST_SILENCE_MS = 20000;
const JOIN_TIMEOUT_MS = 22000;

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

let defaultDeck = [];
let categories = [];
let selected = new Set();
let openCats = new Set();
let deckOpen = false;
let draft = '';
let uiKey = '';

let broker = null;
let heartTimer = null;
let watchdogTimer = null;
let lastHeard = 0;

let me = null;
let game = null;
let view = null;
let wakeLock = null;
let prefillCode = '';
let createRounds = 5;
let homeError = '';

let sess = null;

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
  return CODE_WORDS[Math.floor(Math.random() * CODE_WORDS.length)];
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

/* ---------- question deck ---------- */

function normalizeDeck(data) {
  if (!Array.isArray(data)) return [];
  if (data.every((x) => typeof x === 'string')) {
    const list = data.filter((p) => typeof p === 'string' && p.trim());
    return list.length ? [{ name: 'Questions', prompts: list }] : [];
  }
  return data
    .filter((c) => c && Array.isArray(c.prompts))
    .map((c) => ({
      name: String(c.name || 'Other'),
      prompts: c.prompts.filter((p) => typeof p === 'string' && p.trim()),
    }))
    .filter((c) => c.prompts.length);
}

function allPrompts() {
  return categories.flatMap((c) => c.prompts);
}

function persistSelection() {
  save('psych.selected', [...selected]);
}

/* ---------- relay transport ---------- */

const topicIn = (code) => `${TOPIC_ROOT}/${code}/in`;
const topicOut = (code, token) => `${TOPIC_ROOT}/${code}/out/${token}`;

function brokerOverride() {
  try {
    const p = new URLSearchParams(location.search).get('broker');
    return p ? [p] : null;
  } catch { return null; }
}

function connectRelay(extra, cb) {
  if (typeof mqtt === 'undefined') return cb(new Error('relay unavailable'));

  const urls = (brokerOverride() || BROKERS).slice();
  const opts = Object.assign({
    connectTimeout: 8000,
    reconnectPeriod: 2000,
    clean: true,
    clientId: 'pp' + Math.random().toString(16).slice(2, 12),
  }, extra || {});

  let done = false;
  let failed = 0;
  const clients = [];

  const giveUpIfAllFailed = () => {
    if (done) return;
    failed += 1;
    if (failed >= urls.length) {
      done = true;
      cb(new Error('relay unreachable'));
    }
  };

  for (const url of urls) {
    let client;
    try {
      client = mqtt.connect(url, Object.assign({}, opts));
    } catch {
      giveUpIfAllFailed();
      continue;
    }
    clients.push(client);

    let settled = false;
    let timer = null;

    const lose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.end(true); } catch { /* gone */ }
      giveUpIfAllFailed();
    };

    timer = setTimeout(lose, 8000);

    client.on('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (done) {
        try { client.end(true); } catch { /* gone */ }
        return;
      }
      done = true;
      for (const other of clients) {
        if (other === client) continue;
        try { other.end(true); } catch { /* gone */ }
      }
      cb(null, client, url);
    });

    client.on('close', lose);
    client.on('error', () => { /* surfaced via close or timeout */ });
  }
}

function publish(topic, obj) {
  if (!broker || !broker.connected) return;
  try { broker.publish(topic, JSON.stringify(obj), { qos: 1 }); } catch { /* dropped */ }
}

function teardownRelay() {
  clearInterval(heartTimer);
  clearInterval(watchdogTimer);
  if (broker) {
    try { broker.removeAllListeners(); broker.end(true); } catch { /* gone */ }
    broker = null;
  }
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

function roundLabel(v) {
  return v.totalRounds > 0 ? `Round ${v.round} of ${v.totalRounds}` : `Round ${v.round}`;
}

function playersHtml(v) {
  return v.players.map((p) => `
    <li class="${p.connected ? '' : 'off'}">
      <span class="avatar" style="--h:${hue(p.name)}">${esc(initials(p.name))}</span>
      <span class="pname">${esc(p.name)}${p.token === v.you ? ' <em>(you)</em>' : ''}</span>
      ${p.host ? '<span class="host-tag">host</span>' : ''}
      ${p.connected ? '' : '<span class="off-tag">away</span>'}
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
      <h1>Shout<span>outs</span></h1>
      <p class="tag">Everyone answers. Everyone votes. Funniest wins.</p>
    </header>
    ${homeError ? `<p class="err">${esc(homeError)}</p>` : ''}
    <div class="card">
      <label class="field">
        <span>Your name</span>
        <input id="name" maxlength="16" placeholder="e.g. Tim" autocomplete="nickname">
      </label>
      <label class="field">
        <span>Game word</span>
        <input id="code" class="code-input" maxlength="${CODE_LEN}" placeholder="word" autocapitalize="none" autocomplete="off" spellcheck="false" value="${esc(prefillCode)}">
      </label>
      <button class="btn primary" data-act="join">Join game</button>
      <div class="or"><span>or host one</span></div>
      <div class="field">
        <span>Rounds</span>
        <div class="segment">${roundsSegmentHtml(createRounds, 'pickRounds')}</div>
      </div>
      <button class="btn small" data-act="picker">Choose questions · ${selected.size}</button>
      <button class="btn" data-act="create">Create a game</button>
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
    <summary>Question deck <span class="count">${allPrompts().length}</span></summary>
    <p class="fine">One prompt per line. Use {player} for the subject's name.</p>
    <textarea id="deckText" rows="8" spellcheck="false">${esc(allPrompts().join('\n'))}</textarea>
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
      <span class="code-label">Game word</span>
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
           <button class="btn ghost small" data-act="newGame">New game / new word</button>`
        : `<p class="waiting"><span class="dot"></span>Waiting for the host to start…</p>
           <p class="fine">${v.totalRounds ? v.totalRounds + ' rounds' : 'No round limit'}</p>`}
    </div>
    <p class="warn">${v.isHost
      ? 'Keep this tab open — the game lives in it. A refresh now will resume it.'
      : 'You can refresh this tab without losing your seat.'}</p>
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
      <button class="btn ghost small" data-act="end">End game</button>`
      : '<button class="btn small" data-act="leave">Leave game</button>'}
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
    ${v.isHost
      ? `<button class="btn ghost small" data-act="skip">Reveal now</button>
         <button class="btn ghost small" data-act="end">End game</button>`
      : '<button class="btn small" data-act="leave">Leave game</button>'}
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

/* ---------- question picker ---------- */

function showPicker() {
  if (game || sess) return;
  view = null;
  uiKey = 'picker';
  openCats = new Set();
  app.innerHTML = buildPicker();
}

function buildPicker() {
  const total = allPrompts().length;
  return `
  <div class="screen">
    <header class="hero picker-hero">
      <h1>Choose questions</h1>
      <p class="tag" id="pickSum">${selected.size} of ${total} selected</p>
    </header>
    <div class="picker-actions">
      <button class="btn small" data-act="selectAll">Select all</button>
      <button class="btn small" data-act="clearAll">Clear all</button>
    </div>
    <div class="picker-cats">
      ${categories.map((c, ci) => {
        const on = c.prompts.filter((p) => selected.has(p)).length;
        return `
        <section class="cat ${openCats.has(ci) ? 'open' : ''}" data-ci="${ci}">
          <div class="cat-head">
            <button class="tick-btn" data-act="toggleCat" data-ci="${ci}" aria-label="Select all in ${esc(c.name)}">
              <span class="tick ${on === c.prompts.length && on > 0 ? 'on' : ''}"></span>
            </button>
            <button class="cat-main" data-act="toggleCatOpen" data-ci="${ci}">
              <span class="cat-name">${esc(c.name)}</span>
              <span class="cat-count">${on}/${c.prompts.length}</span>
              <span class="chev"></span>
            </button>
          </div>
          <ul class="qlist">
            ${c.prompts.map((p, qi) => `
              <li><button class="q-item ${selected.has(p) ? 'on' : ''}" data-act="toggleQ" data-ci="${ci}" data-qi="${qi}">
                <span class="tick"></span>
                <span class="q-text">${esc(p).replace(/\{player\}/g, '<span class="slot">player</span>')}</span>
              </button></li>`).join('')}
          </ul>
        </section>`;
      }).join('')}
    </div>
    <button class="btn primary" data-act="home">Done</button>
  </div>`;
}

function toggleCatOpen(ci) {
  if (openCats.has(ci)) openCats.delete(ci);
  else openCats.add(ci);
  const cat = document.querySelector(`.cat[data-ci="${ci}"]`);
  if (cat) cat.classList.toggle('open', openCats.has(ci));
}

function updatePickerDom() {
  const total = allPrompts().length;

  for (const item of document.querySelectorAll('.q-item')) {
    const text = categories[Number(item.dataset.ci)]?.prompts[Number(item.dataset.qi)];
    item.classList.toggle('on', !!text && selected.has(text));
  }

  for (const cat of document.querySelectorAll('.cat')) {
    const list = categories[Number(cat.dataset.ci)]?.prompts || [];
    const on = list.filter((p) => selected.has(p)).length;
    const count = cat.querySelector('.cat-count');
    if (count) count.textContent = `${on}/${list.length}`;
    const tick = cat.querySelector('.cat-head .tick');
    if (tick) tick.classList.toggle('on', on === list.length && on > 0);
  }

  const sum = document.getElementById('pickSum');
  if (sum) sum.textContent = `${selected.size} of ${total} selected`;
}

function toggleCategory(ci) {
  const list = categories[ci]?.prompts || [];
  if (!list.length) return;
  const allOn = list.every((p) => selected.has(p));
  for (const p of list) {
    if (allOn) selected.delete(p);
    else selected.add(p);
  }
  persistSelection();
  updatePickerDom();
}

function toggleQuestion(ci, qi) {
  const text = categories[ci]?.prompts[qi];
  if (!text) return;
  if (selected.has(text)) selected.delete(text);
  else selected.add(text);
  persistSelection();
  updatePickerDom();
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
      <p class="fine">This usually takes a few seconds.</p>
      <button class="btn ghost small" data-act="giveUp">Leave game</button>
    </div>
  </div>`;
}

function showConfirm(message, onYes) {
  const m = document.getElementById('modal');
  if (!m) return;
  m.innerHTML = `
    <div class="overlay">
      <div class="dialog">
        <p>${esc(message)}</p>
        <div class="dialog-actions">
          <button class="btn" data-modal="no">No</button>
          <button class="btn primary" data-modal="yes">Yes</button>
        </div>
      </div>
    </div>`;
  m.classList.add('open');
  m._onYes = onYes;
}

function hideConfirm() {
  const m = document.getElementById('modal');
  if (!m) return;
  m.classList.remove('open');
  m.innerHTML = '';
  m._onYes = null;
}

/* ---------- host ---------- */

function createGame(name, totalRounds = 5) {
  teardownRelay();
  game = {
    code: null, phase: 'lobby', round: 0, totalRounds, players: [], subjectIndex: -1,
    prompt: '', answers: [], votes: {}, reveal: null, usedPrompts: [],
  };
  me = { role: 'host', name, id: null };
  showReconnecting('Opening the room…');

  connectRelay({}, (err, client) => {
    if (err) {
      homeError = 'Could not reach the game relay. Check your connection and try again.';
      showHome();
      return;
    }
    broker = client;
    game.code = randomCode();
    game.players = [{ token: HOST_TOKEN, name, score: 0, connected: true }];
    hostAttach(client, game.code);
    try { history.replaceState(null, '', '#' + game.code); } catch { /* file:// */ }
    sync();
    startHeartbeat();
  });
}

function resumeHost(saved) {
  teardownRelay();
  game = saved.game;
  me = { role: 'host', name: saved.name, id: null };
  for (const p of game.players) p.connected = p.token === HOST_TOKEN;
  showReconnecting('Bringing your game back…');

  connectRelay({}, (err, client) => {
    if (err) {
      homeError = 'Could not reach the game relay. Check your connection and try again.';
      showHome();
      return;
    }
    broker = client;
    hostAttach(client, game.code);
    sync();
    startHeartbeat();
    toast('Game resumed — code ' + game.code);
  });
}

function hostAttach(client, code) {
  client.subscribe(topicIn(code), { qos: 1 });
  client.on('connect', () => client.subscribe(topicIn(code), { qos: 1 }));
  client.on('message', (topic, buf) => {
    if (topic !== topicIn(code)) return;
    let m = null;
    try { m = JSON.parse(buf.toString()); } catch { return; }
    onHostMessage(m);
  });
}

function onHostMessage(m) {
  if (!game || !m || typeof m !== 'object') return;
  const token = String(m.token || '').slice(0, 24);
  if (!token) return;

  if (m.k === 'join') {
    const name = String(m.name || '').trim().slice(0, 16) || 'Player';
    const existing = game.players.find((p) => p.token === token);

    if (existing) {
      existing.connected = true;
      if (name) existing.name = name;
      sync();
      return;
    }

    if (game.phase !== 'lobby') return replyError(token, 'That game has already started.');
    if (game.players.length >= MAX_PLAYERS) return replyError(token, 'That game is full.');

    game.players.push({ token, name, score: 0, connected: true });
    sync();
    return;
  }

  const p = game.players.find((x) => x.token === token);
  if (!p) return;

  if (m.k === 'bye') {
    if (game.phase === 'lobby') game.players = game.players.filter((x) => x !== p);
    else p.connected = false;
    sync();
    return;
  }

  if (m.k === 'answer' && game.phase === 'answer') {
    if (game.answers.some((a) => a.token === p.token)) return;
    const text = String(m.text || '').trim().slice(0, 120);
    if (!text) return;
    game.answers.push({ id: 'a' + (game.answers.length + 1), token: p.token, text });
    if (everyoneAnswered()) toVote();
    else sync();
    return;
  }

  if (m.k === 'vote' && game.phase === 'vote') {
    const target = game.answers.find((a) => a.id === m.answerId);
    if (!target) return;
    if (target.token === p.token) return;
    game.votes[p.token] = m.answerId;
    if (everyoneVoted()) toReveal();
    else sync();
  }
}

function replyError(token, msg) {
  publish(topicOut(game.code, token), { k: 'error', msg });
}

function sync() {
  if (!game) return;
  for (const p of game.players) {
    if (p.token === HOST_TOKEN) continue;
    publish(topicOut(game.code, p.token), { k: 'view', v: viewFor(p.token) });
  }
  render(viewFor(HOST_TOKEN));
  persist();
}

function startHeartbeat() {
  clearInterval(heartTimer);
  heartTimer = setInterval(() => {
    if (!game || !broker || !broker.connected) return;
    for (const p of game.players) {
      if (p.token === HOST_TOKEN) continue;
      publish(topicOut(game.code, p.token), { k: 'view', v: viewFor(p.token) });
    }
  }, HEARTBEAT_MS);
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
  if (!selected.size) return toast('Pick at least one question first.');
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
  let pool = [...selected].filter((p) => !game.usedPrompts.includes(p));
  if (!pool.length) {
    game.usedPrompts = [];
    pool = [...selected];
  }
  const chosen = pool[Math.floor(Math.random() * pool.length)] || '';
  if (chosen) game.usedPrompts.push(chosen);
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

/* ---------- player ---------- */

function startSession(code, name, isRejoin) {
  save('psych.session', { code, name });
  me = { role: 'player', name, id: null };
  sess = { code, name, token: playerToken(), joined: false };
  draft = '';
  view = null;
  showReconnecting(isRejoin ? 'Reconnecting…' : 'Joining…');

  connectRelay({
    will: {
      topic: topicIn(code),
      payload: JSON.stringify({ k: 'bye', token: sess.token }),
      qos: 1,
      retain: false,
    },
  }, (err, client) => {
    if (err) return giveUp('Could not reach the game relay. Try again.');
    broker = client;

    const out = topicOut(code, sess.token);
    const join = () => publish(topicIn(code), { k: 'join', token: sess.token, name });

    client.subscribe(out, { qos: 1 });
    client.on('connect', () => { client.subscribe(out, { qos: 1 }); join(); });
    client.on('message', (topic, buf) => {
      if (topic !== out) return;
      let m = null;
      try { m = JSON.parse(buf.toString()); } catch { return; }
      onClientData(m);
    });

    join();
    startWatchdog();

    setTimeout(() => {
      if (sess && !sess.joined) giveUp('No game found with that code.');
    }, JOIN_TIMEOUT_MS);
  });
}

function onClientData(m) {
  if (m.k === 'view') {
    if (sess) sess.joined = true;
    lastHeard = Date.now();
    render(m.v);
  } else if (m.k === 'error') {
    giveUp(m.msg);
  }
}

function startWatchdog() {
  lastHeard = Date.now();
  clearInterval(watchdogTimer);
  watchdogTimer = setInterval(() => {
    if (!sess) return;
    if (Date.now() - lastHeard > HOST_SILENCE_MS) showReconnecting('Host not responding…');
  }, 4000);
}

function giveUp(msg) {
  sess = null;
  teardownRelay();
  drop('psych.session');
  homeError = msg || '';
  showHome();
}

/* ---------- actions ---------- */

function send(m) {
  if (me && me.role === 'host') return onHostMessage(Object.assign({ token: HOST_TOKEN }, m));
  if (!broker || !sess) return;
  publish(topicIn(sess.code), Object.assign({ token: sess.token }, m));
}

function hostAct(action) {
  if (!me || me.role !== 'host' || !game) return;
  if (action === 'start') startGame();
  else if (action === 'next') nextRound();
  else if (action === 'skip') forceAdvance();
  else if (action === 'again') resetToLobby();
  else if (action === 'end') {
    if (isLastRound()) return endGame();
    showConfirm('Are you sure you want to end the game?', endGame);
  } else if (action === 'newGame') {
    showConfirm('Start a new game? Everyone will need the new code.', () => {
      const name = me.name;
      const rounds = game.totalRounds;
      drop('psych.host');
      createGame(name, rounds);
    });
  }
}

async function act(name, ds) {
  const nameVal = () => (document.getElementById('name')?.value || '').trim();
  const codeVal = () => (document.getElementById('code')?.value || '').trim().toLowerCase();

  switch (name) {
    case 'create': {
      const n = nameVal();
      if (!n) return toast('Enter your name first.');
      homeError = '';
      createGame(n, createRounds);
      break;
    }
    case 'join': {
      const n = nameVal();
      if (!n) return toast('Enter your name first.');
      const c = codeVal();
      if (!new RegExp(`^[a-z]{${CODE_LEN}}$`).test(c)) return toast(`Enter the ${CODE_LEN}-letter game word.`);
      homeError = '';
      startSession(c, n, false);
      break;
    }
    case 'giveUp':
      giveUp();
      break;
    case 'leave':
      showConfirm('Leave the game? You will lose your seat.', () => giveUp());
      break;
    case 'picker':
      showPicker();
      break;
    case 'home':
      showHome();
      break;
    case 'selectAll':
      selected = new Set(allPrompts());
      persistSelection();
      updatePickerDom();
      break;
    case 'clearAll':
      selected = new Set();
      persistSelection();
      updatePickerDom();
      break;
    case 'toggleCat':
      toggleCategory(Number(ds.ci));
      break;
    case 'toggleCatOpen':
      toggleCatOpen(Number(ds.ci));
      break;
    case 'toggleQ':
      toggleQuestion(Number(ds.ci), Number(ds.qi));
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
      send({ k: 'answer', text });
      break;
    }
    case 'vote':
      send({ k: 'vote', answerId: ds.id });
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
      categories = [{ name: 'Custom', prompts: list }];
      selected = new Set(list);
      persistSelection();
      save('psych.deck', list, localStorage);
      deckOpen = true;
      showHome();
      toast(`Deck saved — ${list.length} prompts`);
      break;
    }
    case 'resetDeck':
      categories = defaultDeck;
      selected = new Set(allPrompts());
      persistSelection();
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

const modalEl = document.getElementById('modal');
if (modalEl) {
  modalEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-modal]');
    if (btn) {
      if (btn.dataset.modal === 'yes' && typeof modalEl._onYes === 'function') modalEl._onYes();
      hideConfirm();
      return;
    }
    if (!e.target.closest('.dialog')) hideConfirm();
  });
}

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
    defaultDeck = normalizeDeck(await res.json());
  } catch { /* offline or blocked; built-in prompts are fine */ }
  if (!defaultDeck.length) defaultDeck = normalizeDeck(FALLBACK_PROMPTS);

  const savedDeck = load('psych.deck', localStorage);
  categories = (Array.isArray(savedDeck) && savedDeck.length)
    ? normalizeDeck(savedDeck)
    : defaultDeck;
  if (!categories.length) categories = defaultDeck;

  const all = allPrompts();
  const savedSel = load('psych.selected');
  selected = Array.isArray(savedSel)
    ? new Set(savedSel.filter((p) => all.includes(p)))
    : new Set(all);

  const savedRounds = load('psych.rounds');
  if (typeof savedRounds === 'number' && savedRounds >= 0) createRounds = savedRounds;

  prefillCode = (location.hash.replace('#', '') || '').toLowerCase().slice(0, CODE_LEN);
  if (!new RegExp(`^[a-z]{${CODE_LEN}}$`).test(prefillCode)) prefillCode = '';

  const hostSaved = load('psych.host');
  if (hostSaved && hostSaved.game && hostSaved.game.code && Date.now() - (hostSaved.at || 0) < RESUME_TTL) {
    resumeHost(hostSaved);
    return;
  }

  const session = load('psych.session');
  if (session && session.code && session.name && new RegExp(`^[a-z]{${CODE_LEN}}$`).test(session.code)) {
    startSession(session.code, session.name, true);
    return;
  }

  showHome();
}

init();
