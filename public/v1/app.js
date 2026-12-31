/* MTG Companion v1 — client (tablet table, phone seat, TV display) */
import { html, render, useState, useEffect, useRef } from './vendor/preact-htm.js';

const MTG = window.MTG;
const PREVIEW = !!window.MTG_PREVIEW;
// Turn tracking (End Turn button, whose-turn highlight, turn timer, extra turns) is switched off:
// at a real table nobody taps a button to pass the turn. Flip to true to bring it all back.
const TURNS = false;
const IS_TV = !!window.MTG_TV;

// ---------- storage (never trusted, may be unavailable) ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('mtg1.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mtg1.' + k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem('mtg1.' + k); } catch {} },
};
const clientId = store.get('clientId', null) || (() => { const id = 'c' + Math.random().toString(36).slice(2, 12); store.set('clientId', id); return id; })();

// ---------- tiny global store ----------
const S = {
  route: '',
  settings: MTG.normSettings(store.get('settings', { players: 4, life: 40, timerOn: false, mins: 2, commander: true })),
  game: null,
  role: null,          // 'local' | 'host' | 'player' | 'spectator' | 'tv'
  seat: -1,            // my seat when role === 'player'
  hostToken: null,
  conn: false,
  clockOffset: 0,
  toast: '',
  tvMirror: false,     // preview: show the TV view of the local game
  nameEdit: -1,        // seat whose name is being typed in the name editor
  cmdrPick: -1,        // seat picking a commander from the quick search
  accounts: store.get('accounts', []), // players signed in on this device: [{ key, name, token }]
  profiles: {},        // their saved commanders and records, by account key
  ask: false,          // the rules-question panel is open
  googleId: '',        // set when the server has Google sign-in switched on
  askOn: false,        // the server has an API key, so the ask button is shown
  savedGame: 0,        // startedAt of the game already saved to player records
  tvId: '',            // on the TV page: this TV's own code
  cast: false,         // on the TV page: the game on screen was sent here by a tablet
  pairedTv: store.get('pairedTv', ''), // on the tablet: the TV this device sends games to
};
const subs = new Set();
const set = (patch) => { Object.assign(S, patch); subs.forEach((f) => f()); };
function useStore() {
  const [, force] = useState(0);
  useEffect(() => { const f = () => force((n) => n + 1); subs.add(f); return () => subs.delete(f); }, []);
  return S;
}
let toastT;
function toast(msg) { set({ toast: msg }); clearTimeout(toastT); toastT = setTimeout(() => set({ toast: '' }), 2600); }

// ---------- routing ----------
function parseHash() {
  const h = location.hash.replace(/^#\/?/, '');
  const [name, arg] = h.split('/');
  return { name: name || (IS_TV ? 'tv' : 'setup'), arg: arg || '' };
}
const go = (r) => { location.hash = '#/' + r; };
addEventListener('hashchange', () => set({ route: parseHash() }));
S.route = parseHash();

// ---------- network ----------
const net = {
  ws: null, wanted: false, delay: 600, pending: [], waiters: [],
  start() {
    if (PREVIEW || this.ws) return;
    this.wanted = true;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try { ws = new WebSocket(`${proto}://${location.host}/v1/ws`); } catch { return; }
    this.ws = ws;
    ws.onopen = () => {
      this.delay = 600;
      set({ conn: true });
      this.rejoin();
      const q = this.pending; this.pending = [];
      q.forEach((m) => ws.send(JSON.stringify(m)));
    };
    ws.onclose = () => {
      this.ws = null;
      set({ conn: false });
      if (this.wanted) { setTimeout(() => this.start(), this.delay); this.delay = Math.min(this.delay * 2, 5000); }
    };
    ws.onerror = () => {};
    ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } onServer(m); };
  },
  send(m) {
    if (PREVIEW) return false;
    if (this.ws && this.ws.readyState === 1) { this.ws.send(JSON.stringify(m)); return true; }
    this.pending.push(m); this.start(); return false;
  },
  // ask and wait for one reply of the given types
  ask(m, types, ms = 6000) {
    return new Promise((res) => {
      if (PREVIEW) return res({ t: 'error', error: 'offline' });
      const w = { types, res };
      this.waiters.push(w);
      setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) { this.waiters.splice(i, 1); res({ t: 'error', error: 'timeout' }); } }, ms);
      this.send(m);
    });
  },
  // after a reconnect, re-attach to whatever game this device is part of
  rejoin() {
    if (wantsTv()) tvRegister(); // the server puts a TV straight back on the game it was sent
    const g = S.game;
    if (!g || !g.code || S.cast) return;
    if ((S.role === 'host' || S.role === 'local') && S.hostToken) {
      this.ws.send(JSON.stringify({ t: 'host', code: g.code, hostToken: S.hostToken }));
      if (S.role === 'local') this.ws.send(JSON.stringify({ t: 'sync', game: g }));
    } else if (S.role === 'player' || S.role === 'spectator' || S.role === 'tv') {
      this.ws.send(JSON.stringify({ t: 'join', code: g.code, as: S.role, clientId, password: store.get('pw.' + g.code, '') }));
    }
  },
};

// ---------- player accounts ----------
async function api(path, body, token) {
  if (PREVIEW) return { error: 'ACCOUNTS WORK ON THE LIVE APP' };
  try {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    const r = await fetch('/v1/api/' + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
    let j = {};
    try { j = await r.json(); } catch {}
    return r.ok ? j : { error: j.error || 'Could not reach the server', status: r.status };
  } catch { return { error: "Can't reach the server" }; }
}
const acctOf = (key) => S.accounts.find((a) => a.key === key);
function keepAccount(player, token) {
  const accounts = S.accounts.filter((a) => a.key !== player.key).concat([{ key: player.key, name: player.name, token }]);
  store.set('accounts', accounts);
  set({ accounts, profiles: { ...S.profiles, [player.key]: player } });
}
function dropAccount(key) {
  const accounts = S.accounts.filter((a) => a.key !== key);
  store.set('accounts', accounts);
  set({ accounts });
}
// returns '' or a message to show
async function signIn(name, pin, create) {
  const r = await api(create ? 'register' : 'login', { name, pin });
  if (r.error || !r.player) return String(r.error || 'COULD NOT SIGN IN').toUpperCase();
  keepAccount(r.player, r.token);
  return '';
}
async function refreshProfile(key) {
  const a = acctOf(key);
  if (!a) return;
  const r = await api('me', null, a.token);
  if (r.player) set({ profiles: { ...S.profiles, [key]: r.player } });
  // a 401 means this sign-in ended on the server; the player stays listed here and signs in again with their PIN when needed
}
function forgetAccount(key) {
  const a = acctOf(key);
  if (a) api('logout', {}, a.token);
  dropAccount(key);
}
// seat i now belongs to a signed-in player
function seatAs(i, key) {
  const a = acctOf(key);
  if (!a) return;
  dispatch({ type: 'name', seat: i, name: a.name, acct: key, icon: (S.profiles[key] && S.profiles[key].icon) || '' });
  refreshProfile(key);
}
// remember a commander on the account of whoever sits in that seat
function saveCommander(i, c) {
  const seat = S.game && S.game.seats[i];
  const a = seat && seat.acct ? acctOf(seat.acct) : null;
  if (!a || !c || !c.name) return;
  api('commander', { cmdr: { name: c.name, art: c.art || '', image: c.image || '' } }, a.token).then((r) => { if (r.player) set({ profiles: { ...S.profiles, [a.key]: r.player } }); });
}
// a signed-in change to the player's own account (icon, friends); returns '' or a message to show
async function accountPost(key, path, body) {
  const a = acctOf(key);
  if (!a) return 'SIGN IN AGAIN';
  const r = await api(path, body, a.token);
  if (r.player) { set({ profiles: { ...S.profiles, [key]: r.player } }); return ''; }
  return String(r.error || 'COULD NOT SAVE').toUpperCase();
}
// ---- Sign in with Google (shown only when the server has a Google client id) ----
let gsiLoading = null;
function loadGsi() {
  if (!gsiLoading) gsiLoading = new Promise((res) => {
    const el = document.createElement('script');
    el.src = 'https://accounts.google.com/gsi/client'; el.async = true;
    el.onload = () => res(true); el.onerror = () => { gsiLoading = null; res(false); };
    document.head.appendChild(el);
  });
  return gsiLoading;
}
if (!PREVIEW && !IS_TV) api('config').then((r) => { if (r && r.googleClientId) set({ googleId: r.googleClientId }); });
// Google's own button; onDone gets the player's account key, onError a message
function GoogleButton({ onDone, onError }) {
  const st = useStore();
  const ref = useRef(null);
  useEffect(() => {
    if (!st.googleId) return;
    let live = true;
    loadGsi().then((ok) => {
      if (!live || !ok || !ref.current || !window.google || !google.accounts) return;
      google.accounts.id.initialize({
        client_id: st.googleId,
        callback: async (resp) => {
          const r = await api('google', { credential: resp.credential });
          if (r.player) { keepAccount(r.player, r.token); if (onDone) onDone(r.player.key); }
          else if (onError) onError(String(r.error || 'COULD NOT SIGN IN').toUpperCase());
        },
      });
      google.accounts.id.renderButton(ref.current, { theme: 'filled_black', size: 'large', shape: 'pill', text: 'continue_with', width: 280 });
    });
    return () => { live = false; };
  }, [st.googleId]);
  if (!st.googleId) return null;
  return html`<div class="gBtn" ref=${ref}></div>`;
}
const ICONS = ['🐉', '⚔️', '🛡️', '💀', '🔥', '🌲', '💧', '☀️', '🌙', '⭐', '👑', '🧙', '🧝', '🧛', '🧟', '👹', '😈', '👻', '🦄', '🐺', '🦅', '🐍', '🕷️', '🦇', '🐻', '🦁', '🐙', '🦖', '🍄', '⚡', '❄️', '🌋', '💎', '🗡️', '🏹', '🔮', '📜', '🎲', '🃏', '🏆'];
if (!PREVIEW) S.accounts.forEach((a) => refreshProfile(a.key));

// ---------- paired TV ----------
const wantsTv = () => IS_TV || S.route.name === 'tv';
function tvRegister() {
  const m = { t: 'tv', id: store.get('tvId', ''), secret: store.get('tvSecret', '') };
  if (net.ws && net.ws.readyState === 1) net.ws.send(JSON.stringify(m)); else net.start();
}
// tablet: send this game to the paired TV (or pair with `code` first). Returns '' or an error to show.
async function castToTv(code) {
  const tv = String(code || S.pairedTv || '').toUpperCase();
  if (tv.length !== 4) return 'ENTER THE 4-CHARACTER TV CODE';
  if (PREVIEW) return 'TVS CONNECT ON THE LIVE APP';
  if (!S.game || !S.game.code) return "CAN'T REACH THE SERVER";
  const r = await net.ask({ t: 'cast', tv }, ['cast']);
  if (r.t !== 'cast') return "CAN'T REACH THE SERVER";
  if (!r.ok) return /not on the TV page/i.test(r.error || '') ? `TV ${tv} ISN'T ON THE TV PAGE` : String(r.error || 'COULD NOT REACH THE TV').toUpperCase();
  if (tv !== S.pairedTv) { store.set('pairedTv', tv); set({ pairedTv: tv }); }
  return '';
}
function forgetTv() {
  if (S.pairedTv && S.game && S.game.code) net.send({ t: 'cast', tv: S.pairedTv, stop: true });
  store.del('pairedTv');
  set({ pairedTv: '' });
}

function onServer(m) {
  for (const w of net.waiters.slice()) {
    if (w.types.includes(m.t) || m.t === 'error') { net.waiters.splice(net.waiters.indexOf(w), 1); w.res(m); return; }
  }
  if (m.t === 'state' && m.game) {
    if (typeof m.now === 'number') S.clockOffset = m.now - Date.now();
    if (S.role === 'local') return; // the tablet is the authority for local games
    // keep this device's own taps that the server has not counted yet, so numbers never jump backwards
    const cut = Date.now() - 4000;
    pending = pending.filter((p) => p.n > (m.ack || 0) && p.at > cut);
    let game = m.game;
    for (const p of pending) game = MTG.apply(game, p.a) || game;
    const patch = { game };
    if (typeof m.seat === 'number') patch.seat = m.seat;
    set(patch);
  } else if (m.t === 'tv' && m.id) {
    store.set('tvId', m.id); store.set('tvSecret', m.secret || '');
    set({ tvId: m.id });
  } else if (m.t === 'show' && m.game && wantsTv()) {
    // a paired tablet sent its game to this TV
    store.del('joined');
    set({ game: m.game, role: 'tv', seat: -1, cast: true, clockOffset: (m.now || Date.now()) - Date.now() });
  } else if (m.t === 'error' && m.error) {
    toast(m.error);
  } else if (m.t === 'sat' && typeof m.seat === 'number') {
    set({ seat: m.seat });
  } else if (m.t === 'kicked') {
    toast(m.error || 'The game ended');
    leaveGame();
  }
}

// ---------- game actions ----------
// Saving and syncing are kept off the tap itself: a burst of taps writes storage once and sends the TV one update.
let saveT = null, syncT = null;
function saveNow() {
  clearTimeout(saveT); saveT = null;
  if (S.role === 'local' || S.role === 'host') store.set('game', { game: S.game, role: S.role, hostToken: S.hostToken });
}
function saveLocal() { if (!saveT) saveT = setTimeout(saveNow, 300); }
function syncSoon() { if (!syncT) syncT = setTimeout(() => { syncT = null; if (S.role === 'local' && S.hostToken && S.game) net.send({ t: 'sync', game: S.game }); }, 60); }
addEventListener('pagehide', () => { if (saveT) saveNow(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && saveT) saveNow(); });

// ---------- haptics ----------
// A tick you can feel on every life change: one tick for a gain, two for a loss, stronger for bigger steps.
// Android uses the vibration motor. iPhones have no vibration API, so a hidden switch control is toggled,
// which makes iOS 17.4+ play its own tap.
let hapticEl = null;
function iosTick() {
  try {
    if (!hapticEl) {
      hapticEl = document.createElement('label');
      hapticEl.setAttribute('aria-hidden', 'true');
      hapticEl.style.cssText = 'position:fixed;left:-99px;top:-99px;opacity:0;pointer-events:none';
      const i = document.createElement('input');
      i.type = 'checkbox'; i.setAttribute('switch', ''); i.tabIndex = -1;
      hapticEl.appendChild(i);
      document.body.appendChild(hapticEl);
    }
    hapticEl.click();
  } catch {}
}
function buzz(d) {
  if (!d || S.settings.haptics === false) return;
  const big = Math.abs(d) >= 5;
  try {
    if (navigator.vibrate) { navigator.vibrate(d > 0 ? (big ? 34 : 14) : (big ? [26, 45, 26] : [12, 45, 12])); return; }
  } catch {}
  if (isIOS) { iosTick(); if (d < 0) setTimeout(iosTick, 70); }
}

let pending = [], actN = 0; // this device's taps the server has not confirmed yet
function dispatch(a) {
  if (!S.game || S.role === 'spectator' || S.role === 'tv') return;
  if (S.role === 'player' && S.seat < 0) return; // sit down first
  const next = MTG.apply(S.game, a);
  if (!next) return;
  if (a.type === 'life') buzz(a.d);
  else if (a.type === 'cmd') buzz(-a.d);
  else if (a.type === 'tax') buzz(a.d > 0 ? 1 : -1);
  set({ game: next });
  if (S.role === 'local') { saveLocal(); if (S.hostToken) syncSoon(); }
  else { const n = ++actN; pending.push({ n, a, at: Date.now() }); net.send({ t: 'act', a, n }); if (S.role === 'host') saveLocal(); }
}
function startLocal() {
  const game = MTG.newGame(S.settings, { mode: 'local' });
  set({ game, role: 'local', seat: -1, hostToken: null });
  saveLocal();
  go('game');
  // register with the server so a TV can mirror this table (works fine without it)
  net.ask({ t: 'create', mode: 'local', game }, ['created']).then((r) => {
    if (r.t !== 'created' || S.role !== 'local' || !S.game || S.game.startedAt !== game.startedAt) return;
    set({ game: { ...S.game, code: r.code }, hostToken: r.hostToken });
    saveLocal();
    net.send({ t: 'sync', game: S.game });
  });
}
async function createHosted(opts) {
  const game = MTG.newGame(S.settings, { mode: 'hosted', code: opts.code, locked: opts.locked, spectators: opts.spectators });
  const r = await net.ask({ t: 'create', mode: 'hosted', game, password: opts.locked ? opts.password : '' }, ['created']);
  if (r.t !== 'created') return r.error === 'offline' || r.error === 'timeout' ? "CAN'T REACH THE SERVER" : String(r.error || 'COULD NOT CREATE GAME').toUpperCase();
  set({ game: r.game, role: 'host', seat: -1, hostToken: r.hostToken });
  if (opts.locked) store.set('pw.' + r.code, opts.password);
  saveLocal();
  go('game');
  return '';
}
async function joinGame(code, password, as) {
  const r = await net.ask({ t: 'join', code, password, as, clientId }, ['joined']);
  if (r.t !== 'joined') return r.error === 'offline' || r.error === 'timeout' ? "CAN'T REACH THE SERVER" : String(r.error || 'COULD NOT JOIN').toUpperCase();
  store.set('pw.' + code, password || '');
  store.set('joined', { code, as });
  set({ game: r.game, role: r.role, cast: false, seat: typeof r.seat === 'number' ? r.seat : -1, clockOffset: (r.now || Date.now()) - Date.now() });
  go(r.role === 'player' ? 'game' : 'watch');
  return '';
}
function leaveGame() {
  if (S.game && S.game.code && S.role !== 'local' && S.role !== 'host') net.send({ t: 'leave' });
  if (S.role === 'host' || S.role === 'local') net.send({ t: 'end' });
  store.del('game'); store.del('joined');
  set({ game: null, role: null, seat: -1, hostToken: null, tvMirror: false, cast: false });
  go(IS_TV ? 'tv' : 'setup');
}

// resume a game after a reload
(() => {
  if (IS_TV) return;
  const saved = store.get('game', null);
  if (saved && saved.game && (saved.role === 'local' || saved.role === 'host')) {
    S.game = saved.game; S.role = saved.role; S.hostToken = saved.hostToken || null;
    if (S.game.code && S.hostToken) net.start();
    return;
  }
  const j = store.get('joined', null);
  if (j && j.code && !PREVIEW) joinGame(j.code, store.get('pw.' + j.code, ''), j.as);
})();

// ---------- stage: a fixed-detail canvas that reshapes to the screen ----------
// The shorter side is always `min` design pixels; the longer side follows the screen's shape,
// so nothing is stretched or squashed. Tables and TVs turn sideways on a portrait screen.
function useViewport() {
  const read = () => ({ w: (window.visualViewport && window.visualViewport.width) || innerWidth, h: (window.visualViewport && window.visualViewport.height) || innerHeight });
  const [v, setV] = useState(read);
  useEffect(() => {
    // while someone is typing, the on-screen keyboard must not reshape the table
    const typing = () => S.nameEdit >= 0 || S.cmdrPick >= 0 || S.ask || /^(INPUT|TEXTAREA)$/.test((document.activeElement && document.activeElement.tagName) || '');
    const f = () => { if (!typing()) setV(read()); };
    const later = () => setTimeout(f, 350);
    addEventListener('focusout', later);
    addEventListener('resize', f);
    addEventListener('orientationchange', () => setTimeout(f, 250));
    if (window.visualViewport) window.visualViewport.addEventListener('resize', f);
    return () => { removeEventListener('focusout', later); removeEventListener('resize', f); if (window.visualViewport) window.visualViewport.removeEventListener('resize', f); };
  }, []);
  return v;
}
function Stage({ min = 992, minRatio = 1, maxRatio = 2.4, turnPortrait = false, render }) {
  const { w: vw, h: vh } = useViewport();
  const turn = turnPortrait && vh > vw;
  const sw = turn ? vh : vw, sh = turn ? vw : vh;
  const wide = sw >= sh;
  const ratio = Math.min(maxRatio, Math.max(minRatio, wide ? sw / sh : sh / sw));
  const W = Math.round(wide ? min * ratio : min);
  const H = Math.round(wide ? min : min * ratio);
  const scale = Math.min(sw / W, sh / H);
  const style = `width:${W}px;height:${H}px;left:50%;top:50%;transform:translate(-50%,-50%)${turn ? ' rotate(90deg)' : ''} scale(${scale})`;
  return html`<div id="stage" style=${style}>${render(W, H)}</div>`;
}

// ---------- shared bits ----------
const Chevron = ({ left }) => html`<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d=${left ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'}></path></svg>`;
const Switch = ({ on, onToggle, label }) => html`<button class="switch" role="switch" aria-checked=${on ? 'true' : 'false'} aria-label=${label} onClick=${onToggle}><span></span></button>`;
function Stepper({ value, onMinus, onPlus, label, small, disabled }) {
  return html`<div class="stepper" style=${{ opacity: disabled ? 0.35 : 1, marginRight: small ? '-14px' : 0 }}>
    <button class=${'stepBtn' + (small ? ' sm' : '')} aria-label=${'Decrease ' + label} disabled=${disabled} onClick=${onMinus}>−</button>
    <b class="stepVal" style=${small ? { width: '44px', fontSize: '28px', transform: 'none' } : null}>${value}</b>
    <button class=${'stepBtn' + (small ? ' sm' : '')} aria-label=${'Increase ' + label} disabled=${disabled} onClick=${onPlus}>+</button>
  </div>`;
}
function Title({ sub }) {
  return html`<div class="titleBlock"><h1>Magic: The Gathering</h1><div class="titleSub"><i></i>${sub}<i></i></div></div>`;
}
function QR({ text, size = 180 }) {
  const ref = useRef(null);
  useEffect(() => {
    if (!ref.current || !window.qrcode) return;
    try {
      const q = window.qrcode(0, 'M'); q.addData(text); q.make();
      ref.current.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
      const svg = ref.current.querySelector('svg'); if (svg) { svg.setAttribute('width', size); svg.setAttribute('height', size); }
    } catch {}
  }, [text, size]);
  return html`<div class="qrBox" ref=${ref}></div>`;
}
const joinUrl = (code) => `${location.origin}/v1/#/join/${code}`;
const tvUrl = (code) => `${location.origin}/v1/tv${code ? '#/tv/' + code : ''}`;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------- install as an app ----------
const standalone = () => /MTGCompanionApp/.test(navigator.userAgent) || matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; set({}); });
addEventListener('appinstalled', () => { installEvt = null; toast('Installed. Open MTG from your home screen.'); });
if (!PREVIEW && 'serviceWorker' in navigator) addEventListener('load', () => navigator.serviceWorker.register('/v1/sw.js', { scope: '/v1/' }).catch(() => {}));
// ---- Auto-update: an installed app that stays open still picks up each deploy ----
// The page carries the build it was served with; when the server reports a newer one the app saves
// and reloads itself, at once if it has just been reopened, otherwise after 20 quiet seconds.
const BUILD = ((document.querySelector('meta[name="build"]') || {}).content) || '';
let newBuild = '', lastTouch = Date.now();
function applyUpdate(now) {
  if (!newBuild) return;
  const el = document.activeElement;
  if (el && /^(INPUT|TEXTAREA)$/.test(el.tagName)) return;           // never while someone is typing
  if (!now && Date.now() - lastTouch < 20000) return;                 // never between taps
  try { if (sessionStorage.getItem('mtg1.updatedTo') === newBuild) return; sessionStorage.setItem('mtg1.updatedTo', newBuild); } catch { return; }
  saveNow();
  location.reload();
}
async function checkBuild(now) {
  if (!BUILD) return;
  try {
    const r = await fetch('/v1/api/version', { cache: 'no-store' });
    const j = await r.json();
    if (j && j.build && j.build !== BUILD) { newBuild = j.build; applyUpdate(now); }
  } catch {}
}
if (!PREVIEW && BUILD) {
  addEventListener('pointerdown', () => { lastTouch = Date.now(); }, true);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkBuild(true); });
  setInterval(() => (newBuild ? applyUpdate(false) : checkBuild(false)), 60000);
}
function InstallRow() {
  useStore();
  const [help, setHelp] = useState(false);
  if (PREVIEW || standalone()) return null;
  if (installEvt) return html`<button class="flatLink ruled" onClick=${async () => { const e = installEvt; installEvt = null; e.prompt(); try { await e.userChoice; } catch {} set({}); }}>
    <span class="col">INSTALL THE APP<span>OPENS FULL SCREEN FROM YOUR HOME SCREEN</span></span><${Chevron} /></button>`;
  return html`<button class="flatLink ruled" onClick=${() => setHelp(!help)}>
    <span class="col">INSTALL THE APP<span>${help ? (isIOS ? 'IN SAFARI: TAP SHARE, THEN ADD TO HOME SCREEN' : 'IN CHROME: TAP ⋮, THEN ADD TO HOME SCREEN') : 'OPENS FULL SCREEN FROM YOUR HOME SCREEN'}</span></span><${Chevron} /></button>`;
}

// ---------- SETUP ----------
function Setup() {
  const s = useStore().settings;
  const upd = (p) => { const n = MTG.normSettings({ ...s, ...p }); store.set('settings', n); set({ settings: n }); };
  return html`<div class="tbl screen">
    <div class="tblBlur" aria-hidden="true"></div>
    <${Title} sub="COMPANION APP" />
    <div class="card mgrCard frame9"><div class="cardBody">
      <div class="row"><span class="lbl">PLAYERS</span>
        <${Stepper} label="players" value=${s.players} onMinus=${() => upd({ players: clamp(s.players - 1, 1, MTG.MAX_SEATS) })} onPlus=${() => upd({ players: clamp(s.players + 1, 1, MTG.MAX_SEATS) })} /></div>
      <div class="row"><span class="lbl">STARTING LIFE</span>
        <${Stepper} label="starting life" value=${s.life} onMinus=${() => upd({ life: clamp(s.life - 5, 5, 200) })} onPlus=${() => upd({ life: clamp(s.life + 5, 5, 200) })} /></div>
      ${TURNS && html`<div class="row">
        <div class="col" style="gap:14px"><span class="lbl">TURN TIMER</span><span class="sub" style=${{ opacity: s.timerOn ? 1 : 0.35 }}>MIN PER TURN</span></div>
        <div class="col" style="align-items:flex-end;gap:6px">
          <${Switch} label="Turn timer" on=${s.timerOn} onToggle=${() => upd({ timerOn: !s.timerOn })} />
          <${Stepper} small label="minutes" value=${s.mins} disabled=${!s.timerOn} onMinus=${() => upd({ mins: clamp(s.mins - 1, 1, 30) })} onPlus=${() => upd({ mins: clamp(s.mins + 1, 1, 30) })} />
        </div>
      </div>`}
      <div class="row"><div class="col"><span class="lbl">COMMANDER</span><span class="sub">DAMAGE & TAX</span></div>
        <${Switch} label="Commander" on=${s.commander} onToggle=${() => upd({ commander: !s.commander })} /></div>
      <div class="col" style="gap:18px;padding-top:22px">
        <div class="col" style="gap:0">
          <button class="flatLink ruled" onClick=${() => go('host')}><span class="col">HOST A GAME<span>PLAYERS JOIN FROM THEIR OWN PHONES</span></span><${Chevron} /></button>
          <button class="flatLink ruled" onClick=${() => go('join')}><span class="col">JOIN A GAME<span>ENTER A HOST'S GAME CODE</span></span><${Chevron} /></button>
          ${!PREVIEW && html`<button class="flatLink ruled" onClick=${() => go('players')}><span class="col">PLAYERS & STATS<span>ACCOUNTS, SAVED COMMANDERS AND RECORDS</span></span><${Chevron} /></button>`}
          <${InstallRow} />
        </div>
        <button class="goldBtn goldTex" onClick=${startLocal}>START LOCAL GAME</button>
      </div>
    </div></div>
  </div>`;
}

// ---------- PLAYERS & STATS ----------
function Players() {
  const st = useStore();
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const sign = async (create) => {
    if (name.trim().length < 2) { setErr('NAMES NEED AT LEAST 2 CHARACTERS'); return; }
    if (!/^\d{4,8}$/.test(pin)) { setErr('THE PIN IS 4 TO 8 DIGITS'); return; }
    setBusy(true); setErr('');
    const e = await signIn(name.trim(), pin, create);
    setBusy(false);
    if (e) setErr(e); else { setName(''); setPin(''); }
  };
  const pct = (p) => (p.stats.games ? ' · ' + Math.round((100 * p.stats.wins) / p.stats.games) + '%' : '');
  return html`<div class="tbl screen">
    <div class="tblBlur" aria-hidden="true"></div>
    <${Title} sub="PLAYERS & STATS" />
    <div class="card mgrCard frame9"><div class="cardBody">
      ${st.accounts.length === 0 && html`<div class="hint" style="padding:8px 0 14px">No players on this device yet. Create an account below; it remembers the player's commanders and keeps their record.</div>`}
      ${st.accounts.map((a) => { const p = st.profiles[a.key]; return html`<button class="flatLink ruled" onClick=${() => go('player/' + encodeURIComponent(a.key))}>
        <span class="avatar">${(p && p.icon) || a.name.slice(0, 1).toUpperCase()}</span>
        <span class="col" style="flex:1 1 0;min-width:0;text-align:left">${a.name.toUpperCase()}<span>${p ? `${p.stats.games} GAME${p.stats.games === 1 ? '' : 'S'} · ${p.stats.wins} WIN${p.stats.wins === 1 ? '' : 'S'}${pct(p)}` : 'TAP TO OPEN'}</span></span><${Chevron} /></button>`; })}
      <div class="col" style="gap:12px;padding:16px 0 8px">
        <span class="lbl">ADD A PLAYER</span>
        <${GoogleButton} onDone=${(key) => go('player/' + encodeURIComponent(key))} onError=${setErr} />
        ${st.googleId && html`<span class="sub">OR USE A NAME AND PIN</span>`}
        <input class="boxIn" style="flex:none" type="text" maxlength="24" autocomplete="off" aria-label="Player name" placeholder="Player name" value=${name} onInput=${(e) => setName(e.target.value)} />
        <div style="display:flex;gap:12px">
          <input class="boxIn" type="password" inputmode="numeric" maxlength="8" autocomplete="off" aria-label="PIN" placeholder="PIN" value=${pin} onInput=${(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))} />
          <button class="smallBtn" disabled=${busy} onClick=${() => sign(false)}>SIGN IN</button>
          <button class="smallBtn" disabled=${busy} onClick=${() => sign(true)}>CREATE</button>
        </div>
        <div class="err">${err}</div>
      </div>
      <button class="flatLink back" onClick=${() => go('setup')}><${Chevron} left />BACK TO SETUP</button>
    </div></div>
  </div>`;
}

const when = (t) => { try { return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase(); } catch { return ''; } };
const record = (st) => `${st.games} GAME${st.games === 1 ? '' : 'S'} · ${st.wins} WIN${st.wins === 1 ? '' : 'S'}` + (st.games ? ' · ' + Math.round((100 * st.wins) / st.games) + '%' : '');
function FriendRow({ f, action, onAction }) {
  return html`<div class="friendRow ruled">
    <span class="avatar">${f.icon || f.name.slice(0, 1).toUpperCase()}</span>
    <span class="col" style="flex:1 1 0;min-width:0;gap:2px">
      <span class="lbl" style="font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${f.name.toUpperCase()}${f.mutual ? html` <span class="subGold">· FRIENDS</span>` : ''}</span>
      <span class="sub">${record(f.stats)}${f.games ? ` · ${f.games} WITH YOU` : ''}</span>
      ${f.top && html`<span class="sub" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">PLAYS ${f.top.name.toUpperCase()}</span>`}
    </span>
    <button class="textBtn" style="height:44px" onClick=${onAction}>${action}</button>
  </div>`;
}
const pctOf = (st) => (st && st.games ? Math.round((100 * st.wins) / st.games) : 0);
const lengthOf = (m) => (m >= 60 ? Math.floor(m / 60) + 'H ' + String(m % 60).padStart(2, '0') + 'M' : m + 'M');
function Podium({ r, place, me }) {
  return html`<div class=${'podium p' + place + (me ? ' me' : '')}>
    <span class="avatar">${r.icon || r.name.slice(0, 1).toUpperCase()}</span>
    <span class="rank">${place}</span>
    <span class="who">${r.name.toUpperCase()}</span>
    <span class="pct">${r.stats.games ? pctOf(r.stats) + '%' : '—'}</span>
    <span class="sub">${r.stats.games} GAME${r.stats.games === 1 ? '' : 'S'}</span>
    <span class="wl"><b>${r.stats.wins}</b> – <i>${r.stats.games - r.stats.wins}</i></span>
  </div>`;
}
// One player's page, laid out for a phone first: a top bar, tabs, then stats with a standings podium,
// commanders, game history and friends.
function Profile({ k }) {
  const st = useStore();
  const [tab, setTab] = useState('stats');
  const [picking, setPicking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [friend, setFriend] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => { refreshProfile(k); }, [k]);
  const a = st.accounts.find((x) => x.key === k);
  const p = st.profiles[k];
  if (!a) return html`<div class="prof tbl"><div class="profIn"><div class="profBar"><button class="profBack" aria-label="Back" onClick=${() => go('players')}><${Chevron} left /></button><span class="profName">PLAYER</span></div>
    <div class="hint" style="padding:24px 4px">This player is not signed in on this device.</div></div></div>`;
  const post = async (path, body) => { const e = await accountPost(k, path, body); setErr(e); return !e; };
  const addFriend = async (name) => { if ((name || '').trim().length < 2) { setErr("TYPE A FRIEND'S PLAYER NAME"); return; } if (await post('friend', { name })) setFriend(''); };
  const tabs = [['stats', 'STATS'], ['commanders', 'COMMANDERS'], ['history', 'GAMES'], ['friends', 'FRIENDS']];
  const icon = (p && p.icon) || a.name.slice(0, 1).toUpperCase();
  let body = html`<div class="hint" style="padding:24px 4px">Loading…</div>`;
  if (p && tab === 'stats') {
    const timed = p.history.filter((h) => h.mins > 0);
    const avg = timed.length ? Math.round(timed.reduce((n, h) => n + h.mins, 0) / timed.length) : 0;
    const rows = [{ key: p.key, name: p.name, icon: p.icon, stats: p.stats, me: true }].concat(p.friends)
      .sort((x, y) => (y.stats.games > 0) - (x.stats.games > 0) || pctOf(y.stats) - pctOf(x.stats) || y.stats.games - x.stats.games);
    const best = p.commanders.slice().sort((x, y) => (y.wins || 0) - (x.wins || 0) || (y.games || 0) - (x.games || 0))[0];
    const streak = (() => { let n = 0; for (const h of p.history) { if (h.won) n++; else break; } return n; })();
    body = html`
      <div class="statRow">
        <div><span class="sub">GAMES</span><b class="pete">${p.stats.games}</b></div>
        <div><span class="sub">WIN RATE</span><b class="pete">${p.stats.games ? pctOf(p.stats) + '%' : '—'}</b></div>
        <div><span class="sub">AVG GAME</span><b class="pete">${avg ? lengthOf(avg) : '—'}</b></div>
      </div>
      <span class="secHead">STANDINGS</span>
      <div class="podiumRow">
        ${rows[1] ? html`<${Podium} r=${rows[1]} place=${2} me=${rows[1].me} />` : html`<div class="podium ghost"></div>`}
        <${Podium} r=${rows[0]} place=${1} me=${rows[0].me} />
        ${rows[2] ? html`<${Podium} r=${rows[2]} place=${3} me=${rows[2].me} />` : html`<div class="podium ghost"></div>`}
      </div>
      ${rows.slice(3).map((r, n) => html`<div class=${'standRow' + (r.me ? ' me' : '')}>
        <span class="rank">${n + 4}</span><span class="avatar">${r.icon || r.name.slice(0, 1).toUpperCase()}</span>
        <span class="who" style="flex:1 1 0;min-width:0">${r.name.toUpperCase()}</span>
        <span class="col" style="align-items:flex-end;gap:2px"><span class="pct">${r.stats.games ? pctOf(r.stats) + '%' : '—'}</span><span class="sub">${r.stats.games} GAMES · ${r.stats.wins}–${r.stats.games - r.stats.wins}</span></span>
      </div>`)}
      ${rows.length < 2 && html`<div class="hint" style="padding:4px 4px 0;text-align:center">Add friends in the Friends tab to see how you rank against them.</div>`}
      ${best && html`<span class="secHead">BEST COMMANDER</span>
      <div class="bestCard" style=${best.art ? { backgroundImage: `linear-gradient(90deg, rgba(8,8,10,0.92) 30%, rgba(8,8,10,0.35)), url("${best.art}")` } : null}>
        <span class="who">${best.name.toUpperCase()}</span><span class="sub">${best.games ? record(best) : 'NOT PLAYED YET'}</span>
      </div>`}
      ${streak > 1 && html`<div class="hint" style="padding:12px 4px 0;text-align:center">ON A ${streak}-GAME WIN STREAK</div>`}
      <button class="textBtn" style="align-self:center;height:44px;margin-top:18px;opacity:0.8" onClick=${() => { forgetAccount(k); go('players'); }}>SIGN OUT ON THIS DEVICE</button>`;
  } else if (p && tab === 'commanders') {
    body = html`<div style="padding:14px 0 6px">
        ${adding ? html`<${CmdrSearch} autoFocus onPick=${async (c) => { if (await post('commander', { cmdr: { name: c.name, art: c.art || '', image: c.image || '' } })) setAdding(false); }} />
          <button class="textBtn" style="height:40px" onClick=${() => setAdding(false)}>CANCEL</button>`
        : html`<button class="addCmdr" style="width:100%;height:52px;margin:0" onClick=${() => setAdding(true)}>+ ADD A COMMANDER</button>`}
      </div>
      ${p.commanders.length === 0 && !adding && html`<div class="hint" style="padding:10px 4px">No commanders yet. Add the ones you play and they are one tap away at the table.</div>`}
      ${p.commanders.map((c) => html`<div class="friendRow ruled">
        <span class="art" style=${c.art ? { backgroundImage: `url("${c.art}")` } : null}>${c.art ? '' : 'ART'}</span>
        <span class="col" style="flex:1 1 0;min-width:0;gap:2px"><span class="who">${c.name.toUpperCase()}</span><span class="sub">${c.games ? record(c) : 'NOT PLAYED YET'}</span></span>
        <button class="textBtn" style="height:44px" onClick=${() => post('commander/remove', { name: c.name })}>REMOVE</button>
      </div>`)}`;
  } else if (p && tab === 'history') {
    body = html`${p.history.length === 0 && html`<div class="hint" style="padding:24px 4px">No games saved yet. When one player is left standing, tap SAVE GAME on the table.</div>`}
      ${p.history.map((h) => html`<div class="friendRow ruled">
        <span class=${'result ' + (h.won ? 'won' : 'lost')}>${h.won ? 'WIN' : 'LOSS'}</span>
        <span class="col" style="flex:1 1 0;min-width:0;gap:2px">
          <span class="who">${(h.commander || 'NO COMMANDER').toUpperCase()}</span>
          <span class="sub ell">${when(h.at)} · ${h.players} PLAYERS${h.mins ? ' · ' + lengthOf(h.mins) : ''}${h.won ? '' : ' · ' + String(h.winner || '').toUpperCase() + ' WON'}</span>
          ${h.table && html`<span class="sub ell" style="opacity:0.7">${h.table.join(', ').toUpperCase()}</span>`}
        </span>
      </div>`)}`;
  } else if (p && tab === 'friends') {
    body = html`<div style="display:flex;gap:10px;padding:14px 0 8px">
        <input class="boxIn" type="text" maxlength="24" autocomplete="off" aria-label="Friend's player name" placeholder="Friend's player name" value=${friend} onInput=${(e) => setFriend(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter') addFriend(friend); }} />
        <button class="smallBtn" onClick=${() => addFriend(friend)}>ADD</button>
      </div>
      ${p.friends.length === 0 && html`<div class="hint" style="padding:6px 4px 10px">Add a friend by their player name to see their record and what they play.</div>`}
      ${p.friends.map((f) => html`<${FriendRow} f=${f} action="REMOVE" onAction=${() => post('friend/remove', { name: f.name })} />`)}
      ${p.playedWith.length > 0 && html`<span class="secHead">PLAYED WITH</span>`}
      ${p.playedWith.map((f) => html`<${FriendRow} f=${f} action="ADD" onAction=${() => addFriend(f.name)} />`)}`;
  }
  return html`<div class="prof tbl"><div class="profIn">
    <div class="profBar">
      <button class="profBack" aria-label="Back to all players" onClick=${() => go('players')}><${Chevron} left /></button>
      <button class="avatar" aria-label="Change icon" onClick=${() => setPicking(!picking)}>${icon}</button>
      <span class="profName">${a.name.toUpperCase()}</span>
      <button class="textBtn" style="height:44px;font-size:11px" onClick=${() => setPicking(!picking)}>${picking ? 'DONE' : 'ICON'}</button>
    </div>
    ${picking && html`<div class="iconGrid">${ICONS.map((ic) => html`<button class=${'iconPick' + (p && p.icon === ic ? ' on' : '')} aria-label=${'Icon ' + ic} onClick=${async () => { if (await post('icon', { icon: ic })) setPicking(false); }}>${ic}</button>`)}</div>`}
    <div class="tabRow">${tabs.map(([id, label]) => html`<button class=${'tabBtn' + (tab === id ? ' on' : '')} onClick=${() => { setTab(id); setErr(''); }}>${label}</button>`)}</div>
    <div class="profBody">${body}<div class="err" style="text-align:center">${err}</div></div>
  </div></div>`;
}

// ---------- HOST ----------
function Host() {
  const [code, setCode] = useState(() => MTG.makeCode());
  const [locked, setLocked] = useState(false);
  const [spec, setSpec] = useState(true);
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async () => {
    if (locked && !pw.trim()) { setErr('SET A PASSWORD OR TURN IT OFF'); return; }
    setBusy(true); setErr('');
    const e = await createHosted({ code, locked, password: pw.trim(), spectators: spec });
    setBusy(false);
    if (e) setErr(PREVIEW ? 'ONLINE GAMES WORK ON THE LIVE APP, NOT IN THIS PREVIEW' : e);
  };
  return html`<div class="tbl screen">
    <div class="tblBlur" aria-hidden="true"></div>
    <${Title} sub="HOST A GAME" />
    <div class="card mgrCard frame9"><div class="cardBody">
      <div class="row" style="padding:10px 0 20px">
        <div class="col" style="gap:6px"><span class="lbl">GAME CODE</span><span class="bigCode" style="font-size:58px;padding-left:0">${code}</span></div>
        <button class="iconBtn" style="width:76px;height:76px;color:var(--gold)" aria-label="Generate a new code" onClick=${() => setCode(MTG.makeCode())}>
          <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 4v6h-6"></path><path d="M18.5 15a7 7 0 1 1-1.6-7.3L20 10"></path></svg></button>
      </div>
      <div class="row"><div class="col"><span class="lbl">PASSWORD</span><span class="sub">${locked ? 'REQUIRED TO JOIN' : 'ANYONE WITH THE CODE'}</span></div>
        <${Switch} label="Password" on=${locked} onToggle=${() => setLocked(!locked)} /></div>
      ${locked && html`<div class="ruled" style="padding:6px 0 18px"><input class="field text" type="password" aria-label="Game password" placeholder="Set a password" value=${pw} onInput=${(e) => setPw(e.target.value)} /></div>`}
      <div class="row"><div class="col"><span class="lbl">SPECTATORS</span><span class="sub">${spec ? 'CAN WATCH WITHOUT A SEAT' : 'PLAYERS ONLY'}</span></div>
        <${Switch} label="Allow spectators" on=${spec} onToggle=${() => setSpec(!spec)} /></div>
      <div class="hint" style="padding-top:6px">Players, life and commander come from the setup screen.</div>
      <div class="err">${err}</div>
      <div class="col" style="gap:18px">
        <button class="goldBtn goldTex" disabled=${busy} onClick=${create}>${busy ? 'CREATING…' : 'CREATE GAME'}</button>
        <button class="flatLink back" onClick=${() => go('setup')}><${Chevron} left />BACK TO SETUP</button>
      </div>
    </div></div>
  </div>`;
}

// ---------- JOIN ----------
function Join({ initial }) {
  const [code, setCode] = useState((initial || '').toUpperCase().slice(0, 6));
  const [pw, setPw] = useState('');
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setInfo(null); setErr('');
    if (code.length !== 6 || PREVIEW) return;
    let live = true;
    net.ask({ t: 'peek', code }, ['peek']).then((r) => {
      if (!live) return;
      if (r.t === 'peek' && r.exists) setInfo(r);
      else setErr(r.error === 'timeout' ? "CAN'T REACH THE SERVER" : 'NO GAME WITH THAT CODE');
    });
    return () => { live = false; };
  }, [code]);
  const act = async (as) => {
    if (code.length !== 6) { setErr('ENTER THE 6-CHARACTER CODE'); return; }
    if (PREVIEW) { setErr('ONLINE GAMES WORK ON THE LIVE APP, NOT IN THIS PREVIEW'); return; }
    setBusy(true); setErr('');
    const e = await joinGame(code, pw, as);
    setBusy(false); if (e) setErr(e);
  };
  const locked = info ? info.locked : false;
  return html`<div class="tbl screen">
    <div class="tblBlur" aria-hidden="true"></div>
    <${Title} sub="JOIN A GAME" />
    <div class="card mgrCard frame9"><div class="cardBody">
      <div class="col ruled" style="gap:14px;padding:14px 0 22px">
        <label class="lbl" for="code">GAME CODE</label>
        <input id="code" class="field code" maxlength="6" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABC123" value=${code}
          onInput=${(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))} />
        <span class="sub">${info ? `${info.open} OPEN SEAT${info.open === 1 ? '' : 'S'} · ${info.players} PLAYERS` : 'ASK THE HOST FOR THE 6-CHARACTER CODE'}</span>
      </div>
      ${locked && html`<div class="col ruled" style="gap:14px;padding:14px 0 22px">
        <div style="display:flex;align-items:center;gap:10px"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 018 0v4"></path></svg><label class="lbl" for="pw">PASSWORD</label></div>
        <input id="pw" class="field text" type="password" placeholder="Enter password" value=${pw} onInput=${(e) => setPw(e.target.value)} />
        <span class="sub">THIS GAME IS PASSWORD LOCKED</span></div>`}
      <div class="err" style="padding-top:8px">${err}</div>
      <div class="col" style="gap:18px">
        <button class="goldBtn goldTex" disabled=${busy || (info && info.open === 0)} onClick=${() => act('player')}>JOIN GAME</button>
        <button class="goldBtn goldTex" disabled=${busy || (info && !info.spectators)} onClick=${() => act('spectator')}>SPECTATE</button>
        <button class="flatLink back" onClick=${() => go('setup')}><${Chevron} left />BACK TO SETUP</button>
      </div>
    </div></div>
  </div>`;
}

// ---------- seats ----------
function quadsAll(W, H) {
  const m = 20, gap = 18;
  const cw = (W - 2 * m - gap) / 2, rh = (H - 2 * m - gap) / 2;
  const x2 = m + cw + gap, y2 = m + rh + gap;
  const tw = (W - 2 * m - 2 * gap) / 3, x3 = (k) => m + k * (tw + gap);
  return {
    bl: { x: m, y: y2, w: cw, h: rh, rot: 0 },
    br: { x: x2, y: y2, w: cw, h: rh, rot: 0 },
    tr: { x: x2, y: m, w: cw, h: rh, rot: 180 },
    tl: { x: m, y: m, w: cw, h: rh, rot: 180 },
    bottom: { x: m, y: y2, w: W - 2 * m, h: rh, rot: 0, wide: true },
    top: { x: m, y: m, w: W - 2 * m, h: rh, rot: 180, wide: true },
    solo: { x: m, y: m, w: W - 2 * m, h: H - 2 * m, rot: 0, wide: true, solo: true },
    // thirds for 5 and 6 players; the middle seats stop short of the End Turn button
    t3l: { x: m, y: m, w: tw, h: rh, rot: 180, fit: true },
    t3m: { x: x3(1), y: m, w: tw, h: rh - NOTCH, rot: 180, fit: true },
    t3r: { x: x3(2), y: m, w: tw, h: rh, rot: 180, fit: true },
    b3l: { x: m, y: y2, w: tw, h: rh, rot: 0, fit: true },
    b3m: { x: x3(1), y: y2 + NOTCH, w: tw, h: rh - NOTCH, rot: 0, fit: true },
    b3r: { x: x3(2), y: y2, w: tw, h: rh, rot: 0, fit: true },
  };
}
// seat order runs clockwise around the table (Magic passes the turn to the left)
const NOTCH = TURNS ? 110 : 0;
const LAYOUTS = {
  1: ['solo'], 2: ['bottom', 'top'], 3: ['bottom', 'tl', 'tr'], 4: ['bl', 'tl', 'tr', 'br'],
  5: ['bl', 't3l', 't3m', 't3r', 'br'], 6: ['b3l', 't3l', 't3m', 't3r', 'b3r', 'b3m'],
};
// a seat is drawn at no less than this size, then shrunk to fit a smaller space (q.fit)
const SEAT_MIN_W = 560, SEAT_MIN_H = 400;
const fitScale = (w, h) => Math.min(1, w / SEAT_MIN_W, h / SEAT_MIN_H);
// ---------- table arrangements: seats on any edge, turned to face whoever sits there ----------
// Returns one box per seat, in seat order (clockwise from the bottom-left seat). `upright` is for the TV.
function slotsFor(plan, W, H, upright) {
  const m = 20, gap = 18;
  const { t, b, l, r } = plan;
  const n = t + b + l + r;
  const mid = t + b > 0;
  const cols = (l ? 1 : 0) + (r ? 1 : 0);
  const cw = !cols ? 0 : mid ? Math.round((W - 2 * m) * 0.27) : (W - 2 * m - (cols - 1) * gap) / cols;
  const mx = m + (l ? cw + gap : 0), mw = W - 2 * m - (l ? cw + gap : 0) - (r ? cw + gap : 0);
  const rows = (t ? 1 : 0) + (b ? 1 : 0);
  const rh = (H - 2 * m - (rows > 1 ? gap : 0)) / Math.max(rows, 1);
  const row = (cnt, y, rot) => Array.from({ length: cnt }, (_, k) => { const w = (mw - (cnt - 1) * gap) / cnt; return { x: mx + k * (w + gap), y, w, h: rh, rot }; });
  const col = (cnt, x, rot) => Array.from({ length: cnt }, (_, k) => { const h = (H - 2 * m - (cnt - 1) * gap) / cnt; return { x, y: m + k * (h + gap), w: cw, h, rot }; });
  const T = row(t, m, 180), B = row(b, t ? m + rh + gap : m, 0), L = col(l, m, 90), R = col(r, W - m - cw, 270);
  const seq = (B.length ? [B[0]] : []).concat(L.slice().reverse(), T, R, B.slice(1).reverse());
  // where the TV button goes: a spot where seats meet, clear of names and buttons
  let spot = { x: W - 70, y: 70 };
  if (n > 1) {
    if (rows === 2 || !mid) spot = { x: mid ? mx + mw / 2 : W / 2, y: H / 2 };
    else if (t + b > 1) { const w = (mw - (t + b - 1) * gap) / (t + b); spot = { x: mx + w + gap / 2, y: H / 2 }; }
    else spot = { x: l ? mx - gap / 2 : mx + mw + gap / 2, y: H / 2 };
  }
  const slots = seq.map((q) => ({ ...q, rot: upright ? 0 : q.rot, fit: true, solo: n === 1 }));
  slots.spot = spot;
  return slots;
}
// seats listed by edge, in reading order along that edge (left to right, top to bottom)
function edgesOf(plan) {
  const E = { t: [], b: [], l: [], r: [] };
  let k = 0;
  if (plan.b) E.b[0] = k++;
  for (let i = plan.l - 1; i >= 0; i--) E.l[i] = k++;
  for (let i = 0; i < plan.t; i++) E.t[i] = k++;
  for (let i = 0; i < plan.r; i++) E.r[i] = k++;
  for (let i = plan.b - 1; i >= 1; i--) E.b[i] = k++;
  return E;
}
const edgesToOrder = (E) => (E.b.length ? [E.b[0]] : []).concat(E.l.slice().reverse(), E.t, E.r, E.b.slice(1).reverse());
// what the table would look like if seat `from` were dropped at (x, y)
function arrangeAt(plan, from, x, y, W, H) {
  const E = edgesOf(plan);
  let home = 'b';
  ['t', 'b', 'l', 'r'].forEach((k) => { const i = E[k].indexOf(from); if (i >= 0) { home = k; E[k].splice(i, 1); } });
  const cap = { t: 3, b: 3, l: 2, r: 2 };
  let edge = x < W * 0.2 ? 'l' : x > W * 0.8 ? 'r' : y < H / 2 ? 't' : 'b';
  if (E[edge].length >= cap[edge]) edge = home; // that edge is full
  const cnt = E[edge].length;
  const rel = edge === 'l' || edge === 'r' ? y / H : x / W;
  E[edge].splice(Math.max(0, Math.min(cnt, Math.floor(rel * (cnt + 1)))), 0, from);
  return { plan: { t: E.t.length, b: E.b.length, l: E.l.length, r: E.r.length }, order: edgesToOrder(E) };
}
const seatRot = (n, i) => (['tr', 'tl', 'top', 't3l', 't3m', 't3r'].includes((LAYOUTS[n] || LAYOUTS[4])[i]) ? 180 : 0);
const quadsFor = (n, W, H) => { const Q = quadsAll(W, H); return (LAYOUTS[n] || LAYOUTS[4]).map((k) => Q[k]); };

// running "+3 / −2" next to the life total, cleared after a pause
function useDelta(life) {
  const prev = useRef(life);
  const [delta, setDelta] = useState(0);
  const t = useRef(null);
  useEffect(() => {
    const d = life - prev.current;
    prev.current = life;
    if (!d) return;
    setDelta((x) => x + d);
    clearTimeout(t.current);
    t.current = setTimeout(() => setDelta(0), 1600);
  }, [life]);
  useEffect(() => () => clearTimeout(t.current), []);
  return delta;
}

// a wash of the player's colour over their seat (lighter when commander art is showing)
const tintStyle = (hex, overArt) => `background:linear-gradient(180deg, ${hex}${overArt ? '4D' : '66'} 0%, ${hex}${overArt ? '1F' : '33'} 55%, ${hex}${overArt ? '33' : '4D'} 100%);box-shadow:inset 0 0 0 2px ${hex}99`;

// ---------- name editor: one big upright box pinned to the top of the screen, clear of the keyboard ----------
let nameEl = null;
function openName(i) {
  if (!S.game || !S.game.seats[i]) return;
  // focus inside the tap itself so phones bring the keyboard up
  if (nameEl) { nameEl.value = S.game.seats[i].name || ''; try { nameEl.focus(); nameEl.select(); } catch {} }
  set({ nameEdit: i });
}
function closeName(save) {
  const i = S.nameEdit;
  if (i < 0) return;
  const v = nameEl ? nameEl.value : '';
  set({ nameEdit: -1 });
  if (nameEl) nameEl.blur();
  if (save && S.game && S.game.seats[i] && v.trim() !== S.game.seats[i].name) dispatch({ type: 'name', seat: i, name: v });
}
function NameEditor() {
  const st = useStore();
  const i = st.nameEdit;
  const open = i >= 0 && !!(st.game && st.game.seats[i]);
  const [form, setForm] = useState(false);
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setForm(false); setPin(''); setErr(''); }, [i]);
  const pick = (key) => { set({ nameEdit: -1 }); if (nameEl) nameEl.blur(); seatAs(i, key); };
  const sign = async (create) => {
    const name = nameEl ? nameEl.value.trim() : '';
    if (name.length < 2) { setErr('TYPE THE PLAYER NAME ABOVE FIRST'); return; }
    if (!/^\d{4,8}$/.test(pin)) { setErr('THE PIN IS 4 TO 8 DIGITS'); return; }
    setBusy(true); setErr('');
    const e = await signIn(name, pin, create);
    setBusy(false);
    if (e) { setErr(e); return; }
    pick(name.toLowerCase().replace(/\s+/g, ' '));
  };
  const tab = open ? 0 : -1;
  return html`<div class=${'nameEdit' + (open ? ' open' : '')} onPointerDown=${(e) => { if (e.target === e.currentTarget) { e.preventDefault(); closeName(true); } }}>
    <div class="nameEditBar">
      <span class="lbl">${open ? 'PLAYER ' + (i + 1) + ' NAME' : ''}</span>
      <input ref=${(el) => { if (el) nameEl = el; }} class="nameEditIn" type="text" maxlength="24" placeholder="Player name" aria-label="Player name"
        autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck=${false} enterkeyhint="done" tabindex=${tab}
        onKeyDown=${(e) => { if (e.key === 'Enter') { if (form) sign(false); else closeName(true); } else if (e.key === 'Escape') closeName(false); }} />
      <button class="goldBtn goldTex nameEditDone" tabindex=${tab} onClick=${() => closeName(true)}>DONE</button>
      ${!PREVIEW && html`<div class="acctRow">
        ${st.accounts.length > 0 && html`<span class="sub" style="width:100%">SAVED PLAYERS · TAP TO SIT</span>`}
        ${st.accounts.map((a) => html`<button class="acctChip" tabindex=${tab} onClick=${() => pick(a.key)}>${st.profiles[a.key] && st.profiles[a.key].icon ? st.profiles[a.key].icon + ' ' : ''}${a.name.toUpperCase()}</button>`)}
        <button class="acctChip new" tabindex=${tab} onClick=${() => { setForm(!form); setErr(''); }}>${form ? 'CANCEL' : '+ SIGN IN / NEW PLAYER'}</button>
      </div>`}
      ${form && html`<div class="acctForm">
        <${GoogleButton} onDone=${pick} onError=${setErr} />
        <span class="hint" style="width:100%">An account remembers this player's commanders and record. Type the name above, then a 4 to 8 digit PIN.</span>
        <input class="boxIn" type="password" inputmode="numeric" maxlength="8" autocomplete="off" aria-label="PIN" placeholder="PIN" value=${pin}
          onInput=${(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))} onKeyDown=${(e) => { if (e.key === 'Enter') sign(false); }} />
        <button class="smallBtn" disabled=${busy} onClick=${() => sign(false)}>SIGN IN</button>
        <button class="smallBtn" disabled=${busy} onClick=${() => sign(true)}>CREATE</button>
        <span class="err" style="width:100%">${err}</span>
      </div>`}
    </div>
  </div>`;
}

// quick commander search, opened straight from a seat; same top-of-screen sheet as the name editor
function CmdrPicker() {
  const st = useStore();
  const i = st.cmdrPick;
  const open = i >= 0 && !!(st.game && st.game.seats[i]);
  const [vh, setVh] = useState(0);
  useEffect(() => {
    const vv = window.visualViewport;
    const f = () => setVh(vv ? vv.height : innerHeight);
    f();
    if (vv) vv.addEventListener('resize', f);
    addEventListener('resize', f);
    return () => { if (vv) vv.removeEventListener('resize', f); removeEventListener('resize', f); };
  }, []);
  if (!open) return null;
  const close = () => set({ cmdrPick: -1 });
  const prof = st.profiles[st.game.seats[i].acct];
  const saved = prof ? prof.commanders.slice(0, 8) : [];
  const take = (c) => { dispatch({ type: 'addCmdr', seat: i, cmdr: c }); saveCommander(i, c); close(); };
  return html`<div class="nameEdit open" onPointerDown=${(e) => { if (e.target === e.currentTarget) { e.preventDefault(); close(); } }}>
    <div class="nameEditBar cmdrBar" style=${vh ? { maxHeight: Math.max(220, vh - 28) + 'px' } : null}>
      <div style="width:100%;display:flex;align-items:center;justify-content:space-between"><span class="lbl" style="width:auto">${MTG.seatLabel(st.game, i).toUpperCase()} · COMMANDER</span>
        <button class="textBtn" onClick=${close}>CANCEL</button></div>
      ${saved.length > 0 && html`<div class="col" style="width:100%;gap:0">
        <span class="sub">${prof.name.toUpperCase()}'S COMMANDERS · TAP TO USE</span>
        ${saved.map((c) => html`<button class="pickRow" style="justify-content:flex-start" onClick=${() => take(c)}>
          <span class="art" style=${c.art ? { backgroundImage: `url("${c.art}")` } : null}>${c.art ? '' : 'ART'}</span>
          <span class="col" style="flex:1 1 0;min-width:0"><span style="font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${c.name.toUpperCase()}</span>
            <span class="subGold">${c.games ? `${c.games} GAME${c.games === 1 ? '' : 'S'} · ${c.wins} WIN${c.wins === 1 ? '' : 'S'}` : 'NOT PLAYED YET'}</span></span><${Chevron} /></button>`)}
      </div>`}
      <div style="width:100%"><${CmdrSearch} autoFocus=${!saved.length} onPick=${take} /></div>
    </div>
  </div>`;
}

function Seat({ g, i, q, onMenu, canEdit, showActive, mark }) {
  const wasEdit = useRef(canEdit);
  useEffect(() => {
    if (canEdit && !wasEdit.current && i === S.seat && !g.seats[i].name && S.role === 'player') openName(i);
    wasEdit.current = canEdit;
  }, [canEdit, S.seat === i]);
  const s = g.seats[i];
  const delta = useDelta(s.life);
  const d = (a) => canEdit && dispatch({ ...a, seat: i });
  const det = MTG.details(g, i);
  const n = MTG.activeCount(g, i);
  const centerPos = q.wide && !q.solo ? 'left: 60px; width: 520px' : (q.solo ? 'left: 0; right: 0' : 'left: 0; right: 0');
  const detPos = q.wide && !q.solo ? 'left: 60px; width: 520px' : 'left: 130px; right: 130px';
  const cmdr = g.settings.commander;
  const art = s.cmdrs[0] && (s.cmdrs[0].art || s.cmdrs[0].image);
  const turned = q.rot === 90 || q.rot === 270; // side seats: laid out wide, then turned to face the edge
  const lw = turned ? q.h : q.w, lh = turned ? q.w : q.h;
  const fs = q.fit ? fitScale(lw, lh) : 1;
  const iw = lw / fs, ih = lh / fs; // the size the seat is laid out at before shrinking
  const move = q.rot === 180 ? `translate(${q.w}px,${q.h}px) rotate(180deg) ` : q.rot === 90 ? `translate(${q.w}px,0px) rotate(90deg) ` : q.rot === 270 ? `translate(0px,${q.h}px) rotate(270deg) ` : '';
  const inStyle = { right: 'auto', bottom: 'auto', width: iw + 'px', height: ih + 'px', transformOrigin: '0 0', transform: move + `scale(${fs})` };
  const tint = MTG.seatColor(g, i);
  const compact = ih < 440; // short seats (phones): menu button moves to the corner
  return html`<div class=${'seat' + (mark ? ' ' + mark : '')} data-seat=${i} style=${`left:${q.x}px;top:${q.y}px;width:${q.w}px;height:${q.h}px`}>
    <div class="seatIn" style=${inStyle}>
      ${art && html`<div class="seatArt" aria-hidden="true" style=${{ backgroundImage: `url("${art}")` }}></div>`}
      <div class="seatShade" aria-hidden="true"></div>
      ${tint && !art && html`<div class="seatTint" aria-hidden="true" style=${tintStyle(tint, !!art)}></div>`}
      ${showActive && html`<div class="activeEdge" aria-hidden="true"></div>`}
      ${MTG.isDead(g, i) && html`<div class="outVeil" aria-hidden="true">${s.out ? 'CONCEDED' : 'DEFEATED'}</div>`}
      ${!canEdit ? html`<div class=${'nameBand' + (compact ? ' compact' : '')}><span>${s.icon ? s.icon + ' ' : ''}${MTG.seatLabel(g, i).toUpperCase()}</span></div>`
        : html`<button class=${'nameBand' + (compact ? ' compact' : '')} aria-label="Edit player name" onClick=${() => openName(i)}><span>${s.icon ? s.icon + ' ' : ''}${s.name ? s.name.toUpperCase() : html`<i>PLAYER NAME</i>`}</span></button>`}
      <div style=${`position:absolute;top:${compact ? 62 : 84}px;${detPos};display:flex;flex-direction:column;align-items:center;gap:3px;pointer-events:none;z-index:2`}>
        ${det.map((x) => html`<div class="detLine"><b>${x.label}</b><span> ${x.text}</span></div>`)}
        ${canEdit && cmdr && !s.cmdrs.length && !det.length && html`<button class="addCmdr" style="pointer-events:auto" onClick=${() => set({ cmdrPick: i })}>+ COMMANDER</button>`}
      </div>
      ${canEdit && html`<button class="lifeZone" aria-label="Lose one life" style="left:0;padding:0 0 0 38px;text-align:left" onClick=${() => d({ type: 'life', d: -1 })}>−</button>
      <button class="lifeZone" aria-label="Gain one life" style="right:0;padding:0 38px 0 0;text-align:right" onClick=${() => d({ type: 'life', d: 1 })}>+</button>`}
      <div style="position:absolute;top:50%;left:0;right:0;transform:translateY(-50%);display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:2">
        <span class="lifeNum" aria-live="polite" style=${q.solo ? 'font-size:230px' : compact ? 'font-size:118px' : null}>${s.life}</span>
      </div>
      <div class="pete" style=${`position:absolute;top:calc(50% - ${q.solo ? 180 : compact ? 100 : 112}px);left:0;right:0;text-align:center;pointer-events:none;z-index:2;font-size:34px;color:${delta > 0 ? '#7FD08A' : '#E0715B'};text-shadow:0 2px 10px rgba(8,8,10,0.95)`}>${delta ? (delta > 0 ? '+' + delta : String(delta)) : ''}</div>
      <div style=${compact ? 'position:absolute;top:8px;left:8px;z-index:3' : `position:absolute;top:calc(50% + ${q.solo ? 150 : 88}px);left:0;right:0;display:flex;justify-content:center;z-index:2`}>
        <button class="burger" aria-label="Menu" style=${canEdit ? null : { visibility: 'hidden' }} onClick=${() => onMenu(i)}>
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"></path></svg>
          ${n > 0 && html`<span class="badge">${n}</span>`}
        </button>
      </div>
      ${cmdr && (canEdit || s.tax > 0) && html`<div style="position:absolute;bottom:12px;left:130px;right:130px;display:flex;align-items:center;justify-content:center;gap:4px;z-index:2">
        ${canEdit && html`<button class="taxBtn" aria-label="Remove commander tax" onClick=${() => d({ type: 'tax', d: -2 })}>−</button>`}
        <div style="min-width:96px;display:flex;align-items:baseline;justify-content:center;gap:8px;pointer-events:none"><span class="sub" style="letter-spacing:0.2em">TAX</span><b class="pete" style="font-size:32px;line-height:1;color:var(--bright)">${s.tax}</b></div>
        ${canEdit && html`<button class="taxBtn" aria-label="Add commander tax" onClick=${() => d({ type: 'tax', d: 2 })}>+</button>`}
      </div>`}
      ${canEdit && html`<button class="five" style="left:18px" onClick=${() => d({ type: 'life', d: -5 })}>−5</button>
      <button class="five" style="right:18px" onClick=${() => d({ type: 'life', d: 5 })}>+5</button>`}
    </div>
    <div class="seatFrame frame9" aria-hidden="true"></div>
  </div>`;
}

// ---------- turn clock ----------
function useNow(ms = 250) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}
function remaining(g, now) {
  if (!g.settings.timerOn) return null;
  const elapsed = (now + (S.role === 'local' ? 0 : S.clockOffset) - g.turnStartedAt) / 1000;
  return Math.ceil(g.settings.mins * 60 - elapsed);
}
const fmt = (s) => (s <= 0 ? 'TIME' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`);

function EndTurn({ g, x, y, enabled }) {
  const now = useNow();
  const rem = remaining(g, now);
  const [pressed, setPressed] = useState(false);
  const who = MTG.seatLabel(g, g.active).toUpperCase() + "'S TURN";
  return html`<div style=${`position:absolute;left:${x}px;top:${y}px;width:300px;height:0;margin-left:-150px;z-index:12`}>
    <div style="position:absolute;left:0;right:0;top:-112px;height:224px;display:flex;justify-content:center">
      <button class=${'endTurn endTex endGlow' + (pressed ? ' pressed' : '')} aria-label="End turn" disabled=${!enabled}
        onPointerDown=${() => setPressed(true)} onPointerUp=${() => setPressed(false)} onPointerLeave=${() => setPressed(false)}
        onClick=${() => dispatch({ type: 'endTurn' })}>
        <span class="who">${who}</span>
        <span class="big">END<br />TURN</span>
        ${rem !== null && html`<span class=${'clock' + (rem <= 15 ? ' low' : '')}>${fmt(rem)}</span>`}
      </button>
    </div>
  </div>`;
}

// ---------- the table (tablet: every seat, rotated to face its player) ----------
function Table() {
  const st = useStore();
  const g = st.game;
  const [menu, setMenu] = useState(-1);
  const [menuTab, setMenuTab] = useState('');
  const n = g.seats.length;
  const timerOn = g.settings.timerOn;
  const vp = useViewport();
  const plan = MTG.planOf(g);
  const dims = useRef({ W: 1240, H: 992 });
  const { drag, handlers } = useSeatDrag(g, plan, dims);
  return html`<${Stage} turnPortrait minRatio=${1.25} render=${(W, H) => {
    dims.current = { W, H };
    // while a seat is being dragged the table shows where everyone would end up
    const slots = slotsFor(drag ? drag.plan : plan, W, H);
    const place = drag ? drag.order : null; // place[k] = seat sitting in slot k
    const slotOf = (i) => (place ? place.indexOf(i) : i);
    return html`<div class="tbl dragTbl" ...${handlers} style=${`position:relative;width:${W}px;height:${H}px;overflow:hidden`}>
    ${g.seats.map((_, i) => {
      const home = slots[slotOf(i)];
      if (drag && drag.from === i) {
        // the seat in hand: a smaller copy of where it would land, riding under the finger
        const w = home.w * 0.62, h = home.h * 0.62;
        return html`<${Seat} key=${i} g=${g} i=${i} q=${{ ...home, x: drag.x - w / 2, y: drag.y - h / 2, w, h }} canEdit=${true} mark="dragging" showActive=${false} onMenu=${setMenu} />`;
      }
      return html`<${Seat} key=${i} g=${g} i=${i} q=${home} canEdit=${true} showActive=${TURNS && n > 1 && g.active === i && !MTG.isDead(g, i)} onMenu=${setMenu} />`;
    })}
    ${drag && (() => { const q = slots[slotOf(drag.from)]; return html`<div class="dropSlot" style=${`left:${q.x}px;top:${q.y}px;width:${q.w}px;height:${q.h}px`}></div>`; })()}
    ${TURNS && n > 1 && html`<${EndTurn} g=${g} x=${W / 2} y=${H / 2} enabled=${true} />`}
    ${TURNS && n === 1 && timerOn && html`<${SoloClock} g=${g} />`}
    ${!PREVIEW && !TURNS && !drag && html`<${TvButton} x=${slots.spot.x} y=${slots.spot.y} onPair=${() => { setMenuTab('host'); setMenu(0); }} />`}
    ${PREVIEW && html`<${PreviewBar} />`}
  </div>`;
  }} />
  ${drag && html`<div class="sitBanner">DRAG TO ANY EDGE OF THE TABLE · LET GO TO SEAT</div>`}
  <${WinBar} g=${g} />
  ${menu >= 0 && html`<${Menu} g=${g} i=${menu} start=${menuTab} rot=${menuTab || vp.h > vp.w ? 0 : slotsFor(plan, 1240, 992)[menu].rot} isHost=${true} onClose=${() => { setMenu(-1); setMenuTab(''); }} />`}`;
}
// Hold a seat for half a second, then drag it: it follows the finger while the other seats slide and
// resize to show the table you would get. Drop it on any edge (top, bottom, left, right) to seat it there.
function useSeatDrag(g, plan, dims) {
  const [drag, setDrag] = useState(null); // { from, x, y, plan, order } in table coordinates
  const press = useRef(null);
  const live = useRef({ g, plan });
  live.current = { g, plan };
  const n = g.seats.length;
  // screen point -> table point (the table is scaled, and turned sideways on a portrait screen)
  const toTable = (cx, cy) => {
    const el = document.getElementById('stage');
    const { W, H } = dims.current;
    if (!el) return { x: cx, y: cy };
    const r = el.getBoundingClientRect();
    let dx = cx - (r.left + r.width / 2), dy = cy - (r.top + r.height / 2);
    const turned = r.height > r.width;
    const k = (turned ? r.height : r.width) / W;
    if (turned) { const t = dx; dx = dy; dy = -t; }
    return { x: dx / k + W / 2, y: dy / k + H / 2 };
  };
  const seatAt = (p) => {
    const { W, H } = dims.current;
    const slots = slotsFor(live.current.plan, W, H);
    for (let k = 0; k < slots.length; k++) { const q = slots[k]; if (p.x >= q.x && p.x <= q.x + q.w && p.y >= q.y && p.y <= q.y + q.h) return k; }
    return -1;
  };
  const preview = (from, p) => {
    const { W, H } = dims.current;
    return { from, x: p.x, y: p.y, ...arrangeAt(live.current.plan, from, p.x, p.y, W, H) };
  };
  const clear = () => { const p = press.current; if (p) clearTimeout(p.t); press.current = null; setDrag(null); };
  useEffect(() => clear, []);
  const handlers = n < 2 ? {} : {
    onPointerDown: (e) => {
      if (e.button || press.current) return;
      if (e.target && e.target.closest && e.target.closest('.tvBtn')) return; // also the ask button
      const at = toTable(e.clientX, e.clientY);
      const i = seatAt(at);
      if (i < 0) return;
      const p = { id: e.pointerId, i, sx: e.clientX, sy: e.clientY, at, live: false };
      p.t = setTimeout(() => {
        p.live = true;
        try { if (navigator.vibrate) navigator.vibrate(15); } catch {}
        setDrag(preview(i, p.at));
      }, 500);
      press.current = p;
    },
    onPointerMove: (e) => {
      const p = press.current;
      if (!p || e.pointerId !== p.id) return;
      if (!p.live) { if (Math.abs(e.clientX - p.sx) + Math.abs(e.clientY - p.sy) > 14) clear(); return; }
      p.at = toTable(e.clientX, e.clientY);
      setDrag(preview(p.i, p.at));
    },
    onPointerUp: (e) => {
      const p = press.current;
      if (!p || e.pointerId !== p.id) return;
      if (p.live) {
        // the release must not also count as a tap on whatever is under the finger
        const kill = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        addEventListener('click', kill, true);
        setTimeout(() => removeEventListener('click', kill, true), 80);
        const d = preview(p.i, toTable(e.clientX, e.clientY));
        dispatch({ type: 'arrange', order: d.order, plan: d.plan }); // ignored when nothing moved
      }
      clear();
    },
    onPointerCancel: clear,
    onContextMenu: (e) => e.preventDefault(),
  };
  return { drag, handlers };
}
// one player left standing: offer to save the game to everyone's record
function WinBar({ g }) {
  const st = useStore();
  const [busy, setBusy] = useState(false);
  const alive = g.seats.map((_, k) => k).filter((k) => !MTG.isDead(g, k));
  if (PREVIEW || g.seats.length < 2 || alive.length !== 1 || !g.code || st.savedGame === g.startedAt || !g.seats.some((x) => x.acct)) return null;
  const save = async () => {
    setBusy(true);
    const r = await net.ask({ t: 'record', winner: alive[0] }, ['recorded']);
    setBusy(false);
    if (r.t === 'recorded' && (r.ok || /already/i.test(r.error || ''))) {
      set({ savedGame: g.startedAt });
      toast(r.ok ? `Saved to ${r.players} player record${r.players === 1 ? '' : 's'}` : 'This game is already saved');
      S.accounts.forEach((a) => refreshProfile(a.key));
    } else toast(r.t === 'recorded' ? r.error : "Can't reach the server");
  };
  return html`<button class="goldBtn goldTex winBar" disabled=${busy} onClick=${save}>${MTG.seatLabel(g, alive[0]).toUpperCase()} WINS · SAVE GAME</button>`;
}
function SoloClock({ g }) {
  const rem = remaining(g, useNow());
  return html`<div class="pete" style="position:absolute;top:40px;right:60px;z-index:6;font-size:40px;color:var(--gold)">${fmt(rem)}</div>`;
}

// ---------- phone: just my seat ----------
// phone grid: everyone upright. Wide screens use the table's quarters; tall screens stack seats with End Turn in the middle.
function phoneGrid(n, W, H) {
  const m = 20, gap = 18;
  if (W >= H) return { quads: quadsFor(n, W, H).map((q) => ({ ...q, rot: 0, fit: true })), et: { x: W / 2, y: H / 2, s: 0.9 } };
  const strip = TURNS && n > 1 ? 200 : 0;
  // one column while the seats stay readable; two columns once a single column would squeeze them
  const lay = (cols) => {
    const rows = Math.ceil(n / cols);
    const w = (W - 2 * m - gap * (cols - 1)) / cols, h = (H - 2 * m - gap * (rows - 1) - strip) / rows;
    return { cols, rows, w, h, s: Math.min(1, w / SEAT_MIN_W, h / 480) }; // 480: tall enough for the roomy seat layout
  };
  const one = lay(1), two = lay(2);
  const L = n > 2 && two.s > one.s + 0.01 ? two : one;
  const split = Math.ceil(L.rows / 2);
  const quads = []; let y = m, etY = H / 2;
  for (let r = 0; r < L.rows; r++) {
    const inRow = Math.min(L.cols, n - r * L.cols);
    const w = (W - 2 * m - gap * (inRow - 1)) / inRow; // a lone seat on the last row takes the full width
    for (let c = 0; c < inRow; c++) quads.push({ x: m + c * (w + gap), y, w, h: L.h, rot: 0, fit: true });
    y += L.h + gap;
    if (r === split - 1 && strip) { etY = y - gap / 2 + strip / 2; y += strip; }
  }
  return { quads, et: { x: W / 2, y: etY, s: 0.8 } };
}
// A phone that joined a game: the full table, exactly like the tablet (every seat, End Turn in the middle),
// or just this player's seat. Before sitting down, open seats show SIT HERE.
function PlayerView() {
  const st = useStore();
  const g = st.game;
  const i = st.seat;
  const vp = useViewport();
  const [menu, setMenu] = useState(-1);
  const [gridPref, setGrid] = useState(() => store.get('phoneGrid', true));
  const flip = () => { store.set('phoneGrid', !gridPref); setGrid(!gridPref); };
  if (!g) return html`<${Waiting} text="CONNECTING…" />`;
  const seated = i >= 0 && !!g.seats[i];
  const grid = gridPref || !seated;
  const sit = (k) => { set({ seat: k }); net.send({ t: 'sit', seat: k }); }; // the server moves your whole seat with you
  const n = g.seats.length;
  const mine = TURNS && seated && g.active === i;
  const toggle = seated && html`<button class="viewToggle" onClick=${flip} aria-label=${grid ? 'Show only my seat' : 'Show all players'}>
    ${grid ? html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="4" width="16" height="16" rx="2"></rect></svg>MY SEAT`
      : html`<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="8" height="8" rx="1"></rect><rect x="13" y="3" width="8" height="8" rx="1"></rect><rect x="3" y="13" width="8" height="8" rx="1"></rect><rect x="13" y="13" width="8" height="8" rx="1"></rect></svg>`}</button>`;
  const turned = vp.h > vp.w;
  const overlay = html`${toggle}${!seated && html`<div class="sitBanner">TAP AN OPEN SEAT TO SIT DOWN</div>`}${!st.conn && html`<div class="connDot" title="Reconnecting"></div>`}`;
  if (grid) {
    return html`<${Stage} min=${900} render=${(W, H) => {
      const L = phoneGrid(n, W, H);
      return html`<div class="tbl" style=${`position:relative;width:${W}px;height:${H}px;overflow:hidden`}>
        ${L.quads.map((q, k) => html`<${Seat} key=${k} g=${g} i=${k} q=${q} canEdit=${seated} showActive=${TURNS && n > 1 && g.active === k && !MTG.isDead(g, k)} onMenu=${setMenu} />`)}
        ${L.quads.map((q, k) => k === i || g.seats[k].owner ? null : !seated
          ? html`<button class="sitHere" style=${`left:${q.x}px;top:${q.y}px;width:${q.w}px;height:${q.h}px`} onClick=${() => sit(k)}>
              <span class="goldBtn goldTex" style="width:auto;padding:0 34px">SIT HERE</span></button>`
          : html`<div style=${`position:absolute;left:${q.x}px;top:${q.y}px;width:${q.w}px;height:${q.h}px;pointer-events:none;z-index:8`}>
              <button class="movePill" style=${q.w < 700 ? `left:50%;transform:translateX(-50%);top:${Math.round(q.h * 0.2)}px;white-space:nowrap` : 'left:auto;right:18px'} onClick=${() => sit(k)}>MOVE HERE</button></div>`)}
        ${TURNS && n > 1 && html`<div style=${`position:absolute;left:${L.et.x}px;top:${L.et.y}px;transform:scale(${L.et.s});z-index:12`}><${EndTurn} g=${g} x=${0} y=${0} enabled=${seated} /></div>`}
      </div>`;
    }} />
    ${!seated && html`<div class="sitBanner">TAP AN OPEN SEAT TO SIT DOWN</div>`}${!st.conn && html`<div class="connDot" title="Reconnecting"></div>`}
    ${menu >= 0 && html`<${Menu} g=${g} i=${menu} rot=${0} isHost=${false} onView=${menu === i ? flip : null} onClose=${() => setMenu(-1)} />`}`;
  }
  return html`<${Stage} min=${900} render=${(W, H) => {
    const tall = H > W;
    const q = quadsAll(W, H).solo;
    return html`<div class="tbl" style=${`position:relative;width:${W}px;height:${H}px;overflow:hidden`}>
    <${Seat} g=${g} i=${i} q=${q} canEdit=${true} showActive=${mine} onMenu=${setMenu} />
    ${!TURNS ? null : mine ? html`<${EndTurn} g=${g} x=${tall ? W / 2 : W - 190} y=${tall ? H - 270 : 210} enabled=${true} />`
      : html`<div class="sub" style=${`position:absolute;${tall ? 'bottom:120px;left:0;right:0;text-align:center' : 'top:44px;right:60px'};z-index:6;font-size:15px`}>${MTG.seatLabel(g, g.active).toUpperCase()}'S TURN</div>`}
  </div>`;
  }} />
  ${overlay}
  ${menu >= 0 && html`<${Menu} g=${g} i=${menu} rot=${0} isHost=${false} onClose=${() => setMenu(-1)} />`}`;
}
function Waiting({ text }) {
  return html`<div class="tbl screen"><div class="tblBlur"></div><${Title} sub=${text} />
    <button class="flatLink back" style="width:auto;position:relative;z-index:1" onClick=${leaveGame}><${Chevron} left />BACK</button></div>`;
}

// ---------- menu ----------
const HEAD = { '': 'MENU', add: 'COMMANDER', search: 'COMMANDER', cmd: 'COMMANDER DAMAGE', ctr: 'COUNTERS', status: 'STATUS', extra: 'EXTRA TURNS', timer: 'TURN TIMER', host: 'HOSTED GAME' };
function Menu({ g, i, rot, isHost, onClose, onView, start }) {
  const st = useStore();
  const [tab, setTab] = useState(start || '');
  const [pick, setPick] = useState(false);
  const [custom, setCustom] = useState('');
  const [confirm, setConfirm] = useState('');
  const [editIdx, setEditIdx] = useState(-1);
  const [zoom, setZoom] = useState(null);
  const s = g.seats[i];
  const d = (a) => dispatch({ ...a, seat: i });
  const goTab = (t) => { setTab(t); setPick(false); setCustom(''); setConfirm(''); };
  const back = () => (pick ? setPick(false) : goTab(tab === 'search' ? 'add' : ''));
  const n = g.seats.length;
  const cmdMax = MTG.cmdMax(g, i);
  const ctrSum = MTG.counterKinds(s).filter((k) => (s.ctr[k.key] || 0) > 0).map((k) => k.chip + ' ' + s.ctr[k.key]).join(' · ');
  const statOn = MTG.statusKinds(s).filter((f) => MTG.hasFlag(g, i, f.key));
  const local = g.mode === 'local';
  const items = [];
  if (g.settings.commander) {
    items.push({ label: 'COMMANDER', summary: s.cmdrs.length ? s.cmdrs.map((c) => c.name).join(' · ').toUpperCase() : 'NONE YET', t: 'add' });
    if (n > 1) items.push({ label: 'COMMANDER DAMAGE', summary: cmdMax > 0 ? 'MAX ' + cmdMax : '', t: 'cmd' });
  }
  items.push({ label: 'COUNTERS', summary: ctrSum, t: 'ctr' });
  items.push({ label: 'STATUS', summary: statOn.map((f) => f.label).join(' · '), t: 'status' });
  const exN = MTG.extraCount(g, i);
  if (TURNS && n > 1) items.push({ label: 'EXTRA TURN', summary: exN ? exN + (exN > 1 ? ' EXTRA TURNS QUEUED' : ' EXTRA TURN QUEUED') : '', t: 'extra' });
  if (onView) items.push({ label: 'SHOW ONLY MY SEAT', summary: 'ONE BIG LIFE TOTAL', fn: () => { onClose(); onView(); } });
  if (isHost) {
    if (TURNS) items.push({ label: 'TURN TIMER', summary: g.settings.timerOn ? g.settings.mins + ' MIN PER TURN' : 'OFF', t: 'timer' });
    items.push({ label: local ? 'TV DISPLAY' : 'HOSTED GAME', summary: g.code ? 'CODE ' + g.code + (g.locked ? ' · PASSWORD ON' : '') : (st.conn ? 'CONNECTING…' : 'OFFLINE'), t: 'host' });
  }

  const concede = () => {
    if (s.out) { d({ type: 'concede', out: false }); setConfirm(''); return; }
    if (confirm !== 'concede') { setConfirm('concede'); return; }
    d({ type: 'concede', out: true }); onClose();
  };
  const reset = () => {
    if (confirm !== 'reset') { setConfirm('reset'); return; }
    dispatch({ type: 'reset' }); onClose();
  };
  const exit = () => { if (confirm !== 'exit') { setConfirm('exit'); return; } leaveGame(); };

  const vp = useViewport();
  const side = rot % 180 !== 0;
  const aw = (side ? vp.h : vp.w) - 24, ah = (side ? vp.w : vp.h) - 24;
  const sc = Math.min(1, aw / 560);
  const maxH = Math.floor(ah / sc);
  return html`<div class="veil" style="position:fixed" onClick=${(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div class="menu mgrCard" style=${{ transform: `rotate(${rot}deg) scale(${sc})`, maxHeight: maxH + 'px', minHeight: Math.min(820, maxH) + 'px' }} role="dialog" aria-label=${HEAD[tab]}>
      <div class="menuHead">
        ${tab && html`<button class="iconBtn" aria-label="Back" onClick=${back}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"></path></svg></button>`}
        <div class="col" style="flex:1 1 0;gap:2px">
          <h2>${tab === 'host' && g.mode === 'local' ? 'TV DISPLAY' : HEAD[tab]}</h2>
          <div style="font-size:12px;letter-spacing:0.18em;color:var(--muted)">${MTG.seatLabel(g, i).toUpperCase()} · LIFE <span class="pete" style="font-size:20px;color:var(--white);letter-spacing:0">${s.life}</span></div>
        </div>
        <button class="iconBtn" aria-label="Close menu" onClick=${onClose}><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"></path></svg></button>
      </div>

      ${tab === '' && html`
        <div class="col" style="align-items:flex-start;gap:8px;padding:8px 0 4px">
          <div class="swatches" role="group" aria-label="Seat colour">${MTG.COLORS.map((c) => html`<button class=${'swatch' + ((s.color || MTG.COLORS[i % 6].key) === c.key ? ' on' : '') + (c.hex ? '' : ' none')} aria-label=${c.label} title=${c.label} style=${c.hex ? { background: c.hex } : null} onClick=${() => d({ type: 'color', key: c.key })}></button>`)}</div>
          ${items.map((it) => html`<button class="menuItem" onClick=${() => (it.fn ? it.fn() : goTab(it.t))}><span>${it.label}<${Chevron} /></span><span class="subGold">${it.summary}</span></button>`)}
        </div>
        <div class="col" style="gap:8px;padding-top:16px;margin-top:auto">
          <button class=${'concede' + (confirm === 'concede' ? ' armed' : '') + (s.out ? ' rejoin' : '')} onClick=${concede}>${s.out ? 'REJOIN GAME' : confirm === 'concede' ? 'TAP AGAIN TO CONCEDE' : 'CONCEDE'}</button>
          <div style="display:flex;align-items:stretch">
            ${isHost && html`<button class=${'flatHalf' + (confirm === 'reset' ? ' armed' : '')} onClick=${reset}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4v6h6"></path><path d="M5.5 15a7 7 0 1 0 1.6-7.3L4 10"></path></svg>${confirm === 'reset' ? 'CONFIRM RESET' : 'RESET GAME'}</button><span class="vRule" aria-hidden="true"></span>`}
            <button class=${'flatHalf' + (confirm === 'exit' ? ' armed' : '')} onClick=${exit}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 4h4v16h-4"></path><path d="M10 8l-4 4 4 4"></path><path d="M6 12h10"></path></svg>${confirm === 'exit' ? 'CONFIRM EXIT' : isHost ? 'EXIT GAME' : 'LEAVE GAME'}</button>
          </div>
        </div>`}

      ${tab === 'add' && html`<div class="col" style="gap:30px;padding-top:56px">
        ${s.cmdrs.map((c, k) => html`<div class="ruled" style="padding-bottom:18px"><div style="min-height:72px;display:flex;align-items:center;gap:16px">
          <button class="cardOpen" aria-label=${'View ' + c.name} onClick=${() => setZoom(c)}>
            <span class="art" style=${c.art ? { backgroundImage: `url("${c.art}")` } : null}>${c.art ? '' : 'ART'}</span>
            <span class="col" style="flex:1 1 0;min-width:0;text-align:left"><span style="font-size:11px;font-weight:700;letter-spacing:0.18em;color:var(--gold-dim)">${k === 0 ? 'COMMANDER' : 'PARTNER'} · TAP TO VIEW</span><span style="font-size:17px;font-weight:700;letter-spacing:0.1em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--bright)">${c.name.toUpperCase()}</span></span>
          </button>
          <button class="textBtn" onClick=${() => { setEditIdx(k); goTab('search'); }}>CHANGE</button>
        </div></div>`)}
        ${s.cmdrs.length < 2 && html`<button class="pickRow" style="min-height:84px" onClick=${() => { setEditIdx(-1); goTab('search'); }}>
          <span class="col"><span style="font-size:18px;letter-spacing:0.18em;color:var(--gold)">ADD COMMANDER</span><span>${s.cmdrs.length ? 'PARTNER · FRIENDS FOREVER · BACKGROUND' : 'NO COMMANDER SELECTED'}</span></span>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>`}
      </div>`}

      ${tab === 'search' && html`<${CmdrSearch} onPick=${(c) => { d(editIdx >= 0 ? { type: 'setCmdr', idx: editIdx, cmdr: c } : { type: 'addCmdr', cmdr: c }); saveCommander(i, c); goTab('add'); }}
        onRemove=${editIdx >= 0 ? () => { d({ type: 'removeCmdr', idx: editIdx }); goTab('add'); } : null} />`}

      ${tab === 'cmd' && html`<div class="col" style="gap:36px;padding-top:20px">
        ${g.seats.map((o, j) => j === i ? null : html`<div class="ctrRow">
          <div class="name">FROM ${MTG.seatLabel(g, j).toUpperCase()}</div>
          <button class="stepBtn lg" aria-label="Remove one" onClick=${() => d({ type: 'cmd', from: j, d: -1 })}>−</button>
          <b class=${(s.cmd[j] || 0) >= 21 ? 'lethal' : ''}>${s.cmd[j] || 0}</b>
          <button class="stepBtn lg" aria-label="Add one" onClick=${() => d({ type: 'cmd', from: j, d: 1 })}>+</button>
        </div>`)}
        <div class="hint">Also comes off life. 21 from one commander is lethal.</div>
      </div>`}

      ${tab === 'ctr' && !pick && html`<div class="col" style="gap:24px;padding-top:20px">
        ${MTG.counterKinds(s).filter((k) => s.shown[k.key] || (s.ctr[k.key] || 0) > 0).map((k) => html`<div class="ctrRow">
          <div class="name">${k.label}</div>
          <button class="stepBtn lg" aria-label=${'Remove ' + k.label} onClick=${() => d({ type: 'ctr', key: k.key, d: -1 })}>−</button>
          <b class=${k.lethal && (s.ctr[k.key] || 0) >= k.lethal ? 'lethal' : ''}>${s.ctr[k.key] || 0}</b>
          <button class="stepBtn lg" aria-label=${'Add ' + k.label} onClick=${() => d({ type: 'ctr', key: k.key, d: 1 })}>+</button>
        </div>`)}
        ${!MTG.counterKinds(s).some((k) => s.shown[k.key] || (s.ctr[k.key] || 0) > 0) && html`<div class="hint">No counters yet.</div>`}
        <button class="pickRow" onClick=${() => setPick(true)}><span class="col"><span style="color:var(--gold)">ADD COUNTER</span><span>POISON · ENERGY · EXPERIENCE · RAD · CUSTOM</span></span><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>
      </div>`}
      ${tab === 'ctr' && pick && html`<div class="col" style="gap:10px;padding-top:10px">
        ${MTG.counterKinds(s).filter((k) => !(s.shown[k.key] || (s.ctr[k.key] || 0) > 0)).map((k) => html`<button class="pickRow" onClick=${() => { d({ type: 'showCtr', key: k.key }); setPick(false); }}><span class="col"><span>${k.label}</span>${k.lethal && html`<span>${k.lethal} IS LETHAL</span>`}</span><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>`)}
        <div class="sub" style="padding-top:10px">FIND ANY COUNTER</div>
        <${CounterSearch} seat=${s} onPick=${(nm) => {
          const k = MTG.counterKinds(s).find((x) => x.label === nm.toUpperCase() || x.chip === nm.toUpperCase());
          d(k ? { type: 'showCtr', key: k.key } : { type: 'customCtr', name: nm });
          setPick(false);
        }} />
      </div>`}

      ${tab === 'status' && !pick && html`<div class="col" style="gap:10px;padding-top:20px">
        ${statOn.map((f) => html`<div class="pickRow" style="cursor:default"><span class="col"><span>${f.label}</span><span>${f.hint}</span></span><button class="textBtn" onClick=${() => d({ type: 'flag', key: f.key })}>REMOVE</button></div>`)}
        ${!statOn.length && html`<div class="hint">No status yet.</div>`}
        <button class="pickRow" onClick=${() => setPick(true)}><span class="col"><span style="color:var(--gold)">ADD STATUS</span><span>MONARCH · INITIATIVE · CITY'S BLESSING · RING · CUSTOM</span></span><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>
      </div>`}
      ${tab === 'status' && pick && html`<div class="col" style="gap:10px;padding-top:10px">
        ${MTG.statusKinds(s).filter((f) => !MTG.hasFlag(g, i, f.key)).map((f) => {
          const holder = f.solo ? (f.key === 'monarch' ? g.monarch : g.initiative) : -1;
          const hint = holder >= 0 ? 'TAKES IT FROM ' + MTG.seatLabel(g, holder).toUpperCase() : f.hint;
          const take = () => { d({ type: 'flag', key: f.key }); if (holder >= 0) toast(f.label.charAt(0) + f.label.slice(1).toLowerCase() + ' moved from ' + MTG.seatLabel(g, holder)); setPick(false); };
          return html`<button class="pickRow" onClick=${take}><span class="col"><span>${f.label}</span><span style=${holder >= 0 ? { color: 'var(--gold)' } : null}>${hint}</span></span><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>`;
        })}
        <div class="sub" style="padding-top:10px">CUSTOM STATUS</div>
        <div style="display:flex;gap:12px"><input class="boxIn" type="text" aria-label="Custom status name" placeholder="Name it" maxlength="24" value=${custom} onInput=${(e) => setCustom(e.target.value)} />
          <button class="smallBtn" onClick=${() => { if (custom.trim()) { d({ type: 'customStatus', name: custom.trim() }); setCustom(''); setPick(false); } }}>ADD</button></div>
      </div>`}

      ${tab === 'extra' && html`<div class="col" style="gap:10px;padding-top:20px">
        <div class="row"><span class="col"><span class="lbl">EXTRA TURNS</span><span class="subGold">${exN ? 'NEXT UP AFTER THIS TURN' : 'NONE QUEUED'}</span></span>
          <div class="stepper" style="margin-right:-14px"><button class="stepBtn lg" aria-label="Remove an extra turn" disabled=${!exN} onClick=${() => d({ type: 'extra', d: -1 })}>−</button>
          <b class="stepVal" style="width:56px;font-size:40px">${exN}</b>
          <button class="stepBtn lg" aria-label="Add an extra turn" onClick=${() => d({ type: 'extra', d: 1 })}>+</button></div></div>
        <div class="hint">An extra turn starts as soon as the current turn ends. After it, play goes on to this player's left, the same as a normal turn. If several are queued, the most recent one is taken first.</div>
      </div>`}
      ${tab === 'timer' && html`<div class="col" style="gap:10px;padding-top:20px">
        <div class="row"><span class="lbl">TURN TIMER</span><${Switch} label="Turn timer" on=${g.settings.timerOn} onToggle=${() => dispatch({ type: 'timer', on: !g.settings.timerOn })} /></div>
        <div class="row" style=${{ opacity: g.settings.timerOn ? 1 : 0.35 }}><span class="lbl">MIN PER TURN</span>
          <div class="stepper" style="margin-right:-14px"><button class="stepBtn lg" aria-label="Fewer minutes" disabled=${!g.settings.timerOn} onClick=${() => dispatch({ type: 'timer', mins: g.settings.mins - 1 })}>−</button>
          <b class="stepVal" style="width:56px;font-size:40px">${g.settings.mins}</b>
          <button class="stepBtn lg" aria-label="More minutes" disabled=${!g.settings.timerOn} onClick=${() => dispatch({ type: 'timer', mins: g.settings.mins + 1 })}>+</button></div></div>
        <div class="hint">Restarts on every End Turn. Applies to all players.</div>
      </div>`}

      ${tab === 'host' && html`<${HostPanel} g=${g} />`}
    </div>
    ${zoom && html`<${CardZoom} c=${zoom} rot=${rot} onClose=${() => setZoom(null)} />`}
  </div>`;
}

// full-size card, tap anywhere to close
function CardZoom({ c, rot, onClose }) {
  const vp = useViewport();
  const side = rot % 180 !== 0;
  const h = Math.min((side ? vp.w : vp.h) - 60, ((side ? vp.h : vp.w) - 40) * 1.395);
  return html`<div class="cardZoom" role="dialog" aria-label=${c.name} onClick=${(e) => { e.stopPropagation(); onClose(); }}>
    <div style=${{ transform: `rotate(${rot}deg)`, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '14px' }}>
      ${c.image ? html`<img src=${c.image} alt=${c.name} style=${{ height: h + 'px', width: 'auto', maxWidth: ((side ? vp.h : vp.w) - 40) + 'px', objectFit: 'contain', borderRadius: (h * 0.045) + 'px', boxShadow: '0 0 60px rgba(0,0,0,0.9)' }} />`
        : html`<div class="cmdrCard" style=${{ height: h + 'px', width: (h / 1.395) + 'px', display: 'flex', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: '20px', boxSizing: 'border-box' }}><span class="lbl">${c.name.toUpperCase()}<br /><span class="sub">NO CARD IMAGE</span></span></div>`}
      <span class="sub">TAP ANYWHERE TO CLOSE</span>
    </div>
  </div>`;
}

function HostPanel({ g }) {
  const st = useStore();
  const [pw, setPw] = useState('');
  const [shared, setShared] = useState(false);
  const local = g.mode === 'local';
  if (!g.code) return html`<div class="col" style="gap:14px;padding-top:30px"><div class="lbl">${PREVIEW ? 'PREVIEW MODE' : st.conn ? 'CONNECTING…' : 'OFFLINE'}</div>
    <div class="hint">${PREVIEW ? 'The live app gives every game a code so a TV can show it. Use SHOW TV VIEW at the bottom of the table to see it here.' : 'This game still works. A TV code appears as soon as the server is reachable.'}</div></div>`;
  const share = async () => {
    const url = local ? tvUrl(g.code) : joinUrl(g.code);
    try {
      if (navigator.share) await navigator.share({ title: 'MTG game ' + g.code, text: local ? 'Watch our game' : 'Join my game: ' + g.code, url });
      else { await navigator.clipboard.writeText(url); }
      setShared(true);
    } catch {}
  };
  const setRoom = (p) => net.send({ t: 'room', ...p });
  return html`<div class="col" style="gap:10px;padding-top:12px">
    <${TvPair} />
    <div class="col ruled" style="align-items:center;gap:8px;padding:8px 0 22px">
      <span class="sub">${local ? 'TV CODE' : 'GAME CODE'}</span>
      <span class="bigCode">${g.code}</span>
      ${local && html`<div style="display:flex;align-items:center;gap:18px;padding-top:6px"><${QR} text=${tvUrl(g.code)} size=${120} /><span class="hint" style="max-width:240px">Open ${location.host}/v1/tv on the TV and enter this code, or scan.</span></div>`}
    </div>
    <button class="row" style="width:100%;box-sizing:border-box;border-top:none;border-left:none;border-right:none;background:transparent;color:var(--bright);text-align:left" onClick=${share}>
      <span class="col"><span class="lbl">${local ? 'SHARE TV LINK' : 'SHARE GAME'}</span><span class="subGold">${shared ? 'LINK READY' : local ? 'SEND THE TV LINK' : 'INVITE LINK · ' + joinUrl(g.code).replace(/^https?:\/\//, '')}</span></span>
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"></path><path d="M7 8l5-5 5 5"></path><path d="M5 13v7h14v-7"></path></svg>
    </button>
    ${!local && html`
      <div class="row"><span class="col"><span class="lbl">PASSWORD</span><span class="subGold">${g.locked ? 'ON · REQUIRED TO JOIN' : 'OFF · ANYONE WITH THE CODE CAN JOIN'}</span></span>
        <${Switch} label="Password" on=${g.locked} onToggle=${() => { if (g.locked) setRoom({ locked: false }); else if (pw.trim()) setRoom({ locked: true, password: pw.trim() }); else toast('Type a password first'); }} /></div>
      <div style="display:flex;gap:12px;padding-top:10px">
        <input class="boxIn" type="password" aria-label="Game password" placeholder=${g.locked ? 'New password' : 'Set a password'} value=${pw} onInput=${(e) => setPw(e.target.value)} />
        <button class="smallBtn" onClick=${() => { if (pw.trim()) { setRoom({ locked: true, password: pw.trim() }); store.set('pw.' + g.code, pw.trim()); setPw(''); toast('Password saved'); } }}>${g.locked ? 'CHANGE' : 'SET'}</button>
      </div>
      <div class="row"><span class="col"><span class="lbl">SPECTATORS</span><span class="subGold">${g.spectators ? 'ALLOWED' : 'PLAYERS ONLY'}</span></span>
        <${Switch} label="Spectators" on=${g.spectators} onToggle=${() => setRoom({ spectators: !g.spectators })} /></div>
      <div class="hint">${g.seats.filter((x) => x.owner).length} of ${g.seats.length} seats taken from phones${st.conn ? '' : ' · reconnecting…'}</div>`}
  </div>`;
}

// Pair with a TV once (its 4-character code is on the TV page), then SHOW ON TV sends the game there.
function TvPair() {
  const st = useStore();
  const [code, setCode] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async (c) => { setBusy(true); setMsg(''); const e = await castToTv(c); setBusy(false); setMsg(e || 'ON THE TV NOW'); if (!e) setCode(''); };
  return html`<div class="col ruled" style="gap:10px;padding:4px 0 18px">
    ${st.pairedTv ? html`
      <button class="goldBtn goldTex" style="height:64px;font-size:19px" disabled=${busy} onClick=${() => run('')}>SHOW ON TV · ${st.pairedTv}</button>
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span class=${/NOW$/.test(msg) ? 'subGold' : 'err'}>${msg}</span>
        <button class="textBtn" onClick=${() => { forgetTv(); setMsg(''); }}>FORGET THIS TV</button>
      </div>` : html`
      <span class="lbl">PAIR A TV</span>
      <span class="hint">Open ${location.host}/v1/tv on the TV. Type the TV's 4-character code here once; after that one tap sends any game to it.</span>
      <div style="display:flex;gap:12px">
        <input class="boxIn" type="text" aria-label="TV code" placeholder="TV CODE" maxlength="4" autocomplete="off" autocapitalize="characters" spellcheck=${false} style="text-transform:uppercase;letter-spacing:0.3em;text-align:center" value=${code}
          onInput=${(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4))} onKeyDown=${(e) => { if (e.key === 'Enter') run(code); }} />
        <button class="smallBtn" disabled=${busy || code.length !== 4} onClick=${() => run(code)}>PAIR</button>
      </div>
      <span class="err">${msg}</span>`}
  </div>`;
}
// the TV button in the middle of the table: one tap sends the game to the paired TV; unpaired, it opens pairing
// ---------- rules questions ----------
const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
function say(text) {
  try {
    if (!window.speechSynthesis) return;
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.02;
    speechSynthesis.speak(u);
  } catch {}
}
// the microphone button is off the table for now; the panel and the server endpoint stay for later
function AskButton({ x, y }) {
  return html`<button class="tvBtn askBtn" aria-label="Ask a rules question" style=${`left:${x}px;top:${y}px`} onClick=${() => set({ ask: true })}>
    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"></rect><path d="M5 11a7 7 0 0 0 14 0M12 18v3"></path></svg>
  </button>`;
}
// Hold the big button and ask out loud; the answer is shown and read aloud. Typing works everywhere.
function AskPanel() {
  const st = useStore();
  const [q, setQ] = useState('');
  const [answer, setAnswer] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [listening, setListening] = useState(false);
  const rec = useRef(null);
  const heard = useRef('');
  useEffect(() => { if (!st.ask) { try { if (rec.current) rec.current.abort(); } catch {} try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch {} setListening(false); } }, [st.ask]);
  if (!st.ask) return null;
  const send = async (text) => {
    const question = (text || '').trim();
    if (question.length < 3) { setErr('ASK A QUESTION FIRST'); return; }
    setBusy(true); setErr(''); setAnswer('');
    const g = S.game;
    const commanders = g ? g.seats.flatMap((s) => (s.cmdrs || []).map((c) => c.name)).filter(Boolean) : [];
    const r = await api('ask', { question, commanders });
    setBusy(false);
    if (r.answer) { setAnswer(r.answer); say(r.answer); } else setErr(String(r.error || 'NO ANSWER').toUpperCase());
  };
  const start = (e) => {
    e.preventDefault();
    if (!SpeechRec || busy || listening) return;
    try { if (window.speechSynthesis) speechSynthesis.cancel(); } catch {}
    heard.current = '';
    setQ(''); setErr(''); setAnswer('');
    const r = new SpeechRec();
    r.lang = 'en-US'; r.interimResults = true; r.continuous = true;
    r.onresult = (ev) => { let t = ''; for (let k = 0; k < ev.results.length; k++) t += ev.results[k][0].transcript; heard.current = t; setQ(t); };
    r.onerror = (ev) => { setListening(false); if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') setErr('ALLOW THE MICROPHONE, OR TYPE THE QUESTION'); };
    r.onend = () => { setListening(false); rec.current = null; if (heard.current.trim().length >= 3) send(heard.current); };
    rec.current = r;
    try { r.start(); setListening(true); } catch { setListening(false); }
  };
  const stop = () => { try { if (rec.current) rec.current.stop(); } catch {} };
  return html`<div class="nameEdit open" onPointerDown=${(e) => { if (e.target === e.currentTarget) set({ ask: false }); }}>
    <div class="nameEditBar askBar">
      <span class="lbl" style="flex:1 1 0">ASK THE JUDGE</span>
      <button class="textBtn" style="height:40px" onClick=${() => set({ ask: false })}>CLOSE</button>
      ${SpeechRec && html`<button class=${'goldBtn goldTex askHold' + (listening ? ' on' : '')} disabled=${busy}
        onPointerDown=${start} onPointerUp=${stop} onPointerCancel=${stop} onPointerLeave=${stop} onContextMenu=${(e) => e.preventDefault()}>${listening ? 'LISTENING… LET GO TO ASK' : 'HOLD TO ASK'}</button>`}
      <div style="display:flex;gap:10px;width:100%">
        <input class="boxIn" type="text" maxlength="500" autocomplete="off" aria-label="Question" placeholder=${SpeechRec ? 'or type a rules question' : 'Type a rules question'} value=${q}
          onInput=${(e) => setQ(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter') send(q); }} />
        <button class="smallBtn" disabled=${busy} onClick=${() => send(q)}>ASK</button>
      </div>
      ${busy && html`<span class="sub" style="width:100%">THINKING…</span>`}
      ${answer && html`<div class="askAnswer">${answer}</div>`}
      ${answer && html`<span class="hint" style="width:100%">An AI judge can be wrong, especially about exact card text. For anything that decides the game, check the card's rulings.</span>`}
      <span class="err" style="width:100%">${err}</span>
    </div>
  </div>`;
}

function TvButton({ x, y, onPair }) {
  const st = useStore();
  const [busy, setBusy] = useState(false);
  const tap = async () => {
    if (!st.pairedTv) return onPair();
    setBusy(true);
    const e = await castToTv('');
    setBusy(false);
    toast(e || 'On the TV now');
  };
  return html`<button class=${'tvBtn' + (st.pairedTv ? ' paired' : '') + (busy ? ' busy' : '')} aria-label=${st.pairedTv ? 'Show on TV ' + st.pairedTv : 'Pair a TV'} style=${`left:${x}px;top:${y}px`} onClick=${tap}>
    <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="12" rx="1.5"></rect><path d="M8 21h8M12 17v4"></path></svg>
  </button>`;
}

// Counter lookup: every counter type printed on Magic cards, plus whatever Scryfall finds in card text.
// Anything not found can still be added as a custom counter.
const KNOWN_COUNTERS = ('+1/+1,-1/-1,loyalty,defense,shield,stun,finality,charge,time,lore,level,oil,quest,storage,fade,age,ticket,bounty,blood,' +
  'aegis,aim,arrow,arrowhead,awakening,blaze,bloodline,book,brain,bribery,brick,burden,cage,carrion,coin,collection,component,contested,corpse,' +
  'corruption,credit,croak,crystal,cube,currency,death,delay,depletion,descent,despair,devotion,divinity,doom,dream,echo,egg,elixir,ember,' +
  'enlightened,eon,eyeball,eyestalk,fate,feather,fetch,filibuster,flame,flood,foreshadow,fungus,fury,fuse,gem,ghostform,glyph,gold,growth,hack,' +
  'harmony,hatching,hatchling,healing,hit,hone,hoofprint,hope,hour,hourglass,hunger,ice,incarnation,income,infection,influence,ingenuity,intel,' +
  'intervention,invitation,isolation,javelin,judgment,ki,kick,knickknack,knowledge,landmark,luck,magnet,manabond,manifestation,mannequin,matrix,' +
  'mine,mining,mire,music,muster,necrodermis,net,night,omen,ore,page,pain,palliation,paralyzation,pause,petal,petrification,phylactery,phyresis,' +
  'pin,plague,plot,polyp,pressure,prey,pupa,rejection,reprieve,rev,revival,ribbon,ritual,rope,rust,scream,scroll,shell,shred,silver,sleep,sleight,' +
  'slime,slumber,soot,soul,spark,spite,spore,stash,story,strife,study,supply,suspect,takeover,task,theft,tide,tower,training,trap,treasure,unity,' +
  'unlock,valor,velocity,verse,vitality,void,volatile,vortex,vow,voyage,wage,winch,wind,wish,wreck,' +
  'flying,first strike,double strike,deathtouch,hexproof,indestructible,lifelink,menace,reach,trample,vigilance,haste').split(',');
function CounterSearch({ seat, onPick }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState([]);
  const [state, setState] = useState('idle');
  const term = q.trim().toLowerCase();
  useEffect(() => {
    if (term.length < 2) { setFound([]); setState('idle'); return; }
    let live = true;
    setState('busy');
    const t = setTimeout(async () => {
      try {
        const r = await fetch('https://api.scryfall.com/cards/search?unique=cards&order=edhrec&q=' + encodeURIComponent(`o:"${term}" o:counter`));
        if (r.status === 404) { if (live) { setFound([]); setState('done'); } return; }
        const j = await r.json();
        const names = new Set();
        for (const c of j.data || []) {
          const text = [c.oracle_text, ...(c.card_faces || []).map((f) => f.oracle_text)].join(' ').toLowerCase();
          const re = /([+\-]\d\/[+\-]\d|[a-z][a-z-]*(?: strike)?) counters?\b/g;
          for (let m = re.exec(text); m; m = re.exec(text)) {
            const nm = m[1];
            if (nm.includes(term) && !['a', 'an', 'the', 'that', 'those', 'of', 'more', 'each', 'any', 'all', 'no', 'its', 'his', 'her', 'their', 'additional', 'those', 'kind', 'many', 'x', 'two', 'three', 'four', 'five', 'one'].includes(nm)) names.add(nm);
          }
        }
        if (live) { setFound([...names]); setState('done'); }
      } catch { if (live) { setFound([]); setState('offline'); } }
    }, 280);
    return () => { live = false; clearTimeout(t); };
  }, [term]);
  const have = new Set(MTG.counterKinds(seat).filter((k) => seat.shown[k.key] || (seat.ctr[k.key] || 0) > 0).map((k) => k.label.toLowerCase()));
  const local = term ? [...MTG.COUNTERS.map((k) => k.label.toLowerCase()), ...KNOWN_COUNTERS].filter((c) => c.includes(term)) : [];
  const list = [...new Set([...local, ...found])].filter((c) => !have.has(c)).sort((a, b) => (a.startsWith(term) ? 0 : 1) - (b.startsWith(term) ? 0 : 1) || a.localeCompare(b)).slice(0, 8);
  const exact = list.includes(term) || have.has(term) || MTG.counterKinds(seat).some((k) => k.label.toLowerCase() === term || k.chip.toLowerCase() === term);
  const add = (nm) => { onPick(nm.slice(0, 24)); setQ(''); };
  return html`<div class="col" style="gap:10px">
    <div style="display:flex;gap:12px"><input class="boxIn" type="text" aria-label="Counter name" placeholder="Search counters or name your own" maxlength="24" value=${q} onInput=${(e) => setQ(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && term) add(list[0] || q.trim()); }} /></div>
    ${state === 'busy' && html`<div class="sub">SEARCHING CARDS…</div>`}
    ${state === 'offline' && !list.length && term && html`<div class="sub">${PREVIEW ? "THIS PREVIEW CAN'T REACH SCRYFALL." : "CAN'T REACH SCRYFALL."} KNOWN COUNTERS STILL SHOW.</div>`}
    ${list.map((c) => html`<button class="pickRow" onClick=${() => add(c)}><span class="col"><span>${c.toUpperCase()} COUNTER</span></span><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>`)}
    ${term && !exact && html`<button class="pickRow" onClick=${() => add(q.trim())}><span class="col"><span style="color:var(--gold)">ADD "${q.trim().toUpperCase()}"</span><span>CUSTOM COUNTER</span></span><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#E8C96A" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"></path></svg></button>`}
  </div>`;
}

// Commander search against Scryfall (the MTG card database), limited to cards that can be your commander.
// Falls back to the typed name when Scryfall can't be reached.
const cardArt = (c) => {
  const iu = c.image_uris || (c.card_faces && c.card_faces[0] && c.card_faces[0].image_uris) || {};
  return { name: c.name, art: iu.art_crop || '', image: iu.normal || iu.large || '' };
};
function CmdrSearch({ onPick, onRemove, autoFocus }) {
  const [q, setQ] = useState('');
  const inRef = useRef(null);
  useEffect(() => { if (autoFocus && inRef.current) { try { inRef.current.focus(); } catch {} } }, []);
  const [hits, setHits] = useState([]);
  const [state, setState] = useState('idle'); // idle | busy | done | none | offline
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setHits([]); setState('idle'); return; }
    let live = true;
    setState('busy');
    const t = setTimeout(async () => {
      try {
        const r = await fetch('https://api.scryfall.com/cards/search?order=edhrec&unique=cards&q=' + encodeURIComponent(`is:commander ${term}`));
        if (r.status === 404) { if (live) { setHits([]); setState('none'); } return; }
        const j = await r.json();
        if (live) { setHits((j.data || []).slice(0, 8).map(cardArt)); setState('done'); }
      } catch { if (live) { setHits([]); setState('offline'); } }
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q]);
  const useTyped = async () => {
    const name = q.trim();
    if (!name) return;
    try {
      const r = await fetch('https://api.scryfall.com/cards/named?fuzzy=' + encodeURIComponent(name));
      if (r.ok) return onPick(cardArt(await r.json()));
    } catch {}
    onPick({ name });
  };
  const msg = { busy: 'SEARCHING SCRYFALL…', none: 'NO COMMANDERS MATCH', offline: PREVIEW ? "THIS PREVIEW CAN'T REACH SCRYFALL. THE LIVE APP SEARCHES IT AS YOU TYPE." : "CAN'T REACH SCRYFALL. USE ADDS THE NAME AS TYPED." }[state];
  return html`<div class="col" style="gap:12px;padding-top:16px">
    <div style="display:flex;gap:12px"><input class="boxIn" ref=${inRef} type="text" aria-label="Commander name" placeholder="Search commanders" autocomplete="off" autocorrect="off" spellcheck=${false} value=${q} onInput=${(e) => setQ(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter') hits[0] ? onPick(hits[0]) : useTyped(); }} />
      <button class="smallBtn" disabled=${!q.trim()} onClick=${useTyped}>USE</button></div>
    ${msg && html`<div class="sub">${msg}</div>`}
    ${hits.map((h) => html`<button class="pickRow" style="justify-content:flex-start" onClick=${() => onPick(h)}>
      <span class="art" style=${h.art ? { backgroundImage: `url("${h.art}")` } : null}>${h.art ? '' : 'ART'}</span>
      <span class="col" style="flex:1 1 0;min-width:0"><span style="font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${h.name.toUpperCase()}</span></span><${Chevron} /></button>`)}
    ${onRemove && html`<button class="textBtn" style="align-self:flex-start;color:var(--red-soft)" onClick=${onRemove}>REMOVE COMMANDER</button>`}
  </div>`;
}

// ---------- TV (port of /tv2: the table, everything upright) ----------
function Tv({ g }) {
  const now = useNow();
  const [page, setPage] = useState(0);
  const n = g.seats.length;
  useEffect(() => {
    const k = (e) => { if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') setPage((p) => 1 - p); };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, []);
  const rem = remaining(g, now);
  const up = MTG.upNext(g);
  const nextSeat = up.seat;
  return html`<${Stage} turnPortrait minRatio=${1.3} render=${(W, H) => {
    const quads = slotsFor(MTG.planOf(g), W, H, true);
    return html`<div class="tbl" style=${`position:relative;width:${W}px;height:${H}px;overflow:hidden`}>
    ${page === 0 ? html`
      ${quads.map((q, i) => html`<${TvSeat} key=${i} g=${g} i=${i} q=${q} />`)}
      <${Motes} g=${g} quads=${quads} W=${W} H=${H} />
      ${n > 1 && html`<div style=${`position:absolute;left:${quads.spot.x}px;top:${quads.spot.y}px;width:300px;height:0;margin-left:-150px;z-index:12`}>
        ${TURNS && html`<div style="position:absolute;left:-90px;right:-90px;bottom:42px;display:flex;justify-content:center"><span class="hubTag" style="color:var(--bright);font-size:15px;letter-spacing:0.11em">${MTG.seatLabel(g, g.active).toUpperCase()}'S TURN</span></div>
        <div style="position:absolute;left:0;right:0;top:-32px;height:63px;display:flex;justify-content:center">
          <div id="timerPlate" class=${rem !== null && rem <= 30 ? 'low' : ''}>${rem === null ? html`<span class="s">TURN ${g.round}</span>` : rem <= 0 ? html`<span class="s">TIME!</span>` : html`<span class="t">${fmt(rem)}</span>`}</div>
        </div>
        ${(nextSeat !== g.active || up.extra) && html`<div style="position:absolute;left:-90px;right:-90px;top:44px;display:flex;justify-content:center"><span class="hubTag">NEXT · ${MTG.seatLabel(g, nextSeat).toUpperCase()}${up.extra ? ' · EXTRA TURN' : ''}</span></div>`}`}
        ${g.code && html`<div style=${`position:absolute;left:-90px;right:-90px;top:${!TURNS ? -18 : nextSeat !== g.active || up.extra ? 86 : 44}px;display:flex;justify-content:center`}><${CodeTag} g=${g} /></div>`}
      </div>`}
      ${n === 1 && g.code && html`<div style="position:absolute;top:34px;right:44px;z-index:12"><${CodeTag} g=${g} /></div>`}
    ` : html`<${TvCommanders} g=${g} />`}
  </div>`;
  }} />`;
}
function CodeTag({ g }) {
  return html`<span class="hubTag codeTag">${g.mode === 'hosted' ? 'JOIN CODE' : 'GAME CODE'} <b class="pete">${g.code}</b></span>`;
}
function TvSeat({ g, i, q }) {
  const s = g.seats[i];
  const prev = useRef(s.life);
  const ref = useRef(null);
  useEffect(() => {
    if (prev.current !== s.life && ref.current) { ref.current.classList.remove('bump'); void ref.current.offsetWidth; ref.current.classList.add('bump'); }
    prev.current = s.life;
  }, [s.life]);
  const active = TURNS && g.seats.length > 1 && g.active === i && !s.out;
  const dead = MTG.isDead(g, i);
  const art = s.cmdrs[0] && (s.cmdrs[0].art || s.cmdrs[0].image);
  const chips = [];
  MTG.statusKinds(s).forEach((f) => { if (MTG.hasFlag(g, i, f.key)) chips.push(html`<div class="chip status"><em>${f.label}</em></div>`); });
  Object.entries(s.cmd).forEach(([j, v]) => {
    if (v <= 0 || !g.seats[j]) return;
    const o = g.seats[j];
    const oa = o.cmdrs[0] && (o.cmdrs[0].art || o.cmdrs[0].image);
    chips.push(html`<div class=${'chip withArt' + (v >= 21 ? ' lethal' : v >= 15 ? ' warn' : '')}><i style=${oa ? { backgroundImage: `url("${oa}")` } : null}></i><em>${MTG.seatLabel(g, +j).toUpperCase()}</em><b>${v}</b></div>`);
  });
  MTG.counterKinds(s).forEach((k) => {
    const v = s.ctr[k.key] || 0;
    if (v > 0) chips.push(html`<div class=${'chip' + (k.lethal && v >= k.lethal ? ' lethal' : '')}><em>${k.chip}</em><b>${v}</b></div>`);
  });
  if (g.settings.commander && s.tax > 0) chips.push(html`<div class="chip"><em>TAX</em><b>${s.tax}</b></div>`);
  const narrowTop = !q.wide;
  const tint = MTG.seatColor(g, i);
  return html`<div class=${'seat tvSeat' + (active ? ' active' : '') + (dead ? ' dead' : '')} style=${`left:${q.x}px;top:${q.y}px;width:${q.w}px;height:${q.h}px`}>
    <div class="seatArt" style=${art ? { backgroundImage: `url("${art}")` } : null}></div>
    <div class="seatShade" aria-hidden="true"></div>
    ${tint && !art && html`<div class="seatTint" aria-hidden="true" style=${tintStyle(tint, !!art)}></div>`}
    <div class="activeGlow"></div>
    <div class="nameBand tv"><span>${s.icon ? s.icon + ' ' : ''}${MTG.seatLabel(g, i).toUpperCase()}</span></div>
    <div style=${`position:absolute;top:84px;${narrowTop ? 'left:44px;right:44px' : 'left:60px;width:520px'};display:flex;flex-direction:column;align-items:center;gap:2px;z-index:2`}>
      <div class="cmdName" style="max-width:100%">${s.cmdrs.map((c) => c.name).join(' · ')}</div>
    </div>
    <div style="position:absolute;top:50%;left:0;right:0;transform:translateY(-50%);display:flex;align-items:center;justify-content:center;z-index:2">
      <span class="lifeNum" ref=${ref}>${s.life}</span>
    </div>
    ${dead && html`<div class="deadTag" style="z-index:2">${s.out ? 'CONCEDED' : 'DEFEATED'}</div>`}
    <div class="chips" style=${`top:calc(50% + ${dead ? 136 : 112}px);z-index:2`}>${chips}</div>
    <div class="seatFrame frame9" aria-hidden="true"></div>
  </div>`;
}
function TvCommanders({ g }) {
  return html`<div style="position:absolute;top:0;right:0;bottom:0;left:0">
    <div style="position:absolute;top:62px;right:0;left:0;text-align:center">
      <div style="font-size:27px;font-weight:700;letter-spacing:0.22em;color:var(--bright)">COMMANDERS</div>
      <div style="margin-top:10px;font-size:13px;letter-spacing:0.24em;color:var(--muted)">◀ ▶ ON THE REMOTE TO SWITCH PAGES</div>
    </div>
    <div class="cmdrRow">${g.seats.map((s, i) => {
      const c = s.cmdrs[0];
      const img = c && (c.image || c.art);
      const a = TURNS && g.active === i;
      return html`<div class=${'cmdrCol' + (a ? ' active' : '')}><div class="cmdrCard">${img ? html`<img alt="" src=${img} />` : html`<div style="position:absolute;right:0;bottom:16px;left:0;text-align:center;font-size:10px;letter-spacing:0.18em;color:#5E574B">NO COMMANDER SET</div>`}</div>
        <div class="cn">${c ? c.name : '—'}</div><div class="pn">${MTG.seatLabel(g, i).toUpperCase()}${a ? ' · THEIR TURN' : ''}</div></div>`;
    })}</div>
  </div>`;
}
// soft gold motes, denser over the active seat (from tv2)
function Motes({ g, quads, W = 1586, H = 992 }) {
  const ref = useRef(null);
  const live = useRef({ g, quads, W, H });
  live.current = { g, quads, W, H };
  useEffect(() => {
    const cv = ref.current; if (!cv || !cv.getContext) return;
    if (/[?&]particles=off\b/.test(location.search) || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const ctx = cv.getContext('2d'); if (!ctx) return;
    const motes = [];
    const spawn = (m, fresh) => {
      const { g: G, quads: Q } = live.current;
      const c = TURNS ? Q[G.active] : null;
      if (c && G.seats.length > 1 && Math.random() < 0.45) { m.x = c.x + Math.random() * c.w; m.y = c.y + (fresh ? Math.random() : 0.75 + Math.random() * 0.25) * c.h; }
      else { const L = live.current; m.x = Math.random() * L.W; m.y = fresh ? Math.random() * L.H : L.H + Math.random() * 40; }
      m.r = 0.8 + Math.random() * 2.2; m.vy = -(0.12 + Math.random() * 0.35); m.sw = Math.random() * 6.28; m.sws = 0.004 + Math.random() * 0.01;
      m.tw = Math.random() * 6.28; m.life = 0; m.max = 500 + Math.random() * 700; return m;
    };
    for (let k = 0; k < 46; k++) motes.push(spawn({}, true));
    const sprite = document.createElement('canvas'); sprite.width = sprite.height = 32;
    const sg = sprite.getContext('2d');
    const gr = sg.createRadialGradient(16, 16, 0, 16, 16, 16);
    gr.addColorStop(0, 'rgba(255,240,200,1)'); gr.addColorStop(0.25, 'rgba(232,201,106,0.55)'); gr.addColorStop(1, 'rgba(201,162,39,0)');
    sg.fillStyle = gr; sg.fillRect(0, 0, 32, 32);
    let last = 0, raf;
    const frame = (ts) => {
      raf = requestAnimationFrame(frame);
      if (ts - last < 32 || document.hidden) return;
      const dt = Math.min((ts - last) / 16.7, 3); last = ts;
      ctx.clearRect(0, 0, cv.width, cv.height); ctx.globalCompositeOperation = 'lighter';
      for (const m of motes) {
        m.life += dt; m.sw += m.sws * dt; m.tw += 0.05 * dt; m.y += m.vy * dt; m.x += Math.sin(m.sw) * 0.25 * dt;
        const fade = Math.min(1, m.life / 60, (m.max - m.life) / 90);
        if (fade <= 0 || m.y < -20) { spawn(m, false); continue; }
        const s = m.r * 6;
        ctx.globalAlpha = Math.max(0, Math.min(1, fade * (0.35 + 0.35 * Math.sin(m.tw)) + 0.05));
        ctx.drawImage(sprite, m.x - s / 2, m.y - s / 2, s, s);
      }
      ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, []);
  return html`<canvas ref=${ref} width=${W} height=${H} style="position:absolute;top:0;left:0;z-index:7;pointer-events:none"></canvas>`;
}

// TV entry: type the code with the remote, or arrive with /v1/tv#/tv/CODE
function TvEntry({ initial }) {
  const st = useStore();
  const [code, setCode] = useState((initial || '').toUpperCase());
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const [needPw, setNeedPw] = useState(false);
  const tried = useRef(false);
  const connect = async (c = code) => {
    if (c.length !== 6) { setErr('ENTER THE 6-CHARACTER CODE'); return; }
    if (PREVIEW) { setErr('THE TV CONNECTS TO GAMES ON THE LIVE APP'); return; }
    setErr('');
    const e = await joinGame(c, pw, 'tv');
    if (e) { setErr(e); if (/PASSWORD/.test(e)) setNeedPw(true); }
  };
  useEffect(() => { if (initial && initial.length === 6 && !tried.current) { tried.current = true; connect(initial.toUpperCase()); } }, []);
  useEffect(() => { if (!PREVIEW) tvRegister(); }, []);
  if (st.game && (st.role === 'tv' || st.role === 'spectator')) return html`<${Tv} g=${st.game} />`;
  return html`<div class="tbl screen">
    <div class="tblBlur" aria-hidden="true"></div>
    <${Title} sub="TV DISPLAY" />
    <div class="card mgrCard frame9"><div class="cardBody">
      <div class="col ruled" style="align-items:center;gap:8px;padding:6px 0 22px">
        <span class="lbl">THIS TV'S CODE</span>
        <span class="bigCode">${st.tvId || '····'}</span>
        <span class="sub" style="text-align:center;line-height:1.6">${st.tvId ? 'ON THE TABLET, TAP THE TV BUTTON AND ENTER THIS CODE ONCE. AFTER THAT, ONE TAP SENDS ANY GAME HERE.' : st.conn ? 'GETTING A CODE…' : 'CONNECTING…'}</span>
      </div>
      <div class="col ruled" style="gap:14px;padding:14px 0 22px">
        <label class="lbl" for="tvcode">OR ENTER A GAME CODE</label>
        <input id="tvcode" class="field code" maxlength="6" autocomplete="off" placeholder="ABC123" value=${code} onInput=${(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))} onKeyDown=${(e) => { if (e.key === 'Enter') connect(); }} />
        <span class="sub">THE CODE IS IN THE MENU UNDER TV DISPLAY OR HOSTED GAME</span>
      </div>
      ${needPw && html`<div class="col ruled" style="gap:14px;padding:14px 0 22px"><label class="lbl" for="tvpw">PASSWORD</label><input id="tvpw" class="field text" type="password" value=${pw} onInput=${(e) => setPw(e.target.value)} onKeyDown=${(e) => { if (e.key === 'Enter') connect(); }} /></div>`}
      <div class="err" style="padding-top:8px">${err}</div>
      <button class="goldBtn goldTex" onClick=${() => connect()}>SHOW GAME</button>
      <div style="height:12px"></div>
    </div></div>
  </div>`;
}

function Watch() {
  const st = useStore();
  if (!st.game) return html`<${Waiting} text="CONNECTING…" />`;
  return html`<div><${Tv} g=${st.game} /><button class="flatLink back" style="position:fixed;top:8px;left:8px;width:auto;min-height:44px;z-index:50;background:rgba(8,8,10,0.6);border-radius:8px;padding:0 12px" onClick=${leaveGame}><${Chevron} left />LEAVE</button></div>`;
}

// preview only: flip between the tablet and what the TV would show
function PreviewBar() {
  return html`<button class="flatLink" style="position:absolute;left:50%;bottom:-2px;transform:translateX(-50%);width:auto;min-height:40px;z-index:40;padding:0 16px;background:rgba(8,8,10,0.8);border:1px solid var(--edge);border-radius:8px 8px 0 0;font-size:12px" onClick=${() => set({ tvMirror: true })}>SHOW TV VIEW</button>`;
}
function PreviewTv() {
  const st = useStore();
  return html`<div><${Tv} g=${st.game} /><button class="flatLink back" style="position:fixed;top:8px;left:8px;width:auto;min-height:44px;z-index:50;background:rgba(8,8,10,0.75);border:1px solid var(--edge);border-radius:8px;padding:0 14px;font-size:13px" onClick=${() => set({ tvMirror: false })}><${Chevron} left />BACK TO TABLET</button></div>`;
}

// ---------- root ----------
function App() {
  const st = useStore();
  const r = st.route;
  let view;
  if (IS_TV || r.name === 'tv') view = html`<${TvEntry} initial=${r.arg} />`;
  else if (st.tvMirror && st.game) view = html`<${PreviewTv} />`;
  else if (r.name === 'game' && st.game) view = st.role === 'player' ? html`<${PlayerView} />` : html`<${Table} />`;
  else if (r.name === 'watch') view = html`<${Watch} />`;
  else if (r.name === 'host') view = html`<${Host} />`;
  else if (r.name === 'players') view = html`<${Players} />`;
  else if (r.name === 'player') view = html`<${Profile} k=${decodeURIComponent(r.arg)} />`;
  else if (r.name === 'join') view = html`<${Join} initial=${r.arg} />`;
  else if (st.game && (st.role === 'local' || st.role === 'host')) view = html`<${Table} />`;
  else view = html`<${Setup} />`;
  return html`${view}<${NameEditor} /><${CmdrPicker} /><${AskPanel} /><div id="toast" class=${st.toast ? 'show' : ''} role="status">${st.toast}</div>`;
}
// a saved game reopens on the table
if (S.game && (S.role === 'local' || S.role === 'host') && S.route.name === 'setup' && !location.hash) S.route = { name: 'game', arg: '' };

render(html`<${App} />`, document.getElementById('app'));

// keep the screen awake during a game (tablet + TV)
async function keepAwake() { try { const wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', () => setTimeout(keepAwake, 1500)); } catch {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });
keepAwake();
if (IS_TV) {
  let t; const wake = () => { document.body.classList.remove('hideCursor'); clearTimeout(t); t = setTimeout(() => document.body.classList.add('hideCursor'), 2500); };
  document.addEventListener('mousemove', wake); wake();
}
window.__mtg = { S, set, dispatch, MTG };
